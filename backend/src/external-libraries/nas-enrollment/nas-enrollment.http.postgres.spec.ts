import { INestApplication } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { JwtService } from "@nestjs/jwt";
import { Test } from "@nestjs/testing";
import { TypeOrmModule } from "@nestjs/typeorm";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import { DataSource } from "typeorm";
import { HttpExceptionFilter } from "../../common/errors/http-exception.filter";
import { TransformInterceptor } from "../../common/interceptors/transform.interceptor";
import AppDataSource from "../../data-source";
import { UserEntity, UserRole } from "../../entities/user.entity";
import { RefreshTokenEntity } from "../../entities/refresh-token.entity";
import { ExternalLibrariesModule } from "../external-libraries.module";
import { NasEnrollmentBridge } from "./nas-enrollment.bridge";

const url = process.env.HOMECLOUD_TEST_DATABASE_URL;
const postgres = url ? describe : describe.skip;
postgres(
  "NAS administration over HTTP with live PostgreSQL authorization and a disposable file inlet",
  () => {
    const schema = "nas_admin_" + randomUUID().replace(/-/g, ""),
      root = "/api/v1/external-libraries/admin/nas";
    let app: INestApplication | undefined,
      setup: DataSource | undefined,
      base: string | undefined;
    afterAll(async () => {
      await app?.close();
      if (setup?.isInitialized) {
        try {
          await setup.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        } finally {
          await setup.destroy();
        }
      }
      if (base) await fs.rm(base, { recursive: true, force: true });
    });
    it("only the current operator can probe; preserves approved public errors and confirms the same verified NAS identity", async () => {
      setup = new DataSource({ type: "postgres", url });
      await setup.initialize();
      await setup.query(`CREATE SCHEMA "${schema}"`);
      base = await fs.realpath(
        await fs.mkdtemp(join(tmpdir(), "hc-nas-api-http-")),
      );
      const inbox = join(base, "inbox"),
        statusDir = join(base, "status"),
        statusPath = join(statusDir, "nas-enrollment.json"),
        target = join(inbox, "request.json");
      await fs.mkdir(inbox);
      await fs.chmod(inbox, 0o770);
      await fs.mkdir(statusDir);
      await fs.chmod(statusDir, 0o750);
      const { uid, gid } = await fs.stat(inbox);
      const store = new NasEnrollmentBridge(
        { inbox, statusDir },
        { rootUid: uid, backendUid: uid, backendGid: gid },
      );
      const publicStatus = {
        format: "homecloud-nas-enrollment-status-v1",
        enabled: true,
        state: "idle",
        allowedServers: ["192.168.20.25"],
        requestId: null,
        sourceKey: null,
        server: null,
        exportPath: null,
        mode: null,
        markerSha256: null,
        uploadDirectory: null,
        receiptSha256: null,
        reasonCode: null,
        updatedAt: null,
      };
      await fs.writeFile(statusPath, JSON.stringify(publicStatus));
      await fs.chmod(statusPath, 0o640);
      const mod = await Test.createTestingModule({
        imports: [
          ConfigModule.forRoot({
            isGlobal: true,
            ignoreEnvFile: true,
            ignoreEnvVars: true,
            load: [
              () => ({ JWT_SECRET: randomUUID(), UPDATE_ADMIN_USER_ID: "1" }),
            ],
          }),
          TypeOrmModule.forRoot({
            type: "postgres",
            url,
            schema,
            synchronize: true,
            retryAttempts: 0,
            entities: AppDataSource.options.entities,
            extra: {
              options: `-c search_path=${schema},public -c lock_timeout=5000 -c statement_timeout=15000`,
            },
          }),
          ExternalLibrariesModule,
        ],
      })
        .overrideProvider(NasEnrollmentBridge)
        .useValue(store)
        .compile();
      app = mod.createNestApplication();
      app.setGlobalPrefix("api/v1");
      app.useGlobalInterceptors(new TransformInterceptor());
      app.useGlobalFilters(new HttpExceptionFilter());
      await app.init();
      const db = mod.get(DataSource),
        users = db.getRepository(UserEntity),
        refresh = db.getRepository(RefreshTokenEntity),
        jwt = mod.get(JwtService);
      const actor = await users.save(
        users.create({
          email: "operator@example.test",
          password: "unused-test-field",
          role: UserRole.ADMIN,
        }),
      );
      const other = await users.save(
        users.create({
          email: "other@example.test",
          password: "unused-test-field",
          role: UserRole.ADMIN,
        }),
      );
      expect(actor.id).toBe(1);
      const sid = randomUUID(),
        selected = {
          mode: "append-only",
          sourceKey: "video",
          server: "192.168.20.25",
          exportPath: "/x",
          markerSha256: "a".repeat(64),
          uploadDirectory: "Входящие",
          serverDurability: "operator-confirmed-sync",
          exportIsolation: "operator-confirmed-no-alias",
        };
      const row = await refresh.save(
        refresh.create({
          userId: actor.id,
          authFamilyId: sid,
          tokenHash: randomUUID(),
          expiresAt: new Date(Date.now() + 60_000),
        }),
      );
      const bearer = (user: UserEntity, family?: string) =>
        "Bearer " +
        jwt.sign({
          sub: user.id,
          email: user.email,
          sv: user.sessionVersion,
          tokenUse: "access",
          ...(family ? { sid: family } : {}),
        });
      const token = bearer(actor, sid),
        http = request(app.getHttpServer());
      await http.get(root).expect(401);
      await http
        .get(root)
        .set("Authorization", bearer(other))
        .expect(403)
        .expect((r) => expect(r.body.code).toBe("ADMIN_REQUIRED"));
      await http
        .get(root)
        .set("Authorization", token)
        .expect(200)
        .expect("cache-control", /no-store/)
        .expect((r) => expect(r.body.data).toEqual(publicStatus));
      await http
        .post(root + "/probe?doNotReflect=private")
        .set("Authorization", token)
        .send({ ...selected, server: "10.1.2.3" })
        .expect(403)
        .expect((r) => {
          expect(r.body.code).toBe("ADDRESS_NOT_ALLOWED");
          expect(r.body.path).toBe(root + "/probe");
        });
      const post = await http
        .post(root + "/probe")
        .set("Authorization", token)
        .send(selected)
        .expect(202);
      const body = JSON.parse(await fs.readFile(target, "utf8"));
      expect(body.requestId).toBe(post.body.data.requestId);
      expect(body.action).toBe("probe");
      await http
        .post(root + "/probe")
        .set("Authorization", token)
        .send(selected)
        .expect(409)
        .expect((r) => expect(r.body.code).toBe("HOST_BUSY"));
      const receipt = {
        requestId: body.requestId,
        receiptSha256: "f".repeat(64),
      };
      await fs.writeFile(
        statusPath,
        JSON.stringify({
          ...publicStatus,
          state: "verified",
          ...receipt,
          mode: selected.mode,
          sourceKey: selected.sourceKey,
          server: selected.server,
          exportPath: selected.exportPath,
          markerSha256: selected.markerSha256,
          uploadDirectory: selected.uploadDirectory,
        }),
      );
      await fs.unlink(target);
      await http
        .get(root)
        .set("Authorization", token)
        .expect(200)
        .expect((r) =>
          expect(r.body.data).toMatchObject({
            state: "verified",
            ...receipt,
            uploadDirectory: "Входящие",
            markerSha256: selected.markerSha256,
          }),
        );
      await http
        .post(root + "/activate")
        .set("Authorization", token)
        .send({ ...receipt, receiptSha256: "e".repeat(64) })
        .expect(409)
        .expect((r) => expect(r.body.code).toBe("STALE_RECEIPT"));
      await http
        .post(root + "/activate")
        .set("Authorization", token)
        .send(receipt)
        .expect(202);
      expect(JSON.parse(await fs.readFile(target, "utf8"))).toEqual({
        format: "homecloud-nas-enrollment-v1",
        action: "activate",
        ...receipt,
      });
      await refresh.update(row.id, { revoked: true });
      await http.get(root).set("Authorization", token).expect(401);
    }, 30000);
  },
);
