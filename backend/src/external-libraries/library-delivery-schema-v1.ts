import type { EntityManager } from "typeorm";

/** Delivery state is independent of the legacy public-share and SSD tables. */
export async function createExternalDeliverySchema(
  db: Pick<EntityManager, "query">,
): Promise<void> {
  await db.query(`
    CREATE TABLE external_library_links (
      id uuid PRIMARY KEY,
      library_id uuid NOT NULL REFERENCES external_libraries(id) ON DELETE CASCADE,
      folder_key bytea NOT NULL CHECK (octet_length(folder_key) = 32),
      folder_identity varchar(240) NOT NULL,
      source_identity varchar(240) NOT NULL,
      created_by integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
      password_hash varchar(100),
      can_read boolean NOT NULL,
      can_deposit boolean NOT NULL,
      expires_at timestamptz NOT NULL,
      revoked_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      deposit_resume_at timestamptz NOT NULL DEFAULT '-infinity',
      CHECK (can_read OR can_deposit)
    );
    CREATE INDEX external_library_links_owner_idx ON external_library_links (created_by, library_id);
    CREATE TABLE external_library_uploads (
      library_id uuid NOT NULL REFERENCES external_libraries(id) ON DELETE CASCADE,
      request_id uuid NOT NULL,
      principal varchar(80) NOT NULL,
      folder_key bytea NOT NULL CHECK (octet_length(folder_key) = 32),
      folder_identity varchar(240) NOT NULL,
      original_name varchar(220) NOT NULL,
      output_name varchar(240) NOT NULL,
      bytes bigint NOT NULL CHECK (bytes >= 0 AND bytes <= 1073741824),
      staged_inode varchar(240),
      body_sha256 varchar(64) CHECK (body_sha256 IS NULL OR length(body_sha256) = 64),
      state varchar(12) NOT NULL CHECK (state::text IN ('capturing'::text,'prepared'::text,'done'::text,'uncertain'::text,'failed'::text)),
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (library_id, request_id)
    );
    CREATE INDEX external_library_uploads_principal_idx ON external_library_uploads (library_id, principal, created_at);
  `);
}
