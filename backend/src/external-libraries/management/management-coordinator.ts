import {
  BadRequestException,
  ServiceUnavailableException,
} from "@nestjs/common";
import type { UserInfo } from "../../auth/jwt.strategy";
import type { LibrarySnapshot } from "../library-index";
import {
  ManagementAdmission,
  type AuthorityReceipt,
  type Capture,
} from "./management-admission";
import type { ManagementAuthorityClient } from "./management-client";

type Client = Pick<
  ManagementAuthorityClient,
  "fingerprint" | "bind" | "execute" | "inspect" | "seal"
> &
  Partial<
    Pick<
      ManagementAuthorityClient,
      | "replacementSupported"
      | "stageReplacement"
      | "commitReplacement"
      | "capture"
      | "commitCapture"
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
  private captureClient(capture: Capture) {
    const client = this.client(capture.source_identity);
    if (
      client.fingerprint !== capture.authority_fingerprint ||
      !client.capture ||
      !client.commitCapture
    )
      throw unavailable();
    return client;
  }
  private commandFor(capture: Capture, generation: string | null) {
    if (!generation) throw unavailable();
    return { ...capture.client_input, expectedGeneration: generation };
  }
  async beginCapture(actor: UserInfo, id: string, input: unknown) {
    const preflight = await this.admission.preflight(actor, id, input);
    const operationId = (input as { operationId: string }).operationId;
    if (preflight.alreadyReserved) return this.status(actor, id, operationId);
    const client = this.client(preflight.sourceIdentity);
    if (
      !client.capture ||
      !client.commitCapture ||
      !client.replacementSupported ||
      !(await client.replacementSupported(true))
    )
      throw unavailable();
    await this.verifyReader(preflight.sourceIdentity);
    const proof = await client.bind(preflight);
    if (!this.same(preflight.sourceIdentity, client)) throw unavailable();
    const capture = await this.admission.openCapture(
      actor,
      id,
      input,
      { ...proof, replacementSupported: true },
      client.fingerprint,
    );
    if (capture.phase !== "active")
      return { operationId, state: capture.phase, offset: 0 };
    const receipt = await client.capture("begin", operationId, capture.request);
    if (receipt.state === "cancelled")
      await this.admission.touchCapture(capture, "cancelled");
    return {
      operationId: receipt.operationId,
      state: receipt.state,
      offset: receipt.offset,
    };
  }
  async captureAction(
    actor: UserInfo,
    id: string,
    operationId: string,
    action: "status" | "verify" | "cancel" | "chunk" | "resume",
    chunk?: {
      offset: number;
      bytes: number;
      sha256: string;
      body: AsyncIterable<unknown>;
    },
  ) {
    const { capture, enabled, operation, generation } =
      await this.admission.captureForActor(actor, id, operationId);
    if (operation) {
      const status = await this.status(actor, id, operationId);
      if (status.state === "reconciled" || status.state === "rejected") {
        try {
          const client = this.captureClient(capture);
          const cleanup = await client.capture!("cancel", operationId);
          if (
            this.same(capture.source_identity, client) &&
            ["cancelled", "finished"].includes(cleanup.state)
          )
            await this.admission.touchCapture(capture, "finished");
        } catch {
          /* Report the verified DB result; reaper retains durable cleanup. */
        }
      }
      return status;
    }
    if (capture.phase !== "active")
      return { operationId, state: capture.phase, offset: 0 };
    const client = this.captureClient(capture);
    if (
      action === "chunk" &&
      (!chunk ||
        chunk.offset % (8 * 1024 ** 2) !== 0 ||
        chunk.bytes !==
          Math.min(8 * 1024 ** 2, capture.request.contentBytes! - chunk.offset))
    )
      throw new BadRequestException("Invalid capture part");
    if (action !== "cancel" && action !== "status") {
      if (!enabled) throw unavailable();
      const preflight = await this.admission.preflight(
        actor,
        id,
        this.commandFor(capture, generation),
      );
      if (
        preflight.alreadyReserved ||
        preflight.sourceIdentity !== capture.source_identity
      )
        throw unavailable();
      await this.verifyReader(capture.source_identity);
      const proof = await client.bind(preflight);
      if (!this.same(capture.source_identity, client)) throw unavailable();
      // Fresh actor, folder ACL and target identity immediately before each
      // private write/verification; no lock is held for transfer itself.
      await this.admission.authorizeCapture(actor, id, capture, proof);
    } else await this.verifyReader(capture.source_identity);
    const receipt = await client.capture!(
      action === "resume" ? "begin" : action,
      operationId,
      action === "resume" ? capture.request : undefined,
      chunk,
    );
    if (!this.same(capture.source_identity, client)) throw unavailable();
    if (receipt.state === "cancelled")
      await this.admission.touchCapture(capture, "cancelled");
    else if (
      action !== "status" &&
      ["receiving", "captured", "allocating", "verifying"].includes(
        receipt.state,
      )
    )
      await this.admission.touchCapture(capture);
    return {
      operationId: receipt.operationId,
      state: receipt.state,
      offset: receipt.offset,
    };
  }
  async finishCapture(actor: UserInfo, id: string, operationId: string) {
    const { capture, generation, enabled, operation } =
      await this.admission.captureForActor(actor, id, operationId);
    if (operation) return this.captureAction(actor, id, operationId, "status");
    if (!enabled || capture.phase !== "active") throw unavailable();
    const client = this.captureClient(capture);
    await this.verifyReader(capture.source_identity);
    const stage = await client.capture!("status", operationId);
    if (stage.state !== "captured" || !stage.identity) throw unavailable();
    const input = this.commandFor(capture, generation);
    const preflight = await this.admission.preflight(actor, id, input);
    if (preflight.alreadyReserved) return this.status(actor, id, operationId);
    if (
      preflight.sourceIdentity !== capture.source_identity ||
      !this.same(capture.source_identity, client)
    )
      throw unavailable();
    const proof = await client.bind(preflight);
    if (!this.same(capture.source_identity, client)) throw unavailable();
    const { request } = await this.admission.reserve(
      actor,
      id,
      input,
      { ...proof, replacementSupported: true },
      capture,
    );
    if (!request) return this.status(actor, id, operationId);
    this.working.add(operationId);
    try {
      let receipt: AuthorityReceipt;
      try {
        receipt = await this.admission.commitReplacement(
          actor,
          id,
          request,
          () => {
            if (!this.same(capture.source_identity, client))
              throw unavailable();
            return client.commitCapture!(request, stage.identity!);
          },
        );
      } catch {
        if (!this.same(capture.source_identity, client))
          return this.admission.status(actor, id, operationId);
        receipt = await client.seal(request);
      }
      await this.settle(
        id,
        capture.source_identity,
        operationId,
        receipt,
        client,
      );
    } finally {
      this.working.delete(operationId);
    }
    const status = await this.admission.status(actor, id, operationId);
    if (status.state === "reconciled" || status.state === "rejected") {
      if (status.state === "rejected") {
        try {
          const discarded = await client.capture!("cancel", operationId);
          if (
            !this.same(capture.source_identity, client) ||
            (discarded.state !== "cancelled" && discarded.state !== "finished")
          )
            return status;
        } catch {
          return status;
        }
      }
      await this.admission.touchCapture(capture, "finished");
    }
    return status;
  }
  async expireCaptures() {
    for (const capture of await this.admission.expiredCaptures()) {
      try {
        const client = this.captureClient(capture);
        const nativeStatus = await client.capture!(
          "status",
          capture.operation_id,
        );
        // Long, actively progressing native readback is not an idle capture.
        if (
          nativeStatus.state === "verifying" &&
          this.same(capture.source_identity, client)
        ) {
          await this.admission.touchCapture(capture);
          continue;
        }
        const receipt = await client.capture!("cancel", capture.operation_id);
        if (
          this.same(capture.source_identity, client) &&
          ["cancelled", "finished"].includes(receipt.state)
        )
          await this.admission.touchCapture(
            capture,
            receipt.state === "finished" ? "finished" : "cancelled",
          );
      } catch {
        /* Leave the durable binding if source cannot be proved. */
      }
    }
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
