import { BadRequestException, NotFoundException } from "@nestjs/common";
import { DataSource, EntityManager } from "typeorm";
import { assertVisibleShareTarget } from "./public-download-admission";
import {
  isPublicMimeAllowed,
  isPublicSizeAllowed,
  parsePublicSharePolicy,
  publicArchiveIssue,
  PublicSharePolicy,
} from "./public-share-policy";
import { planPublicZip, PUBLIC_ZIP_TIMEOUT_MS } from "./public-zip-plan";

const MAX_CHECKED_SHARE_LINKS = 1000;
const PREFLIGHT_TIMEOUT_MS = 30_000;

type Compatibility = {
  status: "compatible" | "incompatible" | "uncertain";
  checked: number;
  affectedShareIds: number[];
};

type Root = {
  shareId: number;
  mimeType: string | null;
  size: string;
  folderId: number | null;
  isFolder: boolean;
  userId: number;
  parentId: number | null;
};

export async function inspectPublicShareUpgrade(
  manager: EntityManager, policy: PublicSharePolicy, deadline = performance.now() + PREFLIGHT_TIMEOUT_MS,
): Promise<Compatibility> {
  const result: Compatibility = { status: "compatible", checked: 0, affectedShareIds: [] };
  await manager.query("SET TRANSACTION READ ONLY");
  await manager.query("SET LOCAL statement_timeout = '5000ms'");
  const candidates: Root[] = await manager.query(
    `SELECT share.id AS "shareId", root."folderId", root."isFolder", root."userId", root."parentId", root."mimeType", root.size
     FROM share_links share
     JOIN users owner ON owner.id = share."userId" AND owner."isActive"
     JOIN files root ON root.id = share."fileId" AND root."userId" = owner.id
       AND root."isFolder" = share."isFolder" AND NOT root."isDeleted"
     WHERE share."isActive"
       AND (share."expiresAt" IS NULL OR share."expiresAt" > clock_timestamp())
       AND (share."maxDownloads" IS NULL
            OR share."downloadCount" < share."maxDownloads")
     ORDER BY share.id
     LIMIT $1`,
    [MAX_CHECKED_SHARE_LINKS + 1],
  );
  if (candidates.length > MAX_CHECKED_SHARE_LINKS) return { ...result, status: "uncertain" };

  for (const root of candidates) {
    const remaining = Math.min(PUBLIC_ZIP_TIMEOUT_MS, Math.floor(deadline - performance.now()));
    if (remaining <= 0) return { ...result, status: "uncertain" };
    const planDeadline = performance.now() + remaining;
    await manager.query("SELECT set_config('statement_timeout', $1, true)", [`${remaining}ms`]);
    try {
      await assertVisibleShareTarget(manager, root, false);
    } catch (error) {
      // Links already unavailable to S2 cannot be made unavailable by the new policy.
      if (error instanceof NotFoundException) continue;
      throw error;
    }
    if (!root.isFolder) {
      if (
        !isPublicMimeAllowed(policy, root.mimeType) ||
        !isPublicSizeAllowed(policy, Number(root.size))
      ) {
        result.affectedShareIds.push(root.shareId);
        if (result.status === "compatible") {
          result.status = "incompatible";
        }
      }
      result.checked++;
      continue;
    }

    try {
      const members = await planPublicZip(manager, root.userId, root.folderId!, undefined, planDeadline);
      if (publicArchiveIssue(policy, members)) {
        result.affectedShareIds.push(root.shareId);
        if (result.status === "compatible") result.status = "incompatible";
      }
    } catch (error) {
      if (!(error instanceof BadRequestException)) throw error;
      result.status = "uncertain";
      result.affectedShareIds.push(root.shareId);
    }
    result.checked++;
  }
  return result;
}

async function main(): Promise<void> {
  let result: Compatibility = { status: "uncertain", checked: 0, affectedShareIds: [] };
  let database: DataSource | undefined;
  try {
    const policy = parsePublicSharePolicy(process.env);
    const url = process.env.DATABASE_URL;
    if (!url || process.argv.length !== 2) throw new Error("Missing preflight context");
    database = new DataSource({
      type: "postgres", url, synchronize: false, migrationsRun: false, logging: false,
      extra: { max: 1, connectionTimeoutMillis: 5000 },
    });
    await database.initialize();
    result = await database.manager.transaction("REPEATABLE READ", (manager) =>
      inspectPublicShareUpgrade(manager, policy),
    );
  } catch {
    // The operator sees only the compatibility result. Connection diagnostics can include secrets.
  } finally {
    if (database?.isInitialized) await database.destroy();
  }
  process.stdout.write(JSON.stringify(result) + "\n");
  process.exitCode = result.status === "compatible" ? 0 : result.status === "incompatible" ? 3 : 4;
}

if (require.main === module) void main().catch(() => {
  process.stdout.write('{"status":"uncertain","checked":0,"affectedShareIds":[]}\n');
  process.exitCode = 4;
});
