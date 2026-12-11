import { EntityManager, MoreThan } from "typeorm";
import { RefreshTokenEntity } from "../entities/refresh-token.entity";

// Caller holds the owner lock shared by login, refresh, logout and Viewer.
export function hasActiveAuthFamily(
  manager: EntityManager, userId: number, authFamilyId: string,
): Promise<boolean> {
  return manager.existsBy(RefreshTokenEntity, {
    userId, authFamilyId, revoked: false, expiresAt: MoreThan(new Date()),
  });
}
