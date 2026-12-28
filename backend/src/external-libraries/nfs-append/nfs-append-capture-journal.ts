import { createHash } from "node:crypto";
import {
  classifyCaptureChunk,
  parseCaptureCursor,
  nextCaptureCursor,
  type CaptureCursor,
  type CapturePart,
} from "./nfs-append-capture-cursor";
import {
  parsePreparedAppend,
  type AppendReservation,
} from "./nfs-append-intent";
import type { NfsAppendSource } from "./nfs-append-profile";
export const CAPTURE_ACTIONS = [
  "capture-create",
  "capture-allocate",
  "capture-chunk",
  "capture-verify",
  "capture-cancel",
] as const;
export type CaptureAction = (typeof CAPTURE_ACTIONS)[number];
export interface CaptureJournal {
  readonly stageHandleSha256: string | null;
  readonly allocated: boolean;
  readonly cursor: CaptureCursor;
  readonly pendingPart: CapturePart | null;
  readonly cancelRequested: boolean;
}
function fail(): never {
  throw Error("NFS capture journal unavailable");
}
export function isCaptureAction(value: unknown): value is CaptureAction {
  return (CAPTURE_ACTIONS as readonly unknown[]).includes(value);
}
export function parseCaptureJournal(
  profile: NfsAppendSource,
  reservation: AppendReservation,
  input: unknown,
): CaptureJournal {
  if (!input || typeof input !== "object" || Array.isArray(input)) fail();
  const c = input as Record<string, unknown>;
  const keys = [
    "stageHandleSha256",
    "allocated",
    "cursor",
    "pendingPart",
    "cancelRequested",
  ];
  if (
    Object.keys(c).length !== keys.length ||
    !keys.every((k) => Object.hasOwn(c, k)) ||
    typeof c.allocated !== "boolean" ||
    typeof c.cancelRequested !== "boolean"
  )
    fail();
  const cursor = parseCaptureCursor(c.cursor);
  if (cursor.size !== reservation.size) fail();
  const handle =
    c.stageHandleSha256 === null
      ? null
      : parsePreparedAppend(profile, {
          reservation,
          stageHandleSha256: c.stageHandleSha256,
        }).stageHandleSha256;
  if (
    (c.allocated && !handle) ||
    (!c.allocated && (cursor.offset !== "0" || c.pendingPart !== null))
  )
    fail();
  let pendingPart: CapturePart | null = null;
  if (c.pendingPart !== null) {
    classifyCaptureChunk(cursor, c.pendingPart);
    const n = nextCaptureCursor(cursor, c.pendingPart);
    pendingPart = n.last;
    if (!pendingPart) fail();
  }
  return Object.freeze({
    stageHandleSha256: handle,
    allocated: c.allocated,
    cursor,
    pendingPart,
    cancelRequested: c.cancelRequested,
  });
}
// Do not hash the JSONB object's arbitrary key order. All fields are parsed
// into canonical ordered structures first, including the cursor/last part.
export function captureClaimDigest(
  reservation: AppendReservation,
  capture: CaptureJournal,
  action: CaptureAction,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        "append-resumable-v1",
        reservation.operationId,
        reservation.ownerId,
        reservation.sourceIdentity,
        reservation.stageName,
        reservation.finalName,
        reservation.sha256,
        reservation.size,
        action,
        capture.stageHandleSha256,
        capture.allocated,
        capture.cursor,
        capture.pendingPart,
        capture.cancelRequested,
      ]),
    )
    .digest("hex");
}

export type CapturePublicationAction =
  "link" | "reconcile" | "discard-conflict";
export function isCapturePublicationAction(
  value: unknown,
): value is CapturePublicationAction {
  return (
    value === "link" || value === "reconcile" || value === "discard-conflict"
  );
}
// A capture publication cannot be dispatched through the legacy wire even
// if an exact common intent leaks into that code path. Bind the complete
// durable capture and action, in addition to the immutable common intent.
export function capturePublicationDigest(
  reservation: AppendReservation,
  capture: CaptureJournal,
  action: CapturePublicationAction,
  underlyingDigest: string,
): string {
  if (
    !capture.allocated ||
    !capture.stageHandleSha256 ||
    capture.pendingPart ||
    capture.cancelRequested ||
    capture.cursor.offset !== reservation.size ||
    !isCapturePublicationAction(action) ||
    !/^[0-9a-f]{64}$/.test(underlyingDigest)
  )
    fail();
  return createHash("sha256")
    .update(
      JSON.stringify([
        "append-resumable-v1-publication",
        captureClaimDigest(reservation, capture, "capture-verify"),
        action,
        underlyingDigest,
      ]),
    )
    .digest("hex");
}
