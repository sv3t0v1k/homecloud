import { performance } from "node:perf_hooks";
import { assertManagedOwner, managedQuery, type ManagedStatus } from "../sharing/managed-shares";
import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import {
  BadRequestException,
  ConflictException,
  ServiceUnavailableException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import * as bcrypt from "bcryptjs";
import { DataSource, type EntityManager } from "typeorm";
import type { Request } from "express";
import type { UserInfo } from "../auth/jwt.strategy";
import { ExternalLibrariesService } from "./external-libraries.service";
import { isNfsSourceIdentity } from "./nfs/nfs-library-adapter";
import { decideGuestLibraryAccess } from "./library-guest-access";
import { resolveDeliveryTarget } from "./library-delivery-target";
import {
  externalLibraryId,
  readNavigationSnapshot,
} from "./library-navigation";
import {
  GuestLinkRegistry,
  GuestRegistryOperationExists,
} from "./library-guest-registry";
import { ExternalLibraryUploadsService } from "./library-uploads.service";

export const externalGuestToken = /^[a-f0-9]{64}$/;
const pathKey = /^[a-f0-9]{64}$/;
const hour = 3600_000;

type Link = {
  id: string;
  library_id: string;
  folder: string;
  folder_identity: string;
  source_identity: string;
  created_by: number;
  token_hash: Buffer;
  password_hash: string | null;
  can_read: boolean;
  can_deposit: boolean;
  deposit_ready: boolean;
  expires_at: Date;
  revoked_at: Date | null;
};

function digest(token: string): Buffer {
  if (!externalGuestToken.test(token)) throw new NotFoundException();
  return createHash("sha256").update(token).digest();
}

function createInput(raw: unknown) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new BadRequestException();
  const data = raw as Record<string, unknown>;
  if (
    Object.keys(data).length !== 4 ||
    !["read", "deposit", "days", "password"].every((key) =>
      Object.hasOwn(data, key),
    ) ||
    typeof data.read !== "boolean" ||
    typeof data.deposit !== "boolean" ||
    (!data.read && !data.deposit) ||
    typeof data.days !== "number" ||
    !Number.isInteger(data.days) ||
    data.days < 1 ||
    data.days > 30 ||
    (data.password !== null &&
      (typeof data.password !== "string" ||
        Buffer.byteLength(data.password) < 4 ||
        Buffer.byteLength(data.password) > 64))
  ) {
    throw new BadRequestException("Invalid guest link settings");
  }
  return {
    read: data.read,
    deposit: data.deposit,
    days: data.days,
    password: data.password,
  };
}

@Injectable()
export class ExternalLibraryGuestService {
  private readonly attempts = new Map<
    string,
    { until: number; count: number }
  >();
  constructor(
    private readonly db: DataSource,
    private readonly libraries: ExternalLibrariesService,
    private readonly deposits: ExternalLibraryUploadsService,
    private readonly config: ConfigService,
    private readonly registry: GuestLinkRegistry,
  ) {}

  async create(actor: UserInfo, id: string, folder: string, raw: unknown) {
    if (!externalLibraryId.test(id) || !pathKey.test(folder))
      throw new NotFoundException();
    const settings = createInput(raw);
    const token = randomBytes(32).toString("hex");
    const idLink = randomUUID();
    const passwordHash =
      settings.password === null
        ? null
        : await bcrypt.hash(settings.password, 10);
    await this.db.transaction(async (manager) => {
      await this.activeActor(manager, actor.userId, actor.sessionVersion, true);
      const { target, access } = await resolveDeliveryTarget(
        manager,
        id,
        folder,
        true,
      );
      if (
        !access.canPublish(folder, String(actor.userId)) ||
        (settings.deposit &&
          (!access.canUpload(folder, String(actor.userId)) ||
            !this.libraries.writerEnabled(target.sourceIdentity)))
      )
        throw new NotFoundException();
      if (isNfsSourceIdentity(target.sourceIdentity))
        throw new NotFoundException();
      this.libraries.checkSource(target.sourceIdentity);
      const [limit] = await manager.query<{ n: number }[]>(
        "SELECT count(*)::int AS n FROM external_library_links WHERE created_by=$1 AND revoked_at IS NULL AND expires_at>now()",
        [actor.userId],
      );
      if (!limit || limit.n >= 100)
        throw new HttpException(
          "Too many active links",
          HttpStatus.TOO_MANY_REQUESTS,
        );
      await manager.query(
        `INSERT INTO external_library_links(id,library_id,folder_key,folder_identity,source_identity,created_by,token_hash,password_hash,can_read,can_deposit,expires_at)
          VALUES ($1,$2,decode($3,'hex'),$4,$5,$6,$7,$8,$9,$10,now()+($11::int*interval '1 day'))`,
        [
          idLink,
          id,
          folder,
          target.folderIdentity,
          target.sourceIdentity,
          actor.userId,
          digest(token),
          passwordHash,
          settings.read,
          settings.deposit,
          settings.days,
        ],
      );
      try {
        await this.registry.issue(digest(token).toString("hex"));
      } catch {
        throw new ServiceUnavailableException(
          "External link registry unavailable",
        );
      }
    });
    return { id: idLink, path: `/library-share/${token}` };
  }

  async owned(actor: UserInfo, id: string, folder: string) {
    if (!externalLibraryId.test(id) || !pathKey.test(folder))
      throw new NotFoundException();
    const [library] = await this.db.query<{ source_identity: string }[]>(
      "SELECT source_identity FROM external_libraries WHERE id=$1::uuid AND enabled AND management_pending IS NULL",
      [id],
    );
    if (!library || isNfsSourceIdentity(library.source_identity))
      throw new NotFoundException();
    const rows = await this.db.query<
      {
        id: string;
        read: boolean;
        deposit: boolean;
        expiresAt: Date;
        token_hash: Buffer;
      }[]
    >(
      `SELECT id,can_read AS read,can_deposit AS deposit,expires_at AS "expiresAt",token_hash
       FROM external_library_links WHERE library_id=$1::uuid AND folder_key=decode($2,'hex')
         AND created_by=$3 AND revoked_at IS NULL AND expires_at>now()
       ORDER BY created_at DESC LIMIT 100`,
      [id, folder, actor.userId],
    );
    const active: {
      id: string;
      read: boolean;
      deposit: boolean;
      expiresAt: Date;
    }[] = [];
    for (const { token_hash, ...link } of rows) {
      if (await this.registry.isActive(token_hash.toString("hex")))
        active.push(link);
    }
    const [current] = await this.db.query(
      "SELECT id FROM external_libraries WHERE id=$1::uuid AND enabled AND management_pending IS NULL",
      [id],
    );
    if (!current) throw new NotFoundException();
    return active;
  }

  // This inventory never reconstructs an external guest URL: the registry
  // stores a one-way digest. Owner-only even for administrators.
  async managed(actor: UserInfo, raw: Record<string,unknown>) {
    const query=managedQuery(raw,true);
    const scanLimit=query.q||query.status!=="all"?100:query.limit;
    const deadline=performance.now()+4000;
    return this.db.transaction(async manager => {
      await manager.query("SET LOCAL statement_timeout='5000ms'");
      await manager.query("SET LOCAL lock_timeout='1000ms'");
      await assertManagedOwner(manager,actor);
      const rows = await manager.query<(Link & {created_at:Date;expired:boolean;protected:boolean;library_name:string})[]>(`
        SELECT l.id,l.library_id,encode(l.folder_key,'hex') AS folder,l.folder_identity,l.source_identity,
          l.created_by,l.token_hash,l.can_read,l.can_deposit,l.deposit_resume_at<=NOW() AS deposit_ready,
          l.expires_at,l.revoked_at,l.created_at,(l.expires_at<=NOW()) AS expired,
          (l.password_hash IS NOT NULL) AS protected, lib.name AS library_name
        FROM external_library_links l JOIN external_libraries lib ON lib.id=l.library_id
        WHERE l.created_by=$1 AND ($2::uuid IS NULL OR (l.created_at,l.id)<
          (SELECT a.created_at,a.id FROM external_library_links a WHERE a.id=$2::uuid AND a.created_by=$1))
        ORDER BY l.created_at DESC,l.id DESC LIMIT $3
      `,[actor.userId,query.cursor??null,scanLimit+1]);
      const page = rows.slice(0,scanLimit);
      const projected=[];
      let consumed=0;
      for (const link of page) {
        if(consumed>0&&performance.now()>=deadline) break;
        consumed++;
        let status:ManagedStatus=link.revoked_at?"revoked":link.expired?"expired":"unavailable";
        let name:string|null=null;
        let canRead=false,allowUpload=false;
        if(!link.revoked_at&&!link.expired) {
          try {
            const {target,access}=await resolveDeliveryTarget(manager,link.library_id,link.folder,false);
            if(access.canPublish(link.folder,String(actor.userId))&&
               target.folderIdentity===link.folder_identity&&target.sourceIdentity===link.source_identity&&
               !isNfsSourceIdentity(target.sourceIdentity)) {
              this.libraries.checkSource(target.sourceIdentity);
              const deposit=link.can_deposit&&link.deposit_ready&&access.canUpload(link.folder,String(actor.userId))&&this.libraries.writerEnabled(target.sourceIdentity);
              if(await this.registry.isActive(link.token_hash.toString("hex"))&&(link.can_read||deposit)) {
                status="active";
                name=target.path.at(-1)??link.library_name;
                canRead=link.can_read;
                allowUpload=deposit;
              }
            }
          } catch { /* fail closed; an unavailable current target must not leak its name */ }
        }
        if((query.status==="all"||query.status===status)&&(!query.q|| (name??"").toLocaleLowerCase().includes(query.q.toLocaleLowerCase())||link.id.toLowerCase().includes(query.q.toLowerCase()))) {
          projected.push({id:link.id,kind:"external" as const,name,status,isFolder:true,allowUpload,canRead,
            protected:link.protected,expiresAt:link.expires_at,createdAt:link.created_at,
            downloadCount:null,maxDownloads:null,revocable:!link.revoked_at});
          if(projected.length===query.limit) break;
        }
      }
      await assertManagedOwner(manager,actor);
      // Advance after the last inspected row, including nonmatches; this
      // preserves results even when a bounded scan returns an empty page.
      return {items:projected,nextCursor:rows.length>consumed?page[consumed-1]!.id:null};
    });
  }

  async revoke(actor: UserInfo, id: string) {
    if (!externalLibraryId.test(id)) throw new NotFoundException();
    return this.db.transaction(async (manager) => {
      const current = await this.activeActor(
        manager,
        actor.userId,
        actor.sessionVersion,
        true,
      );
      const [row] = await manager.query<{ token_hash: Buffer }[]>(
        `SELECT token_hash FROM external_library_links WHERE id=$1::uuid AND revoked_at IS NULL
          AND (created_by=$2 OR EXISTS(SELECT 1 FROM users WHERE id=$2 AND role='ADMIN'))
          FOR UPDATE`,
        [id, current.userId],
      );
      if (!row) throw new NotFoundException();
      try {
        await this.registry.revoke(row.token_hash.toString("hex"));
      } catch {
        throw new ServiceUnavailableException(
          "External link registry unavailable",
        );
      }
      await manager.query(
        "UPDATE external_library_links SET revoked_at=clock_timestamp() WHERE id=$1::uuid",
        [id],
      );
      return { revoked: true };
    });
  }

  async discover(token: string, proof: string | undefined) {
    return this.db.transaction("REPEATABLE READ", async (manager) => {
      const link = await this.load(manager, token);
      this.checkProof(link, proof);
      const { target, access } = await resolveDeliveryTarget(
        manager,
        link.library_id,
        link.folder,
        false,
      );
      const actor = await this.activeActor(manager, link.created_by);
      const permission = access.canPublish(link.folder, String(actor.userId));
      if (
        !permission ||
        link.folder_identity !== target.folderIdentity ||
        link.source_identity !== target.sourceIdentity
      )
        throw new NotFoundException();
      if (isNfsSourceIdentity(target.sourceIdentity))
        throw new NotFoundException();
      this.libraries.checkSource(target.sourceIdentity);
      const deposit =
        link.can_deposit &&
        link.deposit_ready &&
        access.canUpload(link.folder, String(actor.userId)) &&
        this.libraries.writerEnabled(target.sourceIdentity);
      if (!link.can_read && !deposit) throw new NotFoundException();
      return { read: link.can_read, deposit };
    });
  }

  async unlock(token: string, password: unknown, ip: string) {
    if (typeof password !== "string" || Buffer.byteLength(password) > 64)
      throw new BadRequestException();
    const tokenKey = digest(token).toString("hex");
    this.takeAttempt("i:" + ip);
    this.takeAttempt("t:" + tokenKey);
    const link = await this.load(this.db.manager, token);
    if (
      link.password_hash &&
      !(await bcrypt.compare(password, link.password_hash))
    )
      throw new UnauthorizedException();
    const current = await this.load(this.db.manager, token);
    if (current.id !== link.id || current.password_hash !== link.password_hash)
      throw new NotFoundException();
    const expires = Math.min(Date.now() + hour, link.expires_at.getTime());
    return {
      proof: `${expires}.${this.sign(link, expires)}`,
      ttl: expires - Date.now(),
    };
  }

  async entries(
    token: string,
    proof: string | undefined,
    parent: string | undefined,
    offset: number,
  ) {
    if (parent !== undefined && !pathKey.test(parent))
      throw new NotFoundException();
    return this.db.transaction("REPEATABLE READ", async (manager) => {
      const grant = await this.authorize(
        manager,
        token,
        proof,
        "read",
        parent,
        false,
      );
      const list = await readNavigationSnapshot(
        manager,
        grant.link.library_id,
        String(grant.actor.userId),
        parent ?? grant.link.folder,
        offset,
        100,
        grant.link.folder,
      );
      if (!list) throw new NotFoundException();
      return {
        name: list.name,
        entries: list.entries,
        nextOffset: list.nextOffset,
      };
    });
  }

  async download(token: string, proof: string | undefined, file: string) {
    return this.libraries.openAuthorizedDownload(file, async (manager) => {
      const grant = await this.authorize(
        manager,
        token,
        proof,
        "read",
        undefined,
        false,
      );
      return {
        actor: grant.actor,
        id: grant.link.library_id,
        scopeRoot: grant.link.folder,
      };
    });
  }

  upload(token: string, proof: string | undefined, req: Request) {
    return this.deposits.upload(req, async (manager) => {
      const grant = await this.authorize(
        manager,
        token,
        proof,
        "deposit",
        undefined,
        true,
      );
      return {
        target: grant.target,
        principal: `g:${grant.link.id}`,
        guest: true,
        beforeNewCapture: async (requestId) => {
          try {
            await this.registry.reserve(
              grant.link.token_hash.toString("hex"),
              requestId,
            );
          } catch (error) {
            if (error instanceof GuestRegistryOperationExists)
              throw new ConflictException("This upload request already exists");
            throw new ServiceUnavailableException(
              "External link registry unavailable",
            );
          }
        },
      };
    });
  }

  private async authorize(
    manager: EntityManager,
    token: string,
    proof: string | undefined,
    kind: "read" | "deposit",
    parent: string | undefined,
    lock: boolean,
  ) {
    let link = await this.load(manager, token);
    this.checkProof(link, proof);
    const actor = await this.activeActor(
      manager,
      link.created_by,
      undefined,
      lock,
    );
    const { target, access } = await resolveDeliveryTarget(
      manager,
      link.library_id,
      link.folder,
      lock,
    );
    if (lock) {
      link = await this.load(manager, token, true);
      this.checkProof(link, proof);
    }
    const reader = String(actor.userId);
    if (isNfsSourceIdentity(target.sourceIdentity))
      throw new NotFoundException();
    this.libraries.checkSource(target.sourceIdentity);
    const allowed = decideGuestLibraryAccess(
      {
        sourceIdentity: link.source_identity,
        rootFolderId: link.folder,
        folderIdentity: link.folder_identity,
        creatorId: reader,
        read: link.can_read,
        deposit: link.can_deposit && link.deposit_ready,
        active: link.revoked_at === null,
        validUntilMs: link.expires_at.getTime(),
      },
      {
        sourceIdentity: target.sourceIdentity,
        folderIdentity: target.folderIdentity,
        creatorMayPublish: access.canPublish(link.folder, reader),
        verified: true,
        publisherReady:
          access.canUpload(link.folder, reader) &&
          this.libraries.writerEnabled(target.sourceIdentity),
      },
      {
        action: kind,
        folderId: parent ?? link.folder,
        nowMs: Date.now(),
        readInScope: access.canPublishInside(
          link.folder,
          parent ?? link.folder,
          reader,
        ),
      },
    );
    if (!allowed) throw new NotFoundException();
    return { actor, target, link };
  }

  private async activeActor(
    manager: EntityManager,
    id: number,
    version?: string,
    lock = false,
  ): Promise<UserInfo> {
    const [actor] = await manager.query<
      { id: number; email: string; sessionVersion: string }[]
    >(
      `SELECT id,email,"sessionVersion" FROM users WHERE id=$1 AND "isActive"
        AND ($2::bigint IS NULL OR "sessionVersion"=$2::bigint) ${lock ? "FOR SHARE" : ""}`,
      [id, version ?? null],
    );
    if (!actor) throw new NotFoundException();
    return {
      userId: actor.id,
      email: actor.email,
      sessionVersion: actor.sessionVersion,
    };
  }

  private async load(manager: EntityManager, token: string, lock = false) {
    const [link] = await manager.query<Link[]>(
      `SELECT l.*,encode(folder_key,'hex') AS folder,
        deposit_resume_at<=clock_timestamp() AS deposit_ready FROM external_library_links l
        WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at>clock_timestamp()
        AND EXISTS(SELECT 1 FROM external_libraries lib WHERE lib.id=l.library_id AND lib.enabled AND lib.management_pending IS NULL) ${lock ? "FOR SHARE" : ""}`,
      [digest(token)],
    );
    if (
      !link ||
      isNfsSourceIdentity(link.source_identity) ||
      !(await this.registry.isActive(link.token_hash.toString("hex")))
    )
      throw new NotFoundException();
    return link;
  }

  private sign(link: Link, expires: number) {
    const secret = this.config.get<string>("JWT_SECRET");
    if (!secret) throw new NotFoundException();
    return createHmac("sha256", secret)
      .update(
        JSON.stringify([
          "homecloud-external-guest-v1",
          link.id,
          link.token_hash.toString("hex"),
          link.password_hash,
          expires,
        ]),
      )
      .digest("hex");
  }

  private checkProof(link: Link, proof: string | undefined) {
    if (!link.password_hash) return;
    const match = /^([0-9]{13})\.([a-f0-9]{64})$/.exec(proof ?? "");
    const expires = Number(match?.[1]);
    if (
      !match ||
      expires <= Date.now() ||
      !timingSafeEqual(
        Buffer.from(match[2]!, "hex"),
        Buffer.from(this.sign(link, expires), "hex"),
      )
    ) {
      throw new UnauthorizedException();
    }
  }

  private takeAttempt(key: string) {
    const now = Date.now();
    for (const [k, v] of this.attempts)
      if (v.until <= now) this.attempts.delete(k);
    const entry = this.attempts.get(key);
    if ((entry?.count ?? 0) >= 15 || (!entry && this.attempts.size >= 2048))
      throw new HttpException("Try again later", HttpStatus.TOO_MANY_REQUESTS);
    this.attempts.set(key, {
      until: entry?.until ?? now + 10 * 60_000,
      count: (entry?.count ?? 0) + 1,
    });
  }
}
