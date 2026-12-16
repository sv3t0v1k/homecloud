import { LibraryPublishFlush } from "./library-publish-flush";

it("keeps the descriptor pinned after timeout and allows only one outstanding fsync", async () => {
  let complete!: (error: NodeJS.ErrnoException | null) => void;
  let closed!: (error: NodeJS.ErrnoException | null) => void;
  const sync = jest.fn((_fd, callback) => {
    complete = callback;
  });
  const close = jest.fn((_fd, callback) => {
    closed = callback;
  });
  const flush = new LibraryPublishFlush(sync, close);
  const timeout = new AbortController();
  const first = flush.wait(() => 20, timeout.signal);
  const reported = expect(first).rejects.toThrow("deadline");
  timeout.abort(new Error("deadline"));
  await reported;
  expect(close).not.toHaveBeenCalled();
  const next = new AbortController();
  const duplicate = jest.fn(() => 21);
  await expect(flush.wait(duplicate, next.signal)).rejects.toThrow("busy");
  expect(duplicate).not.toHaveBeenCalled();
  complete(null);
  expect(close.mock.calls[0][0]).toBe(20);
  await expect(flush.wait(duplicate, next.signal)).rejects.toThrow("busy");
  closed(null);

  const second = flush.wait(duplicate, next.signal);
  complete(null);
  closed(null);
  await expect(second).resolves.toBeUndefined();
});
