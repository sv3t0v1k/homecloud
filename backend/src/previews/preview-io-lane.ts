import { ServiceUnavailableException } from "@nestjs/common";
import { Worker } from "node:worker_threads";

type Job<I, O> = {
  id: number;
  input: I;
  cancellation: Int32Array;
  signal?: AbortSignal;
  onAbort: () => void;
  timer?: ReturnType<typeof setTimeout>;
  settled: boolean;
  resolve(value: O): void;
  reject(error: unknown): void;
};

/**
 * Один выделенный поток, одна активная операция,
 * не более 16 ожидающих операций.
 *
 * Отмена подписчика не освобождает активный I/O-слот.
 */
export class PreviewIoLane<I, O> {
  private readonly queue: Array<Job<I, O>> = [];
  private active?: Job<I, O>;
  private sequence = 0;
  private closing = false;
  private exited = false;
  private closeSent = false;
  private faulted = false;

  private readonly stopped: Promise<void>;
  private resolveStopped!: () => void;

  constructor(
    private readonly worker: Worker,
    private readonly timeoutMs = 10_000,
  ) {
    this.stopped = new Promise(resolve => {
      this.resolveStopped = resolve;
    });

    worker.on("message", message => this.receive(message));

    worker.on("error", () => this.failProtocol());
    worker.on("messageerror", () => this.failProtocol());

    worker.on("exit", () => {
      this.exited = true;
      this.stopAccepting();
      this.active = undefined;
      this.resolveStopped();
    });

    worker.unref();
  }

  run(input: I, signal?: AbortSignal): Promise<O> {
    if (this.closing || this.exited || signal?.aborted ||
      this.queue.length + (this.active ? 1 : 0) >= 17) {
      return Promise.reject(this.unavailable());
    }

    return new Promise<O>((resolve, reject) => {
      const job: Job<I, O> = {
        id: ++this.sequence,
        input,
        cancellation: new Int32Array(new SharedArrayBuffer(4)),
        signal,
        settled: false,
        resolve,
        reject,
        onAbort: () => this.cancel(job),
      };

      job.timer = setTimeout(
        () => this.cancel(job), this.timeoutMs,
      );

      this.queue.push(job);

      signal?.addEventListener(
        "abort", job.onAbort, { once: true },
      );

      if (signal?.aborted) this.cancel(job);

      this.pump();
    });
  }

  private unavailable() {
    return new ServiceUnavailableException("Preview unavailable");
  }

  private settle(
    job: Job<I, O>,
    success: boolean,
    value?: O,
  ): void {
    if (job.settled) return;

    job.settled = true;
    clearTimeout(job.timer);

    job.signal?.removeEventListener("abort", job.onAbort);

    if (success) job.resolve(value as O);
    else job.reject(this.unavailable());
  }

  private cancel(job: Job<I, O>): void {
    Atomics.store(job.cancellation, 0, 1);
    Atomics.notify(job.cancellation, 0);

    const index = this.queue.indexOf(job);

    if (index >= 0) this.queue.splice(index, 1);

    // Для active освобождаем только ожидающего клиента.
    // Слот остаётся занятым до ответа или выхода потока.
    this.settle(job, false);
  }

  private pump(): void {
    if (this.active || this.exited || this.faulted) return;

    if (this.closing) {
      if (!this.closeSent) {
        this.closeSent = true;
        this.worker.ref();

        try {
          this.worker.postMessage({ type: "close" });
        } catch {
          this.failProtocol();
        }
      }

      return;
    }

    const job = this.queue.shift();

    if (!job) {
      this.worker.unref();
      return;
    }

    this.active = job;
    this.worker.ref();

    try {
      this.worker.postMessage({
        type: "read",
        id: job.id,
        input: job.input,
        cancellation: job.cancellation.buffer,
      });
    } catch {
      this.failProtocol();
    }
  }

  private receive(message: unknown): void {
    if (this.faulted || this.exited) return;

    const job = this.active;

    if (
      !job ||
      !message ||
      typeof message !== "object" ||
      !("type" in message) ||
      message.type !== "result" ||
      !("id" in message) ||
      message.id !== job.id ||
      !("value" in message)
    ) {
      this.failProtocol();
      return;
    }

    this.active = undefined;

    if (Atomics.load(job.cancellation, 0) === 0) {
      this.settle(job, true, message.value as O);
    } else {
      this.settle(job, false);
    }

    this.pump();
  }

  private failProtocol(): void {
    if (this.exited || this.faulted) return;

    this.faulted = true;
    this.stopAccepting();

    // Не освобождаем active и не разрешаем stopped здесь.
    // Единственное подтверждение завершения — событие exit.
    this.worker.ref();

    // terminate может ожидать непрерываемый kernel I/O.
    // Отказ termination также не является подтверждением exit.
    try {
      void this.worker.terminate().catch(() => undefined);
    } catch {
      // Fail closed: сохраняем authority до фактического exit.
    }
  }

  private stopAccepting(): void {
    this.closing = true;

    for (const job of [...this.queue]) {
      this.cancel(job);
    }

    if (this.active) this.cancel(this.active);
  }

  close(): Promise<void> {
    this.stopAccepting();
    this.pump();

    return this.stopped;
  }
}
