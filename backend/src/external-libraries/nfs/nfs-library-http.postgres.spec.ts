import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  mkdtempSync,
  writeFileSync,
  statSync,
  openSync,
  closeSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { libraryDescriptorIdentity } from "../library-scan";
import type { LibrarySource } from "../library-source";
import type { INestApplication } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { JwtService } from "@nestjs/jwt";
import { Test } from "@nestjs/testing";
import { DataSource, type Repository } from "typeorm";
import request from "supertest";
import { JwtStrategy } from "../../auth/jwt.strategy";
import { UserEntity } from "../../entities/user.entity";
import { RefreshTokenEntity } from "../../entities/refresh-token.entity";
import { FileEntity } from "../../entities/file.entity";
import { FolderEntity } from "../../entities/folder.entity";
import { ShareLinkEntity } from "../../entities/share-link.entity";
import { StorageLocationEntity } from "../../entities/storage-location.entity";
import { UploadWorkspaceEntity } from "../../entities/upload-workspace.entity";
import { UploadSessionEntity } from "../../entities/upload-session.entity";
import { UploadChunkEntity } from "../../entities/upload-chunk.entity";
import { HttpExceptionFilter } from "../../common/errors/http-exception.filter";
import { FavoritesController } from "../../favorites/favorites.controller";
import { FavoritesService } from "../../favorites/favorites.service";
import { CreateUserFavorites1792833300000 } from "../../migrations/1792833300000-CreateUserFavorites";
import {
  ExternalLibrariesController,
  ExternalLibraryDownloadsController,
  ExternalLibraryGuestController,
} from "../external-libraries.controller";
import { ExternalLibrariesService } from "../external-libraries.service";
import { ExternalLibraryGuestService } from "../library-guest.service";
import { GuestLinkRegistry } from "../library-guest-registry";
import { ExternalLibraryUploadsService } from "../library-uploads.service";
import { LibraryDownloadTickets } from "../library-download-ticket";
import { createLibraryTables, libraryPathKey } from "../library-store";
import { createExternalDeliverySchema } from "../library-delivery-schema-v1";
import { parseNfsReadOnlyProfile } from "./nfs-profile";
import { NfsLibraryRegistry } from "./nfs-library-adapter";
import { NfsReadOnlyWorkerClient } from "./nfs-worker-client";
import {
  executeNfsWorkerRequest,
  NFS_READ_LIMIT,
  type NfsWorkerIo,
  type NfsDescriptorSnapshot,
} from "./nfs-worker-core";

import {
  appendFixture,
  rawAppend,
  appendFixtureSource,
  appendFixtureSha,
} from "./nfs-append-reader.fixture";
import { createNfsAppendOperationsSchema } from "../nfs-append/nfs-append-schema";
import { reserveAppend, prepareAppend } from "../nfs-append/nfs-append-intent";
const database = process.env.HOMECLOUD_TEST_DATABASE_URL;
const postgres = database ? describe : describe.skip;
const digest = (bytes: string | Buffer) =>
  createHash("sha256").update(bytes).digest("hex");
const profile = {
  version: 2,
  kind: "nfs4-readonly",
  key: "lab",
  server: "10.77.0.1",
  exportPath: "/",
  filesystemRoot: "/",
  minor: 2,
  security: "sys",
  rootHandleSha256: digest("root"),
  markerSha256: digest("marker"),
};
const source = parseNfsReadOnlyProfile(profile);
const mount =
  "42 19 0:54 / /external-libraries/lab/export ro,nosuid,nodev,noexec - nfs4 10.77.0.1:/ ro,vers=4.2,hard,proto=tcp,sec=sys,lookupcache=none,addr=10.77.0.1";
const profileTwo = {
  ...profile,
  key: "lab-two",
  server: "10.77.0.3",
  rootHandleSha256: digest("root-two"),
  markerSha256: digest("marker-two"),
};
const sourceTwo = parseNfsReadOnlyProfile(profileTwo);
const rootKey = libraryPathKey([]),
  folderKey = libraryPathKey(["reports"]),
  fileKey = libraryPathKey(["reports", "notes.txt"]);
const fixtureBytes = Buffer.alloc(NFS_READ_LIMIT * 2 + 17);
for (let i = 0; i < fixtureBytes.length; i++) fixtureBytes[i] = i % 251;

function workerFixture(config = profile) {
  const second = config.key === profileTwo.key;
  const marker = second ? "marker-two" : "marker";
  let file = Buffer.from(fixtureBytes),
    fileHandle = "file",
    folderHandle = "folder",
    mountInfo = second
      ? mount
          .replace("/lab/export", "/lab-two/export")
          .replaceAll("10.77.0.1", "10.77.0.3")
      : mount;
  let hook: ((op: string) => Promise<void>) | undefined;
  const calls: string[] = [];
  const ranges: { offset: number; length: number }[] = [];
  const record = (fd: number): NfsDescriptorSnapshot => {
    const folder = fd === 1 || fd === 3;
    return {
      type: folder ? "directory" : "file",
      handleSha256: digest(
        fd === 1
          ? second
            ? "root-two"
            : "root"
          : fd === 2
            ? "marker-file"
            : fd === 3
              ? folderHandle
              : fileHandle,
      ),
      size: folder
        ? "4096"
        : fd === 2
          ? String(marker.length)
          : String(file.length),
      mtime: "1:0",
      ctime: "2:0",
      mode: folder ? 16877 : 33188,
      nlink: folder ? 2 : 1,
      mountId: "42",
      devMajor: "0",
      devMinor: "54",
    };
  };
  const io: NfsWorkerIo = {
    readMountInfo: () => mountInfo,
    openRoot: () => 1,
    openEntry: (parent, name, directory) => {
      if (parent === 1 && name === ".homecloud-nfs-source" && !directory)
        return 2;
      if (parent === 1 && name === "reports" && directory) return 3;
      if (parent === 3 && name === "notes.txt" && !directory) return 4;
      throw new Error("fixture path");
    },
    snapshot: record,
    close: () => undefined,
    read: (fd, offset, length) =>
      fd === 2
        ? Buffer.from(marker).subarray(offset, offset + length)
        : file.subarray(offset, offset + length),
    *entries(fd) {
      if (fd === 1) {
        yield { name: Buffer.from(".homecloud-nfs-source"), kind: "file" };
        yield { name: Buffer.from("reports"), kind: "directory" };
      } else if (fd === 3)
        yield { name: Buffer.from("notes.txt"), kind: "file" };
      else throw new Error("fixture directory");
    },
  };
  const client = new NfsReadOnlyWorkerClient(config, "42", {
    async run(_key, raw) {
      const req = raw as { op: string; offset?: number; length?: number };
      calls.push(req.op);
      if (req.op === "read")
        ranges.push({ offset: req.offset!, length: req.length! });
      const result = executeNfsWorkerRequest(raw, io);
      await hook?.(req.op);
      return Buffer.from(JSON.stringify(result));
    },
  });
  return {
    client,
    calls,
    ranges,
    setHook(fn?: typeof hook) {
      hook = fn;
    },
    replaceFile(bytes: Buffer) {
      file = Buffer.from(bytes);
      fileHandle = randomUUID();
    },
    replaceFolder() {
      folderHandle = randomUUID();
    },
    offline() {
      mountInfo = "";
    },
  };
}

describe("NFS enrollment and bounded source pin", () => {
  it("uses only the explicitly enrolled startup mount, detects key collisions and preserves offline profiles", () => {
    const reg = new NfsLibraryRegistry(
      JSON.stringify([profile]),
      new Set(),
      () => mount,
    );
    expect(reg.client(source.identity).sourceIdentity).toBe(source.identity);
    expect(reg.rootIdentity(source.identity)).toBe(
      workerFixture().client.rootIdentity,
    );
    const offline = new NfsLibraryRegistry(
      JSON.stringify([profile]),
      new Set(),
      () => "",
    );
    expect(offline.sources.get("lab")?.identity).toBe(source.identity);
    expect(() => offline.client(source.identity)).toThrow();
    expect(
      () =>
        new NfsLibraryRegistry(
          JSON.stringify([profile]),
          new Set(["lab"]),
          () => mount,
        ),
    ).toThrow(/duplicate/i);
    expect(
      () =>
        new NfsLibraryRegistry(
          JSON.stringify([{ ...profile, minor: 1 }]),
          new Set(),
          () => mount,
        ),
    ).toThrow(/invalid/i);
    const release1 = reg.acquire(source.identity),
      release2 = reg.acquire(source.identity);
    expect(() => reg.acquire(source.identity)).toThrow();
    release1();
    release1();
    const release3 = reg.acquire(source.identity);
    release2();
    release3();
  });
});

postgres(
  "NFS library: actual PostgreSQL + JWT/HTTP + isolated worker protocol fixture",
  () => {
    const schema = "nfs_adapter_" + randomUUID().replace(/-/g, "");
    let db: DataSource;
    let adminDb: DataSource;
    let app: INestApplication;
    let libraries: ExternalLibrariesService;
    let worker: ReturnType<typeof workerFixture>;
    let workerTwo: ReturnType<typeof workerFixture>;
    let appendWorker: ReturnType<typeof appendFixture>;
    let libraryId: string;
    let tokens: Record<number, string>;
    let jwt: JwtService;
    const api = "/api/v1",
      library = () => api + "/external-libraries/" + libraryId;
    const favorite = () => `l-${libraryId}-${fileKey}`;
    const call = (
      method: "get" | "post" | "put" | "head",
      path: string,
      owner = 1,
    ) => {
      const http = request(app.getHttpServer());
      return http[method](path).auth(tokens[owner], { type: "bearer" });
    };
    const prepare = (version?: string) => {
      const req = call(
        "post",
        api +
          "/external-library-downloads/" +
          libraryId +
          "/" +
          fileKey +
          "/prepare",
      );
      return version === undefined
        ? req
        : req.query({ favoriteVersion: version });
    };
    const scan = () =>
      call("post", api + "/external-libraries/admin/" + libraryId + "/scan", 2);
    const policy = (
      key: string,
      identity: string,
      readMode: "users" | "closed" | "all",
      users: number[] | null = readMode === "users" ? [1] : null,
    ) =>
      call(
        "put",
        api +
          "/external-libraries/admin/" +
          libraryId +
          "/folders/" +
          key +
          "/policy",
        2,
      ).send({
        expectedIdentity: identity,
        readMode,
        readUsers: users,
        uploadUsers: null,
        publishUsers: null,
      });
    const ticket = async (version?: string) => {
      const p = await prepare(version).expect(200);
      return {
        path: api + p.body.downloadPath,
        cookie: p.headers["set-cookie"][0].split(";", 1)[0],
      };
    };
    async function noSqlLocks() {
      // Mutations would deadlock/time out if the NFS process were being awaited
      // under either owner or library row locks. Release immediately.
      await db.transaction(async (manager) => {
        await manager.query("SET LOCAL lock_timeout='150ms'");
        await manager.query("SELECT id FROM users WHERE id=1 FOR UPDATE");
        if (libraryId)
          await manager.query(
            "SELECT id FROM external_libraries WHERE id=$1::uuid FOR UPDATE",
            [libraryId],
          );
      });
    }
    beforeAll(async () => {
      adminDb = await new DataSource({
        type: "postgres",
        url: database,
      }).initialize();
      await adminDb.query(`CREATE SCHEMA "${schema}"`);
      db = await new DataSource({
        type: "postgres",
        url: database,
        schema,
        extra: { options: `-c search_path=${schema}` },
        entities: [
          UserEntity,
          RefreshTokenEntity,
          FileEntity,
          FolderEntity,
          ShareLinkEntity,
          StorageLocationEntity,
          UploadWorkspaceEntity,
          UploadSessionEntity,
          UploadChunkEntity,
        ],
      }).initialize();
      await db.query(`CREATE TABLE users(id integer PRIMARY KEY,email text NOT NULL,"sessionVersion" bigint NOT NULL,"isActive" boolean NOT NULL,role text NOT NULL,"legacyAccessRevoked" boolean NOT NULL DEFAULT false);
      CREATE TABLE files(id integer PRIMARY KEY); CREATE TABLE folders(id integer PRIMARY KEY)`);
      await db.query(
        'CREATE TABLE refresh_tokens (id serial PRIMARY KEY,user_id int NOT NULL,"authFamilyId" uuid,revoked boolean NOT NULL,expires_at timestamp NOT NULL)',
      );
      await createLibraryTables(db.manager);
      await createExternalDeliverySchema(db.manager);
      await createNfsAppendOperationsSchema(db.manager);
      const runner = db.createQueryRunner();
      await new CreateUserFavorites1792833300000().up(runner);
      await runner.release();
      const secret = randomBytes(32).toString("hex");
      const config = new ConfigService({
        JWT_SECRET: secret,
        NODE_ENV: "production",
        HOMECLOUD_EXTERNAL_LIBRARY_SOURCES: "[]",
        HOMECLOUD_EXTERNAL_LIBRARY_NFS_APPEND_UPLOAD_ENABLED: "1",
        HOMECLOUD_EXTERNAL_LIBRARY_NFS_APPEND_SOURCES: JSON.stringify([
          rawAppend,
        ]),
        HOMECLOUD_EXTERNAL_LIBRARY_NFS_SOURCES: JSON.stringify([
          profile,
          profileTwo,
        ]),
      });
      jwt = new JwtService({ secret });
      tokens = Object.fromEntries(
        [1, 2, 3].map((id) => [
          id,
          jwt.sign(
            {
              sub: id,
              email: `fixture${id}@example.test`,
              sv: "1",
              tokenUse: "access",
            },
            { expiresIn: "5m" },
          ),
        ]),
      );
      const strategy = new JwtStrategy(
        {
          manager: db.manager,
          async findOne({
            where,
          }: {
            where: { id: number; isActive: boolean };
          }) {
            const [user] = await db.query(
              'SELECT id,email,"sessionVersion","legacyAccessRevoked" FROM users WHERE id=$1 AND "isActive"=$2',
              [where.id, where.isActive],
            );
            return user ?? null;
          },
        } as Repository<UserEntity>,
        config,
      );
      libraries = new ExternalLibrariesService(db, config);
      jest
        .spyOn(NfsLibraryRegistry.prototype, "client")
        .mockImplementation((identity) => {
          if (identity === source.identity) return worker.client;
          if (identity === sourceTwo.identity) return workerTwo.client;
          if (identity === appendFixtureSource.identity)
            return appendWorker.client();
          throw new Error("unexpected NFS identity");
        });
      const uploads = new ExternalLibraryUploadsService(db, libraries);
      const registry = new GuestLinkRegistry();
      const guests = new ExternalLibraryGuestService(
        db,
        libraries,
        uploads,
        config,
        registry,
      );
      const module = await Test.createTestingModule({
        controllers: [
          ExternalLibrariesController,
          ExternalLibraryDownloadsController,
          ExternalLibraryGuestController,
          FavoritesController,
        ],
        providers: [
          LibraryDownloadTickets,
          FavoritesService,
          { provide: DataSource, useValue: db },
          { provide: ExternalLibrariesService, useValue: libraries },
          { provide: ExternalLibraryUploadsService, useValue: uploads },
          { provide: ExternalLibraryGuestService, useValue: guests },
          { provide: JwtService, useValue: jwt },
          { provide: JwtStrategy, useValue: strategy },
          { provide: ConfigService, useValue: config },
        ],
      }).compile();
      app = module.createNestApplication();
      app.setGlobalPrefix("api/v1");
      app.useGlobalFilters(new HttpExceptionFilter());
      await app.init();
    });
    beforeEach(async () => {
      await db.query(
        "TRUNCATE user_favorites,external_library_links,external_library_uploads,external_library_acl,external_library_nodes,external_libraries,refresh_tokens,users CASCADE",
      );
      for (const id of [1, 2, 3])
        await db.query(
          'INSERT INTO users(id,email,"sessionVersion","isActive",role) VALUES($1,$2,1,true,$3)',
          [id, `fixture${id}@example.test`, id === 2 ? "ADMIN" : "USER"],
        );
      worker = workerFixture();
      workerTwo = workerFixture(profileTwo);
      appendWorker = appendFixture();
      await db.query("TRUNCATE nfs_append_operations");
      libraryId = "";
      const enrolled = await call("post", api + "/external-libraries/admin", 2)
        .send({ name: "NAS fixture", sourceKey: "lab" })
        .expect(201);
      libraryId = enrolled.body.id;
      worker.setHook(() => noSqlLocks());
      await scan().expect(201);
      await policy(rootKey, source.identity, "users").expect(200);
      worker.setHook(undefined);
    });
    afterAll(async () => {
      jest.restoreAllMocks();
      await app?.close();
      await db?.destroy();
      if (adminDb?.isInitialized) {
        await adminDb.query(`DROP SCHEMA "${schema}" CASCADE`);
        await adminDb.destroy();
      }
    });
    it("enrolls and scans a signed read-only source, browses ACL-allowed folders, streams exact bounded file and consumes ticket", async () => {
      const admin = await call(
        "get",
        api + "/external-libraries/admin",
        2,
      ).expect(200);
      expect(admin.body.sources).toEqual([
        { key: "lab", available: true, registered: true, readOnly: true },
        { key: "lab-two", available: true, registered: false, readOnly: true },
        {
          key: rawAppend.key,
          available: true,
          registered: false,
          readOnly: true,
          appendOnly: true,
        },
      ]);
      expect(admin.body.libraries[0]).toMatchObject({
        id: libraryId,
        indexed: true,
        readOnly: true,
      });
      await call("get", api + "/external-libraries/admin", 1).expect(403);
      const list = await call("get", api + "/external-libraries").expect(200);
      expect(list.body).toEqual([
        { id: libraryId, name: "NAS fixture", available: true, readOnly: true },
      ]);
      expect(
        (await call("get", api + "/external-libraries", 3).expect(200)).body,
      ).toEqual([]);
      const top = await call("get", library() + "/entries").expect(200);
      expect(top.body.openRoot).toBe(rootKey);
      const root = await call("get", library() + "/entries")
        .query({ parent: rootKey })
        .expect(200);
      expect(root.body).toMatchObject({
        readOnly: true,
        canUpload: false,
        canPublish: false,
        entries: [
          {
            id: folderKey,
            name: "reports",
            canUpload: false,
            canPublish: false,
          },
        ],
      });
      const folder = await call("get", library() + "/entries")
        .query({ parent: folderKey })
        .expect(200);
      expect(folder.body.entries).toEqual([
        {
          id: fileKey,
          name: "notes.txt",
          kind: "file",
          bytes: String(fixtureBytes.length),
        },
      ]);
      await call("get", library() + "/entries", 3)
        .query({ parent: folderKey })
        .expect(404);
      worker.setHook(() => noSqlLocks());
      const t = await ticket();
      await request(app.getHttpServer())
        .head(t.path)
        .set("Cookie", t.cookie)
        .expect(200)
        .expect("Content-Length", String(fixtureBytes.length));
      const data = await request(app.getHttpServer())
        .get(t.path)
        .set("Cookie", t.cookie)
        .expect(200)
        .expect("Content-Type", "application/octet-stream")
        .expect("Content-Length", String(fixtureBytes.length));
      expect(digest(data.body)).toBe(digest(fixtureBytes));
      expect(worker.ranges).toEqual([
        { offset: 0, length: NFS_READ_LIMIT },
        { offset: NFS_READ_LIMIT, length: NFS_READ_LIMIT },
        { offset: 2 * NFS_READ_LIMIT, length: 17 },
      ]);
      await request(app.getHttpServer())
        .get(t.path)
        .set("Cookie", t.cookie)
        .expect(404);
    });
    async function enrollAppend() {
      const row = await call("post", api + "/external-libraries/admin", 2)
        .send({ name: "Append fixture", sourceKey: rawAppend.key })
        .expect(201);
      libraryId = row.body.id;
      return libraryId;
    }
    const appendFolder = libraryPathKey(["inbox"]),
      completeKey = libraryPathKey(["inbox", "report.txt"]),
      pendingKey = libraryPathKey(["inbox", "pending.txt"]);
    async function pending(handle: string, name: string) {
      // A metadata-only fixture receipt in the private test schema; no real NFS mutation.
      const ownerId = "1",
        operationId = randomUUID();
      const reservation = reserveAppend(appendFixtureSource, {
        operationId,
        ownerId,
        finalName: name,
        sha256: digest("hello"),
        size: "5",
      });
      const prepared = prepareAppend(appendFixtureSource, reservation, {
        kind: "file",
        handleSha256: appendFixtureSha(handle),
        sha256: digest("hello"),
        size: "5",
        nlink: 1,
      });
      await db.query(
        `INSERT INTO nfs_append_operations(operation_id,owner_id,source_identity,stage_name,reservation,prepared,phase,stage_allowed) VALUES($1,$2,$3,$4,$5::jsonb,$6::jsonb,'prepared',false)`,
        [
          operationId,
          ownerId,
          appendFixtureSource.identity,
          reservation.stageName,
          JSON.stringify(reservation),
          JSON.stringify(prepared),
        ],
      );
      return operationId;
    }
    const appendPrepare = (key: string) =>
      call(
        "post",
        api +
          "/external-library-downloads/" +
          libraryId +
          "/" +
          key +
          "/prepare",
      );
    it("v3 indexes only statically safe and durably visible entries, leaves ordinary file readable", async () => {
      await enrollAppend();
      await pending("pending", "pending.txt");
      appendWorker.setHook(() => noSqlLocks());
      await scan().expect(201);
      await policy(rootKey, appendFixtureSource.identity, "users").expect(200);
      const rows = await db.query(
        "SELECT node_path FROM external_library_nodes WHERE library_id=$1 ORDER BY node_path",
        [libraryId],
      );
      expect(rows.map((r: { node_path: string[] }) => r.node_path)).toEqual([
        ["inbox"],
        ["inbox", "report.txt"],
      ]);
      const visible = await call("get", library() + "/entries")
        .query({ parent: appendFolder })
        .expect(200);
      expect(visible.body.entries.map((r: { id: string }) => r.id)).toEqual([
        completeKey,
      ]);
      await appendPrepare(pendingKey).expect(404);
      const prepared = await appendPrepare(completeKey).expect(200);
      const bytes = await request(app.getHttpServer())
        .get(api + prepared.body.downloadPath)
        .set("Cookie", prepared.headers["set-cookie"][0].split(";", 1)[0])
        .expect(200);
      expect(Buffer.from(bytes.body).toString()).toBe("hello");
    });
    it("v3 pending FH arising during folder proof disappears from stale index and blocks favorite", async () => {
      await enrollAppend();
      await scan().expect(201);
      await policy(rootKey, appendFixtureSource.identity, "users").expect(200);
      let changed = false;
      appendWorker.setHook(async (op) => {
        if (op === "inspect" && !changed) {
          changed = true;
          await noSqlLocks();
          await pending("pending", "pending.txt");
        }
      });
      const visible = await call("get", library() + "/entries")
        .query({ parent: appendFolder })
        .expect(200);
      expect(changed).toBe(true);
      expect(visible.body.entries.map((r: { id: string }) => r.id)).toEqual([
        completeKey,
      ]);
      await call(
        "put",
        api + "/favorites/l-" + libraryId + "-" + pendingKey,
      ).expect(404);
      await appendPrepare(pendingKey).expect(404);
    });
    it("v3 pending FH observed during read denies bytes and previously pinned favorite", async () => {
      await enrollAppend();
      await scan().expect(201);
      await policy(rootKey, appendFixtureSource.identity, "users").expect(200);
      const pin = "l-" + libraryId + "-" + completeKey;
      await call("put", api + "/favorites/" + pin).expect(200);
      const prepared = await appendPrepare(completeKey).expect(200);
      let changed = false;
      appendWorker.setHook(async (op) => {
        if (op === "read" && !changed) {
          changed = true;
          await noSqlLocks();
          await pending("normal", "report.txt");
        }
      });
      const denied = await request(app.getHttpServer())
        .get(api + prepared.body.downloadPath)
        .set("Cookie", prepared.headers["set-cookie"][0].split(";", 1)[0])
        .expect(404);
      expect(changed).toBe(true);
      expect(denied.headers["content-disposition"]).toBeUndefined();
      await call("get", api + "/favorites/" + pin).expect(404);
      expect((await call("get", api + "/favorites").expect(200)).body).toEqual(
        [],
      );
    });
    it("v3 keeps old generation if pending FH appears after its last page, then filters stale index", async () => {
      await enrollAppend();
      await scan().expect(201);
      await policy(rootKey, appendFixtureSource.identity, "users").expect(200);
      const old = (
        await db.query(
          "SELECT generation FROM external_libraries WHERE id=$1",
          [libraryId],
        )
      )[0];
      let probes = 0;
      appendWorker.setHook(async (op) => {
        if (op === "probe" && ++probes === 2) {
          await noSqlLocks();
          await pending("pending", "pending.txt");
        }
      });
      await scan().expect(503);
      expect(
        (
          await db.query(
            "SELECT generation FROM external_libraries WHERE id=$1",
            [libraryId],
          )
        )[0],
      ).toEqual(old);
      const view = await call("get", library() + "/entries")
        .query({ parent: appendFolder })
        .expect(200);
      expect(view.body.entries.map((r: { id: string }) => r.id)).toEqual([
        completeKey,
      ]);
    });
    it("only exact fresh declared v3 folder can advertise/configure explicit append; all legacy write/guest flags denied", async () => {
      await enrollAppend();
      await scan().expect(201);
      await policy(rootKey, appendFixtureSource.identity, "users").expect(200);
      const browsed = await call("get", library() + "/entries")
        .query({ parent: appendFolder })
        .expect(200);
      expect(browsed.body.canAppend).toBeUndefined();
      const admin = await call(
        "get",
        library().replace(
          "/external-libraries/",
          "/external-libraries/admin/",
        ) + "/folders",
        2,
      ).expect(200);
      const targets = admin.body.entries.filter(
        (e: { appendTarget?: boolean }) => e.appendTarget === true,
      );
      expect(targets.map((e: { id: string }) => e.id)).toEqual([appendFolder]);
      const uploadPolicy = (
        key: string,
        identity: string,
        uploadUsers: number[] | null,
        publishUsers: number[] | null,
      ) =>
        call(
          "put",
          api +
            "/external-libraries/admin/" +
            libraryId +
            "/folders/" +
            key +
            "/policy",
          2,
        ).send({
          expectedIdentity: identity,
          readMode: "users",
          readUsers: [1],
          uploadUsers,
          publishUsers,
        });
      const targetIdentity = targets[0].identity;
      await uploadPolicy(
        rootKey,
        appendFixtureSource.identity,
        [1],
        null,
      ).expect(400);
      await uploadPolicy(appendFolder, targetIdentity, [1], [1]).expect(400);
      await uploadPolicy(appendFolder, targetIdentity, [1], null).expect(200);
      const view = await call("get", library() + "/entries")
        .query({ parent: appendFolder })
        .expect(200);
      expect(view.body).toMatchObject({
        readOnly: true,
        canAppend: true,
        canUpload: false,
        canPublish: false,
      });
      expect(
        (
          await call("get", library() + "/entries")
            .query({ parent: rootKey })
            .expect(200)
        ).body.canAppend,
      ).toBeUndefined();
      const captureEnv =
        "HOMECLOUD_EXTERNAL_LIBRARY_NFS_APPEND_CAPTURE_SOURCES";
      const previousCapture = process.env[captureEnv];
      const descriptor = {
        protocol: "append-resumable-v1",
        sourceIdentity: appendFixtureSource.identity,
        rootHandleSha256: appendFixtureSource.rootHandleSha256,
        markerHandleSha256: appendFixtureSource.markerHandleSha256,
        markerSha256: appendFixtureSource.markerSha256,
        stagingHandleSha256: appendFixtureSource.stagingHandleSha256,
        uploadHandleSha256: appendFixtureSource.uploadHandleSha256,
      };
      const navigate = (parent: string) =>
        call("get", library() + "/entries")
          .query({ parent })
          .expect(200);
      try {
        delete process.env[captureEnv];
        expect(
          (await navigate(appendFolder)).body.canResumeAppend,
        ).toBeUndefined();
        process.env[captureEnv] = JSON.stringify([
          { ...descriptor, rootHandleSha256: "0".repeat(64) },
        ]);
        expect(
          (await navigate(appendFolder)).body.canResumeAppend,
        ).toBeUndefined();
        process.env[captureEnv] = JSON.stringify([descriptor]);
        expect((await navigate(appendFolder)).body).toMatchObject({
          canAppend: true,
          canResumeAppend: true,
        });
        expect((await navigate(rootKey)).body.canResumeAppend).toBeUndefined();
        await uploadPolicy(appendFolder, targetIdentity, [], null).expect(200);
        expect(
          (await navigate(appendFolder)).body.canResumeAppend,
        ).toBeUndefined();
        await uploadPolicy(appendFolder, targetIdentity, [1], null).expect(200);
      } finally {
        if (previousCapture === undefined) delete process.env[captureEnv];
        else process.env[captureEnv] = previousCapture;
      }
      const denied = new ExternalLibrariesService(
        db,
        new ConfigService({
          HOMECLOUD_EXTERNAL_LIBRARY_NFS_APPEND_SOURCES: JSON.stringify([
            rawAppend,
          ]),
        }),
      );
      await expect(
        denied.resolveAppendUploadTarget(
          { userId: 1, email: "fixture1@example.test", sessionVersion: "1" },
          libraryId,
          appendFolder,
        ),
      ).rejects.toThrow();
      const verified = await libraries.resolveAppendUploadTarget(
        { userId: 1, email: "fixture1@example.test", sessionVersion: "1" },
        libraryId,
        appendFolder,
      );
      expect(verified.identity).toBe(appendFixtureSource.identity);
      await uploadPolicy(appendFolder, targetIdentity, [], null).expect(200);
      expect(
        (
          await call("get", library() + "/entries")
            .query({ parent: appendFolder })
            .expect(200)
        ).body.canAppend,
      ).toBeUndefined();
    });
    it("v3 never activates the old guest/deposit routes despite stale write ACL", async () => {
      await enrollAppend();
      await scan().expect(201);
      await policy(rootKey, appendFixtureSource.identity, "users").expect(200);
      await db.query(
        "UPDATE external_library_acl SET publish_users=ARRAY[1],upload_users=ARRAY[1] WHERE library_id=$1",
        [libraryId],
      );
      const view = await call("get", library() + "/entries")
        .query({ parent: appendFolder })
        .expect(200);
      expect(view.body).toMatchObject({
        readOnly: true,
        canUpload: false,
        canPublish: false,
      });
      await call("post", library() + "/folders/" + rootKey + "/links")
        .send({ read: true, deposit: false, days: 1, password: null })
        .expect(404);
      await call("post", library() + "/folders/" + rootKey + "/upload")
        .set("Content-Type", "application/octet-stream")
        .set("X-Upload-Request", randomUUID())
        .set("X-Upload-Name", "synthetic.bin")
        .send(Buffer.from("data"))
        .expect(503);
      expect(await db.query("SELECT id FROM external_library_links")).toEqual(
        [],
      );
      expect(
        await db.query("SELECT request_id FROM external_library_uploads"),
      ).toEqual([]);
    });
    it("revalidates every earlier NFS shelf row after a later live probe observes ACL withdrawal", async () => {
      const enrolled = await call("post", api + "/external-libraries/admin", 2)
        .send({ name: "NAS second fixture", sourceKey: profileTwo.key })
        .expect(201);
      const secondId: string = enrolled.body.id;
      await call(
        "post",
        api + "/external-libraries/admin/" + secondId + "/scan",
        2,
      ).expect(201);
      await call(
        "put",
        api +
          "/external-libraries/admin/" +
          secondId +
          "/folders/" +
          rootKey +
          "/policy",
        2,
      )
        .send({
          expectedIdentity: sourceTwo.identity,
          readMode: "users",
          readUsers: [1],
          uploadUsers: null,
          publishUsers: null,
        })
        .expect(200);
      expect(
        (await call("get", api + "/external-libraries").expect(200)).body.map(
          (r: { id: string }) => r.id,
        ),
      ).toEqual([libraryId, secondId]);
      let changed = false;
      workerTwo.setHook(async (op) => {
        if (op !== "probe" || changed) return;
        changed = true;
        await noSqlLocks();
        await db.transaction(async (manager) => {
          await manager.query(
            "UPDATE external_library_acl SET read_mode='closed',read_users=NULL WHERE library_id=$1",
            [libraryId],
          );
          await manager.query(
            "UPDATE external_libraries SET revision=revision+1 WHERE id=$1",
            [libraryId],
          );
        });
      });
      const rows = (await call("get", api + "/external-libraries").expect(200))
        .body;
      expect(changed).toBe(true);
      expect(rows).toEqual([
        {
          id: secondId,
          name: "NAS second fixture",
          available: true,
          readOnly: true,
        },
      ]);
    });
    it("does not return a local external favorite revoked during a later NFS proof", async () => {
      const dir = mkdtempSync(join(tmpdir(), "hc-nfs-local-pin-"));
      const name = "private-local.txt",
        localPath = join(dir, name),
        localId = "00000000-0000-4000-8000-000000000001",
        localIdentity = "local-fixture",
        localKey = libraryPathKey([name]),
        generation = randomUUID();
      writeFileSync(localPath, "fixture");
      const checkSource = jest
        .spyOn(libraries, "checkSource")
        .mockImplementation((identity) => {
          if (identity !== localIdentity) throw new Error("offline");
          return {
            open(parts: string[]) {
              const fd = openSync(join(dir, ...parts), "r");
              return { fd, close: () => closeSync(fd) };
            },
          } as unknown as LibrarySource;
        });
      try {
        await db.query(
          "INSERT INTO external_libraries(id,name,source_identity,generation) VALUES($1,'Local fixture',$2,$3)",
          [localId, localIdentity, generation],
        );
        await db.query(
          `INSERT INTO external_library_nodes(library_id,generation,path_key,parent_key,node_path,kind,identity,bytes) VALUES($1,$2,decode($3,'hex'),decode($4,'hex'),ARRAY[$5]::text[],'file',$6,7)`,
          [
            localId,
            generation,
            localKey,
            rootKey,
            name,
            libraryDescriptorIdentity(
              statSync(localPath, { bigint: true }),
              "file",
            ),
          ],
        );
        await db.query(
          "INSERT INTO external_library_acl(library_id,path_key,folder_identity,read_mode,read_users) VALUES($1,decode($2,'hex'),$3,'users',ARRAY[1])",
          [localId, rootKey, localIdentity],
        );
        const localPin = `l-${localId}-${localKey}`;
        await call("put", api + "/favorites/" + localPin).expect(200);
        await call("put", api + "/favorites/" + favorite()).expect(200);
        expect(
          (await call("get", api + "/favorites").expect(200)).body.map(
            (r: { key: string }) => r.key,
          ),
        ).toEqual([favorite(), localPin]);
        let changed = false;
        worker.setHook(async (op) => {
          if (op !== "inspect" || changed) return;
          changed = true;
          await noSqlLocks();
          await db.transaction(async (manager) => {
            await manager.query(
              "UPDATE external_library_acl SET read_mode='closed',read_users=NULL WHERE library_id=$1",
              [localId],
            );
            await manager.query(
              "UPDATE external_libraries SET revision=revision+1 WHERE id=$1",
              [localId],
            );
          });
        });
        const rows = (await call("get", api + "/favorites").expect(200)).body;
        expect(changed).toBe(true);
        expect(rows.map((r: { key: string }) => r.key)).toEqual([favorite()]);
      } finally {
        checkSource.mockRestore();
        rmSync(dir, { recursive: true, force: true });
      }
    });
    it("does not expose bytes after ACL change during the child read and never holds SQL locks across I/O", async () => {
      const t = await ticket();
      let changed = false;
      worker.setHook(async (op) => {
        if (op === "read" && !changed) {
          changed = true;
          await noSqlLocks();
          await db.transaction(async (manager) => {
            await manager.query(
              "UPDATE external_library_acl SET read_mode='closed',read_users=NULL WHERE library_id=$1",
              [libraryId],
            );
            await manager.query(
              "UPDATE external_libraries SET revision=revision+1 WHERE id=$1",
              [libraryId],
            );
          });
        }
      });
      const denied = await request(app.getHttpServer())
        .get(t.path)
        .set("Cookie", t.cookie)
        .expect(404);
      expect(changed).toBe(true);
      expect(denied.headers["content-disposition"]).toBeUndefined();
      expect(worker.ranges).toHaveLength(1);
      expect(denied.headers["content-length"]).not.toBe(
        String(fixtureBytes.length),
      );
      await prepare().expect(404);
    });
    it("rejects account revocation during NFS read before sending bytes", async () => {
      const t = await ticket();
      worker.setHook(async (op) => {
        if (op === "read") {
          await noSqlLocks();
          await db.query(
            'UPDATE users SET "legacyAccessRevoked"=true WHERE id=1',
          );
        }
      });
      const denied = await request(app.getHttpServer())
        .get(t.path)
        .set("Cookie", t.cookie)
        .expect(404);
      expect(denied.headers["content-disposition"]).toBeUndefined();
      await prepare().expect(401);
    });
    it("denies bytes after a concrete bound auth family is revoked while the read worker is outstanding", async () => {
      const family = randomUUID();
      await db.query(
        `INSERT INTO refresh_tokens(user_id,"authFamilyId",revoked,expires_at) VALUES(1,$1,false,now()+interval '1 hour')`,
        [family],
      );
      const old = tokens[1];
      try {
        tokens[1] = jwt.sign(
          {
            sub: 1,
            email: "fixture1@example.test",
            sv: "1",
            tokenUse: "access",
            sid: family,
          },
          { expiresIn: "5m" },
        );
        const t = await ticket();
        worker.setHook(async (op) => {
          if (op === "read") {
            await noSqlLocks();
            await db.transaction(async (manager) => {
              await manager.query("SELECT id FROM users WHERE id=1 FOR UPDATE");
              await manager.query(
                'UPDATE refresh_tokens SET revoked=true WHERE user_id=1 AND "authFamilyId"=$1',
                [family],
              );
            });
          }
        });
        const denied = await request(app.getHttpServer())
          .get(t.path)
          .set("Cookie", t.cookie)
          .expect(404);
        expect(denied.headers["content-disposition"]).toBeUndefined();
        await prepare().expect(401);
      } finally {
        tokens[1] = old;
      }
    });
    it("pins native tickets and favorites to the representation and index even after reindexing same pathname", async () => {
      worker.setHook(() => noSqlLocks());
      await call("put", api + "/favorites/" + favorite()).expect(200);
      const pin = await call("get", api + "/favorites/" + favorite()).expect(
        200,
      );
      expect(pin.body).toMatchObject({
        name: "notes.txt",
        source: "external",
        kind: "file",
      });
      expect(pin.body.pinVersion).toMatch(/^[a-f0-9]{64}$/);
      expect(
        (await call("get", api + "/favorites").expect(200)).body,
      ).toHaveLength(1);
      await call("get", api + "/favorites/" + favorite(), 3).expect(404);
      const old = await ticket(pin.body.pinVersion),
        ordinary = await ticket();
      const replacement = Buffer.alloc(fixtureBytes.length, 7);
      worker.replaceFile(replacement);
      await scan().expect(201);
      await request(app.getHttpServer())
        .get(old.path)
        .set("Cookie", old.cookie)
        .expect(404);
      await request(app.getHttpServer())
        .get(ordinary.path)
        .set("Cookie", ordinary.cookie)
        .expect(404);
      expect(
        (await call("get", api + "/favorites").expect(200)).body,
      ).toHaveLength(0);
      await call("get", api + "/favorites/" + favorite()).expect(404);
      await prepare(pin.body.pinVersion).expect(404);
      const fresh = await ticket();
      const accepted = await request(app.getHttpServer())
        .get(fresh.path)
        .set("Cookie", fresh.cookie)
        .expect(200);
      expect(digest(accepted.body)).toBe(digest(replacement));
    });
    it("retains the old index if ACL revision changes mid-scan, denies replaced folder and resumes only with reindex/reconfirmed grant", async () => {
      const [before] = await db.query(
        "SELECT generation FROM external_libraries WHERE id=$1",
        [libraryId],
      );
      let changed = false;
      worker.setHook(async (op) => {
        if (op === "list" && !changed) {
          changed = true;
          await noSqlLocks();
          await db.query(
            "UPDATE external_libraries SET revision=revision+1 WHERE id=$1",
            [libraryId],
          );
        }
      });
      await scan().expect(503);
      expect(
        (
          await db.query(
            "SELECT generation FROM external_libraries WHERE id=$1",
            [libraryId],
          )
        )[0],
      ).toEqual(before);
      worker.setHook(undefined);
      const folders = await call(
        "get",
        api + "/external-libraries/admin/" + libraryId + "/folders",
        2,
      ).expect(200);
      const folder = folders.body.entries.find(
        (r: { id: string }) => r.id === folderKey,
      );
      await policy(folderKey, folder.identity, "users").expect(200);
      worker.replaceFolder();
      await call("get", library() + "/entries")
        .query({ parent: folderKey })
        .expect(503);
      await prepare().expect(503);
      await scan().expect(201);
      await call("get", library() + "/entries")
        .query({ parent: folderKey })
        .expect(404);
      await prepare().expect(404);
      const refreshed = await call(
        "get",
        api + "/external-libraries/admin/" + libraryId + "/folders",
        2,
      ).expect(200);
      const updated = refreshed.body.entries.find(
        (r: { id: string }) => r.id === folderKey,
      );
      expect(updated.replaced).toBe(true);
      await policy(folderKey, updated.identity, "users").expect(200);
      await call("get", library() + "/entries")
        .query({ parent: folderKey })
        .expect(200);
    });
    it("rejects publication and deposit even if stale persisted permissions grant them; NFS live failure never falls back to local", async () => {
      await db.query(
        "UPDATE external_library_acl SET publish_users=ARRAY[1],upload_users=ARRAY[1] WHERE library_id=$1",
        [libraryId],
      );
      const browse = await call("get", library() + "/entries")
        .query({ parent: rootKey })
        .expect(200);
      expect(browse.body).toMatchObject({
        readOnly: true,
        canPublish: false,
        canUpload: false,
      });
      await call("post", library() + "/folders/" + rootKey + "/links")
        .send({ read: true, deposit: false, days: 1, password: null })
        .expect(404);
      await call("get", library() + "/folders/" + rootKey + "/links").expect(
        404,
      );
      await call("post", library() + "/folders/" + rootKey + "/upload")
        .set("Content-Type", "application/octet-stream")
        .set("X-Upload-Request", randomUUID())
        .set("X-Upload-Name", "synthetic.bin")
        .send(Buffer.from("data"))
        .expect(503);
      expect(await db.query("SELECT id FROM external_library_links")).toEqual(
        [],
      );
      expect(
        await db.query("SELECT request_id FROM external_library_uploads"),
      ).toEqual([]);
      const t = await ticket();
      worker.offline();
      await request(app.getHttpServer())
        .get(t.path)
        .set("Cookie", t.cookie)
        .expect(503);
      expect(
        (await call("get", api + "/external-libraries").expect(200)).body[0],
      ).toMatchObject({ available: false, readOnly: true });
      await call("get", library() + "/entries")
        .query({ parent: rootKey })
        .expect(503);
    });
  },
);
