import { promises as fs } from "node:fs";
import { ServiceUnavailableException } from "@nestjs/common";
import type { EntityManager } from "typeorm";
import { readInstalledSiteMaintenance } from "./site-maintenance-marker";

// Independent from the quota/capacity reservation lock. The updater will hold
// the exclusive session-scoped counterpart only during its bounded drain.
export const SSD_UPDATE_ADMISSION_LOCK_KEY = 1792832600;

const MAINTENANCE_ROOT = "/run/homecloud/maintenance";

export async function liveMaintenanceInhibit(): Promise<boolean> {
  const required = process.env.HOMECLOUD_MAINTENANCE_REQUIRED;
  // The installed signed startup gate supplies this flag and verifies
  // the readonly bind. Standalone development does not use this mount.
  if (required === undefined) return false;
  if (required !== "1") throw new Error("invalid maintenance mode");
  const state = await fs.lstat(MAINTENANCE_ROOT);
  if (!state.isDirectory() || state.uid !== 0 || state.gid !== 0 ||
      (state.mode & 0o7777) !== 0o711) throw new Error("invalid maintenance directory");
  for (const name of ["maintenance.inhibit", "site-edge.pending.json", "nfs-capture.pending.json"]) {
    try {
      await fs.lstat(MAINTENANCE_ROOT + "/" + name);
      // All entries, including unexpected file types or dangling symlinks,
      // refuse new uploads. Site-edge enrollment and NAS capture activation intents inhibit
      // admission but permit the existing backend to start for recovery.
      return true;
    } catch (error) {
      if ((error as { code?: string }).code !== "ENOENT") throw error;
    }
  }
  return false;
}

/** Always read in a fresh statement after taking the shared admission lock.
 * READ COMMITTED then sees a concurrent pause that committed just before admission. */
export async function manualUploadPause(manager: Pick<EntityManager, "query">): Promise<boolean> {
  const rows = await manager.query("SELECT manual_paused FROM upload_admission_settings WHERE id = 1");
  if (!Array.isArray(rows) || rows.length !== 1 || typeof rows[0]?.manual_paused !== "boolean")
    throw new ServiceUnavailableException("Upload admission policy unavailable");
  return rows[0].manual_paused;
}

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
  // Check under the shared SQL lock. After the worker publishes the
  // maintenance inode, a lost SQL connection cannot reopen admission.
  let inhibited: boolean;
  let manual: boolean;
  let siteClosed: boolean;
  try {
    inhibited = await liveMaintenanceInhibit();
    siteClosed = !inhibited && (await readInstalledSiteMaintenance()).closed;
    manual = !inhibited && !siteClosed && await manualUploadPause(manager);
  } catch {
    throw new ServiceUnavailableException({
      code: "SSD_UPLOAD_ADMISSION_UNAVAILABLE",
      message: "SSD upload admission is unavailable",
    });
  }
  if (inhibited) throw new ServiceUnavailableException({
    code: "SSD_UPLOAD_ADMISSION_PAUSED",
    message: "New uploads are paused for maintenance",
  });
  if (siteClosed) throw new ServiceUnavailableException({
    code: "SITE_MAINTENANCE",
    message: "Service temporarily unavailable",
  });
  if (manual) throw new ServiceUnavailableException({
    code: "UPLOAD_MAINTENANCE_PAUSED",
    message: "New uploads are paused for maintenance",
  });
}
