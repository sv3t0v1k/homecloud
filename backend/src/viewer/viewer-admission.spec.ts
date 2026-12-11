import { HttpException, NotFoundException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Request, Response } from "express";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { streamOriginalDownload } from "../files/files.controller";
import { FilesService } from "../files/files.service";
import { StorageService } from "../storage/storage.service";
import { ViewerController } from "./viewer.controller";
import { ViewerAccess, ViewerCredential, ViewerService } from "./viewer.service";

jest.mock("../files/files.controller", () => ({
  streamOriginalDownload: jest.fn(),
}));

const TOKEN = "ab".repeat(32);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(settle => { resolve = settle; });
  return { promise, resolve };
}

class ReadResponse extends EventEmitter {
  destroyed = false;
  writableFinished = false;
  set() {}

  close() {
    this.destroyed = true;
    this.emit("close");
  }

  finish() {
    this.writableFinished = true;
    this.emit("finish");
  }
}

function harness(
  lookup: (credential: ViewerCredential, userId: number) => Promise<ViewerAccess> =
    async (credential, userId) => ({ ...credential, userId }),
) {
  const owners = new Map<string, number>();
  const access = jest.fn((credential: ViewerCredential) => lookup(credential, owners.get(credential.id)!));
  const controller = new ViewerController(
    { access } as unknown as ViewerService, {} as FilesService,
    {} as StorageService, new ConfigService(),
  );
  const stream = jest.mocked(streamOriginalDownload);
  stream.mockReset().mockResolvedValue(undefined);

  function read(capability: number, userId: number, token = TOKEN, fileId = "1") {
    const id = `b3627090-c588-4b79-b7fe-${String(capability).padStart(12, "0")}`;
    owners.set(id, userId);
    const res = new ReadResponse();
    const req = {
      headers: { cookie: `hc_viewer=${token}` },
      method: "GET",
    } as Request;
    const result = controller.content(req, res as unknown as Response, fileId, id)
      .then(() => undefined, (error: unknown) => {
        // In the HTTP pipeline Nest finishes the error response.
        if (!res.destroyed) res.finish();
        if (!(error instanceof HttpException)) throw error;
        return error.getStatus();
      });
    return { res, result };
  }

  function reads(count: number, capability: number, owner: number, token?: string, fileId?: string) {
    return Array.from({ length: count }, () => read(capability, owner, token, fileId));
  }

  return { access, read, reads, stream };
}

describe("Viewer read admission", () => {
  it("limits simultaneous reads from one capability and reuses a finished slot only once", async () => {
    const { read, reads } = harness();
    const batch = reads(9, 1, 1);
    expect(await Promise.all(batch.map(request => request.result)))
      .toEqual([...Array(8).fill(undefined), 429]);
    expect(await read(2, 1).result).toBeUndefined();
    batch[0].res.finish();
    batch[0].res.close();
    expect(await read(1, 1).result).toBeUndefined();
    expect(await read(1, 1).result).toBe(429);
  });

  it("retains a read slot after HTTP closes until storage closes the stream", async () => {
    const storageClosed = deferred<void>();
    const streamStarted = deferred<void>();
    const { read, reads, stream } = harness();
    stream.mockImplementationOnce(async () => {
      streamStarted.resolve(undefined);
      await storageClosed.promise;
    });

    const first = read(1, 1);
    await streamStarted.promise;
    await Promise.all(reads(7, 1, 1).map(request => request.result));
    first.res.close();
    expect(await read(1, 1).result).toBe(429);

    storageClosed.resolve(undefined);
    await first.result;
    expect(await read(1, 1).result).toBeUndefined();
  });

  it("limits an owner across capabilities while allowing a different owner", async () => {
    const { read, reads } = harness();
    const full = [...reads(8, 1, 1), ...reads(8, 2, 1)];
    expect(await Promise.all(full.map(request => request.result))).toEqual(Array(16).fill(undefined));
    expect(await read(3, 1).result).toBe(429);
    expect(await read(4, 2).result).toBeUndefined();
    full[0].res.close();
    expect(await read(3, 1).result).toBeUndefined();
    expect(await read(5, 1).result).toBe(429);
  });

  it("limits pending lookups before authorization even when their clients disconnect", async () => {
    const gate = deferred<void>();
    const { access, read, reads, stream } = harness(async () => {
      await gate.promise;
      throw new NotFoundException();
    });
    const pending = Array.from({ length: 64 }, (_, index) => read(index + 1, 1));
    pending[0].res.close();
    expect(await read(65, 2).result).toBe(429);
    expect(access).toHaveBeenCalledTimes(64);
    gate.resolve(undefined);
    expect(await Promise.all(pending.map(request => request.result))).toEqual(Array(64).fill(404));
    expect(stream).not.toHaveBeenCalled();
    expect(await read(65, 2).result).toBe(404);
  });

  it("limits one credential to eight pending DB lookups before an owner is known", async () => {
    const gate = deferred<void>();
    const { access, read, reads } = harness(async (credential, userId) => {
      await gate.promise;
      return { ...credential, userId };
    });
    const pending = reads(8, 1, 1);
    pending[0].res.close();
    const excess = read(1, 1);
    const peer = read(2, 2);
    try {
      expect(access).toHaveBeenCalledTimes(9);
    } finally {
      gate.resolve(undefined);
    }
    expect(await excess.result).toBe(429);
    expect(await peer.result).toBeUndefined();
    expect(await Promise.all(pending.map(request => request.result))).toEqual(Array(8).fill(undefined));
    expect(await read(1, 1).result).toBeUndefined();
  });

  it.each([
    ["a false cookie", "cd".repeat(32), "1"],
    ["a different file ID", TOKEN, "2"],
  ])("separates the valid credential quota from %s with the same public session ID", async (_label, token, fileId) => {
    const gate = deferred<void>();
    const tokenHash = createHash("sha256").update(TOKEN).digest("hex");
    const { read, reads } = harness(async (credential, userId) => {
      if (credential.tokenHash !== tokenHash || credential.fileId !== 1) {
        await gate.promise;
        throw new NotFoundException();
      }
      return { ...credential, userId };
    });
    const invalid = reads(8, 1, 1, token, fileId);
    const excess = read(1, 1, token, fileId);
    try {
      expect(await read(1, 1).result).toBeUndefined();
    } finally {
      gate.resolve(undefined);
    }
    expect(await excess.result).toBe(429);
    expect(await Promise.all(invalid.map(request => request.result))).toEqual(Array(8).fill(404));
  });

  it("holds the scoped slot until a disconnected streaming admission settles", async () => {
    const gate = deferred<void>();
    const started = deferred<void>();
    const { read, reads, stream } = harness();
    stream.mockImplementationOnce(async () => {
      started.resolve(undefined);
      await gate.promise;
    });
    const first = read(1, 1);
    await started.promise;
    first.res.close();
    const rest = reads(8, 1, 1);
    expect(await Promise.all(rest.map(request => request.result)))
      .toEqual([...Array(7).fill(undefined), 429]);
    gate.resolve(undefined);
    expect(await first.result).toBeUndefined();
    expect(await read(1, 1).result).toBeUndefined();
    expect(await read(1, 1).result).toBe(429);
  });

  it("recovers both scoped slots after a failed open and the error response", async () => {
    const { read, reads, stream } = harness();
    stream.mockRejectedValueOnce(new NotFoundException());
    expect(await read(1, 1).result).toBe(404);
    const full = [...reads(8, 1, 1), ...reads(8, 2, 1)];
    expect(await Promise.all(full.map(request => request.result))).toEqual(Array(16).fill(undefined));
    expect(await read(3, 1).result).toBe(429);
  });
});
