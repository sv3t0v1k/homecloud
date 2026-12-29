import {
  checkedCaptureRequest,
  captureBudgetMs,
  parseCaptureAdmission,
  parseCaptureEnrollment,
  type CaptureEnrollment,
} from "./nfs-append-capture-wire";
import type { Socket } from "node:net";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { connectWriterEndpoint } from "./nfs-append-writer-endpoint";
import {
  parseAppendWorkerClaim,
  type AppendWorkerClaim,
  type ReapedAppendChild,
} from "./nfs-append-supervision";
import type { NfsAppendSource } from "./nfs-append-profile";
import {
  FrameReader,
  HANDSHAKE_MS,
  WRITER_TOTAL_MS,
  WRITER_IDLE_MS,
  AppendWriterError,
  check,
  exact,
  uuid,
  encodeFrame,
  writeOne,
  checkedRequest,
  parseAdmission,
  bindAdmission,
  type WriterAdmission,
} from "./nfs-append-writer-wire";
const socketWitnesses = new WeakSet<object>();
export function isWriterSocketReap(value: unknown): value is ReapedAppendChild {
  return (
    typeof value === "object" && value !== null && socketWitnesses.has(value)
  );
}
async function answer(rd: FrameReader): Promise<unknown> {
  const x: unknown = await rd.frame();
  if ((x as { type?: unknown })?.type === "error") {
    const e = exact(x, ["v", "type", "code"]);
    check(
      e.v === 1 &&
        (e.code === "busy" ||
          e.code === "stale" ||
          e.code === "invalid" ||
          e.code === "outcome-unknown" ||
          e.code === "unavailable"),
    );
    throw new AppendWriterError(e.code);
  }
  return x;
}
// Only the authenticated fixed-socket flow can mint this process-local
// witness. Socket close, local timeout, copied JSON, child signal request,
// a mismatched reply or an unconfirmed RPC never produce a witness.
async function reaped(
  rd: FrameReader,
  channelId: string,
  expected: AppendWorkerClaim,
  lostOnly: boolean,
): Promise<ReapedAppendChild> {
  const x = exact(await answer(rd), [
    "v",
    "type",
    "channelId",
    "claim",
    "exitCode",
    "signal",
    "failure",
    "stdout",
  ]);
  check(x.v === 1 && x.type === "reaped" && x.channelId === channelId);
  const c = parseAppendWorkerClaim(x.claim);
  check(JSON.stringify(c) === JSON.stringify(expected));
  check(
    (x.exitCode === null ||
      (typeof x.exitCode === "number" &&
        Number.isInteger(x.exitCode) &&
        x.exitCode >= 0 &&
        x.exitCode <= 255)) &&
      (x.signal === null ||
        (typeof x.signal === "string" &&
          /^SIG[A-Z0-9]{1,12}$/.test(x.signal))) &&
      (x.failure === null ||
        x.failure === "spawn" ||
        x.failure === "io" ||
        x.failure === "overflow" ||
        x.failure === "timeout") &&
      typeof x.stdout === "string" &&
      Buffer.byteLength(x.stdout) <= 8192,
  );
  if (x.exitCode !== 0 || x.signal !== null || x.failure !== null)
    check(x.stdout === "");
  if (lostOnly)
    check(
      x.exitCode === null &&
        x.signal === null &&
        x.failure === "io" &&
        x.stdout === "",
    );
  await rd.eof();
  const r = Object.freeze({
    claim: c,
    exitCode: x.exitCode,
    signal: x.signal,
    failure: x.failure,
    stdout: x.stdout,
  });
  socketWitnesses.add(r);
  return r;
}
export interface OpenWriterChannel {
  readonly generationId: string;
  dispatch(
    claim: AppendWorkerClaim,
    payload: unknown,
    body?: Readable,
  ): Promise<ReapedAppendChild>;
  close(): void;
}
export async function openWriterChannel(
  p: NfsAppendSource,
  input: WriterAdmission,
): Promise<OpenWriterChannel> {
  return openWriterChannelInternal(p, input);
}
export async function openCaptureWriterChannel(
  p: NfsAppendSource,
  enrollment: CaptureEnrollment,
  input: WriterAdmission,
): Promise<OpenWriterChannel> {
  return openWriterChannelInternal(
    p,
    input,
    parseCaptureEnrollment(p, enrollment),
  );
}
async function openWriterChannelInternal(
  p: NfsAppendSource,
  input: WriterAdmission,
  enrollment?: CaptureEnrollment,
): Promise<OpenWriterChannel> {
  const a = enrollment ? parseCaptureAdmission(input) : parseAdmission(input);
  check(a.sourceIdentity === p.identity);
  const socket = await connectWriterEndpoint(),
    rd = new FrameReader(socket);
  let body: Readable | undefined,
    doneSending = false,
    used = false;
  const cancel = () => {
    if (!doneSending && body && !body.destroyed) body.destroy();
  };
  const close = () => {
    clearTimeout(timer);
    clearTimeout(idle);
    cancel();
    socket.destroy();
  };
  let timer = setTimeout(close, HANDSHAKE_MS),
    idle: ReturnType<typeof setTimeout> | undefined;
  socket.on("close", cancel);
  try {
    await writeOne(
      socket,
      encodeFrame({
        v: 1,
        type: enrollment ? "open-capture" : "open",
        admission: a,
      }),
    );
    const h = exact(await answer(rd), [
      "v",
      "type",
      "generationId",
      "channelId",
    ]);
    check(
      h.v === 1 &&
        h.type === "ready" &&
        uuid(h.generationId) &&
        uuid(h.channelId),
    );
    const { generationId, channelId } = h;
    clearTimeout(timer);
    timer = setTimeout(close, HANDSHAKE_MS);
    return Object.freeze({
      generationId,
      close,
      async dispatch(
        c: AppendWorkerClaim,
        payload: unknown,
        inputBody?: Readable,
      ) {
        check(!used);
        used = true;
        try {
          const capture = enrollment
            ? checkedCaptureRequest(p, enrollment, c, payload)
            : null;
          const q = capture
            ? {
                claim: capture.claim,
                bytes: capture.bytes,
                payload: {
                  reservation: capture.reservation,
                  capture: capture.capture,
                  ...(capture.publication
                    ? { publication: capture.publication }
                    : {}),
                },
              }
            : checkedRequest(p, c, payload);
          bindAdmission(a, q.claim);
          check(
            q.claim.generationId === generationId &&
              (a.action === "stage" || a.action === "capture-chunk"
                ? inputBody instanceof Readable
                : inputBody === undefined),
          );
          body = inputBody;
          clearTimeout(timer);
          timer = setTimeout(
            close,
            (capture
              ? captureBudgetMs(capture.claim.action, capture.reservation.size)
              : WRITER_TOTAL_MS) + HANDSHAKE_MS,
          );
          const touch = () => {
            clearTimeout(idle);
            idle = setTimeout(close, WRITER_IDLE_MS + 1000);
          };
          const send = async () => {
            touch();
            await writeOne(
              socket,
              encodeFrame({
                v: 1,
                type: "dispatch",
                channelId,
                claim: q.claim,
                payload: q.payload,
              }),
            );
            let n = 0;
            if (body)
              for await (const b of body) {
                check(
                  Buffer.isBuffer(b) &&
                    b.length > 0 &&
                    b.length <= 2 * 1024 * 1024 &&
                    b.length <= q.bytes - n,
                );
                await writeOne(socket, b);
                n += b.length;
                touch();
              }
            check(n === q.bytes && !socket.destroyed);
            await writeOne(
              socket,
              encodeFrame({
                v: 1,
                type: "end",
                channelId,
                claimId: q.claim.claimId,
              }),
            );
            doneSending = true;
            clearTimeout(idle);
            socket.end();
          };
          // Server rejection/EOF is consumed even if the body producer stalls.
          const [, r] = await Promise.all([
            send(),
            reaped(rd, channelId, q.claim, false),
          ]);
          return r;
        } catch {
          // After durable claim consumption, even a local length failure or
          // early disconnect is *not* an actual-reap receipt.
          throw new AppendWriterError("outcome-unknown");
        } finally {
          close();
        }
      },
    });
  } catch (e) {
    close();
    throw e;
  }
}
export async function observeWriterClose(
  input: AppendWorkerClaim,
): Promise<ReapedAppendChild> {
  const claim = parseAppendWorkerClaim(input),
    channelId = randomUUID();
  let socket: Socket | undefined;
  try {
    socket = await connectWriterEndpoint();
    const rd = new FrameReader(socket),
      s = socket;
    const timer = setTimeout(() => s.destroy(), HANDSHAKE_MS);
    try {
      await writeOne(
        s,
        encodeFrame({ v: 1, type: "observe", channelId, claim }),
      );
      s.end();
      return await reaped(rd, channelId, claim, true);
    } finally {
      clearTimeout(timer);
    }
  } finally {
    socket?.destroy();
  }
}
