import { createHash } from "node:crypto";
import { MigrationInterface, QueryRunner } from "typeorm";
import { SSD_UPLOAD_WORKSPACE_ID } from "../entities/upload-workspace.entity";

const previous = "c82ec29a57203937255e4e32f569601fe1e28339d45597bbcef3382bc0ba55f2";
const digest = (body: string) => createHash("sha256").update(body).digest("hex");
const mutable = "'state','fileId','updatedAt','targetArtifactDevice','targetArtifactInode','cleanupState','mimeType','mimeTypeCheckpointed'";
const compare = (fields: string) => `IF (to_jsonb(NEW)-ARRAY[${fields}]) IS DISTINCT FROM
          (to_jsonb(OLD)-ARRAY[${fields}])`;
const oldCheck = compare(mutable);
const newCheck = `${compare(mutable + ",'filename'")}
          OR (NEW.filename IS DISTINCT FROM OLD.filename AND NOT (
            OLD.state='published' AND NEW.state='committed'
            AND OLD."fileId" IS NULL AND NEW."fileId" IS NOT NULL
            AND OLD."cleanupState"='pending' AND NEW."cleanupState"='pending'
            AND NEW.filename IS NOT NULL AND btrim(NEW.filename) <> ''
            AND char_length(NEW.filename) <= 255 AND NEW.filename NOT IN ('.','..')
            AND position('/' in NEW.filename)=0 AND position(chr(92) in NEW.filename)=0
            AND EXISTS (
              SELECT 1 FROM upload_sessions s WHERE s.id=OLD."sessionId"
                AND s.origin='owner' AND s."workspaceId"='${SSD_UPLOAD_WORKSPACE_ID}'::uuid
                AND s."userId"=OLD."userId" AND s."uploadId"=OLD."uploadId"
                AND s.filename=OLD.filename AND s.status IN ('pending','uploading')
            )
          ))`;

/** The requested name remains frozen in upload_sessions. The owner SSD
 * metadata commit can bind a different final name exactly once in the
 * journal, before inserting the File in the same transaction. The existing
 * File, quota, cleanup and cancellation guards continue to enforce identity. */
export class FinalizeOwnerSsdFilename1792832500000 implements MigrationInterface {
  name = "FinalizeOwnerSsdFilename1792832500000";

  private async installedBody(runner: QueryRunner): Promise<string> {
    if (!runner.isTransactionActive)
      throw new Error("SSD final name migration requires a transaction");
    await runner.query("LOCK TABLE ssd_finalization_operations IN ACCESS EXCLUSIVE MODE");
    const rows = await runner.query(
      `SELECT p.prosrc AS body FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid
       WHERE t.tgrelid='ssd_finalization_operations'::regclass
         AND t.tgname='TR_ssd_finalization_update' AND t.tgenabled='O'
         AND t.tgtype=19 AND NOT t.tgisinternal AND t.tgnargs=0
         AND p.oid='guard_ssd_finalization_operation()'::regprocedure
         AND p.pronamespace=current_schema()::regnamespace
         AND NOT p.prosecdef AND p.proconfig IS NULL
         AND p.prorettype='trigger'::regtype
         AND p.prolang=(SELECT oid FROM pg_language WHERE lanname='plpgsql')`,
    );
    if (rows.length !== 1 || typeof rows[0].body !== "string")
      throw new Error("Missing active SSD finalization guard");
    return rows[0].body;
  }

  private async replace(runner: QueryRunner, body: string): Promise<void> {
    if (body.includes("$ssd_final_name$"))
      throw new Error("Invalid SSD guard delimiter");
    await runner.query(`CREATE OR REPLACE FUNCTION guard_ssd_finalization_operation()
      RETURNS trigger LANGUAGE plpgsql AS $ssd_final_name$${body}$ssd_final_name$`);
  }

  async up(runner: QueryRunner): Promise<void> {
    const body = await this.installedBody(runner);
    if (digest(body) !== previous || body.split(oldCheck).length !== 2)
      throw new Error("Unexpected previous SSD finalization guard");
    await this.replace(runner, body.replace(oldCheck, () => newCheck));
  }

  async down(runner: QueryRunner): Promise<void> {
    const body = await this.installedBody(runner);
    const old = body.replace(newCheck, () => oldCheck);
    if (body.split(newCheck).length !== 2 || digest(old) !== previous)
      throw new Error("Unexpected SSD final name guard");
    if ((await runner.query(`SELECT 1 FROM ssd_finalization_operations o
      JOIN upload_sessions s ON s.id=o."sessionId"
      WHERE o.state='committed' AND o."cleanupState"='pending' AND o.filename<>s.filename LIMIT 1`)).length)
      throw new Error("Pending renamed SSD finalizations prevent rollback");
    await this.replace(runner, old);
  }
}
