import { randomBytes } from "node:crypto";
import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import type { Request } from "express";
import { DataSource, type EntityManager } from "typeorm";
import type { UserInfo } from "../auth/jwt.strategy";
import { hasActiveAuthFamily } from "../auth/auth-family";
import { requireSsdUpdateAdmission } from "../uploads/ssd-update-admission";
import { ExternalLibrariesService } from "./external-libraries.service";
import {
  resolveDeliveryTarget,
  unchangedTarget,
  uploadDirectoryAncestry,
  type DeliveryTarget,
} from "./library-delivery-target";
import { externalLibraryId } from "./library-navigation";
import {
  collectExternalUpload,
  externalUploadMaxBytes,
} from "./library-publish-stream";
import { externalUploadName } from "./library-publisher";

type UploadPrincipal = {
  target: DeliveryTarget;
  principal: string;
  guest: boolean;
  beforeNewCapture?: (requestId: string) => Promise<void>;
};
type Authorizer = (manager: EntityManager) => Promise<UploadPrincipal>;
type Journal = {
  state: string;
  principal: string;
  bytes: string;
  body_sha256: string | null;
  original_name: string;
  output_name: string;
  folder: string;
  folder_identity: string;
};

function requestData(req: Request) {
  const rawLength = req.get("content-length") ?? "";
  const id = req.get("x-upload-request") ?? "";
  if (
    req.get("content-type") !== "application/octet-stream" ||
    !/^(?:0|[1-9][0-9]{0,9})$/.test(rawLength) ||
    Number(rawLength) > externalUploadMaxBytes ||
    !externalLibraryId.test(id)
  )
    throw new BadRequestException("Invalid upload request");
  let name: string;
  try {
    name = externalUploadName(
      decodeURIComponent(req.get("x-upload-name") ?? ""),
    );
  } catch {
    throw new BadRequestException("Invalid upload name");
  }
  return { id, name, bytes: Number(rawLength) };
}

function guestOutputName(name: string): string {
  const marker = "-" + randomBytes(8).toString("hex");
  const dot = name.lastIndexOf(".");
  const ext =
    dot > 0 && Buffer.byteLength(name.slice(dot)) <= 20 ? name.slice(dot) : "";
  let stem = "";
  const budget = 200 - Buffer.byteLength(marker + ext);
  for (const char of name.slice(0, name.length - ext.length)) {
    if (Buffer.byteLength(stem + char) > budget) break;
    stem += char;
  }
  return stem + marker + ext;
}

@Injectable()
export class ExternalLibraryUploadsService {
  private capturing = 0;
  constructor(
    private readonly db: DataSource,
    private readonly libraries: ExternalLibrariesService,
  ) {}

  account(actor: UserInfo, id: string, folder: string, req: Request) {
    if (!externalLibraryId.test(id) || !/^[a-f0-9]{64}$/.test(folder))
      throw new NotFoundException();
    return this.upload(req, async (manager) => {
      const current = await manager.query<unknown[]>(
        'SELECT id FROM users WHERE id=$1 AND "isActive" AND "sessionVersion"=$2 FOR SHARE',
        [actor.userId, actor.sessionVersion],
      );
      if (
        !current.length ||
        (actor.authFamilyId &&
          !(await hasActiveAuthFamily(
            manager,
            actor.userId,
            actor.authFamilyId,
          )))
      )
        throw new NotFoundException();
      const { target, access } = await resolveDeliveryTarget(
        manager,
        id,
        folder,
        true,
      );
      if (!access.canUpload(folder, String(actor.userId)))
        throw new NotFoundException();
      return { target, principal: `u:${actor.userId}`, guest: false };
    });
  }

  async upload(req: Request, authorize: Authorizer) {
    const input = requestData(req);
    if (this.capturing >= 1)
      throw new HttpException(
        "Too many active deposits",
        HttpStatus.TOO_MANY_REQUESTS,
      );
    this.capturing++;
    let reserved: UploadPrincipal | undefined;
    let prepared = false;
    const controller = new AbortController();
    const timeout = setTimeout(() => {
      controller.abort();
      if (!req.complete) req.destroy();
    }, 120_000);
    const abort = () => controller.abort();
    req.once("aborted", abort);
    try {
      const admission = await this.db.transaction(async (manager) => {
        const owner = await authorize(manager);
        const [registered] = await manager.query(
          "SELECT (management_enabled OR EXISTS(SELECT 1 FROM external_library_management_operations WHERE library_id=$1) OR EXISTS(SELECT 1 FROM external_library_acl WHERE library_id=$1 AND manage_users IS NOT NULL)) AS management_enabled FROM external_libraries WHERE id=$1::uuid FOR UPDATE", [owner.target.libraryId]);
        if (!registered || registered.management_enabled !== false)
          throw new ServiceUnavailableException("Legacy deposit is unavailable in management mode");
        const ancestry = await uploadDirectoryAncestry(manager, owner.target);
        if (!this.libraries.writerEnabled(owner.target.sourceIdentity))
          throw new ServiceUnavailableException("External upload unavailable");
        const [prior] = await manager.query<Journal[]>(
          `SELECT state,principal,bytes,body_sha256,original_name,output_name,folder_identity,encode(folder_key,'hex') AS folder
           FROM external_library_uploads WHERE library_id=$1::uuid AND request_id=$2::uuid`,
          [owner.target.libraryId, input.id],
        );
        if (prior) {
          if (
            prior.principal === owner.principal &&
            prior.folder === owner.target.folderKey &&
            prior.folder_identity === owner.target.folderIdentity &&
            prior.original_name === input.name &&
            prior.bytes === String(input.bytes) &&
            prior.state === "done"
          )
            return { owner, prior, ancestry };
          throw new ConflictException("This upload request already exists");
        }
        const [budget] = await manager.query<{ n: number; bytes: string }[]>(
          `SELECT count(*)::int AS n,coalesce(sum(bytes),0)::text AS bytes
           FROM external_library_uploads WHERE library_id=$1::uuid AND principal=$2
           AND state IN ('capturing','prepared','done','uncertain') AND created_at>now()-interval '24 hours'`,
          [owner.target.libraryId, owner.principal],
        );
        const limit = owner.guest ? 2n * 1024n ** 3n : 10n * 1024n ** 3n;
        if (
          !budget ||
          budget.n >= 100 ||
          BigInt(budget.bytes) + BigInt(input.bytes) > limit
        )
          throw new HttpException(
            "Upload budget exhausted",
            HttpStatus.TOO_MANY_REQUESTS,
          );
        // Hold the shared maintenance lock until the capture reservation commits.
        await requireSsdUpdateAdmission(manager);
        const output = owner.guest ? guestOutputName(input.name) : input.name;
        await manager.query(
          `INSERT INTO external_library_uploads(library_id,request_id,principal,folder_key,folder_identity,original_name,output_name,bytes,state)
           VALUES ($1::uuid,$2::uuid,$3,decode($4,'hex'),$5,$6,$7,$8,'capturing')`,
          [
            owner.target.libraryId,
            input.id,
            owner.principal,
            owner.target.folderKey,
            owner.target.folderIdentity,
            input.name,
            output,
            input.bytes,
          ],
        );
        return { owner, output, ancestry };
      });
      const { target, principal, guest } = admission.owner;
      const verify = async (manager: EntityManager) => {
        const active = await authorize(manager);
        const ancestry = await uploadDirectoryAncestry(manager, active.target);
        if (
          active.principal !== principal ||
          !unchangedTarget(target, active.target) ||
          JSON.stringify(ancestry) !== JSON.stringify(admission.ancestry)
        )
          throw new ConflictException("External library changed during upload");
      };
      if (admission.prior) {
        let digest: string;
        try {
          const receipt = await collectExternalUpload(
            req,
            { append: async () => {} },
            input.bytes,
            controller.signal,
          );
          digest = receipt.sha256;
        } catch {
          throw new BadRequestException("Invalid upload body");
        }
        if (digest !== admission.prior.body_sha256)
          throw new ConflictException("This upload request already exists");
        await this.db.transaction(async (manager) => {
          await verify(manager);
        });
        return { received: true, indexed: false };
      }
      reserved = admission.owner;
      let durable: boolean;
      try {
        await reserved.beforeNewCapture?.(input.id);
        controller.signal.throwIfAborted();
        durable = await this.libraries
          .writer(target.sourceIdentity)
          .stage(
            target.path,
            admission.ancestry,
            input.bytes,
            req,
            controller.signal,
            async (receipt, link) => {
              await this.db.transaction(async (manager) => {
                await verify(manager);
                const [staged] = await manager.query<{ request_id: string }[]>(
                  `WITH next AS (
                     UPDATE external_library_uploads SET state='prepared', staged_inode=$3,body_sha256=$4
                     WHERE library_id=$1::uuid AND request_id=$2::uuid AND state='capturing'
                     RETURNING request_id
                   ) SELECT request_id FROM next`,
                  [target.libraryId, input.id, receipt.inode, receipt.sha256],
                );
                if (!staged)
                  throw new ConflictException(
                    "Missing external upload receipt",
                  );
              });
              prepared = true;
              return this.db.transaction(async (manager) => {
                await verify(manager);
                const [available] = await manager.query<
                  { request_id: string }[]
                >(
                  `SELECT request_id FROM external_library_uploads
                   WHERE library_id=$1::uuid AND request_id=$2::uuid AND state='prepared'
                   AND staged_inode=$3 AND body_sha256=$4 AND output_name=$5 FOR UPDATE`,
                  [
                    target.libraryId,
                    input.id,
                    receipt.inode,
                    receipt.sha256,
                    admission.output,
                  ],
                );
                if (!available)
                  throw new ConflictException(
                    "External upload receipt no longer matches",
                  );
                const confirmed = await link(admission.output);
                await manager.query(
                  `UPDATE external_library_uploads SET state=$3 WHERE library_id=$1::uuid AND request_id=$2::uuid AND state='prepared'`,
                  [
                    target.libraryId,
                    input.id,
                    confirmed ? "done" : "uncertain",
                  ],
                );
                return confirmed;
              });
            },
          );
      } catch (error) {
        if ((error as { code?: unknown })?.code === "EEXIST") {
          await this.db.query(
            "UPDATE external_library_uploads SET state='failed' WHERE library_id=$1::uuid AND request_id=$2::uuid",
            [target.libraryId, input.id],
          );
          if (!guest)
            throw new ConflictException("A file already has that name");
        }
        if (error instanceof HttpException) throw error;
        throw new ServiceUnavailableException(
          "External library upload not confirmed",
        );
      }
      if (!durable)
        throw new ServiceUnavailableException(
          "External library upload not confirmed",
        );
      const indexed = await this.libraries.refreshAfterDeposit(
        target.libraryId,
      );
      return { received: true, indexed };
    } finally {
      clearTimeout(timeout);
      req.off("aborted", abort);
      this.capturing--;
      if (reserved && !prepared) {
        await this.db
          .query(
            "UPDATE external_library_uploads SET state='failed' WHERE library_id=$1::uuid AND request_id=$2::uuid AND state='capturing'",
            [reserved.target.libraryId, input.id],
          )
          .catch(() => undefined);
      }
    }
  }
}
