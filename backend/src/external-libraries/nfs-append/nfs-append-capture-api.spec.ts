import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import type { Request } from "express";
import type { AppendOperation } from "./nfs-append-operations";
import { parseNfsAppendProfile } from "./nfs-append-profile";
import { reserveAppend } from "./nfs-append-intent";
import { parseCaptureJournal } from "./nfs-append-capture-journal";
import {
  captureReservationInput,
  captureView,
  captureBody,
  captureAction,
} from "./nfs-append-capture-api";
const p = parseNfsAppendProfile({
  version: 3,
  kind: "nfs4-appendonly",
  key: "nas",
  server: "10.77.0.1",
  exportPath: "/",
  filesystemRoot: "/",
  minor: 2,
  security: "sys",
  rootHandleSha256: "1".repeat(64),
  markerHandleSha256: "2".repeat(64),
  markerSha256: "3".repeat(64),
  stagingHandleSha256: "4".repeat(64),
  uploadDirectory: "inbox",
  uploadHandleSha256: "5".repeat(64),
});
const input = {
  operationId: randomUUID(),
  finalName: "large.bin",
  size: String(12 * 1024 ** 3),
  sha256: createHash("sha256").update("abc").digest("hex"),
};
const r = reserveAppend(p, { ...input, ownerId: "21" });
const empty = parseCaptureJournal(p, r, {
  stageHandleSha256: null,
  allocated: false,
  cursor: { size: r.size, offset: "0", last: null },
  pendingPart: null,
  cancelRequested: false,
});
const row = (patch: Partial<AppendOperation> = {}): AppendOperation => ({
  reservation: r,
  capture: empty,
  phase: "reserved",
  prepared: null,
  intent: null,
  admission: null,
  claim: null,
  revision: "0",
  stageAllowed: false,
  linkAllowed: false,
  holdReason: null,
  recovery: null,
  conflictFinalHandleSha256: null,
  conflictDiscardApproved: false,
  ...patch,
});
it("accepts a safe large size without the legacy cap, refuses zero or ambiguous input", () => {
  expect(captureReservationInput(p, "21", input)).toEqual(input);
  for (const size of ["0", "01", "9007199254740992", "-1", "1e9"])
    expect(() =>
      captureReservationInput(p, "21", { ...input, size }),
    ).toThrow();
  expect(() =>
    captureReservationInput(p, "21", { ...input, ownerId: "22" }),
  ).toThrow();
});
it("distinguishes confirmed bytes, reservation, uncertain creation and actual verification", () => {
  expect(captureView(row())).toMatchObject({
    state: "initializing",
    confirmedBytes: "0",
    active: false,
  });
  expect(captureAction(row())).toBe("capture-create");
  expect(captureView(row({ holdReason: "uncertain" })).state).toBe("held");
  expect(captureAction(row({ holdReason: "uncertain" }))).toBeNull();
  const allocated = {
    ...empty,
    stageHandleSha256: "6".repeat(64),
    allocated: true,
  };
  const part = { offset: "0", bytes: 8 * 1024 ** 2, sha256: "e".repeat(64) };
  const held = row({
    capture: { ...allocated, pendingPart: part },
    holdReason: "uncertain",
  });
  expect(captureView(held)).toMatchObject({
    state: "uploading",
    confirmedBytes: "0",
    active: false,
  });
  expect(captureAction(held)).toBeNull();
  expect(JSON.stringify(captureView(held))).not.toContain(r.sha256);
  expect(JSON.stringify(captureView(held))).not.toContain(
    allocated.stageHandleSha256,
  );
});
it("reports the exact pending last-part replay without exposing its digest or regressing confirmed bytes", () => {
  const size = r.size;
  const start = String(Number(size) - 8 * 1024 ** 2);
  const last = { offset: start, bytes: 8 * 1024 ** 2, sha256: "e".repeat(64) };
  const capture = parseCaptureJournal(p, r, {
    ...empty,
    stageHandleSha256: "6".repeat(64),
    allocated: true,
    cursor: { size, offset: size, last },
    pendingPart: last,
  });
  const result = captureView(row({ capture, holdReason: "uncertain" }));
  expect(result).toMatchObject({
    state: "uploading",
    confirmedBytes: size,
    retryOffset: start,
  });
  expect(JSON.stringify(result)).not.toContain(last.sha256);
  expect(captureAction(row({ capture }))).toBeNull();
  expect(captureView(row({ capture: { ...capture, pendingPart: null } })))
    .not.toHaveProperty("retryOffset");
});
it("streams at most declared bounded part bytes and rejects disconnected body", async () => {
  const mk = (b: Buffer, complete: boolean) =>
    Object.assign(Readable.from([b]), {
      get: (n: string) =>
        (
          ({
            "content-type": "application/octet-stream",
            "content-length": String(b.length),
          }) as Record<string, string>
        )[n],
      complete,
      aborted: false,
    }) as unknown as Request;
  const bytes = Buffer.alloc(100_000, 1);
  const out: Buffer[] = [];
  for await (const b of captureBody(mk(bytes, true), bytes.length)) out.push(b);
  expect(Buffer.concat(out)).toEqual(bytes);
  expect(out.every((b) => b.length <= 65536)).toBe(true);
  await expect(
    (async () => {
      for await (const b of captureBody(mk(bytes, false), bytes.length)) void b;
    })(),
  ).rejects.toThrow();
  expect(() => captureBody(mk(bytes, true), 8 * 1024 ** 2 + 1)).toThrow();
});
