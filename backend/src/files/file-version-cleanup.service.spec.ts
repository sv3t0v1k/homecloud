import { DataSource } from "typeorm";
import { StorageService } from "../storage/storage.service";
import { FileVersionCleanupService } from "./file-version-cleanup.service";
import * as proofModule from "./file-version-proof";

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};
function fixture() {
  const row = {
    id: "cleanup",
    userId: 1,
    storagePath: "/fixture/object",
    size: "2",
    storageLocationId: "fixture",
    relativeObjectKey: "object",
    contentSha256: "a".repeat(64),
    quotaHeld: false,
    artifactDevice: null,
    artifactInode: null,
  };
  const runners: any[] = [];
  const createQueryRunner = jest.fn(() => {
    let checkpoint = false;
    const runner = {
      connect: jest.fn(async () => undefined),
      release: jest.fn(async () => undefined),
      query: jest.fn(async (sql: string) => {
        if (sql.includes("pg_try_advisory_lock")) return [{ locked: true }];
        if (sql.includes("current_setting"))
          return [{ fsync: "on", pages: "on" }];
        if (sql.includes("FROM file_version_cleanup"))
          return [
            {
              ...row,
              artifactDevice: checkpoint ? "1" : null,
              artifactInode: checkpoint ? "2" : null,
            },
          ];
        if (sql.includes("WITH updated")) {
          checkpoint = true;
          return [{ id: "cleanup" }];
        }
        if (sql.includes("FROM users")) return [{ id: 1 }];
        return [];
      }),
      startTransaction: jest.fn(async () => undefined),
      commitTransaction: jest.fn(async () => undefined),
      rollbackTransaction: jest.fn(async () => undefined),
      isTransactionActive: false,
    };
    runners.push(runner);
    return runner;
  });
  const db = {
    createQueryRunner,
    query: jest.fn(async () => []),
  } as unknown as DataSource;
  const storage = {
    resolveFilePath: () => row.storagePath,
  } as unknown as StorageService;
  const proof = {
    device: "1",
    inode: "2",
    removeOwned: jest.fn(async () => undefined),
    close: jest.fn(),
  } as unknown as proofModule.VersionProofLease;
  return { db, storage, proof, createQueryRunner, runners };
}
afterEach(() => jest.restoreAllMocks());
it("caps all concurrent cleanup calls before allocating QueryRunner, retries after proof", async () => {
  const f = fixture(),
    pause = deferred(),
    started = deferred();
  let active = 0;
  jest
    .spyOn(proofModule, "acquireVersionProof")
    .mockImplementation(async () => {
      if (++active === 2) started.resolve();
      await pause.promise;
      return f.proof;
    });
  const first = new FileVersionCleanupService(f.db, f.storage),
    another = new FileVersionCleanupService(f.db, f.storage);
  const a = first.cleanup("a"),
    b = another.cleanup("b");
  await started.promise;
  try {
    const c = first.cleanup("c");
    const outcome = await Promise.race([
      c,
      Promise.resolve()
        .then(() => Promise.resolve())
        .then(() => "not-declined"),
    ]);
    expect(outcome).toBe(false);
    expect(f.createQueryRunner).toHaveBeenCalledTimes(2);
  } finally {
    pause.resolve();
    await Promise.allSettled([a, b]);
  }
  expect(await first.cleanup("c")).toBe(true);
  expect(f.runners.every((r) => r.release.mock.calls.length === 1)).toBe(true);
});
it("releases capacity and runner even when connect fails", async () => {
  const f = fixture(),
    original = f.createQueryRunner.getMockImplementation()!;
  f.createQueryRunner.mockImplementationOnce(() => {
    const runner = original();
    runner.connect.mockRejectedValueOnce(new Error("connect failed"));
    return runner;
  });
  const pause = deferred(),
    started = deferred();
  let active = 0;
  jest
    .spyOn(proofModule, "acquireVersionProof")
    .mockImplementation(async () => {
      if (++active === 2) started.resolve();
      await pause.promise;
      return f.proof;
    });
  const worker = new FileVersionCleanupService(f.db, f.storage);
  await expect(worker.cleanup("failed")).rejects.toThrow("connect failed");
  expect(f.runners[0].release).toHaveBeenCalledTimes(1);
  const a = worker.cleanup("a"),
    b = worker.cleanup("b");
  try {
    await Promise.race([
      started.promise,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("capacity leaked")), 1000),
      ),
    ]);
  } finally {
    pause.resolve();
    await Promise.allSettled([a, b]);
  }
  expect(await worker.cleanup("retry")).toBe(true);
});
