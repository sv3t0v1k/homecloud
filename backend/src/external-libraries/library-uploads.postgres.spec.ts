import { UploadAdmissionSettings1792833000000 } from "../migrations/1792833000000-UploadAdmissionSettings";
import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import {
  ConflictException,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import type { Request } from "express";
import { DataSource } from "typeorm";
import {
  createLibraryTables,
  libraryPathKey,
  SqlLibrarySnapshotStore,
} from "./library-store";
import { createExternalDeliverySchema } from "./library-delivery-schema-v1";
import type { ExternalLibrariesService } from "./external-libraries.service";
import { ExternalLibraryUploadsService } from "./library-uploads.service";

import { SSD_UPDATE_ADMISSION_LOCK_KEY } from "../uploads/ssd-update-admission";

const database = process.env.HOMECLOUD_TEST_DATABASE_URL;
const postgres = database ? describe : describe.skip;
postgres("external account upload transaction", () => {
  const schema = "upload_library_" + randomUUID().replace(/-/g, "");
  const actor = {
    userId: 1,
    email: "archive@example.test",
    sessionVersion: "1",
  };
  const id = randomUUID();
  const root = libraryPathKey([]);
  const nested = libraryPathKey(["parent", "incoming"]);
  let indexedAncestry: unknown;

  let db: DataSource, uploads: ExternalLibraryUploadsService;
  let confirmed = true;
  let revokeDuringStaging = false,
    publications = 0;
  beforeAll(async () => {
    db = new DataSource({
      type: "postgres",
      url: database,
      extra: { options: `-c search_path=${schema}` },
    });
    await db.initialize();
    await db.query(`CREATE SCHEMA "${schema}"`);
    await db.transaction(async (manager) => {
      await manager.query(
        'CREATE TABLE users (id integer PRIMARY KEY,email text NOT NULL,"sessionVersion" bigint NOT NULL,"isActive" boolean NOT NULL,role text NOT NULL)',
      );
      await createLibraryTables(manager);
      await createExternalDeliverySchema(manager);
      await new UploadAdmissionSettings1792833000000().up(manager.queryRunner!);
    });
    await db.query("INSERT INTO users VALUES (1,$1,1,true,'USER')", [
      actor.email,
    ]);
    await db.query(
      "INSERT INTO external_libraries(id,name,source_identity) VALUES ($1,'Approved archive','example-volume')",
      [id],
    );
    await new SqlLibrarySnapshotStore(db, {
      id,
      revision: "0",
      generation: null,
    }).publish(id, {
      sourceIdentity: "example-volume",
      entries: [
        { kind: "folder", identity: "10:20:30", path: ["parent"] },
        { kind: "folder", identity: "10:21:31", path: ["parent", "incoming"] },
      ],
    });
    await db.query(
      `INSERT INTO external_library_acl(library_id,path_key,folder_identity,read_mode,upload_users)
       VALUES ($1,decode($2,'hex'),'example-volume','all',ARRAY[1])`,
      [id, root],
    );
    await db.query(
      `INSERT INTO external_library_acl(library_id,path_key,folder_identity,read_mode,upload_users)
       VALUES ($1,decode($2,'hex'),'10:21:31','all',ARRAY[1])`,
      [id, nested],
    );
    uploads = new ExternalLibraryUploadsService(db, {
      writerEnabled: () => true,
      refreshAfterDeposit: () => Promise.resolve(true),
      writer: () => ({
        async stage(
          _path: unknown,
          identity: readonly string[],
          size: number,
          data: AsyncIterable<Buffer>,
          _signal: AbortSignal,
          commit: (
            receipt: { bytes: number; sha256: string; inode: string },
            link: (name: string) => Promise<boolean>,
          ) => Promise<boolean>,
        ) {
          indexedAncestry = identity;
          const chunks: Buffer[] = [];
          for await (const chunk of data) chunks.push(chunk);
          expect(Buffer.concat(chunks).toString()).toBe("hello");
          if (revokeDuringStaging) {
            await db.query(
              "UPDATE external_library_acl SET upload_users='{}' WHERE library_id=$1",
              [id],
            );
          }
          return commit(
            {
              bytes: size,
              sha256: createHash("sha256")
                .update(Buffer.concat(chunks))
                .digest("hex"),
              inode: "1:2:3",
            },
            async () => {
              publications++;
              return confirmed;
            },
          );
        },
      }),
    } as unknown as ExternalLibrariesService);
  });
  afterAll(async () => {
    if (db?.isInitialized) {
      await db.query(`DROP SCHEMA "${schema}" CASCADE`);
      await db.destroy();
    }
  });
  function upload(requestId: string, body = "hello"): Request {
    const headers: Record<string, string> = {
      "content-type": "application/octet-stream",
      "content-length": "5",
      "x-upload-name": "original.txt",
      "x-upload-request": requestId,
    };
    return Object.assign(Readable.from([Buffer.from(body)]), {
      get: (name: string) => headers[name],
      complete: true,
    }) as unknown as Request;
  }

  it("writes exactly once when an accepted request is retried", async () => {
    const operation = randomUUID();
    await expect(
      uploads.account(actor, id, root, upload(operation)),
    ).resolves.toEqual({ received: true, indexed: true });
    await expect(
      uploads.account(actor, id, root, upload(operation)),
    ).resolves.toMatchObject({ received: true });
    await expect(
      uploads.account(actor, id, root, upload(operation, "world")),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(publications).toBe(1);
    expect(
      await db.query(
        "SELECT state FROM external_library_uploads WHERE request_id=$1",
        [operation],
      ),
    ).toEqual([{ state: "done" }]);
  });

  it.each(["account", "guest"] as const)(
    "fences new %s captures but verifies completed retries during maintenance",
    async (kind) => {
      const run = (operation: string, body?: string) =>
        kind === "account"
          ? uploads.account(actor, id, root, upload(operation, body))
          : uploads.upload(upload(operation, body), async () => ({
              target: {
                libraryId: id,
                sourceIdentity: "example-volume",
                folderKey: root,
                folderIdentity: "example-volume",
                path: [],
              },
              principal: "guest:test",
              guest: true,
            }));
      const done = randomUUID();
      await expect(run(done)).resolves.toMatchObject({ received: true });
      const before = publications;
      const pending = randomUUID();
      const updater = db.createQueryRunner();
      await updater.connect();
      try {
        await updater.query("SELECT pg_advisory_lock($1::bigint)", [
          SSD_UPDATE_ADMISSION_LOCK_KEY,
        ]);
        await expect(run(pending)).rejects.toMatchObject({
          response: { code: "SSD_UPLOAD_ADMISSION_PAUSED" },
        });
        expect(
          await db.query(
            "SELECT state FROM external_library_uploads WHERE request_id=$1",
            [pending],
          ),
        ).toEqual([]);
        await expect(run(done)).resolves.toEqual({
          received: true,
          indexed: false,
        });
        await expect(run(done, "world")).rejects.toBeInstanceOf(
          ConflictException,
        );
        expect(publications).toBe(before);
      } finally {
        try {
          await updater.query("SELECT pg_advisory_unlock($1::bigint)", [
            SSD_UPDATE_ADMISSION_LOCK_KEY,
          ]);
        } finally {
          await updater.release();
        }
      }
      await expect(run(pending)).resolves.toMatchObject({ received: true });
    },
  );

  it("refuses new external uploads during a manual pause but replays a completed deposit", async () => {
    const done = randomUUID(), fresh = randomUUID();
    await uploads.account(actor, id, root, upload(done));
    await db.query("UPDATE upload_admission_settings SET manual_paused=true WHERE id=1");
    try {
      await expect(uploads.account(actor, id, root, upload(fresh))).rejects.toMatchObject({ response: { code: "UPLOAD_MAINTENANCE_PAUSED" } });
      await expect(uploads.account(actor, id, root, upload(done))).resolves.toMatchObject({ received: true });
      expect(await db.query("SELECT state FROM external_library_uploads WHERE request_id=$1", [fresh])).toEqual([]);
    } finally { await db.query("UPDATE upload_admission_settings SET manual_paused=false WHERE id=1"); }
  });

  it("passes the complete indexed directory chain to the publication gate", async () => {
    await expect(
      uploads.account(actor, id, nested, upload(randomUUID())),
    ).resolves.toMatchObject({ received: true });
    expect(indexedAncestry).toEqual(["10:20:30", "10:21:31"]);
  });

  it("records uncertain when a linked deposit cannot confirm directory durability", async () => {
    const operation = randomUUID();
    const before = publications;
    confirmed = false;
    try {
      await expect(
        uploads.account(actor, id, root, upload(operation)),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(publications).toBe(before + 1);
      expect(
        await db.query(
          "SELECT state FROM external_library_uploads WHERE request_id=$1",
          [operation],
        ),
      ).toEqual([{ state: "uncertain" }]);
      await expect(
        uploads.account(actor, id, root, upload(operation)),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(publications).toBe(before + 1);
    } finally {
      confirmed = true;
    }
  });

  it("checks account permissions again after staging and before making the file visible", async () => {
    const operation = randomUUID();
    revokeDuringStaging = true;
    const before = publications;
    try {
      await expect(
        uploads.account(actor, id, root, upload(operation)),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(publications).toBe(before);
      expect(
        await db.query(
          "SELECT state FROM external_library_uploads WHERE request_id=$1",
          [operation],
        ),
      ).toEqual([{ state: "failed" }]);
    } finally {
      revokeDuringStaging = false;
      await db.query(
        "UPDATE external_library_acl SET upload_users=ARRAY[1] WHERE library_id=$1",
        [id],
      );
    }
  });
});
