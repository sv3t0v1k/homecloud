import { MigrationInterface, QueryRunner } from "typeorm";
import {
  LEGACY_UPLOAD_WORKSPACE_ID,
  SSD_UPLOAD_WORKSPACE_ID,
} from "../entities/upload-workspace.entity";
import { validateRoot } from "../storage/storage-mount-registry";
import { LEGACY_STORAGE_ID } from "../storage/storage-placement";

const defaultRoot = "/ssd";

// Match the complete body emitted by 520. Never execute arbitrary catalog text.
// The marker distinguishes a default added here from /ssd already enrolled by 520.
function binding(legacy: string, previous: string | undefined, upgraded: boolean): string {
  const ssd = previous ?? (upgraded ? defaultRoot : undefined);
  const marker = upgraded && !previous ? "-- 1792832100000: previously legacy only" : "";
  const ssdClause = ssd
    ? `OR (NEW."workspaceId"='${SSD_UPLOAD_WORKSPACE_ID}'::uuid AND
      NEW."tempPath"='${ssd.replace(/'/g, "''")}/' || NEW."uploadId" AND NEW."expectedSha256" IS NOT NULL${upgraded ? " AND NEW.origin='owner'" : ""})`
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

export class EnableSsdUploadBinding1792832100000 implements MigrationInterface {
  name = "EnableSsdUploadBinding1792832100000";

  async up(runner: QueryRunner): Promise<void> {
    await this.change(runner, true);
  }

  async down(runner: QueryRunner): Promise<void> {
    await this.change(runner, false);
  }

  private async change(runner: QueryRunner, up: boolean): Promise<void> {
    if (!runner.isTransactionActive) throw new Error("SSD binding requires a transaction");
    await runner.query(`LOCK TABLE upload_sessions, ssd_finalization_operations IN ACCESS EXCLUSIVE MODE`);
    const [guard] = await runner.query(`
      SELECT p.prosrc FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid
      WHERE t.tgrelid='upload_sessions'::regclass AND t.tgname='TR_upload_session_binding'
        AND t.tgenabled='O' AND t.tgtype=23 AND t.tgqual IS NULL
        AND t.tgattr=''::int2vector AND t.tgnargs=0
        AND NOT p.prosecdef AND p.proconfig IS NULL
        AND p.oid='guard_upload_session_binding()'::regprocedure
        AND p.pronamespace=current_schema()::regnamespace
        AND p.prolang=(SELECT oid FROM pg_language WHERE lanname='plpgsql')`);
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

    const original = binding(legacy, previous, false);
    const enabled = legacyOnly ? original : binding(legacy, previous, true);
    if (source !== enabled && (!up || source !== original))
      throw new Error("Unexpected upload binding guard or legacy root");

    const rejectSsdRows = !up || (source === original && !previous);
    const invalid = await runner.query(`
      SELECT 1 FROM upload_sessions WHERE (
        ("workspaceId"=$1 AND "tempPath"=$2 || '/' || "uploadId") OR
        (NOT $3::boolean AND "workspaceId"=$4 AND "tempPath"=$5 || '/' || "uploadId"
          AND origin='owner' AND "expectedSha256" IS NOT NULL)
      ) IS NOT TRUE LIMIT 1`, [LEGACY_UPLOAD_WORKSPACE_ID, legacy + "/.tmp", rejectSsdRows, SSD_UPLOAD_WORKSPACE_ID, ssd]);
    if (invalid.length) throw new Error("Conflicting legacy binding or retained SSD upload");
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
