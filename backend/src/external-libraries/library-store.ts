import { createHash, randomUUID } from "node:crypto";
import type { DataSource, EntityManager } from "typeorm";
import { LibraryAccess, type LibraryFolderRule } from "./library-access";
import type { LibrarySnapshot, LibrarySnapshotStore } from "./library-index";

import { createExternalLibrarySchema } from "./library-schema-v1";
import { ExternalLibraryEnabled1792833900000 } from "../migrations/1792833900000-ExternalLibraryEnabled";
import { ExternalLibraryManagement1792834000000 } from "../migrations/1792834000000-ExternalLibraryManagement";
import { ExternalLibraryReplacement1792834100000 } from "../migrations/1792834100000-ExternalLibraryReplacement";
import { ExternalLibraryReplacementCapture1792834200000 } from "../migrations/1792834200000-ExternalLibraryReplacementCapture";
import type { QueryRunner } from "typeorm";

// Current-schema test fixture; immutable historical migration remains unchanged.
export async function createLibraryTables(db: Pick<EntityManager, "query">) {
  await createExternalLibrarySchema(db);
  await new ExternalLibraryEnabled1792833900000().up(db as QueryRunner);
  await new ExternalLibraryManagement1792834000000().up(db as QueryRunner);
  await new ExternalLibraryReplacement1792834100000().up(db as QueryRunner);
  await new ExternalLibraryReplacementCapture1792834200000().up(db as QueryRunner);
}

export interface LibraryScanBaseline {
  readonly id: string;
  readonly revision: string;
  readonly generation: string | null;
  readonly managementOperationId?: string;
}

export function libraryPathKey(path: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify(path)).digest("hex");
}

export class SqlLibrarySnapshotStore implements LibrarySnapshotStore {
  private readonly baseline: LibraryScanBaseline;

  constructor(
    private readonly db: DataSource,
    baseline: LibraryScanBaseline,
    private readonly beforePublish?: (manager: EntityManager) => Promise<void>,
  ) {
    this.baseline = { ...baseline };
  }

  async publish(
    id: string,
    snapshot: LibrarySnapshot,
    manager?: EntityManager,
  ): Promise<void> {
    if (id !== this.baseline.id)
      throw new Error("Scan belongs to another library");
    if (snapshot.entries.length > 50_000)
      throw new Error("Library index exceeds entry budget");
    if (
      snapshot.entries.some((e) =>
        e.path.some((name) => name.startsWith(".homecloud-management-")),
      )
    )
      throw new Error("Private management path must not enter the index");
    const rows = JSON.stringify(
      snapshot.entries.map((entry) => ({
        path_key: libraryPathKey(entry.path),
        parent_key: libraryPathKey(entry.path.slice(0, -1)),
        node_path: entry.path,
        kind: entry.kind,
        identity: entry.identity,
        bytes: entry.kind === "file" ? entry.size : null,
      })),
    );
    if (Buffer.byteLength(rows) > 24 * 1024 * 1024)
      throw new Error("Library index exceeds byte budget");

    const next = randomUUID();
    const commit = async (manager: EntityManager) => {
      await this.beforePublish?.(manager);
      // A pending claim mutates the library row itself. Fresh row-lock cut,
      // not a stale NOT EXISTS snapshot when another transaction commits.
      const [locked] = await manager.query<
        { management_pending: string | null }[]
      >(
        "SELECT management_pending FROM external_libraries WHERE id=$1::uuid FOR UPDATE",
        [id],
      );
      if (
        !locked ||
        locked.management_pending !==
          (this.baseline.managementOperationId ?? null)
      )
        throw new Error("External library management operation pending");
      const updated: unknown[] = await manager.query(
        `WITH published AS (
           UPDATE external_libraries SET generation = $1::uuid
             WHERE id = $2::uuid AND source_identity = $3
               AND revision = $4::bigint
               AND generation IS NOT DISTINCT FROM $5::uuid
             RETURNING id
         ) SELECT id FROM published`,
        [
          next,
          id,
          snapshot.sourceIdentity,
          this.baseline.revision,
          this.baseline.generation,
        ],
      );
      if (updated.length !== 1)
        throw new Error("External library changed during scan");

      await manager.query(
        `INSERT INTO external_library_nodes
           (library_id, generation, path_key, parent_key, node_path, kind, identity, bytes)
         SELECT $1::uuid, $2::uuid, decode(r.path_key, 'hex'), decode(r.parent_key, 'hex'),
                r.node_path, r.kind, r.identity, r.bytes
           FROM jsonb_to_recordset($3::jsonb) AS r(
             path_key text, parent_key text, node_path text[], kind text,
             identity text, bytes bigint
           )`,
        [id, next, rows],
      );
      await manager.query(
        "DELETE FROM external_library_nodes WHERE library_id = $1::uuid AND generation <> $2::uuid",
        [id, next],
      );
    };
    if (manager) await commit(manager);
    else await this.db.transaction(commit);
  }
}

type ActiveFolderRow = {
  id: string;
  parent_id: string | null;
  replaced: boolean;
  read_mode: "closed" | "all" | "users" | null;
  read_users: number[] | null;
  upload_users: number[] | null;
  publish_users: number[] | null;
  manage_users: number[] | null;
};

/** Compile one committed index + ACL snapshot. The caller must still verify the live disk before serving it. */
export async function readLibraryAccess(
  db: Pick<EntityManager, "query">,
  id: string,
  pendingOperationId?: string,
): Promise<LibraryAccess | undefined> {
  const rows = await db.query<ActiveFolderRow[]>(
    `WITH library AS (
        SELECT id, generation, source_identity FROM external_libraries
        WHERE id = $1::uuid AND enabled AND (management_pending IS NULL OR management_pending=$3::uuid) AND generation IS NOT NULL
      ), folders AS (
        SELECT id AS library_id, decode($2, 'hex') AS path_key, NULL::bytea AS parent_key,
               source_identity AS identity FROM library
        UNION ALL
        SELECT n.library_id, n.path_key, n.parent_key, n.identity
        FROM external_library_nodes n JOIN library l
          ON n.library_id = l.id AND n.generation = l.generation
        WHERE n.kind = 'folder'
      )
      SELECT encode(f.path_key, 'hex') AS id,
             encode(f.parent_key, 'hex') AS parent_id,
             (a.folder_identity IS NOT NULL AND a.folder_identity <> f.identity) AS replaced,
             a.read_mode, a.read_users, a.upload_users, a.publish_users, CASE WHEN (SELECT management_enabled FROM external_libraries WHERE id=f.library_id) THEN a.manage_users ELSE NULL END AS manage_users
      FROM folders f LEFT JOIN external_library_acl a
        ON a.library_id = f.library_id AND a.path_key = f.path_key`,
    [id, libraryPathKey([]), pendingOperationId ?? null],
  );
  if (rows.length === 0) return undefined;
  return new LibraryAccess(
    rows.map((row) => {
      const rule: LibraryFolderRule | undefined =
        row.read_mode === null
          ? undefined
          : row.read_mode === "users"
            ? { kind: "users", userIds: (row.read_users ?? []).map(String) }
            : { kind: row.read_mode };
      return {
        id: row.id,
        parentId: row.parent_id,
        suspended: row.replaced,
        rule,
        uploadUserIds: row.upload_users?.map(String),
        publishUserIds: row.publish_users?.map(String),
        manageUserIds: row.manage_users?.map(String),
      };
    }),
  );
}
