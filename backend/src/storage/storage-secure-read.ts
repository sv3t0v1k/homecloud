import * as fs from "node:fs";
import { SecureFilesystem } from "../uploads/secure-filesystem";
import { StorageRegistry, LEGACY_STORAGE_ID } from "./storage-placement";

/** Open only below the original pinned native root. */
export function openPinnedStorageFile(
  registry: StorageRegistry,
  boundary: SecureFilesystem,
  absolute: string,
): number {
  return openChecked(
    registry, absolute,
    () => boundary.open(absolute, "r"),
    fd => fs.closeSync(fd),
  );
}

function openChecked<T>(
  registry: StorageRegistry,
  absolute: string,
  open: () => T,
  close: (value: T) => void,
): T {
  registry.keyFromAbsolute(absolute);
  registry.mounts.assertAccess(LEGACY_STORAGE_ID);

  const value = open();

  try {
    registry.mounts.assertAccess(LEGACY_STORAGE_ID);
    return value;
  } catch (error) {
    close(value);
    throw error;
  }
}

export function openPinnedStorageLease(
  registry: StorageRegistry,
  boundary: SecureFilesystem,
  absolute: string,
): { fd: number; close(): void } {
  return openChecked(
    registry, absolute,
    () => boundary.openReadLease(absolute),
    lease => lease.close(),
  );
}
