import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseExternalSources } from "./library-catalog";
import { libraryDescriptorIdentity } from "./library-scan";
import { GuestLinkRegistry } from "./library-guest-registry";
import { ConfigService } from "@nestjs/config";
import {
  ConflictException,
  NotFoundException,
  UnauthorizedException,
} from "@nestjs/common";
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
        'CREATE TABLE users (id integer PRIMARY KEY,email text NOT NULL,"sessionVersion" bigint NOT NULL,"isActive" boolean NOT NULL,role text NOT NULL,"legacyAccessRevoked" boolean NOT NULL DEFAULT false)',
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

  it("manages own external links without recovering token or hashes; disabled links fail closed", async () => {
    const link = await create(true,false);
    const manager = guest as unknown as {managed(a:unknown,q:unknown):Promise<{items:Array<Record<string,unknown>>}>};
    const result = await manager.managed(actor,{});
    expect(result.items.find(row=>row.id===link.id)).toMatchObject({kind:"external",status:"active",downloadCount:null});
    expect(JSON.stringify(result)).not.toContain(link.token);
    expect(JSON.stringify(result)).not.toContain("token_hash");
    await db.query("UPDATE external_libraries SET enabled=false WHERE id=$1",[id]);
    try {
      expect((await manager.managed(actor,{})).items.find(row=>row.id===link.id)).toMatchObject({status:"unavailable",name:null});
    } finally {await db.query("UPDATE external_libraries SET enabled=true WHERE id=$1",[id]);}
    await guest.revoke(actor,link.id);
    expect((await manager.managed(actor,{})).items.find(row=>row.id===link.id)).toMatchObject({status:"revoked",revocable:false});
    await db.query(`INSERT INTO users (id,email,"sessionVersion","isActive",role) VALUES (98765,$1,1,true,'ADMIN')`,["admin-isolated@example.test"]);
    try {
      expect((await manager.managed({...actor,userId:98765},{})).items).toEqual([]);
    } finally {await db.query('DELETE FROM users WHERE id=98765');}
    await expect(manager.managed({...actor,userId:9999},{})).rejects.toThrow();
  });

  it("reports effective read/deposit permissions after ACL or readiness change",async()=>{
    const link=await create(true,true);
    const get=async()=> (await guest.managed(actor,{})).items.find(item=>item.id===link.id);
    expect(await get()).toMatchObject({status:"active",canRead:true,allowUpload:true});
    await db.query("UPDATE external_library_links SET deposit_resume_at=NOW()+interval '1 day' WHERE id=$1",[link.id]);
    expect(await get()).toMatchObject({status:"active",canRead:true,allowUpload:false});
    await db.query("UPDATE external_library_links SET deposit_resume_at='-infinity' WHERE id=$1",[link.id]);
    await db.query("UPDATE external_library_acl SET upload_users='{}' WHERE library_id=$1 AND path_key=decode($2,'hex')",[id,root]);
    try {
      expect(await get()).toMatchObject({status:"active",canRead:true,allowUpload:false});
    } finally {await db.query("UPDATE external_library_acl SET upload_users=ARRAY[1] WHERE library_id=$1 AND path_key=decode($2,'hex')",[id,root]);}
    await guest.revoke(actor,link.id);
    expect(await get()).toMatchObject({status:"revoked",canRead:false,allowUpload:false});
  });

  it("scans bounded source pages past expired nonmatches",async()=>{
    const link=await create(true,false);
    const expiredIds=Array.from({length:5},()=>randomUUID());
    try {
      for(const rowId of expiredIds) await db.query(`
        INSERT INTO external_library_links(id,library_id,folder_key,folder_identity,source_identity,created_by,token_hash,can_read,can_deposit,expires_at,created_at)
        VALUES($1,$2,decode($3,'hex'),'example-volume','example-volume',1,$4,true,false,NOW()-interval '1 day',NOW()+interval '1 minute')`,[rowId,id,root,randomBytes(32)]);
      const result=await guest.managed(actor,{limit:"2",status:"active",q:"Approved archive"});
      expect(result.items.map(item=>item.id)).toContain(link.id);
      // More than the hard scan cap: cursor follows the last inspected row,
      // not the last matching result, so even an empty page can continue.
      const extraIds=Array.from({length:96},()=>randomUUID());
      expiredIds.push(...extraIds);
      await db.query(`
        INSERT INTO external_library_links(id,library_id,folder_key,folder_identity,source_identity,created_by,token_hash,can_read,can_deposit,expires_at,created_at)
        SELECT x,$2,decode($3,'hex'),'example-volume','example-volume',1,decode(md5(x::text)||md5(x::text),'hex'),true,false,
          NOW()-interval '1 day',NOW()+interval '2 minute' FROM unnest($1::uuid[]) x`,[extraIds,id,root]);
      const first=await guest.managed(actor,{limit:"2",status:"active",q:"Approved archive"});
      expect(first.items).toEqual([]);
      expect(first.nextCursor).not.toBeNull();
      const second=await guest.managed(actor,{limit:"2",status:"active",q:"Approved archive",cursor:first.nextCursor!});
      expect(second.items.map(item=>item.id)).toContain(link.id);
    } finally {await db.query("DELETE FROM external_library_links WHERE id=ANY($1::uuid[])",[expiredIds]);await guest.revoke(actor,link.id);}
  });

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

  it("preserves independent guest reservations and revocations across a PostgreSQL rollback copy", async () => {
    const active = await create(true, true);
    const revoked = await create(true, true);
    const linkIds = [active.id, revoked.id];
    const requestId = randomUUID();
    let nextRequest = requestId;
    let captures = 0;
    type Upload = ExternalLibraryUploadsService["upload"];
    const service = new ExternalLibraryGuestService(
      db,
      {
        checkSource: () => undefined,
        writerEnabled: () => true,
      } as unknown as ExternalLibrariesService,
      {
        upload(
          _request: Parameters<Upload>[0],
          authorize: Parameters<Upload>[1],
        ) {
          // Only the stream publisher is stubbed. Real guest authorization and
          // its independent filesystem reservation run before the DB result.
          return db.transaction(async (manager) => {
            const admitted = await authorize(manager);
            await admitted.beforeNewCapture!(nextRequest);
            await manager.query(
              `INSERT INTO external_library_uploads
               (library_id,request_id,principal,folder_key,folder_identity,original_name,output_name,bytes,state)
               VALUES ($1,$2,$3,decode($4,'hex'),'example-volume','first.txt','result.txt',3,'done')`,
              [id, nextRequest, admitted.principal, root],
            );
            captures++;
          });
        },
      } as unknown as ExternalLibraryUploadsService,
      proofs,
      new GuestLinkRegistry(registry),
    );
    const attempt = (token: string) =>
      service.upload(token, undefined, {} as Parameters<Upload>[0]);
    try {
      // Snapshot old PostgreSQL rows before the reservation and revocation.
      // Later replay only this SQL copy, never touching the filesystem registry.
      await db.query(
        `CREATE TABLE rollback_guest_links AS SELECT * FROM external_library_links
         WHERE id=ANY($1::uuid[])`,
        [linkIds],
      );
      await db.query(
        `CREATE TABLE rollback_guest_uploads AS SELECT * FROM external_library_uploads
         WHERE library_id=$1 AND principal=$2`,
        [id, `g:${active.id}`],
      );
      await attempt(active.token);
      expect(captures).toBe(1);
      await guest.revoke(actor, revoked.id);

      await db.transaction(async (manager) => {
        await manager.query(
          "DELETE FROM external_library_uploads WHERE library_id=$1 AND principal=$2",
          [id, `g:${active.id}`],
        );
        await manager.query(
          "INSERT INTO external_library_uploads SELECT * FROM rollback_guest_uploads",
        );
        await manager.query(
          "DELETE FROM external_library_links WHERE id=ANY($1::uuid[])",
          [linkIds],
        );
        await manager.query(
          "INSERT INTO external_library_links SELECT * FROM rollback_guest_links",
        );
        await manager.query(
          "UPDATE external_libraries SET generation=NULL WHERE id=$1",
          [id],
        );
        await manager.query(
          `UPDATE external_library_acl SET upload_users='{}',publish_users='{}'
           WHERE library_id=$1 AND path_key=decode($2,'hex')`,
          [id, root],
        );
        await manager.query(
          `UPDATE external_library_links SET deposit_resume_at=clock_timestamp()+interval '24 hours'
           WHERE id=ANY($1::uuid[])`,
          [linkIds],
        );
      });
      const [oldRow] = await db.query<{ revoked_at: Date | null }[]>(
        "SELECT revoked_at FROM external_library_links WHERE id=$1",
        [revoked.id],
      );
      expect(oldRow?.revoked_at).toBeNull();
      expect(
        await db.query(
          "SELECT request_id FROM external_library_uploads WHERE request_id=$1",
          [requestId],
        ),
      ).toEqual([]);
      await expect(
        service.discover(active.token, undefined),
      ).rejects.toBeInstanceOf(NotFoundException);
      const [invalidated] = await db.query<
        { generation: string | null; revision: string }[]
      >("SELECT generation,revision FROM external_libraries WHERE id=$1", [id]);
      expect(invalidated?.generation).toBeNull();
      await new SqlLibrarySnapshotStore(db, {
        id,
        revision: String(invalidated!.revision),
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
      const [indexed] = await db.query<{ generation: string | null }[]>(
        "SELECT generation FROM external_libraries WHERE id=$1",
        [id],
      );
      expect(indexed?.generation).toEqual(expect.any(String));
      await expect(
        service.discover(active.token, undefined),
      ).rejects.toBeInstanceOf(NotFoundException);
      await db.query(
        `UPDATE external_library_acl SET upload_users=ARRAY[1],publish_users=ARRAY[1]
         WHERE library_id=$1 AND path_key=decode($2,'hex')`,
        [id, root],
      );
      await expect(service.discover(active.token, undefined)).resolves.toEqual({
        read: true,
        deposit: false,
      });
      await expect(attempt(active.token)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      await db.query(
        `UPDATE external_library_links SET deposit_resume_at=clock_timestamp()-interval '1 second'
         WHERE id=ANY($1::uuid[])`,
        [linkIds],
      );
      await expect(service.discover(active.token, undefined)).resolves.toEqual({
        read: true,
        deposit: true,
      });
      await expect(attempt(active.token)).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect(captures).toBe(1);
      nextRequest = randomUUID();
      await attempt(active.token);
      expect(captures).toBe(2);
      await expect(
        service.discover(revoked.token, undefined),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(attempt(revoked.token)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(captures).toBe(2);
    } finally {
      await db.query(
        `UPDATE external_library_acl SET upload_users=ARRAY[1],publish_users=ARRAY[1]
         WHERE library_id=$1 AND path_key=decode($2,'hex')`,
        [id, root],
      );
      await db.query(
        "DROP TABLE IF EXISTS rollback_guest_uploads, rollback_guest_links",
      );
    }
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
