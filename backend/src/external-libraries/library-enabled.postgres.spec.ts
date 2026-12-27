import { randomUUID } from "node:crypto";
import { ConfigService } from "@nestjs/config";
import { DataSource } from "typeorm";
import { createExternalDeliverySchema } from "./library-delivery-schema-v1";
import { createNfsAppendOperationsSchema } from "./nfs-append/nfs-append-schema";
import {
  createLibraryTables,
  libraryPathKey,
  readLibraryAccess,
  SqlLibrarySnapshotStore,
} from "./library-store";
import { resolveDeliveryTarget } from "./library-delivery-target";
import { ExternalLibrariesService } from "./external-libraries.service";
import { parseExternalSources } from "./library-catalog";
import { GuestLinkRegistry } from "./library-guest-registry";
import { ExternalLibraryGuestService } from "./library-guest.service";
import type { ExternalLibraryUploadsService } from "./library-uploads.service";
import { readNavigation } from "./library-navigation";
import {
  appendFixtureSource,
  rawAppend,
  appendFixtureSha,
} from "./nfs/nfs-append-reader.fixture";
import { nfsAppendDirectoryIdentity } from "./nfs-append/nfs-append-directory-identity";
import { createNfsAppendAdmission } from "./nfs-append/nfs-append-admission";
import { AppendOperationRepository } from "./nfs-append/nfs-append-operations";
import { NfsAppendCatalogue } from "./nfs-append/nfs-append-catalogue";
import { NfsLibraryRegistry } from "./nfs/nfs-library-adapter";
import { readNfsGeneration } from "./nfs/nfs-library-adapter";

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
const actor = { userId: 1, email: "admin@example.test", sessionVersion: "1" };
const root = libraryPathKey([]);
pg("external library enabled policy with real PostgreSQL", () => {
  const schema = "enabled_" + randomUUID().replace(/-/g, "");
  const id = randomUUID(),
    nfs = randomUUID();
  const nfsIdentity = appendFixtureSource.identity;
  let db: DataSource, service: ExternalLibrariesService;
  beforeAll(async () => {
    db = await new DataSource({
      type: "postgres",
      url,
      extra: { options: `-c search_path=${schema}` },
    }).initialize();
    await db.query(`CREATE SCHEMA "${schema}"`);
    await db.query(
      'CREATE TABLE users (id integer PRIMARY KEY,email text NOT NULL,"sessionVersion" bigint NOT NULL,"isActive" boolean NOT NULL,"legacyAccessRevoked" boolean NOT NULL,role text NOT NULL)',
    );
    await db.query(
      "CREATE TABLE upload_admission_settings(id int PRIMARY KEY,manual_paused boolean NOT NULL); INSERT INTO upload_admission_settings VALUES(1,false)",
    );
    await db.query(
      "INSERT INTO users VALUES(1,'admin@example.test',1,true,false,'ADMIN'),(2,'user@example.test',1,true,false,'USER')",
    );
    await db.transaction(async (manager) => {
      await createLibraryTables(manager);
      await createExternalDeliverySchema(manager);
      await createNfsAppendOperationsSchema(manager);
    });
    service = new ExternalLibrariesService(db, config);
    jest
      .spyOn(service, "checkSource")
      .mockReturnValue({} as ReturnType<typeof service.checkSource>);
  });
  beforeEach(async () => {
    await db.query("DELETE FROM nfs_append_operations");
    await db.query("TRUNCATE external_libraries CASCADE");
    await db.query(
      "INSERT INTO external_libraries(id,name,source_identity) VALUES($1,'Archive',$2),($3,'NAS',$4)",
      [id, identity, nfs, nfsIdentity],
    );
    await new SqlLibrarySnapshotStore(db, {
      id,
      revision: "0",
      generation: null,
    }).publish(id, {
      sourceIdentity: identity,
      entries: [
        { path: ["Photos"], kind: "folder", identity: "photos" },
        { path: ["Photos", "Holiday"], kind: "folder", identity: "holiday" },
        { path: ["Reports"], kind: "folder", identity: "reports" },
      ],
    });
    await db.query(
      "INSERT INTO external_library_acl(library_id,path_key,folder_identity,read_mode,upload_users,publish_users) VALUES($1,decode($2,'hex'),$3,'all',ARRAY[1],ARRAY[1])",
      [id, root, identity],
    );
  });
  afterAll(async () => {
    if (db?.isInitialized) {
      await db.query(`DROP SCHEMA "${schema}" CASCADE`);
      await db.destroy();
    }
  });
  it("reversibly gates shelf, navigation, delivery and NFS direct binding; preserves index and ACL", async () => {
    const initial = await service.adminView(actor);
    expect(initial.libraries.find((x) => x.id === id)).toMatchObject({
      enabled: true,
      available: true,
      revision: "0",
    });
    expect(await service.list(actor)).toEqual([
      expect.objectContaining({ id }),
    ]);
    expect(
      await service.setEnabled(actor, id, {
        enabled: false,
        expectedRevision: "0",
      }),
    ).toEqual({ id, enabled: false, revision: "1" });
    expect(
      await service.setEnabled(actor, id, {
        enabled: false,
        expectedRevision: "1",
      }),
    ).toEqual({ id, enabled: false, revision: "1" });
    await expect(
      service.setEnabled(actor, id, { enabled: true, expectedRevision: "0" }),
    ).rejects.toMatchObject({ response: { code: "LIBRARY_CHANGED" } });
    expect(await service.list(actor)).toEqual([]);
    expect(await readLibraryAccess(db, id)).toBeUndefined();
    expect(await readNavigation(db, id, "1", null, 0, 100)).toBeUndefined();
    await expect(
      db.transaction((m) => resolveDeliveryTarget(m, id, root, true)),
    ).rejects.toThrow();
    await expect(service.browse(actor, id, null, 0)).rejects.toThrow();
    expect(
      await db.query("SELECT count(*)::int AS n FROM external_library_nodes"),
    ).toEqual([{ n: 3 }]);
    expect(
      await db.query("SELECT count(*)::int AS n FROM external_library_acl"),
    ).toEqual([{ n: 1 }]);
    expect(
      await service.setEnabled(actor, id, {
        enabled: true,
        expectedRevision: "1",
      }),
    ).toEqual({ id, enabled: true, revision: "2" });
    expect(await readLibraryAccess(db, id)).toBeDefined();
    await service.setEnabled(actor, nfs, {
      enabled: false,
      expectedRevision: "0",
    });
    await expect(
      db.transaction((m) => readNfsGeneration(m, nfs)),
    ).rejects.toThrow();
    expect(
      await db.transaction((m) => readNfsGeneration(m, nfs, true, true)),
    ).toMatchObject({ revision: "1" });
  });
  it("keeps an existing guest URL and password proof but makes it unavailable until re-enabled", async () => {
    const active = new Set<string>();
    const registry = {
      issue: async (hash: string) => {
        active.add(hash);
      },
      isActive: async (hash: string) => active.has(hash),
      revoke: async (hash: string) => {
        active.delete(hash);
      },
    };
    const guest = new ExternalLibraryGuestService(
      db,
      service,
      {} as ExternalLibraryUploadsService,
      new ConfigService({ JWT_SECRET: "isolated-fixture-key" }),
      registry as unknown as GuestLinkRegistry,
    );
    const link = await guest.create(actor, id, root, {
      read: true,
      deposit: false,
      days: 2,
      password: "fixture password",
    });
    const token = link.path.split("/").at(-1)!;
    const grant = await guest.unlock(token, "fixture password", "ip");
    expect(await guest.discover(token, grant.proof)).toMatchObject({
      read: true,
    });
    await service.setEnabled(actor, id, {
      enabled: false,
      expectedRevision: "0",
    });
    await expect(guest.discover(token, grant.proof)).rejects.toThrow();
    await expect(
      guest.unlock(token, "fixture password", "ip"),
    ).rejects.toThrow();
    await expect(
      guest.entries(token, grant.proof, undefined, 0),
    ).rejects.toThrow();
    await expect(guest.owned(actor, id, root)).rejects.toThrow();
    expect(
      await db.query("SELECT id,revoked_at FROM external_library_links"),
    ).toEqual([{ id: link.id, revoked_at: null }]);
    expect(active.size).toBe(1);
    await service.setEnabled(actor, id, {
      enabled: true,
      expectedRevision: "1",
    });
    expect(await guest.discover(token, grant.proof)).toEqual({
      read: true,
      deposit: false,
    });
  });
  it("supports bounded tree/search on disabled libraries without changing ACL", async () => {
    await service.setEnabled(actor, id, {
      enabled: false,
      expectedRevision: "0",
    });
    const top = await service.adminFolders(actor, id, 0, "root");
    expect(top.entries.map((x) => [x.path, x.hasChildren])).toEqual([
      [[], true],
      [["Photos"], true],
      [["Reports"], false],
    ]);
    expect(
      (
        await service.adminFolders(actor, id, 0, libraryPathKey(["Photos"]))
      ).entries.map((x) => x.path),
    ).toEqual([["Photos", "Holiday"]]);
    expect(
      (
        await service.adminFolders(actor, id, 0, undefined, "pHoToS/hOlIdAy")
      ).entries.map((x) => x.path),
    ).toEqual([["Photos", "Holiday"]]);
    await expect(
      service.adminFolders(actor, id, 0, "root", "photos"),
    ).rejects.toThrow();
    await expect(
      service.adminFolders(actor, id, 0, "f".repeat(64)),
    ).rejects.toThrow();
    await expect(
      service.adminFolders({ ...actor, userId: 2 }, id, 0, "root"),
    ).rejects.toThrow();
  });
  it("does not disable a pending local deposit or NFS journal, with rollback preserving revision", async () => {
    await db.query(
      "INSERT INTO external_library_uploads(library_id,request_id,principal,folder_key,folder_identity,original_name,output_name,bytes,state) VALUES($1,$2,'test',decode($3,'hex'),$4,'a','a',1,'capturing')",
      [id, randomUUID(), root, identity],
    );
    await expect(
      service.setEnabled(actor, id, { enabled: false, expectedRevision: "0" }),
    ).rejects.toMatchObject({ response: { code: "LIBRARY_BUSY" } });
    await db.query("UPDATE external_library_uploads SET state='failed'");
    const operationId = randomUUID(),
      stageName = "hc-" + "a".repeat(32);
    const reservation = {
      operationId,
      ownerId: "1",
      sourceIdentity: nfsIdentity,
      stageName,
    };
    await db.query(
      "INSERT INTO nfs_append_operations(operation_id,owner_id,source_identity,stage_name,reservation) VALUES($1,1,$2,$3,$4)",
      [operationId, nfsIdentity, stageName, JSON.stringify(reservation)],
    );
    await expect(
      service.setEnabled(actor, nfs, { enabled: false, expectedRevision: "0" }),
    ).rejects.toMatchObject({ response: { code: "LIBRARY_BUSY" } });
    await db.query(
      "UPDATE nfs_append_operations SET phase='cancelled',stage_allowed=false",
    );
    expect(
      await service.setEnabled(actor, nfs, {
        enabled: false,
        expectedRevision: "0",
      }),
    ).toMatchObject({ revision: "1" });
    expect(
      await service.setEnabled(actor, id, {
        enabled: false,
        expectedRevision: "0",
      }),
    ).toMatchObject({ revision: "1" });
  });
  it("serializes the real NFS reserve callback against disable; cancellation metadata remains reachable", async () => {
    const profile = appendFixtureSource,
      owner = { ...actor, userId: 2 };
    const folder = libraryPathKey([profile.uploadDirectory]);
    const folderIdentity = nfsAppendDirectoryIdentity(
      profile,
      profile.uploadHandleSha256,
    );
    await new SqlLibrarySnapshotStore(db, {
      id: nfs,
      revision: "0",
      generation: null,
    }).publish(nfs, {
      sourceIdentity: nfsIdentity,
      entries: [
        {
          path: [profile.uploadDirectory],
          kind: "folder",
          identity: folderIdentity,
        },
      ],
    });
    await db.query(
      "INSERT INTO external_library_acl(library_id,path_key,folder_identity,read_mode,upload_users) VALUES($1,decode($2,'hex'),$3,'all',ARRAY[2])",
      [nfs, folder, folderIdentity],
    );
    const admission = createNfsAppendAdmission(profile, owner, nfs);
    let release!: () => void, locked!: () => void;
    const gate = new Promise<void>((r) => {
        release = r;
      }),
      ready = new Promise<void>((r) => {
        locked = r;
      });
    const repo = new AppendOperationRepository(
      db,
      undefined,
      admission.stage,
      async (manager, reservation) => {
        const result = await admission.reserve(manager, reservation);
        locked();
        await gate;
        return result;
      },
    );
    const data = {
      operationId: randomUUID(),
      finalName: "sample.txt",
      sha256: appendFixtureSha("abc"),
      size: "3",
    };
    const reservation = repo.reserve(profile, "2", data);
    // Propagate setup failures instead of timing out with an unresolved gate.
    await Promise.race([
      ready,
      reservation.then(() => {
        throw Error("unexpected reservation before gate");
      }),
    ]);
    const outcome = service
      .setEnabled(actor, nfs, { enabled: false, expectedRevision: "0" })
      .then(
        () => null,
        (e) => e,
      );
    release();
    await reservation;
    expect(await outcome).toMatchObject({ response: { code: "LIBRARY_BUSY" } });
    await db.query(
      "UPDATE nfs_append_operations SET phase='cancelled',stage_allowed=false",
    );
    await service.setEnabled(actor, nfs, {
      enabled: false,
      expectedRevision: "0",
    });
    const registry = new NfsLibraryRegistry(
      undefined,
      new Set(),
      undefined,
      JSON.stringify([rawAppend]),
      repo,
    );
    const catalogue = new NfsAppendCatalogue(db, registry);
    await expect(
      catalogue.cancellationTarget(owner, nfs, folder),
    ).resolves.toMatchObject({ identity: nfsIdentity });
    const next = { ...data, operationId: randomUUID() };
    await expect(
      new AppendOperationRepository(
        db,
        undefined,
        admission.stage,
        admission.reserve,
      ).reserve(profile, "2", next),
    ).rejects.toThrow();
  });
  it("locks admission vs disable in a real concurrent transaction and refuses invalid or revoked admin input", async () => {
    await expect(
      service.setEnabled({ ...actor, userId: 2 }, id, {
        enabled: false,
        expectedRevision: "0",
      }),
    ).rejects.toThrow();
    await expect(
      service.setEnabled(actor, id, { enabled: false, expectedRevision: 0 }),
    ).rejects.toThrow();
    await expect(
      service.setEnabled(actor, id, {
        enabled: false,
        expectedRevision: "0",
        extra: true,
      }),
    ).rejects.toThrow();
    const runner = db.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      await resolveDeliveryTarget(runner.manager, id, root, true);
      const disabling = service.setEnabled(actor, id, {
        enabled: false,
        expectedRevision: "0",
      });
      const outcome = disabling.then(
        () => null,
        (e) => e,
      );
      await runner.query(
        "INSERT INTO external_library_uploads(library_id,request_id,principal,folder_key,folder_identity,original_name,output_name,bytes,state) VALUES($1,$2,'test',decode($3,'hex'),$4,'a','a',1,'prepared')",
        [id, randomUUID(), root, identity],
      );
      await runner.commitTransaction();
      expect(await outcome).toMatchObject({
        response: { code: "LIBRARY_BUSY" },
      });
    } finally {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
    }
  });
});
