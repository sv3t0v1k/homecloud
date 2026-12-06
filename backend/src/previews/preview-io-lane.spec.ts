import { Worker } from "node:worker_threads";
import { PreviewIoLane } from "./preview-io-lane";

type Operation = "block" | "read" | "crash";

function fixture(timeout = 10_000) {
  const gate = new Int32Array(new SharedArrayBuffer(8));

  const worker = new Worker(`
    const { parentPort, workerData } =
      require("node:worker_threads");

    const gate = new Int32Array(workerData);

    parentPort.on("message", message => {
      if (message.type === "close") {
        parentPort.close();
        return;
      }

      Atomics.add(gate, 1, 1);

      if (message.input === "crash") {
        throw new Error("fixture worker failure");
      }

      if (message.input === "block") {
        while (Atomics.load(gate, 0) === 0) {
          Atomics.wait(gate, 0, 0);
        }
      }

      parentPort.postMessage({
        type: "result",
        id: message.id,
        value: message.input,
      });
    });
  `, {
    eval: true,
    workerData: gate.buffer,
    execArgv: [],
  });

  const lane = new PreviewIoLane<Operation, string>(
    worker, timeout,
  );

  const release = () => {
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
  };

  return {
    lane,
    gate,
    release,
    async dispose() {
      release();
      await lane.close();
    },
  };
}

async function waitStarted(gate: Int32Array) {
  const deadline = Date.now() + 3000;

  while (Atomics.load(gate, 1) === 0) {
    if (Date.now() >= deadline) {
      throw new Error("I/O fixture did not start");
    }

    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

describe("Preview isolated I/O lane", () => {

  it.each(["wrong-id", "malformed", "messageerror"] as const)(
    "terminates the existing worker on %s and waits for exit",
    async fault => {
      const gate = new Int32Array(new SharedArrayBuffer(4));

      const worker = new Worker(`
        const { parentPort, workerData } =
          require("node:worker_threads");

        const gate = new Int32Array(workerData.gate);

        parentPort.on("message", message => {
          Atomics.add(gate, 0, 1);

          if (workerData.fault === "wrong-id") {
            parentPort.postMessage({
              type: "result",
              id: message.id + 1,
              value: "invalid",
            });
          }

          if (workerData.fault === "malformed") {
            parentPort.postMessage({
              type: "result",
              id: message.id,
            });
          }

          // Remain alive: do not send a valid result or exit.
        });
      `, {
        eval: true,
        workerData: {
          gate: gate.buffer,
          fault,
        },
        execArgv: [],
      });

      const terminate = worker.terminate.bind(worker);

      let releaseTermination!: () => void;

      const terminationGate = new Promise<void>(
        resolve => { releaseTermination = resolve; },
      );

      const terminateSpy = jest.spyOn(worker, "terminate")
        .mockImplementation(async () => {
          await terminationGate;
          return terminate();
        });

      const lane = new PreviewIoLane<string, string>(worker);

      const exit = new Promise<number>(resolve =>
        worker.once("exit", resolve),
      );

      let exited = false;
      void exit.then(() => { exited = true; });

      try {
        const first = lane.run("first").catch(error => error);
        const queued = lane.run("queued").catch(error => error);

        if (fault === "messageerror") {
          const deadline = Date.now() + 3000;

          while (Atomics.load(gate, 0) === 0) {
            if (Date.now() >= deadline)
              throw new Error("Worker did not start");

            await new Promise(resolve => setTimeout(resolve, 5));
          }

          // Exercise the real Worker event handler.
          // Node deserialization failure is injected as an event.
          worker.emit("messageerror", new Error("fixture"));
        }

        expect(await first).toMatchObject({ status: 503 });
        expect(await queued).toMatchObject({ status: 503 });

        expect(terminateSpy).toHaveBeenCalledTimes(1);

        await expect(lane.run("new"))
          .rejects.toMatchObject({ status: 503 });

        let closed = false;

        const shutdown = lane.close().then(() => {
          closed = true;
        });

        const state = lane as unknown as {
          active?: { id: number };
        };

        expect(state.active?.id).toBe(1);

        // A late correct result cannot release a faulted slot.
        worker.emit("message", {
          type: "result",
          id: 1,
          value: "late",
        });

        // Repeated protocol failures must not start more termination.
        worker.emit("messageerror", new Error("repeated"));

        await new Promise(resolve => setImmediate(resolve));

        expect(state.active?.id).toBe(1);
        expect(closed).toBe(false);
        expect(exited).toBe(false);
        expect(Atomics.load(gate, 0)).toBe(1);
        expect(terminateSpy).toHaveBeenCalledTimes(1);

        releaseTermination();

        await shutdown;
        await exit;

        expect(exited).toBe(true);
        expect(closed).toBe(true);
        expect(state.active).toBeUndefined();

        await expect(lane.run("after-exit"))
          .rejects.toMatchObject({ status: 503 });

        expect(Atomics.load(gate, 0)).toBe(1);
      } finally {
        releaseTermination();

        if (worker.threadId !== -1)
          await terminate();

        await exit;
        await lane.close();

        terminateSpy.mockRestore();
      }
    },
    15000,
  );

  it("keeps the active slot after subscriber cancellation", async () => {
    const f = fixture();
    const controller = new AbortController();

    try {
      const blocked = f.lane.run(
        "block", controller.signal,
      ).catch(error => error);

      await waitStarted(f.gate);

      controller.abort();

      expect(await blocked).toMatchObject({ status: 503 });

      const next = f.lane.run("read");

      await new Promise(resolve => setTimeout(resolve, 40));

      expect(Atomics.load(f.gate, 1)).toBe(1);

      f.release();

      await expect(next).resolves.toBe("read");

      expect(Atomics.load(f.gate, 1)).toBe(2);
    } finally {
      await f.dispose();
    }
  });

  it("expires independently of a blocked worker", async () => {
    const f = fixture(1500);

    try {
      const blocked = f.lane.run("block")
        .catch(error => error);

      await waitStarted(f.gate);

      expect(await blocked).toMatchObject({ status: 503 });

      const next = f.lane.run("read");

      await new Promise(resolve => setTimeout(resolve, 40));

      expect(Atomics.load(f.gate, 1)).toBe(1);

      f.release();

      await expect(next).resolves.toBe("read");
    } finally {
      await f.dispose();
    }
  });

  it("bounds the queue to sixteen waiting operations", async () => {
    const f = fixture();

    try {
      const first = f.lane.run("block");
      await waitStarted(f.gate);

      const queued = Array.from(
        { length: 16 },
        () => f.lane.run("read"),
      );

      await expect(f.lane.run("read"))
        .rejects.toMatchObject({ status: 503 });

      expect(Atomics.load(f.gate, 1)).toBe(1);

      f.release();

      await Promise.all([first, ...queued]);

      expect(Atomics.load(f.gate, 1)).toBe(17);
    } finally {
      await f.dispose();
    }
  });

  it("removes a cancelled queued operation", async () => {
    const f = fixture();
    const controller = new AbortController();

    try {
      const first = f.lane.run("block");

      await waitStarted(f.gate);

      const cancelled = f.lane.run(
        "read", controller.signal,
      ).catch(error => error);

      controller.abort();

      expect(await cancelled).toMatchObject({ status: 503 });

      const live = f.lane.run("read");

      f.release();

      await Promise.all([first, live]);

      expect(Atomics.load(f.gate, 1)).toBe(2);
    } finally {
      await f.dispose();
    }
  });

  it("fails closed after a worker crash", async () => {
    const f = fixture();

    try {
      const failed = f.lane.run("crash")
        .catch(error => error);

      const queued = f.lane.run("read")
        .catch(error => error);

      expect(await failed).toMatchObject({ status: 503 });
      expect(await queued).toMatchObject({ status: 503 });

      await expect(f.lane.run("read"))
        .rejects.toMatchObject({ status: 503 });
    } finally {
      await f.dispose();
    }
  });
});
