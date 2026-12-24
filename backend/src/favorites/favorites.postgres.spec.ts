import { randomUUID } from "node:crypto";
import { INestApplication, ExecutionContext } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { DataSource } from "typeorm";
import request from "supertest";
import { JwtGuard } from "../auth/guards/jwt.guard";
import { ExternalLibrariesService } from "../external-libraries/external-libraries.service";
import { FavoritesController } from "./favorites.controller";
import { FavoritesService } from "./favorites.service";
import { CreateUserFavorites1792833300000 } from "../migrations/1792833300000-CreateUserFavorites";
import {
  libraryPathKey,
  createLibraryTables,
} from "../external-libraries/library-store";
import {
  statSync,
  openSync,
  closeSync,
  writeFileSync,
  mkdtempSync,
  rmSync,
  mkdirSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { libraryDescriptorIdentity } from "../external-libraries/library-scan";

const url = process.env.HOMECLOUD_TEST_DATABASE_URL;
const postgres = url ? describe : describe.skip;
postgres("Личные закладки: PostgreSQL и HTTP", () => {
  const schema = "favorites_" + randomUUID().replace(/-/g, "");
  const libraryId = randomUUID();
  const rootKey = libraryPathKey([]);
  const dirKey = libraryPathKey(["work"]);
  const fileKey = libraryPathKey(["work", "report.txt"]);
  const external = `l-${libraryId}-${fileKey}`;
  let admin: DataSource, db: DataSource, app: INestApplication;
  let disk: string, generation: string;
  const root = "/api/v1/favorites";
  const call = (method: "get" | "put" | "delete", key = "", owner = 1) => {
    const client = request(app.getHttpServer());
    return client[method](root + (key ? "/" + key : "")).set(
      "Authorization",
      "Bearer " + owner,
    );
  };
  beforeAll(async () => {
    admin = await new DataSource({ type: "postgres", url }).initialize();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    db = await new DataSource({
      type: "postgres",
      url,
      extra: { options: `-c search_path=${schema}` },
    }).initialize();
    await db.query(`
      CREATE TABLE users(id integer PRIMARY KEY,"isActive" boolean NOT NULL,"sessionVersion" bigint NOT NULL, "legacyAccessRevoked" boolean NOT NULL DEFAULT false);
      CREATE TABLE folders(id integer PRIMARY KEY,"userId" integer,"parentId" integer,"isDeleted" boolean,name text);
      CREATE TABLE files(id integer PRIMARY KEY,"userId" integer,"parentId" integer,"folderId" integer,"isFolder" boolean,"isDeleted" boolean,
        name text, size bigint, "mimeType" text, "updatedAt" timestamp);
    `);
    await createLibraryTables(db.manager);
    const runner = db.createQueryRunner();
    await new CreateUserFavorites1792833300000().up(runner);
    await runner.release();
    disk = mkdtempSync(join(tmpdir(), "hc-favorites-"));
    mkdirSync(join(disk, "work"));
    writeFileSync(join(disk, "work", "report.txt"), "fixture");
    const externalService = {
      checkSource: (identity: string) => {
        if (identity !== "test-source") throw new Error("offline");
        return {
          open: (parts: string[]) => {
            const fd = openSync(join(disk, ...parts), "r");
            return { fd, close: () => closeSync(fd) };
          },
        };
      },
    };
    const module = await Test.createTestingModule({
      controllers: [FavoritesController],
      providers: [
        FavoritesService,
        { provide: DataSource, useValue: db },
        { provide: ExternalLibrariesService, useValue: externalService },
      ],
    })
      .overrideGuard(JwtGuard)
      .useValue({
        canActivate(ctx: ExecutionContext) {
          const req = ctx.switchToHttp().getRequest();
          req.user = {
            userId: Number(req.headers.authorization?.replace("Bearer ", "")),
            sessionVersion: "1",
          };
          return true;
        },
      })
      .compile();
    app = module.createNestApplication();
    app.setGlobalPrefix("api/v1");
    await app.init();
  });
  beforeEach(async () => {
    await db.query(
      "TRUNCATE user_favorites, external_library_acl, external_library_nodes, external_libraries, files, folders, users CASCADE",
    );
    await db.query(`
      INSERT INTO users(id,"isActive","sessionVersion") VALUES (1,true,1),(2,true,1);
      INSERT INTO folders VALUES(10,1,NULL,false,'Folder');
      INSERT INTO files VALUES (100,1,NULL,10,true,false,'Folder',0,NULL,NOW()),
       (101,1,10,NULL,false,false,'Own.txt',12,'text/plain',NOW()),(201,2,NULL,NULL,false,false,'Foreign.txt',2,'text/plain',NOW());
    `);
    generation = randomUUID();
    await db.query(
      "INSERT INTO external_libraries(id,name,source_identity,generation) VALUES($1,'Library','test-source',$2)",
      [libraryId, generation],
    );
    const dir = join(disk, "work"),
      file = join(dir, "report.txt");
    writeFileSync(file, "fixture");
    await db.query(
      `INSERT INTO external_library_nodes(library_id,generation,path_key,parent_key,node_path,kind,identity,bytes) VALUES
      ($1,$2,decode($3,'hex'),decode($4,'hex'),ARRAY['work'],'folder',$5,NULL),
      ($1,$2,decode($6,'hex'),decode($3,'hex'),ARRAY['work','report.txt'],'file',$7,7)`,
      [
        libraryId,
        generation,
        dirKey,
        rootKey,
        libraryDescriptorIdentity(statSync(dir, { bigint: true }), "folder"),
        fileKey,
        libraryDescriptorIdentity(statSync(file, { bigint: true }), "file"),
      ],
    );
    await db.query(
      `INSERT INTO external_library_acl(library_id,path_key,folder_identity,read_mode,read_users)
      VALUES($1,decode($2,'hex'),'test-source','users',ARRAY[1])`,
      [libraryId, rootKey],
    );
  });
  afterAll(async () => {
    await app?.close();
    await db?.destroy();
    await admin?.query(`DROP SCHEMA "${schema}" CASCADE`);
    await admin?.destroy();
    if (disk) rmSync(disk, { recursive: true, force: true });
  });
  it("serializes concurrent repeated pins and never loses stored preferences during downgrade", async () => {
    const result = await Promise.all(
      Array.from({ length: 5 }, () => call("put", "f-101")),
    );
    expect(result.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    expect(await db.query("SELECT target_key FROM user_favorites")).toEqual([
      { target_key: "f-101" },
    ]);
    const runner = db.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      await expect(
        new CreateUserFavorites1792833300000().down(runner),
      ).rejects.toThrow("Cannot discard saved user favorites");
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }
    expect((await call("get")).body).toHaveLength(1);
  });

  it("uses a stable owner-object identity, survives rename and move, excludes trash and other users", async () => {
    await call("put", "f-101").expect(200);
    await call("get", "f-101").expect(200);
    await call("get", "f-101", 2).expect(404);
    await call("put", "f-101").expect(200);
    await call("put", "f-100").expect(200);
    await call("put", "f-201").expect(404);
    await call("put", "f-101", 2).expect(404);
    expect((await call("get")).body).toHaveLength(2);
    expect((await call("get", "", 2)).body).toEqual([]);
    await db.query(
      "UPDATE files SET name='Renamed.txt',\"parentId\"=NULL WHERE id=101",
    );
    expect(
      (await call("get")).body.find((x: { key: string }) => x.key === "f-101"),
    ).toMatchObject({ name: "Renamed.txt", parentId: null });
    await db.query('UPDATE folders SET "isDeleted"=true WHERE id=10');
    expect((await call("get")).body.map((x: { key: string }) => x.key)).toEqual(
      ["f-101"],
    );
    await db.query('UPDATE folders SET "isDeleted"=false WHERE id=10');
    expect((await call("get")).body).toHaveLength(2);
    await call("delete", "f-101", 2).expect(200);
    expect((await call("get")).body).toHaveLength(2);
    await db.query("DELETE FROM files WHERE id=101");
    expect((await call("get")).body).toHaveLength(1);
  });
  it("rechecks live external identity and ACL every time and lets only the owner remove a hidden pin", async () => {
    await call("put", external).expect(200);
    await call("put", external, 2).expect(404);
    expect((await call("get")).body[0]).toMatchObject({
      name: "report.txt",
      libraryId,
      nodeId: fileKey,
      parentNodeId: dirKey,
    });
    await db.query(
      "UPDATE external_library_acl SET read_mode='closed',read_users=NULL",
    );
    expect((await call("get")).body).toEqual([]);
    await call("get", external).expect(404);
    await call("delete", external, 2).expect(200);
    await db.query(
      "UPDATE external_library_acl SET read_mode='users',read_users=ARRAY[1]",
    );
    expect((await call("get")).body).toHaveLength(1);
    writeFileSync(join(disk, "work", "report.txt"), "replace");
    expect((await call("get")).body).toEqual([]);
    await call("get", external).expect(404);
    await call("put", external).expect(404);
    await call("delete", external).expect(200);
    expect(await db.query("SELECT * FROM user_favorites")).toEqual([]);
  });
  it("refuses an in-flight legacy principal after bulk session revocation without changing its version", async () => {
    await call("put", "f-101").expect(200);
    await db.query('UPDATE users SET "legacyAccessRevoked"=true WHERE id=1');
    await call("get").expect(404);
    await call("get", "f-101").expect(404);
    await call("put", "f-100").expect(404);
    await call("delete", "f-101").expect(404);
    expect(
      await db.query("SELECT target_key FROM user_favorites WHERE user_id=1"),
    ).toEqual([{ target_key: "f-101" }]);
    await call("get", "", 2).expect(200);
  });
  it("refuses inactive or revoked users, and drops preferences on user deletion", async () => {
    await call("put", "f-101").expect(200);
    await db.query('UPDATE users SET "sessionVersion"=2 WHERE id=1');
    await call("get").expect(404);
    await db.query("DELETE FROM users WHERE id=1");
    expect(await db.query("SELECT * FROM user_favorites")).toEqual([]);
  });
});
