import { close, fsync } from "node:fs";
type DescriptorOperation = (
  fd: number,
  done: (error: NodeJS.ErrnoException | null) => void,
) => void;

/** An aborted wait does not cancel a syscall or release its descriptor. */
export class LibraryPublishFlush {
  private active = false;

  constructor(
    private readonly sync: DescriptorOperation = fsync,
    private readonly release: DescriptorOperation = close,
  ) {}

  async wait(duplicate: () => number, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (this.active) throw new Error("External publication flush busy");

    const fd = duplicate();
    this.active = true;
    return new Promise<void>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      const synced = (error: NodeJS.ErrnoException | null) => {
        this.release(fd, (closeError) => {
          this.active = false;
          signal.removeEventListener("abort", abort);
          if (error || closeError) reject(error ?? closeError);
          else resolve();
        });
      };
      // fsync and close run in libuv; keep their private descriptor alive even
      // if the request times out and releases its descriptors and SQL locks.
      this.sync(fd, synced);
    });
  }
}
