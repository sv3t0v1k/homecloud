import { createHash } from "node:crypto";
import { MigrationInterface, QueryRunner } from "typeorm";
import {
  LEGACY_UPLOAD_WORKSPACE_ID,
  SSD_UPLOAD_WORKSPACE_ID,
} from "../entities/upload-workspace.entity";
import { validateRoot } from "../storage/storage-mount-registry";
import { LEGACY_STORAGE_ID } from "../storage/storage-placement";

const defaultRoot = "/ssd";

// SHA-256 of pg_proc.prosrc from 521 after 523 allows FK invalidation.
// The public trigger validates the live share and ancestry for both workspaces.
const publicGuardSha256 = "3b3e970ea77b51845a57686cb729236cfa310e47c913c7ee0a86120ec438fb2c";

// Rebuild both versions from validated roots. Never execute catalog source.
// The marker from migration 39 distinguishes an added /ssd from an enrolled one.
function binding(legacy: string, previous: string | undefined, legacyOnly: boolean, allowPublic: boolean): string {
  const ssd = legacyOnly ? undefined : previous ?? defaultRoot;
  const origin = allowPublic
    ? `(NEW.origin='owner' OR (NEW.origin='public' AND (TG_OP='UPDATE' OR
        (NEW."parentId" IS NOT NULL AND NEW."shareLinkId" IS NOT NULL AND NEW."shareRootFolderId" IS NOT NULL))))`
    : "NEW.origin='owner'";
  const marker = ssd && !previous ? "-- 1792832100000: previously legacy only" : "";
  const ssdClause = ssd
    ? `OR (NEW."workspaceId"='${SSD_UPLOAD_WORKSPACE_ID}'::uuid AND
      NEW."tempPath"='${ssd.replace(/'/g, "''")}/' || NEW."uploadId" AND NEW."expectedSha256" IS NOT NULL AND ${origin})`
    : "";
  return `${marker}
      BEGIN
        IF TG_OP = 'UPDATE' THEN
          IF NEW."workspaceId" IS DISTINCT FROM OLD."workspaceId" OR NEW."tempPath" IS DISTINCT FROM OLD."tempPath" OR NEW."uploadId" IS DISTINCT FROM OLD."uploadId" OR NEW."expectedSha256" IS DISTINCT FROM OLD."expectedSha256"
          THEN RAISE EXCEPTION 'Upload session binding is immutable'; END IF;
        END IF;
        IF NEW."uploadId" !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' OR NOT (
          (NEW."workspaceId"='${LEGACY_UPLOAD_WORKSPACE_ID}'::uuid AND NEW."tempPath"='${legacy.replace(/'/g, "''")}/.tmp/' || NEW."uploadId") ${ssdClause})
        THEN RAISE EXCEPTION 'Invalid or inconsistent upload workspace binding'; END IF;
        RETURN NEW;
      END `;
}

export class EnablePublicSsdUploadBinding1792832200000 implements MigrationInterface {
  name = "EnablePublicSsdUploadBinding1792832200000";

  async up(runner: QueryRunner): Promise<void> {
    await this.change(runner, true);
  }

  async down(runner: QueryRunner): Promise<void> {
    await this.change(runner, false);
  }

  private async change(runner: QueryRunner, up: boolean): Promise<void> {
    if (!runner.isTransactionActive) throw new Error("SSD binding requires a transaction");
    await runner.query(`LOCK TABLE upload_sessions, ssd_finalization_operations IN ACCESS EXCLUSIVE MODE`);
    const guards = await runner.query(`
      SELECT t.tgname, p.prosrc FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid
      WHERE t.tgrelid='upload_sessions'::regclass
        AND t.tgenabled='O' AND t.tgtype=23 AND t.tgqual IS NULL
        AND t.tgattr=''::int2vector AND t.tgnargs=0
        AND NOT p.prosecdef AND p.proconfig IS NULL
        AND ((t.tgname='TR_upload_session_binding' AND p.oid='guard_upload_session_binding()'::regprocedure)
          OR (t.tgname='TR_public_upload_binding' AND p.oid='guard_public_upload_binding()'::regprocedure))
        AND p.pronamespace=current_schema()::regnamespace
        AND p.prolang=(SELECT oid FROM pg_language WHERE lanname='plpgsql')`);
    const guard = guards.find((row: { tgname: string }) => row.tgname === "TR_upload_session_binding");
    const share = guards.find((row: { tgname: string }) => row.tgname === "TR_public_upload_binding");
    if (!share || createHash("sha256").update(share.prosrc).digest("hex") !== publicGuardSha256)
      throw new Error("Missing or altered public upload guard");
    if (!guard) throw new Error("Missing or disabled upload binding guard");
    const source: string = guard.prosrc;
    const legacy = process.env.STORAGE_PATH || "/storage";
    validateRoot(legacy);
    const match = /NEW\."tempPath"='((?:[^']|'')*)\/' \|\| NEW\."uploadId" AND NEW\."expectedSha256"/.exec(source);
    const previous = source.startsWith("-- 1792832100000:") ? undefined : match?.[1].replace(/''/g, "'");
    const ssd = previous ?? defaultRoot;
    validateRoot(ssd);
    const overlap = ssd === legacy || ssd.startsWith(legacy + "/") || legacy.startsWith(ssd + "/");
    // A legacy-only installation may already use /ssd as permanent storage.
    // Its exact 520 guard is the correct state in both directions.
    const legacyOnly = overlap && !previous && !process.env.UPLOAD_SSD_PATH;
    if (ssd.length > 450 || (overlap && !legacyOnly) ||
        (process.env.UPLOAD_SSD_PATH && process.env.UPLOAD_SSD_PATH !== ssd))
      throw new Error("Conflicting SSD workspace mapping");

    const original = binding(legacy, previous, legacyOnly, false);
    const enabled = binding(legacy, previous, legacyOnly, true);
    if (source !== enabled && (!up || source !== original))
      throw new Error("Unexpected upload binding guard or legacy root");

    const allowPublic = up && source === enabled;
    const invalid = await runner.query(`
      SELECT 1 FROM upload_sessions WHERE (
        ("workspaceId"=$1 AND "tempPath"=$2 || '/' || "uploadId") OR
        (NOT $3::boolean AND "workspaceId"=$4 AND "tempPath"=$5 || '/' || "uploadId"
          AND (origin='owner' OR ($6::boolean AND origin='public')) AND "expectedSha256" IS NOT NULL)
      ) IS NOT TRUE LIMIT 1`, [LEGACY_UPLOAD_WORKSPACE_ID, legacy + "/.tmp", legacyOnly, SSD_UPLOAD_WORKSPACE_ID, ssd, allowPublic]);
    if (invalid.length) throw new Error("Conflicting upload binding or retained public SSD upload");
    const journal = await runner.query(`
      SELECT 1 FROM ssd_finalization_operations o JOIN upload_sessions s ON s.id=o."sessionId"
      WHERE s."workspaceId"=$1 AND (
        o."uploadId" IS DISTINCT FROM s."uploadId" OR
        o."userId" IS DISTINCT FROM s."userId" OR
        o.binding->>'sourceRoot' IS DISTINCT FROM $2 OR
        o.binding->>'sourcePath' IS DISTINCT FROM s."tempPath" OR
        o.binding->>'sourceWorkspaceId' IS DISTINCT FROM s."workspaceId"::text OR
        o.binding->>'targetRoot' IS DISTINCT FROM $3 OR
        o.binding->>'targetStorageId' IS DISTINCT FROM $4 OR
        o."expectedSha256" IS DISTINCT FROM s."expectedSha256")
      LIMIT 1`, [SSD_UPLOAD_WORKSPACE_ID, ssd, legacy, LEGACY_STORAGE_ID]);
    if (journal.length) throw new Error("Conflicting SSD finalization binding");

    // An exact replay still validates both the mapping and the retained rows.
    if (legacyOnly || (up && source === enabled)) return;
    const [{ literal }] = await runner.query("SELECT quote_literal($1::text) AS literal", [up ? enabled : original]);
    await runner.query(`CREATE OR REPLACE FUNCTION guard_upload_session_binding()
      RETURNS trigger LANGUAGE plpgsql AS ${literal}`);
  }
}
