import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, fstatSync, openSync, statSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { INestApplication } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { JwtService } from "@nestjs/jwt";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { DataSource, type Repository } from "typeorm";
import { JwtStrategy } from "../auth/jwt.strategy";
import { HttpExceptionFilter } from "../common/errors/http-exception.filter";
import type { UserEntity } from "../entities/user.entity";
import {
  ExternalLibrariesController,
  ExternalLibraryDownloadsController,
} from "./external-libraries.controller";
import { ExternalLibrariesService } from "./external-libraries.service";
import { parseExternalSources } from "./library-catalog";
import { LibraryDownloadTickets } from "./library-download-ticket";
import { ExternalLibraryGuestService } from "./library-guest.service";
import { libraryDescriptorIdentity } from "./library-scan";
import { LibrarySource } from "./library-source";
import {
  createLibraryTables,
  libraryPathKey,
  SqlLibrarySnapshotStore,
} from "./library-store";
import { ExternalLibraryUploadsService } from "./library-uploads.service";

const database = process.env.HOMECLOUD_TEST_DATABASE_URL;
const postgres = database ? describe : describe.skip;

postgres("external library original download over HTTP", () => {
  const schema = "download_" + randomUUID().replace(/-/g, "");
  const libraryId = randomUUID();
  const fixtureName = "notes.txt";
  const contents = Buffer.from("Operator-owned local notes\n");
  const fileId = libraryPathKey([fixtureName]);
  const rootId = libraryPathKey([]);
  const preparePath = `/api/v1/external-library-downloads/${libraryId}/${fileId}/prepare`;
  const policyPath = `/api/v1/external-libraries/admin/${libraryId}/folders/${rootId}/policy`;
  let app: INestApplication | undefined;
  let db: DataSource | undefined;
  let directory: string | undefined;
  let readerToken: string;
  let adminToken: string;
  let sourceIdentity: string;

  beforeAll(async () => {
    const root = (directory = await mkdtemp(join(tmpdir(), "hc-download-")));
    const file = join(root, fixtureName);
    await writeFile(file, contents);
    const rootStat = statSync(root, { bigint: true });
    const configuredRoot = "/external-libraries/test";
    const device = "/dev/test-volume";
    const enrollment = JSON.stringify([
      {
        key: "test",
        root: configuredRoot,
        source: device,
        filesystemRoot: "/",
        filesystemType: "ext4",
        filesystemUuid: randomUUID(),
        device: rootStat.dev.toString(),
        inode: rootStat.ino.toString(),
        birthtimeNs: rootStat.birthtimeNs.toString(),
      },
    ]);
    const registered = parseExternalSources(enrollment).get("test")!;
    sourceIdentity = registered.identity;
    // The test runner cannot mount an ext4 source. Only the OS mount/read port
    // is simulated; the service and HTTP stream use a real file descriptor.
    const source = new LibrarySource(registered.binding, {
      readMountInfo: () =>
        `41 22 8:17 / ${configuredRoot} ro,nodev - ext4 ${device} ro\n`,
      mountId: () => "41",
      identity: (fd) => fstatSync(fd, { bigint: true }),
      openRoot: () => openSync(root, "r"),
      openEntry: (_fd, name, directory) => {
        if (directory || name !== fixtureName)
          throw new Error("Unexpected fixture path");
        return openSync(file, "r");
      },
      close: closeSync,
    });

    const dataSource = (db = new DataSource({
      type: "postgres",
      url: database,
      extra: { options: `-c search_path=${schema}` },
    }));
    await dataSource.initialize();
    await dataSource.query(`CREATE SCHEMA "${schema}"`);
    await dataSource.transaction(async (manager) => {
      await manager.query(
        'CREATE TABLE users (id integer PRIMARY KEY,email text NOT NULL,"sessionVersion" bigint NOT NULL,"isActive" boolean NOT NULL,role text NOT NULL,"legacyAccessRevoked" boolean NOT NULL DEFAULT false)',
      );
      await createLibraryTables(manager);
      await manager.query(
        "CREATE TABLE user_favorites(user_id integer,target_key text,external_identity text,PRIMARY KEY(user_id,target_key))",
      );
    });
    const readerEmail = "reader@example.test";
    const adminEmail = "admin@example.test";
    await dataSource.query(
      "INSERT INTO users(id,email,\"sessionVersion\",\"isActive\",role) VALUES (1,$1,1,true,'USER'), (2,$2,1,true,'ADMIN')",
      [readerEmail, adminEmail],
    );
    await dataSource.query(
      "INSERT INTO external_libraries(id,name,source_identity) VALUES ($1,'Fixture library',$2)",
      [libraryId, sourceIdentity],
    );
    await new SqlLibrarySnapshotStore(dataSource, {
      id: libraryId,
      revision: "0",
      generation: null,
    }).publish(libraryId, {
      sourceIdentity,
      entries: [
        {
          path: [fixtureName],
          kind: "file",
          size: contents.length,
          identity: libraryDescriptorIdentity(
            statSync(file, { bigint: true }),
            "file",
          ),
        },
      ],
    });
    const secret = randomBytes(32).toString("hex");
    const config = new ConfigService({
      JWT_SECRET: secret,
      NODE_ENV: "production",
      HOMECLOUD_EXTERNAL_LIBRARY_SOURCES: enrollment,
    });
    const jwt = new JwtService({ secret });
    const sign = (sub: number, email: string) =>
      jwt.sign(
        { sub, email, sv: "1", tokenUse: "access" },
        { expiresIn: "5m" },
      );
    readerToken = sign(1, readerEmail);
    adminToken = sign(2, adminEmail);
    // Keep production JWT verification while querying the fixture's minimal
    // user table without synchronizing unrelated ORM entities and relations.
    const strategy = new JwtStrategy(
      {
        async findOne({ where }: { where: { id: number; isActive: boolean } }) {
          const [user] = await dataSource.query(
            'SELECT id,email,"sessionVersion","legacyAccessRevoked" FROM users WHERE id=$1 AND "isActive"=$2',
            [where.id, where.isActive],
          );
          return user ?? null;
        },
      } as Repository<UserEntity>,
      config,
    );
    const libraries = new ExternalLibrariesService(dataSource, config);
    jest.spyOn(libraries, "checkSource").mockImplementation((identity) => {
      if (identity !== sourceIdentity)
        throw new Error("Unexpected fixture identity");
      source.verify();
      return source;
    });
    const module = await Test.createTestingModule({
      controllers: [
        ExternalLibrariesController,
        ExternalLibraryDownloadsController,
      ],
      providers: [
        LibraryDownloadTickets,
        { provide: ExternalLibrariesService, useValue: libraries },
        { provide: ExternalLibraryUploadsService, useValue: {} },
        { provide: ExternalLibraryGuestService, useValue: {} },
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

  afterAll(async () => {
    await app?.close();
    if (db?.isInitialized) {
      await db.query(`DROP SCHEMA "${schema}" CASCADE`);
      await db.destroy();
    }
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  const http = () => request(app!.getHttpServer());
  const writePolicy = (readMode: "users" | "closed") =>
    http()
      .put(policyPath)
      .auth(adminToken, { type: "bearer" })
      .send({
        expectedIdentity: sourceIdentity,
        readMode,
        readUsers: readMode === "users" ? [1] : null,
        uploadUsers: null,
        publishUsers: null,
      })
      .expect(200);
  const prepare = () =>
    http().post(preparePath).auth(readerToken, { type: "bearer" });

  async function prepareTicket() {
    const response = await prepare().expect(200);
    // Supertest is loopback HTTP; carry the Secure cookie explicitly as the
    // browser would return it to the same route over production HTTPS.
    const header: unknown = response.headers["set-cookie"];
    const cookie = Array.isArray(header) ? header[0] : header;
    if (typeof cookie !== "string") throw new Error("Missing download cookie");
    return {
      path:
        "/api/v1" + (response.body as { downloadPath: string }).downloadPath,
      cookie: cookie.split(";", 1)[0]!,
    };
  }

  it("streams a permitted TXT as a sized attachment to the preparing session", async () => {
    await writePolicy("users");
    const ticket = await prepareTicket();
    const response = await http()
      .get(ticket.path)
      .set("Cookie", ticket.cookie)
      .expect(200)
      .expect("Content-Type", "application/octet-stream")
      .expect("Content-Length", String(contents.length))
      .expect("Content-Disposition", "attachment; filename*=UTF-8''notes.txt");
    expect(response.body).toEqual(contents);
  });

  it("denies a prepared GET and a new prepare after the admin revokes read access", async () => {
    await writePolicy("users");
    const ticket = await prepareTicket();
    await writePolicy("closed");
    const denied = await http()
      .get(ticket.path)
      .set("Cookie", ticket.cookie)
      .expect(404);
    expect(denied.headers["content-disposition"]).toBeUndefined();
    expect(denied.text).not.toContain(contents.toString().trim());
    await prepare().expect(404);
  });
  it("expires an ordinary local ticket rather than serve replacement bytes at same path", async () => {
    await writePolicy("users");
    const ticket = await prepareTicket(),
      file = join(directory!, fixtureName),
      replacement = Buffer.alloc(contents.length, 99);
    try {
      await writeFile(file, replacement);
      await db!.query(
        "UPDATE external_library_nodes SET identity=$1 WHERE library_id=$2 AND kind='file'",
        [
          libraryDescriptorIdentity(statSync(file, { bigint: true }), "file"),
          libraryId,
        ],
      );
      await http().get(ticket.path).set("Cookie", ticket.cookie).expect(404);
      const fresh = await prepareTicket();
      expect(
        (await http().get(fresh.path).set("Cookie", fresh.cookie).expect(200))
          .body,
      ).toEqual(replacement);
    } finally {
      await writeFile(file, contents);
      await db!.query(
        "UPDATE external_library_nodes SET identity=$1 WHERE library_id=$2 AND kind='file'",
        [
          libraryDescriptorIdentity(statSync(file, { bigint: true }), "file"),
          libraryId,
        ],
      );
    }
  });
  it("refuses a favorite ticket from a legacy session after bulk revocation", async () => {
    await writePolicy("users");
    const file = join(directory!, fixtureName);
    const identity = JSON.stringify([
      sourceIdentity,
      libraryDescriptorIdentity(statSync(file, { bigint: true }), "file"),
    ]);
    const version = createHash("sha256").update(identity).digest("hex");
    const key = `l-${libraryId}-${fileId}`;
    await db!.query("INSERT INTO user_favorites VALUES(1,$1,$2)", [
      key,
      identity,
    ]);
    try {
      const prepared = await prepare()
        .query({ favoriteVersion: version })
        .expect(200);
      await db!.query('UPDATE users SET "legacyAccessRevoked"=true WHERE id=1');
      const denied = await http()
        .get("/api/v1" + prepared.body.downloadPath)
        .set("Cookie", prepared.headers["set-cookie"][0].split(";", 1)[0])
        .expect(404);
      expect(denied.headers["content-disposition"]).toBeUndefined();
      expect(denied.text).not.toContain(contents.toString().trim());
      await prepare().query({ favoriteVersion: version }).expect(401);
    } finally {
      await db!.query(
        'UPDATE users SET "legacyAccessRevoked"=false WHERE id=1',
      );
      await db!.query("DELETE FROM user_favorites WHERE target_key=$1", [key]);
    }
  });
  it("binds a favorite preview/download to its original pin, including a replacement after preparing the ticket", async () => {
    await writePolicy("users");
    const file = join(directory!, fixtureName);
    const pin = () =>
      JSON.stringify([
        sourceIdentity,
        libraryDescriptorIdentity(statSync(file, { bigint: true }), "file"),
      ]);
    const old = pin();
    const version = createHash("sha256").update(old).digest("hex");
    const targetKey = `l-${libraryId}-${fileId}`;
    await db!.query("INSERT INTO user_favorites VALUES(1,$1,$2)", [
      targetKey,
      old,
    ]);
    const prepared = await prepare()
      .query({ favoriteVersion: version })
      .expect(200);
    const header = prepared.headers["set-cookie"][0];
    const url = "/api/v1" + prepared.body.downloadPath,
      cookie = header.split(";", 1)[0];
    try {
      const replacement = Buffer.alloc(contents.length, 88);
      await writeFile(file, replacement);
      await db!.query(
        "UPDATE external_library_nodes SET identity=$1 WHERE library_id=$2 AND kind='file'",
        [
          libraryDescriptorIdentity(statSync(file, { bigint: true }), "file"),
          libraryId,
        ],
      );
      await http().get(url).set("Cookie", cookie).expect(404);
      await prepare().query({ favoriteVersion: version }).expect(404);
      await db!.query(
        "UPDATE user_favorites SET external_identity=$1 WHERE target_key=$2",
        [pin(), targetKey],
      );
      await prepare().query({ favoriteVersion: version }).expect(404);
      const fresh = await prepareTicket();
      expect(
        (await http().get(fresh.path).set("Cookie", fresh.cookie).expect(200))
          .body,
      ).toEqual(replacement);
    } finally {
      await writeFile(file, contents);
      await db!.query(
        "UPDATE external_library_nodes SET identity=$1 WHERE library_id=$2 AND kind='file'",
        [
          libraryDescriptorIdentity(statSync(file, { bigint: true }), "file"),
          libraryId,
        ],
      );
      await db!.query("DELETE FROM user_favorites WHERE target_key=$1", [
        targetKey,
      ]);
    }
  });
});
