import type { Response } from "express";

const recent = new Map<string, number>();
let pending = 0;
const MAX_PENDING = 8;
const MAX_KEYS = 1024;
const COALESCE_MS = 30_000;

/** The response itself must have finished successfully. No work on HEAD,
 * thumbnail, errors, aborted responses or failed admissions. Best effort:
 * bound memory/concurrency and drop rather than compete with file transfers. */
export function scheduleRecentAfterFinish(
  res: Response,
  method: string,
  userId: number,
  fileId: number,
  record: () => Promise<void>,
): void {
  if (method !== "GET") return;
  const onClose = () => res.off("finish", onFinish);
  const onFinish = () => {
    res.off("close", onClose);
    if (res.statusCode !== 200 && res.statusCode !== 206) return;
    const key = `${userId}:${fileId}`,
      now = Date.now();
    const last = recent.get(key);
    if (
      pending >= MAX_PENDING ||
      (last !== undefined && now - last < COALESCE_MS)
    )
      return;
    recent.delete(key);
    if (recent.size >= MAX_KEYS) {
      const oldest = recent.keys().next().value;
      if (oldest !== undefined) recent.delete(oldest);
    }
    recent.set(key, now);
    pending++;
    void Promise.resolve()
      .then(record)
      .catch(() => {
        if (recent.get(key) === now) recent.delete(key);
      })
      .finally(() => {
        pending--;
      });
  };
  res.once("finish", onFinish);
  res.once("close", onClose);
}
