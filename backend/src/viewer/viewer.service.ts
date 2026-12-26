import { recordRecentFile } from "../activity/activity-store";
import {
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from "@nestjs/common";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync } from "node:fs";
import { DataSource, EntityManager } from "typeorm";
import { hasActiveAuthFamily } from "../auth/auth-family";
import { UserInfo } from "../auth/jwt.strategy";
import { sessionVersionMatches } from "../auth/session-token";
import { FileEntity } from "../entities/file.entity";
import { FilesService } from "../files/files.service";
import { StorageService } from "../storage/storage.service";
import { viewerFingerprint } from "./viewer-content";

export const VIEWER_TTL_MS = 15 * 60 * 1000;
const MAX_USER_SESSIONS = 8;
const MAX_SESSIONS = 10_000;

export interface ViewerCredential {
  readonly id: string;
  readonly fileId: number;
  readonly tokenHash: string;
}

export interface ViewerAccess extends ViewerCredential {
  readonly userId: number;
}

const digest = (token: string) =>
  createHash("sha256").update(token).digest("hex");

const unavailable = () => new NotFoundException("Viewer session unavailable");

export function viewerCredential(
  id: string, fileId: number, token: string | undefined,
): ViewerCredential {
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id) ||
    !token || !/^[0-9a-f]{64}$/.test(token)
  ) throw unavailable();
  return { id, fileId, tokenHash: digest(token) };
}

@Injectable()
export class ViewerService {
  private readonly epoch = randomUUID();

  constructor(
    private readonly files: FilesService,
    private readonly storage: StorageService,
    private readonly db: DataSource,
  ) {}

  async prepare(user: UserInfo, fileId: number, signal?: AbortSignal) {
    const id = randomUUID();
    const token = randomBytes(32).toString("hex");
    const assertLive = () => {
      if (signal?.aborted) throw new ServiceUnavailableException("Viewer unavailable");
    };

    const before = await this.files.withVisibleContentFile(user.userId, fileId, async (file, manager) => ({
      file,
      ...await this.prepareAuthority(manager, user),
    }));

    const { identity, mimeType, size } = await this.storage.probeViewerOriginal(before.file, signal);
    assertLive();

    return this.files.withVisibleContentFile(user.userId, fileId, async (file, manager) => {
      const { authFamilyId, visibility } = await this.prepareAuthority(manager, user);
      const sourceFields = [
        "storagePath", "storageLocationId", "relativeObjectKey",
        "contentGeneration", "parentId", "size",
      ] as const;
      if (visibility !== before.visibility || authFamilyId !== before.authFamilyId ||
          sourceFields.some(key => file[key] !== before.file[key])) {
        throw unavailable();
      }

      // Serialize issuance across backend processes. Keep lock acquisition order:
      // owner, then issuance lock, then capability rows.
      await manager.query("SELECT pg_advisory_xact_lock(1792831900)");
      await manager.query(`
        DELETE FROM viewer_capabilities
        WHERE id IN (
          SELECT id FROM viewer_capabilities
          WHERE "expiresAt" <= clock_timestamp()
             OR ("userId"=$1 AND ("sessionVersion"<>$2 OR "visibilityVersion"<>$3))
          FOR UPDATE SKIP LOCKED
        )
      `, [user.userId, user.sessionVersion, visibility]);
      const [counts] = await manager.query(`
        SELECT COUNT(*)::int AS total,
               COUNT(*) FILTER (WHERE "userId"=$1 AND epoch=$2)::int AS own
        FROM viewer_capabilities
        WHERE "expiresAt" > clock_timestamp()
      `, [user.userId, this.epoch]);
      if (counts.own >= MAX_USER_SESSIONS || counts.total >= MAX_SESSIONS) {
        throw new HttpException("Too many viewer sessions", HttpStatus.TOO_MANY_REQUESTS);
      }

      assertLive();
      await manager.query(`
        INSERT INTO viewer_capabilities
          (id, "tokenHash", "userId", "fileId", "sessionVersion", "visibilityVersion",
           epoch, identity, "mimeType", "expiresAt", "authFamilyId")
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,clock_timestamp() + $10 * interval '1 millisecond',$11)
      `, [
        id, digest(token), user.userId, fileId, user.sessionVersion,
        visibility, this.epoch, identity, mimeType, VIEWER_TTL_MS, authFamilyId,
      ]);

      return { id, token, name: file.name, size, mimeType };
    });
  }

  private async prepareAuthority(manager: EntityManager, user: UserInfo) {
    const [owner] = await manager.query(
      'SELECT "sessionVersion", "previewVisibilityVersion" FROM users WHERE id=$1',
      [user.userId],
    );
    if (!sessionVersionMatches(user.sessionVersion, owner?.sessionVersion)) throw unavailable();
    return {
      visibility: String(owner.previewVisibilityVersion),
      authFamilyId: await this.requireAuthFamily(manager, user),
    };
  }

  private scope(credential: ViewerCredential) {
    return [credential.id, credential.fileId, credential.tokenHash, this.epoch];
  }

  private async queryCapability<T>(sql: string, credential: ViewerCredential): Promise<T> {
    try {
      return await this.db.transaction(async manager => {
        await manager.query("SET LOCAL lock_timeout = '1500ms'");
        await manager.query("SET LOCAL statement_timeout = '2500ms'");
        return manager.query<T>(sql, this.scope(credential));
      });
    } catch (error) {
      const failure = error as { driverError?: { code?: string }; code?: string };
      const code = failure?.driverError?.code ?? failure?.code;
      if (code === "55P03" || code === "57014") {
        throw new ServiceUnavailableException("Viewer temporarily unavailable");
      }
      throw error;
    }
  }

  async access(credential: ViewerCredential): Promise<ViewerAccess> {
    // Discover the owner without holding a capability lock before the owner lock.
    // The full check is repeated while opening the descriptor.
    const [capability] = await this.queryCapability<Array<{ userId: number }>>(`
      SELECT "userId" FROM viewer_capabilities
      WHERE id=$1 AND "fileId"=$2 AND "tokenHash"=$3 AND epoch=$4
        AND "expiresAt" > clock_timestamp()
    `, credential);
    if (!capability) throw unavailable();
    return { ...credential, userId: capability.userId };
  }

  async admit(
    access: ViewerAccess, file: FileEntity, manager: EntityManager, fd: number,
  ) {
    const capability = await this.check(access, manager);
    const verify = () => this.assertIdentity(file, fd, capability.identity);
    verify();
    return { mimeType: capability.mimeType, verify };
  }

  async recheck(access: ViewerAccess, assertLive: () => void) {
    await this.files.withVisibleContentFile(access.userId, access.fileId, async (file, manager) => {
      const capability = await this.check(access, manager);
      assertLive();
      const fd = this.open(file);
      try {
        this.assertIdentity(file, fd, capability.identity);
      } finally {
        closeSync(fd);
      }
    });
  }

  async markRecent(access: ViewerAccess) {
    await this.files.withVisibleContentFile(access.userId, access.fileId, async (_file, manager) => {
      const capability = await this.check(access, manager);
      if (!await hasActiveAuthFamily(manager, access.userId, capability.authFamilyId)) return;
      await recordRecentFile(manager, access.userId, access.fileId);
    });
  }

  async renew(credential: ViewerCredential, user: UserInfo) {
    const access = { ...credential, userId: user.userId };
    await this.files.withVisibleContentFile(user.userId, access.fileId, async (file, manager) => {
      const authFamilyId = await this.requireAuthFamily(manager, user);
      const capability = await this.check(access, manager, user.sessionVersion);
      if (capability.authFamilyId !== authFamilyId) throw unavailable();
      const fd = this.open(file);
      try {
        this.assertIdentity(file, fd, capability.identity);
      } finally {
        closeSync(fd);
      }

      const [updated] = await manager.query(`
        WITH renewed AS (
          UPDATE viewer_capabilities
          SET "expiresAt"=clock_timestamp() + $2 * interval '1 millisecond'
          WHERE id=$1 AND "expiresAt" > clock_timestamp()
          RETURNING id
        )
        SELECT id FROM renewed
      `, [access.id, VIEWER_TTL_MS]);
      if (!updated) throw unavailable();
    });
  }

  async end(credential: ViewerCredential) {
    await this.queryCapability(`
      DELETE FROM viewer_capabilities
      WHERE id=$1 AND "fileId"=$2 AND "tokenHash"=$3 AND epoch=$4
    `, credential);
  }

  private async check(access: ViewerAccess, manager: EntityManager, jwtVersion?: string) {
    const [capability] = await manager.query(`
      SELECT c.identity, c."mimeType", c."authFamilyId", u."sessionVersion"
      FROM viewer_capabilities c
      JOIN users u ON u.id=c."userId" AND u."sessionVersion"=c."sessionVersion"
        AND u."previewVisibilityVersion"=c."visibilityVersion"
      WHERE c.id=$1 AND c."fileId"=$2 AND c."tokenHash"=$3 AND c.epoch=$4
        AND c."userId"=$5 AND c."expiresAt" > clock_timestamp() AND u."isActive"
      FOR ${jwtVersion === undefined ? "SHARE" : "UPDATE"} OF c
    `, [...this.scope(access), access.userId]);
    if (!capability ||
        (jwtVersion !== undefined && !sessionVersionMatches(jwtVersion, capability.sessionVersion))) {
      throw unavailable();
    }
    return capability as { identity: string; mimeType: string; sessionVersion: string; authFamilyId: string };
  }

  private async requireAuthFamily(manager: EntityManager, user: UserInfo): Promise<string> {
    if (!user.authFamilyId || !await hasActiveAuthFamily(manager, user.userId, user.authFamilyId)) {
      throw new UnauthorizedException("Viewer requires an active login");
    }
    return user.authFamilyId;
  }

  private assertIdentity(file: FileEntity, fd: number, identity: string) {
    if (viewerFingerprint(fd, file.contentGeneration).identity !== identity) {
      throw unavailable();
    }
  }

  private open(file: FileEntity) {
    try {
      return this.storage.openReadOnlyFileSecure(this.storage.resolveFilePath(file));
    } catch {
      throw unavailable();
    }
  }
}
