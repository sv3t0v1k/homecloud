import { readSync, writeFileSync } from "node:fs";
import {
  parseNfsAppendProfile,
  verifyNfsAppendWriterMount,
} from "./nfs-append-profile";
import {
  inspectReservedAppend,
  linkAppend,
  reconcileAppendDetailed,
  discardConflictAppend,
  stageAppend,
  type NfsAppendWorkerIo,
} from "./nfs-append-worker-core";
import { linuxNfsAppendIo } from "./nfs-append-native-port";
import {
  check,
  exact,
  FRAME_MAX,
  PIPE_CHUNK,
  checkedRequest,
  decodeFrame,
} from "./nfs-append-writer-wire";

// One synchronous, non-forking native worker. Only this process touches NFS.
// The private parent supplies both the enrolled profile and the bound request.
// Read bytes lazily into a reusable buffer. No file path/executable/body from
// process argv/env and no user-controlled dependency loading.
export function executeAppendChild(
  io: NfsAppendWorkerIo,
  read: (b: Buffer, at: number, n: number) => number,
) {
  function prefix(n: number) {
    const b = Buffer.allocUnsafe(n);
    let at = 0;
    while (at < n) {
      const m = read(b, at, n - at);
      check(m > 0 && m <= n - at);
      at += m;
    }
    return b;
  }
  const len = prefix(4).readUInt32BE(0);
  check(len > 0 && len <= FRAME_MAX);
  const req = exact(decodeFrame(prefix(len)), [
    "v",
    "profile",
    "claim",
    "payload",
  ]);
  check(req.v === 1);
  const p = parseNfsAppendProfile(req.profile),
    { claim, payload, bytes } = checkedRequest(p, req.claim, req.payload);
  const eof = () => check(read(Buffer.allocUnsafe(1), 0, 1) === 0);
  if (claim.action !== "stage") eof(); // Never LINK or reconcile on a tailed frame.
  const table = io.readMountInfo(),
    rows = table
      .split("\n")
      .map((l) => l.split(" "))
      .filter((f) => f[4] === p.root);
  check(rows.length === 1);
  const mountId = verifyNfsAppendWriterMount(p, table, rows[0][0]).mountId;
  function* stream() {
    const b = Buffer.allocUnsafe(PIPE_CHUNK);
    let left = bytes;
    while (left > 0) {
      const n = read(b, 0, Math.min(left, b.length));
      check(n > 0 && n <= Math.min(left, b.length));
      left -= n;
      yield b.subarray(0, n);
    }
    eof();
  }
  let result: unknown;
  switch (claim.action) {
    case "stage":
      result = {
        state: "prepared",
        prepared: stageAppend(p, mountId, payload, stream(), io),
      };
      break;
    case "inspect":
      result = inspectReservedAppend(p, mountId, payload, io);
      break;
    case "link":
      result = { state: linkAppend(p, mountId, payload, io) };
      break;
    case "reconcile":
      result = reconcileAppendDetailed(p, mountId, payload, io);
      break;
    case "discard-conflict":
      result = discardConflictAppend(p, mountId, payload, io);
      break;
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
    const r = executeAppendChild(linuxNfsAppendIo(), (b, at, n) =>
      readSync(0, b, at, n, null),
    );
    writeFileSync(1, JSON.stringify(r));
  } catch {
    process.exitCode = 1;
  }
}
