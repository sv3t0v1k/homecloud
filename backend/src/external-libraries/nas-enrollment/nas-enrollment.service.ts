import {
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { DataSource } from "typeorm";
import { hasActiveAuthFamily } from "../../auth/auth-family";
import { UserInfo } from "../../auth/jwt.strategy";
import { UserEntity } from "../../entities/user.entity";
import { isDesignatedUpdateAdmin } from "../../updates/update-admin";
import { authorizeAdminAccess } from "../../users/admin-users-read.service";
import { NasEnrollmentBridge } from "./nas-enrollment.bridge";
import { Action } from "./nas-enrollment.contract";

@Injectable()
export class NasEnrollmentService {
  constructor(
    private readonly db: DataSource,
    private readonly config: ConfigService,
    private readonly bridge: NasEnrollmentBridge,
  ) {}
  private async authorized<T>(
    actor: UserInfo,
    action: () => Promise<T>,
  ): Promise<T> {
    if (!actor || !isDesignatedUpdateAdmin(this.config, actor.userId))
      throw new ForbiddenException({
        code: "ADMIN_REQUIRED",
        message: "Administrator access required",
      });
    return this.db.transaction("READ COMMITTED", async (manager) => {
      // Retain the same owner row lock used by role changes, logout and family
      // revocation until publication. JWT roles and a previously valid session
      // cannot authorize disclosure of the LAN allowlist or a new operation.
      await authorizeAdminAccess(manager, actor);
      const active =
        actor.authFamilyId === undefined
          ? await manager.existsBy(UserEntity, {
              id: actor.userId,
              legacyAccessRevoked: false,
            })
          : await hasActiveAuthFamily(
              manager,
              actor.userId,
              actor.authFamilyId,
            );
      if (!active)
        throw new UnauthorizedException({
          code: "UNAUTHORIZED",
          message: "Unauthorized",
        });
      return action();
    });
  }
  status(actor: UserInfo) {
    return this.authorized(actor, () => this.bridge.status());
  }
  submit(actor: UserInfo, action: Action, input: unknown) {
    return this.authorized(actor, () => this.bridge.submit(action, input));
  }
}
