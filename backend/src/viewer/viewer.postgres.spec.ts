import { INestApplication } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { JwtService } from "@nestjs/jwt";
import { Test } from "@nestjs/testing";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { NextFunction, Request, Response } from "express";
import request from "supertest";
import { DataSource } from "typeorm";
import { AuthService, Tokens } from "../auth/auth.service";
import { AuthController } from "../auth/auth.controller";
import { JwtPayload, JwtStrategy } from "../auth/jwt.strategy";
import { applySecurityMiddleware } from "../common/security.config";
import { UploadRateLimitService } from "../uploads/upload-rate-limit";
import { configureTrustedProxy } from "../common/trusted-proxy";
import { NestExpressApplication } from "@nestjs/platform-express";
import { hash } from "bcryptjs";
import { JwtGuard } from "../auth/guards/jwt.guard";
import { FileEntity } from "../entities/file.entity";
import { FolderEntity } from "../entities/folder.entity";
import { RefreshTokenEntity } from "../entities/refresh-token.entity";
import { ShareLinkEntity } from "../entities/share-link.entity";
import { StorageLocationEntity } from "../entities/storage-location.entity";
import { UploadChunkEntity } from "../entities/upload-chunk.entity";
import { UploadSessionEntity } from "../entities/upload-session.entity";
import { UploadWorkspaceEntity } from "../entities/upload-workspace.entity";
import { UserEntity } from "../entities/user.entity";
import { FilesService } from "../files/files.service";
import { BindViewerAuthFamilies1792832000000 } from "../migrations/1792832000000-BindViewerAuthFamilies";
import { CreateViewerCapabilities1792831900000 } from "../migrations/1792831900000-CreateViewerCapabilities";
import { StorageService } from "../storage/storage.service";
import { UsersService } from "../users/users.service";
import { ViewerController } from "./viewer.controller";
import { inspectViewerOriginal } from "./viewer-media";
import { viewerCredential, ViewerService } from "./viewer.service";

const databaseUrl = process.env.HOMECLOUD_TEST_DATABASE_URL;
const postgres = databaseUrl ? describe : describe.skip;
const prefix = "/api/v1/viewer";
const pdfHeader = "%PDF-1.7\n";
const pdfTail = "startxref\n9\n%%EOF\n";
const pdf = pdfHeader + "xref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 1 >>\n" + pdfTail;

interface Session {
  sessionId: string;
  cookie: string;
}

postgres("Viewer Core HTTP admission and streaming with PostgreSQL", () => {
  const schema = `viewer_${randomUUID().replace(/-/g, "")}`;
  let admin: DataSource;
  let db: DataSource;
  let app: INestApplication;
  let files: FilesService;
  let storage: StorageService;
  let auth: AuthService;
  let owner: UserEntity;
  let ownerTokens: Tokens;
  let otherTokens: Tokens;
  const jwt = new JwtService({ secret: "viewer-test-access-secret" });
  let other: UserEntity;
  let file: FileEntity;
  let folder: FolderEntity;
  let directory: string;
  let filename: string;
  let origin: string;
  let opened: number[];
  let serverClosed: (() => void) | undefined;

  beforeAll(async () => {
    admin = await new DataSource({ type: "postgres", url: databaseUrl }).initialize();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    db = await new DataSource({
      type: "postgres", url: databaseUrl, schema, synchronize: true,
      extra: { application_name: schema, options: `-c search_path=${schema}` },
      entities: [
        UserEntity, FileEntity, FolderEntity, RefreshTokenEntity, ShareLinkEntity,
        StorageLocationEntity, UploadWorkspaceEntity, UploadSessionEntity, UploadChunkEntity,
      ],
    }).initialize();
    const runner = db.createQueryRunner();
    try {
      await new CreateViewerCapabilities1792831900000().up(runner);
      // synchronize creates the entity column, so return this fixture to the
      // previous schema before exercising the real migration.
      await runner.query('ALTER TABLE refresh_tokens DROP COLUMN "authFamilyId"');
      await new BindViewerAuthFamilies1792832000000().up(runner);
    } finally {
      await runner.release();
    }

    directory = fs.mkdtempSync(path.join(os.tmpdir(), "homecloud-viewer-http-"));
    filename = path.join(directory, "fixture");
    storage = {
      resolveFilePath: (candidate: FileEntity) => candidate.storagePath,
      async probeViewerOriginal(candidate: FileEntity) {
        const fd = storage.openReadOnlyFileSecure(candidate.storagePath);
        try {
          return await inspectViewerOriginal(fd, candidate.contentGeneration);
        } finally {
          fs.closeSync(fd);
        }
      },
      openReadOnlyFileSecure: (name: string) => {
        // Test-only descriptor adapter. Production uses the pinned Linux storage boundary.
        if (name !== filename) throw new Error("Outside fixture");
        const fd = fs.openSync(name, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        opened.push(fd);
        return fd;
      },
    } as StorageService;
    files = new FilesService(db.getRepository(FileEntity), db.getRepository(FolderEntity),
      storage, {} as UsersService);
    const config = new ConfigService();
    const settings: Record<string, string> = {
      NODE_ENV: "production",
      FRONTEND_URL: "https://viewer.example",
      TRUSTED_PROXY_IP: "127.0.0.1",
      JWT_SECRET: "viewer-test-access-secret",
      JWT_REFRESH_SECRET: "viewer-test-refresh-secret",
    };
    jest.spyOn(config, "get").mockImplementation((name: string) => settings[name]);
    const users = db.getRepository(UserEntity);
    auth = new AuthService(users, db.getRepository(RefreshTokenEntity), jwt, config);

    const jwtStrategy = new JwtStrategy(users, config);
    const module = await Test.createTestingModule({
      controllers: [ViewerController, AuthController],
      providers: [
        { provide: ConfigService, useValue: config },
        { provide: FilesService, useValue: files },
        { provide: StorageService, useValue: storage },
        { provide: DataSource, useValue: db },
        { provide: AuthService, useValue: auth },
        { provide: JwtService, useValue: jwt },
        { provide: JwtStrategy, useValue: jwtStrategy },
        JwtGuard,
        ViewerService,
      ],
    }).compile();
    const express = module.createNestApplication<NestExpressApplication>();
    configureTrustedProxy(express, config);
    applySecurityMiddleware(express, config, {
      jwtService: jwt, jwtStrategy, uploads: new UploadRateLimitService(),
    });
    app = express;
    app.use((req: Request, res: Response, next: NextFunction) => {
      if (req.headers["x-viewer-test-stream"] === "1") res.once("close", () => serverClosed?.());
      next();
    });
    app.setGlobalPrefix("api/v1");
    await app.listen(0, "127.0.0.1");
    origin = await app.getUrl();
  }, 30_000);

  afterAll(async () => {
    await app?.close();
    if (db?.isInitialized) await db.destroy();
    if (admin?.isInitialized) {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.destroy();
    }
    if (directory) fs.rmSync(directory, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await db.query("TRUNCATE users, storage_locations RESTART IDENTITY CASCADE");
    const users = db.getRepository(UserEntity);
    const password = await hash("viewer-fixture", 4);
    owner = await users.save({ email: "viewer@example.com", password });
    other = await users.save({ email: "other@example.com", password });
    ownerTokens = await auth.login(owner.email, "viewer-fixture");
    otherTokens = await auth.login(other.email, "viewer-fixture");
    const [location] = await db.query(`
      INSERT INTO storage_locations (id, "displayName", type, "machineKey", "mountKey")
      VALUES ($1, 'fixture', 'legacy', 'fixture', 'fixture')
      RETURNING id
    `, [randomUUID()]);
    folder = await db.getRepository(FolderEntity).save({ name: "parent", userId: owner.id });
    await db.getRepository(FileEntity).save({
      name: "parent", userId: owner.id, folderId: folder.id, isFolder: true,
    });
    fs.writeFileSync(filename, pdf);
    file = await db.getRepository(FileEntity).save({
      name: "proof.svg", userId: owner.id, parentId: folder.id, size: pdf.length,
      storagePath: filename, storageLocationId: location.id, relativeObjectKey: "fixture",
      mimeType: "image/svg+xml",
    });
    opened = [];
  });

  const accessToken = (token: string) =>
    token === "owner" ? ownerTokens.accessToken :
      token === "other" ? otherTokens.accessToken : token;
  const prepare = (token = "owner") =>
    request(origin).post(`${prefix}/${file.id}/prepare`).set("Authorization", `Bearer ${accessToken(token)}`);
  const route = (session: Session, tail = "content") =>
    `${prefix}/${file.id}/${session.sessionId}/${tail}`;
  const content = (session: Session) => request(origin).get(route(session)).set("Cookie", session.cookie);
  const renew = (session: Session, token: string) =>
    request(origin).post(route(session, "renew")).set("Cookie", session.cookie)
      .set("Authorization", `Bearer ${accessToken(token)}`);

  const logout = (tokens: Tokens, refreshToken = tokens.refreshToken) =>
    request(origin).post("/api/v1/auth/logout")
      .set("Authorization", `Bearer ${tokens.accessToken}`).send({ refreshToken });

  async function session(token = "owner"): Promise<Session> {
    const response = await prepare(token).expect(200);
    const { sessionId } = response.body;
    expect(response.body).toEqual({
      sessionId, contentPath: `/viewer/${file.id}/${sessionId}/content`,
      name: "proof.svg", size: fs.statSync(filename).size, mimeType: "application/pdf",
      expiresInSeconds: 900,
    });
    const cookie = (response.headers["set-cookie"] as unknown as string[])[0];
    expect(cookie).toMatch(/; HttpOnly; Secure; SameSite=Strict$/);
    expect(cookie).toContain(`Path=${prefix}/${file.id}/${sessionId}/;`);
    return { sessionId, cookie: cookie.split(";")[0] };
  }

  it("isolates parallel sessions and supports repeated GET and HEAD with private attachment headers", async () => {
    await prepare("other").expect(404);
    await request(origin).post(`${prefix}/${file.id}/prepare`).expect(401);
    const [first, second] = await Promise.all([session(), session()]);
    expect(first.sessionId).not.toBe(second.sessionId);
    expect(first.cookie).not.toBe(second.cookie);
    await content({ ...first, cookie: second.cookie }).expect(404);
    await content(first).expect(200).expect("Content-Type", "application/pdf")
      .expect("Content-Disposition", /^attachment;/)
      .expect("Cache-Control", "private, no-store").expect("X-Content-Type-Options", "nosniff");
    await content(first).set("Range", "bytes=-4").expect(206)
      .expect("Content-Range", `bytes ${pdf.length - 4}-${pdf.length - 1}/${pdf.length}`);
    const head = await request(origin).head(route(first)).set("Cookie", first.cookie)
      .set("Range", "bytes=4-").expect(206).expect("Accept-Ranges", "bytes")
      .expect("Content-Length", String(pdf.length - 4));
    expect(head.text).toBeUndefined();
    await content(first).set("Range", `bytes=${pdf.length}-`).expect(416)
      .expect("Content-Range", `bytes */${pdf.length}`);
    await request(origin).delete(route(first, "session")).set("Cookie", first.cookie).expect(204);
    await content(first).expect(404);
    await content(second).expect(200);
  });

  it("blocks a logged-out JWT after rotation and preserves another login from the same IP", async () => {
    const sibling = await auth.login(owner.email, "viewer-fixture");
    const first = await session();
    const second = await session(sibling.accessToken);
    const rotated = await auth.refresh(owner.id, ownerTokens.refreshToken);
    await renew(first, sibling.accessToken).expect(404);
    await renew(first, rotated.accessToken).expect(200);
    // The signed session is authoritative even when the submitted refresh
    // token has already been removed or belongs to a different login.
    await logout(ownerTokens, sibling.refreshToken).expect(200);
    await prepare(ownerTokens.accessToken).expect(401);
    await prepare(rotated.accessToken).expect(401);
    await renew(first, rotated.accessToken).expect(401);
    await content(first).expect(404);
    await content(second).expect(200);
    await expect(auth.refresh(owner.id, rotated.refreshToken)).rejects.toThrow("Invalid refresh token");
    await expect(auth.refresh(owner.id, ownerTokens.refreshToken)).rejects.toThrow("Invalid refresh token");
    const siblingRotated = await auth.refresh(owner.id, sibling.refreshToken);
    await renew(second, siblingRotated.accessToken).expect(200);
  });

  it.each(["content", "end"])("bounds database lock waits for viewer %s", async action => {
    const active = await session();
    const blocker = db.createQueryRunner();
    await blocker.connect();

    try {
      await blocker.startTransaction();
      await blocker.query("LOCK TABLE viewer_capabilities IN ACCESS EXCLUSIVE MODE");
      const call = action === "content"
        ? content(active)
        : request(origin).delete(route(active, "session")).set("Cookie", active.cookie);
      expect((await call).status).toBe(503);
    } finally {
      if (blocker.isTransactionActive) await blocker.rollbackTransaction();
      await blocker.release();
    }

    await content(active).expect(200);
    await request(origin).delete(route(active, "session")).set("Cookie", active.cookie).expect(204);
    await content(active).expect(404);
  });

  it.each(["logout", "replacement"])("rechecks %s after inspecting storage outside the issuance transaction", async change => {
    let start!: () => void;
    let release!: () => void;
    const entered = new Promise<void>(resolve => { start = resolve; });
    const paused = new Promise<void>(resolve => { release = resolve; });
    const inspect = storage.probeViewerOriginal.bind(storage);
    const probe = jest.spyOn(storage, "probeViewerOriginal").mockImplementationOnce(async (...args) => {
      const result = await inspect(...args);
      start();
      await paused;
      return result;
    });
    const preparing = prepare().then(response => response);

    try {
      await entered;
      const [gate] = await db.transaction(manager => manager.query(
        "SELECT pg_try_advisory_xact_lock(1792831900) AS acquired",
      ));
      expect(gate.acquired).toBe(true);
      if (change === "logout") {
        await logout(ownerTokens).expect(200);
      } else {
        await db.getRepository(FileEntity).update(file.id, { contentGeneration: randomUUID() });
      }
      release();
      expect((await preparing).status).toBe(change === "logout" ? 401 : 404);
      expect(await db.query("SELECT id FROM viewer_capabilities")).toEqual([]);
    } finally {
      release();
      await preparing;
      probe.mockRestore();
    }
  });

  it("serializes concurrent logout, prepare and renew on the same owner", async () => {
    const first = await session();
    const blocker = db.createQueryRunner();
    await blocker.connect();
    await blocker.startTransaction();
    await blocker.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [owner.id]);
    const pending = Promise.all([logout(ownerTokens), prepare(), renew(first, "owner")]);

    let waiting = 0;
    try {
      const deadline = Date.now() + 3000;
      do {
        const [result] = await admin.query(
          "SELECT count(*)::int AS count FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock'",
          [schema],
        );
        waiting = result.count;
        if (waiting >= 3) break;
        await new Promise(resolve => setTimeout(resolve, 10));
      } while (Date.now() < deadline);
    } finally {
      await blocker.rollbackTransaction();
      await blocker.release();
    }

    const [closed, prepared, renewed] = await pending;
    expect(waiting).toBeGreaterThanOrEqual(3);
    expect(closed.status).toBe(200);
    expect([200, 401]).toContain(prepared.status);
    expect([200, 401]).toContain(renewed.status);
    await prepare().expect(401);
    await renew(first, "owner").expect(401);
    expect(await db.query("SELECT id FROM viewer_capabilities")).toEqual([]);
  });

  it("rejects expired, unsigned-for-this-server and legacy access credentials", async () => {
    const { sub, email, sv, sid } = jwt.verify<JwtPayload>(ownerTokens.accessToken);
    const claims = { sub, email, sv, tokenUse: "access" };
    await prepare(jwt.sign({ ...claims, sid }, { expiresIn: -1 })).expect(401);
    await prepare(jwt.sign({ ...claims, sid }, { secret: "incorrect", expiresIn: 60 })).expect(401);
    await prepare(jwt.sign(claims, { expiresIn: 60 })).expect(401);
    const unknownFamily = jwt.sign({ ...claims, sid: randomUUID() }, { expiresIn: 60 });
    const denied = await prepare(unknownFamily);
    expect(denied.status).toBe(401);
  });

  it("renews only an unexpired capability with JWT from its owner and rejects another backend epoch", async () => {
    const first = await session();
    const [stored] = await db.query('SELECT "expiresAt", "tokenHash" FROM viewer_capabilities');
    expect(stored.tokenHash).not.toBe(first.cookie.split("=")[1]);
    expect(new Date(stored.expiresAt).getTime() - Date.now()).toBeGreaterThan(890_000);
    await renew(first, "other").expect(404);
    await renew(first, "invalid").expect(401);
    await db.query('UPDATE viewer_capabilities SET "expiresAt"=NOW() + interval \'30 seconds\'');
    await renew(first, "owner").expect(200, { expiresInSeconds: 900 });
    const [renewed] = await db.query('SELECT "expiresAt" FROM viewer_capabilities');
    expect(new Date(renewed.expiresAt).getTime() - Date.now()).toBeGreaterThan(890_000);

    const restarted = new ViewerService(files, storage, db);
    const credential = viewerCredential(first.sessionId, file.id, first.cookie.split("=")[1]);
    await expect(restarted.access(credential)).rejects.toThrow("Viewer session unavailable");
    await db.query('UPDATE viewer_capabilities SET "expiresAt"=NOW() - interval \'1 second\'');
    await content(first).expect(404);
    await renew(first, "owner").expect(404);
    await session();
    expect(await db.query("SELECT id FROM viewer_capabilities")).toHaveLength(1);
  });

  it("limits simultaneous grants without counting another backend generation against the user's quota", async () => {
    await Promise.all(Array.from({ length: 8 }, () => session()));
    await prepare().expect(429);
    const restarted = new ViewerService(files, storage, db);
    await expect(restarted.prepare({
      userId: owner.id, email: owner.email, sessionVersion: owner.sessionVersion,
      authFamilyId: jwt.verify<JwtPayload>(ownerTokens.accessToken).sid,
    }, file.id)).resolves.toMatchObject({ mimeType: "application/pdf" });
  });

  it("does not revive a grant after a visibility change and subsequent restore", async () => {
    const first = await session();
    await db.transaction(async manager => {
      await manager.query('UPDATE folders SET "isDeleted"=true WHERE id=$1', [folder.id]);
      await manager.query('UPDATE folders SET "isDeleted"=false WHERE id=$1', [folder.id]);
      // The current schema's visibility triggers monotonically bump this owner generation.
      await manager.query('UPDATE users SET "previewVisibilityVersion"=2 WHERE id=$1', [owner.id]);
    });
    await content(first).expect(404);
    const restored = await content(await session());
    expect(restored.status).toBe(200);
  });

  it.each([
    ['UPDATE files SET "isDeleted"=true WHERE id=$1', "file"],
    ['UPDATE folders SET "isDeleted"=true WHERE id=$1', "folder"],
    ['UPDATE files SET "contentGeneration"=$2 WHERE id=$1', "generation"],
    ['UPDATE users SET "sessionVersion"=2 WHERE id=$1', "owner"],
    ['UPDATE users SET "isActive"=false WHERE id=$1', "owner"],
  ])("rejects GET and HEAD after %s", async (sql, subject) => {
    const first = await session();
    const args = subject === "folder" ? [folder.id] : subject === "owner" ? [owner.id] :
      subject === "generation" ? [file.id, randomUUID()] : [file.id];
    await db.query(sql, args);
    await content(first).expect(404);
    const head = await request(origin).head(route(first)).set("Cookie", first.cookie);
    expect(head.status).toBe(404);
  });

  it("fails closed on a replacement and rejects active content with an allowed file MIME", async () => {
    const first = await session();
    fs.renameSync(filename, filename + ".previous");
    fs.writeFileSync(filename, pdf);
    await content(first).expect(404);
    fs.writeFileSync(filename, "<svg/>");
    await db.query('UPDATE files SET "mimeType"=\'application/pdf\' WHERE id=$1', [file.id]);
    const denied = await prepare();
    expect(denied.status).toBe(415);
  });

  async function startPausedStream(first: Session) {
    return new Promise<http.IncomingMessage>((resolve, reject) => {
      const reading = http.get(origin + route(first), { headers: { Cookie: first.cookie, "X-Viewer-Test-Stream": "1" } }, response => {
        response.on("error", () => undefined);
        response.once("data", () => {
          response.pause();
          resolve(response);
        });
      });
      reading.on("error", reject);
    });
  }

  async function waitForClosedFd(fd: number) {
    for (let attempt = 0; attempt < 50; attempt++) {
      try {
        fs.fstatSync(fd);
      } catch (error) {
        if ((error as { code?: string }).code === "EBADF") return;
        throw error;
      }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error("Viewer descriptor remains open");
  }

  it.each(["disconnect", "logout"])("closes a live response and its FD on %s", async reason => {
    const size = 5 * 1024 ** 3;
    fs.truncateSync(filename, size);
    const fixtureFd = fs.openSync(filename, "r+");
    try {
      fs.writeSync(fixtureFd, pdfTail, size - pdfTail.length);
    } finally {
      fs.closeSync(fixtureFd);
    }
    const first = await session();
    await content(first).set("Range", `bytes=${size - 3}-`).expect(206)
      .expect("Content-Length", "3").expect("Content-Range", `bytes ${size - 3}-${size - 1}/${size}`);
    const closed = new Promise<void>(resolve => { serverClosed = resolve; });
    const response = await startPausedStream(first);
    const fd = opened.at(-1)!;
    try {
      expect(response.statusCode).toBe(200);
      expect(response.headers["content-length"]).toBe(String(size));
      if (reason === "logout") {
        await logout(ownerTokens).expect(200);
      } else {
        response.destroy();
      }
      await closed;
      await waitForClosedFd(fd);
      await content(first).set("Range", "bytes=0-0").expect(reason === "logout" ? 404 : 206);
      expect((await db.getRepository(UserEntity).findOneByOrFail({ id: owner.id })).sessionVersion)
        .toBe(owner.sessionVersion);
    } finally {
      serverClosed = undefined;
      response.destroy();
    }
  }, 9_000);

  it("shares the viewer IP budget across route spelling and keeps ordinary API limits", async () => {
    const peer = "192.0.2.41";
    const first = await session();
    const ipRequest = (url: string) => request(origin).get(url).set("X-Forwarded-For", peer);
    const alias = route(first).replace("/v1/viewer/", "/V1/Viewer/") + "/";
    const secondFile = await db.getRepository(FileEntity).save({
      name: file.name, size: file.size, storagePath: filename, mimeType: file.mimeType,
      userId: other.id, storageLocationId: file.storageLocationId, relativeObjectKey: "other-fixture",
    });
    const otherPrepared = await request(origin).post(`${prefix}/${secondFile.id}/prepare`)
      .set("X-Forwarded-For", peer).set("Authorization", `Bearer ${otherTokens.accessToken}`)
      .set("Origin", "https://viewer.example").expect("Access-Control-Allow-Origin", "https://viewer.example")
      .expect(200);
    expect(otherPrepared.body.mimeType).toBe("application/pdf");

    for (let index = 0; index < 299; index++) {
      const url = index % 2 === 0 ? alias : route(first);
      await ipRequest(`${url}?view=${index}`).set("Cookie", first.cookie)
        .set("Range", "bytes=0-0").expect(206);
    }
    await ipRequest(route(first)).expect("Cache-Control", "private, no-store")
      .expect("Retry-After", /^[1-9]\d*$/).expect(429);
    await ipRequest(alias + "?again=1").expect(429);
    await request(origin).get(route(first)).set("X-Forwarded-For", "192.0.2.42")
      .set("Cookie", first.cookie).set("Range", "bytes=0-0").expect(206);
    for (let index = 0; index < 100; index++) {
      await ipRequest("/api/v1/files").expect(404);
    }
    await ipRequest("/api/v1/files").expect(429);
  }, 20_000);

});
