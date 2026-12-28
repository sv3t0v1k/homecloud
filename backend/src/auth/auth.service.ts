import {
  Injectable,
  UnauthorizedException,
  ConflictException,
  NotFoundException,
  Logger,
  OnModuleInit,
  OnModuleDestroy,
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository, EntityManager, LessThan, MoreThan, Not, IsNull } from "typeorm";
import { UserEntity } from "../entities/user.entity";
import type { UserInfo } from "./jwt.strategy";
import { deviceLabel } from "./session-device";
import { hasActiveAuthFamily } from "./auth-family";
import { normalizeUserEmail } from "../users/user-email";
import {
  isSessionVersion,
  sessionVersionMatches,
  parseRefreshSessionClaims,
  parseAccessSessionClaims,
  RefreshSessionClaims,
  refreshTokenDigest,
} from "./session-token";
import {
  lockSessionUser,
  revokeLockedUserSessions,
} from "./session-revocation";
import { RefreshTokenEntity } from "../entities/refresh-token.entity";
import { JwtService } from "@nestjs/jwt";
import * as bcrypt from "bcryptjs";
import { randomUUID } from "crypto";
import { ConfigService } from "@nestjs/config";

export type JwtPayload = RefreshSessionClaims;

export interface Tokens {
  accessToken: string;
  refreshToken: string;
}

export interface BrowserSessionTokens extends Tokens {
  familyId: string;
  expiresAt: Date;
}

type RefreshTransactionResult =
  { reused: true } | { reused: false; tokens: Tokens };

const WEAK_SECRETS = new Set([
  "changeme",
  "changeme-change-in-production",
  "change-me-in-production",
  "secret",
  "password",
  "jwt_secret",
  "your-secret-key",
  "",
]);

@Injectable()
export class AuthService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AuthService.name);

  private cleanupInterval?: ReturnType<typeof setInterval>;

  constructor(
    @InjectRepository(UserEntity)
    private userRepository: Repository<UserEntity>,
    @InjectRepository(RefreshTokenEntity)
    private refreshTokenRepository: Repository<RefreshTokenEntity>,
    private jwtService: JwtService,
    private configService: ConfigService,
  ) {}

  onModuleInit(): void {
    this.cleanupExpiredTokens().catch(() => {
      this.logger.error("Initial expired token cleanup failed");
    });
    this.cleanupInterval = setInterval(() => {
      this.cleanupExpiredTokens().catch(() => {
        this.logger.error("Periodic expired token cleanup failed");
      });
    }, 3600_000);
  }

  onModuleDestroy(): void {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = undefined;
    }
  }

  async login(email: string, password: string, agent?: string): Promise<Tokens> {
    const canonicalEmail = await normalizeUserEmail(
      this.userRepository.manager,
      email,
    );

    const snapshot = await this.userRepository.findOne({
      where: { email: canonicalEmail },
    });

    if (!snapshot || !snapshot.isActive) {
      throw new UnauthorizedException("Invalid credentials");
    }

    const valid = await bcrypt.compare(password, snapshot.password);

    if (!valid) {
      throw new UnauthorizedException("Invalid credentials");
    }

    return this.refreshTokenRepository.manager.transaction(
      async (manager) => {
        const user = await lockSessionUser(manager, snapshot.id);

        if (
          !user ||
          !user.isActive ||
          user.email !== snapshot.email ||
          user.password !== snapshot.password ||
          !sessionVersionMatches(
            snapshot.sessionVersion,
            user.sessionVersion,
          )
        ) {
          throw new UnauthorizedException("Invalid credentials");
        }

        return this.generateTokens(manager, user, agent);
      },
    );
  }

  async refresh(userId: number, refreshToken: string, agent?: string, expectedFamilyId?: string): Promise<Tokens> {
    const verified = await this.verifyRefreshToken(refreshToken);

    if (verified.sub !== userId) {
      throw new UnauthorizedException("Invalid refresh token");
    }

    const result = await this.refreshTokenRepository.manager.transaction(
      async (manager: EntityManager): Promise<RefreshTransactionResult> => {
        const user = await lockSessionUser(manager, userId);

        // Expiration is checked again after waiting for the row lock.
        const claims = await this.verifyRefreshToken(refreshToken);

        if (
          !user ||
          !user.isActive ||
          claims.sub !== user.id ||
          !sessionVersionMatches(claims.sv, user.sessionVersion)
        ) {
          throw new UnauthorizedException("Invalid refresh token");
        }

        const storedToken = await this.findAndLockRefreshToken(
          manager,
          userId,
          refreshToken,
        );

        if (!storedToken || (expectedFamilyId !== undefined && storedToken.authFamilyId !== expectedFamilyId)) {
          // Stale browser tabs must not adopt a different owner or revoke the
          // newly signed-in device family by presenting their old marker.
          throw new UnauthorizedException("Invalid refresh token");
        }

        // Restore deliberately clears family identifiers, including valid
        // refresh rows. A live row can recover a new family, never a sidless JWT.
        // A revoked row without an identifiable live family (including a
        // closed family after restore) cannot revoke the surviving account.
        if (storedToken.revoked && !storedToken.authFamilyId) {
          throw new UnauthorizedException("Invalid refresh token");
        }

        if (storedToken.expiresAt.getTime() <= Date.now()) {
          throw new UnauthorizedException("Refresh token expired");
        }

        if (storedToken.revoked) {
          // A replay of a rotated token in a live family retains the account-wide
          // reuse response. A closed family cannot end the owner's other logins.
          if (storedToken.authFamilyId &&
              !await hasActiveAuthFamily(manager, userId, storedToken.authFamilyId)) {
            throw new UnauthorizedException("Invalid refresh token");
          }
          await revokeLockedUserSessions(manager, user);
          return { reused: true };
        }

        const authFamilyId = storedToken.authFamilyId ?? randomUUID();
        const issued = await this.issueTokens(user, authFamilyId);
        const newTokenHash = refreshTokenDigest(issued.tokens.refreshToken);

        const updated = await manager.update(
          RefreshTokenEntity,
          { id: storedToken.id, revoked: false },
          {
            revoked: true,
            revokedAt: new Date(),
            replacedBy: newTokenHash,
            authFamilyId,
          },
        );

        if (updated.affected !== 1) {
          await revokeLockedUserSessions(manager, user);
          return { reused: true };
        }

        const entity = manager.create(RefreshTokenEntity, {
          tokenHash: newTokenHash,
          expiresAt: issued.expiresAt,
          userId,
          authFamilyId,
          deviceLabel: storedToken.deviceLabel ?? deviceLabel(agent),
        });

        await manager.save(entity);

        return { reused: false, tokens: issued.tokens };
      },
    );

    // Reuse revocation must commit before returning an authentication error.
    if (result.reused) {
      throw new UnauthorizedException("Refresh token was reused");
    }

    return result.tokens;
  }

  private async browserTokens(tokens: Tokens): Promise<BrowserSessionTokens> {
    const access = parseAccessSessionClaims(this.jwtService.verify(tokens.accessToken, {
      secret: this.configService.get("JWT_SECRET"), algorithms: ["HS256"],
    }));
    const refresh = await this.verifyRefreshToken(tokens.refreshToken);
    if (!access?.sid || access.sub !== refresh.sub) throw new UnauthorizedException("Browser session unavailable");
    return {...tokens,familyId:access.sid,expiresAt:new Date(refresh.exp * 1000)};
  }

  async browserLogin(email:string,password:string,agent?:string,previous?:string):Promise<BrowserSessionTokens> {
    const tokens = await this.browserTokens(await this.login(email,password,agent));
    // Only after valid credentials: retire the prior cookie's device family,
    // without revoking any other legitimate logins or replaying refresh.
    if (previous) {
      try { await this.browserLogout(previous); }
      catch (error) { if (!(error instanceof UnauthorizedException)) throw error; }
    }
    return tokens;
  }

  async browserRefresh(refreshToken:string,familyId:string,agent?:string):Promise<BrowserSessionTokens> {
    const claims = await this.verifyRefreshToken(refreshToken);
    return this.browserTokens(await this.refresh(claims.sub,refreshToken,agent,familyId));
  }

  async browserLogout(refreshToken:string,expectedFamilyId?:string):Promise<void> {
    const claims = await this.verifyRefreshToken(refreshToken);
    await this.refreshTokenRepository.manager.transaction(async manager => {
      const user = await lockSessionUser(manager,claims.sub);
      if (!user || !sessionVersionMatches(claims.sv,user.sessionVersion)) throw new UnauthorizedException("Browser session unavailable");
      const row = await this.findAndLockRefreshToken(manager,claims.sub,refreshToken);
      if (!row?.authFamilyId || row.expiresAt.getTime() <= Date.now() ||
          (expectedFamilyId !== undefined && row.authFamilyId !== expectedFamilyId)) throw new UnauthorizedException("Browser session unavailable");
      await this.closeAuthFamily(manager,claims.sub,row.authFamilyId);
    });
  }

  async logout(
    userId: number,
    refreshToken: string,
    sessionVersion: string,
    authFamilyId?: string,
  ): Promise<void> {
    if (!refreshToken) return;

    await this.refreshTokenRepository.manager.transaction(async (manager) => {
      const user = await lockSessionUser(manager, userId);

      if (
        !user ||
        !user.isActive ||
        !sessionVersionMatches(sessionVersion, user.sessionVersion) ||
        (!authFamilyId && user.legacyAccessRevoked)
      ) {
        throw new UnauthorizedException();
      }

      if (authFamilyId) {
        await this.closeAuthFamily(manager, userId, authFamilyId);
        return;
      }

      // Legacy access JWTs still use the refresh chain to resolve logout.
      const initialToken = await this.findAndLockRefreshToken(
        manager,
        userId,
        refreshToken,
      );

      if (!initialToken) return;

      let storedToken: RefreshTokenEntity = initialToken;
      const visitedHashes = new Set<string>();

      while (storedToken.replacedBy) {
        if (visitedHashes.has(storedToken.replacedBy)) return;
        visitedHashes.add(storedToken.replacedBy);

        const replacement: RefreshTokenEntity | null = await manager.findOne(
          RefreshTokenEntity,
          {
            where: { tokenHash: storedToken.replacedBy, userId },
            lock: { mode: "pessimistic_write" },
          },
        );

        if (!replacement) return;
        storedToken = replacement;
      }

      if (storedToken.authFamilyId) {
        await this.closeAuthFamily(manager, userId, storedToken.authFamilyId);
        return;
      }

      if (storedToken.revoked) return;

      await manager.update(
        RefreshTokenEntity,
        { id: storedToken.id, revoked: false },
        { revoked: true, revokedAt: new Date() },
      );
    });
  }

  private async closeAuthFamily(
    manager: EntityManager, userId: number, authFamilyId: string,
  ): Promise<void> {
    await manager.update(
      RefreshTokenEntity,
      { userId, authFamilyId, revoked: false },
      { revoked: true, revokedAt: new Date() },
    );
    await manager.query(
      'DELETE FROM viewer_capabilities WHERE "authFamilyId"=$1 AND "userId"=$2',
      [authFamilyId, userId],
    );
  }

  private async lockManagingSession(manager: EntityManager, actor: UserInfo) {
    const user = await lockSessionUser(manager, actor.userId);
    if (!user || !user.isActive || !sessionVersionMatches(actor.sessionVersion, user.sessionVersion)) {
      throw new UnauthorizedException();
    }
    if (!actor.authFamilyId) {
      if (user.legacyAccessRevoked) throw new UnauthorizedException();
      throw new ConflictException({ code: "SESSION_UPGRADE_REQUIRED", message: "Refresh your session before managing devices" });
    }
    if (!await hasActiveAuthFamily(manager, user.id, actor.authFamilyId)) throw new UnauthorizedException();
    return { user, current: actor.authFamilyId };
  }

  async listSessions(actor: UserInfo, page: number) {
    const pageSize = 25;
    return this.refreshTokenRepository.manager.transaction(async manager => {
      const { user, current } = await this.lockManagingSession(manager, actor);
      const active = { userId: user.id, revoked: false, expiresAt: MoreThan(new Date()) };
      const select = { authFamilyId: true, deviceLabel: true, createdAt: true } as const;
      const activeCurrent = await manager.findOne(RefreshTokenEntity, { where: { ...active, authFamilyId: current }, select });
      if (!activeCurrent) throw new UnauthorizedException();
      const [others, total] = await manager.findAndCount(RefreshTokenEntity, {
        where: { ...active, authFamilyId: Not(current) }, select,
        order: { createdAt: "DESC", authFamilyId: "ASC" }, take: pageSize, skip: (page - 1) * pageSize,
      });
      const legacyCount = await manager.countBy(RefreshTokenEntity, { ...active, authFamilyId: IsNull() });
      const view = (row: RefreshTokenEntity, current: boolean) => ({
        id: row.authFamilyId!, deviceLabel: row.deviceLabel ?? null, lastActivityAt: row.createdAt, current,
      });
      return { current: view(activeCurrent, true), items: others.map(row => view(row, false)), page, pageSize, total, legacyCount };
    });
  }

  async revokeSession(actor: UserInfo, targetFamily: string) {
    return this.refreshTokenRepository.manager.transaction(async manager => {
      const { user, current } = await this.lockManagingSession(manager, actor);
      if (targetFamily === current) throw new ConflictException("Cannot revoke current session");
      if (!await hasActiveAuthFamily(manager, user.id, targetFamily)) throw new NotFoundException("Session unavailable");
      await this.closeAuthFamily(manager, user.id, targetFamily);
      return { revoked: true };
    });
  }

  async revokeOtherSessions(actor: UserInfo) {
    return this.refreshTokenRepository.manager.transaction(async manager => {
      const { user, current } = await this.lockManagingSession(manager, actor);
      await manager.update(UserEntity, { id: user.id }, { legacyAccessRevoked: true });
      await manager.createQueryBuilder().update(RefreshTokenEntity).set({ revoked: true, revokedAt: new Date() })
        .where('user_id = :userId AND "authFamilyId" IS DISTINCT FROM :current AND revoked = false', { userId: user.id, current }).execute();
      await manager.query('DELETE FROM viewer_capabilities WHERE "userId"=$1 AND "authFamilyId" IS DISTINCT FROM $2', [user.id, current]);
      return { revoked: true };
    });
  }

  async revokeAllUserTokens(userId: number): Promise<void> {
    await this.refreshTokenRepository.manager.transaction(
      async (manager) => {
        const user = await lockSessionUser(manager, userId);

        if (!user) {
          throw new UnauthorizedException();
        }

        await revokeLockedUserSessions(manager, user);
      },
    );
  }

  private async findAndLockRefreshToken(
    manager: EntityManager,
    userId: number,
    refreshToken: string,
  ): Promise<RefreshTokenEntity | null> {
    return manager.findOne(RefreshTokenEntity, {
      where: {
        userId,
        tokenHash: refreshTokenDigest(refreshToken),
      },
      lock: { mode: "pessimistic_write" },
    });
  }

  async changePassword(
    userId: number,
    oldPassword: string,
    newPassword: string,
    sessionVersion: string,
    authFamilyId?: string,
  ): Promise<void> {
    const snapshot = await this.userRepository.findOne({
      where: { id: userId },
    });

    if (
      !snapshot ||
      !snapshot.isActive ||
      !sessionVersionMatches(sessionVersion, snapshot.sessionVersion)
    ) {
      throw new UnauthorizedException();
    }

    const valid = await bcrypt.compare(oldPassword, snapshot.password);

    if (!valid) {
      throw new UnauthorizedException("Current password is incorrect");
    }

    const hashedPassword = await bcrypt.hash(newPassword, 12);

    await this.refreshTokenRepository.manager.transaction(
      async (manager) => {
        const user = await lockSessionUser(manager, userId);

        if (
          !user ||
          !user.isActive ||
          user.password !== snapshot.password ||
          !sessionVersionMatches(sessionVersion, user.sessionVersion) ||
          (authFamilyId ? !await hasActiveAuthFamily(manager, userId, authFamilyId) : user.legacyAccessRevoked)
        ) {
          throw new UnauthorizedException();
        }

        const updated = await manager.update(
          UserEntity,
          { id: user.id },
          { password: hashedPassword },
        );

        if (updated.affected !== 1) {
          throw new Error("Password update failed");
        }

        await revokeLockedUserSessions(manager, user);
      },
    );
  }

  async validateUser(
    email: string,
    password: string,
  ): Promise<UserEntity | null> {
    const canonicalEmail = await normalizeUserEmail(
      this.userRepository.manager,
      email,
    );

    const user = await this.userRepository.findOne({
      where: { email: canonicalEmail },
    });
    if (!user || !user.isActive) return null;

    const isValid = await bcrypt.compare(password, user.password);
    if (!isValid) return null;

    return user;
  }

  async validateJwtSecret(): Promise<{ valid: boolean; message: string }> {
    const secret = this.configService.get("JWT_SECRET") || "";
    if (WEAK_SECRETS.has(secret.trim().toLowerCase())) {
      return {
        valid: false,
        message:
          "JWT_SECRET is weak or default. Set a strong secret in production.",
      };
    }
    if (secret.length < 32) {
      return {
        valid: false,
        message: "JWT_SECRET must be at least 32 characters.",
      };
    }
    return { valid: true, message: "JWT_SECRET is strong." };
  }

  async validateRefreshSecret(): Promise<{ valid: boolean; message: string }> {
    const secret = this.configService.get("JWT_REFRESH_SECRET") || "";
    if (WEAK_SECRETS.has(secret.trim().toLowerCase())) {
      return {
        valid: false,
        message:
          "JWT_REFRESH_SECRET is weak or default. Set a strong secret in production.",
      };
    }
    if (secret.length < 32) {
      return {
        valid: false,
        message: "JWT_REFRESH_SECRET must be at least 32 characters.",
      };
    }
    return { valid: true, message: "JWT_REFRESH_SECRET is strong." };
  }

  private async issueTokens(
    user: UserEntity,
    authFamilyId: string,
  ): Promise<{ tokens: Tokens; expiresAt: Date }> {
    if (!isSessionVersion(user.sessionVersion)) {
      throw new Error("Invalid stored session version");
    }

    const identity = {
      sub: user.id,
      email: user.email,
      sv: user.sessionVersion,
    };

    const accessToken = this.jwtService.sign(
      { ...identity, tokenUse: "access", sid: authFamilyId },
      {
        secret: this.configService.get("JWT_SECRET"),
        expiresIn: this.configService.get("JWT_EXPIRES_IN") || "15m",
        algorithm: "HS256",
      },
    );

    const refreshToken = this.jwtService.sign(
      {
        ...identity,
        tokenUse: "refresh",
        jti: randomUUID(),
      },
      {
        secret: this.configService.get("JWT_REFRESH_SECRET"),
        expiresIn: this.configService.get("JWT_REFRESH_EXPIRES_IN") || "7d",
        algorithm: "HS256",
      },
    );

    const claims = await this.verifyRefreshToken(refreshToken);

    return {
      tokens: { accessToken, refreshToken },
      expiresAt: new Date(claims.exp * 1000),
    };
  }

  private async generateTokens(
    manager: EntityManager,
    user: UserEntity,
    agent?: string,
  ): Promise<Tokens> {
    const authFamilyId = randomUUID();
    const issued = await this.issueTokens(user, authFamilyId);

    const entity = manager.create(RefreshTokenEntity, {
      tokenHash: refreshTokenDigest(issued.tokens.refreshToken),
      expiresAt: issued.expiresAt,
      userId: user.id,
      authFamilyId,
      deviceLabel: deviceLabel(agent),
    });

    await manager.save(entity);

    return issued.tokens;
  }

  async verifyRefreshToken(token: string): Promise<RefreshSessionClaims> {
    try {
      const payload: unknown = this.jwtService.verify(token, {
        secret: this.configService.get("JWT_REFRESH_SECRET"),
        algorithms: ["HS256"],
      });

      const claims = parseRefreshSessionClaims(payload);

      if (!claims) {
        throw new UnauthorizedException("Invalid refresh token");
      }

      return claims;
    } catch {
      throw new UnauthorizedException("Invalid refresh token");
    }
  }

  async cleanupExpiredTokens(): Promise<void> {
    const result = await this.refreshTokenRepository.delete({
      expiresAt: LessThan(new Date()),
    });
    if (result.affected && result.affected > 0) {
      this.logger.log(`Cleaned up ${result.affected} expired refresh token(s)`);
    }
  }

  async hashPassword(password: string): Promise<string> {
    return bcrypt.hash(password, 12);
  }
}
