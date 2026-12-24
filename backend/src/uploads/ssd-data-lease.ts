import { ServiceUnavailableException } from "@nestjs/common";
import * as fs from "node:fs";
import * as path from "node:path";
import type { SecureFilesystem } from "./secure-filesystem";

// A v8 infrastructure namespace can never be returned by randomUUID() (v4).
// Empty slots retain no bytes or upload records and remain valid under the
// original backup inventory. Never unlink slot anchors while a worker is live.
export const SSD_BODY_SLOTS = 16;
export function ssdBodySlotName(index: number): string {
  if (!Number.isInteger(index) || index < 0 || index >= SSD_BODY_SLOTS) throw Error("Invalid ingress slot");
  return `18dbe8ff-575a-8c11-b76e-${(index + 1).toString(16).padStart(12, "0")}`;
}

const SLOT_NAMES = new Set(Array.from({ length: SSD_BODY_SLOTS }, (_, i) => ssdBodySlotName(i)));
export function isSsdBodySlotName(value: string): boolean { return SLOT_NAMES.has(value.toLowerCase()); }

export function lockSessionDirectory(filesystem: SecureFilesystem, target: string): number {
  const fd = filesystem.directory(target);
  try { filesystem.lockDirectory(target, fd); return fd; }
  catch (error) { fs.closeSync(fd); throw error; }
}

type SlotInventory = { occupied: number; fd?: number };
/** The short DB capacity-admission lock orders all real claims and new file
 * reservations. Inspection only takes transient nonblocking flocks and never
 * creates anchors. The retained FD, not the DB connection, owns the grant. */
export function inspectBodySlots(root: string, fsys: SecureFilesystem, claim = false): SlotInventory {
  let occupied = 0;
  let retained: number | undefined;
  try {
    for (let i = 0; i < SSD_BODY_SLOTS; i++) {
      const target = path.join(root, ssdBodySlotName(i));
      try {
        let fd: number;
        try { fd = lockSessionDirectory(fsys, target); }
        catch (error) {
          if ((error as { code?: string }).code !== "ENOENT") throw error;
          if (!claim || retained !== undefined) continue;
          fsys.mkdir(target); // Lazy, at most one empty slot directory per new peak.
          fd = lockSessionDirectory(fsys, target);
        }
        if (claim && retained === undefined) { retained = fd; occupied++; }
        else fs.closeSync(fd);
      } catch (error) {
        if (!["EAGAIN", "EWOULDBLOCK"].includes((error as { code?: string }).code ?? "")) throw error;
        occupied++;
      }
    }
    if (claim && retained === undefined) throw new ServiceUnavailableException("SSD multipart slots busy");
    return { occupied, fd: retained };
  } catch (error) { if (retained !== undefined) fs.closeSync(retained); throw error; }
}
