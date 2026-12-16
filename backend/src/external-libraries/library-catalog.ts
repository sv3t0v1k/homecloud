import { createHash } from "node:crypto";
import { posix } from "node:path";
import type { ExternalLibraryMount } from "./library-source";

const sourceConfig = "HOMECLOUD_EXTERNAL_LIBRARY_SOURCES";
const configKeys = [
  "key",
  "root",
  "source",
  "filesystemRoot",
  "filesystemUuid",
  "filesystemType",
  "device",
  "inode",
  "birthtimeNs",
];

export interface RegisteredLibrarySource {
  readonly key: string;
  readonly identity: string;
  readonly binding: ExternalLibraryMount;
}

function invalid(): never {
  throw new Error(`Invalid external library enrollment: ${sourceConfig}`);
}

function machineText(value: unknown): string {
  if (
    typeof value !== "string" ||
    !value ||
    value.length > 255 ||
    Array.from(value).some(
      (c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127,
    )
  )
    invalid();
  return value;
}

function integer(value: unknown, allowNegative = false): bigint {
  if (typeof value !== "string" || !/^-?(0|[1-9][0-9]{0,20})$/.test(value))
    invalid();
  const result = BigInt(value);
  if (!allowNegative && result < 0n) invalid();
  return result;
}

export function parseExternalSources(
  input: unknown,
): ReadonlyMap<string, RegisteredLibrarySource> {
  const sources = new Map<string, RegisteredLibrarySource>();
  if (input === undefined || input === "") return sources;
  if (typeof input !== "string" || Buffer.byteLength(input) > 16 * 1024)
    invalid();
  let decoded: unknown;
  try {
    decoded = JSON.parse(input) as unknown;
  } catch {
    invalid();
  }
  if (!Array.isArray(decoded) || decoded.length > 16) invalid();
  for (const raw of decoded as unknown[]) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) invalid();
    const item = raw as Record<string, unknown>;
    if (
      Object.keys(item).length !== configKeys.length ||
      !configKeys.every((key) => Object.hasOwn(item, key))
    )
      invalid();
    const key = machineText(item.key);
    const root = machineText(item.root);
    const source = machineText(item.source);
    const filesystemRoot = machineText(item.filesystemRoot);
    const filesystemType = machineText(item.filesystemType);
    const filesystemUuid = machineText(item.filesystemUuid).toLowerCase();
    if (
      !/^[a-z0-9][a-z0-9-]{0,62}$/.test(key) ||
      root !== `/external-libraries/${key}` ||
      sources.has(key) ||
      !source.startsWith("/dev/") ||
      posix.normalize(source) !== source ||
      posix.resolve(filesystemRoot) !== filesystemRoot ||
      !["ext4", "xfs"].includes(filesystemType) ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(filesystemUuid)
    )
      invalid();
    const dev = integer(item.device);
    const ino = integer(item.inode, true);
    const birthtimeNs = integer(item.birthtimeNs);
    if (ino === 0n || birthtimeNs <= 0n) invalid();
    // The operator verifies the filesystem UUID. The controller path and
    // device number are current mount guards, not persistent database IDs.
    const identity = createHash("sha256")
      .update(
        JSON.stringify([
          key,
          root,
          filesystemUuid,
          filesystemRoot,
          filesystemType,
          ino.toString(),
          birthtimeNs.toString(),
        ]),
      )
      .digest("hex");
    sources.set(
      key,
      Object.freeze({
        key,
        identity,
        binding: Object.freeze({
          root,
          expectedMount: Object.freeze({
            source,
            filesystemRoot,
            filesystemType,
          }),
          rootIdentity: Object.freeze({ dev, ino, birthtimeNs }),
        }),
      }),
    );
  }
  return sources;
}
