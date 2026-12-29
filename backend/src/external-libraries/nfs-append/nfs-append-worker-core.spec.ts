import { executeCaptureChild } from "./nfs-append-capture-child-entry";
import {
  captureClaimDigest,
  parseCaptureJournal,
  type CaptureAction,
} from "./nfs-append-capture-journal";
import { encodeFrame } from "./nfs-append-writer-wire";
import { createHash } from "node:crypto";
import { parseNfsAppendProfile } from "./nfs-append-profile";
import {
  reserveAppend,
  createAppendPublishIntent,
  createAppendConflictDiscard,
} from "./nfs-append-intent";
import {
  stageAppend,
  inspectReservedAppend,
  linkAppend,
  reconcileAppend,
  reconcileAppendDetailed,
  discardConflictAppend,
  createCaptureStage,
  allocateCaptureStage,
  writeCaptureChunk,
  verifyCaptureStage,
  cancelCaptureStage,
  type NfsAppendCaptureWorkerIo,
  type NfsAppendSnapshot,
} from "./nfs-append-worker-core";

const hash = (data: Buffer | string) =>
  createHash("sha256").update(data).digest("hex");
const data = Buffer.from("exact uploaded content");
const profile = parseNfsAppendProfile({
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
  markerSha256: hash("marker"),
  stagingHandleSha256: "4".repeat(64),
  uploadDirectory: "inbox",
  uploadHandleSha256: "5".repeat(64),
});
const request = {
  operationId: "00b571a9-db2d-42ea-b962-8b7b4abcf187",
  ownerId: "17",
  finalName: "Отчёт.txt",
  sha256: hash(data),
  size: String(data.length),
};
const reservation = reserveAppend(profile, request);
const access = {
  authorizationId: "bab362c8-1959-448e-8b75-1c742c3647b2",
  accessRevision: "17",
};
type Obj = {
  meta: NfsAppendSnapshot;
  bytes: Buffer;
  entries: Map<string, Obj>;
};
function fixture() {
  const mk = (
    kind: "directory" | "file",
    fh: string,
    bytes: Buffer = Buffer.alloc(0),
    mode?: number,
    uid = 1001,
    gid = 65533,
  ): Obj => ({
    meta: {
      type: kind,
      handleSha256: fh,
      mode: mode ?? (kind === "directory" ? 0o40755 : 0o100600),
      uid,
      gid,
      size: String(bytes.length),
      mtime: "1:0",
      ctime: "1:0",
      nlink: kind === "directory" ? 2 : 1,
      mountId: "42",
      devMajor: "0",
      devMinor: "54",
    },
    bytes,
    entries: new Map(),
  });
  const root = mk("directory", profile.rootHandleSha256),
    marker = mk(
      "file",
      profile.markerHandleSha256,
      Buffer.from("marker"),
      0o100444,
      0,
      0,
    );
  const stage = mk(
      "directory",
      profile.stagingHandleSha256,
      undefined,
      0o40700,
    ),
    target = mk("directory", profile.uploadHandleSha256);
  root.entries.set(".homecloud-nfs-source", marker);
  root.entries.set(".homecloud-nfs-staging", stage);
  root.entries.set("inbox", target);
  const deferredUnlink = new Set<Obj>();
  let nextFd = 100;
  const fds = new Map<number, Obj>();
  const pin = (o: Obj) => {
    const fd = nextFd++;
    fds.set(fd, o);
    return fd;
  };
  const get = (fd: number) => {
    const o = fds.get(fd);
    if (!o) throw Error("bad fd");
    return o;
  };
  const events: string[] = [];
  let rootOpens = 0,
    markerOpens = 0;
  let lateSwap:
    | "marker"
    | "root"
    | "target"
    | "source"
    | "stage-name"
    | "foreign"
    | undefined;
  let lateAt = 3;
  let visibleRoot = root,
    beforeLink: (() => void) | undefined;
  const io: NfsAppendCaptureWorkerIo = {
    readMountInfo: () =>
      `42 19 0:54 / ${profile.root} rw,nosuid,nodev,noexec - nfs4 10.77.0.1:/ rw,hard,vers=4.2,proto=tcp,sec=sys,addr=10.77.0.1,lookupcache=none\n`,
    openRoot: () => {
      rootOpens++;
      markerOpens = 0;
      if (
        rootOpens === lateAt &&
        (lateSwap === "source" || lateSwap === "stage-name")
      ) {
        const original = stage.entries.get(reservation.stageName)!;
        if (lateSwap === "source") {
          original.bytes = Buffer.alloc(original.bytes.length, 0x55);
          original.meta = { ...original.meta, ctime: "2:0", mtime: "2:0" };
        } else
          stage.entries.set(
            reservation.stageName,
            mk("file", "8".repeat(64), original.bytes),
          );
        lateSwap = undefined;
      }
      if (rootOpens === lateAt && lateSwap === "foreign") {
        target.entries.set(
          reservation.finalName,
          mk("file", "8".repeat(64), Buffer.from("other")),
        );
        lateSwap = undefined;
      }
      return pin(visibleRoot);
    },
    openDirectory(parent, name) {
      const o = get(parent).entries.get(name);
      if (!o || o.meta.type !== "directory") throw Error("missing directory");
      if (lateSwap === "target" && rootOpens >= 2 && name === "inbox") {
        root.entries.set(name, mk("directory", "9".repeat(64)));
        lateSwap = undefined;
      }
      return pin(o);
    },
    openFile(parent, name) {
      const o = get(parent).entries.get(name);
      if (!o) return null;
      if (o.meta.type !== "file") throw Error("not regular");
      if (name === ".homecloud-nfs-source") {
        markerOpens++;
        if (rootOpens >= 2 && markerOpens === 2) {
          if (lateSwap === "marker") {
            root.entries.set(
              name,
              mk("file", "9".repeat(64), Buffer.from("different")),
            );
            lateSwap = undefined;
          }
          if (lateSwap === "root") {
            visibleRoot = mk("directory", "9".repeat(64));
            lateSwap = undefined;
          }
        }
      }
      return pin(o);
    },
    snapshot: (fd) => ({ ...get(fd).meta }),
    read: (fd, offset, length) => {
      events.push("read:" + get(fd).meta.handleSha256);
      return get(fd).bytes.subarray(offset, offset + length);
    },
    createStage(parent, name) {
      const o = get(parent);
      if (o !== stage || o.entries.has(name)) throw Error("EEXIST");
      const file = mk("file", "6".repeat(64));
      o.entries.set(name, file);
      events.push("create");
      return pin(file);
    },
    openCaptureStage(parent, name, handle) {
      const file = get(parent).entries.get(name);
      if (!file || file.meta.handleSha256 !== handle || file.meta.nlink !== 1)
        throw Error("wrong capture stage");
      return pin(file);
    },
    allocateCapture(parent, name, source, size) {
      const file = get(source);
      if (
        get(parent).entries.get(name) !== file ||
        file.meta.nlink !== 1 ||
        (file.bytes.length !== 0 && file.bytes.length !== size)
      )
        throw Error("wrong allocation");
      if (!file.bytes.length) file.bytes = Buffer.alloc(size);
      file.meta = { ...file.meta, size: String(size) };
      events.push("allocate");
    },
    writeCapturePart(parent, name, source, size, offset, bytes) {
      const file = get(source);
      if (
        get(parent).entries.get(name) !== file ||
        file.meta.nlink !== 1 ||
        file.bytes.length !== size ||
        offset + bytes.length > size
      )
        throw Error("wrong write");
      bytes.copy(file.bytes, offset);
      events.push("capture-write");
    },
    cancelCaptureStage(parent, name, source) {
      const file = get(source);
      if (get(parent).entries.get(name) !== file || file.meta.nlink !== 1)
        throw Error("wrong cancel");
      get(parent).entries.delete(name);
      deferredUnlink.add(file);
      events.push("capture-cancel");
    },
    write(fd, bytes) {
      const o = get(fd);
      o.bytes = Buffer.concat([o.bytes, bytes]);
      o.meta = { ...o.meta, size: String(o.bytes.length) };
      events.push("write");
    },
    sync(fd) {
      events.push("sync:" + get(fd).meta.handleSha256);
    },
    linkFile(source, dest, name) {
      beforeLink?.();
      const t = get(dest),
        s = get(source);
      if (t.entries.has(name)) return "exists";
      t.entries.set(name, s);
      s.meta = { ...s.meta, nlink: s.meta.nlink + 1 };
      events.push("link");
      return "linked";
    },
    unlinkOwnStage(parent, name, source, final) {
      const o = get(parent);
      if (
        o !== stage ||
        o.entries.get(name) !== get(source) ||
        get(source) !== get(final)
      )
        throw Error("wrong stage");
      o.entries.delete(name);
      // Real NFS silly-rename keeps the extra link until open refs close.
      deferredUnlink.add(get(source));
      events.push("unlink-stage");
    },
    unlinkConflictStage(parent, name, source, targetFd, finalName, foreign) {
      const p = get(parent),
        s = get(source),
        t = get(targetFd),
        f = get(foreign);
      if (
        p !== stage ||
        t !== target ||
        p.entries.get(name) !== s ||
        t.entries.get(finalName) !== f ||
        s === f ||
        s.meta.nlink !== 1
      )
        throw Error("wrong conflict");
      p.entries.delete(name);
      deferredUnlink.add(s);
      events.push("discard-stage");
    },
    close(fd) {
      const o = get(fd);
      if (!fds.delete(fd)) throw Error("double close");
      if (deferredUnlink.has(o) && ![...fds.values()].includes(o)) {
        deferredUnlink.delete(o);
        o.meta = { ...o.meta, nlink: o.meta.nlink - 1 };
      }
    },
  };
  return {
    io,
    events,
    stage,
    target,
    fds,
    marker,
    root,
    overmount() {
      visibleRoot = mk("directory", "9".repeat(64));
    },
    swapDuringFresh(
      kind: "marker" | "root" | "target" | "source" | "stage-name" | "foreign",
      at = 3,
    ) {
      lateAt = at;
      lateSwap = kind;
      rootOpens = 0;
      markerOpens = 0;
    },
    race(name: string, bytes: Buffer) {
      beforeLink = () =>
        target.entries.set(name, mk("file", "9".repeat(64), bytes));
    },
  };
}
describe("isolated append worker protocol", () => {
  it("creates private stage with streamed content, verifies full readback before receipt, then links and cleans only exact own stage", () => {
    const f = fixture();
    const prepared = stageAppend(
      profile,
      "42",
      reservation,
      [data.subarray(0, 5), data.subarray(5)],
      f.io,
    );
    expect(f.target.entries.size).toBe(0);
    const intent = createAppendPublishIntent(profile, prepared, access);
    expect(linkAppend(profile, "42", intent, f.io)).toBe("linked");
    expect(f.target.entries.get(request.finalName)?.bytes).toEqual(data);
    expect(f.stage.entries.get(reservation.stageName)?.meta.nlink).toBe(2);
    expect(reconcileAppend(profile, "42", intent, f.io)).toBe("done");
    expect(reconcileAppend(profile, "42", intent, f.io)).toBe("done");
    expect(f.stage.entries.size).toBe(0);
    expect(f.target.entries.get(request.finalName)?.meta.nlink).toBe(1);
    expect(
      f.events.filter((x) => x === "link" || x === "unlink-stage"),
    ).toEqual(["link", "unlink-stage"]);
    expect(f.fds.size).toBe(0);
  });
  it("does not clobber concurrently created target or hash unrelated content", () => {
    const f = fixture();
    const intent = createAppendPublishIntent(
      profile,
      stageAppend(profile, "42", reservation, [data], f.io),
      access,
    );
    const original = Buffer.from("foreign content");
    f.race(request.finalName, original);
    expect(linkAppend(profile, "42", intent, f.io)).toBe("exists");
    expect(reconcileAppend(profile, "42", intent, f.io)).toBe(
      "conflict-keep-stage",
    );
    expect(f.target.entries.get(request.finalName)?.bytes).toEqual(original);
    expect(f.events).not.toContain("read:" + "9".repeat(64));
    expect(f.stage.entries.has(reservation.stageName)).toBe(true);
    expect(f.fds.size).toBe(0);
  });
  function conflictFixture() {
    const f = fixture(),
      i = createAppendPublishIntent(
        profile,
        stageAppend(profile, "42", reservation, [data], f.io),
        access,
      );
    const foreign = Buffer.from("foreign content");
    f.race(request.finalName, foreign);
    expect(linkAppend(profile, "42", i, f.io)).toBe("exists");
    const result = reconcileAppendDetailed(profile, "42", i, f.io);
    expect(result).toEqual({
      state: "conflict-keep-stage",
      foreignHandleSha256: "9".repeat(64),
    });
    return {
      f,
      i,
      foreign,
      discard: createAppendConflictDiscard(profile, i, "9".repeat(64)),
    };
  }
  it("discards only the exact separately staged conflict; a lost ACK repeats proof without another unlink", () => {
    const { f, foreign, discard } = conflictFixture();
    expect(discardConflictAppend(profile, "42", discard, f.io)).toEqual({
      state: "discarded",
      foreignHandleSha256: "9".repeat(64),
    });
    expect(f.stage.entries.has(reservation.stageName)).toBe(false);
    expect(f.target.entries.get(request.finalName)?.bytes).toEqual(foreign);
    expect(f.events).not.toContain("read:" + "9".repeat(64));
    expect(f.events.filter((e) => e === "discard-stage")).toHaveLength(1);
    expect(discardConflictAppend(profile, "42", discard, f.io)).toEqual({
      state: "discarded",
      foreignHandleSha256: "9".repeat(64),
    });
    expect(f.events.filter((e) => e === "discard-stage")).toHaveLength(1);
    expect(f.fds.size).toBe(0);
  });
  it("refuses changed foreign or corrupted own stage, leaves existing file and stage intact", () => {
    const a = conflictFixture();
    const old = a.f.target.entries.get(request.finalName)!;
    old.meta = { ...old.meta, handleSha256: "8".repeat(64) };
    expect(() =>
      discardConflictAppend(profile, "42", a.discard, a.f.io),
    ).toThrow();
    expect(a.f.stage.entries.has(reservation.stageName)).toBe(true);
    expect(a.f.target.entries.get(request.finalName)?.bytes).toEqual(a.foreign);
    expect(a.f.events).not.toContain("discard-stage");
    const b = conflictFixture();
    b.f.stage.entries.get(reservation.stageName)!.bytes = Buffer.alloc(
      data.length,
      1,
    );
    expect(() =>
      discardConflictAppend(profile, "42", b.discard, b.f.io),
    ).toThrow();
    expect(b.f.stage.entries.has(reservation.stageName)).toBe(true);
    expect(b.f.events).not.toContain("discard-stage");
    expect(b.f.fds.size).toBe(0);
  });
  it("cannot discard an already linked own publication, nor late private stage substitution", () => {
    const f = fixture(),
      i = createAppendPublishIntent(
        profile,
        stageAppend(profile, "42", reservation, [data], f.io),
        access,
      );
    linkAppend(profile, "42", i, f.io);
    expect(() =>
      discardConflictAppend(
        profile,
        "42",
        createAppendConflictDiscard(profile, i, "9".repeat(64)),
        f.io,
      ),
    ).toThrow();
    expect(f.stage.entries.has(reservation.stageName)).toBe(true);
    expect(f.events).not.toContain("discard-stage");
    const a = conflictFixture();
    a.f.swapDuringFresh("stage-name");
    expect(() =>
      discardConflictAppend(profile, "42", a.discard, a.f.io),
    ).toThrow();
    expect(a.f.events).not.toContain("discard-stage");
    expect(a.f.fds.size).toBe(0);
    const b = conflictFixture();
    b.f.swapDuringFresh("foreign");
    expect(() =>
      discardConflictAppend(profile, "42", b.discard, b.f.io),
    ).toThrow();
    expect(b.f.stage.entries.has(reservation.stageName)).toBe(true);
    expect(b.f.events).not.toContain("discard-stage");
    expect(b.f.fds.size).toBe(0);
  });
  it("refuses a corrupted stream without publishing or blindly deleting unknown stage", () => {
    const f = fixture();
    expect(() =>
      stageAppend(profile, "42", reservation, [Buffer.from("wrong")], f.io),
    ).toThrow();
    expect(f.target.entries.size).toBe(0);
    expect(f.events).not.toContain("unlink-stage");
    expect(f.fds.size).toBe(0);
  });
  it("refuses stale visible root or wrong marker; retains exact earlier stage", () => {
    const f = fixture();
    const intent = createAppendPublishIntent(
      profile,
      stageAppend(profile, "42", reservation, [data], f.io),
      access,
    );
    f.overmount();
    expect(() => linkAppend(profile, "42", intent, f.io)).toThrow();
    expect(f.target.entries.size).toBe(0);
    expect(f.stage.entries.has(reservation.stageName)).toBe(true);
    expect(f.fds.size).toBe(0);
  });
  it.each(["marker", "root", "target"] as const)(
    "refuses late %s replacement before raw LINK",
    (kind) => {
      const f = fixture();
      const i = createAppendPublishIntent(
        profile,
        stageAppend(profile, "42", reservation, [data], f.io),
        access,
      );
      f.swapDuringFresh(kind);
      expect(() => linkAppend(profile, "42", i, f.io)).toThrow();
      expect(f.target.entries.size).toBe(0);
      expect(f.events).not.toContain("link");
      expect(f.fds.size).toBe(0);
    },
  );
  it.each(["source", "stage-name"] as const)(
    "refuses detectable late %s change after full proof before raw LINK",
    (kind) => {
      const f = fixture();
      const i = createAppendPublishIntent(
        profile,
        stageAppend(profile, "42", reservation, [data], f.io),
        access,
      );
      f.swapDuringFresh(kind);
      expect(() => linkAppend(profile, "42", i, f.io)).toThrow();
      expect(f.events).not.toContain("link");
      expect(f.target.entries.size).toBe(0);
      expect(f.fds.size).toBe(0);
    },
  );
  it("retains own stage if same linked inode changes after cleanup evidence during last authority proof", () => {
    const f = fixture();
    const i = createAppendPublishIntent(
      profile,
      stageAppend(profile, "42", reservation, [data], f.io),
      access,
    );
    linkAppend(profile, "42", i, f.io);
    f.swapDuringFresh("source", 5);
    expect(() => reconcileAppend(profile, "42", i, f.io)).toThrow();
    expect(f.events).not.toContain("unlink-stage");
    expect(f.stage.entries.has(reservation.stageName)).toBe(true);
    expect(f.fds.size).toBe(0);
  });
  it("requalifies a complete private reserved stage after lost prepare ACK without recreating or deleting anything", () => {
    const f = fixture();
    const prepared = stageAppend(profile, "42", reservation, [data], f.io);
    expect(inspectReservedAppend(profile, "42", reservation, f.io)).toEqual({
      state: "prepared",
      prepared,
    });
    expect(f.events.filter((x) => x === "create")).toHaveLength(1);
    expect(f.target.entries.size).toBe(0);
    expect(f.events).not.toContain("unlink-stage");
    expect(f.fds.size).toBe(0);
  });
  it("distinguishes fresh ENOENT from incomplete/wrong bytes and retains the partial stage", () => {
    const f = fixture();
    expect(inspectReservedAppend(profile, "42", reservation, f.io)).toEqual({
      state: "missing",
    });
    expect(() =>
      stageAppend(profile, "42", reservation, [Buffer.from("short")], f.io),
    ).toThrow();
    expect(inspectReservedAppend(profile, "42", reservation, f.io)).toEqual({
      state: "hold",
    });
    expect(f.stage.entries.has(reservation.stageName)).toBe(true);
    expect(f.events).not.toContain("unlink-stage");
    expect(f.fds.size).toBe(0);
  });
  it("never cleans actual linked stage when final proof changed", () => {
    const f = fixture();
    const intent = createAppendPublishIntent(
      profile,
      stageAppend(profile, "42", reservation, [data], f.io),
      access,
    );
    linkAppend(profile, "42", intent, f.io);
    f.target.entries.get(request.finalName)!.bytes = Buffer.alloc(
      data.length,
      1,
    );
    expect(reconcileAppend(profile, "42", intent, f.io)).toBe("uncertain");
    expect(f.stage.entries.has(reservation.stageName)).toBe(true);
    expect(f.events).not.toContain("unlink-stage");
    expect(f.fds.size).toBe(0);
  });
});

describe("capture worker transitions; no publication until full SHA verification", () => {
  const cursor = { size: reservation.size, offset: "0", last: null };
  const part = { offset: "0", bytes: data.length, sha256: hash(data) };
  it("returns exact privately created identity before allocation, then durable chunk receipt and prepared proof", () => {
    const f = fixture();
    const identity = createCaptureStage(profile, "42", reservation, f.io);
    expect(identity).toBe("6".repeat(64));
    expect(f.events).not.toContain("allocate");
    expect(f.stage.entries.get(reservation.stageName)?.meta.size).toBe("0");
    allocateCaptureStage(profile, "42", reservation, identity, f.io);
    expect(f.events).toContain("allocate");
    expect(() =>
      verifyCaptureStage(profile, "42", reservation, identity, cursor, f.io),
    ).toThrow();
    const next = writeCaptureChunk(
      profile,
      "42",
      reservation,
      identity,
      cursor,
      part,
      data,
      f.io,
    );
    expect(next.offset).toBe(reservation.size);
    expect(f.events.filter((e) => e === "capture-write")).toHaveLength(1);
    expect(
      writeCaptureChunk(
        profile,
        "42",
        reservation,
        identity,
        next,
        part,
        data,
        f.io,
      ),
    ).toEqual(next);
    expect(f.events.filter((e) => e === "capture-write")).toHaveLength(1);
    expect(
      verifyCaptureStage(profile, "42", reservation, identity, next, f.io),
    ).toEqual({ reservation, stageHandleSha256: identity });
    expect(f.target.entries.size).toBe(0);
    expect(f.fds.size).toBe(0);
  });
  it("rejects unknown stage identity, corrupt part, changed mount or incomplete receipt without new writes", () => {
    const f = fixture();
    const identity = createCaptureStage(profile, "42", reservation, f.io);
    expect(() =>
      createCaptureStage(profile, "42", reservation, f.io),
    ).toThrow();
    expect(() =>
      allocateCaptureStage(profile, "42", reservation, "7".repeat(64), f.io),
    ).toThrow();
    allocateCaptureStage(profile, "42", reservation, identity, f.io);
    expect(() =>
      writeCaptureChunk(
        profile,
        "42",
        reservation,
        identity,
        cursor,
        part,
        Buffer.alloc(data.length),
        f.io,
      ),
    ).toThrow();
    f.overmount();
    expect(() =>
      writeCaptureChunk(
        profile,
        "42",
        reservation,
        identity,
        cursor,
        part,
        data,
        f.io,
      ),
    ).toThrow();
    expect(f.events).not.toContain("capture-write");
    expect(f.fds.size).toBe(0);
  });
  it("does not prepare inconsistent full-file digest even when all parts have receipts", () => {
    const f = fixture();
    const identity = createCaptureStage(profile, "42", reservation, f.io);
    allocateCaptureStage(profile, "42", reservation, identity, f.io);
    const wrongData = Buffer.alloc(data.length, 0x33);
    const next = writeCaptureChunk(
      profile,
      "42",
      reservation,
      identity,
      cursor,
      { ...part, sha256: hash(wrongData) },
      wrongData,
      f.io,
    );
    expect(() =>
      verifyCaptureStage(profile, "42", reservation, identity, next, f.io),
    ).toThrow();
    expect(f.target.entries.size).toBe(0);
  });
  it("cancels only exact private stage and verifies absence after descriptor closure", () => {
    const f = fixture();
    const identity = createCaptureStage(profile, "42", reservation, f.io);
    allocateCaptureStage(profile, "42", reservation, identity, f.io);
    expect(() =>
      cancelCaptureStage(profile, "42", reservation, "7".repeat(64), f.io),
    ).toThrow();
    expect(f.stage.entries.has(reservation.stageName)).toBe(true);
    cancelCaptureStage(profile, "42", reservation, identity, f.io);
    expect(f.stage.entries.has(reservation.stageName)).toBe(false);
    expect(f.fds.size).toBe(0);
    expect(f.target.entries.size).toBe(0);
  });
});

it("capture subprocess frame confirms durable bytes only after exact body and EOF", () => {
  const f = fixture();
  const { root, readRoot, identity, ...raw } = profile;
  expect(root).toBeTruthy();
  expect(readRoot).toBeTruthy();
  const enrollment = {
    protocol: "append-resumable-v1",
    sourceIdentity: identity,
    rootHandleSha256: profile.rootHandleSha256,
    markerHandleSha256: profile.markerHandleSha256,
    markerSha256: profile.markerSha256,
    stagingHandleSha256: profile.stagingHandleSha256,
    uploadHandleSha256: profile.uploadHandleSha256,
  };
  let capture = parseCaptureJournal(profile, reservation, {
    stageHandleSha256: null,
    allocated: false,
    cursor: { size: reservation.size, offset: "0", last: null },
    pendingPart: null,
    cancelRequested: false,
  });
  const invoke = (action: CaptureAction, body = Buffer.alloc(0)) => {
    const claim = {
      claimId: "bab362c8-1959-448e-8b75-1c742c3647b2",
      operationId: reservation.operationId,
      ownerId: reservation.ownerId,
      sourceIdentity: identity,
      generationId: "bab362c8-1959-448e-8b75-1c742c3647b3",
      revision: "1",
      action,
      intentDigest: captureClaimDigest(reservation, capture, action),
    };
    const frame = Buffer.concat([
      encodeFrame({
        v: 2,
        profile: raw,
        enrollment,
        claim,
        payload: { reservation, capture },
      }),
      body,
    ]);
    let at = 0;
    return executeCaptureChild(f.io, (buffer, offset, n) => {
      const count = Math.min(n, frame.length - at);
      frame.copy(buffer, offset, at, at + count);
      at += count;
      return count;
    }).result;
  };
  expect(() => invoke("capture-create", Buffer.from("extra"))).toThrow();
  expect(f.stage.entries.size).toBe(0);
  expect(invoke("capture-create")).toEqual({
    state: "created",
    stageHandleSha256: "6".repeat(64),
  });
  capture = { ...capture, stageHandleSha256: "6".repeat(64) };
  expect(invoke("capture-allocate")).toEqual({ state: "allocated" });
  const part = { offset: "0", bytes: data.length, sha256: hash(data) };
  capture = { ...capture, allocated: true, pendingPart: part };
  expect(() => invoke("capture-chunk", data.subarray(1))).toThrow();
  expect(() =>
    invoke("capture-chunk", Buffer.concat([data, Buffer.from("extra")])),
  ).toThrow();
  expect(() => invoke("capture-chunk", Buffer.alloc(data.length))).toThrow();
  expect(f.events).not.toContain("capture-write");
  const cursor = {
    size: reservation.size,
    offset: reservation.size,
    last: part,
  };
  expect(invoke("capture-chunk", data)).toEqual({ state: "written", cursor });
  capture = { ...capture, pendingPart: null, cursor };
  expect(invoke("capture-verify")).toEqual({
    state: "prepared",
    prepared: { reservation, stageHandleSha256: "6".repeat(64) },
  });
  expect(f.target.entries.size).toBe(0);
  expect(f.fds.size).toBe(0);
});
