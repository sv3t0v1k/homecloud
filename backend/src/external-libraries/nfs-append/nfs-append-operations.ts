import {
  parseCaptureJournal,
  isCaptureAction,
  captureClaimDigest,
  capturePublicationDigest,
  isCapturePublicationAction,
  type CaptureJournal,
} from "./nfs-append-capture-journal";
import {
  nextCaptureCursor,
  parseCaptureCursor,
  classifyCaptureChunk,
} from "./nfs-append-capture-cursor";
import { isAppendOwnerId } from "./nfs-append-owner";
import { randomUUID } from "node:crypto";
import type { DataSource, EntityManager } from "typeorm";
import {
  reserveAppend,
  parseAppendReservation,
  parsePreparedAppend,
  createAppendPublishIntent,
  parseAppendPublishIntent,
  createAppendConflictDiscard,
  type AppendReservation,
  type PreparedAppend,
  type AppendPublishIntent,
} from "./nfs-append-intent";
import type { NfsAppendSource } from "./nfs-append-profile";
import {
  parseAppendWorkerClaim,
  isReapedAppendChild,
  type AppendWorkerClaim,
  type AppendWorkerAction,
  type ReapedAppendChild,
} from "./nfs-append-supervision";
import { isWriterSocketReap } from "./nfs-append-writer-client";
import { NFS_APPEND_PENDING_READ_LIMIT } from "./nfs-append-read-policy";

import { NFS_APPEND_OPERATIONS_TABLE as TABLE } from "./nfs-append-schema";
export { createNfsAppendOperationsSchema } from "./nfs-append-schema";
export type AppendPhase =
  "reserved" | "prepared" | "publishing" | "done" | "cancelled";
type HoldReason = "partial-stage" | "conflict" | "uncertain" | null;
type Recovery =
  "retry-exact-intent" | "conflict-keep-stage" | "uncertain" | null;
interface Admission {
  readonly authorizationId: string;
  readonly accessRevision: string;
}
interface BoundAdmission extends Admission {
  readonly generationId: string;
}
type AppendProtocol = "append-v3" | "append-resumable-v1";
export interface AppendOperation {
  readonly capture?: CaptureJournal;
  readonly reservation: AppendReservation;
  readonly prepared: PreparedAppend | null;
  readonly intent: AppendPublishIntent | null;
  readonly claim: AppendWorkerClaim | null;
  readonly phase: AppendPhase;
  readonly revision: string;
  readonly stageAllowed: boolean;
  readonly linkAllowed: boolean;
  readonly holdReason: HoldReason;
  readonly recovery: Recovery;
  readonly admission: BoundAdmission | null;
  readonly conflictFinalHandleSha256: string | null;
  readonly conflictDiscardApproved: boolean;
}
export interface AppendOperationRef {
  readonly operationId: string;
  readonly ownerId: string;
}
export type AppendAuthorize = (
  manager: EntityManager,
  op: AppendOperation,
) => Promise<Admission | null>;
// Trusted DB-only owner/ACL/quota/maintenance guard at EVERY raw CREATE admission.
export type AppendAuthorizeReserve = (
  manager: EntityManager,
  reservation: AppendReservation,
) => Promise<boolean>;
export type AppendAuthorizeStage = (
  manager: EntityManager,
  op: AppendOperation,
) => Promise<boolean>;
// Must attest old generation permanently retired/no future launches and all
// children truly gone, not elapsed time/lease expiry or one absent PID.
// No default or shipping implementation: future host boundary must supply
// a verified authority. Only injected internal dependency, never request input.
export type AppendGenerationReapVerifier = (
  claim: AppendWorkerClaim,
) => Promise<boolean>;
const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const sha = /^[0-9a-f]{64}$/;
function invalid(): never {
  throw Error("NFS append operation unavailable");
}
function check(v: unknown): asserts v {
  if (!v) invalid();
}
function isUuid(v: unknown): v is string {
  return typeof v === "string" && uuid.test(v);
}
function rev(v: unknown): v is string {
  return (
    typeof v === "string" &&
    /^(0|[1-9][0-9]{0,18})$/.test(v) &&
    BigInt(v) <= 9223372036854775807n
  );
}
function next(v: string): string {
  const n = (BigInt(v) + 1n).toString();
  check(rev(n));
  return n;
}
function record(
  input: unknown,
  keys: readonly string[],
): Record<string, unknown> {
  check(
    input &&
      typeof input === "object" &&
      !Array.isArray(input) &&
      Object.keys(input).length === keys.length &&
      keys.every((key) => Object.hasOwn(input, key)),
  );
  return input as Record<string, unknown>;
}
function reference(input: AppendOperationRef): AppendOperationRef {
  const r = record(input, ["operationId", "ownerId"]);
  check(isUuid(r.operationId) && isAppendOwnerId(r.ownerId));
  return { operationId: r.operationId, ownerId: r.ownerId };
}
function parseAdmission(input: unknown): Admission {
  const a = record(input, ["authorizationId", "accessRevision"]);
  check(
    isUuid(a.authorizationId) &&
      typeof a.accessRevision === "string" &&
      /^(0|[1-9][0-9]{0,19})$/.test(a.accessRevision) &&
      BigInt(a.accessRevision) <= 0xffffffffffffffffn,
  );
  return Object.freeze({
    authorizationId: a.authorizationId,
    accessRevision: a.accessRevision,
  });
}
function parseBoundAdmission(input: unknown): BoundAdmission {
  const a = record(input, [
    "authorizationId",
    "accessRevision",
    "generationId",
  ]);
  check(isUuid(a.generationId));
  return Object.freeze({
    ...parseAdmission({
      authorizationId: a.authorizationId,
      accessRevision: a.accessRevision,
    }),
    generationId: a.generationId,
  });
}
function sameReservation(a: AppendReservation, b: AppendReservation): boolean {
  return (
    a.operationId === b.operationId &&
    a.ownerId === b.ownerId &&
    a.sourceIdentity === b.sourceIdentity &&
    a.stageName === b.stageName &&
    a.finalName === b.finalName &&
    a.sha256 === b.sha256 &&
    a.size === b.size
  );
}
function samePrepared(a: PreparedAppend, b: PreparedAppend): boolean {
  return (
    a.stageHandleSha256 === b.stageHandleSha256 &&
    sameReservation(a.reservation, b.reservation)
  );
}
function sameClaim(a: AppendWorkerClaim, b: AppendWorkerClaim): boolean {
  return (
    a.claimId === b.claimId &&
    a.operationId === b.operationId &&
    a.ownerId === b.ownerId &&
    a.sourceIdentity === b.sourceIdentity &&
    a.generationId === b.generationId &&
    a.action === b.action &&
    a.revision === b.revision &&
    a.intentDigest === b.intentDigest
  );
}
function publicationDigest(
  reservation: AppendReservation,
  capture: CaptureJournal | undefined,
  action: AppendWorkerAction,
  digest: string | null,
): string | null {
  if (!capture) return digest;
  check(isCapturePublicationAction(action) && digest);
  return capturePublicationDigest(reservation, capture, action, digest);
}
function decode(
  profile: NfsAppendSource,
  row: Record<string, unknown>,
  protocol: AppendProtocol,
): AppendOperation {
  check(
    row.protocol === protocol &&
      (protocol === "append-v3" ? row.capture === null : row.capture !== null),
  );
  const reservation = parseAppendReservation(profile, row.reservation);
  check(
    row.operation_id === reservation.operationId &&
      String(row.owner_id) === reservation.ownerId &&
      row.source_identity === reservation.sourceIdentity &&
      row.stage_name === reservation.stageName &&
      rev(row.revision),
  );
  const capture =
    protocol === "append-resumable-v1"
      ? parseCaptureJournal(profile, reservation, row.capture)
      : undefined;
  const prepared =
    row.prepared === null ? null : parsePreparedAppend(profile, row.prepared);
  check(!prepared || sameReservation(prepared.reservation, reservation));
  const intent =
    row.intent === null ? null : parseAppendPublishIntent(profile, row.intent);
  check(!intent || (prepared && samePrepared(intent.prepared, prepared)));
  const admission =
    row.admission === null ? null : parseBoundAdmission(row.admission);
  const phase = row.phase;
  const foreign = row.conflict_final_handle_sha256,
    discardApproved = row.conflict_discard_approved;
  check(
    (foreign === null || typeof foreign === "string") &&
      typeof discardApproved === "boolean",
  );
  const discard =
    foreign !== null
      ? createAppendConflictDiscard(profile, intent, foreign)
      : null;
  check(
    !discardApproved ||
      (discard && (phase === "publishing" || phase === "cancelled")),
  );
  check(
    !discard ||
      phase === "publishing" ||
      (phase === "cancelled" && discardApproved),
  );
  check(
    ((phase === "reserved" || (phase === "cancelled" && !discardApproved)) &&
      !prepared &&
      !intent &&
      !admission) ||
      (phase === "prepared" && prepared && !intent && !admission) ||
      ((phase === "publishing" ||
        phase === "done" ||
        (phase === "cancelled" && discardApproved)) &&
        prepared &&
        intent &&
        admission),
  );
  const claim = row.claim === null ? null : parseAppendWorkerClaim(row.claim);
  if (claim)
    check(
      claim.operationId === reservation.operationId &&
        claim.ownerId === reservation.ownerId &&
        claim.sourceIdentity === reservation.sourceIdentity &&
        claim.revision === row.revision &&
        claim.intentDigest ===
          (claim.action === "discard-conflict"
            ? publicationDigest(
                reservation,
                capture,
                claim.action,
                discard?.discardDigest ?? null,
              )
            : isCaptureAction(claim.action) && capture
              ? captureClaimDigest(reservation, capture, claim.action)
              : publicationDigest(
                  reservation,
                  capture,
                  claim.action,
                  intent?.intentDigest ?? null,
                )) &&
        (claim.action !== "link" ||
          admission?.generationId === claim.generationId) &&
        ((phase === "reserved" &&
          (capture
            ? isCaptureAction(claim.action)
            : claim.action === "stage" || claim.action === "inspect")) ||
          (phase === "publishing" &&
            (discardApproved
              ? claim.action === "discard-conflict"
              : claim.action === "link" || claim.action === "reconcile"))),
    );
  const holdReason = row.hold_reason,
    recovery = row.recovery;
  check(
    holdReason === null ||
      holdReason === "partial-stage" ||
      holdReason === "conflict" ||
      holdReason === "uncertain",
  );
  check(
    recovery === null ||
      recovery === "retry-exact-intent" ||
      recovery === "conflict-keep-stage" ||
      recovery === "uncertain",
  );
  check(
    typeof row.stage_allowed === "boolean" &&
      typeof row.link_allowed === "boolean",
  );
  check(!row.stage_allowed || (phase === "reserved" && !claim && !holdReason));
  check(
    !row.link_allowed ||
      (phase === "publishing" && !claim && !holdReason && !discardApproved),
  );
  check(!discardApproved || (!row.stage_allowed && !row.link_allowed));
  check(
    discardApproved ||
      !discard ||
      (phase === "publishing" &&
        !claim &&
        holdReason === "conflict" &&
        recovery === "conflict-keep-stage"),
  );
  check(
    (phase !== "done" && phase !== "cancelled") ||
      (!claim &&
        !holdReason &&
        !recovery &&
        !row.stage_allowed &&
        !row.link_allowed),
  );
  if (capture) {
    check(
      !row.stage_allowed &&
        (!prepared ||
          (capture.allocated &&
            capture.cursor.offset === reservation.size &&
            capture.stageHandleSha256 === prepared.stageHandleSha256 &&
            !capture.pendingPart &&
            !capture.cancelRequested)),
    );
    check(phase !== "cancelled" || discardApproved || capture.cancelRequested);
  }
  return Object.freeze({
    ...(capture ? { capture } : {}),
    reservation,
    prepared,
    intent,
    admission,
    claim,
    phase,
    revision: row.revision,
    stageAllowed: row.stage_allowed,
    linkAllowed: row.link_allowed,
    holdReason,
    recovery,
    conflictFinalHandleSha256: foreign,
    conflictDiscardApproved: discardApproved,
  });
}
type Patch = Partial<
  Pick<
    AppendOperation,
    | "capture"
    | "phase"
    | "prepared"
    | "intent"
    | "admission"
    | "claim"
    | "stageAllowed"
    | "linkAllowed"
    | "holdReason"
    | "recovery"
    | "conflictFinalHandleSha256"
    | "conflictDiscardApproved"
  >
>;
function json(value: unknown): string | null {
  return value === null ? null : JSON.stringify(value);
}
function ref(o: AppendOperation): AppendOperationRef {
  return {
    operationId: o.reservation.operationId,
    ownerId: o.reservation.ownerId,
  };
}
export class AppendOperationRepository {
  constructor(
    private readonly db: DataSource,
    private readonly verifyGenerationReap?: AppendGenerationReapVerifier,
    private readonly authorizeStage?: AppendAuthorizeStage,
    private readonly authorizeReserve?: AppendAuthorizeReserve,
    private readonly protocol: AppendProtocol = "append-v3",
  ) {}
  private async read(
    manager: EntityManager,
    profile: NfsAppendSource,
    input: AppendOperationRef,
    lock: boolean,
  ): Promise<AppendOperation | null> {
    const r = reference(input);
    const rows: Record<string, unknown>[] = await manager.query(
      `SELECT * FROM ${TABLE}
      WHERE operation_id=$1::uuid AND owner_id=$2::integer AND source_identity=$3 AND protocol=$4${lock ? " FOR UPDATE" : ""}`,
      [r.operationId, r.ownerId, profile.identity, this.protocol],
    );
    check(rows.length <= 1);
    return rows.length ? decode(profile, rows[0], this.protocol) : null;
  }
  async load(
    profile: NfsAppendSource,
    input: AppendOperationRef,
  ): Promise<AppendOperation | null> {
    return this.read(this.db.manager, profile, input, false);
  }
  async reserve(
    profile: NfsAppendSource,
    ownerId: string,
    input: unknown,
  ): Promise<AppendOperation> {
    const data = record(input, ["operationId", "finalName", "sha256", "size"]);
    check(isAppendOwnerId(ownerId));
    const r = reserveAppend(profile, { ...data, ownerId });
    const capture =
      this.protocol === "append-resumable-v1"
        ? parseCaptureJournal(profile, r, {
            stageHandleSha256: null,
            allocated: false,
            cursor: { size: r.size, offset: "0", last: null },
            pendingPart: null,
            cancelRequested: false,
          })
        : null;
    return this.db.transaction(async (m) => {
      await m.query(
        `INSERT INTO ${TABLE}(operation_id,owner_id,source_identity,stage_name,reservation,protocol,capture,stage_allowed)
        VALUES($1::uuid,$2::integer,$3,$4,$5::jsonb,$6,$7::jsonb,$8) ON CONFLICT DO NOTHING`,
        [
          r.operationId,
          r.ownerId,
          r.sourceIdentity,
          r.stageName,
          json(r),
          this.protocol,
          json(capture),
          !capture,
        ],
      );
      const existing = await this.read(
        m,
        profile,
        { operationId: r.operationId, ownerId },
        true,
      );
      check(existing && sameReservation(existing.reservation, r));
      // Same lock order as stage/LINK: operation, owner, library. The row is
      // uncommitted until approval; a denied callback rolls back insertion.
      check(
        this.authorizeReserve && (await this.authorizeReserve(m, r)) === true,
      );
      return existing;
    });
  }
  private async locked<T>(
    profile: NfsAppendSource,
    input: AppendOperationRef,
    expectedRevision: string,
    body: (manager: EntityManager, current: AppendOperation) => Promise<T>,
  ): Promise<T> {
    check(rev(expectedRevision));
    return this.db.transaction(async (m) => {
      const current = await this.read(m, profile, input, true);
      check(current && current.revision === expectedRevision);
      return body(m, current);
    });
  }
  private async save(
    m: EntityManager,
    profile: NfsAppendSource,
    current: AppendOperation,
    patch: Patch,
  ): Promise<AppendOperation> {
    const n = { ...current, ...patch, revision: next(current.revision) };
    const { operationId, ownerId } = ref(current);
    const rows: Record<string, unknown>[] = await m.query(
      `WITH changed AS (
      UPDATE ${TABLE} SET phase=$1,prepared=$2::jsonb,intent=$3::jsonb,admission=$4::jsonb,claim=$5::jsonb,
        stage_allowed=$6,link_allowed=$7,hold_reason=$8,recovery=$9,conflict_final_handle_sha256=$10,conflict_discard_approved=$11,capture=$17::jsonb,revision=revision+1
      WHERE operation_id=$12::uuid AND owner_id=$13::integer AND source_identity=$14 AND revision=$15::bigint AND protocol=$16 RETURNING *
    ) SELECT * FROM changed`,
      [
        n.phase,
        json(n.prepared),
        json(n.intent),
        json(n.admission),
        json(n.claim),
        n.stageAllowed,
        n.linkAllowed,
        n.holdReason,
        n.recovery,
        n.conflictFinalHandleSha256,
        n.conflictDiscardApproved,
        operationId,
        ownerId,
        profile.identity,
        current.revision,
        this.protocol,
        json(n.capture ?? null),
      ],
    );
    check(rows.length === 1);
    return decode(profile, rows[0], this.protocol);
  }
  // Empty only: stageAllowed is created by the original reservation or an
  // exact post-reap missing-stage proof. No cleanup or NAS work is permitted.
  async cancelReserved(
    profile: NfsAppendSource,
    input: AppendOperationRef,
    revision: string,
    authorize: AppendAuthorizeStage,
  ): Promise<AppendOperation> {
    return this.locked(profile, input, revision, async (m, o) => {
      check(
        !o.capture &&
          o.phase === "reserved" &&
          o.stageAllowed &&
          !o.claim &&
          !o.prepared &&
          !o.intent &&
          !o.admission &&
          !o.linkAllowed &&
          !o.holdReason &&
          !o.recovery,
      );
      check(
        typeof authorize === "function" && (await authorize(m, o)) === true,
      );
      return this.save(m, profile, o, {
        phase: "cancelled",
        stageAllowed: false,
      });
    });
  }
  async claim(
    profile: NfsAppendSource,
    input: AppendOperationRef,
    revision: string,
    generationId: string,
    action: AppendWorkerAction,
  ): Promise<AppendOperation> {
    return this.locked(profile, input, revision, async (m, o) => {
      check(
        !o.claim &&
          isUuid(generationId) &&
          !o.conflictDiscardApproved &&
          action !== "discard-conflict" &&
          !isCaptureAction(action),
      );
      // Future caller must revalidate owner/ACL/quota/maintenance before every
      // stage claim, even after verified missing. This store is not an API.
      if (o.phase === "reserved")
        check(
          !o.capture &&
            (action === "inspect" ||
              (action === "stage" && o.stageAllowed && !o.holdReason)),
        );
      else if (o.phase === "publishing")
        check(
          action === "reconcile" ||
            (action === "link" &&
              o.linkAllowed &&
              !o.holdReason &&
              o.admission?.generationId === generationId),
        );
      else invalid();
      if (action === "stage") {
        check(this.authorizeStage);
        check((await this.authorizeStage(m, o)) === true);
      }
      const claim = parseAppendWorkerClaim({
        claimId: randomUUID(),
        operationId: o.reservation.operationId,
        ownerId: o.reservation.ownerId,
        sourceIdentity: profile.identity,
        generationId,
        action,
        revision: next(o.revision),
        intentDigest: publicationDigest(
          o.reservation,
          o.capture,
          action,
          o.intent?.intentDigest ?? null,
        ),
      });
      // Consumption BEFORE dispatch. A missing reply never re-enables raw
      // stage/create or LINK; a new inspection/reconcile proof is mandatory.
      return this.save(m, profile, o, {
        claim,
        stageAllowed: false,
        linkAllowed: false,
        holdReason: null,
        recovery: null,
        conflictFinalHandleSha256: null,
      });
    });
  }
  // Before any CREATE there is nothing to delete. Unknown CREATE stays held;
  // it is never converted into an empty cancellation on elapsed time alone.
  async cancelEmptyCapture(
    profile: NfsAppendSource,
    input: AppendOperationRef,
    revision: string,
    authorize: AppendAuthorizeStage,
  ): Promise<AppendOperation> {
    return this.locked(profile, input, revision, async (m, o) => {
      check(
        o.phase === "reserved" &&
          o.capture &&
          !o.claim &&
          !o.capture.stageHandleSha256 &&
          !o.holdReason &&
          !o.capture.cancelRequested &&
          typeof authorize === "function" &&
          (await authorize(m, o)) === true,
      );
      return this.save(m, profile, o, {
        phase: "cancelled",
        capture: { ...o.capture, cancelRequested: true },
      });
    });
  }
  // Every physical step consumes a fresh generation-bound claim. Preserve a
  // pending part across a lost ACK; a different part must never replace it.
  async claimCapture(
    profile: NfsAppendSource,
    input: AppendOperationRef,
    revision: string,
    generationId: string,
    action: AppendWorkerAction,
    part?: unknown,
    authorizeCancel?: AppendAuthorizeStage,
  ): Promise<AppendOperation> {
    return this.locked(profile, input, revision, async (m, o) => {
      check(
        this.protocol === "append-resumable-v1" &&
          o.capture &&
          (o.phase === "reserved" ||
            (o.phase === "prepared" && action === "capture-cancel")) &&
          !o.claim &&
          isUuid(generationId) &&
          isCaptureAction(action),
      );
      let capture = o.capture;
      if (action !== "capture-chunk") check(part === undefined);
      if (action === "capture-cancel") {
        check(
          capture.stageHandleSha256 &&
            authorizeCancel &&
            (await authorizeCancel(m, o)) === true,
        );
        capture = { ...capture, cancelRequested: true };
      } else {
        check(
          !capture.cancelRequested &&
            this.authorizeStage &&
            (await this.authorizeStage(m, o)) === true,
        );
        if (action === "capture-create")
          check(!capture.stageHandleSha256 && !o.holdReason);
        else if (action === "capture-allocate")
          check(capture.stageHandleSha256 && !capture.allocated);
        else if (action === "capture-chunk") {
          check(capture.allocated);
          classifyCaptureChunk(capture.cursor, part);
          const pending = nextCaptureCursor(capture.cursor, part).last;
          check(
            pending &&
              (!capture.pendingPart ||
                JSON.stringify(capture.pendingPart) ===
                  JSON.stringify(pending)),
          );
          capture = { ...capture, pendingPart: pending };
        } else
          check(
            capture.allocated &&
              !capture.pendingPart &&
              capture.cursor.offset === o.reservation.size,
          );
      }
      capture = parseCaptureJournal(profile, o.reservation, capture);
      const claim = parseAppendWorkerClaim({
        claimId: randomUUID(),
        operationId: o.reservation.operationId,
        ownerId: o.reservation.ownerId,
        sourceIdentity: profile.identity,
        generationId,
        action,
        revision: next(o.revision),
        intentDigest: captureClaimDigest(o.reservation, capture, action),
      });
      return this.save(m, profile, o, {
        ...(o.phase === "prepared"
          ? { phase: "reserved" as const, prepared: null }
          : {}),
        claim,
        capture,
        stageAllowed: false,
        linkAllowed: false,
        holdReason: null,
        recovery: null,
      });
    });
  }
  // Explicit user action only, never generic reconcile or automatic retry.
  // Persist the irreversible-to-LINK approval and exact foreign proof before
  // dispatch. Unknown receipt retains both; repeated cleanup is same intent.
  async claimDiscardConflict(
    profile: NfsAppendSource,
    input: AppendOperationRef,
    revision: string,
    generationId: string,
    authorize: AppendAuthorizeStage,
  ): Promise<AppendOperation> {
    return this.locked(profile, input, revision, async (m, o) => {
      check(
        isUuid(generationId) &&
          o.phase === "publishing" &&
          o.intent &&
          !o.claim &&
          !o.stageAllowed &&
          !o.linkAllowed &&
          o.conflictFinalHandleSha256,
      );
      check(
        (!o.conflictDiscardApproved &&
          o.holdReason === "conflict" &&
          o.recovery === "conflict-keep-stage") ||
          (o.conflictDiscardApproved && o.holdReason === "uncertain"),
      );
      check(
        typeof authorize === "function" && (await authorize(m, o)) === true,
      );
      const discard = createAppendConflictDiscard(
        profile,
        o.intent,
        o.conflictFinalHandleSha256,
      );
      const claim = parseAppendWorkerClaim({
        claimId: randomUUID(),
        operationId: o.reservation.operationId,
        ownerId: o.reservation.ownerId,
        sourceIdentity: profile.identity,
        generationId,
        action: "discard-conflict",
        revision: next(o.revision),
        intentDigest: publicationDigest(
          o.reservation,
          o.capture,
          "discard-conflict",
          discard.discardDigest,
        ),
      });
      return this.save(m, profile, o, {
        claim,
        conflictDiscardApproved: true,
        holdReason: null,
        recovery: null,
        stageAllowed: false,
        linkAllowed: false,
      });
    });
  }
  // Actual writer service path: commit the current DB-only authorization,
  // immutable intent and *consumed* generation-specific launch claim in one
  // CAS. There is no network/filesystem I/O or callable child inside the txn.
  async claimPublish(
    profile: NfsAppendSource,
    input: AppendOperationRef,
    revision: string,
    generationId: string,
    authorize: AppendAuthorize,
  ): Promise<AppendOperation> {
    return this.locked(profile, input, revision, async (m, o) => {
      check(
        isUuid(generationId) &&
          !o.claim &&
          !o.holdReason &&
          o.prepared &&
          !o.conflictDiscardApproved,
      );
      check(
        o.phase === "prepared" ||
          (o.phase === "publishing" &&
            ((o.linkAllowed && o.admission?.generationId === generationId) ||
              (!o.linkAllowed && o.recovery === "retry-exact-intent"))),
      );
      const approval = parseAdmission(await authorize(m, o));
      const admission = parseBoundAdmission({ ...approval, generationId });
      const intent =
        o.intent ?? createAppendPublishIntent(profile, o.prepared, approval);
      const claim = parseAppendWorkerClaim({
        claimId: randomUUID(),
        operationId: o.reservation.operationId,
        ownerId: o.reservation.ownerId,
        sourceIdentity: profile.identity,
        generationId,
        action: "link",
        revision: next(o.revision),
        intentDigest: publicationDigest(
          o.reservation,
          o.capture,
          "link",
          intent.intentDigest,
        ),
      });
      return this.save(m, profile, o, {
        phase: "publishing",
        intent,
        admission,
        claim,
        stageAllowed: false,
        linkAllowed: false,
        holdReason: null,
        recovery: null,
      });
    });
  }
  async authorizePublish(
    profile: NfsAppendSource,
    input: AppendOperationRef,
    revision: string,
    generationId: string,
    authorize: AppendAuthorize,
  ): Promise<AppendOperation> {
    return this.locked(profile, input, revision, async (m, o) => {
      check(
        o.phase === "prepared" &&
          o.prepared &&
          !o.claim &&
          !o.conflictDiscardApproved,
      );
      // The injected callback is the future trusted ACL/admission DB-only
      // transaction. It MUST NOT launch/wait on any worker or NFS IO.
      check(isUuid(generationId));
      const approval = parseAdmission(await authorize(m, o));
      const admission = parseBoundAdmission({ ...approval, generationId });
      const intent = createAppendPublishIntent(profile, o.prepared, approval);
      return this.save(m, profile, o, {
        phase: "publishing",
        intent,
        admission,
        linkAllowed: true,
      });
    });
  }
  async authorizeRetry(
    profile: NfsAppendSource,
    input: AppendOperationRef,
    revision: string,
    generationId: string,
    authorize: AppendAuthorize,
  ): Promise<AppendOperation> {
    return this.locked(profile, input, revision, async (m, o) => {
      check(
        o.phase === "publishing" &&
          o.intent &&
          !o.claim &&
          !o.conflictDiscardApproved &&
          !o.linkAllowed &&
          o.recovery === "retry-exact-intent" &&
          !o.holdReason,
      );
      check(isUuid(generationId));
      const admission = parseBoundAdmission({
        ...parseAdmission(await authorize(m, o)),
        generationId,
      });
      // New ACL admission recorded separately; do not generate a new intent,
      // stage, or final name when the original LINK outcome was unknown.
      return this.save(m, profile, o, {
        admission,
        linkAllowed: true,
        recovery: null,
      });
    });
  }
  async finish(
    profile: NfsAppendSource,
    input: AppendOperationRef,
    observation: unknown,
  ): Promise<AppendOperation> {
    check(isReapedAppendChild(observation) || isWriterSocketReap(observation));
    return this.locked(
      profile,
      input,
      observation.claim.revision,
      async (m, o) => {
        check(o.claim && sameClaim(o.claim, observation.claim));
        const patch = this.resultPatch(profile, o, observation);
        return this.save(m, profile, o, { ...patch, claim: null });
      },
    );
  }
  private lost(): Patch {
    return {
      stageAllowed: false,
      linkAllowed: false,
      holdReason: "uncertain",
      recovery: null,
    };
  }
  private resultPatch(
    profile: NfsAppendSource,
    o: AppendOperation,
    r: ReapedAppendChild,
  ): Patch {
    if (r.exitCode !== 0 || r.signal !== null || r.failure !== null)
      return this.lost();
    try {
      const answer = record(JSON.parse(r.stdout), [
        "claimId",
        "operationId",
        "ownerId",
        "sourceIdentity",
        "intentDigest",
        "result",
      ]);
      const claim = o.claim;
      check(
        claim &&
          answer.claimId === claim.claimId &&
          answer.operationId === claim.operationId &&
          answer.ownerId === claim.ownerId &&
          answer.sourceIdentity === claim.sourceIdentity &&
          answer.intentDigest === claim.intentDigest,
      );
      const result = answer.result;
      check(result && typeof result === "object" && !Array.isArray(result));
      const state = (result as Record<string, unknown>).state;
      if (isCaptureAction(claim.action)) {
        check(o.capture && o.phase === "reserved");
        const c = o.capture;
        if (claim.action === "capture-create") {
          const r = record(result, ["state", "stageHandleSha256"]);
          check(
            state === "created" &&
              !c.stageHandleSha256 &&
              typeof r.stageHandleSha256 === "string",
          );
          return {
            capture: parseCaptureJournal(profile, o.reservation, {
              ...c,
              stageHandleSha256: r.stageHandleSha256,
            }),
          };
        }
        if (claim.action === "capture-allocate") {
          record(result, ["state"]);
          check(state === "allocated" && c.stageHandleSha256 && !c.allocated);
          return { capture: { ...c, allocated: true } };
        }
        if (claim.action === "capture-chunk") {
          const r = record(result, ["state", "cursor"]);
          check(state === "written" && c.pendingPart);
          const cursor = parseCaptureCursor(r.cursor);
          check(
            JSON.stringify(cursor) ===
              JSON.stringify(nextCaptureCursor(c.cursor, c.pendingPart)),
          );
          return { capture: { ...c, cursor, pendingPart: null } };
        }
        if (claim.action === "capture-verify") {
          const r = record(result, ["state", "prepared"]);
          const prepared = parsePreparedAppend(profile, r.prepared);
          check(
            state === "prepared" &&
              c.allocated &&
              !c.pendingPart &&
              c.cursor.offset === o.reservation.size &&
              prepared.stageHandleSha256 === c.stageHandleSha256 &&
              sameReservation(o.reservation, prepared.reservation),
          );
          return { phase: "prepared", prepared };
        }
        record(result, ["state"]);
        check(state === "cancelled" && c.cancelRequested);
        return {
          phase: "cancelled",
          capture: { ...c, pendingPart: null },
          holdReason: null,
          recovery: null,
        };
      }
      if (claim.action === "stage" || claim.action === "inspect") {
        if (state === "prepared") {
          const prepared = parsePreparedAppend(
            profile,
            record(result, ["state", "prepared"]).prepared,
          );
          check(sameReservation(o.reservation, prepared.reservation));
          return {
            phase: "prepared",
            prepared,
            stageAllowed: false,
            holdReason: null,
          };
        }
        check(claim.action === "inspect");
        record(result, ["state"]);
        if (state === "missing")
          return { stageAllowed: true, holdReason: null };
        if (state === "hold")
          return { stageAllowed: false, holdReason: "partial-stage" };
        invalid();
      }
      if (claim.action === "discard-conflict") {
        const answer = record(result, ["state", "foreignHandleSha256"]);
        check(
          o.conflictDiscardApproved &&
            o.conflictFinalHandleSha256 !== null &&
            state === "discarded" &&
            answer.foreignHandleSha256 === o.conflictFinalHandleSha256,
        );
        return {
          phase: "cancelled",
          stageAllowed: false,
          linkAllowed: false,
          holdReason: null,
          recovery: null,
        };
      }
      if (state === "conflict-keep-stage" && claim.action === "reconcile") {
        const answer = record(result, ["state", "foreignHandleSha256"]);
        const proof = createAppendConflictDiscard(
          profile,
          o.intent,
          answer.foreignHandleSha256,
        );
        return {
          linkAllowed: false,
          holdReason: "conflict",
          recovery: state,
          conflictFinalHandleSha256: proof.foreignHandleSha256,
        };
      }
      record(result, ["state"]);
      if (claim.action === "link") {
        check(state === "linked" || state === "exists");
        return { linkAllowed: false, holdReason: null, recovery: null };
      }
      if (state === "done")
        return {
          phase: "done",
          linkAllowed: false,
          holdReason: null,
          recovery: null,
        };
      if (state === "retry-exact-intent")
        return { linkAllowed: false, holdReason: null, recovery: state };

      if (state === "uncertain")
        return { linkAllowed: false, holdReason: "uncertain", recovery: state };
      invalid();
    } catch {
      return this.lost();
    }
  }
  async reapOrphan(
    profile: NfsAppendSource,
    input: AppendOperationRef,
    revision: string,
  ): Promise<AppendOperation> {
    // No DB locks across the future host verifier, which must authenticate
    // exact retired generation and absence of old worker. Never use TTL.
    const current = await this.load(profile, input);
    check(
      current &&
        current.revision === revision &&
        current.claim &&
        this.verifyGenerationReap,
    );
    const claim = current.claim;
    check((await this.verifyGenerationReap(claim)) === true);
    return this.locked(profile, input, revision, async (m, o) => {
      check(o.claim && sameClaim(o.claim, claim));
      return this.save(m, profile, o, { ...this.lost(), claim: null });
    });
  }
  async pendingVisibility(
    profile: NfsAppendSource,
    manager: EntityManager = this.db.manager,
  ): Promise<{ sourceIdentity: string; complete: boolean; handles: string[] }> {
    // A future reader uses its own ACL DB snapshot manager here. Return no
    // private names/content/user IDs. The bounded policy refuses incomplete.
    const rows: { fh: unknown }[] = await manager.query(
      `SELECT DISTINCT COALESCE(prepared->>'stageHandleSha256',capture->>'stageHandleSha256') AS fh
      FROM ${TABLE} WHERE source_identity=$1 AND phase NOT IN ('done','cancelled') AND (prepared IS NOT NULL OR capture->>'stageHandleSha256' IS NOT NULL) LIMIT $2`,
      [profile.identity, NFS_APPEND_PENDING_READ_LIMIT + 1],
    );
    if (
      rows.length > NFS_APPEND_PENDING_READ_LIMIT ||
      !rows.every((row) => typeof row.fh === "string" && sha.test(row.fh))
    )
      return { sourceIdentity: profile.identity, complete: false, handles: [] };
    return {
      sourceIdentity: profile.identity,
      complete: true,
      handles: rows.map((row) => row.fh as string),
    };
  }
}
