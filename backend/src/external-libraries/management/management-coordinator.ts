import {
  BadRequestException,
  ServiceUnavailableException,
} from "@nestjs/common";
import type { UserInfo } from "../../auth/jwt.strategy";
import type { LibrarySnapshot } from "../library-index";
import {
  ManagementAdmission,
  type AuthorityReceipt,
} from "./management-admission";
import type { ManagementAuthorityClient } from "./management-client";

type Client = Pick<
  ManagementAuthorityClient,
  "fingerprint" | "bind" | "execute" | "inspect" | "seal"
> &
  Partial<
    Pick<
      ManagementAuthorityClient,
      "replacementSupported" | "stageReplacement" | "commitReplacement"
    >
  >;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const revision = /^(?:0|[1-9][0-9]{0,18})$/;
const unavailable = () =>
  new ServiceUnavailableException({
    code: "LIBRARY_AUTHORITY_UNAVAILABLE",
    message: "Management authority unavailable",
  });

/** No new mutation may be dispatched except once, immediately after a new
 * durable DB reservation. Repeated request or status uses native seal only: never dispatch mutation. */
export class ManagementCoordinator {
  private readonly working = new Set<string>();
  constructor(
    readonly admission: ManagementAdmission,
    private readonly find: (sourceIdentity: string) => Client | undefined,
    private readonly scan: (
      libraryId: string,
      operationId: string,
      sourceIdentity: string,
    ) => Promise<LibrarySnapshot>,
    private readonly verifyReader: (
      sourceIdentity: string,
    ) => Promise<void> = async () => {},
  ) {}
  private client(sourceIdentity: string) {
    const c = this.find(sourceIdentity);
    if (!c) throw unavailable();
    return c;
  }
  private same(sourceIdentity: string, client: Client): boolean {
    return this.find(sourceIdentity)?.fingerprint === client.fingerprint;
  }
  async manage(
    actor: UserInfo,
    id: string,
    input: unknown,
    body?: AsyncIterable<unknown>,
  ) {
    const replacing =
      !!input &&
      typeof input === "object" &&
      (input as { operation?: unknown }).operation === "replace";
    if (replacing !== (body !== undefined))
      throw new BadRequestException("Replacement stream required");
    const preflight = await this.admission.preflight(actor, id, input);
    const operationId = (input as { operationId: string }).operationId; // parsed strictly in preflight
    if (preflight.alreadyReserved) return this.status(actor, id, operationId);
    const client = this.client(preflight.sourceIdentity);
    await this.verifyReader(preflight.sourceIdentity);
    if (
      replacing &&
      (!client.stageReplacement ||
        !client.commitReplacement ||
        !client.replacementSupported ||
        !(await client.replacementSupported()))
    )
      throw unavailable();
    const proof = await client.bind(preflight);
    const capability = replacing
      ? { ...proof, replacementSupported: true as const }
      : proof;
    if (!this.same(preflight.sourceIdentity, client)) throw unavailable();
    const { request } = await this.admission.reserve(
      actor,
      id,
      input,
      capability,
    );
    if (!request) return this.status(actor, id, operationId);
    if (request.operationId !== operationId) throw unavailable();
    // The persistent receipt is now the sole authority to dispatch. A failure
    // below cannot release the journal through an unproved negative result.
    if (!this.same(preflight.sourceIdentity, client))
      return this.admission.status(actor, id, operationId);
    this.working.add(operationId);
    try {
      let receipt: AuthorityReceipt;
      try {
        if (replacing) {
          const stage = await client.stageReplacement!(request, body!);
          if (stage.state !== "staged") receipt = stage;
          else {
            await this.verifyReader(preflight.sourceIdentity);
            receipt = await this.admission.commitReplacement(
              actor,
              id,
              request,
              () => {
                if (!this.same(preflight.sourceIdentity, client))
                  throw unavailable();
                return client.commitReplacement!(request, stage.identity);
              },
            );
          }
        } else receipt = await client.execute(request);
      } catch {
        if (!this.same(preflight.sourceIdentity, client))
          return this.admission.status(actor, id, operationId);
        try {
          // If the stage ACK or fresh authority was lost, seal cancels the
          // private stage. If commit actually won, the same seal inspects the
          // durable exchanged identities. A commit is never replayed.
          receipt = replacing
            ? await client.seal(request)
            : await client.inspect(operationId);
        } catch {
          return this.admission.status(actor, id, operationId);
        }
      }
      await this.settle(
        id,
        preflight.sourceIdentity,
        operationId,
        receipt,
        client,
      );
    } finally {
      this.working.delete(operationId);
    }
    return this.admission.status(actor, id, operationId);
  }
  async status(actor: UserInfo, id: string, operationId: string) {
    const current = await this.admission.ownerOperation(actor, id, operationId);
    await this.recover(id, current);
    return this.admission.status(actor, id, operationId);
  }
  async adminRecover(actor: UserInfo, id: string, input: unknown) {
    if (
      !input ||
      typeof input !== "object" ||
      Array.isArray(input) ||
      Object.keys(input).length !== 1 ||
      !Object.prototype.hasOwnProperty.call(input, "operationId") ||
      typeof (input as { operationId?: unknown }).operationId !== "string" ||
      !uuid.test((input as { operationId: string }).operationId)
    )
      throw new BadRequestException();
    const operationId = (input as { operationId: string }).operationId;
    const current = await this.admission.adminRecoveryOperation(
      actor,
      id,
      operationId,
    );
    await this.recover(id, current);
    const latest = await this.admission.adminRecoveryOperation(
      actor,
      id,
      operationId,
      false,
    );
    return { operationId, state: latest.state };
  }
  private async recover(
    id: string,
    current:
      | Awaited<ReturnType<ManagementAdmission["ownerOperation"]>>
      | Awaited<ReturnType<ManagementAdmission["adminRecoveryOperation"]>>,
  ) {
    const { operationId } = current;
    if (
      current.state === "reconciled" ||
      current.state === "rejected" ||
      !current.request ||
      this.working.has(operationId)
    )
      return;
    const client = this.find(current.sourceIdentity);
    if (!client) return;
    this.working.add(operationId);
    try {
      let receipt: AuthorityReceipt;
      try {
        // Seal is an atomic no-mutation tombstone exactly correlated to the
        // durable authenticated request. A delayed original execute cannot
        // create a new record after the authority has sealed the UUID.
        receipt = await client.seal(current.request);
      } catch {
        return;
      }
      await this.settle(
        id,
        current.sourceIdentity,
        operationId,
        receipt,
        client,
      );
    } finally {
      this.working.delete(operationId);
    }
  }
  private async settle(
    id: string,
    sourceIdentity: string,
    operationId: string,
    receipt: AuthorityReceipt,
    client: Client,
  ) {
    try {
      if (
        receipt.operationId !== operationId ||
        !this.same(sourceIdentity, client)
      )
        return;
      // Pending/ambiguous never claims a completed scan; the root proof is
      // enough to persist an opaque ambiguous state while retaining the fence.
      const snapshot =
        receipt.state === "pending" || receipt.state === "ambiguous"
          ? { sourceIdentity, entries: [] }
          : await this.scan(id, operationId, sourceIdentity);
      if (!this.same(sourceIdentity, client)) return;
      const context = await this.admission.reconciliationCandidates(
        id,
        receipt,
        snapshot,
      );
      const proof = await client.bind(context);
      if (!this.same(sourceIdentity, client)) return;
      await this.admission.reconcile(id, receipt, snapshot, proof);
    } catch {
      // Lost ACK, divergent scan, unavailable mount/profile or SQL conflict:
      // retain the unresolved DB fence. A later owner status can inspect and
      // reconcile; neither blindly replay nor hide the original journal.
    }
  }
  async trash(actor: UserInfo, id: string, offset = 0) {
    const context = await this.admission.trashCandidates(actor, id, offset),
      client = this.client(context.sourceIdentity);
    await this.verifyReader(context.sourceIdentity);
    const proof = await client.bind(context);
    if (!this.same(context.sourceIdentity, client)) throw unavailable();
    const page = await this.admission.listTrash(actor, id, proof, offset);
    return {
      ...page,
      generation: context.generation,
      revision: context.revision,
    };
  }
  async configure(actor: UserInfo, id: string, input: unknown) {
    if (
      !input ||
      typeof input !== "object" ||
      Array.isArray(input) ||
      Object.keys(input).length !== 3
    )
      throw new BadRequestException();
    const value = input as {
      enabled: boolean;
      expectedRevision: string;
      expectedGeneration: string;
    };
    if (
      typeof value.enabled !== "boolean" ||
      typeof value.expectedRevision !== "string" ||
      !revision.test(value.expectedRevision) ||
      typeof value.expectedGeneration !== "string" ||
      !uuid.test(value.expectedGeneration)
    )
      throw new BadRequestException();
    if (value.enabled === false)
      return this.admission.configure(actor, id, value);
    const context = await this.admission.adminCandidates(actor, id),
      client = this.client(context.sourceIdentity);
    await this.verifyReader(context.sourceIdentity);
    const proof = await client.bind(context);
    if (!this.same(context.sourceIdentity, client)) throw unavailable();
    return this.admission.configure(actor, id, value, proof);
  }
  async policy(actor: UserInfo, id: string, folderId: string, input: unknown) {
    if (
      !input ||
      typeof input !== "object" ||
      Array.isArray(input) ||
      Object.keys(input).length !== 4
    )
      throw new BadRequestException();
    const value = input as {
      expectedIdentity: string;
      expectedRevision: string;
      expectedGeneration: string;
      manageUsers: number[] | null;
    };
    if (
      typeof value.expectedIdentity !== "string" ||
      !value.expectedIdentity ||
      value.expectedIdentity.length > 240 ||
      typeof value.expectedRevision !== "string" ||
      !revision.test(value.expectedRevision) ||
      typeof value.expectedGeneration !== "string" ||
      !uuid.test(value.expectedGeneration) ||
      (value.manageUsers !== null &&
        (!Array.isArray(value.manageUsers) ||
          value.manageUsers.length > 1000 ||
          value.manageUsers.some(
            (n) =>
              typeof n !== "number" ||
              !Number.isSafeInteger(n) ||
              n < 1 ||
              n > 2147483647,
          )))
    )
      throw new BadRequestException();
    const context = await this.admission.adminCandidates(actor, id, folderId),
      client = this.client(context.sourceIdentity);
    await this.verifyReader(context.sourceIdentity);
    const proof = await client.bind(context);
    if (!this.same(context.sourceIdentity, client)) throw unavailable();
    return this.admission.setManagePolicy(actor, id, folderId, value, proof);
  }
}
