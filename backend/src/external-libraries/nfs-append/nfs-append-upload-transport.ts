import {
  BadRequestException,
  ServiceUnavailableException,
} from "@nestjs/common";
import type { Request } from "express";
import { externalUploadMaxBytes } from "../library-publish-stream";
import { appendRevision } from "./nfs-append-upload-api";
import {
  CAPTURE_CHUNK_BYTES,
  type CapturePart,
} from "./nfs-append-capture-cursor";
import { uuid } from "./nfs-append-writer-wire";

// The already-signed owner upload route has a 245-second upstream idle
// allowance. Keep its exact ingress template and bound our HTTP response
// independently of actual worker close/reap. No new public transport.
export const APPEND_HTTP_RESPONSE_MS = 235_000;
const actionHeader = "x-homecloud-nfs-append-action";
const operationHeader = "x-homecloud-nfs-append-operation";
const revisionHeader = "x-homecloud-nfs-append-revision";
const headers = [actionHeader, operationHeader, revisionHeader];
const protocolHeader = "x-homecloud-nfs-append-protocol";
const offsetHeader = "x-homecloud-nfs-append-offset";
const shaHeader = "x-homecloud-nfs-append-part-sha256";
const captureHeaders = [protocolHeader, offsetHeader, shaHeader];
const legacyHeaders = ["x-upload-request", "x-upload-name"];

type Selection =
  | {
      action: "stage" | "advance" | "capture-advance";
      operation: string;
      revision: string;
    }
  | {
      action: "capture-chunk";
      operation: string;
      revision: string;
      part: CapturePart;
    }
  | {
      action: "cancel" | "capture-cancel";
      operation: string;
      revision: string;
      kind: "empty" | "discard-conflict";
    };

function occurrences(req: Request, name: string): number {
  let count = 0;
  for (let i = 0; i < (req.rawHeaders?.length ?? 0); i += 2)
    if (req.rawHeaders[i].toLowerCase() === name) count++;
  return count;
}
function present(req: Request, name: string): boolean {
  return occurrences(req, name) > 0 || req.get(name) !== undefined;
}
function invalid(): never {
  throw new BadRequestException("Invalid NFS append transport");
}

/** No discriminator means exactly the legacy path; a malformed or mixed
 * discriminator is an error, never a fallback to any other write service. */
export function appendOwnerTransport(req: Request): Selection | null {
  if (![...headers, ...captureHeaders].some((name) => present(req, name)))
    return null;
  if (
    headers.some((name) => occurrences(req, name) !== 1) ||
    legacyHeaders.some((name) => present(req, name)) ||
    Object.keys(req.query ?? {}).length !== 0 ||
    present(req, "transfer-encoding") ||
    present(req, "content-encoding") ||
    occurrences(req, "content-type") !== 1 ||
    occurrences(req, "content-length") !== 1
  )
    invalid();
  const action = req.get(actionHeader),
    operation = req.get(operationHeader),
    rawRevision = req.get(revisionHeader);
  const capture = present(req, protocolHeader);
  if (capture) {
    if (
      occurrences(req, protocolHeader) !== 1 ||
      req.get(protocolHeader) !== "append-resumable-v1" ||
      (action !== "capture-chunk" &&
        action !== "capture-advance" &&
        action !== "capture-cancel")
    )
      invalid();
  } else if (
    captureHeaders.some((name) => present(req, name)) ||
    (action !== "stage" && action !== "advance" && action !== "cancel")
  )
    invalid();
  if (!uuid(operation)) invalid();
  const revision = appendRevision(rawRevision);
  const type = req.get("content-type"),
    length = req.get("content-length") ?? "";
  if (action === "capture-chunk") {
    const offset = req.get(offsetHeader),
      sha256 = req.get(shaHeader),
      bytes = Number(length);
    if (
      type !== "application/octet-stream" ||
      !/^[1-9][0-9]{0,7}$/.test(length) ||
      bytes > CAPTURE_CHUNK_BYTES ||
      occurrences(req, offsetHeader) !== 1 ||
      occurrences(req, shaHeader) !== 1 ||
      typeof offset !== "string" ||
      !/^(0|[1-9][0-9]{0,15})$/.test(offset) ||
      !Number.isSafeInteger(Number(offset)) ||
      Number(offset) % CAPTURE_CHUNK_BYTES !== 0 ||
      typeof sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(sha256)
    )
      invalid();
    return { action, operation, revision, part: { offset, bytes, sha256 } };
  }
  if (present(req, offsetHeader) || present(req, shaHeader)) invalid();
  if (action === "stage") {
    if (
      type !== "application/octet-stream" ||
      !/^(?:0|[1-9][0-9]{0,9})$/.test(length) ||
      Number(length) > externalUploadMaxBytes
    )
      invalid();
    return { action, operation, revision };
  }
  // JSON parser has its existing global bounded input limit as well; this
  // selected route admits only <=16KiB of exact operation metadata.
  if (
    (type !== "application/json" &&
      type !== "application/json; charset=utf-8") ||
    !/^[1-9][0-9]{0,4}$/.test(length) ||
    Number(length) > 16 * 1024
  )
    invalid();
  const body: unknown = req.body;
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    !Object.hasOwn(body, "revision") ||
    (body as { revision?: unknown }).revision !== revision
  )
    invalid();
  const keys = Object.keys(body);
  if (action === "advance" || action === "capture-advance") {
    if (keys.length !== 1) invalid();
    return { action, operation, revision };
  }
  if (action !== "cancel" && action !== "capture-cancel") invalid();
  if (keys.length === 1) return { action, operation, revision, kind: "empty" };
  if (
    keys.length === 2 &&
    Object.hasOwn(body, "kind") &&
    (body as { kind?: unknown }).kind === "discard-conflict"
  )
    return { action, operation, revision, kind: "discard-conflict" };
  invalid();
}

/** A bounded *response* is not a storage outcome. The single original
 * operation retains its already-existing durable claim and actual child
 * close/reap protocol. No cancellation, unlock, fallback or redispatch. */
export async function runAppendHttp<T>(
  start: () => Promise<T>,
  timeout = APPEND_HTTP_RESPONSE_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(start),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new ServiceUnavailableException({
                code: "NFS_APPEND_UNKNOWN",
                message:
                  "Append outcome not confirmed; check the same operation",
              }),
            ),
          timeout,
        );
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
