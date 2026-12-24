import { StorageRegistry, LEGACY_STORAGE_ID } from "../storage/storage-placement";
import { randomUUID, createHash } from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { DataSource, EntityManager } from "typeorm";
import { Test } from "@nestjs/testing";
import { ConfigService } from "@nestjs/config";
import {
  ExecutionContext,
  INestApplication,
  NotFoundException,
  UnauthorizedException,
} from "@nestjs/common";
import request from "supertest";
import { DownloadCapabilityService } from "./download-capability.service";
import { NativeDownloadsController } from "./native-downloads.controller";
import { FilesService } from "./files.service";
import { StorageService } from "../storage/storage.service";
import { JwtGuard } from "../auth/guards/jwt.guard";
import { CreateDownloadCapabilities1746825140000 } from "../migrations/1746825140000-CreateDownloadCapabilities";
import { NativeDownloadContinuation1792833100000 } from "../migrations/1792833100000-NativeDownloadContinuation";
import { assertVisibleAncestors } from "./file-visibility";

const databaseUrl = process.env.HOMECLOUD_TEST_DATABASE_URL;
const describeDatabase = databaseUrl ? describe : describe.skip;
describeDatabase(
  "Native download capability: real PostgreSQL and HTTP streaming",
  () => {
    const family = randomUUID();
    let includeFamily = false;
    const schema = `download_${randomUUID().replace(/-/g, "")}`;
    let admin: DataSource;
    let db: DataSource;
    let app: INestApplication;
    let service: DownloadCapabilityService;
    let root: string;
    let fixture: string;
    const config = new ConfigService({ NODE_ENV: "test" });
    beforeAll(async () => {
      admin = new DataSource({ type: "postgres", url: databaseUrl });
      await admin.initialize();
      await admin.query(`CREATE SCHEMA "${schema}"`);
      db = new DataSource({
        type: "postgres",
        url: databaseUrl,
        extra: { options: `-c search_path=${schema}` },
      });
      await db.initialize();
      await db.query(
        `CREATE TABLE users (id INTEGER PRIMARY KEY, "isActive" BOOLEAN NOT NULL, "sessionVersion" bigint NOT NULL DEFAULT 1)`,
      );
      await db.query(
        `CREATE TABLE files (
          id INTEGER PRIMARY KEY,
          "userId" INTEGER NOT NULL,
          "isDeleted" BOOLEAN NOT NULL,
          "isFolder" BOOLEAN NOT NULL,
          "parentId" INTEGER NULL,
          "folderId" INTEGER NULL
        )`,
      );
      await db.query(
        `CREATE TABLE folders (
          id INTEGER PRIMARY KEY,
          "userId" INTEGER NOT NULL,
          "parentId" INTEGER NULL,
          "isDeleted" BOOLEAN NOT NULL
        )`,
      );
      const runner = db.createQueryRunner();
      await new CreateDownloadCapabilities1746825140000().up(runner);
      await new NativeDownloadContinuation1792833100000().up(runner);
      await runner.release();
      await db.query('CREATE TABLE refresh_tokens (user_id integer, "authFamilyId" uuid, revoked boolean, expires_at timestamptz)');
      root = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), "hc-native-pg-")),
      );
      fixture = path.join(root, "fixture.bin");
      fs.writeFileSync(fixture, "native-stream-proof");
      service = new DownloadCapabilityService(db);
      const module = await Test.createTestingModule({
        controllers: [NativeDownloadsController],
        providers: [
          { provide: ConfigService, useValue: config },
          { provide: DownloadCapabilityService, useValue: service },
          {
            provide: StorageService,
            useValue: {
              resolveFilePath: (file: any) => new StorageRegistry(root).resolve(file),
              openReadOnlyFileSecure: (value: string) => {
                // Test-only FD adapter; production requires Linux openat2.
                const resolved = path.resolve(value);
                if (!resolved.startsWith(root + path.sep))
                  throw new Error("Outside storage");
                return fs.openSync(
                  resolved,
                  fs.constants.O_RDONLY |
                    fs.constants.O_NOFOLLOW |
                    fs.constants.O_NONBLOCK,
                );
              },
            },
          },
          {
            provide: FilesService,
            useValue: {
              withVisibleContentFile: async (
                userId: number,
                id: number,
                access: (file: any, manager: EntityManager) => Promise<unknown> | unknown,
              ) => db.transaction(async (manager) => {
                const owner = await manager.query(
                  'SELECT id FROM users WHERE id=$1 AND "isActive"=TRUE FOR SHARE',
                  [userId],
                );
                if (owner.length !== 1)
                  throw new NotFoundException("File not found");

                const [row] = await manager.query(
                  `SELECT * FROM files
                   WHERE id=$1 AND "userId"=$2
                     AND NOT "isDeleted" AND NOT "isFolder"`,
                  [id, userId],
                );
                if (!row)
                  throw new NotFoundException("File not found");

                await assertVisibleAncestors(
                  manager,
                  userId,
                  row.parentId ?? null,
                );

                return access({
                  ...row,
                  name: 'proof\r\n".bin',
                  storagePath: fixture,
                  storageLocationId: LEGACY_STORAGE_ID,
                  relativeObjectKey: "fixture.bin",
                  size: fs.statSync(fixture).size,
                  mimeType: "application/octet-stream",
                }, manager);
              }),
            },
          },
        ],
      })
        .overrideGuard(JwtGuard)
        .useValue({
          canActivate: (context: ExecutionContext) => {
            const req = context.switchToHttp().getRequest();
            if (req.headers.authorization !== "Bearer owner")
              throw new UnauthorizedException();
            req.user = includeFamily ? { userId: 1, authFamilyId: family, sessionVersion: "1" } : { userId: 1 };
            return true;
          },
        })
        .compile();
      app = module.createNestApplication();
      app.setGlobalPrefix("api/v1");
      await app.init();
    }, 30000);
    afterAll(async () => {
      await app?.close();
      if (root) fs.rmSync(root, { recursive: true, force: true });
      if (db?.isInitialized) await db.destroy();
      if (admin?.isInitialized) {
        await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
        await admin.destroy();
      }
    });
    beforeEach(async () => {
      includeFamily = false;
      await db.query(`TRUNCATE download_capabilities, files, folders, users, refresh_tokens CASCADE`);
      await db.query(`INSERT INTO refresh_tokens VALUES (1,$1,false,now()+interval '1 hour')`, [family]);
      await db.query(`INSERT INTO users VALUES (1, TRUE), (2, TRUE)`);
      await db.query(
        `INSERT INTO files (id, "userId", "isDeleted", "isFolder") VALUES (7, 1, FALSE, FALSE), (8, 2, FALSE, FALSE)`,
      );
    });
    const createNestedFile = async () => {
      await db.query(
        `INSERT INTO folders (id, "userId", "parentId", "isDeleted")
         VALUES (50, 1, NULL, FALSE), (51, 1, 50, FALSE)`,
      );
      await db.query(
        `INSERT INTO files
         (id, "userId", "isDeleted", "isFolder", "parentId", "folderId")
         VALUES (100, 1, FALSE, TRUE, NULL, 50),
                (101, 1, FALSE, TRUE, 50, 51)`,
      );
      await db.query(`UPDATE files SET "parentId"=51 WHERE id=7`);
    };

    const prepare = async () => {
      const res = await request(app.getHttpServer())
        .post("/api/v1/native-downloads/7/prepare")
        .set("Authorization", "Bearer owner")
        .expect(200);
      const cookie = String(res.headers["set-cookie"][0]).split(";")[0];
      expect(res.headers["set-cookie"][0]).toContain("HttpOnly");
      expect(res.headers["set-cookie"][0]).toContain("SameSite=Strict");
      expect(res.headers["set-cookie"][0]).toContain(
        "Path=/api/v1/native-downloads/7",
      );
      expect(res.body).toEqual({
        downloadPath: "/native-downloads/7",
        expiresInSeconds: 120,
      });
      expect(JSON.stringify(res.body)).not.toContain(cookie.split("=")[1]);
      return cookie;
    };
    const fetchRange = (cookie: string, range?: string, tag?: string) => {
      const req = request(app.getHttpServer()).get("/api/v1/native-downloads/7").set("Cookie", cookie);
      if (range) req.set("Range", range);
      if (tag) req.set("If-Range", tag);
      return req.buffer(true);
    };
    async function beginResumable() {
      includeFamily = true;
      const ticket = await prepare();
      const first = await fetchRange(ticket, "bytes=0-5").expect(206);
      const tag = first.headers.etag as string;
      expect(tag).toMatch(/^"[0-9a-f]{64}"$/);
      const rawCookie = (first.headers["set-cookie"] as unknown as string[]).find(s => s.startsWith("hc_native_resume="));
      expect(rawCookie).toMatch(/HttpOnly/);
      expect(rawCookie).toMatch(/SameSite=Strict/);
      return { cookie: rawCookie!.split(";")[0], tag, ticket, first };
    }
    it("combines original and resumed bytes after consuming the bootstrap cookie", async () => {
      const { cookie, tag, ticket, first } = await beginResumable();
      await fetchRange(ticket, "bytes=6-", tag).expect(404);
      const remaining = await fetchRange(cookie, "bytes=6-", tag).expect(206);
      expect(remaining.headers["content-range"]).toBe("bytes 6-18/19");
      expect(remaining.headers.etag).toBe(tag);
      expect(Buffer.concat([first.body,remaining.body])).toEqual(Buffer.from("native-stream-proof"));
    });
    it("rejects continuation for full replay, absent/wrong validator, zero range or a different resource", async () => {
      const { cookie, tag } = await beginResumable();
      for (const [range, validator] of [[undefined,tag], ["bytes=0-",tag], ["bytes=1-",undefined], ["bytes=1-",'"other"'], ["bytes=1-2,4-5",tag]]) {
        await fetchRange(cookie, range, validator).expect(404);
      }
      await fetchRange(cookie.replace(/.$/,"X"), "bytes=2-", tag).expect(404);
      await request(app.getHttpServer()).get("/api/v1/native-downloads/8").set("Cookie",cookie).set("Range","bytes=1-").set("If-Range",tag).expect(404);
      const empty = await fetchRange(cookie,"bytes=999-",tag).expect(416);
      expect(empty.headers["content-range"]).toBe("bytes */19");
    });
    it.each(["family", "version", "owner", "hidden", "expiry", "representation"])("refuses continuation after a change to %s", async change => {
      const { cookie, tag } = await beginResumable();
      if(change === "family") await db.query('UPDATE refresh_tokens SET revoked=true');
      if(change === "version") await db.query('UPDATE users SET "sessionVersion"=2 WHERE id=1');
      if(change === "owner") await db.query('UPDATE files SET "userId"=2 WHERE id=7');
      if(change === "hidden") await db.query('UPDATE files SET "isDeleted"=true WHERE id=7');
      if(change === "expiry") await db.query(`UPDATE download_capabilities SET "expiresAt"=NOW()-interval '1 second'`);
      if(change === "representation") fs.writeFileSync(fixture, "native-stream-CHANG");
      try { expect((await fetchRange(cookie,"bytes=2-",tag).expect(404)).status).toBe(404); }
      finally { if(change === "representation") fs.writeFileSync(fixture,"native-stream-proof"); }
    });
    it("at most one simultaneous GET exchanges a bootstrap ticket; HEAD and old secrets do not grant full replay", async () => {
      includeFamily = true;
      const ticket = await prepare();
      const head = await request(app.getHttpServer()).head("/api/v1/native-downloads/7").set("Cookie",ticket).expect(200);
      expect(head.headers.etag).toMatch(/^"[0-9a-f]{64}"$/);
      expect(head.headers["set-cookie"]).toBeUndefined();
      const attempts = await Promise.all(Array.from({length:6}, () => fetchRange(ticket, "bytes=0-4")));
      expect(attempts.map(x => x.status).sort()).toEqual([206,404,404,404,404,404]);
      const row = (await db.query("SELECT * FROM download_capabilities"))[0];
      const rawCookie = (attempts.find(x=>x.status===206)!.headers["set-cookie"] as unknown as string[]).find(x=>x.startsWith("hc_native_resume="))!;
      const secret = rawCookie.split(";")[0].split("=")[1];
      expect(JSON.stringify(row)).not.toContain(secret);
      expect(row.tokenHash).not.toBe(createHash("sha256").update(secret).digest("hex"));
      await fetchRange("hc_native_download="+secret).expect(404);
    });
    it("on an authorized initial GET, If-Range mismatch sends the current complete representation", async () => {
      const res = await fetchRange(await prepare(),"bytes=2-",'"outdated"').expect(200);
      expect(res.body).toEqual(Buffer.from("native-stream-proof"));
      expect(res.headers["content-range"]).toBeUndefined();
    });
    it("denies continuation on a different site, after account disable, after ancestor deletion or a new ticket", async () => {
      await createNestedFile();
      const { cookie, tag } = await beginResumable();
      await fetchRange(cookie,"bytes=3-",tag).set("Sec-Fetch-Site","cross-site").expect(404);
      await db.query('UPDATE users SET "isActive"=false WHERE id=1');
      await fetchRange(cookie,"bytes=3-",tag).expect(404);
      await db.query('UPDATE users SET "isActive"=true WHERE id=1');
      await db.query('UPDATE folders SET "isDeleted"=true WHERE id=50');
      await fetchRange(cookie,"bytes=3-",tag).expect(404);
      await db.query('UPDATE folders SET "isDeleted"=false WHERE id=50');
      await prepare();
      expect((await fetchRange(cookie,"bytes=3-",tag).expect(404)).status).toBe(404);
    });
    it("preserves an existing continuation when a revoked or stale login prepares the same file", async () => {
      const { cookie, tag } = await beginResumable();
      const revoked = randomUUID();
      await db.query("INSERT INTO refresh_tokens VALUES (1,$1,true,now()+interval '1 hour')", [revoked]);
      for (const login of [
        { authFamilyId: revoked, sessionVersion: "1" },
        { authFamilyId: family, sessionVersion: "2" },
        { authFamilyId: "invalid", sessionVersion: "1" },
      ]) {
        await expect(service.issue(1, 7, login)).rejects.toBeInstanceOf(NotFoundException);
        await fetchRange(cookie, "bytes=3-", tag).expect(206);
      }
    });
    it("discards scoped authorizations on downgrade and does not restore them on replay", async () => {
      await beginResumable();
      const runner = db.createQueryRunner(); await runner.connect(); await runner.startTransaction();
      try {
        const migration = new NativeDownloadContinuation1792833100000();
        await migration.down(runner);
        expect(await runner.query('SELECT * FROM download_capabilities')).toEqual([]);
        await migration.up(runner);
        expect(await runner.query('SELECT * FROM download_capabilities')).toEqual([]);
      } finally { await runner.rollbackTransaction(); await runner.release(); }
    });
    it("requires issuance authorization and denies another owner's resource", async () => {
      const unauthenticated = await request(app.getHttpServer())
        .post("/api/v1/native-downloads/7/prepare")
        .expect(401);
      expect(unauthenticated.body.statusCode).toBe(401);
      await request(app.getHttpServer())
        .post("/api/v1/native-downloads/8/prepare")
        .set("Authorization", "Bearer owner")
        .expect(404);
    });
    it("sets secure production host-only cookies and rejects missing/forged HTTP cookies", async () => {
      config.set("NODE_ENV", "production");
      try {
        const res = await request(app.getHttpServer())
          .post("/api/v1/native-downloads/7/prepare")
          .set("Authorization", "Bearer owner")
          .expect(200);
        const cookie = String(res.headers["set-cookie"][0]);
        expect(cookie).toContain("Secure");
        expect(cookie).not.toContain("Domain=");
      } finally {
        config.set("NODE_ENV", "test");
      }
      await request(app.getHttpServer())
        .get("/api/v1/native-downloads/7")
        .expect(404);
      await request(app.getHttpServer())
        .get("/api/v1/native-downloads/7")
        .set("Cookie", "hc_native_download=forged")
        .expect(404);
    });
    it("denies transferred/folder resources and never issues for a deleted file", async () => {
      const token = await service.issue(1, 7);
      await db.query(`UPDATE files SET "userId" = 2 WHERE id = 7`);
      await expect(service.authorize(token, 7, true)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      await db.query(
        `UPDATE files SET "userId" = 1, "isFolder" = TRUE WHERE id = 7`,
      );
      await expect(service.authorize(token, 7, true)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      await db.query(
        `UPDATE files SET "isFolder" = FALSE, "isDeleted" = TRUE WHERE id = 7`,
      );
      await request(app.getHttpServer())
        .post("/api/v1/native-downloads/7/prepare")
        .set("Authorization", "Bearer owner")
        .expect(404);
    });
    it("denies capability preparation below a deleted ancestor", async () => {
      await createNestedFile();
      await db.query(`UPDATE folders SET "isDeleted"=TRUE WHERE id=50`);

      await request(app.getHttpServer())
        .post("/api/v1/native-downloads/7/prepare")
        .set("Authorization", "Bearer owner")
        .expect(404);

      expect(await db.query(
        `SELECT * FROM download_capabilities`,
      )).toHaveLength(0);
    });

    it("denies native download after ancestor deletion", async () => {
      await createNestedFile();
      const cookie = await prepare();

      await db.query(`UPDATE folders SET "isDeleted"=TRUE WHERE id=50`);

      const denied = await request(app.getHttpServer())
        .get("/api/v1/native-downloads/7")
        .set("Cookie", cookie)
        .expect(404);

      expect(denied.headers["content-disposition"]).toBeUndefined();
    });

    it("denies capability preparation with a missing mirror", async () => {
      await createNestedFile();
      await db.query(`DELETE FROM files WHERE id=100`);

      const denied = await request(app.getHttpServer())
        .post("/api/v1/native-downloads/7/prepare")
        .set("Authorization", "Bearer owner")
        .expect(404);

      expect(denied.headers["set-cookie"]).toBeUndefined();
    });

    it("rejects an existing capability after ancestor deletion", async () => {
      await createNestedFile();
      const token = await service.issue(1, 7);

      await expect(service.authorize(token, 7, false))
        .resolves.toBe(1);

      await db.query(
        `UPDATE folders SET "isDeleted"=TRUE WHERE id=50`,
      );

      await expect(service.authorize(token, 7, false))
        .rejects.toBeInstanceOf(NotFoundException);

      await expect(service.authorize(token, 7, true))
        .rejects.toBeInstanceOf(NotFoundException);
    });

    it("rejects an existing capability when a mirror disappears", async () => {
      await createNestedFile();
      const token = await service.issue(1, 7);

      await db.query(`DELETE FROM files WHERE id=100`);

      await expect(service.authorize(token, 7, true))
        .rejects.toBeInstanceOf(NotFoundException);
    });

    it("rejects an existing capability with cyclic ancestry", async () => {
      await createNestedFile();
      const token = await service.issue(1, 7);

      await db.query(
        `UPDATE folders SET "parentId"=51 WHERE id=50`,
      );
      await db.query(
        `UPDATE files SET "parentId"=51 WHERE id=100`,
      );

      await expect(service.authorize(token, 7, true))
        .rejects.toBeInstanceOf(NotFoundException);
    });

    it("consumes a valid ticket even for an unsatisfiable Range", async () => {
      const cookie = await prepare();
      const deniedRange = await request(app.getHttpServer())
        .get("/api/v1/native-downloads/7")
        .set("Cookie", cookie)
        .set("Range", "bytes=999-")
        .expect(416);
      expect(deniedRange.headers["content-range"]).toBe(`bytes */${Buffer.byteLength("native-stream-proof")}`);
      await request(app.getHttpServer())
        .get("/api/v1/native-downloads/7")
        .set("Cookie", cookie)
        .expect(404);
    });
    it("streams native GET, permits HEAD first, consumes exactly once", async () => {
      const cookie = await prepare();
      await request(app.getHttpServer())
        .head("/api/v1/native-downloads/7")
        .set("Cookie", cookie)
        .expect(200);
      const res = await request(app.getHttpServer())
        .get("/api/v1/native-downloads/7")
        .set("Cookie", cookie)
        .buffer(true)
        .expect(200);
      expect(res.body).toEqual(Buffer.from("native-stream-proof"));
      expect(res.headers["content-length"]).toBe("19");
      expect(res.headers["cache-control"]).toBe("no-store");
      await request(app.getHttpServer())
        .get("/api/v1/native-downloads/7")
        .set("Cookie", cookie)
        .expect(404);
      expect(await db.query(`SELECT * FROM download_capabilities`)).toEqual([]);
    });
    it("supports first-GET Range and requires a fresh ticket for resume", async () => {
      const cookie = await prepare();
      const res = await request(app.getHttpServer())
        .get("/api/v1/native-downloads/7")
        .set("Cookie", cookie)
        .set("Range", "bytes=7-12")
        .buffer(true)
        .expect(206);
      expect(res.body).toEqual(Buffer.from("stream"));
      expect(res.headers["content-range"]).toBe("bytes 7-12/19");
      await request(app.getHttpServer())
        .get("/api/v1/native-downloads/7")
        .set("Cookie", cookie)
        .set("Range", "bytes=13-")
        .expect(404);
    });
    it("rejects forged, cross-resource, expired, deleted and inactive grants", async () => {
      const token = await service.issue(1, 7);
      await expect(
        service.authorize("0".repeat(64), 7, true),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(service.authorize(token, 8, true)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      await db.query(`UPDATE files SET "isDeleted" = TRUE WHERE id = 7`);
      await expect(service.authorize(token, 7, true)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      await db.query(`UPDATE files SET "isDeleted" = FALSE WHERE id = 7`);
      await db.query(`UPDATE users SET "isActive" = FALSE WHERE id = 1`);
      await expect(service.authorize(token, 7, true)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      await db.query(`UPDATE users SET "isActive" = TRUE WHERE id = 1`);
      await db.query(
        `UPDATE download_capabilities SET "expiresAt" = NOW() - INTERVAL '1 second'`,
      );
      await expect(service.authorize(token, 7, true)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
    it("admits exactly one concurrent replay and stores only the hash", async () => {
      const token = await service.issue(1, 7);
      const [stored] = await db.query(`SELECT * FROM download_capabilities`);
      expect(stored.tokenHash).toBe(
        createHash("sha256").update(token).digest("hex"),
      );
      expect(JSON.stringify(stored)).not.toContain(token);
      const results = await Promise.allSettled(
        Array.from({ length: 12 }, () => service.authorize(token, 7, true)),
      );
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    });
    it("bounds pending issuance, invalidates replaced grants and prunes expired rows", async () => {
      const old = await service.issue(1, 7);
      const fresh = await service.issue(1, 7);
      await expect(service.authorize(old, 7, false)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(await service.authorize(fresh, 7, false)).toBe(1);
      for (let id = 20; id < 27; id++) {
        await db.query(`INSERT INTO files (id, "userId", "isDeleted", "isFolder") VALUES ($1, 1, FALSE, FALSE)`, [id]);
        await service.issue(1, id);
      }
      await db.query(`INSERT INTO files (id, "userId", "isDeleted", "isFolder") VALUES (30, 1, FALSE, FALSE)`);
      await expect(service.issue(1, 30)).rejects.toMatchObject({ status: 429 });
      await db.query(
        `UPDATE download_capabilities SET "expiresAt" = NOW() - INTERVAL '1 second'`,
      );
      await service.issue(1, 30);
      expect(
        (await db.query(`SELECT * FROM download_capabilities`)).length,
      ).toBe(1);
    });
  },
);
