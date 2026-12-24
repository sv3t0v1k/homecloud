import { randomUUID } from "node:crypto";
import type { DataSource, EntityManager } from "typeorm";
import {
  reserveAppend,
  parseAppendReservation,
  parsePreparedAppend,
  createAppendPublishIntent,
  parseAppendPublishIntent,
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

// Draft schema solely for the separately qualified durable operations block.
// No production migration/registry or controller uses this table yet.
const TABLE = "nfs_append_operations_draft";
export type AppendPhase = "reserved" | "prepared" | "publishing" | "done";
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
export interface AppendOperation {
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
  check(isUuid(r.operationId) && isUuid(r.ownerId));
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
export async function createAppendOperationsDraft(
  db: DataSource,
): Promise<void> {
  await db.query(`CREATE TABLE IF NOT EXISTS ${TABLE} (
    operation_id uuid PRIMARY KEY,
    owner_id uuid NOT NULL,
    source_identity text NOT NULL CHECK (source_identity ~ '^nfs-append-v1:[0-9a-f]{64}$'),
    stage_name text NOT NULL CHECK (stage_name ~ '^hc-[0-9a-f]{32}$'),
    reservation jsonb NOT NULL,
    prepared jsonb,
    intent jsonb,
    claim jsonb,
    phase text NOT NULL DEFAULT 'reserved' CHECK (phase IN ('reserved','prepared','publishing','done')),
    revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
    stage_allowed boolean NOT NULL DEFAULT true,
    link_allowed boolean NOT NULL DEFAULT false,
    hold_reason text CHECK (hold_reason IN ('partial-stage','conflict','uncertain')),
    recovery text CHECK (recovery IN ('retry-exact-intent','conflict-keep-stage','uncertain')),
    admission jsonb,
    UNIQUE (source_identity,stage_name),
    CHECK (jsonb_typeof(reservation) = 'object'
      AND reservation->>'operationId' IS NOT DISTINCT FROM operation_id::text
      AND reservation->>'ownerId' IS NOT DISTINCT FROM owner_id::text
      AND reservation->>'sourceIdentity' IS NOT DISTINCT FROM source_identity
      AND reservation->>'stageName' IS NOT DISTINCT FROM stage_name),
    CHECK ((phase='reserved' AND prepared IS NULL AND intent IS NULL AND admission IS NULL)
        OR (phase='prepared' AND prepared IS NOT NULL AND intent IS NULL AND admission IS NULL)
        OR (phase IN ('publishing','done') AND prepared IS NOT NULL AND intent IS NOT NULL AND admission IS NOT NULL)),
    CHECK (prepared IS NULL OR (jsonb_typeof(prepared)='object' AND prepared->'reservation' IS NOT DISTINCT FROM reservation)),
    CHECK (intent IS NULL OR (jsonb_typeof(intent)='object' AND intent->'prepared' IS NOT DISTINCT FROM prepared)),
    CHECK (claim IS NULL OR (jsonb_typeof(claim)='object'
      AND claim->>'operationId' IS NOT DISTINCT FROM operation_id::text
      AND claim->>'ownerId' IS NOT DISTINCT FROM owner_id::text
      AND claim->>'sourceIdentity' IS NOT DISTINCT FROM source_identity
      AND claim->>'revision' IS NOT DISTINCT FROM revision::text)),
    CHECK (NOT stage_allowed OR (phase='reserved' AND claim IS NULL AND hold_reason IS NULL)),
    CHECK (NOT link_allowed OR (phase='publishing' AND claim IS NULL AND hold_reason IS NULL)),
    CHECK (phase<>'done' OR (claim IS NULL AND hold_reason IS NULL AND recovery IS NULL AND NOT stage_allowed AND NOT link_allowed))
  )`);
}
function decode(
  profile: NfsAppendSource,
  row: Record<string, unknown>,
): AppendOperation {
  const reservation = parseAppendReservation(profile, row.reservation);
  check(
    row.operation_id === reservation.operationId &&
      row.owner_id === reservation.ownerId &&
      row.source_identity === reservation.sourceIdentity &&
      row.stage_name === reservation.stageName &&
      rev(row.revision),
  );
  const prepared =
    row.prepared === null ? null : parsePreparedAppend(profile, row.prepared);
  check(!prepared || sameReservation(prepared.reservation, reservation));
  const intent =
    row.intent === null ? null : parseAppendPublishIntent(profile, row.intent);
  check(!intent || (prepared && samePrepared(intent.prepared, prepared)));
  const admission =
    row.admission === null ? null : parseBoundAdmission(row.admission);
  const phase = row.phase;
  check(
    (phase === "reserved" && !prepared && !intent && !admission) ||
      (phase === "prepared" && prepared && !intent && !admission) ||
      ((phase === "publishing" || phase === "done") &&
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
        claim.intentDigest === (intent?.intentDigest ?? null) &&
        (claim.action !== "link" ||
          admission?.generationId === claim.generationId) &&
        ((phase === "reserved" &&
          (claim.action === "stage" || claim.action === "inspect")) ||
          (phase === "publishing" &&
            (claim.action === "link" || claim.action === "reconcile"))),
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
  check(!row.link_allowed || (phase === "publishing" && !claim && !holdReason));
  check(
    phase !== "done" ||
      (!claim &&
        !holdReason &&
        !recovery &&
        !row.stage_allowed &&
        !row.link_allowed),
  );
  return Object.freeze({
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
  });
}
type Patch = Partial<
  Pick<
    AppendOperation,
    | "phase"
    | "prepared"
    | "intent"
    | "admission"
    | "claim"
    | "stageAllowed"
    | "linkAllowed"
    | "holdReason"
    | "recovery"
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
      WHERE operation_id=$1::uuid AND owner_id=$2::uuid AND source_identity=$3${lock ? " FOR UPDATE" : ""}`,
      [r.operationId, r.ownerId, profile.identity],
    );
    check(rows.length <= 1);
    return rows.length ? decode(profile, rows[0]) : null;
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
    check(isUuid(ownerId));
    const r = reserveAppend(profile, { ...data, ownerId });
    return this.db.transaction(async (m) => {
      await m.query(
        `INSERT INTO ${TABLE}(operation_id,owner_id,source_identity,stage_name,reservation)
        VALUES($1::uuid,$2::uuid,$3,$4,$5::jsonb) ON CONFLICT DO NOTHING`,
        [r.operationId, r.ownerId, r.sourceIdentity, r.stageName, json(r)],
      );
      const existing = await this.read(
        m,
        profile,
        { operationId: r.operationId, ownerId },
        true,
      );
      check(existing && sameReservation(existing.reservation, r));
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
        stage_allowed=$6,link_allowed=$7,hold_reason=$8,recovery=$9,revision=revision+1
      WHERE operation_id=$10::uuid AND owner_id=$11::uuid AND source_identity=$12 AND revision=$13::bigint RETURNING *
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
        operationId,
        ownerId,
        profile.identity,
        current.revision,
      ],
    );
    check(rows.length === 1);
    return decode(profile, rows[0]);
  }
  async claim(
    profile: NfsAppendSource,
    input: AppendOperationRef,
    revision: string,
    generationId: string,
    action: AppendWorkerAction,
  ): Promise<AppendOperation> {
    return this.locked(profile, input, revision, async (m, o) => {
      check(!o.claim && isUuid(generationId));
      // Future caller must revalidate owner/ACL/quota/maintenance before every
      // stage claim, even after verified missing. This store is not an API.
      if (o.phase === "reserved")
        check(
          action === "inspect" ||
            (action === "stage" && o.stageAllowed && !o.holdReason),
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
        intentDigest: o.intent?.intentDigest ?? null,
      });
      // Consumption BEFORE dispatch. A missing reply never re-enables raw
      // stage/create or LINK; a new inspection/reconcile proof is mandatory.
      return this.save(m, profile, o, {
        claim,
        stageAllowed: false,
        linkAllowed: false,
        holdReason: null,
        recovery: null,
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
      check(isUuid(generationId) && !o.claim && !o.holdReason && o.prepared);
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
        intentDigest: intent.intentDigest,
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
      check(o.phase === "prepared" && o.prepared && !o.claim);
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
      if (state === "conflict-keep-stage")
        return { linkAllowed: false, holdReason: "conflict", recovery: state };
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
      `SELECT DISTINCT prepared->>'stageHandleSha256' AS fh
      FROM ${TABLE} WHERE source_identity=$1 AND phase<>'done' AND prepared IS NOT NULL LIMIT $2`,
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
