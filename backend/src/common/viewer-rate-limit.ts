import { performance } from "node:perf_hooks";

const WINDOW_MS = 60_000;

/** Returns retry seconds when denied, zero when both budgets are reserved. */
export function createViewerRequestBudget(
  globalLimit = 6000,
  ipLimit = 300,
  now = () => performance.now(),
): (key: string) => number {
  const counts = new Map<string, number>();
  let total = 0;
  let resetAt = now() + WINDOW_MS;

  return key => {
    const time = now();
    if (time >= resetAt) {
      counts.clear();
      total = 0;
      resetAt = time + WINDOW_MS;
    }

    const count = counts.get(key) ?? 0;
    if (count >= ipLimit || total >= globalLimit) {
      return Math.ceil((resetAt - time) / 1000);
    }

    // Only admitted requests allocate a key or spend either budget.
    // The global limit also bounds the number of keys in the map.
    counts.set(key, count + 1);
    total++;
    return 0;
  };
}
