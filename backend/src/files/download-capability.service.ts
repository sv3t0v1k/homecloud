import {
  Injectable,
  NotFoundException,
  HttpException,
  HttpStatus,
} from "@nestjs/common";
import { DataSource, EntityManager } from "typeorm";
import { createHash, randomBytes } from "crypto";
import { isSessionVersion } from "../auth/session-token";

export const DOWNLOAD_CAPABILITY_TTL_MS = 120_000;
export const DOWNLOAD_CAPABILITY_COOKIE = "hc_native_download";
export const DOWNLOAD_RESUME_COOKIE = "hc_native_resume";
export const DOWNLOAD_RESUME_TTL_MS = 2 * 60 * 60 * 1000;
export const downloadCookiePath = (fileId: number) =>
  `/api/v1/native-downloads/${fileId}`;
const hash = (token: string) =>
  createHash("sha256").update(token).digest("hex");
// Старый сервер не может принять секрет продолжения как обычный одноразовый билет.
const resumeHash = (token: string) => hash("native-resume/v1:" + token);
const unavailable = () => new NotFoundException("Download unavailable");
export interface DownloadGrant {
  userId: number;
  authFamilyId: string | null;
  sessionVersion: string | null;
}
export interface DownloadLogin {
  authFamilyId?: string;
  sessionVersion?: string;
}
const familySyntax =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

@Injectable()
export class DownloadCapabilityService {
  constructor(private readonly dataSource: DataSource) {}

  async issue(
    userId: number,
    fileId: number,
    login?: DownloadLogin,
  ): Promise<string> {
    const bound = Boolean(
      login?.authFamilyId &&
      familySyntax.test(login.authFamilyId) &&
      isSessionVersion(login.sessionVersion),
    );
    if (login?.authFamilyId !== undefined && !bound) throw unavailable();
    const token = randomBytes(32).toString("hex");
    await this.dataSource.transaction(async (manager) => {
      if (bound) {
        // Отзыв сессии берёт владельца FOR UPDATE. Сначала ждём этой строки,
        // затем в новом снимке READ COMMITTED проверяем семейство до *любого* DELETE.
        const owner = await manager.query(
          "SELECT id FROM users WHERE id=$1 FOR SHARE",
          [userId],
        );
        if (owner.length !== 1) throw unavailable();
        await this.assertLiveFamily(
          manager,
          userId,
          login!.authFamilyId!,
          login!.sessionVersion!,
        );
      }
      await manager.query("SELECT pg_advisory_xact_lock(1746825140)");
      await manager.query(
        'DELETE FROM download_capabilities WHERE "expiresAt" <= NOW()',
      );
      await manager.query(
        'DELETE FROM download_capabilities WHERE "userId" = $1 AND "fileId" = $2',
        [userId, fileId],
      );
      const [counts] = await manager.query(
        `SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE "userId"=$1 AND "resumeETag" IS NULL)::int AS pending,
           COUNT(*) FILTER (WHERE "userId"=$1)::int AS own FROM download_capabilities`,
        [userId],
      );
      const rotate = counts.own >= 32 && counts.pending < 8;
      if (counts.pending >= 8 || (!rotate && counts.total >= 10000)) {
        throw new HttpException(
          "Too many pending downloads",
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      if (rotate)
        await manager.query(
          `DELETE FROM download_capabilities WHERE "tokenHash" = (
          SELECT "tokenHash" FROM download_capabilities WHERE "userId" = $1 AND "resumeETag" IS NOT NULL
          ORDER BY "expiresAt", "tokenHash" LIMIT 1)`,
          [userId],
        );
      await manager.query(
        `INSERT INTO download_capabilities ("tokenHash","userId","fileId","expiresAt","authFamilyId","sessionVersion")
         VALUES ($1,$2,$3,NOW() + INTERVAL '120 seconds',$4,$5)`,
        [
          hash(token),
          userId,
          fileId,
          bound ? login!.authFamilyId : null,
          bound ? login!.sessionVersion : null,
        ],
      );
    });
    return token;
  }

  async authorize(
    token: string | undefined,
    fileId: number,
    consume: boolean,
  ): Promise<number> {
    return (await this.grant(token, fileId, consume)).userId;
  }
  async grant(
    token: string | undefined,
    fileId: number,
    consume = false,
    resumeETag?: string,
  ): Promise<DownloadGrant> {
    if (
      !token ||
      !/^[a-f0-9]{64}$/.test(token) ||
      (consume && resumeETag !== undefined)
    )
      throw unavailable();
    const scope = `c."tokenHash" = $1 AND c."fileId" = $2 AND c."expiresAt" > clock_timestamp()
      AND ${resumeETag === undefined ? 'c."resumeETag" IS NULL' : 'c."resumeETag" = $3'}
      AND EXISTS (
        SELECT 1 FROM "users" u
        JOIN "files" f ON f."userId" = u.id
        WHERE u.id = c."userId"
          AND u."isActive" = TRUE
          AND f.id = c."fileId"
          AND f."isDeleted" = FALSE
          AND f."isFolder" = FALSE
          AND (
            f."parentId" IS NULL
            OR (
              WITH RECURSIVE ancestor_chain AS (
                SELECT folder.id, folder."parentId", folder."isDeleted",
                       ARRAY[folder.id]::integer[] AS visited,
                       FALSE AS cycle
                FROM folders folder
                WHERE folder.id = f."parentId"
                  AND folder."userId" = c."userId"

                UNION ALL

                SELECT parent.id, parent."parentId", parent."isDeleted",
                       chain.visited || parent.id,
                       parent.id = ANY(chain.visited)
                FROM folders parent
                JOIN ancestor_chain chain
                  ON parent.id = chain."parentId"
                WHERE parent."userId" = c."userId"
                  AND NOT chain.cycle
                  AND cardinality(chain.visited) < 256
              )
              SELECT
                COALESCE(bool_and(
                  NOT chain."isDeleted"
                  AND NOT chain.cycle
                  AND EXISTS (
                    SELECT 1 FROM files mirror
                    WHERE mirror."folderId" = chain.id
                      AND mirror."userId" = c."userId"
                      AND mirror."isFolder"
                      AND NOT mirror."isDeleted"
                      AND mirror."parentId"
                          IS NOT DISTINCT FROM chain."parentId"
                  )
                ), FALSE)
                AND COALESCE(
                  bool_or(chain."parentId" IS NULL),
                  FALSE
                )
              FROM ancestor_chain chain
            )
          )
      )`;
    const fields = 'c."userId", c."authFamilyId", c."sessionVersion"';
    const raw = await this.dataSource.query(
      consume
        ? `DELETE FROM download_capabilities c WHERE ${scope} RETURNING ${fields}`
        : `SELECT ${fields} FROM download_capabilities c WHERE ${scope}`,
      resumeETag === undefined
        ? [hash(token), fileId]
        : [resumeHash(token), fileId, resumeETag],
    );
    const rows = Array.isArray(raw[0]) ? raw[0] : raw;
    if (rows.length !== 1) throw unavailable();
    return { ...rows[0], userId: Number(rows[0].userId) };
  }

  /** Вызывается в той же транзакции, которая блокирует владельца и открывает FD. */
  async admit(
    manager: EntityManager,
    token: string,
    fileId: number,
    grant: DownloadGrant,
    etag: string,
    mode: "head" | "begin" | "spend" | "resume",
  ): Promise<string | undefined> {
    const { userId, authFamilyId, sessionVersion } = grant;
    if (authFamilyId)
      await this.assertLiveFamily(
        manager,
        userId,
        authFamilyId,
        sessionVersion,
      );
    const resume = mode === "resume";
    const args: (string | number)[] = [
      resume ? resumeHash(token) : hash(token),
      fileId,
      userId,
    ];
    const predicate = `"tokenHash" = $1 AND "fileId" = $2 AND "userId" = $3
        AND "expiresAt" > clock_timestamp() AND ${resume ? '"resumeETag" = $4' : '"resumeETag" IS NULL'}`;
    let sql: string;
    let next: string | undefined;
    if (resume || mode === "head") {
      if (resume) args.push(etag);
      sql = `SELECT 1 FROM download_capabilities WHERE ${predicate} FOR SHARE`;
    } else if (mode === "begin" && authFamilyId) {
      next = randomBytes(32).toString("hex");
      args.push(resumeHash(next), etag, DOWNLOAD_RESUME_TTL_MS);
      sql = `UPDATE download_capabilities SET "tokenHash"=$4, "resumeETag"=$5,
        "expiresAt"=clock_timestamp()+($6::bigint * interval '1 millisecond') WHERE ${predicate} RETURNING 1`;
    } else {
      sql = `DELETE FROM download_capabilities WHERE ${predicate} RETURNING 1`;
    }
    const raw = await manager.query(sql, args);
    if ((Array.isArray(raw[0]) ? raw[0] : raw).length !== 1)
      throw unavailable();
    return next;
  }

  private async assertLiveFamily(
    manager: EntityManager,
    userId: number,
    family: string,
    version: string | null,
  ): Promise<void> {
    const current = await manager.query(
      `SELECT 1 FROM users u WHERE u.id = $1 AND u."isActive" AND u."sessionVersion"=$3 AND EXISTS (
        SELECT 1 FROM refresh_tokens r WHERE r.user_id=u.id AND r."authFamilyId"=$2
        AND NOT r.revoked AND r.expires_at > clock_timestamp())`,
      [userId, family, version],
    );
    if (current.length !== 1) throw unavailable();
  }
}
