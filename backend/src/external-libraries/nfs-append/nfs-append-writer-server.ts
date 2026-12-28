import {
  checkedCaptureRequest,
  captureBudgetMs,
  parseCaptureAdmission,
  type CaptureEnrollment,
} from "./nfs-append-capture-wire";
import { isCaptureAction } from "./nfs-append-capture-journal";
import { createServer, type Socket } from "node:net";
import { randomUUID } from "node:crypto";
import {
  NfsAppendChildSupervisor,
  isReapedAppendChild,
  parseAppendWorkerClaim,
  type AppendChildSpec,
  type ReapedAppendChild,
} from "./nfs-append-supervision";
import {
  AppendWriterError,
  FrameReader,
  HANDSHAKE_MS,
  WRITER_IDLE_MS,
  WRITER_TOTAL_MS,
  bindAdmission,
  check,
  checkedRequest,
  encodeFrame,
  exact,
  parseAdmission,
  uuid,
  writeOne,
  type EnrolledWriter,
} from "./nfs-append-writer-wire";
const globalLimit = 8,
  sourceLimit = 2;
// The image entrypoint alone constructs the fixed spec; never decode an
// executable/argv/FD/mount path or a profile from the socket. The optional
// timing parameters allow deterministic isolated process qualification.
export function createWriterServer(
  sources: ReadonlyMap<string, EnrolledWriter>,
  program: Readonly<Pick<AppendChildSpec, "file" | "args">>,
  limits = {
    handshakeMs: HANDSHAKE_MS,
    idleMs: WRITER_IDLE_MS,
    totalMs: WRITER_TOTAL_MS,
  },
  capture?: {
    sources: ReadonlyMap<string, CaptureEnrollment>;
    program: Readonly<Pick<AppendChildSpec, "file" | "args">>;
  },
) {
  const supervisor = new NfsAppendChildSupervisor(),
    held = new Map<string, number>(),
    activeOps = new Set<string>();
  function reserve(source: string, op: string): () => void {
    const n = held.get(source) ?? 0;
    if (
      !supervisor.hasCapacity(activeOps.size) ||
      n >= sourceLimit ||
      activeOps.size >= globalLimit ||
      activeOps.has(op)
    )
      throw new AppendWriterError("busy");
    held.set(source, n + 1);
    activeOps.add(op);
    return () => {
      const left = held.get(source)! - 1;
      if (left) held.set(source, left);
      else held.delete(source);
      activeOps.delete(op);
    };
  }
  async function sendReap(s: Socket, channelId: string, r: ReapedAppendChild) {
    check(isReapedAppendChild(r));
    const overflow = Buffer.byteLength(r.stdout) > 8192;
    await writeOne(
      s,
      encodeFrame({
        v: 1,
        type: "reaped",
        channelId,
        claim: r.claim,
        exitCode: r.exitCode,
        signal: r.signal,
        failure: overflow ? "overflow" : r.failure,
        stdout: overflow ? "" : r.stdout,
      }),
    );
  }
  async function serve(socket: Socket) {
    const rd = new FrameReader(socket),
      abort = new AbortController();
    socket.on("close", () => abort.abort()).on("error", () => abort.abort());
    // Includes reply flushing / disconnected peers as well as dispatch.
    // Destroying IPC cannot short-circuit the await for a live NFS child.
    let lifetime = setTimeout(
      () => socket.destroy(),
      limits.handshakeMs + limits.totalMs + 1000,
    );
    const handshake = setTimeout(() => socket.destroy(), limits.handshakeMs);
    let release: (() => void) | undefined;
    try {
      const first = await rd.frame();
      if ((first as { type?: unknown })?.type === "observe") {
        const h = exact(first, ["v", "type", "channelId", "claim"]);
        check(h.v === 1 && uuid(h.channelId));
        const c = parseAppendWorkerClaim(h.claim);
        check(
          sources.has(c.sourceIdentity) &&
            (!isCaptureAction(c.action) ||
              capture?.sources.has(c.sourceIdentity)),
        );
        await rd.eof();
        if (c.generationId !== supervisor.generationId)
          throw new AppendWriterError("stale");
        let r: ReapedAppendChild;
        try {
          r = supervisor.lostAfterClose(c);
        } catch {
          throw new AppendWriterError("outcome-unknown");
        }
        await sendReap(socket, h.channelId, r);
        return;
      }
      const h = exact(first, ["v", "type", "admission"]);
      check(h.v === 1 && (h.type === "open" || h.type === "open-capture"));
      const isCapture = h.type === "open-capture";
      const a = isCapture
          ? parseCaptureAdmission(h.admission)
          : parseAdmission(h.admission),
        profile = sources.get(a.sourceIdentity);
      check(profile);
      const enrolled = isCapture
        ? capture?.sources.get(a.sourceIdentity)
        : undefined;
      if (isCapture) check(enrolled && capture);
      release = reserve(a.sourceIdentity, a.operationId);
      const channelId = randomUUID();
      await writeOne(
        socket,
        encodeFrame({
          v: 1,
          type: "ready",
          generationId: supervisor.generationId,
          channelId,
        }),
      );
      const dispatch = exact(await rd.frame(), [
        "v",
        "type",
        "channelId",
        "claim",
        "payload",
      ]);
      check(
        dispatch.v === 1 &&
          dispatch.type === "dispatch" &&
          dispatch.channelId === channelId,
      );
      const captureReq = isCapture
        ? checkedCaptureRequest(
            profile.source,
            enrolled,
            dispatch.claim,
            dispatch.payload,
          )
        : null;
      const req = captureReq
        ? {
            claim: captureReq.claim,
            bytes: captureReq.bytes,
            payload: {
              reservation: captureReq.reservation,
              capture: captureReq.capture,
              ...(captureReq.publication
                ? { publication: captureReq.publication }
                : {}),
            },
          }
        : checkedRequest(profile.source, dispatch.claim, dispatch.payload);
      const child = isCapture ? capture!.program : program;
      bindAdmission(a, req.claim);
      if (req.claim.generationId !== supervisor.generationId)
        throw new AppendWriterError("stale");
      clearTimeout(handshake);
      const total =
        captureReq && limits.totalMs === WRITER_TOTAL_MS
          ? captureBudgetMs(
              captureReq.claim.action,
              captureReq.reservation.size,
            )
          : limits.totalMs;
      clearTimeout(lifetime);
      lifetime = setTimeout(() => socket.destroy(), total + HANDSHAKE_MS);
      // The service only pumps bounded bytes/metadata and never calls NFS.
      // Abort/timeout asks for SIGKILL; no promise race can bypass real close.
      const result = await supervisor.run(
        req.claim,
        {
          file: child.file,
          args: child.args,
          input: encodeFrame({
            v: isCapture ? 2 : 1,
            profile: profile.raw,
            ...(isCapture ? { enrollment: enrolled } : {}),
            claim: req.claim,
            payload: req.payload,
          }),
        },
        total,
        {
          body: rd.body(req.bytes, channelId, req.claim.claimId),
          bytes: req.bytes,
          idleMs: limits.idleMs,
          signal: abort.signal,
        },
        isCapture,
      );
      await sendReap(socket, channelId, result);
    } catch (e) {
      const code = e instanceof AppendWriterError ? e.code : "unavailable";
      if (!socket.destroyed) {
        try {
          await writeOne(socket, encodeFrame({ v: 1, type: "error", code }));
        } catch {
          /* connection outcome remains unknown */
        }
      }
    } finally {
      clearTimeout(handshake);
      clearTimeout(lifetime);
      release?.();
      if (!socket.destroyed) socket.end(() => socket.destroy());
    }
  }
  const server = createServer(
    { allowHalfOpen: true, highWaterMark: 64 * 1024 },
    (s) => {
      void serve(s).catch(() => s.destroy());
    },
  );
  server.maxConnections = 64;
  return Object.assign(server, { writerGeneration: supervisor.generationId });
}
