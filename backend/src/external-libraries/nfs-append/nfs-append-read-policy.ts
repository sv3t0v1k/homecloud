import { canonicalNfsParts } from "../nfs/nfs-profile";
import { NFS_APPEND_STAGING, type NfsAppendSource } from "./nfs-append-profile";
const sha = /^[0-9a-f]{64}$/;
export const NFS_APPEND_PENDING_READ_LIMIT = 50_000;
export interface PendingAppendVisibility {
  readonly sourceIdentity: string;
  readonly complete: true;
  // All unresolved own prepared/publishing FH, no names/owner metadata.
  // Read in the same consistent database snapshot as authorization.
  readonly handles: readonly string[];
}
function isSha(x: unknown): x is string {
  return typeof x === "string" && sha.test(x);
}
function record(x: unknown, keys: readonly string[]): Record<string, unknown> {
  if (
    !x ||
    typeof x !== "object" ||
    Array.isArray(x) ||
    Object.keys(x).length !== keys.length ||
    !keys.every((key) => Object.hasOwn(x, key))
  )
    throw Error("NFS v3 projection unavailable");
  return x as Record<string, unknown>;
}
// Policy for a FUTURE v3 projection, not the existing v2 reader. Caller
// must first prove actual descriptor chain on qualified RO mount and
// provide complete, source-bound unresolved-operation visibility evidence.
export function visibleNfsAppendEntry(
  profile: NfsAppendSource,
  input: unknown,
  pending: unknown,
): boolean {
  try {
    const e = record(input, [
      "parts",
      "ancestorHandles",
      "handleSha256",
      "type",
      "nlink",
    ]);
    const state = record(pending, ["sourceIdentity", "complete", "handles"]);
    if (
      state.sourceIdentity !== profile.identity ||
      state.complete !== true ||
      !Array.isArray(state.handles) ||
      state.handles.length > NFS_APPEND_PENDING_READ_LIMIT ||
      !state.handles.every(isSha) ||
      new Set(state.handles).size !== state.handles.length
    )
      return false;
    const parts = canonicalNfsParts(e.parts);
    if (
      parts.some((name) => name === NFS_APPEND_STAGING) ||
      !Array.isArray(e.ancestorHandles) ||
      e.ancestorHandles.length !== parts.length ||
      e.ancestorHandles[0] !== profile.rootHandleSha256 ||
      !e.ancestorHandles.every(isSha) ||
      new Set(e.ancestorHandles).size !== e.ancestorHandles.length ||
      !isSha(e.handleSha256) ||
      e.ancestorHandles.includes(e.handleSha256)
    )
      return false;
    if (
      e.ancestorHandles.includes(profile.stagingHandleSha256) ||
      e.ancestorHandles.includes(profile.markerHandleSha256) ||
      e.handleSha256 === profile.stagingHandleSha256 ||
      e.handleSha256 === profile.markerHandleSha256 ||
      state.handles.includes(e.handleSha256) ||
      state.handles.some(
        (handle) =>
          e.ancestorHandles instanceof Array &&
          e.ancestorHandles.includes(handle),
      )
    )
      return false;
    if (
      typeof e.nlink !== "number" ||
      !Number.isInteger(e.nlink) ||
      e.nlink < 1 ||
      e.nlink > 0xffffffff
    )
      return false;
    return e.type === "directory" || (e.type === "file" && e.nlink === 1);
  } catch {
    return false;
  }
}
