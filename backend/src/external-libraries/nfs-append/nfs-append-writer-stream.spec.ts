import { createHash, randomUUID } from "node:crypto";
import { Readable, PassThrough } from "node:stream";
import { mkdtempSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseNfsAppendProfile } from "./nfs-append-profile";
import { reserveAppend } from "./nfs-append-intent";
import { NfsAppendChildSupervisor } from "./nfs-append-supervision";
import { verifyIpcMount } from "./nfs-append-writer-local";
import { executeAppendChild } from "./nfs-append-child-entry";
import { prepareAppend, createAppendPublishIntent } from "./nfs-append-intent";
import type { NfsAppendWorkerIo } from "./nfs-append-worker-core";
import {
  checkedRequest,
  encodeFrame,
  decodeFrame,
} from "./nfs-append-writer-wire";
const raw = {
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
};
const p = parseNfsAppendProfile(raw);
const ownerId = randomUUID(),
  operationId = randomUUID(),
  sha = createHash("sha256").update("abc").digest("hex");
const r = reserveAppend(p, {
  ownerId,
  operationId,
  finalName: "receipt.txt",
  size: "3",
  sha256: sha,
});
function request(s: NfsAppendChildSupervisor) {
  return {
    claimId: randomUUID(),
    operationId,
    ownerId,
    generationId: s.generationId,
    revision: "1",
    intentDigest: null,
    sourceIdentity: p.identity,
    action: "stage" as const,
  };
}
describe("bounded product writer stream", () => {
  it("binds immutable payload to claim rather than passing caller identity/path/intent to native", () => {
    const c = request(new NfsAppendChildSupervisor());
    expect(checkedRequest(p, c, r).payload).toEqual(r);
    expect(() =>
      checkedRequest(p, { ...c, ownerId: randomUUID() }, r),
    ).toThrow();
    expect(() =>
      checkedRequest(p, { ...c, operationId: randomUUID() }, r),
    ).toThrow();
    expect(() =>
      checkedRequest(
        p,
        { ...c, sourceIdentity: "nfs-append-v1:" + "f".repeat(64) },
        r,
      ),
    ).toThrow();
    expect(() =>
      checkedRequest(
        p,
        { ...c, action: "link", intentDigest: "f".repeat(64) },
        r,
      ),
    ).toThrow();
    expect(() => checkedRequest(p, c, { ...r, root: "/untrusted" })).toThrow();
    expect(() => encodeFrame({ x: "x".repeat(70000) })).toThrow();
  });
  it("requires the exact local bind and RO API / RW writer split; no direct socket-file bind", () => {
    const at = "/run/homecloud-nfs-append",
      row = (fs: string, flag: string, path = at) =>
        "89 1 0:52 /homecloud-nfs-append/transport " +
        path +
        " " +
        flag +
        ",nosuid - " +
        fs +
        " tmpfs rw";
    for (const fs of ["tmpfs", "ext4", "xfs"]) {
      expect(verifyIpcMount(row(fs, "ro"), "reader")).toBe("89");
      expect(verifyIpcMount(row(fs, "rw"), "writer")).toBe("89");
    }
    expect(() => verifyIpcMount(row("nfs4", "ro"), "reader")).toThrow();
    expect(() => verifyIpcMount(row("tmpfs", "rw"), "reader")).toThrow();
    expect(() => verifyIpcMount(row("tmpfs", "ro"), "writer")).toThrow();
    expect(() =>
      verifyIpcMount(
        row("tmpfs", "ro") + "\n" + row("tmpfs", "ro", at + "/writer.sock"),
        "reader",
      ),
    ).toThrow();
    expect(() =>
      verifyIpcMount(row("tmpfs", "ro") + "\n" + row("tmpfs", "ro"), "reader"),
    ).toThrow();
    expect(() => verifyIpcMount("", "reader")).toThrow();
    expect(() => decodeFrame(Buffer.from('{"v":1,"v":1}'))).toThrow();
  });
  it("non-body actions must see exact EOF before any native authority lookup", () => {
    const s = new NfsAppendChildSupervisor(),
      prep = prepareAppend(p, r, {
        kind: "file",
        nlink: 1,
        handleSha256: "6".repeat(64),
        size: r.size,
        sha256: r.sha256,
      });
    const intent = createAppendPublishIntent(p, prep, {
      authorizationId: randomUUID(),
      accessRevision: "1",
    });
    const q = {
      ...request(s),
      action: "link",
      intentDigest: intent.intentDigest,
    };
    let calls = 0,
      offset = 0;
    const input = Buffer.concat([
      encodeFrame({ v: 1, profile: raw, claim: q, payload: intent }),
      Buffer.from([1]),
    ]);
    const io = {
      readMountInfo() {
        calls++;
        throw Error();
      },
    } as unknown as NfsAppendWorkerIo;
    expect(() =>
      executeAppendChild(io, (out, at, n) => {
        const count = input.copy(out, at, offset, offset + n);
        offset += count;
        return count;
      }),
    ).toThrow();
    expect(calls).toBe(0);
  });
  it("does not adopt any JSON as evidence of actual close and spends dispatch only once", async () => {
    const s = new NfsAppendChildSupervisor(),
      c = request(s);
    expect(() => s.lostAfterClose(c)).toThrow();
    const res = await s.run(
      c,
      {
        file: process.execPath,
        args: [
          "-e",
          "process.stdin.resume(); process.stdin.on('end',()=>process.stdout.write('ok'))",
        ],
        input: Buffer.from("header"),
      },
      3000,
      {
        body: Readable.from([Buffer.from("abc")]),
        bytes: 3,
        idleMs: 500,
        signal: new AbortController().signal,
      },
    );
    expect(res.stdout).toBe("ok");
    expect(res.failure).toBeNull();
    expect(s.lostAfterClose(c)).toMatchObject({ failure: "io", stdout: "" });
    expect(() => s.lostAfterClose({ ...c, revision: "2" })).toThrow();
    await expect(
      s.run(c, { file: process.execPath, args: ["-v"] }, 1000),
    ).rejects.toThrow();
  });
  it.each([
    [],
    [Buffer.from("ab")],
    [Buffer.from("abcd")],
    [Buffer.alloc(2 * 1024 * 1024 + 1)],
  ])(
    "rejects short/long/overlarge body even when child would acknowledge",
    async (...args: unknown[]) => {
      const body = args.filter(Buffer.isBuffer) as Buffer[];
      const s = new NfsAppendChildSupervisor(),
        c = request(s);
      const res = await s.run(
        c,
        {
          file: process.execPath,
          args: [
            "-e",
            "process.stdin.resume(); process.stdin.on('end',()=>process.stdout.write('pretend'))",
          ],
        },
        2000,
        {
          body: Readable.from(body),
          bytes: 3,
          idleMs: 500,
          signal: new AbortController().signal,
        },
      );
      expect(res.failure).not.toBeNull();
      expect(res.stdout).toBe("");
    },
  );
  it("idle pipe and explicit cancellation demand termination; only close releases the slot", async () => {
    for (const cancel of [false, true]) {
      const s = new NfsAppendChildSupervisor(),
        c = request(s),
        body = new PassThrough(),
        a = new AbortController();
      const p = s.run(
        c,
        { file: process.execPath, args: ["-e", "process.stdin.resume()"] },
        1000,
        { body, bytes: 4, idleMs: 80, signal: a.signal },
      );
      expect(s.hasActive(c.operationId)).toBe(true);
      expect(() => s.lostAfterClose(c)).toThrow();
      if (cancel) a.abort();
      try {
        const r = await p;
        expect(r.failure).toBe(cancel ? "io" : "timeout");
        expect(r.stdout).toBe("");
        expect(s.hasActive(c.operationId)).toBe(false);
      } finally {
        body.destroy();
      }
    }
  });
  it("exit with stdio still open does not release the claim even when the deadline has elapsed", async () => {
    const s = new NfsAppendChildSupervisor(),
      c = request(s),
      tmp = mkdtempSync("/tmp/hc-nfs-reap-"),
      armed = join(tmp, "armed");
    // Only the fixture deliberately keeps inherited stdio open to separate
    // EXIT from CLOSE; the signed native entry never launches descendants.
    const code =
      "const cp=require('node:child_process');const fs=require('node:fs');const tail=cp.spawn(process.execPath,['-e','setTimeout(()=>{},650)'],{stdio:['ignore',1,2]});tail.unref();fs.writeFileSync(process.argv[1],'ok');process.exit(0);";
    const flight = s.run(
      c,
      { file: process.execPath, args: ["-e", code, armed] },
      250,
    );
    try {
      for (let i = 0; i < 80 && !existsSync(armed); i++) await sleep(5);
      expect(existsSync(armed)).toBe(true);
      await sleep(300);
      expect(s.hasActive(c.operationId)).toBe(true);
      expect(() => s.lostAfterClose(c)).toThrow();
      const r = await flight;
      expect(r.failure).toBe("timeout");
      expect(r.stdout).toBe("");
      expect(s.hasActive(c.operationId)).toBe(false);
    } finally {
      await flight;
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
