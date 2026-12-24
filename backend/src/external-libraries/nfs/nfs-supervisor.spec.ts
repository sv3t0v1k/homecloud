import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { NfsWorkerSupervisor } from "./nfs-supervisor";

const fixture = resolve(__dirname, "../../..", "test/nfs-worker-fixture.cjs");
function lane(timeoutMs = 1500) {
  return new NfsWorkerSupervisor(fixture, {
    timeoutMs,
    maxRequestBytes: 4096,
    maxReplyBytes: 1024,
  });
}
async function reaped(worker: NfsWorkerSupervisor) {
  for (let i = 0; i < 80 && worker.activeCount; i++) await delay(20);
  expect(worker.activeCount).toBe(0);
}
describe("NFS bounded worker supervisor (real subprocess)", () => {
  it("uses only bounded stdout results and an explicit environment", async () => {
    const worker = lane();
    const reply = await worker.run("source-one", { action: "proof" });
    expect(reply.toString()).toBe("proof");
    const old = process.env.HC_NFS_TEST_SECRET;
    process.env.HC_NFS_TEST_SECRET = "must-not-inherit";
    try {
      const env: string[] = JSON.parse(
        (await worker.run("source-one", { action: "environment" })).toString(),
      );
      // Darwin injects its own CoreFoundation locale marker when launching
      // Node. That is not inherited application environment.
      expect(
        env.filter(
          (key) =>
            key !== "__CF_USER_TEXT_ENCODING" || process.platform !== "darwin",
        ),
      ).toEqual(["LANG", "PATH"]);
      expect(env).not.toContain("HC_NFS_TEST_SECRET");
    } finally {
      if (old === undefined) delete process.env.HC_NFS_TEST_SECRET;
      else process.env.HC_NFS_TEST_SECRET = old;
    }
    expect(worker.activeCount).toBe(0);
  });
  it("allocates a larger reply only for the exact bounded read request, not metadata or malformed range", async () => {
    const worker = new NfsWorkerSupervisor(fixture);
    const length = 2 * 1024 * 1024,
      replyBytes = Math.ceil(length / 3) * 4 + 200;
    await expect(
      worker.run("source-one", {
        op: "read",
        length,
        action: "repeat",
        replyBytes,
      }),
    ).resolves.toHaveLength(replyBytes);
    for (const request of [
      { op: "list", length, action: "repeat", replyBytes },
      { op: "read", length: length + 1, action: "repeat", replyBytes },
      { op: "read", length: 3, action: "repeat", replyBytes },
      {
        op: "read",
        length,
        action: "repeat",
        replyBytes: Math.ceil(length / 3) * 4 + 1025,
      },
    ]) {
      await expect(worker.run("source-one", request)).rejects.toThrow(
        /output limit/i,
      );
      await reaped(worker);
    }
  });
  it("limits global occupancy to two and one per source; never queues a flood", async () => {
    const worker = lane();
    const first = worker.run("source-one", { action: "wait", ms: 400 });
    const second = worker.run("source-two", { action: "wait", ms: 400 });
    // Observe both promises even if an earlier assertion fails in RED.
    void first.catch(() => {});
    void second.catch(() => {});
    expect(worker.activeCount).toBe(2);
    const flood = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) =>
        worker.run(i % 2 ? "source-three" : "source-one", { action: "proof" }),
      ),
    );
    expect(
      flood.filter(
        (result) =>
          result.status === "rejected" && /busy/i.test(String(result.reason)),
      ).length,
    ).toBe(20);
    expect((await first).toString()).toBe("completed");
    expect((await second).toString()).toBe("completed");
    expect(worker.activeCount).toBe(0);
  });
  it("returns a deadline without blocking event loop and holds capacity until child close", async () => {
    const worker = lane(450);
    let ticks = 0;
    const timer = setInterval(() => ticks++, 15);
    const started = Date.now();
    try {
      await expect(
        worker.run("source-one", { action: "wait", ms: 5000 }),
      ).rejects.toThrow(/deadline/i);
      expect(Date.now() - started).toBeLessThan(1600);
      expect(ticks).toBeGreaterThan(5);
      // A killed worker is not necessarily reaped. Immediately on deadline its
      // slot is retained; admission resumes only after actual close.
      expect(worker.activeCount).toBe(1);
      await expect(
        worker.run("source-one", { action: "proof" }),
      ).rejects.toThrow(/busy/i);
      await reaped(worker);
      expect(
        (await worker.run("source-one", { action: "proof" })).toString(),
      ).toBe("proof");
    } finally {
      clearInterval(timer);
    }
  });
  it("cancels without releasing early, rejects output/request overflow and nonzero exit", async () => {
    const worker = lane();
    const controller = new AbortController();
    const pending = worker.run(
      "source-one",
      { action: "wait", ms: 2000 },
      controller.signal,
    );
    controller.abort();
    await expect(pending).rejects.toThrow(/cancelled/i);
    await reaped(worker);
    await expect(
      worker.run("source-one", { action: "overflow" }),
    ).rejects.toThrow(/output limit/i);
    await reaped(worker);
    await expect(worker.run("source-one", { action: "error" })).rejects.toThrow(
      /worker failed/i,
    );
    await reaped(worker);
    await expect(
      worker.run("source-one", { action: "x".repeat(5000) }),
    ).rejects.toThrow(/request limit/i);
    await expect(
      worker.run("source-one", { action: "proof" }, controller.signal),
    ).rejects.toThrow(/cancelled/i);
    expect(worker.activeCount).toBe(0);
  });
});
