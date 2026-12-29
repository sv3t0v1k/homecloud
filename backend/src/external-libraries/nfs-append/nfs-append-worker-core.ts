import { createHash } from "node:crypto";
import {
  parseCaptureCursor,
  classifyCaptureChunk,
  nextCaptureCursor,
  verifyCaptureChunkBytes,
  type CaptureCursor,
} from "./nfs-append-capture-cursor";
import {
  NFS_APPEND_GID,
  NFS_APPEND_UID,
  NFS_APPEND_STAGING,
  verifyNfsAppendWriterMount,
  type NfsAppendSource,
} from "./nfs-append-profile";
import { NFS_MARKER, type NfsMountSnapshot } from "../nfs/nfs-profile";
import {
  parseAppendReservation,
  prepareAppend,
  parseAppendPublishIntent,
  createAppendConflictDiscard,
  parseAppendConflictDiscard,
  decideAppendRecovery,
  type AppendPublishIntent,
  type AppendFileEvidence,
  type PreparedAppend,
  type AppendRecoveryDecision,
} from "./nfs-append-intent";

// Only a dedicated subprocess may receive real NFS IO. This is intentionally
// isolated from Nest, SQL transactions, the existing v2 reader and all local IO.
export const NFS_APPEND_CHUNK_LIMIT = 2 * 1024 * 1024;
export interface NfsAppendSnapshot extends NfsMountSnapshot {
  readonly type: "file" | "directory";
  readonly handleSha256: string;
  readonly uid: number;
  readonly gid: number;
  readonly mode: number;
  readonly size: string;
  readonly nlink: number;
  readonly mtime: string;
  readonly ctime: string;
}
export interface NfsAppendWorkerIo {
  readMountInfo(): string;
  openRoot(root: string): number;
  openDirectory(parent: number, name: string): number;
  // null only for actual ENOENT on already verified direct parent, never stale/timeout.
  openFile(parent: number, name: string): number | null;
  snapshot(fd: number): NfsAppendSnapshot;
  read(fd: number, offset: number, length: number): Buffer;
  createStage(parent: number, name: string): number;
  write(fd: number, bytes: Buffer): void;
  sync(fd: number): void;
  linkFile(source: number, dest: number, name: string): "linked" | "exists";
  unlinkOwnStage(
    parent: number,
    name: string,
    source: number,
    final: number,
  ): void;
  // Only private stage unlink; the foreign target is a proof, never the
  // path passed to unlink. Actual child and durable approval gates required.
  unlinkConflictStage(
    parent: number,
    name: string,
    source: number,
    target: number,
    finalName: string,
    foreign: number,
  ): void;
  close(fd: number): void;
}
function unavailable(): never {
  throw Error("NFS append operation unavailable");
}
function check(condition: unknown): asserts condition {
  if (!condition) unavailable();
}
const sha = /^[0-9a-f]{64}$/;
function scope<T>(
  io: NfsAppendWorkerIo,
  run: (own: (fd: number) => number) => T,
): T {
  const fds: number[] = [];
  try {
    return run((fd) => {
      check(Number.isInteger(fd) && fd >= 0 && !fds.includes(fd));
      fds.push(fd);
      return fd;
    });
  } finally {
    let failed = false;
    for (const fd of fds.reverse()) {
      try {
        io.close(fd);
      } catch {
        failed = true;
      }
    }
    if (failed) unavailable();
  }
}
function snap(
  io: NfsAppendWorkerIo,
  fd: number,
  mount: NfsMountSnapshot,
  kind: "file" | "directory",
): NfsAppendSnapshot {
  const s = io.snapshot(fd);
  check(
    s.type === kind &&
      s.mountId === mount.mountId &&
      s.devMajor === mount.devMajor &&
      s.devMinor === mount.devMinor &&
      sha.test(s.handleSha256) &&
      /^(0|[1-9][0-9]{0,15})$/.test(s.size) &&
      Number.isSafeInteger(Number(s.size)) &&
      Number.isInteger(s.nlink) &&
      s.nlink > 0 &&
      s.nlink <= 0xffffffff &&
      Number.isInteger(s.uid) &&
      s.uid >= 0 &&
      s.uid <= 0xffffffff &&
      Number.isInteger(s.gid) &&
      s.gid >= 0 &&
      s.gid <= 0xffffffff &&
      Number.isInteger(s.mode) &&
      s.mode >= 0 &&
      s.mode <= 0xffff &&
      (s.mode & 0xf000) === (kind === "file" ? 0x8000 : 0x4000) &&
      /^-?\d+:\d{1,9}$/.test(s.mtime) &&
      /^-?\d+:\d{1,9}$/.test(s.ctime),
  );
  return s;
}
function same(a: NfsAppendSnapshot, b: NfsAppendSnapshot): boolean {
  return (
    a.type === b.type &&
    a.handleSha256 === b.handleSha256 &&
    a.mountId === b.mountId &&
    a.devMajor === b.devMajor &&
    a.devMinor === b.devMinor &&
    a.uid === b.uid &&
    a.gid === b.gid &&
    a.mode === b.mode &&
    a.size === b.size &&
    a.nlink === b.nlink &&
    a.mtime === b.mtime &&
    a.ctime === b.ctime
  );
}
function digest(
  io: NfsAppendWorkerIo,
  fd: number,
  mount: NfsMountSnapshot,
  before: NfsAppendSnapshot,
  limit: number,
): string {
  const size = Number(before.size);
  check(size <= limit);
  const h = createHash("sha256");
  for (let offset = 0; offset < size;) {
    const length = Math.min(NFS_APPEND_CHUNK_LIMIT, size - offset);
    const chunk = io.read(fd, offset, length);
    check(Buffer.isBuffer(chunk) && chunk.length === length);
    h.update(chunk);
    offset += length;
  }
  check(same(before, snap(io, fd, mount, "file")));
  return h.digest("hex");
}
function service(s: NfsAppendSnapshot): boolean {
  return s.uid === NFS_APPEND_UID && s.gid === NFS_APPEND_GID;
}
type Authority = {
  root: number;
  stage: number;
  target: number;
  mount: NfsMountSnapshot;
};
function authority<T>(
  profile: NfsAppendSource,
  runtimeId: string,
  io: NfsAppendWorkerIo,
  body: (a: Authority, own: (fd: number) => number) => T,
  beforeVisibility?: (a: Authority, own: (fd: number) => number) => void,
): T {
  const mount = verifyNfsAppendWriterMount(
    profile,
    io.readMountInfo(),
    runtimeId,
  );
  return scope(io, (own) => {
    const root = own(io.openRoot(profile.root));
    check(
      snap(io, root, mount, "directory").handleSha256 ===
        profile.rootHandleSha256,
    );
    function checkMarker() {
      const fd = io.openFile(root, NFS_MARKER);
      check(fd !== null);
      own(fd);
      const s = snap(io, fd, mount, "file");
      check(
        s.handleSha256 === profile.markerHandleSha256 &&
          s.nlink === 1 &&
          digest(io, fd, mount, s, 4096) === profile.markerSha256,
      );
      return s;
    }
    const marker = checkMarker();
    function openStage() {
      const fd = own(io.openDirectory(root, NFS_APPEND_STAGING)),
        st = snap(io, fd, mount, "directory");
      check(
        st.handleSha256 === profile.stagingHandleSha256 &&
          service(st) &&
          (st.mode & 0o7777) === 0o700,
      );
      return fd;
    }
    function openTarget() {
      const fd = own(io.openDirectory(root, profile.uploadDirectory)),
        tt = snap(io, fd, mount, "directory");
      // Enrollment must also attest topology ownership; mode alone can't rule
      // out a privileged server-side writer or an NFSv4 ACL granting extra rights.
      check(
        tt.handleSha256 === profile.uploadHandleSha256 &&
          service(tt) &&
          (tt.mode & 0o022) === 0,
      );
      return fd;
    }
    const stage = openStage(),
      target = openTarget();
    check(same(marker, checkMarker()));
    // A pinned correct marker can be hidden/replaced at its name while its
    // descriptor is still valid. Re-resolve the path AFTER the content read.
    const markerVisible = io.openFile(root, NFS_MARKER);
    check(markerVisible !== null);
    own(markerVisible);
    check(same(marker, snap(io, markerVisible, mount, "file")));
    // Same root/directories must still be visible at their approved names.
    openStage();
    openTarget();
    const again = verifyNfsAppendWriterMount(
      profile,
      io.readMountInfo(),
      runtimeId,
    );
    check(
      again.devMajor === mount.devMajor && again.devMinor === mount.devMinor,
    );
    beforeVisibility?.({ root, stage, target, mount }, own);
    // An ancestor overmount can leave the original mountinfo row and all
    // pinned descriptors valid. Check absolute visibility last, before use.
    const visibleRoot = own(io.openRoot(profile.root));
    check(
      snap(io, visibleRoot, mount, "directory").handleSha256 ===
        profile.rootHandleSha256,
    );
    const visibleMount = verifyNfsAppendWriterMount(
      profile,
      io.readMountInfo(),
      runtimeId,
    );
    check(
      visibleMount.devMajor === mount.devMajor &&
        visibleMount.devMinor === mount.devMinor,
    );
    return body({ root, stage, target, mount }, own);
  });
}
function fresh(
  profile: NfsAppendSource,
  mountId: string,
  io: NfsAppendWorkerIo,
  prior: Authority,
  beforeVisibility?: (a: Authority, own: (fd: number) => number) => void,
): void {
  authority(
    profile,
    mountId,
    io,
    (a) => {
      check(
        a.mount.devMajor === prior.mount.devMajor &&
          a.mount.devMinor === prior.mount.devMinor,
      );
    },
    beforeVisibility,
  );
}
type Opened = {
  fd: number | null;
  proof: AppendFileEvidence;
  snapshot?: NfsAppendSnapshot;
};
function evidence(
  io: NfsAppendWorkerIo,
  parent: number,
  name: string,
  fh: string,
  mount: NfsMountSnapshot,
  expectedSize: string,
  own: (fd: number) => number,
): Opened {
  const fd = io.openFile(parent, name);
  if (fd === null) return { fd: null, proof: { kind: "absent" } };
  own(fd);
  const s = snap(io, fd, mount, "file");
  if (s.handleSha256 !== fh)
    return {
      fd,
      snapshot: s,
      proof: { kind: "foreign", handleSha256: s.handleSha256 },
    };
  if (
    !service(s) ||
    (s.mode & 0o7777) !== 0o600 ||
    s.size !== expectedSize ||
    s.nlink > 2
  )
    return { fd, proof: { kind: "unavailable" } };
  return {
    fd,
    snapshot: s,
    proof: {
      kind: "file",
      handleSha256: fh,
      nlink: s.nlink,
      size: s.size,
      sha256: digest(io, fd, mount, s, Number(expectedSize)),
    },
  };
}
function recheckPinned(
  io: NfsAppendWorkerIo,
  opened: Opened,
  mount: NfsMountSnapshot,
): void {
  check(
    opened.fd !== null &&
      opened.snapshot &&
      (opened.proof.kind === "file" || opened.proof.kind === "foreign"),
  );
  check(same(opened.snapshot, snap(io, opened.fd, mount, "file")));
}
function recheckNamed(
  io: NfsAppendWorkerIo,
  opened: Opened,
  parent: number,
  name: string,
  mount: NfsMountSnapshot,
  own: (fd: number) => number,
): void {
  recheckPinned(io, opened, mount);
  const fd = io.openFile(parent, name);
  check(fd !== null);
  own(fd);
  check(opened.snapshot && same(opened.snapshot, snap(io, fd, mount, "file")));
}
function isExact(
  i: AppendPublishIntent,
  proof: AppendFileEvidence,
  nlink: number,
): proof is Extract<AppendFileEvidence, { kind: "file" }> {
  const { reservation: r, stageHandleSha256: fh } = i.prepared;
  return (
    proof.kind === "file" &&
    proof.handleSha256 === fh &&
    proof.sha256 === r.sha256 &&
    proof.size === r.size &&
    proof.nlink === nlink
  );
}
function observations(
  i: AppendPublishIntent,
  io: NfsAppendWorkerIo,
  a: Authority,
  own: (fd: number) => number,
) {
  const { reservation: r, stageHandleSha256: fh } = i.prepared;
  return {
    stage: evidence(io, a.stage, r.stageName, fh, a.mount, r.size, own),
    final: evidence(io, a.target, r.finalName, fh, a.mount, r.size, own),
  };
}
export function stageAppend(
  profile: NfsAppendSource,
  mountId: string,
  input: unknown,
  chunks: Iterable<Buffer>,
  io: NfsAppendWorkerIo,
): PreparedAppend {
  const r = parseAppendReservation(profile, input),
    limit = Number(r.size);
  return authority(profile, mountId, io, (a, own) => {
    fresh(profile, mountId, io, a);
    const fd = own(io.createStage(a.stage, r.stageName)),
      first = snap(io, fd, a.mount, "file");
    check(
      service(first) &&
        (first.mode & 0o7777) === 0o600 &&
        first.nlink === 1 &&
        first.size === "0" &&
        ![
          profile.rootHandleSha256,
          profile.markerHandleSha256,
          profile.stagingHandleSha256,
          profile.uploadHandleSha256,
        ].includes(first.handleSha256),
    );
    let offset = 0;
    const digestStream = createHash("sha256");
    for (const bytes of chunks) {
      check(
        Buffer.isBuffer(bytes) &&
          bytes.length > 0 &&
          bytes.length <= NFS_APPEND_CHUNK_LIMIT &&
          bytes.length <= limit - offset,
      );
      io.write(fd, bytes);
      digestStream.update(bytes);
      offset += bytes.length;
    }
    check(offset === limit && digestStream.digest("hex") === r.sha256);
    io.sync(fd);
    io.sync(a.stage);
    fresh(profile, mountId, io, a);
    const current = snap(io, fd, a.mount, "file");
    check(
      current.handleSha256 === first.handleSha256 &&
        current.size === r.size &&
        current.nlink === 1 &&
        service(current) &&
        (current.mode & 0o7777) === 0o600,
    );
    const staged = evidence(
      io,
      a.stage,
      r.stageName,
      current.handleSha256,
      a.mount,
      r.size,
      own,
    );
    const prepared = prepareAppend(profile, r, staged.proof);
    fresh(profile, mountId, io, a);
    return prepared;
  });
}
export function linkAppend(
  profile: NfsAppendSource,
  mountId: string,
  input: unknown,
  io: NfsAppendWorkerIo,
): "linked" | "exists" {
  const intent = parseAppendPublishIntent(profile, input),
    { reservation: r, stageHandleSha256: fh } = intent.prepared;
  return authority(profile, mountId, io, (a, own) => {
    const source = evidence(io, a.stage, r.stageName, fh, a.mount, r.size, own);
    check(source.fd !== null && isExact(intent, source.proof, 1));
    // Full bytes were hashed already. Verify the pinned descriptor and
    // fresh name in the visible root chain immediately before LINK, without
    // another full file read. Exclusive worker/namespace ownership remains
    // mandatory; metadata cannot prove concurrent arbitrary writer exclusion.
    fresh(profile, mountId, io, a, (visible, ownVisible) =>
      recheckNamed(
        io,
        source,
        visible.stage,
        r.stageName,
        visible.mount,
        ownVisible,
      ),
    );
    recheckPinned(io, source, a.mount);
    const result = io.linkFile(source.fd, a.target, r.finalName);
    check(result === "linked" || result === "exists");
    if (result === "linked") {
      io.sync(source.fd);
      io.sync(a.target);
      const o = observations(intent, io, a, own);
      check(
        isExact(intent, o.stage.proof, 2) && isExact(intent, o.final.proof, 2),
      );
    }
    fresh(profile, mountId, io, a);
    return result;
  });
}
export type AppendReconcileResult =
  | {
      readonly state:
        Exclude<AppendRecoveryDecision, "conflict-keep-stage"> | "done";
    }
  | {
      readonly state: "conflict-keep-stage";
      readonly foreignHandleSha256: string;
    };
export function reconcileAppendDetailed(
  profile: NfsAppendSource,
  mountId: string,
  input: unknown,
  io: NfsAppendWorkerIo,
): AppendReconcileResult {
  const intent = parseAppendPublishIntent(profile, input),
    r = intent.prepared.reservation;
  return authority(profile, mountId, io, (a) => {
    // Linux NFS may silly-rename an unlinked, still-open file until its
    // last reference closes. Dispose ALL file descriptors before the final
    // nlink1 proof. Do not waive that proof or treat a hidden link as done.
    const decision = scope<AppendReconcileResult>(io, (own) => {
      const o = observations(intent, io, a, own);
      const d = decideAppendRecovery(profile, intent, mountId, {
        intentDigest: intent.intentDigest,
        sourceIdentity: profile.identity,
        mountId,
        stage: o.stage.proof,
        final: o.final.proof,
      });
      if (d === "conflict-keep-stage") {
        check(
          isExact(intent, o.stage.proof, 1) && o.final.proof.kind === "foreign",
        );
        const proof = createAppendConflictDiscard(
          profile,
          intent,
          o.final.proof.handleSha256,
        );
        fresh(profile, mountId, io, a, (visible, ownVisible) => {
          recheckNamed(
            io,
            o.stage,
            visible.stage,
            r.stageName,
            visible.mount,
            ownVisible,
          );
          recheckNamed(
            io,
            o.final,
            visible.target,
            r.finalName,
            visible.mount,
            ownVisible,
          );
        });
        recheckPinned(io, o.stage, a.mount);
        recheckPinned(io, o.final, a.mount);
        return { state: d, foreignHandleSha256: proof.foreignHandleSha256 };
      }
      if (d !== "clean-own-stage" && d !== "verify-final") {
        fresh(profile, mountId, io, a);
        return { state: d };
      }
      check(o.final.fd !== null);
      io.sync(o.final.fd);
      io.sync(a.target);
      fresh(profile, mountId, io, a);
      if (d === "clean-own-stage") {
        const current = observations(intent, io, a, own);
        check(
          current.stage.fd !== null &&
            current.final.fd !== null &&
            isExact(intent, current.stage.proof, 2) &&
            isExact(intent, current.final.proof, 2),
        );
        fresh(profile, mountId, io, a, (visible, ownVisible) => {
          recheckNamed(
            io,
            current.stage,
            visible.stage,
            r.stageName,
            visible.mount,
            ownVisible,
          );
          recheckNamed(
            io,
            current.final,
            visible.target,
            r.finalName,
            visible.mount,
            ownVisible,
          );
        });
        recheckPinned(io, current.stage, a.mount);
        recheckPinned(io, current.final, a.mount);
        io.unlinkOwnStage(
          a.stage,
          r.stageName,
          current.stage.fd,
          current.final.fd,
        );
      }
      return { state: d };
    });
    if (
      decision.state !== "clean-own-stage" &&
      decision.state !== "verify-final"
    )
      return decision;
    io.sync(a.stage);
    fresh(profile, mountId, io, a);
    scope(io, (own) => {
      const verified = observations(intent, io, a, own);
      check(
        verified.final.fd !== null &&
          verified.stage.proof.kind === "absent" &&
          isExact(intent, verified.final.proof, 1),
      );
      io.sync(verified.final.fd);
      io.sync(a.target);
      io.sync(a.stage);
    });
    fresh(profile, mountId, io, a);
    scope(io, (own) => {
      const final = observations(intent, io, a, own);
      check(
        final.stage.proof.kind === "absent" &&
          isExact(intent, final.final.proof, 1),
      );
    });
    fresh(profile, mountId, io, a);
    return { state: "done" };
  });
}
export function reconcileAppend(
  profile: NfsAppendSource,
  mountId: string,
  input: unknown,
  io: NfsAppendWorkerIo,
): AppendRecoveryDecision | "done" {
  return reconcileAppendDetailed(profile, mountId, input, io).state;
}

// Explicit owner-confirmed private-stage discard only. A durable exact foreign
// FH and irreversible discard approval must precede launch. No overwrite,
// final unlink, partial/unknown cleanup, or raw LINK is performed here.
export function discardConflictAppend(
  profile: NfsAppendSource,
  mountId: string,
  input: unknown,
  io: NfsAppendWorkerIo,
): { readonly state: "discarded"; readonly foreignHandleSha256: string } {
  const discard = parseAppendConflictDiscard(profile, input),
    intent = discard.intent,
    r = intent.prepared.reservation;
  const foreign = discard.foreignHandleSha256;
  return authority(profile, mountId, io, (a) => {
    function proveForeign(o: Opened) {
      check(
        o.fd !== null &&
          o.proof.kind === "foreign" &&
          o.proof.handleSha256 === foreign,
      );
    }
    function proveAbsent(parent: number, own: (fd: number) => number) {
      const fd = io.openFile(parent, r.stageName);
      if (fd !== null) {
        own(fd);
        unavailable();
      }
    }
    // Close all pinned file FDs before final ENOENT check (NFS silly-rename).
    scope(io, (own) => {
      const o = observations(intent, io, a, own);
      proveForeign(o.final);
      if (o.stage.proof.kind === "absent") {
        // Possible lost acknowledgement of a previously approved discard.
        // Never inferred from timeout, only current visible ENOENT + same foreign.
        fresh(profile, mountId, io, a, (visible, ownVisible) => {
          proveAbsent(visible.stage, ownVisible);
          recheckNamed(
            io,
            o.final,
            visible.target,
            r.finalName,
            visible.mount,
            ownVisible,
          );
        });
        recheckPinned(io, o.final, a.mount);
        return;
      }
      check(o.stage.fd !== null && isExact(intent, o.stage.proof, 1));
      fresh(profile, mountId, io, a, (visible, ownVisible) => {
        recheckNamed(
          io,
          o.stage,
          visible.stage,
          r.stageName,
          visible.mount,
          ownVisible,
        );
        recheckNamed(
          io,
          o.final,
          visible.target,
          r.finalName,
          visible.mount,
          ownVisible,
        );
      });
      recheckPinned(io, o.stage, a.mount);
      recheckPinned(io, o.final, a.mount);
      check(o.final.fd !== null);
      io.unlinkConflictStage(
        a.stage,
        r.stageName,
        o.stage.fd,
        a.target,
        r.finalName,
        o.final.fd,
      );
    });
    io.sync(a.stage);
    fresh(profile, mountId, io, a);
    scope(io, (own) => {
      const o = observations(intent, io, a, own);
      check(o.stage.proof.kind === "absent");
      proveForeign(o.final);
      fresh(profile, mountId, io, a, (visible, ownVisible) => {
        proveAbsent(visible.stage, ownVisible);
        recheckNamed(
          io,
          o.final,
          visible.target,
          r.finalName,
          visible.mount,
          ownVisible,
        );
      });
      recheckPinned(io, o.final, a.mount);
    });
    return { state: "discarded", foreignHandleSha256: foreign };
  });
}
export type ReservedAppendInspection =
  | { readonly state: "missing" }
  | { readonly state: "hold" }
  | { readonly state: "prepared"; readonly prepared: PreparedAppend };
// This is NOT a generic adopt-by-name operation or a recovery authority.
// A future caller MUST read the exact pre-CREATE durable reservation, hold
// its exclusive operation fence (no other live child), and use a qualified
// PRIVATE staging namespace accessible only to the service. Incomplete,
// uncertain, changed or unrelated stage never permits delete/truncate/reuse.
// Positive Prepared is a candidate receipt to commit, NOT a publish intent.
export function inspectReservedAppend(
  profile: NfsAppendSource,
  mountId: string,
  input: unknown,
  io: NfsAppendWorkerIo,
): ReservedAppendInspection {
  const r = parseAppendReservation(profile, input);
  return authority(profile, mountId, io, (a, own) => {
    const fd = io.openFile(a.stage, r.stageName);
    if (fd === null) {
      fresh(profile, mountId, io, a);
      const visible = io.openFile(a.stage, r.stageName);
      if (visible !== null) {
        own(visible);
        return { state: "hold" };
      }
      return { state: "missing" };
    }
    own(fd);
    const first = snap(io, fd, a.mount, "file");
    const reserved = [
      profile.rootHandleSha256,
      profile.markerHandleSha256,
      profile.stagingHandleSha256,
      profile.uploadHandleSha256,
    ];
    if (
      !service(first) ||
      (first.mode & 0o7777) !== 0o600 ||
      first.nlink !== 1 ||
      first.size !== r.size ||
      reserved.includes(first.handleSha256)
    )
      return { state: "hold" };
    if (digest(io, fd, a.mount, first, Number(r.size)) !== r.sha256)
      return { state: "hold" };
    fresh(profile, mountId, io, a);
    io.sync(fd);
    io.sync(a.stage);
    const current = evidence(
      io,
      a.stage,
      r.stageName,
      first.handleSha256,
      a.mount,
      r.size,
      own,
    ).proof;
    if (
      current.kind !== "file" ||
      current.nlink !== 1 ||
      current.size !== r.size ||
      current.sha256 !== r.sha256
    )
      return { state: "hold" };
    fresh(profile, mountId, io, a);
    return { state: "prepared", prepared: prepareAppend(profile, r, current) };
  });
}

// Internal capture-only IO. No caller may reach these transitions without a
// separately qualified capability and the matching reaped-worker journal claim.
export interface NfsAppendCaptureWorkerIo extends NfsAppendWorkerIo {
  openCaptureStage(parent: number, name: string, handle: string): number;
  allocateCapture(
    parent: number,
    name: string,
    source: number,
    size: number,
  ): void;
  writeCapturePart(
    parent: number,
    name: string,
    source: number,
    size: number,
    offset: number,
    bytes: Buffer,
  ): void;
  cancelCaptureStage(parent: number, name: string, source: number): void;
}
function captureHandle(profile: NfsAppendSource, handle: string) {
  check(
    typeof handle === "string" &&
      sha.test(handle) &&
      ![
        profile.rootHandleSha256,
        profile.markerHandleSha256,
        profile.stagingHandleSha256,
        profile.uploadHandleSha256,
      ].includes(handle),
  );
}
function captureSnapshot(
  io: NfsAppendCaptureWorkerIo,
  profile: NfsAppendSource,
  fd: number,
  a: Authority,
  handle: string,
  sizes: readonly string[],
): NfsAppendSnapshot {
  captureHandle(profile, handle);
  const observed = snap(io, fd, a.mount, "file");
  check(
    observed.handleSha256 === handle &&
      service(observed) &&
      (observed.mode & 0o7777) === 0o600 &&
      observed.nlink === 1 &&
      sizes.includes(observed.size),
  );
  return observed;
}
function captureNamed(
  profile: NfsAppendSource,
  mountId: string,
  io: NfsAppendCaptureWorkerIo,
  a: Authority,
  fd: number,
  stageName: string,
  expected: NfsAppendSnapshot,
): void {
  fresh(profile, mountId, io, a, (visible, own) => {
    const named = io.openFile(visible.stage, stageName);
    check(named !== null);
    own(named);
    check(same(expected, snap(io, named, visible.mount, "file")));
  });
  check(same(expected, snap(io, fd, a.mount, "file")));
}
export function createCaptureStage(
  profile: NfsAppendSource,
  mountId: string,
  input: unknown,
  io: NfsAppendCaptureWorkerIo,
): string {
  const r = parseAppendReservation(profile, input);
  check(Number(r.size) > 0);
  return authority(profile, mountId, io, (a, own) => {
    fresh(profile, mountId, io, a);
    // O_EXCL only; an unknown creation acknowledgement may never adopt an
    // existing name. Return the actual FH before allocation is even allowed.
    const fd = own(io.createStage(a.stage, r.stageName));
    const handle = snap(io, fd, a.mount, "file").handleSha256;
    const created = captureSnapshot(io, profile, fd, a, handle, ["0"]);
    io.sync(fd);
    io.sync(a.stage);
    captureNamed(profile, mountId, io, a, fd, r.stageName, created);
    return handle;
  });
}
export function allocateCaptureStage(
  profile: NfsAppendSource,
  mountId: string,
  input: unknown,
  handle: string,
  io: NfsAppendCaptureWorkerIo,
): void {
  const r = parseAppendReservation(profile, input);
  check(Number(r.size) > 0);
  captureHandle(profile, handle);
  authority(profile, mountId, io, (a, own) => {
    const fd = own(io.openCaptureStage(a.stage, r.stageName, handle));
    const before = captureSnapshot(io, profile, fd, a, handle, ["0", r.size]);
    captureNamed(profile, mountId, io, a, fd, r.stageName, before);
    io.allocateCapture(a.stage, r.stageName, fd, Number(r.size));
    const allocated = captureSnapshot(io, profile, fd, a, handle, [r.size]);
    captureNamed(profile, mountId, io, a, fd, r.stageName, allocated);
  });
}
export function writeCaptureChunk(
  profile: NfsAppendSource,
  mountId: string,
  input: unknown,
  handle: string,
  current: unknown,
  part: unknown,
  bytes: Buffer,
  io: NfsAppendCaptureWorkerIo,
): CaptureCursor {
  const r = parseAppendReservation(profile, input),
    cursor = parseCaptureCursor(current);
  check(cursor.size === r.size);
  captureHandle(profile, handle);
  verifyCaptureChunkBytes(part, bytes);
  const disposition = classifyCaptureChunk(cursor, part),
    next = nextCaptureCursor(cursor, part);
  const receipt = next.last;
  check(receipt);
  return authority(profile, mountId, io, (a, own) => {
    const fd = own(io.openCaptureStage(a.stage, r.stageName, handle));
    const before = captureSnapshot(io, profile, fd, a, handle, [r.size]);
    captureNamed(profile, mountId, io, a, fd, r.stageName, before);
    if (disposition === "write") {
      // native primitive returns only after exact positioned write + fsync
      io.writeCapturePart(
        a.stage,
        r.stageName,
        fd,
        Number(r.size),
        Number(receipt.offset),
        bytes,
      );
    } else {
      // Repeated durable ACK is read-only. Revalidate actual persisted bytes
      // rather than rewriting confirmed content or advancing twice.
      let pos = 0;
      while (pos < bytes.length) {
        const length = Math.min(NFS_APPEND_CHUNK_LIMIT, bytes.length - pos);
        check(
          io
            .read(fd, Number(receipt.offset) + pos, length)
            .equals(bytes.subarray(pos, pos + length)),
        );
        pos += length;
      }
    }
    const after = captureSnapshot(io, profile, fd, a, handle, [r.size]);
    if (disposition === "replay") check(same(before, after));
    captureNamed(profile, mountId, io, a, fd, r.stageName, after);
    return next;
  });
}
export function verifyCaptureStage(
  profile: NfsAppendSource,
  mountId: string,
  input: unknown,
  handle: string,
  current: unknown,
  io: NfsAppendCaptureWorkerIo,
): PreparedAppend {
  const r = parseAppendReservation(profile, input),
    cursor = parseCaptureCursor(current);
  check(cursor.size === r.size && cursor.offset === r.size);
  captureHandle(profile, handle);
  return authority(profile, mountId, io, (a, own) => {
    const staged = evidence(
      io,
      a.stage,
      r.stageName,
      handle,
      a.mount,
      r.size,
      own,
    );
    const prepared = prepareAppend(profile, r, staged.proof);
    check(staged.fd !== null && staged.snapshot);
    captureNamed(
      profile,
      mountId,
      io,
      a,
      staged.fd,
      r.stageName,
      staged.snapshot,
    );
    return prepared;
  });
}
export function cancelCaptureStage(
  profile: NfsAppendSource,
  mountId: string,
  input: unknown,
  handle: string,
  io: NfsAppendCaptureWorkerIo,
): void {
  const r = parseAppendReservation(profile, input);
  captureHandle(profile, handle);
  authority(profile, mountId, io, (a) => {
    // No publication intent may exist when the journal authorizes cancel.
    // All file FDs must close before ENOENT is accepted (NFS silly-rename).
    scope(io, (own) => {
      const fd = own(io.openCaptureStage(a.stage, r.stageName, handle));
      const before = captureSnapshot(io, profile, fd, a, handle, ["0", r.size]);
      captureNamed(profile, mountId, io, a, fd, r.stageName, before);
      io.cancelCaptureStage(a.stage, r.stageName, fd);
    });
    io.sync(a.stage);
    fresh(profile, mountId, io, a, (visible, own) => {
      const named = io.openFile(visible.stage, r.stageName);
      if (named !== null) {
        own(named);
        unavailable();
      }
    });
  });
}
