import { ServiceUnavailableException } from "@nestjs/common";
import { Response } from "express";
import { performance } from "node:perf_hooks";

const RECHECK_MS = 2000;
const LEASE_MS = 5000;

export function assertViewerLease(started: number) {
  if (performance.now() - started >= LEASE_MS) {
    throw new ServiceUnavailableException("Viewer authorization timed out");
  }
}

export function monitorViewerStream(
  res: Response,
  admittedAt: number,
  recheck: (assertLive: () => void) => Promise<void>,
) {
  let checkedAt = admittedAt;
  let closed = false;
  let deadline: ReturnType<typeof setTimeout>;
  let nextCheck: ReturnType<typeof setTimeout>;

  const stop = () => {
    closed = true;
    clearTimeout(deadline);
    clearTimeout(nextCheck);
    res.off("finish", stop);
    res.off("close", stop);
  };
  const cancel = () => {
    stop();
    res.destroy();
  };
  const assertLive = () => {
    if (closed || res.destroyed) throw new Error("Viewer stream closed");
    assertViewerLease(checkedAt);
  };
  const schedule = () => {
    const elapsed = performance.now() - checkedAt;
    deadline = setTimeout(cancel, Math.max(0, LEASE_MS - elapsed)).unref();
    nextCheck = setTimeout(async () => {
      const started = performance.now();
      try {
        assertLive();
        await recheck(assertLive);
        if (closed) return;
        assertLive();
        clearTimeout(deadline);
        checkedAt = started;
        schedule();
      } catch {
        if (!closed) cancel();
      }
    }, Math.max(0, RECHECK_MS - elapsed)).unref();
  };

  assertLive();
  res.once("finish", stop);
  res.once("close", stop);
  schedule();
}
