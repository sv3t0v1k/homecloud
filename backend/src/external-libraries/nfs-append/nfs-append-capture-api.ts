import { BadRequestException } from "@nestjs/common";
import type { Request } from "express";
import type { NfsAppendSource } from "./nfs-append-profile";
import type { AppendOperation } from "./nfs-append-operations";
import type {
  CaptureAction,
  CapturePublicationAction,
} from "./nfs-append-capture-journal";
import { reserveAppend } from "./nfs-append-intent";
import { uploadBody, appendUploadState } from "./nfs-append-upload-api";
import { CAPTURE_CHUNK_BYTES } from "./nfs-append-capture-cursor";
import { check, exact } from "./nfs-append-writer-wire";
export function captureReservationInput(
  profile: NfsAppendSource,
  ownerId: string,
  input: unknown,
) {
  try {
    const value = exact(input, ["operationId", "finalName", "sha256", "size"]);
    const r = reserveAppend(profile, { ...value, ownerId });
    check(Number(r.size) > 0);
    return {
      operationId: r.operationId,
      finalName: r.finalName,
      sha256: r.sha256,
      size: r.size,
    };
  } catch {
    throw new BadRequestException({
      code: "NFS_APPEND_INVALID",
      message: "Invalid capture reservation",
    });
  }
}
export function captureBody(req: Request, bytes: number) {
  if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > CAPTURE_CHUNK_BYTES)
    throw new BadRequestException("Invalid capture part length");
  return uploadBody(req, String(bytes));
}
// Return only the next *legal* metadata action. A lost CREATE cannot be
// retried blindly, and a pending chunk must be resent with the original body.
export function captureAction(
  o: AppendOperation,
): CaptureAction | CapturePublicationAction | null {
  const c = o.capture;
  check(c);
  if (
    o.claim ||
    o.phase === "done" ||
    o.phase === "cancelled" ||
    c.cancelRequested ||
    o.conflictDiscardApproved ||
    o.holdReason === "conflict"
  )
    return null;
  if (o.phase === "prepared") return "link";
  if (o.phase === "publishing")
    return o.recovery === "retry-exact-intent" ? "link" : "reconcile";
  if (!c.stageHandleSha256) return o.holdReason ? null : "capture-create";
  if (!c.allocated) return "capture-allocate";
  if (c.cursor.offset === o.reservation.size && !c.pendingPart)
    return "capture-verify";
  return null;
}
export function captureView(o: AppendOperation, indexed?: boolean) {
  const c = o.capture;
  check(c);
  const a = o.claim?.action;
  // Don't report a preallocated file length as received bytes. Only the
  // cursor received from fsync and recorded by PostgreSQL is confirmed.
  const state =
    o.phase === "done"
      ? "done"
      : o.phase === "cancelled"
        ? o.conflictDiscardApproved
          ? "cancelled-conflict"
          : "cancelled"
        : o.phase === "publishing"
          ? a
            ? "publishing"
            : appendUploadState({
                ...o,
                active: false,
                foreignProof: o.conflictFinalHandleSha256 !== null,
              })
          : c.cancelRequested
            ? a
              ? "cancelling"
              : "cancel-pending"
            : o.phase === "prepared"
              ? "prepared"
              : !c.stageHandleSha256
                ? o.holdReason
                  ? "held"
                  : "initializing"
                : !c.allocated
                  ? "allocating"
                  : c.cursor.offset === o.reservation.size && !c.pendingPart
                    ? "verifying"
                    : "uploading";
  return {
    operationId: o.reservation.operationId,
    name: o.reservation.finalName,
    size: o.reservation.size,
    revision: o.revision,
    confirmedBytes: c.cursor.offset,
    active: a !== undefined,
    state,
    // A replay of the last already-confirmed part can remain pending after
    // an ACK is lost. Keep the durable cursor monotonic; expose only its
    // exact retry offset, never the digest or the private stage identity.
    ...(state === "uploading" &&
    c.pendingPart &&
    c.pendingPart.offset !== c.cursor.offset
      ? { retryOffset: c.pendingPart.offset }
      : {}),
    ...(state === "done" && indexed !== undefined ? { indexed } : {}),
  };
}
