import { ConfigService } from "@nestjs/config";

/** The operator-selected updater identity is independent of the live DB role. */
export function isDesignatedUpdateAdmin(
  config: ConfigService,
  userId: number,
): boolean {
  const id = config.get<string>("UPDATE_ADMIN_USER_ID");
  return (
    typeof id === "string" &&
    /^[1-9]\d*$/.test(id) &&
    Number.isSafeInteger(userId) &&
    String(userId) === id
  );
}
