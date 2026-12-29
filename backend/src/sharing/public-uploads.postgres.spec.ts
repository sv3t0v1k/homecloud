import { PublicUploadParentInvalidation1746825230000 } from "../migrations/1746825230000-PublicUploadParentInvalidation";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { ConfigModule, ConfigService } from "@nestjs/config";
import { Test } from "@nestjs/testing";
import { TypeOrmModule } from "@nestjs/typeorm";
import { JwtService } from "@nestjs/jwt";
import { ValidationPipe, ServiceUnavailableException } from "@nestjs/common";
import { NestExpressApplication } from "@nestjs/platform-express";
import { DataSource, QueryRunner } from "typeorm";
import request from "supertest";
import appDataSource from "../data-source";
import { SharingModule } from "./sharing.module";
import { SharingService } from "./sharing.service";
import { PublicFolderService } from "./public-folder.service";
import { PublicUploadsService } from "./public-uploads.service";
import { IsolatedSsdFinalizationFilesystem } from "../uploads/ssd-finalization-filesystem";
import { PostgresSsdFinalizationStore } from "../uploads/ssd-finalization-store";
import { SsdUploadsService } from "../uploads/ssd-uploads.service";
import { readStorageCommitments } from "../storage/storage-accounting";
import { StorageService } from "../storage/storage.service";
import { LEGACY_UPLOAD_WORKSPACE_ID, SSD_UPLOAD_WORKSPACE_ID } from "../entities/upload-workspace.entity";
import { UploadsService } from "../uploads/uploads.service";
import { FilesService } from "../files/files.service";
import { FileEntity } from "../entities/file.entity";
import { UserEntity } from "../entities/user.entity";
import { UploadSessionEntity } from "../entities/upload-session.entity";
import { ShareLinkEntity } from "../entities/share-link.entity";
import { FolderEntity } from "../entities/folder.entity";
import { UPLOAD_RATE_POLICY, UploadRateLimitService } from "../uploads/upload-rate-limit";
import { applySecurityMiddleware } from "../common/security.config";

const url = process.env.HOMECLOUD_TEST_DATABASE_URL;
const pg = url ? describe : describe.skip;
const secondVolume = process.platform === "linux" && fs.existsSync("/dev/shm");
const crossVolume = secondVolume ? describe : describe.skip;
function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Operation exceeded 5s")),
          5000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer!);
  }
}

pg(
  "Public single-file uploads — migrated PostgreSQL, real HTTP/modules/storage",
  () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "hc-public-upload-"));
    const schema = `public_upload_${randomUUID().replace(/-/g, "")}`;
    let db: DataSource, admin: DataSource, app: NestExpressApplication;
    let uploads: PublicUploadsService,
      core: UploadsService,
      folders: PublicFolderService,
      files: FilesService,
      shares: SharingService;
    const bytes = Buffer.from([0, 255, 128, 17, 42, 0]);
    const sha = createHash("sha256").update(bytes).digest("hex");
    const oldRoot = process.env.STORAGE_PATH;
    let ssdRoot: string;

    beforeAll(async () => {
      process.env.STORAGE_PATH = root;
      fs.mkdirSync(path.join(root, ".tmp"));
      admin = new DataSource({ type: "postgres", url });
      await admin.initialize();
      await admin.query(`CREATE SCHEMA "${schema}"`);
      db = new DataSource({
        type: "postgres",
        url,
        schema,
        entities: appDataSource.options.entities,
        migrations: appDataSource.options.migrations,
        extra: {
          max: 8,
          connectionTimeoutMillis: 2000,
          options: `-c search_path=${schema} -c statement_timeout=4000 -c lock_timeout=3000`,
        },
      });
      await db.initialize();
      // Linux tmpfs supplies a real second filesystem. Enroll this path in
      // the isolated schema only, without overriding runtime mount policy.
      if (secondVolume) ssdRoot = fs.mkdtempSync("/dev/shm/hc-public-ssd-");
      const previousSsd = process.env.UPLOAD_SSD_PATH;
      if (secondVolume) process.env.UPLOAD_SSD_PATH = ssdRoot;
      try {
        await db.runMigrations();
      } finally {
        if (previousSsd === undefined) delete process.env.UPLOAD_SSD_PATH;
        else process.env.UPLOAD_SSD_PATH = previousSsd;
      }
      const config = new ConfigService({
        STORAGE_PATH: root,
        JWT_SECRET: "public-upload-test-secret-32-characters",
        MAX_CHUNK_SIZE: 64,
        MAX_FILE_SIZE: 1024,
        MAX_TOTAL_SIZE: 4096,
        NODE_ENV: "test",
      });
      const module = await Test.createTestingModule({
        imports: [
          ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
          TypeOrmModule.forRootAsync({
            useFactory: () => db.options,
            dataSourceFactory: async () => db,
          }),
          SharingModule,
        ],
      })
        .overrideProvider(ConfigService)
        .useValue(config)
        .compile();
      app = module.createNestApplication<NestExpressApplication>({
        bodyParser: false,
      });
      app.getHttpAdapter().getInstance().set("trust proxy", "loopback");
      uploads = app.get(PublicUploadsService);
      core = app.get(UploadsService);
      folders = app.get(PublicFolderService);
      files = app.get(FilesService);
      shares = app.get(SharingService);
      applySecurityMiddleware(app, config, {
        jwtService: app.get(JwtService),
        uploads: app.get(UploadRateLimitService),
        publicUploads: uploads,
      });
      app.useBodyParser("json");
      app.useGlobalPipes(
        new ValidationPipe({
          whitelist: true,
          forbidNonWhitelisted: true,
          transform: true,
        }),
      );
      app.setGlobalPrefix("api/v1");
      // Keep one listener alive: Supertest auto-close races with parallel requests.
      await app.listen(0, "127.0.0.1");
    }, 30000);
    afterEach(() => jest.restoreAllMocks());
    afterAll(async () => {
      if (app) await app.close();
      if (db?.isInitialized) await db.destroy();
      if (admin?.isInitialized) {
        await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
        await admin.destroy();
      }
      if (ssdRoot) fs.rmSync(ssdRoot, { recursive: true, force: true });
      fs.rmSync(root, { recursive: true, force: true });
      if (oldRoot === undefined) delete process.env.STORAGE_PATH;
      else process.env.STORAGE_PATH = oldRoot;
    });

    it("serializes public reservations across owners at the exact HDD limit and permits replay", async () => {
      const owners = await Promise.all([fixture(), fixture()]);
      const keys = [randomUUID(), randomUUID()];
      const legacy = { expectedSha256: undefined };
      const ssd = app.get(SsdUploadsService);
      const enabled = ssd.enabled;
      const stat = jest.spyOn(ssd as unknown as { freeBytes(target: string): bigint }, "freeBytes");
      // Parallel ingress margin plus exactly one legacy file and its assembly.
      stat.mockReturnValue(BigInt(64 * UPLOAD_RATE_POLICY.maxConcurrent + 2 * bytes.length));
      Object.assign(ssd, { enabled: true });
      try {
        const results = await Promise.allSettled(owners.map((f, index) => start(f, keys[index], legacy)));
        expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
        const winner = results.findIndex(result => result.status === "fulfilled");
        expect(results[1 - winner]).toMatchObject({ status: "rejected", reason: { status: 503 } });
        const f = owners[winner];
        const replay = await start(f, keys[winner], legacy);
        expect(results[winner]).toMatchObject({ value: { uploadId: replay.uploadId } });
        await uploads.abort(f.link.token, f.proof, replay.uploadId);
        const other = owners[1 - winner];
        const retry = await start(other, keys[1 - winner], legacy);
        await uploads.abort(other.link.token, other.proof, retry.uploadId);
      } finally {
        stat.mockRestore();
        Object.assign(ssd, { enabled });
      }
    });

    it("lets only a current admin pause and resume new admissions over HTTP without cancelling a public session", async () => {
      const server = app.getHttpServer();
      const api = "/api/v1/admin/upload-maintenance";
      const ordinary = await fixture(), operator = await fixture();
      await db.query("UPDATE users SET role='ADMIN' WHERE id=$1", [operator.user.id]);
      const headers = async (id: number) => {
        const user = await db.getRepository(UserEntity).findOneByOrFail({ id });
        const jwt = app.get(JwtService).sign({ sub: id, email: user.email, sv: user.sessionVersion, tokenUse: "access" });
        return { Authorization: `Bearer ${jwt}`, "X-Forwarded-Proto": "https" };
      };
      const admin = await headers(operator.user.id), member = await headers(ordinary.user.id);
      await request(server).get(api).set("X-Forwarded-Proto", "https").expect(401);
      await request(server).get(api).set(member).expect(403);
      await request(server).put(api).set(member).send({ paused: true }).expect(403);
      await request(server).put(api).set(admin).send({ paused: "false" }).expect(400);
      await request(server).put(api).set(admin).send({ paused: true, hostInhibited: false }).expect(400);
      const initial = await request(server).get(api).set(admin).expect(200).expect('Cache-Control', 'private, no-store');
      expect(initial.body.manualPaused).toBe(false);
      const requestId = randomUUID();
      const active = await start(ordinary, requestId);
      try {
        const closed = await request(server).put(api).set(admin).send({ paused: true }).expect(200);
        expect(closed.body).toEqual({ manualPaused: true, hostInhibited: false, coordinationBusy: false, pending: initial.body.pending + 1 });
        await request(server).post(http(ordinary)).set("X-Share-Upload-Proof", ordinary.proof).set("X-Forwarded-Proto", "https").set("Idempotency-Key", randomUUID()).send({ parentId: ordinary.mirror.folderId, filename: 'waiting.bin', totalSize: bytes.length, chunkSize: 2, expectedSha256: sha }).expect(503);
        expect((await start(ordinary, requestId)).uploadId).toBe(active.uploadId);
        for (const index of [0,1,2]) await uploads.chunk(ordinary.link.token, ordinary.proof, active.uploadId, index, bytes.subarray(index*2, index*2+2));
        await uploads.complete(ordinary.link.token, ordinary.proof, active.uploadId);
        const drained = await request(server).get(api).set(admin).expect(200);
        expect(drained.body).toMatchObject({ manualPaused: true, pending: initial.body.pending });
      } finally { await request(server).put(api).set(admin).send({ paused: false }).expect(200); }
      const next = await start(ordinary, randomUUID(), { filename: 'next.bin' });
      await uploads.abort(ordinary.link.token, ordinary.proof, next.uploadId);
    });

    async function fixture(password?: string) {
      const user = await db
        .getRepository(UserEntity)
        .save({
          email: `${randomUUID()}@example.test`,
          password: "synthetic",
          storageQuota: 128,
          storageUsed: 0,
        });
      const mirror = await files.createFolder(user.id, "shared");
      const link = await shares.createShareLink(user.id, mirror.id, {
        allowUpload: true,
        password,
      });
      const { proof } = await folders.authorize(link.token, password);
      return { user, mirror, link, proof };
    }
    type Fixture = Awaited<ReturnType<typeof fixture>>;
    async function start(
      f: Fixture,
      key = randomUUID(),
      input: Record<string, unknown> = {},
    ) {
      return uploads.create(f.link.token, f.proof, key, {
        parentId: f.mirror.folderId!,
        filename: "data.bin",
        totalSize: bytes.length,
        chunkSize: 2,
        expectedSha256: sha,
        ...input,
      } as any);
    }
    async function staged(f: Fixture, input: Record<string, unknown> = {}) {
      const session = await start(f, randomUUID(), input);
      for (const index of [2, 0, 1])
        await uploads.chunk(
          f.link.token,
          f.proof,
          session.uploadId,
          index,
          bytes.subarray(2 * index, 2 * index + 2),
        );
      return session;
    }
    async function used(f: Fixture) {
      return Number(
        (await db.getRepository(UserEntity).findOneByOrFail({ id: f.user.id }))
          .storageUsed,
      );
    }
    function http(f: Fixture, suffix = "") {
      return `/api/v1/sharing/public/${f.link.token}/uploads/session${suffix}`;
    }
    function pause(uploadId: string) {
      const entered = gate(),
        resume = gate();
      const target = path.join(root, ".tmp", uploadId);
      const internal = core as any,
        original = internal.syncDirectory.bind(core);
      let once = false;
      const spy = jest
        .spyOn(internal, "syncDirectory")
        .mockImplementation(async (...args: unknown[]) => {
          await original(...args);
          if (args[0] === target && !once) {
            once = true;
            entered.release();
            await resume.promise;
          }
        });
      return {
        entered: () => bounded(entered.promise),
        resume: resume.release,
        restore: () => spy.mockRestore(),
      };
    }

    describe("tree protocol over the existing public endpoints", () => {
      type Node = {
        path: string;
        kind: "directory" | "file";
        key: ReturnType<typeof randomUUID>;
        id?: number;
        actualName?: string;
        uploadId?: string;
        state?: "succeeded" | "failed" | "blocked";
        code?: number;
        errorCode?: string;
      };
      function plan(directories: string[], filePaths: string[]): Node[] {
        const nodes: Node[] = [
          ...directories.map((p) => ({
            path: p,
            kind: "directory" as const,
            key: randomUUID(),
          })),
          ...filePaths.map((p) => ({
            path: p,
            kind: "file" as const,
            key: randomUUID(),
          })),
        ];
        // This is a bounded synthetic caller, not a server manifest endpoint.
        expect(nodes.length).toBeLessThanOrEqual(1000);
        for (const node of nodes) {
          expect(node.path.split("/").length).toBeLessThanOrEqual(32);
          expect(Buffer.byteLength(node.path, "utf8")).toBeLessThanOrEqual(
            4096,
          );
        }
        return nodes.sort(
          (a, b) => a.path.split("/").length - b.path.split("/").length,
        );
      }
      function parentPath(p: string) {
        return p.slice(0, Math.max(0, p.lastIndexOf("/")));
      }
      function name(p: string) {
        return p.slice(p.lastIndexOf("/") + 1);
      }
      async function json(
        f: Fixture,
        suffix: string,
        body?: unknown,
        key?: string,
      ) {
        const call = request(app.getHttpServer())
          .post(`/api/v1/sharing/public/${f.link.token}${suffix}`)
          .set("X-Forwarded-For", `198.51.100.${f.user.id}`)
          .set("X-Forwarded-Proto", "https")
          .set("X-Share-Upload-Proof", f.proof);
        if (key) call.set("Idempotency-Key", key);
        const result = await call.send(body ?? {});
        if (result.status >= 400) throw { status: result.status };
        expect(result.headers["cache-control"]).toBe("no-store");
        return result.body;
      }
      async function runTree(f: Fixture, nodes: Node[]) {
        const ids = new Map<string, number>([["", f.mirror.folderId!]]);
        const operate = async (node: Node) => {
          const parentId = ids.get(parentPath(node.path));
          node.code = undefined;
          node.errorCode = undefined;
          if (!parentId) {
            node.state = "blocked";
            return;
          }
          try {
            if (node.kind === "directory") {
              const result = await json(
                f,
                "/folders",
                { parentId, name: name(node.path) },
                node.key,
              );
              node.id = result.id;
              node.actualName = result.name;
              ids.set(node.path, result.id);
            } else {
              // Replay the exact create even when its response was lost.
              const session = await json(
                f,
                "/uploads/session",
                {
                  parentId,
                  filename: name(node.path),
                  totalSize: bytes.length,
                  chunkSize: 2,
                  expectedSha256: sha,
                },
                node.key,
              );
              node.uploadId = session.uploadId;
              const status = await uploads.status(
                f.link.token,
                f.proof,
                session.uploadId,
              );
              if (status.status !== "completed") {
                for (const index of [0, 1, 2]) {
                  if (status.chunks.some((chunk) => chunk.chunkIndex === index))
                    continue;
                  const received = await request(app.getHttpServer())
                    .post(http(f, `/${session.uploadId}/chunk`))
                    .set("X-Forwarded-For", `198.51.100.${f.user.id}`)
                    .set("X-Forwarded-Proto", "https")
                    .set("X-Share-Upload-Proof", f.proof)
                    .field("chunkIndex", index)
                    .attach(
                      "chunk",
                      bytes.subarray(index * 2, index * 2 + 2),
                      "chunk",
                    );
                  if (received.status >= 400) throw { status: received.status };
                }
              }
              const result = await json(
                f,
                `/uploads/session/${session.uploadId}/complete`,
              );
              node.id = result.id;
              node.actualName = result.name;
            }
            node.state = "succeeded";
          } catch (error) {
            node.state = "failed";
            node.code = (error as { status?: number }).status;
            node.errorCode = (error as { code?: string }).code;
          }
        };
        // Directory dependencies are replayed top-down on every resume. File queue is bounded to two.
        for (const node of nodes.filter((n) => n.kind === "directory"))
          await operate(node);
        const fileNodes = nodes.filter((n) => n.kind === "file");
        for (let i = 0; i < fileNodes.length; i += 2)
          await Promise.all(fileNodes.slice(i, i + 2).map(operate));
        return nodes.map(
          ({
            path: sourcePath,
            state,
            code,
            errorCode,
            id,
            actualName,
            uploadId,
          }) => ({
            sourcePath,
            state,
            code,
            errorCode,
            id,
            actualName,
            uploadId,
          }),
        );
      }
      async function verifyTree(f: Fixture, nodes: Node[]) {
        const ids = new Map(
          nodes
            .filter((n) => n.kind === "directory")
            .map((n) => [n.path, n.id!]),
        );
        ids.set("", f.mirror.folderId!);
        for (const node of nodes) {
          expect({
            path: node.path,
            state: node.state,
            code: node.code,
            errorCode: node.errorCode,
          }).toMatchObject({
            state: "succeeded",
            code: undefined,
            errorCode: undefined,
          });
          if (node.kind === "directory") {
            const folder = await db
              .getRepository(FolderEntity)
              .findOneByOrFail({ id: node.id });
            expect(folder.parentId).toBe(ids.get(parentPath(node.path)));
          } else {
            const stored = await db
              .getRepository(FileEntity)
              .findOneByOrFail({ id: node.id });
            expect(stored.parentId).toBe(ids.get(parentPath(node.path)));
            expect(stored.checksum).toBe(sha);
            expect(
              createHash("sha256")
                .update(fs.readFileSync(stored.storagePath))
                .digest("hex"),
            ).toBe(sha);
            const downloaded = await request(app.getHttpServer())
              .post(`/api/v1/sharing/public/${f.link.token}/download`)
              .set("X-Forwarded-For", `198.51.100.${f.user.id}`)
              .send({ fileId: stored.id })
              .buffer(true)
              .parse((response, done) => {
                const parts: Buffer[] = [];
                response.on("data", (chunk) => parts.push(Buffer.from(chunk)));
                response.on("end", () => done(null, Buffer.concat(parts)));
              })
              .expect(200);
            expect(
              createHash("sha256").update(downloaded.body).digest("hex"),
            ).toBe(sha);
          }
        }
      }

      it("preserves five levels, empty directories, separate branches and collision IDs with an idempotent whole-tree replay", async () => {
        const f = await fixture();
        const existing = await files.createFolder(
          f.user.id,
          "tree",
          f.mirror.folderId!,
        );
        const nodes = plan(
          ["tree", "tree/a", "tree/b", "tree/a/c", "tree/a/c/d", "tree/empty"],
          ["tree/a/c/d/data.bin", "tree/b/data.bin", "tree/a/data.bin"],
        );
        await runTree(f, nodes);
        await verifyTree(f, nodes);
        expect(nodes.find((n) => n.path === "tree")!.actualName).toBe(
          "tree (1)",
        );
        expect(
          await db
            .getRepository(FolderEntity)
            .countBy({ parentId: existing.folderId! }),
        ).toBe(0);
        const checkpoint = nodes.map((n) => [n.path, n.id, n.uploadId]);
        await runTree(f, nodes);
        await verifyTree(f, nodes);
        expect(nodes.map((n) => [n.path, n.id, n.uploadId])).toEqual(
          checkpoint,
        );
        expect(await used(f)).toBe(18);
        expect(
          await db
            .getRepository(UploadSessionEntity)
            .countBy({ userId: f.user.id }),
        ).toBe(3);
        expect(
          await db.getRepository(FolderEntity).countBy({ userId: f.user.id }),
        ).toBe(8);
      }, 15000);

      it("separates parallel imports with identical source names and preserves owner bytes", async () => {
        const f = await fixture();
        const owner = await core.createUploadSession(
          f.user.id,
          "tree",
          bytes.length,
          2,
          f.mirror.folderId!,
        );
        for (const index of [0, 1, 2])
          await core.uploadChunk(
            f.user.id,
            owner.uploadId,
            index,
            bytes.subarray(index * 2, index * 2 + 2),
          );
        const old = await core.completeUpload(f.user.id, owner.uploadId);
        const a = plan(["tree", "tree/sub"], ["tree/sub/data.bin"]);
        const b = plan(["tree", "tree/sub"], ["tree/sub/data.bin"]);
        await Promise.all([runTree(f, a), runTree(f, b)]);
        await verifyTree(f, a);
        await verifyTree(f, b);
        expect(a[0].id).not.toBe(b[0].id);
        expect(new Set([a[0].actualName, b[0].actualName])).toEqual(
          new Set(["tree (1)", "tree (2)"]),
        );
        expect((await files.findOne(f.user.id, old.id)).name).toBe("tree");
        expect(fs.readFileSync(old.storagePath)).toEqual(bytes);
        expect(await used(f)).toBe(18);
      }, 15000);

      it("resumes lost mkdir/session/complete responses and interrupted chunks using the original receipts", async () => {
        const f = await fixture(),
          nodes = plan(["tree", "tree/empty"], ["tree/a.bin", "tree/b.bin"]);
        const top = await folders.createFolder(
          f.link.token,
          f.proof,
          nodes[0].key,
          { parentId: f.mirror.folderId, name: "tree" },
        );
        const fileNodes = nodes.filter((n) => n.kind === "file");
        const first = await start(f, fileNodes[0].key, {
          parentId: top.id,
          filename: "a.bin",
        });
        await uploads.chunk(
          f.link.token,
          f.proof,
          first.uploadId,
          0,
          bytes.subarray(0, 2),
        );
        const second = await start(f, fileNodes[1].key, {
          parentId: top.id,
          filename: "b.bin",
        });
        for (const index of [0, 1, 2])
          await uploads.chunk(
            f.link.token,
            f.proof,
            second.uploadId,
            index,
            bytes.subarray(index * 2, index * 2 + 2),
          );
        const published = await uploads.complete(
          f.link.token,
          f.proof,
          second.uploadId,
        );
        await runTree(f, nodes);
        await verifyTree(f, nodes);
        expect(fileNodes[0].uploadId).toBe(first.uploadId);
        expect(fileNodes[1].id).toBe(published.id);
        expect(await used(f)).toBe(12);
      }, 15000);

      it("reports partial quota failure and resumes without duplicating successful nodes", async () => {
        const f = await fixture(),
          nodes = plan(["tree", "tree/empty"], ["tree/a.bin", "tree/b.bin"]);
        await db
          .getRepository(UserEntity)
          .update(f.user.id, { storageQuota: 6 });
        const result = await runTree(f, nodes);
        expect(result.filter((n) => n.state === "succeeded")).toHaveLength(3);
        expect(result.filter((n) => n.state === "failed")).toMatchObject([
          { code: 403 },
        ]);
        expect(await used(f)).toBe(6);
        const firstId = nodes.find(
          (n) => n.kind === "file" && n.state === "succeeded",
        )!.id;
        await db
          .getRepository(UserEntity)
          .update(f.user.id, { storageQuota: 128 });
        await runTree(f, nodes);
        await verifyTree(f, nodes);
        expect(nodes.some((n) => n.id === firstId)).toBe(true);
        expect(await used(f)).toBe(12);
      }, 15000);

      it("blocks descendants after a directory failure and retries the same keys after recovery", async () => {
        const f = await fixture(),
          nodes = plan(
            ["tree", "tree/child", "tree/child/empty"],
            ["tree/child/data.bin"],
          );
        const original = folders.createFolder.bind(folders);
        jest
          .spyOn(folders, "createFolder")
          .mockImplementation(async (...args) => {
            if (args[3].name === "child")
              throw new Error("synthetic transient database failure");
            return original(...args);
          });
        const result = await runTree(f, nodes);
        expect(result.map((n) => n.state)).toEqual([
          "succeeded",
          "failed",
          "blocked",
          "blocked",
        ]);
        const firstId = nodes[0].id;
        jest.restoreAllMocks();
        await runTree(f, nodes);
        await verifyTree(f, nodes);
        expect(nodes[0].id).toBe(firstId);
        expect(await used(f)).toBe(6);
      }, 15000);

      it.each(["revoke", "move-out", "delete"])(
        "keeps partial success but refuses tree continuation after %s",
        async (mode) => {
          const f = await fixture(),
            nodes = plan(["tree", "tree/empty"], ["tree/a.bin", "tree/b.bin"]);
          await runTree(f, nodes.slice(0, 3));
          const committed = nodes.filter((n) => n.kind === "file" && n.id)[0];
          expect(committed).toBeDefined();
          const topId = nodes[0].id!;
          if (mode === "revoke") await shares.revokeShare(f.user.id, f.link.id);
          if (mode === "move-out") {
            const outside = await files.createFolder(f.user.id, "outside");
            await files.updateFolder(f.user.id, topId, {
              parentId: outside.folderId,
            });
          }
          if (mode === "delete") await files.removeFolder(f.user.id, topId);
          const result = await runTree(f, nodes);
          expect(result[0]).toMatchObject({ state: "failed", code: 404 });
          expect(result.filter((n) => n.state === "blocked")).toHaveLength(3);
          expect(await used(f)).toBe(6);
          expect(
            await db
              .getRepository(UploadSessionEntity)
              .countBy({ userId: f.user.id }),
          ).toBe(1);
        },
        15000,
      );

      it("rejects within-tree directory moves on replay and blocks dependent branches", async () => {
        const f = await fixture(),
          nodes = plan(["tree", "tree/child"], ["tree/child/a.bin"]);
        await runTree(f, nodes);
        const other = await files.createFolder(
          f.user.id,
          "other",
          f.mirror.folderId!,
        );
        await files.updateFolder(f.user.id, nodes[0].id!, {
          parentId: other.folderId,
        });
        const result = await runTree(f, nodes);
        expect(result[0]).toMatchObject({ state: "failed", code: 409 });
        expect(result.slice(1).every((n) => n.state === "blocked")).toBe(true);
        expect(await used(f)).toBe(6);
      });

      it("refuses moved completed files through create replay, status and complete without changing bytes or quota", async () => {
        const f = await fixture(),
          nodes = plan(["tree"], ["tree/a.bin"]);
        await runTree(f, nodes);
        const fileNode = nodes.find((n) => n.kind === "file")!;
        await files.moveFile(f.user.id, fileNode.id!, f.mirror.folderId!);
        await expect(
          start(f, fileNode.key, { parentId: nodes[0].id, filename: "a.bin" }),
        ).rejects.toMatchObject({ status: 409 });
        await expect(
          uploads.status(f.link.token, f.proof, fileNode.uploadId!),
        ).rejects.toMatchObject({ status: 409 });
        await expect(
          uploads.complete(f.link.token, f.proof, fileNode.uploadId!),
        ).rejects.toMatchObject({ status: 409 });
        const stored = await files.findOne(f.user.id, fileNode.id!);
        expect(stored.parentId).toBe(f.mirror.folderId);
        expect(fs.readFileSync(stored.storagePath)).toEqual(bytes);
        expect(await used(f)).toBe(6);
      });

      it("shares the operation budget between file receipts and mkdir, while allowing exact replay at the cap", async () => {
        const f = await fixture(),
          key = randomUUID();
        const folder = await folders.createFolder(f.link.token, f.proof, key, {
          parentId: f.mirror.folderId,
          name: "tree",
        });
        const session = await start(f);
        await db.query(
          `INSERT INTO public_share_operations
          ("shareLinkId","shareRootFolderId","userId",kind,"idempotencyKey","requestSha256","resultUploadSessionId","expiresAt")
          SELECT $1,$2,$3,'upload_session',md5(g::text)::uuid,$4,$5,clock_timestamp()+interval '1 day'
          FROM generate_series(1,998) g`,
          [
            f.link.id,
            f.mirror.folderId,
            f.user.id,
            "a".repeat(64),
            (
              await db
                .getRepository(UploadSessionEntity)
                .findOneByOrFail({ uploadId: session.uploadId })
            ).id,
          ],
        );
        await expect(
          folders.createFolder(f.link.token, f.proof, randomUUID(), {
            parentId: folder.id,
            name: "over",
          }),
        ).rejects.toMatchObject({ status: 429 });
        await expect(start(f)).rejects.toMatchObject({ status: 429 });
        expect(
          await folders.createFolder(f.link.token, f.proof, key, {
            parentId: f.mirror.folderId,
            name: "tree",
          }),
        ).toEqual(folder);
        expect(
          await db.getRepository(FolderEntity).countBy({ parentId: folder.id }),
        ).toBe(0);
      });

      it("reports a partial chunk failure accurately and resumes missing chunks with the same session", async () => {
        const f = await fixture(),
          nodes = plan(["tree"], ["tree/a.bin", "tree/b.bin"]);
        let failedOnce = false;
        const original = uploads.chunk.bind(uploads);
        const spy = jest
          .spyOn(uploads, "chunk")
          .mockImplementation(async (...args) => {
            if (args[3] === 1 && !failedOnce) {
              failedOnce = true;
              throw new ServiceUnavailableException(
                "Synthetic storage failure",
              );
            }
            return original(...args);
          });
        const result = await runTree(f, nodes);
        expect(result.filter((n) => n.state === "failed")).toMatchObject([
          { code: 503 },
        ]);
        expect(result.filter((n) => n.state === "succeeded")).toHaveLength(2);
        const interrupted = nodes.find((n) => n.state === "failed")!;
        expect(
          (await uploads.status(f.link.token, f.proof, interrupted.uploadId!))
            .chunks,
        ).toHaveLength(1);
        const sessionId = interrupted.uploadId;
        spy.mockRestore();
        await runTree(f, nodes);
        await verifyTree(f, nodes);
        expect(interrupted.uploadId).toBe(sessionId);
        expect(await used(f)).toBe(12);
      }, 15000);

      it("applies the existing per-token request budget to directory operations without partial extra writes", async () => {
        const f = await fixture();
        for (let i = 0; i < 30; i++)
          await json(
            f,
            "/folders",
            { parentId: f.mirror.folderId, name: `node-${i}` },
            randomUUID(),
          );
        const result = await request(app.getHttpServer())
          .post(`/api/v1/sharing/public/${f.link.token}/folders`)
          .set("X-Forwarded-For", `198.51.100.${f.user.id}`)
          .set("X-Forwarded-Proto", "https")
          .set("X-Share-Upload-Proof", f.proof)
          .set("Idempotency-Key", randomUUID())
          .send({ parentId: f.mirror.folderId, name: "over-budget" })
          .expect(429);
        expect(Number(result.headers["retry-after"])).toBeGreaterThan(0);
        expect(
          await db.getRepository(FolderEntity).countBy({ userId: f.user.id }),
        ).toBe(31);
      });

      it("serializes concurrent mixed creates at the shared operation cap", async () => {
        const f = await fixture(),
          session = await start(f);
        await db.query(
          `INSERT INTO public_share_operations
          ("shareLinkId","shareRootFolderId","userId",kind,"idempotencyKey","requestSha256","resultUploadSessionId","expiresAt")
          SELECT $1,$2,$3,'upload_session',md5(g::text)::uuid,$4,$5,clock_timestamp()+interval '1 day'
          FROM generate_series(1,998) g`,
          [
            f.link.id,
            f.mirror.folderId,
            f.user.id,
            "a".repeat(64),
            (
              await db
                .getRepository(UploadSessionEntity)
                .findOneByOrFail({ uploadId: session.uploadId })
            ).id,
          ],
        );
        const results = await Promise.allSettled([
          start(f),
          folders.createFolder(f.link.token, f.proof, randomUUID(), {
            parentId: f.mirror.folderId,
            name: "last-slot",
          }),
        ]);
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        expect(results.filter((r) => r.status === "rejected")).toMatchObject([
          { reason: { status: 429 } },
        ]);
        expect(
          (
            await db.query(
              `SELECT count(*)::int AS count FROM public_share_operations WHERE "shareLinkId"=$1`,
              [f.link.id],
            )
          )[0].count,
        ).toBe(1000);
      });

      it("refuses a proof aged beyond five minutes at publication and resumes with a renewed proof", async () => {
        const f = await fixture(),
          session = await staged(f),
          barrier = pause(session.uploadId);
        const completion = uploads
          .complete(f.link.token, f.proof, session.uploadId)
          .catch((error) => error);
        try {
          await barrier.entered();
          const clock = jest
            .spyOn(Date, "now")
            .mockReturnValue(Date.now() + 6 * 60_000);
          barrier.resume();
          expect(await bounded(completion)).toMatchObject({ status: 403 });
          clock.mockRestore();
          barrier.restore();
          expect(await used(f)).toBe(0);
          f.proof = (await folders.authorize(f.link.token)).proof;
          expect(
            (await uploads.status(f.link.token, f.proof, session.uploadId))
              .chunks,
          ).toHaveLength(3);
          const file = await uploads.complete(
            f.link.token,
            f.proof,
            session.uploadId,
          );
          expect(file.checksum).toBe(sha);
          expect(await used(f)).toBe(6);
          expect(
            await db
              .getRepository(FileEntity)
              .countBy({ uploadId: session.uploadId }),
          ).toBe(1);
        } finally {
          barrier.resume();
          await completion;
          barrier.restore();
        }
      });

      it.each([
        "../escape",
        "/absolute",
        "C:\\absolute",
        "\\\\host\\share",
        ".",
        "..",
        "a/b",
        "a\\b",
        "",
        "nul\0",
        "control\u001f",
        "control\u0085",
        "x".repeat(256),
      ])(
        "rejects path-like/invalid single names at both write boundaries: %j",
        async (invalid) => {
          const f = await fixture();
          await expect(
            folders.createFolder(f.link.token, f.proof, randomUUID(), {
              parentId: f.mirror.folderId,
              name: invalid,
            }),
          ).rejects.toMatchObject({ status: 400 });
          await expect(
            start(f, randomUUID(), { filename: invalid }),
          ).rejects.toMatchObject({ status: 400 });
          expect(
            await db.getRepository(FolderEntity).countBy({ userId: f.user.id }),
          ).toBe(1);
          expect(
            await db
              .getRepository(UploadSessionEntity)
              .countBy({ userId: f.user.id }),
          ).toBe(0);
        },
      );
    });

    it("keeps public targets immutable while migrated FK deletion invalidates orphan sessions", async () => {
      const f = await fixture(),
        session = await start(f);
      await files.removeFolder(f.user.id, f.mirror.folderId!);
      const generation = (await files.getTrash(f.user.id)).folders.find(folder => folder.id === f.mirror.folderId)!.trashGeneration;
      const migration = new PublicUploadParentInvalidation1746825230000();
      await db.transaction((manager) => migration.down(manager.queryRunner!));
      try {
        await expect(
          files.deleteFolderPermanently(f.user.id, f.mirror.folderId!, generation),
        ).rejects.toThrow("immutable");
      } finally {
        await db.transaction((manager) => migration.up(manager.queryRunner!));
      }
      const outside = await files.createFolder(f.user.id, "outside");
      await expect(
        db.query(
          `UPDATE upload_sessions SET "parentId"=NULL WHERE "uploadId"=$1`,
          [session.uploadId],
        ),
      ).rejects.toThrow("immutable");
      await expect(
        db.query(
          `UPDATE upload_sessions SET "parentId"=$2 WHERE "uploadId"=$1`,
          [session.uploadId, outside.folderId],
        ),
      ).rejects.toThrow("immutable");
      await files.deleteFolderPermanently(f.user.id, f.mirror.folderId!, generation);
      const orphan = await db
        .getRepository(UploadSessionEntity)
        .findOneByOrFail({ uploadId: session.uploadId });
      expect(orphan).toMatchObject({
        origin: "public",
        parentId: null,
        shareLinkId: null,
        shareRootFolderId: null,
      });
      await expect(
        core.completeUpload(f.user.id, session.uploadId),
      ).rejects.toMatchObject({ status: 404 });
      await db
        .getRepository(UploadSessionEntity)
        .update(orphan.id, { expiresAt: new Date(0) });
      await core.cleanupExpiredSessions();
      expect((await core.getUploadLimits(f.user.id)).quotaRemainingBytes).toBe(
        128,
      );
    });

    it("keeps public receipts, chunks and authorization on legacy storage across owner SSD activation", async () => {
      const f = await fixture();
      const key = randomUUID();
      const prior = await start(f, key);
      const ssd = app.get(SsdUploadsService);
      const enabled = ssd.enabled;
      Object.assign(ssd, { enabled: true });
      try {
        expect((await start(f, key)).uploadId).toBe(prior.uploadId);
        const next = await staged(f, { filename: "next.bin", expectedSha256: undefined });
        for (const { uploadId } of [prior, next]) {
          const { session } = await uploads.admit(f.link.token, f.proof, uploadId);
          expect(session).toMatchObject({
            workspaceId: LEGACY_UPLOAD_WORKSPACE_ID,
            origin: "public",
            shareLinkId: f.link.id,
          });
          await expect(core.getUploadSession(f.user.id, uploadId)).rejects.toMatchObject({ status: 404 });
        }
        await uploads.chunk(f.link.token, f.proof, prior.uploadId, 0, bytes.subarray(0, 2));
        expect((await uploads.status(f.link.token, f.proof, prior.uploadId)).chunks).toHaveLength(1);
        const file = await uploads.complete(f.link.token, f.proof, next.uploadId);
        expect(file.checksum).toBe(sha);
        expect((await uploads.complete(f.link.token, f.proof, next.uploadId)).id).toBe(file.id);
        await db.getRepository(ShareLinkEntity).update(f.link.id, { isActive: false });
        await expect(uploads.admit(f.link.token, f.proof, prior.uploadId)).rejects.toThrow();
        await expect(uploads.complete(f.link.token, f.proof, next.uploadId)).rejects.toThrow();
        const sessions = db.getRepository(UploadSessionEntity);
        const abandoned = await sessions.findOneByOrFail({ uploadId: prior.uploadId });
        expect(fs.existsSync(abandoned.tempPath)).toBe(true);
        await sessions.update(abandoned.id, { expiresAt: new Date(0) });
        await core.cleanupExpiredSessions();
        expect(await sessions.findOneBy({ id: abandoned.id })).toBeNull();
        expect(fs.existsSync(abandoned.tempPath)).toBe(false);
        expect(await used(f)).toBe(bytes.length);
      } finally {
        Object.assign(ssd, { enabled });
      }
    });

    crossVolume("public SSD on separate Linux filesystems", () => {
      it("accepts four parallel owner HTTP ingress requests under one flock and publishes one verified file", async () => {
        const f = await fixture();
        const ssd = app.get(SsdUploadsService);
        const enabled = ssd.enabled;
        const server = app.getHttpServer();
        const fresh = await db.getRepository(UserEntity).findOneByOrFail({ id: f.user.id });
        const jwt = app.get(JwtService).sign({ sub: fresh.id, email: fresh.email, sv: fresh.sessionVersion, tokenUse: "access" }, { expiresIn: 60 });
        const headers = { Authorization: `Bearer ${jwt}`, "X-Forwarded-Proto": "https" };
        const base = "/api/v1/uploads/session";
        expect(fs.statSync(ssdRoot).dev).not.toBe(fs.statSync(root).dev);
        jest.spyOn(app.get(StorageService), "getPreparedSsdRoot").mockReturnValue(ssdRoot);
        Object.assign(ssd, { enabled: true });
        const allAdmitted = gate();
        const acquire = ssd.acquireIngress.bind(ssd);
        let acquired = 0;
        try {
          const limits = await request(server).get("/api/v1/uploads/limits").set(headers).expect(200);
          expect(limits.body.ssdChunkConcurrency).toBe(4);
          const created = await request(server).post(base).set(headers).send({
            filename: "owner-parallel.bin", totalSize: bytes.length, chunkSize: 2, expectedSha256: sha,
          }).expect(201);
          const uploadId = created.body.uploadId;
          const spy = jest.spyOn(ssd, "acquireIngress").mockImplementation(async (...args) => {
            const capability = await acquire(...args);
            if (++acquired === 4) allAdmitted.release();
            try { await bounded(allAdmitted.promise); return capability; }
            catch (error) { capability.release(); throw error; }
          });
          try {
            await Promise.all([2, 0, 1, 0].map(index => request(server)
              .post(`${base}/${uploadId}/chunk`).set(headers)
              .field("chunkIndex", index)
              .attach("chunk", bytes.subarray(index * 2, index * 2 + 2), "chunk")
              .expect(200)));
          } finally { allAdmitted.release(); spy.mockRestore(); }
          expect(acquired).toBe(4);
          const status = await request(server).get(`${base}/${uploadId}`).set(headers).expect(200);
          expect(status.body.chunks).toHaveLength(3);
          expect(status.body.uploadedSize).toBe(bytes.length);
          const file = (await request(server).post(`${base}/${uploadId}/complete`).set(headers).expect(200)).body;
          expect(file.checksum).toBe(sha);
          expect((await request(server).post(`${base}/${uploadId}/complete`).set(headers).expect(200)).body.id).toBe(file.id);
          const stored = await db.getRepository(FileEntity).findBy({ uploadId });
          expect(stored).toHaveLength(1);
          expect(fs.readFileSync(stored[0].storagePath)).toEqual(bytes);
          expect(fs.readdirSync(path.join(ssdRoot, "multipart-ingress"))).toEqual([]);
          expect(await used(f)).toBe(bytes.length);
        } finally { Object.assign(ssd, { enabled }); }
      }, 15000);


      it("stages public HTTP chunks on SSD, publishes once on the main volume and denies revoked links", async () => {
        const f = await fixture();
        const ssd = app.get(SsdUploadsService);
        const enabled = ssd.enabled;
        const server = app.getHttpServer();
        const headers = {
          "X-Forwarded-For": `198.51.100.${f.user.id}`,
          "X-Forwarded-Proto": "https",
          "X-Share-Upload-Proof": f.proof,
        };
        const create = (key: string) => request(server)
          .post(http(f)).set(headers).set("Idempotency-Key", key)
          .send({
            parentId: f.mirror.folderId,
            filename: "public-ssd.bin",
            totalSize: bytes.length,
            chunkSize: 2,
            expectedSha256: sha,
          });
        const chunk = (id: string, index: number) => request(server)
          .post(http(f, `/${id}/chunk`)).set(headers)
          .field("chunkIndex", index)
          .attach("chunk", bytes.subarray(index * 2, index * 2 + 2), "chunk");
        const complete = (id: string) => request(server)
          .post(http(f, `/${id}/complete`)).set(headers);

        // Replace only mount enrollment. Native path validation, locking,
        // multipart writes, journal and publication use their real boundaries.
        expect(fs.statSync(ssdRoot).dev).not.toBe(fs.statSync(root).dev);
        jest.spyOn(app.get(StorageService), "getPreparedSsdRoot").mockReturnValue(ssdRoot);
        Object.assign(ssd, { enabled: true });
        try {
          const key = randomUUID();
          const { uploadId } = (await create(key).expect(201)).body;
          expect((await create(key).expect(201)).body.uploadId).toBe(uploadId);
          const concurrent = (await create(randomUUID()).expect(201)).body;
          expect(concurrent.filename).toBe("public-ssd (1).bin");
          await uploads.abort(f.link.token, f.proof, concurrent.uploadId);
          const session = await db.getRepository(UploadSessionEntity).findOneByOrFail({ uploadId });
          expect(session).toMatchObject({
            workspaceId: SSD_UPLOAD_WORKSPACE_ID,
            tempPath: path.join(ssdRoot, uploadId),
            origin: "public",
            shareLinkId: f.link.id,
            shareRootFolderId: f.mirror.folderId,
            parentId: f.mirror.folderId,
          });
          await expect(core.getUploadSession(f.user.id, uploadId)).rejects.toMatchObject({ status: 404 });
          for (const index of [2, 0, 0, 1]) {
            await chunk(uploadId, index).expect(200);
            expect(fs.readFileSync(path.join(session.tempPath, String(index))))
              .toEqual(bytes.subarray(2 * index, 2 * index + 2));
          }
          expect(fs.readdirSync(path.join(ssdRoot, "multipart-ingress"))).toEqual([]);
          expect(fs.existsSync(path.join(root, ".tmp", uploadId))).toBe(false);
          const status = await request(server).get(http(f, `/${uploadId}`)).set(headers).expect(200);
          expect(status.body.chunks).toHaveLength(3);
          expect(JSON.stringify(status.body)).not.toMatch(/tempPath|workspaceId|userId|shareLinkId/);
          const file = (await complete(uploadId).expect(200)).body;
          expect(file).toMatchObject({ parentId: f.mirror.folderId, checksum: sha });
          expect((await complete(uploadId).expect(200)).body.id).toBe(file.id);
          expect((await create(key).expect(201)).body.uploadId).toBe(uploadId);
          const rows = await db.getRepository(FileEntity).findBy({ uploadId });
          expect(rows).toHaveLength(1);
          const [stored] = rows;
          expect(stored.id).toBe(file.id);
          expect(fs.statSync(stored.storagePath).dev).toBe(fs.statSync(root).dev);
          expect(fs.readFileSync(stored.storagePath)).toEqual(bytes);
          expect(await db.query(
            'SELECT state,"cleanupState" FROM ssd_finalization_operations WHERE "uploadId"=$1', [uploadId],
          )).toEqual([{ state: "committed", cleanupState: "cleaned" }]);

          const bad = await staged(f, { filename: "bad.bin", expectedSha256: "0".repeat(64) });
          await complete(bad.uploadId).expect(400);
          expect(await db.query(
            'SELECT id FROM ssd_finalization_operations WHERE "uploadId"=$1', [bad.uploadId],
          )).toEqual([]);
          await uploads.abort(f.link.token, f.proof, bad.uploadId);
          const pending = (await create(randomUUID()).expect(201)).body.uploadId;
          await chunk(pending, 0).expect(200);
          await db.getRepository(ShareLinkEntity).update(f.link.id, { isActive: false });
          await chunk(pending, 1).expect(404);
          await complete(pending).expect(404);
          await complete(uploadId).expect(404);
          await create(key).expect(404);
          expect(fs.existsSync(path.join(ssdRoot, pending, "1"))).toBe(false);
          expect(await db.getRepository(FileEntity).countBy({ uploadId: pending })).toBe(0);
          expect(await used(f)).toBe(bytes.length);
        } finally {
          Object.assign(ssd, { enabled });
        }
      }, 15000);

      it("requires renewed authorization after revocation between HDD rename and database commit", async () => {
        const f = await fixture();
        const ssd = app.get(SsdUploadsService);
        const enabled = ssd.enabled;
        jest.spyOn(app.get(StorageService), "getPreparedSsdRoot").mockReturnValue(ssdRoot);
        Object.assign(ssd, { enabled: true });
        try {
          const { uploadId } = await staged(f);
          const links = db.getRepository(ShareLinkEntity);
          const prototype = PostgresSsdFinalizationStore.prototype;
          const commit = prototype.commit;
          jest.spyOn(prototype, "commit").mockImplementationOnce(async function (
            this: PostgresSsdFinalizationStore, operationId: string,
          ) {
            await links.update(f.link.id, { isActive: false });
            return commit.call(this, operationId);
          });
          await expect(uploads.complete(f.link.token, f.proof, uploadId)).rejects.toMatchObject({ status: 404 });
          const [operation] = await db.query(
            'SELECT id,state,"cleanupState" FROM ssd_finalization_operations WHERE "uploadId"=$1', [uploadId],
          );
          expect(operation).toMatchObject({ state: "published", cleanupState: "pending" });
          await expect(new PostgresSsdFinalizationStore(db, "ssd").commit(operation.id))
            .rejects.toMatchObject({ status: 404 });
          expect(await db.getRepository(FileEntity).countBy({ uploadId })).toBe(0);
          expect(await used(f)).toBe(0);
          expect(fs.readFileSync(path.join(ssdRoot, uploadId, "0"))).toEqual(bytes.subarray(0, 2));

          await links.update(f.link.id, { isActive: true });
          const { proof } = await folders.authorize(f.link.token);
          const file = await uploads.complete(f.link.token, proof, uploadId);
          expect(file.checksum).toBe(sha);
          expect((await uploads.complete(f.link.token, proof, uploadId)).id).toBe(file.id);
          expect(await used(f)).toBe(bytes.length);
          expect(await db.query(
            'SELECT id,state,"cleanupState" FROM ssd_finalization_operations WHERE "uploadId"=$1', [uploadId],
          )).toEqual([{ id: operation.id, state: "committed", cleanupState: "cleaned" }]);
        } finally {
          Object.assign(ssd, { enabled });
        }
      }, 15000);

      it("only discards a partial assembly matching the verified source prefix after link expiry", async () => {
        const f = await fixture();
        const ssd = app.get(SsdUploadsService);
        const enabled = ssd.enabled;
        jest.spyOn(app.get(StorageService), "getPreparedSsdRoot").mockReturnValue(ssdRoot);
        Object.assign(ssd, { enabled: true });
        try {
          const { uploadId } = await staged(f);
          jest.spyOn(PostgresSsdFinalizationStore.prototype, "transition")
            .mockRejectedValueOnce(new Error("Assembly interrupted"));
          await expect(uploads.complete(f.link.token, f.proof, uploadId)).rejects.toThrow("Assembly interrupted");
          const journal = async () => (await db.query(
            `SELECT state,"cleanupState",binding->>'temporaryPath' AS target
             FROM ssd_finalization_operations WHERE "uploadId"=$1`, [uploadId],
          ))[0];
          const operation = await journal();
          expect(operation.state).toBe("assembling");
          const target = operation.target as string;
          const prefix = bytes.subarray(0, 3);
          fs.truncateSync(target, prefix.length);
          // A live share is resumable. An unrelated cleanup pass cannot cancel it.
          await ssd.cleanupExpiredSessions();
          expect(await journal()).toEqual(operation);
          expect(fs.readFileSync(target)).toEqual(prefix);

          await db.getRepository(ShareLinkEntity).update(f.link.id, { expiresAt: new Date(0) });
          fs.writeFileSync(target, Buffer.alloc(prefix.length, 1));
          await ssd.cleanupExpiredSessions();
          expect(await journal()).toEqual(operation);
          expect(fs.existsSync(path.join(ssdRoot, uploadId, "0"))).toBe(true);
          fs.writeFileSync(target, prefix);
          const removal = jest.spyOn(IsolatedSsdFinalizationFilesystem.prototype, "removeCancelledTarget")
            .mockImplementationOnce(() => { throw new Error("Interrupted after cancellation checkpoint"); });
          await ssd.cleanupExpiredSessions();
          removal.mockRestore();
          expect(await journal()).toMatchObject({ state: "cancelling", cleanupState: "pending" });
          fs.truncateSync(target, 1);
          await ssd.cleanupExpiredSessions();
          expect(fs.readFileSync(target)).toEqual(prefix.subarray(0, 1));
          expect(await journal()).toMatchObject({ state: "cancelling", cleanupState: "pending" });
          fs.writeFileSync(target, prefix);
          await ssd.cleanupExpiredSessions();
          expect(await journal()).toMatchObject({ state: "cancelled", cleanupState: "cleaned" });
          expect(fs.existsSync(target)).toBe(false);
          expect(await used(f)).toBe(0);
        } finally {
          Object.assign(ssd, { enabled });
        }
      }, 15000);

      it.each(["revoked", "interrupted cleanup", "corrupt HDD target", "corrupt last chunk"] as const)(
        "cancels a revoked public SSD publication without consuming quota or the next journal slot (%s)",
        async (scenario) => {
          const f = await fixture();
          const ssd = app.get(SsdUploadsService);
          const enabled = ssd.enabled;
          jest.spyOn(app.get(StorageService), "getPreparedSsdRoot").mockReturnValue(ssdRoot);
          Object.assign(ssd, { enabled: true });
          try {
            const { uploadId } = await staged(f);
            const links = db.getRepository(ShareLinkEntity);
            const prototype = PostgresSsdFinalizationStore.prototype;
            const commit = prototype.commit;
            jest.spyOn(prototype, "commit").mockImplementationOnce(async function (
              this: PostgresSsdFinalizationStore, operationId: string,
            ) {
              await links.update(f.link.id, { isActive: false });
              return commit.call(this, operationId);
            });
            await expect(uploads.complete(f.link.token, f.proof, uploadId)).rejects.toMatchObject({ status: 404 });
            const journal = async () => (await db.query(
              `SELECT state, "cleanupState", "fileId", binding->>'storagePath' AS target
               FROM ssd_finalization_operations WHERE "uploadId"=$1`, [uploadId],
            ))[0];
            const operation = await journal();
            expect(operation).toMatchObject({ state: "published", cleanupState: "pending", fileId: null });
            const target = operation.target as string;
            const chunks = [0, 1, 2].map(index => path.join(ssdRoot, uploadId, String(index)));
            expect(fs.readFileSync(target)).toEqual(bytes);
            const reserved = async () => (await readStorageCommitments(db.manager, f.user.id)).uploadBytes;
            expect(await reserved()).toBe(BigInt(bytes.length));

            const interruptCleanup = async () => {
              const remove = jest.spyOn(IsolatedSsdFinalizationFilesystem.prototype, "removeChunk")
                .mockImplementationOnce(() => { throw new Error("Interrupted after target removal"); });
              await ssd.cleanupExpiredSessions();
              expect(remove).toHaveBeenCalledTimes(1);
              remove.mockRestore();
              expect(fs.existsSync(target)).toBe(false);
              expect(chunks.every(part => fs.existsSync(part))).toBe(true);
              expect(await journal()).toMatchObject({ state: "cancelling", cleanupState: "pending" });
              expect(await reserved()).toBe(BigInt(bytes.length));
              await links.update(f.link.id, { isActive: true });
              const { proof } = await folders.authorize(f.link.token);
              await expect(uploads.complete(f.link.token, proof, uploadId)).rejects.toMatchObject({ status: 409 });
            };
            const checkCorruption = async (damaged: string) => {
              const original = fs.readFileSync(damaged);
              const corrupt = Buffer.from(original);
              corrupt[0] ^= 0xff;
              fs.writeFileSync(damaged, corrupt);
              try {
                await ssd.cleanupExpiredSessions();
                expect(await journal()).toEqual(operation);
                expect(fs.readFileSync(damaged)).toEqual(corrupt);
                expect(fs.existsSync(target)).toBe(true);
                expect(chunks.every(part => fs.existsSync(part))).toBe(true);
                expect(await reserved()).toBe(BigInt(bytes.length));
              } finally {
                fs.writeFileSync(damaged, original);
              }
            };
            if (scenario === "interrupted cleanup") await interruptCleanup();
            if (scenario === "corrupt HDD target") await checkCorruption(target);
            if (scenario === "corrupt last chunk") await checkCorruption(chunks[2]);

            await ssd.cleanupExpiredSessions();
            expect(await journal()).toMatchObject({ state: "cancelled", cleanupState: "cleaned", fileId: null });
            const session = await db.getRepository(UploadSessionEntity).findOneByOrFail({ uploadId });
            expect(session.status).toBe("aborted");
            expect(await db.query('SELECT 1 FROM upload_chunks WHERE "sessionId"=$1', [session.id])).toEqual([]);
            expect(await db.getRepository(FileEntity).countBy({ uploadId })).toBe(0);
            expect(await used(f)).toBe(0);
            expect(await reserved()).toBe(0n);
            expect(fs.existsSync(target)).toBe(false);
            expect(chunks.some(part => fs.existsSync(part))).toBe(false);

            const next = await fixture();
            const later = await staged(next);
            const file = await uploads.complete(next.link.token, next.proof, later.uploadId);
            expect(file.checksum).toBe(sha);
            expect(await used(next)).toBe(bytes.length);
          } finally {
            Object.assign(ssd, { enabled });
          }
        }, 15000,
      );

      it("finishes SSD cleanup if the link is revoked immediately after commit", async () => {
        const f = await fixture();
        const ssd = app.get(SsdUploadsService);
        const enabled = ssd.enabled;
        jest.spyOn(app.get(StorageService), "getPreparedSsdRoot").mockReturnValue(ssdRoot);
        Object.assign(ssd, { enabled: true });
        try {
          const { uploadId } = await staged(f);
          const prototype = PostgresSsdFinalizationStore.prototype;
          const commit = prototype.commit;
          jest.spyOn(prototype, "commit").mockImplementationOnce(async function (
            this: PostgresSsdFinalizationStore, operationId: string,
          ) {
            const file = await commit.call(this, operationId);
            await db.getRepository(ShareLinkEntity).update(f.link.id, { isActive: false });
            return file;
          });
          expect((await uploads.complete(f.link.token, f.proof, uploadId)).checksum).toBe(sha);
          expect(await db.query(
            'SELECT state,"cleanupState" FROM ssd_finalization_operations WHERE "uploadId"=$1', [uploadId],
          )).toEqual([{ state: "committed", cleanupState: "cleaned" }]);
          expect(fs.existsSync(path.join(ssdRoot, uploadId, "0"))).toBe(false);
          await expect(uploads.complete(f.link.token, f.proof, uploadId)).rejects.toMatchObject({ status: 404 });
          expect(await used(f)).toBe(bytes.length);
        } finally {
          Object.assign(ssd, { enabled });
        }
      }, 15000);
    });

    it("serves all public HTTP operations without a JWT, with bounded disk multipart and safe projections", async () => {
      const f = await fixture();
      const create = await request(app.getHttpServer())
        .post(http(f))
        .set("X-Forwarded-Proto", "https")
        .set("X-Share-Upload-Proof", f.proof)
        .set("Idempotency-Key", randomUUID())
        .send({
          parentId: f.mirror.folderId,
          filename: "data.bin",
          totalSize: 6,
          chunkSize: 2,
          expectedSha256: sha,
        })
        .expect(201);
      const session = create.body;
      for (const index of [0, 2, 1, 1])
        await request(app.getHttpServer())
          .post(http(f, `/${session.uploadId}/chunk`))
          .set("X-Forwarded-Proto", "https")
          .set("X-Share-Upload-Proof", f.proof)
          .field("chunkIndex", index)
          .attach("chunk", bytes.subarray(index * 2, index * 2 + 2), "chunk")
          .expect(200);
      const status = await request(app.getHttpServer())
        .get(http(f, `/${session.uploadId}`))
        .set("X-Forwarded-Proto", "https")
        .set("X-Share-Upload-Proof", f.proof)
        .expect(200);
      expect(status.body.chunks).toHaveLength(3);
      const complete = await request(app.getHttpServer())
        .post(http(f, `/${session.uploadId}/complete`))
        .set("X-Forwarded-Proto", "https")
        .set("X-Share-Upload-Proof", f.proof)
        .expect(200);
      expect(complete.body.checksum).toBe(sha);
      expect(complete.headers["cache-control"]).toBe("no-store");
      for (const body of [session, status.body, complete.body]) {
        const keys = JSON.stringify(body);
        expect(keys).not.toMatch(
          /tempPath|storagePath|workspaceId|userId|shareLinkId|relativeObjectKey/,
        );
      }
      const stored = await db
        .getRepository(FileEntity)
        .findOneByOrFail({ id: complete.body.id });
      expect(fs.readFileSync(stored.storagePath)).toEqual(bytes);
      const download = await request(app.getHttpServer())
        .post(`/api/v1/sharing/public/${f.link.token}/download`)
        .send({ fileId: stored.id })
        .buffer(true)
        .parse((response, done) => {
          const parts: Buffer[] = [];
          response.on("data", (chunk) => parts.push(Buffer.from(chunk)));
          response.on("end", () => done(null, Buffer.concat(parts)));
        })
        .expect(200);
      expect(createHash("sha256").update(download.body).digest("hex")).toBe(
        sha,
      );
      expect(await used(f)).toBe(6);
      expect(
        (await uploads.complete(f.link.token, f.proof, session.uploadId)).id,
      ).toBe(stored.id);
      const cancelled = await start(f);
      for (let i = 0; i < 2; i++)
        await request(app.getHttpServer())
          .delete(http(f, `/${cancelled.uploadId}`))
          .set("X-Forwarded-Proto", "https")
          .set("X-Share-Upload-Proof", f.proof)
          .expect(200);
      expect((await core.getUploadLimits(f.user.id)).quotaRemainingBytes).toBe(
        122,
      );
      expect(
        fs.readdirSync(path.join(root, ".tmp", "multipart-ingress")),
      ).toHaveLength(0);
    }, 15000);

    it("requires HTTPS/proof before multipart, rejects client owner/storage fields and conceals internal errors", async () => {
      const f = await fixture(),
        session = await start(f);
      const before = fs.readdirSync(
        path.join(root, ".tmp", "multipart-ingress"),
      );
      await request(app.getHttpServer())
        .post(http(f, `/${session.uploadId}/chunk`))
        .set("X-Forwarded-Proto", "https")
        .attach("chunk", bytes, "bad")
        .expect(403);
      await request(app.getHttpServer())
        .post(http(f, `/${session.uploadId}/chunk`))
        .set("X-Share-Upload-Proof", f.proof)
        .attach("chunk", bytes, "bad")
        .expect(403);
      expect(
        fs.readdirSync(path.join(root, ".tmp", "multipart-ingress")),
      ).toEqual(before);
      await request(app.getHttpServer())
        .post(http(f))
        .set("X-Forwarded-Proto", "https")
        .set("X-Share-Upload-Proof", f.proof)
        .set("Idempotency-Key", randomUUID())
        .send({
          parentId: f.mirror.folderId,
          filename: "x",
          totalSize: 1,
          chunkSize: 1,
          userId: 99,
          workspaceId: "forged",
        })
        .expect(400);
      jest
        .spyOn(uploads, "status")
        .mockRejectedValue(new Error("/private/secret owner=1"));
      const failure = await request(app.getHttpServer())
        .get(http(f, `/${session.uploadId}`))
        .set("X-Forwarded-Proto", "https")
        .set("X-Share-Upload-Proof", f.proof)
        .expect(500);
      expect(JSON.stringify(failure.body)).not.toMatch(
        /private|secret|owner|stack|token/,
      );
    });

    it("keeps authenticated public chunks outside ordinary request budgets while retaining bounded upload admission", async () => {
      const f = await fixture();
      const content = Buffer.alloc(121, 42);
      const session = await start(f, randomUUID(), {
        totalSize: content.length,
        chunkSize: 1,
        expectedSha256: undefined,
      });
      const limits = app.get(UploadRateLimitService);
      let now = limits.now();
      jest.spyOn(limits, "now").mockImplementation(() => now);
      for (let index = 0; index < content.length; index++) {
        now += 100;
        await request(app.getHttpServer())
          .post(http(f, `/${session.uploadId}/chunk`))
          .set("X-Forwarded-Proto", "https")
          .set("X-Share-Upload-Proof", f.proof)
          .field("chunkIndex", index)
          .attach("chunk", content.subarray(index, index + 1), "chunk")
          .expect(200);
      }
      expect(
        (await uploads.status(f.link.token, f.proof, session.uploadId)).chunks,
      ).toHaveLength(121);
      expect(limits.counts().active).toBe(0);
      await uploads.abort(f.link.token, f.proof, session.uploadId);
    }, 15000);

    it("preserves public creation receipt and reservation when preparing the workspace fails, then repairs on retry", async () => {
      const f = await fixture(),
        key = randomUUID();
      const filesystem = (core as any).workspaceResolver.filesystem();
      const mkdir = jest
        .spyOn(filesystem, "mkdir")
        .mockImplementationOnce(() => {
          throw new Error("Injected workspace preparation failure");
        });
      await expect(start(f, key)).rejects.toMatchObject({ status: 400 });
      mkdir.mockRestore();
      const [pending] = await db
        .getRepository(UploadSessionEntity)
        .findBy({ userId: f.user.id });
      expect(pending).toBeDefined();
      expect((await core.getUploadLimits(f.user.id)).quotaRemainingBytes).toBe(
        122,
      );
      expect((await start(f, key)).uploadId).toBe(pending.uploadId);
      await uploads.abort(f.link.token, f.proof, pending.uploadId);
      expect((await core.getUploadLimits(f.user.id)).quotaRemainingBytes).toBe(
        128,
      );
    });

    it("serializes competing reservations against the same owner quota", async () => {
      const f = await fixture();
      await db.getRepository(UserEntity).update(f.user.id, { storageQuota: 6 });
      const results = await Promise.allSettled([start(f), start(f)]);
      expect(
        results.filter((result) => result.status === "fulfilled"),
      ).toHaveLength(1);
      expect(
        results.filter((result) => result.status === "rejected"),
      ).toHaveLength(1);
      expect((await core.getUploadLimits(f.user.id)).quotaRemainingBytes).toBe(
        0,
      );
      const session = (
        results.find(
          (result) => result.status === "fulfilled",
        ) as PromiseFulfilledResult<any>
      ).value;
      await uploads.abort(f.link.token, f.proof, session.uploadId);
      expect((await core.getUploadLimits(f.user.id)).quotaRemainingBytes).toBe(
        6,
      );
    });

    it("follows the shared root identity but refuses a deleted ancestor above that root", async () => {
      const f = await fixture();
      const ancestor = await files.createFolder(f.user.id, "ancestor");
      await files.updateFolder(f.user.id, f.mirror.folderId!, {
        parentId: ancestor.folderId,
      });
      const session = await start(f);
      await files.removeFolder(f.user.id, ancestor.folderId!);
      await expect(
        uploads.status(f.link.token, f.proof, session.uploadId),
      ).rejects.toMatchObject({ status: 404 });
      await files.restoreFolder(f.user.id, ancestor.folderId!);
      await uploads.abort(f.link.token, f.proof, session.uploadId);
    });

    it("releases assembly admission when acquiring a database connection fails", async () => {
      const f = await fixture(),
        session = await staged(f);
      const createRunner = db.createQueryRunner.bind(db);
      const spy = jest
        .spyOn(db, "createQueryRunner")
        .mockImplementationOnce((mode) => {
          const runner = createRunner(mode);
          jest
            .spyOn(runner, "connect")
            .mockRejectedValueOnce(new Error("Injected connection failure"));
          return runner;
        });
      await expect(
        uploads.complete(f.link.token, f.proof, session.uploadId),
      ).rejects.toThrow("connection failure");
      spy.mockRestore();
      expect(
        (await uploads.complete(f.link.token, f.proof, session.uploadId))
          .checksum,
      ).toBe(sha);
    });

    it("bounds pending session metadata independently of byte quota", async () => {
      const f = await fixture();
      await db
        .getRepository(UserEntity)
        .update(f.user.id, { storageQuota: 1024 });
      const sessions = [];
      for (let i = 0; i < 128; i++)
        sessions.push(
          await start(f, randomUUID(), {
            totalSize: 1,
            chunkSize: 1,
            expectedSha256: undefined,
          }),
        );
      await expect(start(f)).rejects.toMatchObject({ status: 429 });
      await uploads.abort(f.link.token, f.proof, sessions[0].uploadId);
      await start(f);
    }, 15000);

    it("reclaims expired receipts in a bounded batch while preserving live replay", async () => {
      const f = await fixture(),
        liveKey = randomUUID(),
        expiredKey = randomUUID();
      const session = await start(f, liveKey);
      await db.query(
        `INSERT INTO public_share_operations
      ("shareLinkId","shareRootFolderId","userId",kind,"idempotencyKey","requestSha256","resultUploadSessionId","createdAt","expiresAt")
      SELECT "shareLinkId","shareRootFolderId","userId",kind,$2,"requestSha256","resultUploadSessionId",clock_timestamp()-interval '25 hours',clock_timestamp()-interval '1 hour'
      FROM public_share_operations WHERE "idempotencyKey"=$1`,
        [liveKey, expiredKey],
      );
      await expect(start(f, expiredKey)).rejects.toMatchObject({ status: 409 });
      await uploads.cleanupReceipts();
      expect(
        await db.query(
          `SELECT id FROM public_share_operations WHERE "idempotencyKey"=$1`,
          [expiredKey],
        ),
      ).toHaveLength(0);
      expect((await start(f, liveKey)).uploadId).toBe(session.uploadId);
    });

    it("supports parallel exact chunk retries and resume without double accounting", async () => {
      const f = await fixture(),
        session = await start(f);
      await Promise.all(
        [0, 0, 2].map((index) =>
          uploads.chunk(
            f.link.token,
            f.proof,
            session.uploadId,
            index,
            bytes.subarray(index * 2, index * 2 + 2),
          ),
        ),
      );
      expect(
        (await uploads.status(f.link.token, f.proof, session.uploadId)).chunks,
      ).toHaveLength(2);
      await expect(
        uploads.chunk(
          f.link.token,
          f.proof,
          session.uploadId,
          0,
          Buffer.from("xx"),
        ),
      ).rejects.toThrow();
      await uploads.chunk(
        f.link.token,
        f.proof,
        session.uploadId,
        1,
        bytes.subarray(2, 4),
      );
      expect(
        (await uploads.complete(f.link.token, f.proof, session.uploadId))
          .checksum,
      ).toBe(sha);
      expect(await used(f)).toBe(6);
    });

    it("atomically replays creation, rejects changed payload, and validates scope on replay", async () => {
      const f = await fixture(),
        key = randomUUID();
      const results = await Promise.all([start(f, key), start(f, key)]);
      expect(results[0].uploadId).toBe(results[1].uploadId);
      expect(
        await db
          .getRepository(UploadSessionEntity)
          .countBy({ userId: f.user.id }),
      ).toBe(1);
      await expect(start(f, key, { filename: "other" })).rejects.toMatchObject({
        status: 409,
      });
      const outside = await files.createFolder(f.user.id, "outside");
      const child = await files.createFolder(
        f.user.id,
        "child",
        f.mirror.folderId!,
      );
      const nestedKey = randomUUID();
      await start(f, nestedKey, { parentId: child.folderId });
      await files.updateFolder(f.user.id, child.folderId!, {
        parentId: outside.folderId,
      });
      await expect(
        start(f, nestedKey, { parentId: child.folderId }),
      ).rejects.toMatchObject({ status: 404 });
    });

    it.each(["readonly", "revoked", "expired", "inactive"])(
      "refuses %s link on every operation",
      async (mode) => {
        const f = await fixture(),
          session = await staged(f);
        if (mode === "inactive")
          await db
            .getRepository(UserEntity)
            .update(f.user.id, { isActive: false });
        else
          await db
            .getRepository(ShareLinkEntity)
            .update(
              f.link.id,
              mode === "readonly"
                ? { allowUpload: false }
                : mode === "revoked"
                  ? { isActive: false }
                  : { expiresAt: new Date(0) },
            );
        for (const operation of [
          () => start(f),
          () =>
            uploads.chunk(
              f.link.token,
              f.proof,
              session.uploadId,
              0,
              bytes.subarray(0, 2),
            ),
          () => uploads.status(f.link.token, f.proof, session.uploadId),
          () => uploads.complete(f.link.token, f.proof, session.uploadId),
          () => uploads.abort(f.link.token, f.proof, session.uploadId),
        ])
          await expect(operation()).rejects.toThrow();
        expect(await used(f)).toBe(0);
        await db
          .getRepository(UploadSessionEntity)
          .update({ uploadId: session.uploadId }, { expiresAt: new Date(0) });
        await core.cleanupExpiredSessions();
        expect(
          await db
            .getRepository(UploadSessionEntity)
            .countBy({ uploadId: session.uploadId }),
        ).toBe(0);
      },
    );

    it.each(["revoke", "expiry", "move", "delete", "proof"])(
      "rechecks %s after assembly and refuses publication",
      async (mode) => {
        const f = await fixture(),
          child = await files.createFolder(
            f.user.id,
            "child",
            f.mirror.folderId!,
          );
        const session = await staged(f, { parentId: child.folderId });
        const barrier = pause(session.uploadId);
        const completion = uploads
          .complete(f.link.token, f.proof, session.uploadId)
          .catch((error) => error);
        try {
          await barrier.entered();
          if (mode === "revoke") await shares.revokeShare(f.user.id, f.link.id);
          if (mode === "expiry")
            await db
              .getRepository(ShareLinkEntity)
              .update(f.link.id, { expiresAt: new Date(0) });
          if (mode === "move")
            await files.updateFolder(f.user.id, child.folderId!, {
              parentId: null,
            });
          if (mode === "delete") {
            await files.removeFolder(f.user.id, f.mirror.folderId!);
            const generation = (await files.getTrash(f.user.id)).folders.find(folder => folder.id === f.mirror.folderId)!.trashGeneration;
            await bounded(files.deleteFolderPermanently(f.user.id, f.mirror.folderId!, generation));
          }
          if (mode === "proof")
            jest.spyOn(Date, "now").mockReturnValue(Date.now() + 6 * 60_000);
          barrier.resume();
          expect(await bounded(completion)).toBeInstanceOf(Error);
          expect(
            await db
              .getRepository(FileEntity)
              .countBy({ uploadId: session.uploadId }),
          ).toBe(0);
          expect(await used(f)).toBe(0);
        } finally {
          barrier.resume();
          await completion;
          barrier.restore();
        }
      },
      10000,
    );

    it("rejects foreign/outside targets and both directions of session confusion, including owner HTTP API", async () => {
      const f = await fixture(),
        other = await fixture(),
        session = await staged(f);
      const sibling = await files.createFolder(f.user.id, "sibling");
      for (const parentId of [other.mirror.folderId, sibling.folderId, null, 0])
        await expect(start(f, randomUUID(), { parentId })).rejects.toThrow();
      const secondLink = await shares.createShareLink(f.user.id, f.mirror.id, {
        allowUpload: true,
      });
      const secondProof = (await folders.authorize(secondLink.token)).proof;
      await expect(
        uploads.complete(secondLink.token, secondProof, session.uploadId),
      ).rejects.toMatchObject({ status: 404 });
      const owned = await core.createUploadSession(
        f.user.id,
        "owned",
        6,
        2,
        f.mirror.folderId!,
      );
      await expect(
        uploads.abort(f.link.token, f.proof, owned.uploadId),
      ).rejects.toMatchObject({ status: 404 });
      for (const op of [
        () => core.getUploadSession(f.user.id, session.uploadId),
        () => core.reconcileUploadSession(f.user.id, session.uploadId),
        () => core.completeUpload(f.user.id, session.uploadId),
        () => core.abortUpload(f.user.id, session.uploadId),
      ])
        await expect(op()).rejects.toMatchObject({ status: 404 });
      expect(
        (await core.listUploadSessions(f.user.id)).some(
          (row) => row.uploadId === session.uploadId,
        ),
      ).toBe(false);
      const freshUser = await db
        .getRepository(UserEntity)
        .findOneOrFail({ where: { id: f.user.id } });
      const jwt = app.get(JwtService).sign(
        {
          sub: f.user.id,
          email: freshUser.email,
          sv: freshUser.sessionVersion,
          tokenUse: "access",
        },
        { expiresIn: 60 },
      );
      await request(app.getHttpServer())
        .get(`/api/v1/uploads/session/${session.uploadId}`)
        .set("Authorization", `Bearer ${jwt}`)
        .expect(404);
      const result = await uploads.complete(
        f.link.token,
        f.proof,
        session.uploadId,
      );
      await files.updateFile(f.user.id, result.id, {
        parentId: sibling.folderId,
      });
      await expect(
        uploads.complete(f.link.token, f.proof, session.uploadId),
      ).rejects.toMatchObject({ status: 404 });
    });

    it("preserves owner/public collisions, quota reservations and cancellation", async () => {
      const f = await fixture();
      await db
        .getRepository(UserEntity)
        .update(f.user.id, { storageQuota: 12 });
      const publicSession = await staged(f);
      const owner = await core.createUploadSession(
        f.user.id,
        "data.bin",
        6,
        6,
        f.mirror.folderId!,
      );
      await core.uploadChunk(f.user.id, owner.uploadId, 0, bytes);
      await expect(start(f)).rejects.toThrow();
      const [a, b] = await Promise.all([
        uploads.complete(f.link.token, f.proof, publicSession.uploadId),
        core.completeUpload(f.user.id, owner.uploadId),
      ]);
      expect(new Set([a.name, b.name])).toEqual(
        new Set(["data.bin", "data (1).bin"]),
      );
      expect(await used(f)).toBe(12);
      expect(
        fs.readFileSync(
          (await db.getRepository(FileEntity).findOneByOrFail({ id: a.id }))
            .storagePath,
        ),
      ).toEqual(bytes);
      expect(fs.readFileSync(b.storagePath)).toEqual(bytes);
    });

    it("rejects empty files, size violations and SHA mismatch; computes checksum when optional expected hash is absent", async () => {
      const f = await fixture();
      for (const input of [
        { totalSize: 0 },
        { chunkSize: 65 },
        { totalSize: 1025 },
      ])
        await expect(start(f, randomUUID(), input)).rejects.toMatchObject({
          status: 400,
        });
      const broken = await staged(f, { expectedSha256: "a".repeat(64) });
      await expect(
        uploads.complete(f.link.token, f.proof, broken.uploadId),
      ).rejects.toMatchObject({ status: 400 });
      expect(await used(f)).toBe(0);
      await uploads.abort(f.link.token, f.proof, broken.uploadId);
      const optional = await staged(f, { expectedSha256: undefined });
      expect(
        (await uploads.complete(f.link.token, f.proof, optional.uploadId))
          .checksum,
      ).toBe(sha);
    });

    it("checks quota again at publication, keeps resumable chunks and releases reservation on abort", async () => {
      const f = await fixture(),
        session = await staged(f),
        barrier = pause(session.uploadId);
      const completion = uploads
        .complete(f.link.token, f.proof, session.uploadId)
        .catch((error) => error);
      try {
        await barrier.entered();
        await db
          .getRepository(UserEntity)
          .update(f.user.id, { storageQuota: 5 });
        barrier.resume();
        expect(await bounded(completion)).toMatchObject({ status: 403 });
        expect(
          (await uploads.status(f.link.token, f.proof, session.uploadId))
            .chunks,
        ).toHaveLength(3);
        await uploads.abort(f.link.token, f.proof, session.uploadId);
        expect(await used(f)).toBe(0);
        expect(
          (await core.getUploadLimits(f.user.id)).quotaRemainingBytes,
        ).toBe(5);
      } finally {
        barrier.resume();
        await completion;
        barrier.restore();
      }
    });

    it("uses a password proof without repeating password attempt accounting for chunks", async () => {
      const f = await fixture("correct");
      const attempts = (
        await db
          .getRepository(ShareLinkEntity)
          .findOneByOrFail({ id: f.link.id })
      ).failedAttempts;
      const password = jest.spyOn(shares, "verifySharePassword");
      const session = await staged(f);
      await uploads.complete(f.link.token, f.proof, session.uploadId);
      expect(password).not.toHaveBeenCalled();
      expect(
        (
          await db
            .getRepository(ShareLinkEntity)
            .findOneByOrFail({ id: f.link.id })
        ).failedAttempts,
      ).toBe(attempts);
      await db
        .getRepository(ShareLinkEntity)
        .update(f.link.id, { maxDownloads: 0, downloadCount: 0 });
      await start(f); // Download budget is independent from write permission.
    });

    it("bounds assembly connections, preserves pool capacity for revoke, and releases admission after failure", async () => {
      const f = await fixture(),
        sessions = [await staged(f), await staged(f), await staged(f)];
      const entered = [gate(), gate()],
        resume = gate();
      const internal = core as any,
        original = internal.syncDirectory.bind(core);
      const paused = new Set<number>();
      const spy = jest
        .spyOn(internal, "syncDirectory")
        .mockImplementation(async (...args: unknown[]) => {
          await original(...args);
          const index = sessions.findIndex(
            (session) => args[0] === path.join(root, ".tmp", session.uploadId),
          );
          if (index >= 0 && index < 2 && !paused.has(index)) {
            paused.add(index);
            entered[index].release();
            await resume.promise;
          }
        });
      const gates = entered.map((g) => ({
        entered: () => bounded(g.promise),
        resume: resume.release,
        restore: () => undefined,
      }));
      const active = sessions
        .slice(0, 2)
        .map((session) =>
          uploads
            .complete(f.link.token, f.proof, session.uploadId)
            .catch((error) => error),
        );
      try {
        await Promise.all(gates.map((g) => g.entered()));
        await expect(
          bounded(
            uploads.complete(f.link.token, f.proof, sessions[2].uploadId),
          ),
        ).rejects.toMatchObject({ status: 429 });
        await bounded(shares.revokeShare(f.user.id, f.link.id));
        gates.forEach((g) => g.resume());
        await Promise.all(active);
        await db
          .getRepository(ShareLinkEntity)
          .update(f.link.id, { isActive: true });
        expect(
          (
            await bounded(
              uploads.complete(f.link.token, f.proof, sessions[2].uploadId),
            )
          ).checksum,
        ).toBe(sha);
      } finally {
        gates.forEach((g) => g.resume());
        await Promise.all(active);
        gates.forEach((g) => g.restore());
        spy.mockRestore();
      }
    }, 12000);

    it("rejects too-small pools before acquiring a connection", async () => {
      const f = await fixture(),
        session = await staged(f);
      const options = db.options as any;
      const previous = options.extra.max;
      options.extra.max = 2;
      try {
        await expect(
          uploads.complete(f.link.token, f.proof, session.uploadId),
        ).rejects.toMatchObject({ status: 429 });
      } finally {
        options.extra.max = previous;
      }
      expect(
        (await uploads.complete(f.link.token, f.proof, session.uploadId))
          .checksum,
      ).toBe(sha);
    });

    it("does not fall back on EXDEV and preserves chunks for a safe same-FS retry", async () => {
      const f = await fixture(),
        session = await staged(f);
      const link = jest
        .spyOn(fs.promises, "link")
        .mockRejectedValueOnce(
          Object.assign(new Error("cross-device"), { code: "EXDEV" }),
        );
      await expect(
        uploads.complete(f.link.token, f.proof, session.uploadId),
      ).rejects.toMatchObject({ code: "EXDEV" });
      expect(await used(f)).toBe(0);
      expect(
        (await uploads.status(f.link.token, f.proof, session.uploadId)).chunks,
      ).toHaveLength(3);
      link.mockRestore();
      const result = await uploads.complete(
        f.link.token,
        f.proof,
        session.uploadId,
      );
      expect(result.checksum).toBe(sha);
    });

    it.each([false, true])(
      "recovers safely after COMMIT failure (commit applied: %s)",
      async (applied) => {
        const f = await fixture(),
          session = await staged(f);
        const createRunner = db.createQueryRunner.bind(db);
        const spy = jest
          .spyOn(db, "createQueryRunner")
          .mockImplementation((mode) => {
            const runner: QueryRunner = createRunner(mode),
              commit = runner.commitTransaction.bind(runner);
            jest
              .spyOn(runner, "commitTransaction")
              .mockImplementation(async () => {
                if (applied) await commit();
                throw new Error("Interrupted commit");
              });
            return runner;
          });
        await expect(
          uploads.complete(f.link.token, f.proof, session.uploadId),
        ).rejects.toThrow();
        spy.mockRestore();
        const result = await uploads.complete(
          f.link.token,
          f.proof,
          session.uploadId,
        );
        expect(result.checksum).toBe(sha);
        expect(await used(f)).toBe(6);
        expect(
          await db
            .getRepository(FileEntity)
            .countBy({ uploadId: session.uploadId }),
        ).toBe(1);
        expect(fs.existsSync(path.join(root, ".tmp", session.uploadId))).toBe(
          false,
        );
      },
    );
  },
);
