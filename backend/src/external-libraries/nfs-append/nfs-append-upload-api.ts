import {
  BadRequestException,
  ConflictException,
  HttpException,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import type { Request } from "express";
import { Readable } from "node:stream";
import { reserveAppend } from "./nfs-append-intent";
import { externalUploadMaxBytes } from "../library-publish-stream";
import type { NfsAppendSource } from "./nfs-append-profile";
import type { AppendOperation } from "./nfs-append-operations";
import { AppendWriterError, uuid } from "./nfs-append-writer-wire";
import { isAppendOwnerId } from "./nfs-append-owner";
export type UploadState =
  | "ready"
  | "waiting"
  | "inspect"
  | "partial"
  | "prepared"
  | "retry-publish"
  | "verify-publish"
  | "reconcile"
  | "conflict"
  | "discard-conflict"
  | "discard-waiting"
  | "done"
  | "cancelled"
  | "cancelled-conflict";
export interface UploadView {
  operationId: string;
  name: string;
  size: string;
  revision: string;
  state: UploadState;
  indexed?: boolean;
}
type StateEvidence = Pick<
  AppendOperation,
  | "phase"
  | "stageAllowed"
  | "holdReason"
  | "recovery"
  | "conflictDiscardApproved"
> & { active: boolean; foreignProof: boolean };
export function appendUploadState(o: StateEvidence): UploadState {
  if (o.phase === "done") return "done";
  if (o.phase === "cancelled")
    return o.conflictDiscardApproved ? "cancelled-conflict" : "cancelled";
  if (o.active)
    return o.conflictDiscardApproved ? "discard-waiting" : "waiting";
  if (
    o.phase === "publishing" &&
    o.foreignProof &&
    ((o.holdReason === "conflict" &&
      o.recovery === "conflict-keep-stage" &&
      !o.conflictDiscardApproved) ||
      (o.conflictDiscardApproved && o.holdReason === "uncertain"))
  )
    return "discard-conflict";
  if (o.conflictDiscardApproved) return "conflict"; // never re-enter LINK/reconcile
  if (o.holdReason === "conflict") return "conflict";
  if (o.holdReason === "partial-stage") return "partial";
  if (o.phase === "prepared") return "prepared";
  if (o.phase === "reserved")
    return o.stageAllowed && !o.holdReason ? "ready" : "inspect";
  return o.holdReason === "uncertain"
    ? "verify-publish"
    : o.recovery === "retry-exact-intent"
      ? "retry-publish"
      : "reconcile";
}
export interface OutstandingUpload {
  operationId: string;
  revision: string;
  state: UploadState;
}
export function outstandingView(
  row: Record<string, unknown>,
): OutstandingUpload {
  const {
    operationId,
    revision,
    phase,
    active,
    stageAllowed,
    holdReason,
    recovery,
    foreignProof,
    conflictDiscardApproved,
  } = row;
  if (
    !uuid(operationId) ||
    typeof revision !== "string" ||
    !/^(0|[1-9][0-9]{0,18})$/.test(revision) ||
    BigInt(revision) > 9223372036854775807n ||
    (phase !== "reserved" && phase !== "prepared" && phase !== "publishing") ||
    typeof active !== "boolean" ||
    typeof stageAllowed !== "boolean" ||
    (holdReason !== null &&
      holdReason !== "partial-stage" &&
      holdReason !== "conflict" &&
      holdReason !== "uncertain") ||
    (recovery !== null &&
      recovery !== "retry-exact-intent" &&
      recovery !== "conflict-keep-stage" &&
      recovery !== "uncertain") ||
    typeof foreignProof !== "boolean" ||
    typeof conflictDiscardApproved !== "boolean" ||
    (conflictDiscardApproved && (phase !== "publishing" || !foreignProof))
  )
    throw Error("Invalid outstanding state");
  return {
    operationId,
    revision,
    state: appendUploadState({
      phase,
      active,
      stageAllowed,
      holdReason,
      recovery,
      foreignProof,
      conflictDiscardApproved,
    }),
  };
}
export function uploadView(o: AppendOperation, indexed?: boolean): UploadView {
  const state = appendUploadState({
    ...o,
    active: o.claim !== null,
    foreignProof: o.conflictFinalHandleSha256 !== null,
  });
  return {
    operationId: o.reservation.operationId,
    name: o.reservation.finalName,
    size: o.reservation.size,
    revision: o.revision,
    state,
    ...(state === "done" && indexed !== undefined ? { indexed } : {}),
  };
}
export function reservationInput(
  profile: NfsAppendSource,
  ownerId: string,
  input: unknown,
) {
  try {
    if (
      !isAppendOwnerId(ownerId) ||
      !input ||
      typeof input !== "object" ||
      Array.isArray(input)
    )
      throw Error();
    const x = input as Record<string, unknown>,
      keys = ["operationId", "finalName", "sha256", "size"];
    if (
      Object.keys(x).length !== 4 ||
      !keys.every((k) => Object.hasOwn(x, k)) ||
      !uuid(x.operationId)
    )
      throw Error();
    const r = reserveAppend(profile, { ...x, ownerId });
    if (Number(r.size) > externalUploadMaxBytes) throw Error();
    return {
      operationId: r.operationId,
      finalName: r.finalName,
      sha256: r.sha256,
      size: r.size,
    };
  } catch {
    throw new BadRequestException({
      code: "NFS_APPEND_INVALID",
      message: "Invalid append reservation",
    });
  }
}
export function appendRevision(raw: unknown): string {
  if (
    typeof raw !== "string" ||
    !/^(0|[1-9][0-9]{0,18})$/.test(raw) ||
    BigInt(raw) > 9223372036854775807n
  )
    throw new BadRequestException("Invalid append revision");
  return raw;
}
export function uploadBody(req: Request, declared: string): Readable {
  if (
    req.get("content-type") !== "application/octet-stream" ||
    req.get("content-length") !== declared ||
    !/^(?:0|[1-9][0-9]{0,9})$/.test(declared) ||
    Number(declared) > externalUploadMaxBytes ||
    req.get("transfer-encoding") !== undefined ||
    req.get("content-encoding") !== undefined ||
    req.aborted
  )
    throw new BadRequestException({
      code: "NFS_APPEND_INVALID_BODY",
      message: "Invalid original upload body",
    });
  return Readable.from(
    (async function* () {
      let remaining = Number(declared);
      for await (const b of req) {
        if (!Buffer.isBuffer(b) || b.length > remaining || req.aborted)
          throw Error("Invalid original body");
        remaining -= b.length;
        for (let at = 0; at < b.length; at += 65536)
          yield b.subarray(at, at + 65536);
      }
      if (remaining !== 0 || req.aborted || !req.complete)
        throw Error("Incomplete original body");
    })(),
    { objectMode: false, highWaterMark: 65536 },
  );
}
export function appendError(e: unknown): never {
  if (e instanceof HttpException) throw e;
  if (e instanceof AppendWriterError && e.code === "busy")
    throw new HttpException(
      { code: "NFS_APPEND_BUSY", message: "Append source is busy" },
      429,
    );
  // No raw DB/native/claim details leave this boundary. In particular a
  // timeout, failed CAS, lost close or generic exception proves no absence.
  throw new ServiceUnavailableException({
    code: "NFS_APPEND_UNKNOWN",
    message: "Append outcome not confirmed; check the same operation",
  });
}
export function expectCurrent(
  o: AppendOperation | null,
  revision?: string,
): AppendOperation {
  if (!o) throw new NotFoundException();
  if (revision !== undefined && o.revision !== revision)
    throw new ConflictException({
      code: "NFS_APPEND_STALE",
      message: "Refresh the same append operation",
    });
  return o;
}
