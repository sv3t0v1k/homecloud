import {
  BadRequestException,
  Injectable,
  OnModuleDestroy,
  OnModuleInit,
  UnauthorizedException,
} from "@nestjs/common";
import { DataSource, EntityManager } from "typeorm";
import { UserInfo } from "../auth/jwt.strategy";
import { hasActiveAuthFamily } from "../auth/auth-family";
import { sessionVersionMatches } from "../auth/session-token";
import {
  assertAdminActor,
  validateActorIdentity,
} from "../users/admin-users-read.service";
import { UserRole } from "../entities/user.entity";
import { assertVisibleAncestors } from "../files/file-visibility";
import {
  type ActivityKind,
  EVENT_LIMIT,
  RECENT_LIMIT,
  pruneExpiredActivity,
  recordRecentFile,
} from "./activity-store";

const PAGE_SIZE = 50;
type Owner = {
  id: number;
  role: UserRole;
  isActive: boolean;
  sessionVersion: string;
  legacyAccessRevoked: boolean;
};
export type ActivityItem = {
  id: string;
  kind?: ActivityKind;
  fileId: number;
  folderId: number | null;
  parentId: number | null;
  isFolder: boolean;
  name: string;
  size: string;
  mimeType: string | null;
  updatedAt: string;
  occurredAt: string;
};
type ItemRow = Omit<ActivityItem, "occurredAt" | "updatedAt"> & {
  occurredAt: Date;
  updatedAt: Date;
};
export type ActivityPage = { items: ActivityItem[]; hasMore: boolean };
export type ActivityCount = { day: string; kind: ActivityKind; count: number };

export async function constrainActivityTransaction(manager: EntityManager) {
  await manager.query("SET LOCAL statement_timeout='2500ms'");
  await manager.query("SET LOCAL lock_timeout='1000ms'");
}
export async function requireActivityActor(
  manager: EntityManager,
  actor: UserInfo,
): Promise<Owner> {
  validateActorIdentity(actor);
  const [owner] = await manager.query<Owner[]>(
    'SELECT id,role,"isActive","sessionVersion","legacyAccessRevoked" FROM users WHERE id=$1 FOR SHARE',
    [actor.userId],
  );
  if (
    !owner?.isActive ||
    !sessionVersionMatches(actor.sessionVersion, owner.sessionVersion) ||
    (actor.authFamilyId
      ? !(await hasActiveAuthFamily(manager, actor.userId, actor.authFamilyId))
      : owner.legacyAccessRevoked)
  ) {
    throw new UnauthorizedException();
  }
  return owner;
}

// Same ancestor-chain contract as assertVisibleAncestors, applied to all
// candidates in one bounded SQL read. Resolve folder names from the real
// folder, never from a historical snapshot or a stale mirror.
const visible = `
  (NOT f."isFolder" OR (target.id IS NOT NULL AND NOT target."isDeleted"
     AND target."parentId" IS NOT DISTINCT FROM f."parentId"))
  AND (CASE WHEN f."isFolder" THEN target.id ELSE f."parentId" END IS NULL OR (
    WITH RECURSIVE chain AS (
      SELECT p.id,p."parentId",p."isDeleted",ARRAY[p.id]::int[] AS visited,false AS cycle
      FROM folders p WHERE p."userId"=$1
        AND p.id=CASE WHEN f."isFolder" THEN target.id ELSE f."parentId" END
      UNION ALL
      SELECT p.id,p."parentId",p."isDeleted",c.visited||p.id,p.id=ANY(c.visited)
      FROM folders p JOIN chain c ON p.id=c."parentId"
      WHERE p."userId"=$1 AND NOT c.cycle AND cardinality(c.visited)<256
    )
    SELECT COALESCE(bool_and(NOT c."isDeleted" AND NOT c.cycle
      AND EXISTS(SELECT 1 FROM files m WHERE m."folderId"=c.id AND m."userId"=$1
        AND m."isFolder" AND NOT m."isDeleted" AND m."parentId" IS NOT DISTINCT FROM c."parentId")),false)
      AND COALESCE(bool_or(c."parentId" IS NULL),false) FROM chain c
  ))
`;

@Injectable()
export class ActivityService implements OnModuleInit, OnModuleDestroy {
  private timer?: ReturnType<typeof setInterval>;
  private pruning = false;
  constructor(private readonly db: DataSource) {}

  onModuleInit() {
    void this.cleanup();
    this.timer = setInterval(() => void this.cleanup(), 60_000);
    this.timer.unref();
  }
  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }
  private async cleanup() {
    if (this.pruning) return;
    this.pruning = true;
    try {
      await this.db.transaction(async (manager) => {
        await constrainActivityTransaction(manager);
        await pruneExpiredActivity(manager);
      });
    } catch {
      /* retry on next bounded interval */
    } finally {
      this.pruning = false;
    }
  }

  private async page(
    actor: UserInfo,
    offset: number,
    history: boolean,
  ): Promise<ActivityPage> {
    const cap = history ? EVENT_LIMIT : RECENT_LIMIT;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= cap)
      throw new BadRequestException("Invalid activity offset");
    return this.db.transaction("REPEATABLE READ", async (manager) => {
      await constrainActivityTransaction(manager);
      await requireActivityActor(manager, actor);
      const table = history ? "file_activity" : "recent_files";
      const date = history ? "happened_at" : "opened_at";
      const id = history ? "id" : "file_id";
      const rows = await manager.query<ItemRow[]>(
        `
        SELECT ${history ? "a.event_key" : "a.file_id"}::text AS id,${history ? "a.kind," : ""}
          f.id AS "fileId",f."folderId",f."parentId",f."isFolder",
          CASE WHEN f."isFolder" THEN target.name ELSE f.name END AS name,
          f.size::text,f."mimeType",f."updatedAt",a.${date} AS "occurredAt"
        FROM (SELECT * FROM ${table} WHERE user_id=$1 AND ${date} >= clock_timestamp()-interval '30 days'
              ORDER BY ${date} DESC,${id} DESC LIMIT $4) a
        JOIN files f ON f.id=a.file_id AND f."userId"=$1 AND NOT f."isDeleted"
        LEFT JOIN folders target ON f."isFolder" AND target.id=f."folderId" AND target."userId"=$1
        WHERE ${history ? "true" : 'NOT f."isFolder"'} AND ${visible}
        ORDER BY a.${date} DESC,a.${id} DESC OFFSET $2 LIMIT $3
      `,
        [actor.userId, offset, PAGE_SIZE + 1, cap],
      );
      return {
        items: rows
          .slice(0, PAGE_SIZE)
          .map((row) => ({
            ...row,
            occurredAt: row.occurredAt.toISOString(),
            updatedAt: row.updatedAt.toISOString(),
          })),
        hasMore: rows.length > PAGE_SIZE,
      };
    });
  }
  history(actor: UserInfo, offset: number) {
    return this.page(actor, offset, true);
  }
  recent(actor: UserInfo, offset: number) {
    return this.page(actor, offset, false);
  }
  async summary(actor: UserInfo): Promise<ActivityCount[]> {
    return this.db.transaction("REPEATABLE READ", async (manager) => {
      await constrainActivityTransaction(manager);
      assertAdminActor(actor, await requireActivityActor(manager, actor));
      return manager.query<ActivityCount[]>(`
        SELECT (happened_at AT TIME ZONE 'UTC')::date::text AS day,kind,count(*)::int AS count
        FROM file_activity WHERE happened_at >= clock_timestamp()-interval '30 days'
        GROUP BY 1,2 ORDER BY day DESC,kind
      `);
    });
  }
  async markRecent(actor: UserInfo, fileId: number) {
    await this.db.transaction(async (manager) => {
      await constrainActivityTransaction(manager);
      await requireActivityActor(manager, actor);
      const [file] = await manager.query<{ parentId: number | null }[]>(
        'SELECT "parentId" FROM files WHERE id=$1 AND "userId"=$2 AND NOT "isDeleted" AND NOT "isFolder"',
        [fileId, actor.userId],
      );
      if (!file) return;
      await assertVisibleAncestors(manager, actor.userId, file.parentId);
      await recordRecentFile(manager, actor.userId, fileId);
    });
  }
}
