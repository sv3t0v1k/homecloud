import { ServiceUnavailableException } from "@nestjs/common";
import type { EntityManager } from "typeorm";

// Independent from the quota/capacity reservation lock. The updater will hold
// the exclusive session-scoped counterpart only during its bounded drain.
export const SSD_UPDATE_ADMISSION_LOCK_KEY = 1792832600;

export async function requireSsdUpdateAdmission(manager: Pick<EntityManager, "query">): Promise<void> {
  let rows: { acquired?: unknown }[];
  try {
    rows = await manager.query(
      "SELECT pg_try_advisory_xact_lock_shared($1::bigint) AS acquired",
      [SSD_UPDATE_ADMISSION_LOCK_KEY],
    );
  } catch {
    throw new ServiceUnavailableException({
      code: "SSD_UPLOAD_ADMISSION_UNAVAILABLE",
      message: "SSD upload admission is unavailable",
    });
  }
  const acquired = Array.isArray(rows) && rows.length === 1 ? rows[0]?.acquired : undefined;
  if (acquired !== true) {
    throw new ServiceUnavailableException({
      code: acquired === false ? "SSD_UPLOAD_ADMISSION_PAUSED" : "SSD_UPLOAD_ADMISSION_UNAVAILABLE",
      message: acquired === false ? "New uploads are paused for maintenance" : "SSD upload admission is unavailable",
    });
  }
}
