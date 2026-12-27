import { createHash, randomUUID } from "node:crypto";
import type { INestApplication, ExecutionContext } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Test } from "@nestjs/testing";
import { DataSource } from "typeorm";
import request from "supertest";
import { JwtGuard } from "../../auth/guards/jwt.guard";
import { ExternalLibrariesController } from "../external-libraries.controller";
import { ExternalLibrariesService } from "../external-libraries.service";
import { ExternalLibraryGuestService } from "../library-guest.service";
import { ExternalLibraryUploadsService } from "../library-uploads.service";
import { createExternalDeliverySchema } from "../library-delivery-schema-v1";
import { createNfsAppendOperationsSchema } from "../nfs-append/nfs-append-schema";
import {
  createLibraryTables,
  libraryPathKey,
  SqlLibrarySnapshotStore,
} from "../library-store";
import { parseExternalSources } from "../library-catalog";
import { DescriptorLibraryScan } from "../library-scan";
import type { LibrarySnapshot } from "../library-index";
import { ManagementProfileRegistry } from "./management-client";
import {
  makeManagementTlsFixture,
  readFixtureJson,
  fixtureReply,
} from "./management-tls.fixture";
import {
  ManagementAdmission,
  type AuthorityReceipt,
} from "./management-admission";

const url = process.env.HOMECLOUD_TEST_DATABASE_URL;
const pg = url ? describe : describe.skip;
const source = {
  key: "archive",
  root: "/external-libraries/archive",
  source: "/dev/sdb1",
  filesystemRoot: "/",
  filesystemType: "ext4",
  filesystemUuid: "00000000-0000-0000-0000-000000000001",
  device: "2050",
  inode: "2",
  birthtimeNs: "1790000000000000000",
};
const config = new ConfigService({
  HOMECLOUD_EXTERNAL_LIBRARY_SOURCES: JSON.stringify([source]),
});
const identity = parseExternalSources(JSON.stringify([source])).get(
  "archive",
)!.identity;
const root = libraryPathKey([]);
const rootNative = "native-v1:8:2:2:1790000000000000000",
  childNative = "native-v1:8:2:3:12345",
  childCatalogue = "3:12345";
pg(
  "real Nest HTTP + PostgreSQL durable coordinator + mutually authenticated TLS",
  () => {
    jest.setTimeout(30_000);
    const schema = "management_http_" + randomUUID().replace(/-/g, ""),
      id = randomUUID();
    let db: DataSource,
      app: INestApplication,
      service: ExternalLibrariesService,
      tls: ReturnType<typeof makeManagementTlsFixture>;
    let active = true,
      mismatchRoot = false,
      mode: "lost" | "unknown" | "normal" | "revoke" | "stage-lost" = "normal",
      executeHits = 0,
      inspectHits = 0,
      sealHits = 0,
      bindHits = 0,
      replacementAvailable = false,
      replacementHits = 0;
    let records = new Map<string, AuthorityReceipt>();
    let staged = new Map<
      string,
      { body: Record<string, unknown>; size: number }
    >();
    let commitHits = 0;
    let captures = new Map<
      string,
      { request: Record<string, unknown>; data: Buffer; state: string }
    >();

    let snapshot: LibrarySnapshot = { sourceIdentity: identity, entries: [] };
    const base = "/external-libraries/",
      path = base + id;
    function actor(user = 1) {
      return {
        userId: user,
        email: "fixture@example.test",
        sessionVersion: "1",
      };
    }
    function auth(method: "get" | "post" | "put", route: string, user = 1) {
      const agent = request(app.getHttpServer());
      return agent[method](route).set(
        "Authorization",
        "Bearer fixture-" + user,
      );
    }
    beforeAll(async () => {
      db = await new DataSource({
        type: "postgres",
        url,
        extra: { options: `-c search_path=${schema}` },
      }).initialize();
      await db.query(`CREATE SCHEMA "${schema}"`);
      await db.query(
        "CREATE TABLE users(id int PRIMARY KEY,email text,\"isActive\" bool,\"sessionVersion\" bigint,\"legacyAccessRevoked\" bool,role text);INSERT INTO users VALUES(1,'admin@example.test',true,1,false,'ADMIN'),(2,'user@example.test',true,1,false,'USER')",
      );
      await db.query(
        "CREATE TABLE upload_admission_settings(id int PRIMARY KEY,manual_paused bool);INSERT INTO upload_admission_settings VALUES(1,false)",
      );
      await db.transaction(async (manager) => {
        await createLibraryTables(manager);
        await createExternalDeliverySchema(manager);
        await createNfsAppendOperationsSchema(manager);
      });
      service = new ExternalLibrariesService(db, config);
      // Keep actual admission and scan orchestration; only the platform-specific
      // descriptor port is synthetic (native Linux authority independently tested).
      jest
        .spyOn(service, "checkSource")
        .mockReturnValue({} as ReturnType<typeof service.checkSource>);
      jest.spyOn(DescriptorLibraryScan, "fromSource").mockImplementation(
        () =>
          ({
            sourceIdentity: identity,
            verify: async () => {},
            async *children(parts: readonly string[]) {
              for (const entry of snapshot.entries) {
                if (
                  entry.path.length !== parts.length + 1 ||
                  !parts.every((x, i) => entry.path[i] === x)
                )
                  continue;
                yield { ...entry, name: entry.path.at(-1)! };
              }
            },
          }) as unknown as DescriptorLibraryScan,
      );
      tls = makeManagementTlsFixture();
      const endpoint = await tls.listen((req, res) => {
        void (async () => {
          if (req.url === "/v1/capabilities") {
            fixtureReply(
              res,
              replacementAvailable
                ? {
                    sourceIdentity: identity,
                    replacement: "resumable-atomic-exchange-v3",
                  }
                : {},
              replacementAvailable ? 200 : 404,
            );
            return;
          }
          if (
            req.url?.startsWith("/v1/capture-") &&
            req.url !== "/v1/capture-commit"
          ) {
            const action = req.url.slice("/v1/capture-".length);
            let input: Record<string, unknown>, part: Buffer | undefined;
            if (action === "chunk") {
              const chunks: Buffer[] = [];
              for await (const chunk of req) chunks.push(Buffer.from(chunk));
              const frame = Buffer.concat(chunks),
                n = frame.readUInt32BE();
              input = JSON.parse(frame.subarray(4, n + 4).toString());
              part = frame.subarray(4 + n);
            } else input = await readFixtureJson(req);
            const op = String(input.operationId);
            let capture = captures.get(op);
            if (action === "begin" && !capture) {
              capture = {
                request: input,
                data: Buffer.alloc(0),
                state: "receiving",
              };
              captures.set(op, capture);
            }
            if (
              action === "chunk" &&
              capture &&
              part &&
              capture.state === "receiving"
            ) {
              if (
                input.offset === capture.data.length &&
                input.sha256 === createHash("sha256").update(part).digest("hex")
              )
                capture.data = Buffer.concat([capture.data, part]);
              else if (
                input.offset !== capture.data.length - part.length ||
                !capture.data.subarray(-part.length).equals(part)
              ) {
                fixtureReply(res, {
                  operationId: op,
                  state: "conflict",
                  offset: capture.data.length,
                  identity: null,
                });
                return;
              }
            }
            if (action === "verify" && capture) {
              if (
                capture.data.length === capture.request.contentBytes &&
                createHash("sha256").update(capture.data).digest("hex") ===
                  capture.request.contentSha256
              ) {
                capture.state = "captured";
                staged.set(op, {
                  body: capture.request,
                  size: capture.data.length,
                });
              } else capture.state = "cancelled";
            }
            if (action === "cancel") {
              if (capture)
                capture.state =
                  records.get(op)?.state === "done" ? "finished" : "cancelled";
              staged.delete(op);
            }
            fixtureReply(res, {
              operationId: op,
              state:
                capture?.state ??
                (action === "cancel" ? "cancelled" : "missing"),
              offset: capture?.data.length ?? 0,
              identity:
                capture?.state === "captured" ? "native-v1:8:2:29:12345" : null,
            });
            return;
          }
          if (req.url === "/v1/replace") {
            replacementHits++;
            const chunks: Buffer[] = [];
            for await (const chunk of req) chunks.push(Buffer.from(chunk));
            const frame = Buffer.concat(chunks),
              n = frame.readUInt32BE();
            const body = JSON.parse(
                frame.subarray(4, n + 4).toString(),
              ) as Record<string, unknown>,
              data = frame.subarray(4 + n);
            const op = body.operationId as string;
            const current = snapshot.entries.find(
              (e) =>
                e.kind === "file" &&
                JSON.stringify(e.path) === JSON.stringify(body.source),
            );
            if (
              !current ||
              body.expectedSource !== childNative ||
              body.contentBytes !== data.length ||
              body.contentSha256 !==
                createHash("sha256").update(data).digest("hex")
            ) {
              const receipt: AuthorityReceipt = {
                operationId: op,
                state: "rejected",
                identity: null,
              };
              records.set(op, receipt);
              fixtureReply(res, receipt);
              return;
            }
            staged.set(op, { body, size: data.length });
            if (mode === "revoke")
              await db.query('UPDATE users SET "sessionVersion"=2 WHERE id=1');
            if (mode === "stage-lost") {
              res.destroy();
              return;
            }
            fixtureReply(res, {
              operationId: op,
              state: "staged",
              identity: "native-v1:8:2:29:12345",
            });
            return;
          }
          if (
            req.url === "/v1/replace-commit" ||
            req.url === "/v1/capture-commit"
          ) {
            commitHits++;
            const input = await readFixtureJson(req),
              body = input.request as Record<string, unknown>,
              op = body.operationId as string,
              stage = staged.get(op);
            if (!stage || input.stageIdentity !== "native-v1:8:2:29:12345") {
              fixtureReply(res, {
                operationId: op,
                state: "rejected",
                identity: null,
              });
              return;
            }
            const current = snapshot.entries.find(
              (e) =>
                e.kind === "file" &&
                JSON.stringify(e.path) === JSON.stringify(body.source),
            );
            snapshot = {
              sourceIdentity: identity,
              entries: snapshot.entries.map((e) =>
                e === current
                  ? { ...e, identity: "replacement", size: stage.size }
                  : e,
              ),
            };
            const receipt: AuthorityReceipt = {
              operationId: op,
              state: "done",
              identity: "native-v1:8:2:29:12345",
            };
            records.set(op, receipt);
            staged.delete(op);
            if (mode === "lost") res.destroy();
            else fixtureReply(res, receipt);
            return;
          }
          if (req.url === "/v1/bind") {
            bindHits++;
            const body = await readFixtureJson(req),
              nodes = body.nodes as {
                path: string[];
                kind: string;
                catalogueIdentity: string;
              }[];
            if (body.sourceIdentity !== identity || !Array.isArray(nodes)) {
              fixtureReply(res, {}, 409);
              return;
            }
            const ids: string[] = [];
            for (const node of nodes) {
              if (
                !node.path.length &&
                node.catalogueIdentity === identity &&
                node.kind === "folder"
              ) {
                ids.push(
                  mismatchRoot
                    ? "native-v1:8:2:999:1790000000000000000"
                    : rootNative,
                );
                continue;
              }
              const actual = snapshot.entries.find(
                (e) =>
                  JSON.stringify(e.path) === JSON.stringify(node.path) &&
                  e.kind === node.kind &&
                  e.identity === node.catalogueIdentity,
              );
              if (!actual) {
                fixtureReply(res, {}, 409);
                return;
              }
              ids.push(
                node.catalogueIdentity === "replacement"
                  ? "native-v1:8:2:29:12345"
                  : childNative,
              );
            }
            fixtureReply(res, { sourceIdentity: identity, identities: ids });
            return;
          }
          if (req.url === "/v1/execute") {
            executeHits++;
            const body = await readFixtureJson(req),
              op = body.operationId as string;
            if (mode === "unknown") {
              records.set(op, {
                operationId: op,
                state: "pending",
                identity: null,
              });
              res.destroy();
              return;
            }
            if (
              body.operation !== "mkdir" ||
              body.source !== null ||
              body.expectedDestinationParent !== rootNative ||
              !Array.isArray(body.destination)
            ) {
              fixtureReply(res, {
                operationId: op,
                state: "rejected",
                identity: null,
              });
              return;
            }
            snapshot = {
              sourceIdentity: identity,
              entries: [
                ...snapshot.entries,
                {
                  path: body.destination as string[],
                  kind: "folder",
                  identity: childCatalogue,
                },
              ],
            };
            const receipt: AuthorityReceipt = {
              operationId: op,
              state: "done",
              identity: childNative,
            };
            records.set(op, receipt);
            if (mode === "lost") {
              res.destroy();
              return;
            }
            fixtureReply(res, receipt);
            return;
          }
          if (req.url === "/v1/seal") {
            sealHits++;
            const body = await readFixtureJson(req),
              op = body.operationId as string;
            const receipt = records.get(op) ?? {
              operationId: op,
              state: "rejected",
              identity: null,
            };
            records.set(op, receipt);
            staged.delete(op);
            fixtureReply(res, receipt);
            return;
          }
          const op = req.url!.split("/").at(-1)!;
          inspectHits++;
          fixtureReply(
            res,
            records.get(op) ?? {
              operationId: op,
              state: "pending",
              identity: null,
            },
          );
        })().catch(() => res.destroy());
      });
      jest
        .spyOn(ManagementProfileRegistry.prototype, "find")
        .mockImplementation((sourceIdentity) =>
          active && sourceIdentity === identity
            ? endpoint.client(identity)
            : undefined,
        );
      const moduleRef = await Test.createTestingModule({
        controllers: [ExternalLibrariesController],
        providers: [
          { provide: ExternalLibrariesService, useValue: service },
          { provide: ExternalLibraryGuestService, useValue: {} },
          { provide: ExternalLibraryUploadsService, useValue: {} },
        ],
      })
        .overrideGuard(JwtGuard)
        .useValue({
          canActivate(context: ExecutionContext) {
            const req = context.switchToHttp().getRequest();
            const m = /^Bearer fixture-([12])$/.exec(
              req.headers.authorization ?? "",
            );
            if (!m) return false;
            req.user = actor(Number(m[1]));
            return true;
          },
        })
        .compile();
      app = moduleRef.createNestApplication();
      await app.init();
    });
    beforeEach(async () => {
      active = true;
      mismatchRoot = false;
      mode = "normal";
      executeHits = 0;
      inspectHits = 0;
      sealHits = 0;
      bindHits = 0;
      replacementAvailable = false;
      replacementHits = 0;
      commitHits = 0;
      staged = new Map();
      captures = new Map();
      records = new Map();
      snapshot = { sourceIdentity: identity, entries: [] };
      await db.query(
        "TRUNCATE external_library_management_operations,external_libraries CASCADE",
      );
      await db.query(
        `UPDATE users SET "sessionVersion"=1,"legacyAccessRevoked"=false,"isActive"=true,role=CASE WHEN id=1 THEN 'ADMIN' ELSE 'USER' END`,
      );
      await db.query(
        "INSERT INTO external_libraries(id,name,source_identity) VALUES($1,'Archive',$2)",
        [id, identity],
      );
      await new SqlLibrarySnapshotStore(db, {
        id,
        generation: null,
        revision: "0",
      }).publish(id, snapshot);
      await db.query(
        "INSERT INTO external_library_acl(library_id,path_key,folder_identity,read_mode) VALUES($1,decode($2,'hex'),$3,'all')",
        [id, root, identity],
      );
    });
    afterAll(async () => {
      if (app) await app.close();
      jest.restoreAllMocks();
      if (tls) await tls.close();
      if (db?.isInitialized) {
        await db.query(`DROP SCHEMA "${schema}" CASCADE`);
        await db.destroy();
      }
    });
    async function enable() {
      let admin = (await auth("get", base + "admin").expect(200)).body
        .libraries[0];
      expect(admin).toMatchObject({
        managementAvailable: true,
        managementEnabled: false,
      });
      await auth("put", base + "admin/" + id + "/management")
        .send({
          enabled: true,
          expectedRevision: admin.revision,
          expectedGeneration: admin.generation,
        })
        .expect(200);
      admin = (await auth("get", base + "admin").expect(200)).body.libraries[0];
      expect(admin.managementEnabled).toBe(true);
      await auth(
        "put",
        base + "admin/" + id + "/folders/" + root + "/management",
      )
        .send({
          expectedIdentity: identity,
          expectedRevision: admin.revision,
          expectedGeneration: admin.generation,
          manageUsers: [1],
        })
        .expect(200);
      const folderView = (
        await auth("get", base + "admin/" + id + "/folders?parent=root").expect(
          200,
        )
      ).body;
      expect(folderView.entries[0]).toMatchObject({ manageUsers: [1] });
      const ownerView = (
        await auth("get", path + "/entries?parent=" + root).expect(200)
      ).body;
      expect(ownerView).toMatchObject({
        canManage: true,
        managementAvailable: true,
        managementEnabled: true,
        folderName: "Archive",
      });
      return ownerView;
    }
    it("does not grant authority without a mounted profile or accept unauthenticated/forged source inputs", async () => {
      active = false;
      const admin = (await auth("get", base + "admin").expect(200)).body
        .libraries[0];
      expect(admin).toMatchObject({
        managementAvailable: false,
        managementEnabled: false,
      });
      expect(
        (
          await auth(
            "get",
            base + "admin/" + id + "/folders?parent=root",
          ).expect(200)
        ).body.entries[0],
      ).not.toHaveProperty("manageUsers");
      await auth("put", base + "admin/" + id + "/management")
        .send({
          enabled: true,
          expectedRevision: admin.revision,
          expectedGeneration: admin.generation,
        })
        .expect(503);
      expect(executeHits).toBe(0);
      await request(app.getHttpServer())
        .post(path + "/manage")
        .send({})
        .expect(403);
    });
    it("rejects a correctly authenticated authority pinned to a different local native root", async () => {
      mismatchRoot = true;
      const admin = (await auth("get", base + "admin").expect(200)).body
        .libraries[0];
      expect(admin.managementAvailable).toBe(false);
      await auth("put", base + "admin/" + id + "/management")
        .send({
          enabled: true,
          expectedRevision: admin.revision,
          expectedGeneration: admin.generation,
        })
        .expect(503);
      expect(executeHits).toBe(0);
    });

    it("streams explicit replacement only to a negotiated authority, reconciles lost ACK, and refuses stale or unauthorized writes", async () => {
      const [row] = await db.query(
        "SELECT generation,revision::text FROM external_libraries WHERE id=$1",
        [id],
      );
      snapshot = {
        sourceIdentity: identity,
        entries: [
          { path: ["target"], kind: "file", identity: "file", size: 3 },
        ],
      };
      await new SqlLibrarySnapshotStore(db, {
        id,
        generation: row.generation,
        revision: row.revision,
      }).publish(id, snapshot);
      let view = await enable();
      const generation = view.generation,
        source = libraryPathKey(["target"]),
        data = Buffer.from("new bytes"),
        sha = createHash("sha256").update(data).digest("hex");
      const upload = (operationId: string, user = 1, digest = sha) =>
        auth("post", path + "/manage/replace", user)
          .set("Content-Type", "application/octet-stream")
          .set("X-Replacement-Operation", operationId)
          .set("X-Replacement-Generation", generation)
          .set("X-Replacement-Source", source)
          .set("X-Replacement-Sha256", digest)
          .send(data);
      expect(view.replacementAvailable).toBe(false);
      await upload(randomUUID()).expect(503);
      expect(replacementHits).toBe(0);
      replacementAvailable = true;
      view = (await auth("get", path + "/entries?parent=" + root).expect(200))
        .body;
      expect(view.replacementAvailable).toBe(true);
      await upload(randomUUID(), 2).expect(404);
      expect(replacementHits).toBe(0);
      await auth("post", path + "/manage")
        .send({
          operation: "replace",
          operationId: randomUUID(),
          expectedGeneration: generation,
          sourceId: source,
          contentBytes: data.length,
          contentSha256: sha,
        })
        .expect(400);
      mode = "lost";
      const op = randomUUID();
      expect((await upload(op).expect(200)).body.state).toBe("reconciled");
      expect(replacementHits).toBe(1);
      expect(commitHits).toBe(1);
      expect((await upload(op).expect(200)).body.state).toBe("reconciled");
      expect(replacementHits).toBe(1);
      expect(
        (await auth("get", path + "/trash").expect(200)).body.entries,
      ).toEqual([expect.objectContaining({ trashId: op, name: "target" })]);
      await upload(randomUUID()).expect(409);
      expect(replacementHits).toBe(1);
    });
    it("resumes owner-bound chunks without a library fence and rejects unrelated actors", async () => {
      const [row] = await db.query(
        "SELECT generation,revision::text FROM external_libraries WHERE id=$1",
        [id],
      );
      snapshot = {
        sourceIdentity: identity,
        entries: [
          { path: ["target"], kind: "file", identity: "file", size: 3 },
        ],
      };
      await new SqlLibrarySnapshotStore(db, {
        id,
        generation: row.generation,
        revision: row.revision,
      }).publish(id, snapshot);
      const view = await enable();
      replacementAvailable = true;
      const operationId = randomUUID(),
        first = Buffer.alloc(8 * 1024 ** 2, 97),
        data = Buffer.concat([first, Buffer.from("def")]),
        sourceId = libraryPathKey(["target"]),
        p = path + "/manage/captures",
        session = p + "/" + operationId;
      const input = {
        operationId,
        operation: "replace",
        sourceId,
        expectedGeneration: view.generation,
        contentBytes: data.length,
        contentSha256: createHash("sha256").update(data).digest("hex"),
      };
      await auth("post", p, 2).send(input).expect(404);
      expect((await auth("post", p).send(input).expect(200)).body.state).toBe(
        "receiving",
      );
      expect(
        (
          await db.query(
            "SELECT management_pending FROM external_libraries WHERE id=$1",
            [id],
          )
        )[0].management_pending,
      ).toBeNull();
      await auth("get", session, 2).expect(404);
      await auth("get", path + "/manage/" + operationId).expect(404);
      expect(
        await db.query(
          "SELECT 1 FROM external_library_management_refusals WHERE operation_id=$1",
          [operationId],
        ),
      ).toHaveLength(0);
      const chunk = (offset: number, part: Buffer, user = 1) =>
        auth("post", session + "/chunk", user)
          .set("Content-Type", "application/octet-stream")
          .set("X-Replacement-Offset", String(offset))
          .set(
            "X-Replacement-Sha256",
            createHash("sha256").update(part).digest("hex"),
          )
          .send(part);
      await chunk(0, first, 2).expect(404);
      expect((await chunk(0, first).expect(200)).body.offset).toBe(first.length);
      expect((await auth("get", session).expect(200)).body.offset).toBe(
        first.length,
      );
      expect((await chunk(0, first).expect(200)).body.offset).toBe(first.length);
      expect(
        (await chunk(first.length, Buffer.from("def")).expect(200)).body.offset,
      ).toBe(data.length);
      expect(
        (
          await auth("post", session + "/verify")
            .send({})
            .expect(200)
        ).body.state,
      ).toBe("captured");
      expect(snapshot.entries[0].identity).toBe("file");
      mode = "lost";
      expect(
        (
          await auth("post", session + "/finish")
            .send({})
            .expect(200)
        ).body.state,
      ).toBe("reconciled");
      expect(commitHits).toBe(1);
      expect((await auth("get", session).expect(200)).body.state).toBe(
        "reconciled",
      );
      expect(commitHits).toBe(1);
      expect(snapshot.entries[0].identity).toBe("replacement");
      expect(
        (
          await db.query(
            "SELECT phase FROM external_library_replacement_captures WHERE operation_id=$1",
            [operationId],
          )
        )[0].phase,
      ).toBe("finished");
    });
    it("revoked folder manage ACL blocks further capture bytes and verify, allows exact cancel", async () => {
      const [row] = await db.query(
        "SELECT generation,revision::text FROM external_libraries WHERE id=$1",
        [id],
      );
      snapshot = {
        sourceIdentity: identity,
        entries: [
          { path: ["target"], kind: "file", identity: "file", size: 3 },
        ],
      };
      await new SqlLibrarySnapshotStore(db, {
        id,
        generation: row.generation,
        revision: row.revision,
      }).publish(id, snapshot);
      const view = await enable();
      replacementAvailable = true;
      const operationId = randomUUID(),
        data = Buffer.from("abc"),
        sourceId = libraryPathKey(["target"]),
        p = path + "/manage/captures",
        session = p + "/" + operationId;
      await auth("post", p)
        .send({
          operationId,
          operation: "replace",
          sourceId,
          expectedGeneration: view.generation,
          contentBytes: data.length,
          contentSha256: createHash("sha256").update(data).digest("hex"),
        })
        .expect(200);
      await db.query(
        "UPDATE external_library_acl SET manage_users=ARRAY[]::integer[] WHERE library_id=$1",
        [id],
      );
      await auth("post", session + "/resume")
        .send({})
        .expect(404);
      await auth("post", session + "/chunk")
        .set("Content-Type", "application/octet-stream")
        .set("X-Replacement-Offset", "0")
        .set(
          "X-Replacement-Sha256",
          createHash("sha256").update(data).digest("hex"),
        )
        .send(data)
        .expect(404);
      await auth("post", session + "/verify")
        .send({})
        .expect(404);
      expect((await auth("get", session).expect(200)).body.offset).toBe(0);
      expect(
        (
          await auth("post", session + "/cancel")
            .send({})
            .expect(200)
        ).body.state,
      ).toBe("cancelled");
      expect(
        (
          await db.query(
            "SELECT phase FROM external_library_replacement_captures WHERE operation_id=$1",
            [operationId],
          )
        )[0].phase,
      ).toBe("cancelled");
      expect(snapshot.entries[0].identity).toBe("file");
    });
    it("revocation before the resumable commit leaves the original intact", async () => {
      const [row] = await db.query(
        "SELECT generation,revision::text FROM external_libraries WHERE id=$1",
        [id],
      );
      snapshot = {
        sourceIdentity: identity,
        entries: [
          { path: ["target"], kind: "file", identity: "file", size: 3 },
        ],
      };
      await new SqlLibrarySnapshotStore(db, {
        id,
        generation: row.generation,
        revision: row.revision,
      }).publish(id, snapshot);
      const view = await enable();
      replacementAvailable = true;
      const operationId = randomUUID(),
        data = Buffer.from("abc"),
        sourceId = libraryPathKey(["target"]),
        p = path + "/manage/captures",
        session = p + "/" + operationId;
      await auth("post", p)
        .send({
          operationId,
          operation: "replace",
          sourceId,
          expectedGeneration: view.generation,
          contentBytes: data.length,
          contentSha256: createHash("sha256").update(data).digest("hex"),
        })
        .expect(200);
      await auth("post", session + "/chunk")
        .set("Content-Type", "application/octet-stream")
        .set("X-Replacement-Offset", "0")
        .set(
          "X-Replacement-Sha256",
          createHash("sha256").update(data).digest("hex"),
        )
        .send(data)
        .expect(200);
      await auth("post", session + "/verify")
        .send({})
        .expect(200);
      await db.query('UPDATE users SET "sessionVersion"=2 WHERE id=1');
      await auth("post", session + "/finish")
        .send({})
        .expect(404);
      expect(commitHits).toBe(0);
      expect(snapshot.entries[0].identity).toBe("file");
    });
    it.each(["revoke", "stage-lost"] as const)(
      "never commits unacknowledged or revoked staged bytes: %s",
      async (failure) => {
        const [row] = await db.query(
          "SELECT generation,revision::text FROM external_libraries WHERE id=$1",
          [id],
        );
        snapshot = {
          sourceIdentity: identity,
          entries: [
            { path: ["target"], kind: "file", identity: "file", size: 3 },
          ],
        };
        await new SqlLibrarySnapshotStore(db, {
          id,
          generation: row.generation,
          revision: row.revision,
        }).publish(id, snapshot);
        const view = await enable();
        replacementAvailable = true;
        mode = failure;
        const op = randomUUID(),
          data = Buffer.from("new bytes");
        const result = await auth("post", path + "/manage/replace")
          .set("Content-Type", "application/octet-stream")
          .set("X-Replacement-Operation", op)
          .set("X-Replacement-Generation", view.generation)
          .set("X-Replacement-Source", libraryPathKey(["target"]))
          .set(
            "X-Replacement-Sha256",
            createHash("sha256").update(data).digest("hex"),
          )
          .send(data)
          .expect(failure === "revoke" ? 404 : 200);
        expect(result.body.state).toBe(
          failure === "stage-lost" ? "rejected" : undefined,
        );
        expect(replacementHits).toBe(1);
        expect(commitHits).toBe(0);
        expect(staged.size).toBe(0);
        expect(snapshot.entries[0].identity).toBe("file");
        expect(
          (
            await db.query("SELECT management_pending FROM external_libraries")
          )[0].management_pending,
        ).toBeNull();
        expect(
          (
            await db.query(
              "SELECT phase FROM external_library_management_operations WHERE operation_id=$1",
              [op],
            )
          )[0].phase,
        ).toBe("rejected");
      },
    );
    it("lost response inspects only, then reconciles through a fresh scan and preserves idempotence", async () => {
      const current = await enable(),
        op = {
          operationId: randomUUID(),
          operation: "mkdir",
          expectedGeneration: current.generation,
          destinationFolderId: root,
          name: "New",
        };
      await auth("post", path + "/manage", 2)
        .send(op)
        .expect(404);
      await auth("post", path + "/manage")
        .send({ ...op, path: ["forged"] })
        .expect(400);
      expect(executeHits).toBe(0);
      mode = "lost";
      expect(
        (
          await auth("post", path + "/manage")
            .send(op)
            .expect(200)
        ).body,
      ).toEqual({ operationId: op.operationId, state: "reconciled" });
      expect(executeHits).toBe(1);
      expect(inspectHits).toBe(1);
      expect(
        (await auth("get", path + "/entries?parent=" + root).expect(200)).body
          .entries,
      ).toEqual([expect.objectContaining({ name: "New", canManage: true })]);
      expect(
        (
          await auth("post", path + "/manage")
            .send(op)
            .expect(200)
        ).body.state,
      ).toBe("reconciled");
      expect(executeHits).toBe(1);
      await auth("get", path + "/manage/" + op.operationId, 2).expect(404);
      expect(
        (await auth("get", path + "/trash").expect(200)).body.entries,
      ).toEqual([]);
    });
    it("unknown inspect retains fence, no blind execute, ACL fresh on owner status, later receipt reconciles", async () => {
      const current = await enable(),
        op = {
          operationId: randomUUID(),
          operation: "mkdir",
          expectedGeneration: current.generation,
          destinationFolderId: root,
          name: "Late",
        };
      mode = "unknown";
      expect(
        (
          await auth("post", path + "/manage")
            .send(op)
            .expect(200)
        ).body.state,
      ).toBe("ambiguous");
      expect(executeHits).toBe(1);
      await auth("get", path + "/entries?parent=" + root).expect(404);
      expect(
        (
          await auth("post", path + "/manage")
            .send(op)
            .expect(200)
        ).body.state,
      ).toBe("ambiguous");
      expect(executeHits).toBe(1);
      const before = inspectHits;
      await db.query('UPDATE users SET "sessionVersion"=2 WHERE id=1');
      await auth("get", path + "/manage/" + op.operationId).expect(404);
      expect(inspectHits).toBe(before);
      await db.query('UPDATE users SET "sessionVersion"=1 WHERE id=1');
      active = false;
      expect(
        (await auth("get", path + "/manage/" + op.operationId).expect(200)).body
          .state,
      ).toBe("ambiguous");
      expect(inspectHits).toBe(before);
      active = true;
      snapshot = {
        sourceIdentity: identity,
        entries: [{ path: ["Late"], kind: "folder", identity: childCatalogue }],
      };
      records.set(op.operationId, {
        operationId: op.operationId,
        state: "done",
        identity: childNative,
      });
      expect(
        (await auth("get", path + "/manage/" + op.operationId).expect(200)).body
          .state,
      ).toBe("reconciled");
      expect(executeHits).toBe(1);
      expect(
        (await auth("get", path + "/entries?parent=" + root).expect(200)).body
          .entries[0].name,
      ).toBe("Late");
    });
    it("seals a crash before dispatch and allows fresh admin-only recovery after owner revoke", async () => {
      const current = await enable(),
        op = {
          operationId: randomUUID(),
          operation: "mkdir" as const,
          expectedGeneration: current.generation,
          destinationFolderId: root,
          name: "Never dispatched",
        };
      const admission = new ManagementAdmission(db);
      const pre = await admission.preflight(actor(), id, op);
      await admission.reserve(actor(), id, op, {
        libraryId: id,
        sourceIdentity: identity,
        generation: pre.generation,
        revision: pre.revision,
        exclusive: true,
        verifiedAt: Date.now(),
        nativeIdentity: () => rootNative,
      });
      const route = base + "admin/" + id + "/management/recover";
      expect(
        (await auth("get", base + "admin").expect(200)).body.libraries[0],
      ).toMatchObject({
        managementPending: true,
        managementOperationId: op.operationId,
      });
      await auth("post", route, 2)
        .send({ operationId: op.operationId })
        .expect(404);
      expect(sealHits).toBe(0);
      await db.query(
        `UPDATE users SET "isActive"=false WHERE id=1;UPDATE users SET role='ADMIN' WHERE id=2`,
      );
      await auth("get", path + "/manage/" + op.operationId).expect(404);
      expect(sealHits).toBe(0);
      expect(
        (
          await auth("post", route, 2)
            .send({ operationId: op.operationId })
            .expect(200)
        ).body,
      ).toEqual({ operationId: op.operationId, state: "rejected" });
      expect(sealHits).toBe(1);
      expect(executeHits).toBe(0);
      expect(snapshot.entries).toEqual([]);
      expect(
        (await auth("get", base + "admin", 2).expect(200)).body.libraries[0]
          .managementPending,
      ).toBe(false);
    });
    it("durably rejects unknown owner receipt, fences delayed POST, and conceals prior UUID from another authorized user", async () => {
      const current = await enable(),
        op = {
          operationId: randomUUID(),
          operation: "mkdir",
          expectedGeneration: current.generation,
          destinationFolderId: root,
          name: "Delayed",
        };
      const route = path + "/manage/" + op.operationId;
      expect((await auth("get", route).expect(200)).body).toEqual({
        operationId: op.operationId,
        state: "rejected",
      });
      expect(
        (
          await auth("post", path + "/manage")
            .send(op)
            .expect(200)
        ).body,
      ).toEqual({ operationId: op.operationId, state: "rejected" });
      expect(executeHits).toBe(0);
      expect(sealHits).toBe(0);
      const rows = await db.query(
        "SELECT operation_id,library_id,owner_id FROM external_library_management_refusals WHERE operation_id=$1",
        [op.operationId],
      );
      expect(rows).toEqual([
        { operation_id: op.operationId, library_id: id, owner_id: 1 },
      ]);
      await db.query(
        "UPDATE external_library_acl SET manage_users=ARRAY[1,2] WHERE library_id=$1",
        [id],
      );
      await auth("get", route, 2).expect(404);
      await auth("post", path + "/manage", 2)
        .send(op)
        .expect(404);
      expect(executeHits).toBe(0);
    });
  },
);
