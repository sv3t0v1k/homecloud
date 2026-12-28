import { isAppendOwnerId } from "./nfs-append-owner";
import {
  parseAppendReservation,
  type AppendReservation,
} from "./nfs-append-intent";
import {
  parseCaptureJournal,
  captureClaimDigest,
  isCaptureAction,
  type CaptureJournal,
} from "./nfs-append-capture-journal";
import {
  parseAppendWorkerClaim,
  type AppendWorkerClaim,
} from "./nfs-append-supervision";
import type { NfsAppendSource } from "./nfs-append-profile";
import {
  check,
  exact,
  uuid,
  type WriterAdmission,
  type EnrolledWriter,
} from "./nfs-append-writer-wire";
export interface CaptureEnrollment {
  readonly protocol: "append-resumable-v1";
  readonly sourceIdentity: string;
  readonly rootHandleSha256: string;
  readonly markerHandleSha256: string;
  readonly markerSha256: string;
  readonly stagingHandleSha256: string;
  readonly uploadHandleSha256: string;
}
// Only the trusted host enrollment path may supply this descriptor. Merely
// supporting v3 or mounting an NFSv4.2 export does not grant capture authority.
export function parseCaptureEnrollment(
  p: NfsAppendSource,
  input: unknown,
): CaptureEnrollment {
  const expected: CaptureEnrollment = {
    protocol: "append-resumable-v1",
    sourceIdentity: p.identity,
    rootHandleSha256: p.rootHandleSha256,
    markerHandleSha256: p.markerHandleSha256,
    markerSha256: p.markerSha256,
    stagingHandleSha256: p.stagingHandleSha256,
    uploadHandleSha256: p.uploadHandleSha256,
  };
  const c = exact(input, Object.keys(expected));
  check(Object.entries(expected).every(([key, v]) => c[key] === v));
  return Object.freeze(expected);
}
export function enrolledCaptureSources(
  env: string | undefined,
  sources: ReadonlyMap<string, EnrolledWriter>,
): ReadonlyMap<string, CaptureEnrollment> {
  const out = new Map<string, CaptureEnrollment>();
  if (env === undefined) return out;
  check(typeof env === "string" && Buffer.byteLength(env) <= 64 * 1024);
  const rows: unknown = JSON.parse(env);
  check(Array.isArray(rows) && rows.length <= sources.size);
  for (const item of rows) {
    const r = exact(item, [
      "protocol",
      "sourceIdentity",
      "rootHandleSha256",
      "markerHandleSha256",
      "markerSha256",
      "stagingHandleSha256",
      "uploadHandleSha256",
    ]);
    check(typeof r.sourceIdentity === "string" && !out.has(r.sourceIdentity));
    const enrolled = sources.get(r.sourceIdentity);
    check(enrolled);
    out.set(r.sourceIdentity, parseCaptureEnrollment(enrolled.source, r));
  }
  return out;
}
export interface CheckedCaptureRequest {
  readonly claim: AppendWorkerClaim;
  readonly reservation: AppendReservation;
  readonly capture: CaptureJournal;
  readonly bytes: number;
}
// Distinct wire parser. Expected capability is from the writer's enrollment
// map rather than anything supplied by an API caller or IPC frame.
export function checkedCaptureRequest(
  p: NfsAppendSource,
  enrollment: unknown,
  c: unknown,
  payload: unknown,
): CheckedCaptureRequest {
  parseCaptureEnrollment(p, enrollment);
  const claim = parseAppendWorkerClaim(c),
    r = exact(payload, ["reservation", "capture"]);
  const reservation = parseAppendReservation(p, r.reservation),
    capture = parseCaptureJournal(p, reservation, r.capture);
  check(
    isCaptureAction(claim.action) &&
      claim.sourceIdentity === p.identity &&
      claim.operationId === reservation.operationId &&
      claim.ownerId === reservation.ownerId &&
      claim.intentDigest ===
        captureClaimDigest(reservation, capture, claim.action),
  );
  let bytes = 0;
  if (claim.action === "capture-cancel")
    check(capture.cancelRequested && capture.stageHandleSha256);
  else {
    check(!capture.cancelRequested);
    if (claim.action === "capture-create")
      check(!capture.stageHandleSha256 && !capture.allocated);
    else if (claim.action === "capture-allocate")
      check(capture.stageHandleSha256 && !capture.allocated);
    else if (claim.action === "capture-chunk") {
      check(capture.allocated && capture.pendingPart);
      bytes = capture.pendingPart.bytes;
    } else
      check(
        capture.allocated &&
          !capture.pendingPart &&
          capture.cursor.offset === reservation.size,
      );
  }
  return Object.freeze({ claim, reservation, capture, bytes });
}

export function parseCaptureAdmission(value: unknown): WriterAdmission {
  const r = exact(value, [
    "operationId",
    "ownerId",
    "sourceIdentity",
    "action",
  ]);
  check(
    uuid(r.operationId) &&
      isAppendOwnerId(r.ownerId) &&
      typeof r.sourceIdentity === "string" &&
      /^nfs-append-v1:[0-9a-f]{64}$/.test(r.sourceIdentity) &&
      isCaptureAction(r.action),
  );
  return {
    operationId: r.operationId,
    ownerId: r.ownerId,
    sourceIdentity: r.sourceIdentity,
    action: r.action,
  };
}
