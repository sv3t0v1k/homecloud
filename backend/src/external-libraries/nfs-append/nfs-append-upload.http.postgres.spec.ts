import { createHash, randomUUID } from "node:crypto";
import { Test } from "@nestjs/testing";
import {
  NotFoundException,
  UnauthorizedException,
  type ExecutionContext,
  type INestApplication,
} from "@nestjs/common";
import { DataSource } from "typeorm";
import request from "supertest";
import { JwtGuard } from "../../auth/guards/jwt.guard";
import { assertNfsActor } from "../nfs/nfs-library-adapter";
import { createExternalLibrarySchema } from "../library-schema-v1";
import { libraryPathKey, readLibraryAccess } from "../library-store";
import { parseNfsAppendProfile } from "./nfs-append-profile";
import { nfsAppendDirectoryIdentity } from "./nfs-append-directory-identity";
import { createNfsAppendOperationsSchema } from "./nfs-append-schema";
import { NfsAppendUploadController } from "./nfs-append-upload.controller";
import {
  NfsAppendUploadService,
  NFS_APPEND_UPLOAD_TARGET,
} from "./nfs-append-upload.service";
import { NfsAppendWriteService } from "./nfs-append-write-service";
import { AppendOperationRepository } from "./nfs-append-operations";
import type { UserInfo } from "../../auth/jwt.strategy";
const socket = process.env.HOMECLOUD_NFS_APPEND_TEST_PG_SOCKET,
  pg = socket ? describe : describe.skip;
const p = parseNfsAppendProfile({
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
});
const library = randomUUID(),
  generation = randomUUID(),
  folder = libraryPathKey([p.uploadDirectory]),
  identity = nfsAppendDirectoryIdentity(p, p.uploadHandleSha256);
const route =
  "/external-libraries/" + library + "/folders/" + folder + "/nfs-append";
const hash = (v: string) => createHash("sha256").update(v).digest("hex");
const make = () => ({
  operationId: randomUUID(),
  finalName: "new.txt",
  size: "3",
  sha256: hash("abc"),
});
pg("unregistered append HTTP controller on isolated PG", () => {
  let app: INestApplication, db: DataSource;
  let resolution = 0,
    refreshes = 0;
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
    await createExternalLibrarySchema(db.manager);
    await createNfsAppendOperationsSchema(db.manager);
    const m = await Test.createTestingModule({
      controllers: [NfsAppendUploadController],
      providers: [
        NfsAppendUploadService,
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
            assertAppendWriterReady: async () => {},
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
    await app.init();
  });
  beforeEach(async () => {
    resolution = 0;
    refreshes = 0;
    await db.query(
      `TRUNCATE nfs_append_operations,external_library_acl,external_library_nodes,external_libraries,users; UPDATE upload_admission_settings SET manual_paused=false; INSERT INTO users VALUES(1,true,1,false,'USER'),(2,true,1,false,'USER')`,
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
        "DROP TABLE IF EXISTS nfs_append_operations,external_library_acl,external_library_nodes,external_libraries,users,upload_admission_settings",
      );
      await db.destroy();
    }
  });
  afterEach(() => jest.restoreAllMocks());
  const http = () => request(app.getHttpServer());
  async function reserve(o = make()) {
    const response = await http()
      .post(route)
      .set("Authorization", "Bearer fixture-one")
      .send(o)
      .expect(200);
    expect(response.headers["cache-control"]).toContain("no-store");
    return { o, url: route + "/" + o.operationId };
  }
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
    await http()
      .post(url + "/advance")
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
      http()
        .post(url + "/body?revision=0")
        .set("Authorization", "Bearer fixture-one")
        .set("Content-Type", "application/octet-stream");
    await good().send(Buffer.from("ab")).expect(400);
    await http()
      .post(url + "/body?revision=6")
      .set("Authorization", "Bearer fixture-one")
      .set("Content-Type", "application/octet-stream")
      .send(Buffer.from("abc"))
      .expect(409);
    await http()
      .post(url + "/body?revision=0")
      .set("Authorization", "Bearer fixture-two")
      .set("Content-Type", "application/octet-stream")
      .send(Buffer.from("abc"))
      .expect(404);
    expect(stage).not.toHaveBeenCalled();
    const response = await good().send(Buffer.from("abc")).expect(200);
    expect(response.body.state).toBe("prepared");
    expect(stage).toHaveBeenCalledTimes(1);
    expect(refreshes).toBe(0);
    await http()
      .post(url + "/advance")
      .set("Authorization", "Bearer fixture-one")
      .send({ revision: "0", action: "link" })
      .expect(400);
    await db.query('UPDATE users SET "sessionVersion"=2 WHERE id=1');
    await good().send(Buffer.from("abc")).expect(404);
    expect(stage).toHaveBeenCalledTimes(1);
  });
});
