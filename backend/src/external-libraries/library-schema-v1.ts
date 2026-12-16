import type { EntityManager } from "typeorm";

/** Immutable schema for external library catalogues and ACLs. */
export async function createExternalLibrarySchema(
  db: Pick<EntityManager, "query">,
): Promise<void> {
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
      kind varchar(6) NOT NULL CHECK (kind::text IN ('file'::text, 'folder'::text)),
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
      read_mode varchar(6) CHECK (read_mode::text IN ('closed'::text, 'all'::text, 'users'::text)),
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
