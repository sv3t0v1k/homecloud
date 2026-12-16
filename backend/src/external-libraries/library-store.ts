import { createHash, randomUUID } from "node:crypto";
import type { DataSource, EntityManager } from "typeorm";
import { LibraryAccess, type LibraryFolderRule } from "./library-access";
import type { LibrarySnapshot, LibrarySnapshotStore } from "./library-index";

// Schema draft: not auto-migrated until Backup/Restore recognizes the exact catalog.
export async function createLibraryTables(db: EntityManager): Promise<void> {
  await db.query(`
    CREATE TABLE external_libraries (
      id uuid PRIMARY KEY,
      name varchar(120) NOT NULL CHECK (length(name) > 0),
      source_identity varchar(240) NOT NULL CHECK (length(source_identity) > 0),
      revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
      generation uuid
    );
    CREATE TABLE external_library_nodes (
      library_id uuid NOT NULL REFERENCES external_libraries(id) ON DELETE CASCADE,
      generation uuid NOT NULL,
      path_key bytea NOT NULL CHECK (octet_length(path_key) = 32),
      parent_key bytea NOT NULL CHECK (octet_length(parent_key) = 32),
      node_path text[] NOT NULL CHECK (cardinality(node_path) > 0 AND array_ndims(node_path) = 1),
      kind varchar(6) NOT NULL CHECK (kind IN ('file', 'folder')),
      identity varchar(240) NOT NULL CHECK (length(identity) > 0),
      bytes bigint CHECK (bytes >= 0),
      CHECK ((kind = 'folder' AND bytes IS NULL) OR (kind = 'file' AND bytes IS NOT NULL)),
      PRIMARY KEY (library_id, generation, path_key)
    );
    CREATE INDEX external_library_nodes_children_idx ON external_library_nodes
      (library_id, generation, parent_key);
    CREATE TABLE external_library_acl (
      library_id uuid NOT NULL REFERENCES external_libraries(id) ON DELETE CASCADE,
      path_key bytea NOT NULL CHECK (octet_length(path_key) = 32),
      folder_identity varchar(240) NOT NULL CHECK (length(folder_identity) > 0),
      read_mode varchar(6) CHECK (read_mode IN ('closed', 'all', 'users')),
      read_users integer[],
      upload_users integer[],
      publish_users integer[],
      CHECK ((read_mode IS NOT DISTINCT FROM 'users') = (read_users IS NOT NULL)),
      CHECK (read_users IS NULL OR (0 < ALL(read_users) AND array_position(read_users, NULL) IS NULL)),
      CHECK (upload_users IS NULL OR (0 < ALL(upload_users) AND array_position(upload_users, NULL) IS NULL)),
      CHECK (publish_users IS NULL OR (0 < ALL(publish_users) AND array_position(publish_users, NULL) IS NULL)),
      PRIMARY KEY (library_id, path_key)
    );
  `);
}

export interface LibraryScanBaseline {
  readonly id: string;
  readonly revision: string;
  readonly generation: string | null;
}

function pathKey(path: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify(path)).digest("hex");
}

export class SqlLibrarySnapshotStore implements LibrarySnapshotStore {
  private readonly baseline: LibraryScanBaseline;

  constructor(
    private readonly db: DataSource,
    baseline: LibraryScanBaseline,
  ) {
    this.baseline = { ...baseline };
  }

  async publish(id: string, snapshot: LibrarySnapshot): Promise<void> {
    if (id !== this.baseline.id)
      throw new Error("Scan belongs to another library");
    if (snapshot.entries.length > 50_000)
      throw new Error("Library index exceeds entry budget");
    const rows = JSON.stringify(
      snapshot.entries.map((entry) => ({
        path_key: pathKey(entry.path),
        parent_key: pathKey(entry.path.slice(0, -1)),
        node_path: entry.path,
        kind: entry.kind,
        identity: entry.identity,
        bytes: entry.kind === "file" ? entry.size : null,
      })),
    );
    if (Buffer.byteLength(rows) > 24 * 1024 * 1024)
      throw new Error("Library index exceeds byte budget");

    const next = randomUUID();
    await this.db.transaction(async (manager) => {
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
    });
  }
}

type ActiveFolderRow = {
  id: string;
  parent_id: string | null;
  replaced: boolean;
  read_mode: "closed" | "all" | "users" | null;
  read_users: number[] | null;
  upload_users: number[] | null;
};

/** Compile one committed index + ACL snapshot. The caller must still verify the live disk before serving it. */
export async function readLibraryAccess(
  db: DataSource,
  id: string,
): Promise<LibraryAccess | undefined> {
  const rows = await db.query<ActiveFolderRow[]>(
    `WITH library AS (
        SELECT id, generation, source_identity FROM external_libraries
        WHERE id = $1::uuid AND generation IS NOT NULL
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
             a.read_mode, a.read_users, a.upload_users
      FROM folders f LEFT JOIN external_library_acl a
        ON a.library_id = f.library_id AND a.path_key = f.path_key`,
    [id, pathKey([])],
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
      };
    }),
  );
}
