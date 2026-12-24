import { isAppendOwnerId } from "./nfs-append-owner";
import { createHash } from "node:crypto";
import {
  canonicalAppendName,
  type NfsAppendSource,
} from "./nfs-append-profile";

export type AppendFileEvidence =
  | {
      readonly kind: "file";
      readonly handleSha256: string;
      readonly nlink: number;
      readonly sha256: string;
      readonly size: string;
    }
  | { readonly kind: "absent" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "foreign"; readonly handleSha256: string };
export interface AppendReservation {
  readonly operationId: string;
  readonly ownerId: string;
  readonly finalName: string;
  readonly sha256: string;
  readonly size: string;
  readonly stageName: string;
  readonly sourceIdentity: string;
}
export interface PreparedAppend {
  readonly reservation: AppendReservation;
  readonly stageHandleSha256: string;
}
export interface AppendPublishIntent {
  readonly prepared: PreparedAppend;
  readonly authorizationId: string;
  readonly accessRevision: string;
  readonly intentDigest: string;
}
export type AppendRecoveryDecision =
  | "retry-exact-intent"
  | "clean-own-stage"
  | "verify-final"
  | "conflict-keep-stage"
  | "uncertain";
const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const sha = /^[0-9a-f]{64}$/;
const maxSize = BigInt(Number.MAX_SAFE_INTEGER);
function invalid(): never {
  throw new Error("NFS append intent unavailable");
}
function record(
  input: unknown,
  keys: readonly string[],
): Record<string, unknown> {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).length !== keys.length ||
    !keys.every((key) => Object.hasOwn(input, key))
  )
    invalid();
  return input as Record<string, unknown>;
}
function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}
function unsigned(value: unknown, max: bigint): value is string {
  return matches(value, /^(0|[1-9][0-9]{0,19})$/) && BigInt(value) <= max;
}
const requestKeys = [
  "operationId",
  "ownerId",
  "finalName",
  "sha256",
  "size",
] as const;
export function reserveAppend(
  profile: NfsAppendSource,
  input: unknown,
): AppendReservation {
  const r = record(input, requestKeys);
  if (
    !matches(r.operationId, uuid) ||
    !isAppendOwnerId(r.ownerId) ||
    !matches(r.sha256, sha) ||
    !unsigned(r.size, maxSize)
  )
    invalid();
  return Object.freeze({
    operationId: r.operationId,
    ownerId: r.ownerId,
    finalName: canonicalAppendName(r.finalName),
    sha256: r.sha256,
    size: r.size,
    stageName: "hc-" + r.operationId.replace(/-/g, ""),
    sourceIdentity: profile.identity,
  });
}
export function parseAppendReservation(
  profile: NfsAppendSource,
  input: unknown,
): AppendReservation {
  const p = record(input, [...requestKeys, "stageName", "sourceIdentity"]);
  const r = reserveAppend(
    profile,
    Object.fromEntries(requestKeys.map((key) => [key, p[key]])),
  );
  if (p.stageName !== r.stageName || p.sourceIdentity !== r.sourceIdentity)
    invalid();
  return r;
}
function dataProof(input: unknown): AppendFileEvidence {
  if (!input || typeof input !== "object" || Array.isArray(input)) invalid();
  const r = input as Record<string, unknown>;
  if (r.kind === "absent" || r.kind === "unavailable") {
    record(r, ["kind"]);
    return { kind: r.kind };
  }
  if (r.kind === "foreign") {
    record(r, ["kind", "handleSha256"]);
    if (!matches(r.handleSha256, sha)) invalid();
    return { kind: "foreign", handleSha256: r.handleSha256 };
  }
  record(r, ["kind", "handleSha256", "nlink", "sha256", "size"]);
  if (
    r.kind !== "file" ||
    !matches(r.handleSha256, sha) ||
    !matches(r.sha256, sha) ||
    !unsigned(r.size, maxSize) ||
    typeof r.nlink !== "number" ||
    !Number.isInteger(r.nlink) ||
    r.nlink < 1 ||
    r.nlink > 0xffffffff
  )
    invalid();
  return {
    kind: "file",
    handleSha256: r.handleSha256,
    nlink: r.nlink,
    sha256: r.sha256,
    size: r.size,
  };
}
function allowedStageHandle(
  profile: NfsAppendSource,
  value: unknown,
): value is string {
  return (
    matches(value, sha) &&
    ![
      profile.rootHandleSha256,
      profile.markerHandleSha256,
      profile.stagingHandleSha256,
      profile.uploadHandleSha256,
    ].includes(value)
  );
}
export function prepareAppend(
  profile: NfsAppendSource,
  reservation: unknown,
  proof: unknown,
): PreparedAppend {
  const r = parseAppendReservation(profile, reservation),
    p = dataProof(proof);
  if (
    p.kind !== "file" ||
    p.nlink !== 1 ||
    p.sha256 !== r.sha256 ||
    p.size !== r.size ||
    !allowedStageHandle(profile, p.handleSha256)
  )
    invalid();
  return Object.freeze({ reservation: r, stageHandleSha256: p.handleSha256 });
}
export function parsePreparedAppend(
  profile: NfsAppendSource,
  input: unknown,
): PreparedAppend {
  const p = record(input, ["reservation", "stageHandleSha256"]);
  const r = parseAppendReservation(profile, p.reservation);
  if (!allowedStageHandle(profile, p.stageHandleSha256)) invalid();
  return Object.freeze({
    reservation: r,
    stageHandleSha256: p.stageHandleSha256,
  });
}
// The caller must commit this immutable record in its short, freshly
// authorized DB transaction BEFORE any LINK child is launched. It is not
// itself a credential, lock, durable store, or permission check.
export function createAppendPublishIntent(
  profile: NfsAppendSource,
  prepared: unknown,
  authorization: unknown,
): AppendPublishIntent {
  const p = parsePreparedAppend(profile, prepared),
    a = record(authorization, ["authorizationId", "accessRevision"]);
  if (
    !matches(a.authorizationId, uuid) ||
    !unsigned(a.accessRevision, 0xffffffffffffffffn)
  )
    invalid();
  const r = p.reservation;
  const intentDigest = createHash("sha256")
    .update(
      JSON.stringify([
        "nfs-append-intent-v1",
        r.operationId,
        r.ownerId,
        r.sourceIdentity,
        r.stageName,
        r.finalName,
        r.sha256,
        r.size,
        p.stageHandleSha256,
        a.authorizationId,
        a.accessRevision,
      ]),
    )
    .digest("hex");
  return Object.freeze({
    prepared: p,
    authorizationId: a.authorizationId,
    accessRevision: a.accessRevision,
    intentDigest,
  });
}
export function parseAppendPublishIntent(
  profile: NfsAppendSource,
  input: unknown,
): AppendPublishIntent {
  const i = record(input, [
    "prepared",
    "authorizationId",
    "accessRevision",
    "intentDigest",
  ]);
  const result = createAppendPublishIntent(profile, i.prepared, {
    authorizationId: i.authorizationId,
    accessRevision: i.accessRevision,
  });
  if (i.intentDigest !== result.intentDigest) invalid();
  return result;
}
// A distinct, immutable cleanup proof: not a fresh publish intent or a
// credential. Both the original intent and durable foreign FH are bound.
export interface AppendConflictDiscard {
  readonly intent: AppendPublishIntent;
  readonly foreignHandleSha256: string;
  readonly discardDigest: string;
}
export function createAppendConflictDiscard(
  profile: NfsAppendSource,
  input: unknown,
  foreign: unknown,
): AppendConflictDiscard {
  const intent = parseAppendPublishIntent(profile, input);
  if (
    !allowedStageHandle(profile, foreign) ||
    foreign === intent.prepared.stageHandleSha256
  )
    invalid();
  const discardDigest = createHash("sha256")
    .update(
      JSON.stringify([
        "nfs-append-conflict-discard-v1",
        intent.intentDigest,
        foreign,
      ]),
    )
    .digest("hex");
  return Object.freeze({ intent, foreignHandleSha256: foreign, discardDigest });
}
export function parseAppendConflictDiscard(
  profile: NfsAppendSource,
  input: unknown,
): AppendConflictDiscard {
  const d = record(input, ["intent", "foreignHandleSha256", "discardDigest"]);
  const result = createAppendConflictDiscard(
    profile,
    d.intent,
    d.foreignHandleSha256,
  );
  if (result.discardDigest !== d.discardDigest) invalid();
  return result;
}
// Only verified fresh worker evidence after actual previous child reap is
// admissible. "absent" means verified ENOENT, never timeout; output authorizes
// NO mutation on its own. Retry requires fresh ACL admission, cleanup requires
// another exact native authority proof + file/directory fsync/recheck.
export function decideAppendRecovery(
  profile: NfsAppendSource,
  input: unknown,
  runtimeMountId: string,
  evidence: unknown,
): AppendRecoveryDecision {
  try {
    const intent = parseAppendPublishIntent(profile, input);
    const ev = record(evidence, [
      "intentDigest",
      "sourceIdentity",
      "mountId",
      "stage",
      "final",
    ]);
    if (
      ev.intentDigest !== intent.intentDigest ||
      ev.sourceIdentity !== profile.identity ||
      ev.mountId !== runtimeMountId ||
      !unsigned(runtimeMountId, 0xffffffffffffffffn) ||
      runtimeMountId === "0"
    )
      return "uncertain";
    const stage = dataProof(ev.stage),
      final = dataProof(ev.final);
    const { reservation: r, stageHandleSha256: fh } = intent.prepared;
    function exact(p: AppendFileEvidence, nlink: number): boolean {
      return (
        p.kind === "file" &&
        p.handleSha256 === fh &&
        p.sha256 === r.sha256 &&
        p.size === r.size &&
        p.nlink === nlink
      );
    }
    if (exact(stage, 1) && final.kind === "absent") return "retry-exact-intent";
    if (exact(stage, 2) && exact(final, 2)) return "clean-own-stage";
    if (stage.kind === "absent" && exact(final, 1)) return "verify-final";
    if (
      exact(stage, 1) &&
      (final.kind === "foreign" || final.kind === "file") &&
      final.handleSha256 !== fh
    )
      return "conflict-keep-stage";
    return "uncertain";
  } catch {
    return "uncertain";
  }
}
