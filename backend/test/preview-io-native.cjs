const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");
const { Worker } = require("node:worker_threads");

require("reflect-metadata");

const { ConfigService } = require("@nestjs/config");

const { StorageService } =
  require("../dist/storage/storage.service.js");

const { PreviewIoLane } =
  require("../dist/previews/preview-io-lane.js");

const { previewIoInput } =
  require("../dist/storage/preview-io-result.js");

const {
  bootstrapLegacyMarker,
  IDENTITY_MARKER,
} = require("../dist/storage/storage-mount-registry.js");

const entry = require.resolve(
  "../dist/previews/preview-io-worker.js",
);

const secureEntry = require.resolve(
  "../dist/uploads/secure-filesystem.js",
);

assert.equal(process.platform, "linux");
assert.equal(process.arch, "x64");
assert.notEqual(process.getuid(), 0);

const sleep = ms => new Promise(resolve =>
  setTimeout(resolve, ms),
);

function fixture() {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "hc-preview-io-"),
  );

  const storage = new StorageService(
    new ConfigService({
      NODE_ENV: "test",
      STORAGE_PATH: root,
    }),
  );

  const target = path.join(root, "source");
  const bytes = Buffer.from("trusted preview");

  fs.writeFileSync(target, bytes);

  const file = {
    ...storage.placementForPath(target),
    size: bytes.length,
  };

  return {
    root, storage, target, bytes, file,

    async dispose() {
      await storage.onModuleDestroy();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

function rootDescriptors(root) {
  return fs.readdirSync("/proc/self/fd")
    .flatMap(name => {
      try {
        const target = fs.readlinkSync(
          "/proc/self/fd/" + name,
        );

        return target === root ||
          target.startsWith(root + "/")
          ? [target]
          : [];
      } catch {
        return [];
      }
    });
}

test("actual production worker reads through pinned root FD", async () => {
  const f = fixture();

  try {
    for (let i = 0; i < 10; i++) {
      const result = await f.storage.readPreviewSnapshot(
        f.file, "media",
      );

      assert.deepEqual(result.data, f.bytes);

      assert.equal(
        result.sha256,
        crypto.createHash("sha256")
          .update(f.bytes).digest("hex"),
      );

      assert.equal(result.truncated, false);
    }

    assert.ok(rootDescriptors(f.root).length > 0);

    await f.storage.onModuleDestroy();

    assert.deepEqual(rootDescriptors(f.root), []);

    await assert.rejects(
      f.storage.readPreviewSnapshot(f.file, "media"),
      error => error.status === 503,
    );
  } finally {
    await f.dispose();
  }
});

test("rejects replaced root without re-enrollment", async () => {
  const f = fixture();
  const displaced = f.root + ".displaced";

  try {
    await f.storage.readPreviewSnapshot(f.file, "media");

    fs.renameSync(f.root, displaced);
    fs.mkdirSync(f.root);
    fs.writeFileSync(f.target, "forged preview");

    await assert.rejects(
      f.storage.readPreviewSnapshot(f.file, "media"),
      error => error.status === 404,
    );
  } finally {
    if (fs.existsSync(displaced)) {
      fs.rmSync(f.root, { recursive: true, force: true });
      fs.renameSync(displaced, f.root);
    }

    await f.dispose();
  }
});

test("rejects root replacement before worker initialization", async () => {
  const f = fixture();
  const displaced = f.root + ".displaced";

  try {
    fs.renameSync(f.root, displaced);
    fs.mkdirSync(f.root);
    fs.writeFileSync(f.target, "forged preview");

    await assert.rejects(
      f.storage.readPreviewSnapshot(f.file, "media"),
      error => error.status === 503,
    );

    await assert.rejects(
      f.storage.readPreviewSnapshot(f.file, "media"),
      error => error.status === 503,
    );
  } finally {
    if (fs.existsSync(displaced)) {
      fs.rmSync(f.root, { recursive: true, force: true });
      fs.renameSync(displaced, f.root);
    }

    await f.dispose();
  }
});

test("production mount and marker authority cannot be repinned", async () => {
  const root = "/storage";

  // Dedicated ephemeral tmpfs in the QA container.
  assert.deepEqual(fs.readdirSync(root), []);

  fs.mkdirSync(path.join(root, ".tmp"), { mode: 0o700 });
  bootstrapLegacyMarker(root);

  const marker = path.join(root, IDENTITY_MARKER);
  const displaced = marker + ".original";

  const storage = new StorageService(
    new ConfigService({
      NODE_ENV: "production",
      STORAGE_PATH: root,
    }),
  );

  try {
    const target = path.join(root, "source");

    fs.writeFileSync(target, "trusted");

    const file = {
      ...storage.placementForPath(target),
      size: 7,
    };

    const first = await storage.readPreviewSnapshot(
      file, "media",
    );

    assert.equal(first.data.toString(), "trusted");

    // Same marker contents, different inode.
    const markerBytes = fs.readFileSync(marker);

    fs.renameSync(marker, displaced);

    fs.writeFileSync(marker, markerBytes, {
      mode: 0o600,
      flag: "wx",
    });

    await assert.rejects(
      storage.readPreviewSnapshot(file, "media"),
      error => error.status === 404,
    );

    await assert.rejects(
      storage.readPreviewSnapshot(file, "media"),
      error => error.status === 404,
    );
  } finally {
    await storage.onModuleDestroy();

    if (fs.existsSync(displaced)) {
      fs.unlinkSync(marker);
      fs.renameSync(displaced, marker);
    }
  }
});

function delayedWorker(authority, stage, gate) {
  // Test-only instrumentation in the actual worker thread.
  // The actual reader and native openat2 implementation remain in use.
  return new Worker(`
    require("reflect-metadata");

    const fs = require("node:fs");
    const { workerData } = require("node:worker_threads");

    const { SecureFilesystem } =
      require(workerData.secureEntry);

    require(workerData.entry);

    const gate = new Int32Array(workerData.gate);
    const stage = workerData.stage;

    let target = -1;
    let paused = false;

    function pause() {
      if (paused) return;

      paused = true;
      Atomics.store(gate, 1, 1);

      while (Atomics.load(gate, 0) === 0) {
        Atomics.wait(gate, 0, 0);
      }
    }

    const originalOpen = SecureFilesystem.prototype.openReadLease;

    SecureFilesystem.prototype.openReadLease = function(...args) {
      Atomics.add(gate, 2, 1);

      if (stage === "open") pause();

      const lease = originalOpen.apply(this, args);

      if (target === -1) target = lease.fd;

      if (stage === "crash") {
        process.exit(17);
      }

      const originalLeaseClose = lease.close.bind(lease);

      lease.close = function() {
        if (stage === "close" && lease.fd === target) pause();
        originalLeaseClose();
      };

      return lease;
    };

    const originalStat = fs.fstatSync;

    fs.fstatSync = function(fd, ...args) {
      if (stage === "stat" && fd === target) pause();

      return originalStat.call(this, fd, ...args);
    };

  `, {
    eval: true,
    execArgv: [],
    workerData: {
      ...authority,
      stage,
      entry,
      secureEntry,
      gate: gate.buffer,
    },
  });
}

async function waitEntered(gate) {
  const deadline = Date.now() + 5000;

  while (Atomics.load(gate, 1) !== 1) {
    assert.ok(Date.now() < deadline, "I/O gate not reached");
    await sleep(5);
  }
}

async function health(port) {
  return new Promise((resolve, reject) => {
    const request = http.get({
      host: "127.0.0.1",
      port,
      path: "/health",
      timeout: 500,
    }, response => {
      let body = "";

      response.on("data", chunk => {
        body += chunk.toString();
      });

      response.on("end", () => {
        try {
          assert.equal(response.statusCode, 200);
          resolve(body);
        } catch (error) {
          reject(error);
        }
      });
    });

    request.on("timeout", () => {
      request.destroy(new Error("HTTP blocked by I/O"));
    });

    request.on("error", reject);
  });
}

for (const stage of ["open", "stat", "close"]) {
  test("blocked " + stage + " preserves HTTP and I/O bounds", async () => {
    const f = fixture();
    const gate = new Int32Array(new SharedArrayBuffer(12));

    const lane = new PreviewIoLane(
      delayedWorker(
        f.storage.getPreviewIoAuthority(),
        stage,
        gate,
      ),
      3000,
    );

    const controller = new AbortController();

    const server = http.createServer((_request, response) => {
      response.end("ok");
    });

    const release = () => {
      Atomics.store(gate, 0, 1);
      Atomics.notify(gate, 0);
    };

    let first;
    let next;

    try {
      await new Promise(resolve =>
        server.listen(0, "127.0.0.1", resolve),
      );

      const port = server.address().port;
      const input = previewIoInput(f.file, "media");

      first = lane.run(input, controller.signal).then(
        value => ({ value }),
        error => ({ error }),
      );

      await waitEntered(gate);

      assert.equal(await health(port), "ok");

      if (stage !== "open") controller.abort();

      // open: actual dispatcher deadline.
      // stat/close: external subscriber cancellation.
      const refused = await first;

      assert.equal(refused.error?.status, 503);

      const opened = Atomics.load(gate, 2);

      next = lane.run(input);

      void next.catch(() => {});

      await sleep(50);

      assert.equal(Atomics.load(gate, 2), opened);
      assert.equal(await health(port), "ok");

      release();

      const result = await next;

      assert.equal(result.ok, true);
      assert.deepEqual(Buffer.from(result.data), f.bytes);

      await lane.close();
      await f.storage.onModuleDestroy();

      assert.deepEqual(rootDescriptors(f.root), []);
    } finally {
      controller.abort();
      release();

      await lane.close();
      await Promise.allSettled(
        [first, next].filter(Boolean),
      );

      await new Promise(resolve => server.close(resolve));

      await f.dispose();
    }
  });
}

test("worker crash releases native leases and preserves parent authority", async () => {
  const f = fixture();
  const gate = new Int32Array(new SharedArrayBuffer(12));

  const baseline = rootDescriptors(f.root).sort();

  const lane = new PreviewIoLane(
    delayedWorker(
      f.storage.getPreviewIoAuthority(),
      "crash",
      gate,
    ),
    5000,
  );

  try {
    const input = previewIoInput(f.file, "media");

    await assert.rejects(
      lane.run(input),
      error => error.status === 503,
    );

    await lane.close();

    assert.ok(Atomics.load(gate, 2) > 0);
    assert.deepEqual(rootDescriptors(f.root).sort(), baseline);

    await assert.rejects(
      lane.run(input),
      error => error.status === 503,
    );

    // A separate real production worker can still use
    // the original parent authority.
    const live = await f.storage.readPreviewSnapshot(
      f.file, "media",
    );

    assert.deepEqual(live.data, f.bytes);

    await f.storage.onModuleDestroy();

    assert.deepEqual(rootDescriptors(f.root), []);
  } finally {
    await lane.close();
    await f.dispose();
  }
});


test("protocol failure retains authority until exit", async () => {
  const f = fixture();

  const baseline = rootDescriptors(f.root).sort();
  const authority = f.storage.getPreviewIoAuthority();
  const gate = new Int32Array(new SharedArrayBuffer(4));

  assert.ok(baseline.length > 0);

  const worker = new Worker(`
    const { parentPort, workerData } =
      require("node:worker_threads");

    const { SecureFilesystem } =
      require(workerData.secureEntry);

    const gate = new Int32Array(workerData.gate);

    const root = new SecureFilesystem(
      workerData.authority.root,
      workerData.authority.identity,
      workerData.authority.descriptor,
    );

    let lease;

    parentPort.on("message", message => {
      Atomics.add(gate, 0, 1);

      lease = root.openReadLease(workerData.target);

      parentPort.postMessage({
        type: "result",
        id: message.id + 1,
        value: null,
      });

      // The worker remains alive with an open native lease.
      // No successful result, no voluntary resource release.
    });
  `, {
    eval: true,
    execArgv: [],
    workerData: {
      authority,
      secureEntry,
      target: f.target,
      gate: gate.buffer,
    },
  });

  const terminate = worker.terminate.bind(worker);

  let releaseTermination;

  const terminationGate = new Promise(resolve => {
    releaseTermination = resolve;
  });

  let terminationCalls = 0;

  worker.terminate = async () => {
    terminationCalls += 1;

    await terminationGate;

    return terminate();
  };

  const lane = new PreviewIoLane(worker, 5000);

  // QA-only injection: exercise the actual StorageService lifecycle.
  assert.equal(f.storage.previewIo, undefined);
  f.storage.previewIo = lane;

  let exited = false;

  const exit = new Promise(resolve =>
    worker.once("exit", () => {
      exited = true;
      resolve();
    }),
  );

  try {
    const input = previewIoInput(f.file, "media");

    const active = lane.run(input).catch(error => error);
    const queued = lane.run(input).catch(error => error);

    assert.equal((await active).status, 503);
    assert.equal((await queued).status, 503);

    assert.equal(terminationCalls, 1);
    assert.equal(Atomics.load(gate, 0), 1);

    // Both worker-owned descriptors still exist.
    assert.equal(
      rootDescriptors(f.root).length,
      baseline.length + 2,
    );

    await assert.rejects(
      lane.run(input),
      error => error.status === 503,
    );

    let closed = false;

    const shutdown = Promise.resolve(
      f.storage.onModuleDestroy(),
    ).then(() => {
      closed = true;
    });

    await sleep(50);

    assert.equal(closed, false);
    assert.equal(exited, false);

    // Original parent authority is still valid.
    const stat = fs.fstatSync(authority.descriptor);

    assert.equal(stat.dev, authority.identity.dev);
    assert.equal(stat.ino, authority.identity.ino);

    assert.equal(
      rootDescriptors(f.root).length,
      baseline.length + 2,
    );

    releaseTermination();

    await shutdown;
    await exit;

    assert.equal(exited, true);
    assert.equal(closed, true);
    assert.equal(terminationCalls, 1);

    assert.deepEqual(rootDescriptors(f.root), []);

    assert.equal(Atomics.load(gate, 0), 1);

    await assert.rejects(
      f.storage.readPreviewSnapshot(f.file, "media"),
      error => error.status === 503,
    );
  } finally {
    releaseTermination();

    if (worker.threadId !== -1)
      await terminate();

    await exit;
    await f.dispose();
  }
});
