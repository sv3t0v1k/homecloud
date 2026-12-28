import { fork, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { Socket } from "node:net";
import { join } from "node:path";
import { Readable } from "node:stream";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { DataSource } from "typeorm";
import {
  parseNfsAppendProfile,
  type NfsAppendProfileV3,
  type NfsAppendSource,
} from "./nfs-append-profile";
import {
  AppendOperationRepository,
  createNfsAppendOperationsSchema,
  type AppendOperation,
} from "./nfs-append-operations";
import { NfsAppendWriteService } from "./nfs-append-write-service";
import { NfsAppendCaptureService } from "./nfs-append-capture-service";
import {
  openWriterChannel,
  isWriterSocketReap,
  observeWriterClose,
} from "./nfs-append-writer-client";
import { FrameReader, writeOne, encodeFrame } from "./nfs-append-writer-wire";
import * as endpoint from "./nfs-append-writer-endpoint";
const socket = process.env.HOMECLOUD_NFS_APPEND_TEST_PG_SOCKET,
  integration = socket ? describe : describe.skip;
const fixture = join(__dirname, "../../../test/nfs-append-writer-fixture.cjs");
const hash = (b: Buffer) => createHash("sha256").update(b).digest("hex");
function ref(o: AppendOperation) {
  return {
    operationId: o.reservation.operationId,
    ownerId: o.reservation.ownerId,
  };
}
integration(
  "private UDS + real draft PostgreSQL + independent compiled synthetic children",
  () => {
    jest.setTimeout(15000);
    let dir: string,
      db: DataSource,
      writer: ChildProcess,
      p: NfsAppendSource,
      p2: NfsAppendSource,
      repo: AppendOperationRepository,
      service: NfsAppendWriteService;
    let latestSocket: Socket;
    let stagePermit: boolean,
      publishPermit: boolean,
      stageCount: number,
      authCount: number;
    async function up() {
      writer = fork(fixture, ["server", dir], {
        cwd: dir,
        env: { LANG: "C" },
        execArgv: [],
        stdio: ["ignore", "ignore", "inherit", "ipc"],
      });
      const start = await once(writer, "message");
      expect(start[0]).toBe("ready");
    }
    async function stop() {
      if (!writer?.connected) return;
      const quit = once(writer, "exit");
      writer.send("stop");
      await quit;
    }
    beforeAll(async () => {
      if (
        !/^\/tmp\/hc110-nfs-append-ops-pg\.[A-Za-z0-9]+\/socket$/.test(
          socket ?? "",
        )
      )
        throw Error("refusing non-fixture database");
      dir = mkdtempSync("/tmp/hc-nfs-writer-");
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const raw: NfsAppendProfileV3[] = require(fixture).initialize(dir);
      [p, p2] = raw.map(parseNfsAppendProfile);
      await up();
      jest
        .spyOn(endpoint, "connectWriterEndpoint")
        .mockImplementation(async () => {
          const s = new Socket({ allowHalfOpen: true });
          latestSocket = s;
          s.on("error", () => {});
          return s.connect(join(dir, "writer.sock"));
        });
      db = new DataSource({
        type: "postgres",
        host: socket,
        port: 55439,
        username: "fixture",
        database: "postgres",
        entities: [],
        synchronize: false,
      });
      await db.initialize();
      await createNfsAppendOperationsSchema(db);
    });
    beforeEach(() => {
      stagePermit = true;
      publishPermit = true;
      authCount = 0;
      stageCount = 0;
      repo = new AppendOperationRepository(
        db,
        undefined,
        async (m) => {
          expect(m.queryRunner?.isTransactionActive).toBe(true);
          stageCount++;
          return stagePermit;
        },
        async () => true,
      );
      service = new NfsAppendWriteService(
        repo,
        async (m) => {
          expect(m.queryRunner?.isTransactionActive).toBe(true);
          authCount++;
          return publishPermit
            ? { authorizationId: randomUUID(), accessRevision: "11" }
            : null;
        },
        async () => {},
      );
    });
    afterAll(async () => {
      jest.restoreAllMocks();
      await stop();
      if (db?.isInitialized) {
        await db.query("DROP TABLE IF EXISTS nfs_append_operations");
        await db.destroy();
      }
      if (dir && /^\/tmp\/hc-nfs-writer-[A-Za-z0-9]+$/.test(dir))
        rmSync(dir, { recursive: true, force: true });
    });
    const reserve = (
      profile: NfsAppendSource,
      bytes: Buffer,
      name = "report-" + randomUUID() + ".bin",
    ) =>
      repo.reserve(profile, "17", {
        operationId: randomUUID(),
        finalName: name,
        size: String(bytes.length),
        sha256: hash(bytes),
      });
    function body(b: Buffer) {
      return Readable.from(
        (function* () {
          for (let i = 0; i < b.length; i += 65521)
            yield b.subarray(i, i + 65521);
        })(),
      );
    }
    it("commits actual reaped capture steps and recovers a lost part receipt through the same writer", async () => {
      const captureRepo = new AppendOperationRepository(
        db,
        undefined,
        async (m) => {
          expect(m.queryRunner?.isTransactionActive).toBe(true);
          return stagePermit;
        },
        async () => true,
        "append-resumable-v1",
      );
      const enrollment = {
        protocol: "append-resumable-v1" as const,
        sourceIdentity: p.identity,
        rootHandleSha256: p.rootHandleSha256,
        markerHandleSha256: p.markerHandleSha256,
        markerSha256: p.markerSha256,
        stagingHandleSha256: p.stagingHandleSha256,
        uploadHandleSha256: p.uploadHandleSha256,
      };
      const active = jest.fn(async () => {});
      const captureService = new NfsAppendCaptureService(captureRepo, active);
      const bytes = Buffer.alloc(8 * 1024 * 1024 + 17, 0x71);
      let o = await captureRepo.reserve(p, "17", {
        operationId: randomUUID(),
        finalName: "capture-" + randomUUID(),
        size: String(bytes.length),
        sha256: hash(bytes),
      });
      const r = ref(o);
      const step = (
        action: Parameters<typeof captureService.step>[4],
        part?: unknown,
        data?: Buffer,
      ) =>
        captureService.step(
          p,
          enrollment,
          r,
          o.revision,
          action,
          part,
          data ? body(data) : undefined,
        );
      stagePermit = false;
      await expect(step("capture-create")).rejects.toThrow();
      expect((await captureRepo.load(p, r))!.revision).toBe(o.revision);
      stagePermit = true;
      o = await step("capture-create");
      expect(o.capture?.stageHandleSha256).toMatch(/^[a-f0-9]{64}$/);
      o = await step("capture-allocate");
      expect(o.capture?.allocated).toBe(true);
      const first = bytes.subarray(0, 8 * 1024 * 1024);
      const part = { offset: "0", bytes: first.length, sha256: hash(first) };
      const skip = jest
        .spyOn(captureRepo, "finish")
        .mockRejectedValueOnce(Error("lost part ACK"));
      await expect(step("capture-chunk", part, first)).rejects.toThrow(
        "lost part ACK",
      );
      skip.mockRestore();
      o = (await captureRepo.load(p, r))!;
      expect(o.capture?.cursor.offset).toBe("0");
      expect(o.capture?.pendingPart).toEqual(part);
      o = await captureService.collectLost(p, r, o.revision);
      expect(o.holdReason).toBe("uncertain");
      await expect(
        step("capture-chunk", { ...part, sha256: "f".repeat(64) }, first),
      ).rejects.toThrow();
      o = await step("capture-chunk", part, first);
      expect(o.capture?.cursor.offset).toBe(String(first.length));
      o = await step("capture-chunk", part, first);
      expect(o.capture?.cursor.offset).toBe(String(first.length));
      const tail = bytes.subarray(first.length);
      o = await step(
        "capture-chunk",
        {
          offset: String(first.length),
          bytes: tail.length,
          sha256: hash(tail),
        },
        tail,
      );
      o = await step("capture-verify");
      expect(o.phase).toBe("prepared");
      const stage = join(
        dir,
        p.key,
        ".homecloud-nfs-staging",
        o.reservation.stageName,
      );
      expect(hash(readFileSync(stage))).toBe(hash(bytes));
      expect(
        existsSync(join(dir, p.key, "inbox", o.reservation.finalName)),
      ).toBe(false);
      await expect(
        captureService.step(
          p,
          enrollment,
          r,
          o.revision,
          "capture-cancel",
          undefined,
          undefined,
          async () => false,
        ),
      ).rejects.toThrow();
      expect(existsSync(stage)).toBe(true);
      o = await captureService.step(
        p,
        enrollment,
        r,
        o.revision,
        "capture-cancel",
        undefined,
        undefined,
        async () => true,
      );
      expect(o.phase).toBe("cancelled");
      expect(existsSync(stage)).toBe(false);
      expect(active.mock.calls.length).toBeGreaterThan(7);
    });
    it.each([false, true])(
      "reconciles lost capture LINK (foreign collision: %s)",
      async (collision) => {
        const captureRepo = new AppendOperationRepository(
          db,
          undefined,
          async () => true,
          async () => true,
          "append-resumable-v1",
        );
        const enrollment = {
          protocol: "append-resumable-v1" as const,
          sourceIdentity: p.identity,
          rootHandleSha256: p.rootHandleSha256,
          markerHandleSha256: p.markerHandleSha256,
          markerSha256: p.markerSha256,
          stagingHandleSha256: p.stagingHandleSha256,
          uploadHandleSha256: p.uploadHandleSha256,
        };
        const service = new NfsAppendCaptureService(
          captureRepo,
          async () => {},
        );
        {
          const bytes = Buffer.from("actual capture publication" + collision);
          let o = await captureRepo.reserve(p, "17", {
            operationId: randomUUID(),
            finalName: "publish-" + randomUUID(),
            size: String(bytes.length),
            sha256: hash(bytes),
          });
          const r = ref(o),
            target = join(dir, p.key, "inbox", o.reservation.finalName);
          if (collision)
            writeFileSync(target, "foreign", { flag: "wx", mode: 0o600 });
          o = await service.step(
            p,
            enrollment,
            r,
            o.revision,
            "capture-create",
          );
          o = await service.step(
            p,
            enrollment,
            r,
            o.revision,
            "capture-allocate",
          );
          o = await service.step(
            p,
            enrollment,
            r,
            o.revision,
            "capture-chunk",
            { offset: "0", bytes: bytes.length, sha256: hash(bytes) },
            body(bytes),
          );
          o = await service.step(
            p,
            enrollment,
            r,
            o.revision,
            "capture-verify",
          );
          await expect(
            service.publication(
              p,
              enrollment,
              r,
              o.revision,
              "link",
              async () => null,
            ),
          ).rejects.toThrow();
          expect((await captureRepo.load(p, r))!.revision).toBe(o.revision);
          const skip = jest
            .spyOn(captureRepo, "finish")
            .mockRejectedValueOnce(Error("lost LINK"));
          await expect(
            service.publication(
              p,
              enrollment,
              r,
              o.revision,
              "link",
              async () => ({
                authorizationId: randomUUID(),
                accessRevision: "1",
              }),
            ),
          ).rejects.toThrow("lost LINK");
          skip.mockRestore();
          o = (await captureRepo.load(p, r))!;
          expect(o.claim?.intentDigest).not.toBe(o.intent?.intentDigest);
          o = await service.collectLost(p, r, o.revision);
          o = await service.publication(
            p,
            enrollment,
            r,
            o.revision,
            "reconcile",
          );
          expect(o.holdReason).toBe(collision ? "conflict" : null);
          expect(hash(readFileSync(target))).toBe(
            hash(collision ? Buffer.from("foreign") : bytes),
          );
          if (collision) {
            o = await service.publication(
              p,
              enrollment,
              r,
              o.revision,
              "discard-conflict",
              undefined,
              async () => true,
            );
          }
          expect(o.phase).toBe(collision ? "cancelled" : "done");
          expect(hash(readFileSync(target))).toBe(
            hash(collision ? Buffer.from("foreign") : bytes),
          );
          expect(statSync(target).nlink).toBe(1);
        }
      },
    );
    it("streams a multi-chunk file, commits fresh publish admission, exposes only after exact reconcile; also empty", async () => {
      for (const bytes of [
        Buffer.alloc(5 * 1024 * 1024 + 27, 0x6a),
        Buffer.alloc(0),
      ]) {
        const o = await reserve(p, bytes),
          r = ref(o),
          target = join(dir, p.key, "inbox", o.reservation.finalName);
        stagePermit = false;
        await expect(
          service.stage(p, r, o.revision, body(bytes)),
        ).rejects.toThrow();
        expect((await repo.load(p, r))!.revision).toBe(o.revision);
        stagePermit = true;
        const prep = await service.stage(p, r, o.revision, body(bytes));
        expect(prep.phase).toBe("prepared");
        expect(existsSync(target)).toBe(false);
        publishPermit = false;
        await expect(service.publish(p, r, prep.revision)).rejects.toThrow();
        expect((await repo.load(p, r))!.revision).toBe(prep.revision);
        expect(existsSync(target)).toBe(false);
        publishPermit = true;
        const linked = await service.publish(p, r, prep.revision);
        expect(linked.phase).toBe("publishing");
        expect(linked.linkAllowed).toBe(false);
        await expect(service.publish(p, r, linked.revision)).rejects.toThrow();
        expect(statSync(target).nlink).toBe(2);
        const done = await service.reconcile(p, r, linked.revision);
        expect(done.phase).toBe("done");
        expect(done.claim).toBeNull();
        expect(statSync(target).nlink).toBe(1);
        expect(hash(readFileSync(target))).toBe(hash(bytes));
        expect(
          existsSync(
            join(dir, p.key, ".homecloud-nfs-staging", o.reservation.stageName),
          ),
        ).toBe(false);
      }
      expect(stageCount).toBe(4);
      expect(authCount).toBe(4);
    });
    it("name conflict does not overwrite/delete existing data, stage retained; cannot publish a second time without positive retry evidence", async () => {
      const bytes = Buffer.from("new"),
        o = await reserve(p, bytes),
        r = ref(o),
        target = join(dir, p.key, "inbox", o.reservation.finalName);
      writeFileSync(target, "existing", { flag: "wx", mode: 0o600 });
      const prep = await service.stage(p, r, o.revision, body(bytes)),
        linked = await service.publish(p, r, prep.revision),
        h = await service.reconcile(p, r, linked.revision);
      expect(h.holdReason).toBe("conflict");
      expect(h.recovery).toBe("conflict-keep-stage");
      expect(readFileSync(target, "utf8")).toBe("existing");
      expect(
        readFileSync(
          join(dir, p.key, ".homecloud-nfs-staging", o.reservation.stageName),
          "utf8",
        ),
      ).toBe("new");
      await expect(service.publish(p, r, h.revision)).rejects.toThrow();
      expect(h.conflictFinalHandleSha256).toMatch(/^[a-f0-9]{64}$/);
      await expect(
        service.discardConflict(p, r, h.revision, async () => false),
      ).rejects.toThrow();
      const stage = join(
        dir,
        p.key,
        ".homecloud-nfs-staging",
        o.reservation.stageName,
      );
      expect(existsSync(stage)).toBe(true);
      // Actual worker closes after unlink, but DB receipt is lost. No
      // blind replay/LINK or terminal state from the lost response.
      const skip = jest
        .spyOn(repo, "finish")
        .mockRejectedValueOnce(Error("fixture lost discard ACK"));
      await expect(
        service.discardConflict(p, r, h.revision, async () => true),
      ).rejects.toThrow("fixture lost discard ACK");
      skip.mockRestore();
      expect(existsSync(stage)).toBe(false);
      expect(readFileSync(target, "utf8")).toBe("existing");
      const held = (await repo.load(p, r))!;
      expect(held.claim?.action).toBe("discard-conflict");
      expect(held.conflictDiscardApproved).toBe(true);
      await expect(service.publish(p, r, held.revision)).rejects.toThrow();
      const unknown = await service.collectLost(p, r, held.revision);
      expect(unknown.phase).toBe("publishing");
      expect(unknown.holdReason).toBe("uncertain");
      const cancelled = await service.discardConflict(
        p,
        r,
        unknown.revision,
        async () => true,
      );
      expect(cancelled.phase).toBe("cancelled");
      expect(cancelled.intent).toEqual(h.intent);
      expect(cancelled.conflictFinalHandleSha256).toBe(
        h.conflictFinalHandleSha256,
      );
      expect(cancelled.claim).toBeNull();
      expect(existsSync(stage)).toBe(false);
      expect(readFileSync(target, "utf8")).toBe("existing");
      expect(statSync(target).nlink).toBe(1);
    });
    it("lost response never dispatches an existing claim again; exact actual-close tombstone yields uncertain only, then inspect", async () => {
      const bytes = Buffer.from("recover"),
        o = await reserve(p, bytes),
        r = ref(o);
      const skip = jest
        .spyOn(repo, "finish")
        .mockRejectedValueOnce(Error("fixture lost DB response"));
      await expect(
        service.stage(p, r, o.revision, body(bytes)),
      ).rejects.toThrow("fixture lost");
      skip.mockRestore();
      const held = (await repo.load(p, r))!;
      expect(held.claim).not.toBeNull();
      expect(held.stageAllowed).toBe(false);
      await expect(
        service.stage(p, r, held.revision, body(bytes)),
      ).rejects.toThrow();
      const close = await observeWriterClose(held.claim!);
      expect(isWriterSocketReap(close)).toBe(true);
      expect(isWriterSocketReap({ ...close })).toBe(false);
      await expect(repo.finish(p, r, { ...close })).rejects.toThrow();
      await expect(
        observeWriterClose({ ...held.claim!, ownerId: "18" }),
      ).rejects.toThrow();
      const h = await service.collectLost(p, r, held.revision);
      expect(h.holdReason).toBe("uncertain");
      expect(h.claim).toBeNull();
      expect((await service.inspect(p, r, h.revision)).phase).toBe("prepared");
    });
    it("an incomplete/wrong-digest stage never becomes prepared or publishable; post-reap partial is retained", async () => {
      const o = await reserve(p, Buffer.from("GOOD")),
        r = ref(o);
      const failed = await service.stage(
        p,
        r,
        o.revision,
        body(Buffer.from("WRNG")),
      );
      expect(failed.holdReason).toBe("uncertain");
      expect(failed.phase).toBe("reserved");
      const inspected = await service.inspect(p, r, failed.revision);
      expect(inspected.holdReason).toBe("partial-stage");
      expect(inspected.stageAllowed).toBe(false);
      await expect(service.publish(p, r, inspected.revision)).rejects.toThrow();
      expect(
        existsSync(join(dir, p.key, "inbox", o.reservation.finalName)),
      ).toBe(false);
    });
    it("blocks only saturated source, keeps PG unlocked during child I/O, no collect of a live claim", async () => {
      const bytes = Buffer.from("parallel"),
        a = await reserve(p, bytes),
        b = await reserve(p, bytes),
        blocked = await reserve(p, bytes),
        other = await reserve(p2, bytes);
      const gates = [a, b].map((x) =>
        join(dir, "hold-" + x.reservation.stageName),
      );
      gates.forEach((f) => writeFileSync(f, "hold", { flag: "wx" }));
      const workers = [a, b].map((o) =>
        service.stage(p, ref(o), o.revision, body(bytes)),
      );
      try {
        for (
          let i = 0;
          i < 100 &&
          ![a, b].every((o) =>
            existsSync(join(dir, "entered-" + o.reservation.stageName)),
          );
          i++
        )
          await sleep(12);
        expect(
          [a, b].every((o) =>
            existsSync(join(dir, "entered-" + o.reservation.stageName)),
          ),
        ).toBe(true);
        const held = (await repo.load(p, ref(a)))!;
        expect(held.claim?.action).toBe("stage");
        await db.transaction(async (m) => {
          const rows = await m.query(
            "SELECT operation_id FROM nfs_append_operations WHERE operation_id=$1 FOR UPDATE NOWAIT",
            [a.reservation.operationId],
          );
          expect(rows).toHaveLength(1);
        });
        await expect(
          service.collectLost(p, ref(a), held.revision),
        ).rejects.toThrow("outcome-unknown");
        await expect(
          service.stage(p, ref(blocked), blocked.revision, body(bytes)),
        ).rejects.toThrow("busy");
        expect((await repo.load(p, ref(blocked)))!.revision).toBe("0");
        expect(
          (await service.stage(p2, ref(other), other.revision, body(bytes)))
            .phase,
        ).toBe("prepared");
      } finally {
        gates.forEach((f) => rmSync(f, { force: true }));
        await Promise.all(workers);
      }
    });
    it("backpressures a 32 MiB bounded producer while a synthetic writer is stalled; never buffers the whole file in the bridge", async () => {
      const unit = Buffer.alloc(64 * 1024, 0x71),
        parts = 512,
        h = createHash("sha256");
      for (let i = 0; i < parts; i++) h.update(unit);
      const o = await repo.reserve(p, "18", {
          operationId: randomUUID(),
          finalName: "stream-" + randomUUID() + ".bin",
          size: String(parts * unit.length),
          sha256: h.digest("hex"),
        }),
        r = ref(o);
      const gate = join(dir, "hold-" + o.reservation.stageName);
      writeFileSync(gate, "hold", { flag: "wx" });
      let produced = 0;
      const source = Readable.from(
        (async function* () {
          for (let i = 0; i < parts; i++) {
            produced++;
            yield unit;
          }
        })(),
        { highWaterMark: 1 },
      );
      const flight = service.stage(p, r, o.revision, source);
      try {
        for (
          let i = 0;
          i < 100 &&
          !existsSync(join(dir, "entered-" + o.reservation.stageName));
          i++
        )
          await sleep(10);
        expect(
          existsSync(join(dir, "entered-" + o.reservation.stageName)),
        ).toBe(true);
        await sleep(100);
        expect(produced).toBeGreaterThan(0);
        expect(produced).toBeLessThan(parts);
        rmSync(gate, { force: true });
        const result = await flight;
        expect(result.phase).toBe("prepared");
        expect(produced).toBe(parts);
        expect(
          statSync(
            join(dir, p.key, ".homecloud-nfs-staging", o.reservation.stageName),
          ).size,
        ).toBe(parts * unit.length);
      } finally {
        rmSync(gate, { force: true });
        await flight;
      }
    });
    it("lost Unix connection is not a reap: durable claim survives until writer positively observes close", async () => {
      const bytes = Buffer.alloc(1024, 27),
        o = await reserve(p, bytes),
        r = ref(o),
        gate = join(dir, "hold-" + o.reservation.stageName);
      writeFileSync(gate, "hold", { flag: "wx" });
      const flight = service.stage(p, r, o.revision, body(bytes)).then(
        () => false,
        () => true,
      );
      try {
        for (
          let i = 0;
          i < 100 &&
          !existsSync(join(dir, "entered-" + o.reservation.stageName));
          i++
        )
          await sleep(10);
        expect(
          existsSync(join(dir, "entered-" + o.reservation.stageName)),
        ).toBe(true);
        latestSocket.destroy();
        expect(await flight).toBe(true);
        const held = (await repo.load(p, r))!;
        expect(held.claim?.action).toBe("stage");
        expect(held.stageAllowed).toBe(false);
        expect(held.phase).toBe("reserved");
        rmSync(gate, { force: true });
        let reaped: AppendOperation | undefined;
        for (let i = 0; i < 100 && !reaped; i++) {
          try {
            reaped = await service.collectLost(p, r, held.revision);
          } catch {
            await sleep(10);
          }
        }
        expect(reaped?.claim).toBeNull();
        expect(reaped?.holdReason).toBe("uncertain");
        expect(
          existsSync(join(dir, p.key, "inbox", o.reservation.finalName)),
        ).toBe(false);
      } finally {
        rmSync(gate, { force: true });
        await flight;
      }
    });
    it("a truncated LINK message cannot mutate the target; retry requires exact evidence plus new DB permission", async () => {
      const bytes = Buffer.from("exact"),
        o = await reserve(p, bytes),
        r = ref(o),
        target = join(dir, p.key, "inbox", o.reservation.finalName);
      const prep = await service.stage(p, r, o.revision, body(bytes));
      const s = await endpoint.connectWriterEndpoint(),
        rd = new FrameReader(s);
      try {
        await writeOne(
          s,
          encodeFrame({
            v: 1,
            type: "open",
            admission: { ...r, sourceIdentity: p.identity, action: "link" },
          }),
        );
        const ready = (await rd.frame()) as {
          generationId: string;
          channelId: string;
        };
        const held = await repo.claimPublish(
          p,
          r,
          prep.revision,
          ready.generationId,
          async () => ({ authorizationId: randomUUID(), accessRevision: "3" }),
        );
        await writeOne(
          s,
          encodeFrame({
            v: 1,
            type: "dispatch",
            channelId: ready.channelId,
            claim: held.claim,
            payload: held.intent,
          }),
        );
        s.end(); // peer vanished without the bound end frame
        const seen = (await rd.frame()) as { failure: unknown };
        await rd.eof();
        expect(seen.failure).not.toBeNull();
        expect(existsSync(target)).toBe(false);
        const unknown = await service.collectLost(p, r, held.revision),
          retry = await service.reconcile(p, r, unknown.revision);
        expect(retry.recovery).toBe("retry-exact-intent");
        publishPermit = false;
        await expect(service.publish(p, r, retry.revision)).rejects.toThrow();
        expect(existsSync(target)).toBe(false);
        publishPermit = true;
        const linked = await service.publish(p, r, retry.revision);
        expect(linked.intent).toEqual(held.intent);
        const done = await service.reconcile(p, r, linked.revision);
        expect(done.phase).toBe("done");
        expect(readFileSync(target, "utf8")).toBe("exact");
      } finally {
        s.destroy();
      }
    });
    it("daemon restart cannot prove an earlier generation or redispatch its durable claim", async () => {
      const bytes = Buffer.from("orphan"),
        o = await reserve(p2, bytes),
        r = ref(o);
      const ch = await openWriterChannel(p2, {
        ...r,
        sourceIdentity: p2.identity,
        action: "stage",
      });
      const held = await repo.claim(
        p2,
        r,
        o.revision,
        ch.generationId,
        "stage",
      );
      ch.close();
      await stop();
      await up();
      await expect(service.collectLost(p2, r, held.revision)).rejects.toThrow(
        "stale",
      );
      await expect(
        service.stage(p2, r, held.revision, body(bytes)),
      ).rejects.toThrow();
      expect((await repo.load(p2, r))!.claim).toEqual(held.claim);
    });
  },
);
