import { createHash, randomUUID } from "node:crypto";
import { Test } from "@nestjs/testing";
import { ConfigService } from "@nestjs/config";
import {
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
  type ExecutionContext,
  type INestApplication,
} from "@nestjs/common";
import { DataSource } from "typeorm";
import request from "supertest";
import { JwtGuard } from "../../auth/guards/jwt.guard";
import { HttpExceptionFilter } from "../../common/errors/http-exception.filter";
import { assertNfsActor } from "../nfs/nfs-library-adapter";
import { createLibraryTables } from "../library-store";
import { libraryPathKey, readLibraryAccess } from "../library-store";
import { parseNfsAppendProfile } from "./nfs-append-profile";
import { nfsAppendDirectoryIdentity } from "./nfs-append-directory-identity";
import { createNfsAppendOperationsSchema } from "./nfs-append-schema";
import { NfsAppendUploadController } from "./nfs-append-upload.controller";
import { ExternalLibrariesController } from "../external-libraries.controller";
import { ExternalLibrariesService } from "../external-libraries.service";
import { ExternalLibraryGuestService } from "../library-guest.service";
import { ExternalLibraryUploadsService } from "../library-uploads.service";
import {
  NfsAppendUploadService,
  NFS_APPEND_UPLOAD_TARGET,
} from "./nfs-append-upload.service";
import { NfsAppendWriteService } from "./nfs-append-write-service";
import { AppendOperationRepository } from "./nfs-append-operations";
import {
  reserveAppend,
  prepareAppend,
  createAppendPublishIntent,
} from "./nfs-append-intent";
import { createNfsAppendAdmission } from "./nfs-append-admission";
import * as writerClient from "./nfs-append-writer-client";
import * as generationRegistry from "./nfs-append-generation-registry";
import type { UserInfo } from "../../auth/jwt.strategy";
const socket = process.env.HOMECLOUD_NFS_APPEND_TEST_PG_SOCKET,
  pg = socket ? describe : describe.skip;
const appendProfile = {
  version: 3,
  kind: "nfs4-appendonly",
  key: "nas",
  server: "10.77.0.1",
  exportPath: "/",
  filesystemRoot: "/",
  minor: 2,
  security: "sys",
  rootHandleSha256: "1".repeat(64),
  markerHandleSha256: "2".repeat(64),
  markerSha256: "3".repeat(64),
  stagingHandleSha256: "4".repeat(64),
  uploadDirectory: "inbox",
  uploadHandleSha256: "5".repeat(64),
};
const p = parseNfsAppendProfile(appendProfile);
const library = randomUUID(),
  generation = randomUUID(),
  folder = libraryPathKey([p.uploadDirectory]),
  identity = nfsAppendDirectoryIdentity(p, p.uploadHandleSha256);
const route =
  "/api/v1/external-libraries/" +
  library +
  "/folders/" +
  folder +
  "/nfs-append";
const hash = (v: string) => createHash("sha256").update(v).digest("hex");
const make = () => ({
  operationId: randomUUID(),
  finalName: "new.txt",
  size: "3",
  sha256: hash("abc"),
});
pg("pinned owner append HTTP transport on isolated PG", () => {
  let app: INestApplication, db: DataSource;
  const legacyAccount = jest.fn().mockResolvedValue({ legacy: true });
  let resolution = 0,
    refreshes = 0,
    readiness = 0,
    readyAllowed = true,
    nameExists = false;
  beforeAll(async () => {
    if (
      !/^\/tmp\/hc110-nfs-append-ops-pg\.[A-Za-z0-9]+\/socket$/.test(
        socket ?? "",
      )
    )
      throw Error("refusing non-fixture database");
    db = await new DataSource({
      type: "postgres",
      host: socket,
      port: 55439,
      username: "fixture",
      database: "postgres",
      entities: [],
    }).initialize();
    await db.query(`CREATE TABLE users(id INTEGER PRIMARY KEY,"isActive" boolean NOT NULL,"sessionVersion" bigint NOT NULL,"legacyAccessRevoked" boolean NOT NULL,role text NOT NULL);
      CREATE TABLE upload_admission_settings(id int PRIMARY KEY,manual_paused boolean NOT NULL); INSERT INTO upload_admission_settings VALUES(1,false)`);
    await createLibraryTables(db.manager);
    await createNfsAppendOperationsSchema(db.manager);
    const m = await Test.createTestingModule({
      controllers: [NfsAppendUploadController, ExternalLibrariesController],
      providers: [
        NfsAppendUploadService,
        { provide: ExternalLibrariesService, useValue: {} },
        { provide: ExternalLibraryGuestService, useValue: {} },
        {
          provide: ExternalLibraryUploadsService,
          useValue: { account: legacyAccount },
        },
        { provide: DataSource, useValue: db },
        {
          provide: NFS_APPEND_UPLOAD_TARGET,
          useValue: {
            resolveAppendUploadTarget: async (
              actor: UserInfo,
              id: string,
              key: string,
            ) => {
              resolution++;
              if (id !== library || key !== folder)
                throw new NotFoundException();
              return db.transaction(async (manager) => {
                await assertNfsActor(manager, actor);
                const access = await readLibraryAccess(manager, id);
                if (!access?.canUpload(key, String(actor.userId)))
                  throw new NotFoundException();
                return p;
              });
            },
            resolveAppendCancellationTarget: async (
              actor: UserInfo,
              id: string,
              key: string,
            ) => {
              if (id !== library || key !== folder)
                throw new NotFoundException();
              await db.transaction((manager) => assertNfsActor(manager, actor));
              return p;
            },
            knownAppendName: async () => nameExists,
            assertAppendWriterReady: async () => {
              readiness++;
              if (!readyAllowed) throw new ServiceUnavailableException();
            },
            refreshAfterNfsAppend: async () => {
              refreshes++;
              return false;
            },
          },
        },
      ],
    })
      .overrideGuard(JwtGuard)
      .useValue({
        canActivate(ctx: ExecutionContext) {
          const req = ctx.switchToHttp().getRequest();
          const id = req.headers.authorization;
          if (id !== "Bearer fixture-one" && id !== "Bearer fixture-two")
            throw new UnauthorizedException();
          req.user = {
            userId: id.endsWith("one") ? 1 : 2,
            email: "fixture@example.test",
            sessionVersion: "1",
          };
          return true;
        },
      })
      .compile();
    app = m.createNestApplication();
    app.setGlobalPrefix("api/v1");
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.init();
  });
  beforeEach(async () => {
    resolution = 0;
    refreshes = 0;
    readiness = 0;
    readyAllowed = true;
    nameExists = false;
    legacyAccount.mockClear();
    await db.query(
      `TRUNCATE external_library_replacement_captures,external_library_management_refusals,external_library_management_operations,nfs_append_operations,external_library_acl,external_library_nodes,external_libraries,users; UPDATE upload_admission_settings SET manual_paused=false; INSERT INTO users VALUES(1,true,1,false,'USER'),(2,true,1,false,'USER')`,
    );
    await db.query(
      "INSERT INTO external_libraries(id,name,source_identity,generation) VALUES($1,'test',$2,$3)",
      [library, p.identity, generation],
    );
    await db.query(
      "INSERT INTO external_library_nodes VALUES($1,$2,decode($3,'hex'),decode($4,'hex'),$5,'folder',$6,NULL)",
      [
        library,
        generation,
        folder,
        libraryPathKey([]),
        [p.uploadDirectory],
        identity,
      ],
    );
    await db.query(
      "INSERT INTO external_library_acl(library_id,path_key,folder_identity,read_mode,upload_users) VALUES($1,decode($2,'hex'),$3,'all',ARRAY[1,2])",
      [library, folder, identity],
    );
  });
  afterAll(async () => {
    if (app) await app.close();
    if (db?.isInitialized) {
      await db.query(
        "DROP TABLE IF EXISTS external_library_replacement_captures,external_library_management_refusals,external_library_management_operations,nfs_append_operations,external_library_acl,external_library_nodes,external_libraries,users,upload_admission_settings",
      );
      await db.destroy();
    }
  });
  afterEach(() => jest.restoreAllMocks());
  const http = () => request(app.getHttpServer());
  const mutate = (url: string, action: string, revision: string) =>
    http()
      .post(route.replace(/nfs-append$/, "upload"))
      .set("X-HomeCloud-NFS-Append-Action", action)
      .set(
        "X-HomeCloud-NFS-Append-Operation",
        url.slice(url.lastIndexOf("/") + 1),
      )
      .set("X-HomeCloud-NFS-Append-Revision", revision);
  async function reserve(o = make()) {
    const response = await http()
      .post(route)
      .set("Authorization", "Bearer fixture-one")
      .send(o)
      .expect(200);
    expect(response.headers["cache-control"]).toContain("no-store");
    return { o, url: route + "/" + o.operationId };
  }
  it("capture metadata endpoints require exact host enrollment and isolate owner and protocol", async () => {
    const capRoute = route + "/capture";
    const o = { ...make(), size: String(12 * 1024 ** 3) };
    const envName = "HOMECLOUD_EXTERNAL_LIBRARY_NFS_APPEND_CAPTURE_SOURCES";
    const prior = process.env[envName];
    const channel = jest
      .spyOn(writerClient, "openCaptureWriterChannel")
      .mockResolvedValue({
        generationId: randomUUID(),
        close: jest.fn(),
        dispatch: jest.fn(),
      });
    jest
      .spyOn(generationRegistry, "assertActiveNfsAppendGeneration")
      .mockResolvedValue(undefined);
    try {
      delete process.env[envName];
      await http()
        .post(capRoute)
        .set("Authorization", "Bearer fixture-one")
        .send(o)
        .expect(404);
      expect(channel).not.toHaveBeenCalled();
      process.env[envName] = JSON.stringify([
        {
          protocol: "append-resumable-v1",
          sourceIdentity: p.identity,
          rootHandleSha256: p.rootHandleSha256,
          markerHandleSha256: p.markerHandleSha256,
          markerSha256: p.markerSha256,
          stagingHandleSha256: p.stagingHandleSha256,
          uploadHandleSha256: p.uploadHandleSha256,
        },
      ]);
      const reserved = await http()
        .post(capRoute)
        .set("Authorization", "Bearer fixture-one")
        .send(o)
        .expect(200);
      expect(reserved.body).toMatchObject({
        operationId: o.operationId,
        confirmedBytes: "0",
        state: "initializing",
        active: false,
      });
      expect(JSON.stringify(reserved.body)).not.toContain(o.sha256);
      await http()
        .get(capRoute + "/" + o.operationId)
        .set("Authorization", "Bearer fixture-two")
        .expect(404);
      await http()
        .get(route + "/" + o.operationId)
        .set("Authorization", "Bearer fixture-one")
        .expect(404);
      const own = await http()
        .get(capRoute + "/" + o.operationId)
        .set("Authorization", "Bearer fixture-one")
        .expect(200);
      expect(own.body).toEqual(reserved.body);
      const list = await http()
        .get(capRoute)
        .set("Authorization", "Bearer fixture-one")
        .expect(200);
      expect(list.body).toEqual([reserved.body]);
      const other = await http()
        .get(capRoute)
        .set("Authorization", "Bearer fixture-two")
        .expect(200);
      expect(other.body).toEqual([]);
      await mutate(capRoute + "/" + o.operationId, "capture-chunk", "0")
        .set("Authorization", "Bearer fixture-one")
        .set("X-HomeCloud-NFS-Append-Protocol", "append-resumable-v1")
        .set("X-HomeCloud-NFS-Append-Offset", "0")
        .set("X-HomeCloud-NFS-Append-Part-SHA256", hash("abc"))
        .set("Content-Type", "application/octet-stream")
        .send(Buffer.from("abc"))
        .expect(409);
      const cancelled = await mutate(
        capRoute + "/" + o.operationId,
        "capture-cancel",
        "0",
      )
        .set("Authorization", "Bearer fixture-one")
        .set("X-HomeCloud-NFS-Append-Protocol", "append-resumable-v1")
        .send({ revision: "0" })
        .expect(200);
      expect(cancelled.body).toMatchObject({ state: "cancelled" });
      expect(legacyAccount).not.toHaveBeenCalled();
    } finally {
      if (prior === undefined) delete process.env[envName];
      else process.env[envName] = prior;
    }
  });
  it("legacy exact owner path is unchanged, partial/mixed v3 never reaches either publisher, old v3 body path is gone", async () => {
    const body = Buffer.from("abc"),
      path = route.replace(/nfs-append$/, "upload");
    const legacy = await http()
      .post(path)
      .set("Authorization", "Bearer fixture-one")
      .set("X-Upload-Request", make().operationId)
      .set("X-Upload-Name", "legacy.bin")
      .set("Content-Type", "application/octet-stream")
      .send(body)
      .expect(201);
    expect(legacy.body).toEqual({ legacy: true });
    expect(legacyAccount).toHaveBeenCalledTimes(1);
    expect(resolution).toBe(0);
    const o = make();
    await http()
      .post(path)
      .set("Authorization", "Bearer fixture-one")
      .set("X-HomeCloud-NFS-Append-Action", "stage")
      .set("Content-Type", "application/octet-stream")
      .send(body)
      .expect(400);
    await mutate(route + "/" + o.operationId, "stage", "0")
      .set("Authorization", "Bearer fixture-one")
      .set("X-Upload-Name", "legacy.bin")
      .set("Content-Type", "application/octet-stream")
      .send(body)
      .expect(400);
    await http()
      .post(route + "/" + o.operationId + "/body?revision=0")
      .set("Authorization", "Bearer fixture-one")
      .set("Content-Type", "application/octet-stream")
      .send(body)
      .expect(404);
    expect(legacyAccount).toHaveBeenCalledTimes(1);
    expect(resolution).toBe(0);
  });
  it("only JWT guard + registered target + DB owner can reserve and inspect; no caller owner/hash/path leakage", async () => {
    const o = make();
    await http().post(route).send(o).expect(401);
    expect(resolution).toBe(0);
    await http()
      .post(route)
      .set("Authorization", "Bearer fixture-one")
      .send({ ...o, ownerId: "2" })
      .expect(400);
    const { url } = await reserve(o);
    const own = await http()
      .get(url)
      .set("Authorization", "Bearer fixture-one")
      .expect(200);
    expect(own.body).toEqual({
      operationId: o.operationId,
      name: o.finalName,
      size: "3",
      revision: "0",
      state: "ready",
    });
    await http()
      .get(url)
      .set("Authorization", "Bearer fixture-two")
      .expect(404);
    await http()
      .get(url.replace(folder, "a".repeat(64)))
      .set("Authorization", "Bearer fixture-one")
      .expect(404);
    await db.query("UPDATE external_library_acl SET upload_users=ARRAY[2]");
    await http()
      .get(url)
      .set("Authorization", "Bearer fixture-one")
      .expect(404);
    await mutate(url, "advance", "0")
      .set("Authorization", "Bearer fixture-one")
      .send({ revision: "0" })
      .expect(404);
  });
  it("exact Content-Length, request type and revision before body dispatch, owner-only advance and no duplicate retry", async () => {
    const { o, url } = await reserve(),
      repo = new AppendOperationRepository(db);
    const stage = jest
      .spyOn(NfsAppendWriteService.prototype, "stage")
      .mockImplementation(async (profile, ref, revision, body) => {
        expect(ref).toEqual({ operationId: o.operationId, ownerId: "1" });
        expect(revision).toBe("0");
        let bytes = "";
        for await (const b of body) bytes += b.toString();
        expect(bytes).toBe("abc");
        return {
          ...(await repo.load(profile, ref))!,
          phase: "prepared",
          revision: "2",
          stageAllowed: false,
        };
      });
    const good = () =>
      mutate(url, "stage", "0")
        .set("Authorization", "Bearer fixture-one")
        .set("Content-Type", "application/octet-stream");
    await good().send(Buffer.from("ab")).expect(400);
    await mutate(url, "stage", "6")
      .set("Authorization", "Bearer fixture-one")
      .set("Content-Type", "application/octet-stream")
      .send(Buffer.from("abc"))
      .expect(409);
    await mutate(url, "stage", "0")
      .set("Authorization", "Bearer fixture-two")
      .set("Content-Type", "application/octet-stream")
      .send(Buffer.from("abc"))
      .expect(404);
    expect(stage).not.toHaveBeenCalled();
    const response = await good().send(Buffer.from("abc")).expect(200);
    expect(response.body.state).toBe("prepared");
    expect(stage).toHaveBeenCalledTimes(1);
    expect(refreshes).toBe(0);
    await mutate(url, "advance", "0")
      .set("Authorization", "Bearer fixture-one")
      .send({ revision: "0", action: "link" })
      .expect(400);
    await db.query('UPDATE users SET "sessionVersion"=2 WHERE id=1');
    await good().send(Buffer.from("abc")).expect(404);
    expect(stage).toHaveBeenCalledTimes(1);
  });
  it("fails closed before reserve absent approved writer; cancellation only exact owner empty CAS even after ACL withdrawal", async () => {
    readyAllowed = false;
    const o = make();
    await http()
      .post(route)
      .set("Authorization", "Bearer fixture-one")
      .send(o)
      .expect(503);
    expect(readiness).toBe(1);
    expect(
      await db.query("SELECT operation_id FROM nfs_append_operations"),
    ).toEqual([]);
    readyAllowed = true;
    const { url } = await reserve(o);
    await db.query("UPDATE external_library_acl SET upload_users=ARRAY[2]");
    const cancel = (owner: string, revision: string) =>
      mutate(url, "cancel", revision)
        .set("Authorization", "Bearer fixture-" + owner)
        .send({ revision });
    await cancel("two", "0").expect(404);
    await cancel("one", "1").expect(409);
    const first = await cancel("one", "0").expect(200);
    expect(first.body.state).toBe("cancelled");
    const again = await cancel("one", "0").expect(200);
    expect(again.body).toEqual(first.body);
    await db.query("UPDATE external_library_acl SET upload_users=ARRAY[1,2]");
    await mutate(url, "stage", first.body.revision)
      .set("Authorization", "Bearer fixture-one")
      .set("Content-Type", "application/octet-stream")
      .send(Buffer.from("abc"))
      .expect(409);
    const prior = await http()
      .post(route)
      .set("Authorization", "Bearer fixture-one")
      .send(o)
      .expect(200);
    expect(prior.body.state).toBe("cancelled");
    expect(readiness).toBe(2);
  });
  it("live/unknown claim never cancels; only trusted retired generation clears to uncertain inspect", async () => {
    const { o, url } = await reserve(),
      who = { userId: 1, email: "fixture@example.test", sessionVersion: "1" };
    const a = createNfsAppendAdmission(p, who, library),
      repo = new AppendOperationRepository(db, undefined, a.stage, a.reserve);
    const ref = { operationId: o.operationId, ownerId: "1" },
      claimed = await repo.claim(p, ref, "0", randomUUID(), "stage");
    await mutate(url, "cancel", claimed.revision)
      .set("Authorization", "Bearer fixture-one")
      .send({ revision: claimed.revision })
      .expect(409);
    jest
      .spyOn(NfsAppendWriteService.prototype, "collectLost")
      .mockRejectedValue(Error("never observed close"));
    const retired = jest
      .spyOn(generationRegistry, "verifyRetiredNfsAppendGeneration")
      .mockResolvedValue(false);
    const next = () =>
      mutate(url, "advance", claimed.revision)
        .set("Authorization", "Bearer fixture-one")
        .send({ revision: claimed.revision });
    await next().expect(503);
    expect((await repo.load(p, ref))?.claim).toEqual(claimed.claim);
    retired.mockResolvedValue(true);
    const h = await next().expect(200);
    expect(h.body.state).toBe("inspect");
    expect((await repo.load(p, ref))?.claim).toBeNull();
    expect((await repo.load(p, ref))?.stageAllowed).toBe(false);
  });
  it("owner+exact signed target outstanding list works after ACL withdrawal, exposes only bounded metadata, never another owner's row", async () => {
    const first = await reserve(),
      second = await reserve(),
      foreign = make();
    await http()
      .post(route)
      .set("Authorization", "Bearer fixture-two")
      .send(foreign)
      .expect(200);
    await http().get(route).expect(401);
    await db.query("UPDATE external_library_acl SET upload_users=ARRAY[2]");
    const found = await http()
      .get(route)
      .set("Authorization", "Bearer fixture-one")
      .expect(200);
    expect(found.headers["cache-control"]).toContain("no-store");
    expect(found.body).toEqual(
      expect.arrayContaining([
        { operationId: first.o.operationId, revision: "0", state: "ready" },
        { operationId: second.o.operationId, revision: "0", state: "ready" },
      ]),
    );
    expect(found.body).toHaveLength(2);
    expect(JSON.stringify(found.body)).not.toContain(first.o.sha256);
    expect(JSON.stringify(found.body)).not.toContain(first.o.finalName);
    await http()
      .get(route.replace(folder, "a".repeat(64)))
      .set("Authorization", "Bearer fixture-one")
      .expect(404);
    await http()
      .get(first.url)
      .set("Authorization", "Bearer fixture-one")
      .expect(404);
    await mutate(first.url, "cancel", "0")
      .set("Authorization", "Bearer fixture-one")
      .send({ revision: "0" })
      .expect(200);
    const remaining = await http()
      .get(route)
      .set("Authorization", "Bearer fixture-one")
      .expect(200);
    expect(remaining.body).toEqual([
      { operationId: second.o.operationId, revision: "0", state: "ready" },
    ]);
    await db.query('UPDATE users SET "sessionVersion"=2 WHERE id=1');
    await http()
      .get(route)
      .set("Authorization", "Bearer fixture-one")
      .expect(404);
  });
  it("admin source labels distinguish enabled v3 capability from v2 and dormant v3 while retaining read-only", async () => {
    await db.query("UPDATE users SET role='ADMIN' WHERE id=1");
    const actor = {
      userId: 1,
      sessionVersion: "1",
      email: "fixture@example.test",
    } as UserInfo;
    const readonlyProfile = {
      version: 2,
      kind: "nfs4-readonly",
      key: "reader",
      server: "10.77.0.2",
      exportPath: "/",
      filesystemRoot: "/",
      minor: 2,
      security: "sys",
      rootHandleSha256: "6".repeat(64),
      markerSha256: "7".repeat(64),
    };
    const profiles = {
      HOMECLOUD_EXTERNAL_LIBRARY_NFS_SOURCES: JSON.stringify([readonlyProfile]),
      HOMECLOUD_EXTERNAL_LIBRARY_NFS_APPEND_SOURCES: JSON.stringify([
        appendProfile,
      ]),
    };
    const enabled = await new ExternalLibrariesService(
      db,
      new ConfigService({
        ...profiles,
        HOMECLOUD_EXTERNAL_LIBRARY_NFS_APPEND_UPLOAD_ENABLED: "1",
      }),
    ).adminView(actor);
    expect(enabled.sources.find((x) => x.key === "nas")).toMatchObject({
      readOnly: true,
      appendOnly: true,
    });
    expect(enabled.sources.find((x) => x.key === "reader")).toMatchObject({
      readOnly: true,
    });
    expect(enabled.sources.find((x) => x.key === "reader")).not.toHaveProperty(
      "appendOnly",
    );
    expect(enabled.libraries).toEqual([
      expect.objectContaining({
        id: library,
        readOnly: true,
        appendOnly: true,
      }),
    ]);
    const disabled = await new ExternalLibrariesService(
      db,
      new ConfigService(profiles),
    ).adminView(actor);
    expect(disabled.sources.find((x) => x.key === "nas")).not.toHaveProperty(
      "appendOnly",
    );
    expect(disabled.libraries[0]).not.toHaveProperty("appendOnly");
  });
  it("known positive name conflict refuses before writer readiness and reservation; exact prior ID remains idempotent", async () => {
    nameExists = true;
    const x = make();
    const response = await http()
      .post(route)
      .set("Authorization", "Bearer fixture-one")
      .send(x)
      .expect(409);
    expect(response.body.code).toBe("NFS_APPEND_NAME_EXISTS");
    expect(readiness).toBe(0);
    expect(
      await db.query("SELECT operation_id FROM nfs_append_operations"),
    ).toEqual([]);
    const absent = await http()
      .get(route + "/" + x.operationId)
      .set("Authorization", "Bearer fixture-one")
      .expect(404);
    expect(absent.body.code).toBe("NFS_APPEND_OPERATION_ABSENT");
    const hiddenTarget = await http()
      .get(route.replace(folder, "a".repeat(64)) + "/" + x.operationId)
      .set("Authorization", "Bearer fixture-one")
      .expect(404);
    expect(hiddenTarget.body).not.toHaveProperty("code");
    await db.query("UPDATE external_library_acl SET upload_users=ARRAY[2]");
    const revoked = await http()
      .get(route + "/" + x.operationId)
      .set("Authorization", "Bearer fixture-one")
      .expect(404);
    expect(revoked.body).not.toHaveProperty("code");
    const unauthenticated = await http()
      .get(route + "/" + x.operationId)
      .expect(401);
    expect(unauthenticated.body).not.toHaveProperty("code");
    await db.query("UPDATE external_library_acl SET upload_users=ARRAY[1,2]");
    expect(
      (
        await http()
          .get(route)
          .set("Authorization", "Bearer fixture-one")
          .expect(200)
      ).body,
    ).toEqual([]);

    nameExists = false;
    await reserve(x);
    nameExists = true;
    const retry = await http()
      .post(route)
      .set("Authorization", "Bearer fixture-one")
      .send(x)
      .expect(200);
    expect(retry.body.state).toBe("ready");
    expect(readiness).toBe(1);
  });
  it("positive conflict requires explicit discard kind and exact owner/revision; generic advance never discards", async () => {
    const x = make(),
      r = reserveAppend(p, { ...x, ownerId: "1" }),
      prepared = prepareAppend(p, r, {
        kind: "file",
        nlink: 1,
        handleSha256: "6".repeat(64),
        size: r.size,
        sha256: r.sha256,
      });
    const admission = { authorizationId: randomUUID(), accessRevision: "0" },
      intent = createAppendPublishIntent(p, prepared, admission);
    await db.query(
      `INSERT INTO nfs_append_operations(operation_id,owner_id,source_identity,stage_name,reservation,prepared,intent,admission,phase,stage_allowed,hold_reason,recovery,conflict_final_handle_sha256) VALUES($1,1,$2,$3,$4::jsonb,$5::jsonb,$6::jsonb,$7::jsonb,'publishing',false,'conflict','conflict-keep-stage',$8)`,
      [
        x.operationId,
        p.identity,
        r.stageName,
        JSON.stringify(r),
        JSON.stringify(prepared),
        JSON.stringify(intent),
        JSON.stringify({ ...admission, generationId: randomUUID() }),
        "7".repeat(64),
      ],
    );
    const repo = new AppendOperationRepository(db);
    const discard = jest
      .spyOn(NfsAppendWriteService.prototype, "discardConflict")
      .mockImplementation(async (profile, ref, revision) => {
        expect(ref).toEqual({ operationId: x.operationId, ownerId: "1" });
        expect(revision).toBe("0");
        return {
          ...(await repo.load(profile, ref))!,
          phase: "cancelled",
          revision: "2",
          holdReason: null,
          recovery: null,
          conflictDiscardApproved: true,
        };
      });
    const url = route + "/" + x.operationId;
    expect(
      (
        await http()
          .get(route)
          .set("Authorization", "Bearer fixture-one")
          .expect(200)
      ).body,
    ).toEqual([
      { operationId: x.operationId, revision: "0", state: "discard-conflict" },
    ]);
    expect(
      (
        await mutate(url, "advance", "0")
          .set("Authorization", "Bearer fixture-one")
          .send({ revision: "0" })
          .expect(200)
      ).body.state,
    ).toBe("discard-conflict");
    const cancel = (
      owner: string,
      body: { revision: string; kind?: string; foreignHandleSha256?: string },
    ) =>
      mutate(url, "cancel", body.revision)
        .set("Authorization", "Bearer fixture-" + owner)
        .send(body);
    await cancel("one", { revision: "0" }).expect(409);
    await cancel("one", {
      revision: "0",
      kind: "discard-conflict",
      foreignHandleSha256: "8".repeat(64),
    }).expect(400);
    await cancel("two", { revision: "0", kind: "discard-conflict" }).expect(
      404,
    );
    await cancel("one", { revision: "2", kind: "discard-conflict" }).expect(
      409,
    );
    expect(discard).not.toHaveBeenCalled();
    await db.query("UPDATE external_library_acl SET upload_users=ARRAY[2]");
    expect(
      (
        await cancel("one", { revision: "0", kind: "discard-conflict" }).expect(
          200,
        )
      ).body.state,
    ).toBe("cancelled-conflict");
    expect(discard).toHaveBeenCalledTimes(1);
  });
});
