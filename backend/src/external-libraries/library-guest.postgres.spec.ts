import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseExternalSources } from "./library-catalog";
import { libraryDescriptorIdentity } from "./library-scan";
import { GuestLinkRegistry } from "./library-guest-registry";
import { ConfigService } from "@nestjs/config";
import { NotFoundException, UnauthorizedException } from "@nestjs/common";
import { DataSource } from "typeorm";
import {
  createLibraryTables,
  libraryPathKey,
  SqlLibrarySnapshotStore,
} from "./library-store";
import { createExternalDeliverySchema } from "./library-delivery-schema-v1";
import { ExternalLibraryGuestService } from "./library-guest.service";
import type { ExternalLibrariesService } from "./external-libraries.service";
import type { ExternalLibraryUploadsService } from "./library-uploads.service";

const database = process.env.HOMECLOUD_TEST_DATABASE_URL;
const postgres = database ? describe : describe.skip;
postgres("external guest links backed by PostgreSQL", () => {
  const schema = "guest_library_" + randomUUID().replace(/-/g, "");
  const actor = {
    userId: 1,
    email: "guest-policy@example.test",
    sessionVersion: "1",
  };
  const id = randomUUID();
  const root = libraryPathKey([]);
  const proofs = new ConfigService({
    JWT_SECRET: "project-fixture-secret-for-external-guest-tests",
  });
  let db: DataSource, guest: ExternalLibraryGuestService, registry: string;

  beforeAll(async () => {
    registry = await mkdtemp(join(tmpdir(), "hc-guest-live-"));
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
        { path: ["Document.pdf"], kind: "file", identity: "file", size: 9 },
        { path: ["Team"], kind: "folder", identity: "team-folder" },
        { path: ["Hidden"], kind: "folder", identity: "hidden-folder" },
        {
          path: ["Hidden", "Other.pdf"],
          kind: "file",
          identity: "secret",
          size: 4,
        },
      ],
    });
    await db.query(
      `INSERT INTO external_library_acl(library_id,path_key,folder_identity,read_mode,upload_users,publish_users)
       VALUES ($1,decode($2,'hex'),'example-volume','all',ARRAY[1],ARRAY[1]),
         ($1,decode($3,'hex'),'hidden-folder','closed',NULL,NULL),
         ($1,decode($4,'hex'),'team-folder',NULL,NULL,'{}')`,
      [id, root, libraryPathKey(["Hidden"]), libraryPathKey(["Team"])],
    );
    guest = new ExternalLibraryGuestService(
      db,
      {
        checkSource: () => undefined,
        writerEnabled: () => true,
      } as unknown as ExternalLibrariesService,
      {} as ExternalLibraryUploadsService,
      proofs,
      new GuestLinkRegistry(registry),
    );
  });

  afterAll(async () => {
    if (registry) await rm(registry, { recursive: true, force: true });
    if (db?.isInitialized) {
      await db.query(`DROP SCHEMA "${schema}" CASCADE`);
      await db.destroy();
    }
  });
  async function create(
    read: boolean,
    deposit: boolean,
    password: string | null = null,
  ) {
    const link = await guest.create(actor, id, root, {
      read,
      deposit,
      days: 2,
      password,
    });
    return { ...link, token: link.path.split("/").at(-1)! };
  }

  it("allows deposit-only discovery without disclosing library or file names", async () => {
    const link = await create(false, true);
    expect(await guest.discover(link.token, undefined)).toEqual({
      read: false,
      deposit: true,
    });
    await expect(
      guest.entries(link.token, undefined, undefined, 0),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it("requires a link password and never exposes a closed child through the public tree", async () => {
    const link = await create(true, false, "example password");
    await expect(guest.discover(link.token, undefined)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    await expect(
      guest.unlock(link.token, "wrong", "example-ip"),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    const unlocked = await guest.unlock(
      link.token,
      "example password",
      "example-ip",
    );
    const directory = await guest.entries(
      link.token,
      unlocked.proof,
      undefined,
      0,
    );
    expect(directory.entries.map((entry) => entry.name)).toEqual([
      "Document.pdf",
    ]);
    await expect(
      guest.entries(link.token, unlocked.proof, libraryPathKey(["Team"]), 0),
    ).rejects.toBeInstanceOf(NotFoundException);

    await expect(
      guest.entries(link.token, unlocked.proof, libraryPathKey(["Hidden"]), 0),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it("lists a normal guest folder using a single repeatable-read transaction", async () => {
    const link = await create(true, false);
    const transactions = jest.spyOn(db, "transaction");
    try {
      const result = await guest.entries(link.token, undefined, undefined, 0);
      expect(result.entries.map((entry) => entry.name)).toEqual([
        "Document.pdf",
      ]);
      expect(transactions).toHaveBeenCalledTimes(1);
      expect(transactions.mock.calls[0]?.[0]).toBe("REPEATABLE READ");
    } finally {
      transactions.mockRestore();
    }
  });

  it("keeps a confirmed guest URL but excludes a registry revocation independent of the database", async () => {
    const link = await create(true, false);
    await expect(guest.discover(link.token, undefined)).resolves.toEqual({
      read: true,
      deposit: false,
    });
    const [saved] = await db.query<{ token_hash: Buffer }[]>(
      "SELECT token_hash FROM external_library_links WHERE id=$1",
      [link.id],
    );
    // The host registry and database are deliberately independent records.
    await new GuestLinkRegistry(registry).revoke(
      saved!.token_hash.toString("hex"),
    );
    await expect(guest.discover(link.token, undefined)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(
      (await guest.owned(actor, id, root)).find(
        (candidate) => candidate.id === link.id,
      ),
    ).toBeUndefined();
  });

  it("keeps an existing nested guest URL after the same volume is renumbered and reindexed", async () => {
    const libraryId = randomUUID();
    const folder = libraryPathKey(["Shared"]);
    const configured = (device: string, source: string) =>
      parseExternalSources(
        JSON.stringify([
          {
            key: "archive",
            root: "/external-libraries/archive",
            source,
            filesystemRoot: "/",
            filesystemType: "ext4",
            filesystemUuid: "00000000-0000-0000-0000-000000000001",
            device,
            inode: "2",
            birthtimeNs: "10",
          },
        ]),
      ).get("archive")!;
    let current = configured("100", "/dev/sdb1");
    const folderIdentity = (dev: bigint) =>
      libraryDescriptorIdentity(
        {
          dev,
          ino: 11n,
          birthtimeNs: 10n,
          ctimeNs: 2n,
          mtimeNs: 3n,
          size: 5n,
          nlink: 1n,
        },
        "folder",
      );
    const rescan = (generation: string | null, dev: bigint) =>
      new SqlLibrarySnapshotStore(db, {
        id: libraryId,
        revision: "0",
        generation,
      }).publish(libraryId, {
        sourceIdentity: current.identity,
        entries: [
          { path: ["Shared"], kind: "folder", identity: folderIdentity(dev) },
        ],
      });
    await db.query(
      "INSERT INTO external_libraries(id,name,source_identity) VALUES ($1,'Reboot archive',$2)",
      [libraryId, current.identity],
    );
    await rescan(null, 100n);
    await db.query(
      `INSERT INTO external_library_acl(library_id,path_key,folder_identity,read_mode,publish_users)
       VALUES ($1,decode($2,'hex'),$3,'all',ARRAY[1])`,
      [libraryId, folder, folderIdentity(100n)],
    );
    const service = new ExternalLibraryGuestService(
      db,
      {
        checkSource(identity: string) {
          if (identity !== current.identity) throw new NotFoundException();
        },
        writerEnabled: () => false,
      } as unknown as ExternalLibrariesService,
      {} as ExternalLibraryUploadsService,
      proofs,
      new GuestLinkRegistry(registry),
    );
    const issued = await service.create(actor, libraryId, folder, {
      read: true,
      deposit: false,
      days: 2,
      password: null,
    });
    const [library] = await db.query<{ generation: string }[]>(
      "SELECT generation FROM external_libraries WHERE id=$1",
      [libraryId],
    );
    current = configured("101", "/dev/sdc1");
    await rescan(library!.generation, 101n);
    await expect(
      service.discover(issued.path.split("/").at(-1)!, undefined),
    ).resolves.toEqual({ read: true, deposit: false });
  });

  it("keeps a preserved link readable while deposits wait out restored quota history", async () => {
    const link = await create(true, true);
    await db.query(
      "UPDATE external_library_links SET deposit_resume_at=clock_timestamp()+interval '24 hours' WHERE id=$1",
      [link.id],
    );
    await expect(guest.discover(link.token, undefined)).resolves.toEqual({
      read: true,
      deposit: false,
    });
    await db.query(
      "UPDATE external_library_links SET deposit_resume_at=clock_timestamp()-interval '1 second' WHERE id=$1",
      [link.id],
    );
    await expect(guest.discover(link.token, undefined)).resolves.toEqual({
      read: true,
      deposit: true,
    });
  });

  it("withdraws a live link when its creator loses publication permission or explicitly revokes it", async () => {
    const link = await create(true, true);
    await db.query(
      "UPDATE external_library_acl SET publish_users='{}' WHERE library_id=$1 AND path_key=decode($2,'hex')",
      [id, root],
    );
    try {
      await expect(
        guest.discover(link.token, undefined),
      ).rejects.toBeInstanceOf(NotFoundException);
    } finally {
      await db.query(
        "UPDATE external_library_acl SET publish_users=ARRAY[1] WHERE library_id=$1 AND path_key=decode($2,'hex')",
        [id, root],
      );
    }
    await guest.revoke(actor, link.id);
    await expect(guest.discover(link.token, undefined)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});
