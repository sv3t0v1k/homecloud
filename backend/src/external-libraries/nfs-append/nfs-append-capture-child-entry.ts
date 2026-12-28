import { readSync, writeFileSync } from "node:fs";
import {
  parseNfsAppendProfile,
  verifyNfsAppendWriterMount,
} from "./nfs-append-profile";
import { checkedCaptureRequest } from "./nfs-append-capture-wire";
import {
  check,
  exact,
  decodeFrame,
  FRAME_MAX,
  PIPE_CHUNK,
} from "./nfs-append-writer-wire";
import {
  createCaptureStage,
  allocateCaptureStage,
  writeCaptureChunk,
  verifyCaptureStage,
  cancelCaptureStage,
  linkAppend,
  reconcileAppendDetailed,
  discardConflictAppend,
  type NfsAppendCaptureWorkerIo,
} from "./nfs-append-worker-core";
import { linuxNfsAppendCaptureIo } from "./nfs-append-native-port";

// Invoked only by the separately enrolled v2 capture channel. An entire
// bounded part and exact pipe EOF are required before any filesystem action.
export function executeCaptureChild(
  io: NfsAppendCaptureWorkerIo,
  read: (b: Buffer, at: number, n: number) => number,
) {
  function readExact(n: number) {
    const b = Buffer.allocUnsafe(n);
    let at = 0;
    while (at < n) {
      const size = Math.min(n - at, PIPE_CHUNK);
      const received = read(b, at, size);
      check(received > 0 && received <= size);
      at += received;
    }
    return b;
  }
  const length = readExact(4).readUInt32BE();
  check(length > 0 && length <= FRAME_MAX);
  const req = exact(decodeFrame(readExact(length)), [
    "v",
    "profile",
    "enrollment",
    "claim",
    "payload",
  ]);
  check(req.v === 2);
  const p = parseNfsAppendProfile(req.profile);
  const { claim, reservation, capture, bytes, publication } =
    checkedCaptureRequest(p, req.enrollment, req.claim, req.payload);
  const body = readExact(bytes);
  check(read(Buffer.allocUnsafe(1), 0, 1) === 0);
  const table = io.readMountInfo(),
    rows = table
      .split("\n")
      .map((l) => l.split(" "))
      .filter((f) => f[4] === p.root);
  check(rows.length === 1);
  const mountId = verifyNfsAppendWriterMount(p, table, rows[0][0]).mountId;
  const handle = capture.stageHandleSha256;
  let result: unknown;
  switch (claim.action) {
    case "capture-create":
      result = {
        state: "created",
        stageHandleSha256: createCaptureStage(p, mountId, reservation, io),
      };
      break;
    case "capture-allocate":
      check(handle);
      allocateCaptureStage(p, mountId, reservation, handle, io);
      result = { state: "allocated" };
      break;
    case "capture-chunk":
      check(handle && capture.pendingPart);
      result = {
        state: "written",
        cursor: writeCaptureChunk(
          p,
          mountId,
          reservation,
          handle,
          capture.cursor,
          capture.pendingPart,
          body,
          io,
        ),
      };
      break;
    case "capture-verify":
      check(handle);
      result = {
        state: "prepared",
        prepared: verifyCaptureStage(
          p,
          mountId,
          reservation,
          handle,
          capture.cursor,
          io,
        ),
      };
      break;
    case "capture-cancel":
      check(handle);
      cancelCaptureStage(p, mountId, reservation, handle, io);
      result = { state: "cancelled" };
      break;
    case "link":
      check(publication);
      result = { state: linkAppend(p, mountId, publication, io) };
      break;
    case "reconcile":
      check(publication);
      result = reconcileAppendDetailed(p, mountId, publication, io);
      break;
    case "discard-conflict":
      check(publication);
      result = discardConflictAppend(p, mountId, publication, io);
      break;
    default:
      throw Error("NFS capture child unavailable");
  }
  return {
    claimId: claim.claimId,
    operationId: claim.operationId,
    ownerId: claim.ownerId,
    sourceIdentity: claim.sourceIdentity,
    intentDigest: claim.intentDigest,
    result,
  };
}
if (require.main === module) {
  try {
    const r = executeCaptureChild(linuxNfsAppendCaptureIo(), (b, at, n) =>
      readSync(0, b, at, n, null),
    );
    writeFileSync(1, JSON.stringify(r));
  } catch {
    process.exitCode = 1;
  }
}
