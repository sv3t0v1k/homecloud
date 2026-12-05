const DEFAULT_MAX_PUBLIC_ARCHIVE_BYTES = 50 * 1024 ** 3;
const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/i;
const NON_PRINTABLE = /[^\x20-\x7e]/;

export interface PublicSharePolicy {
  mode: "all" | "allowlist";
  allowedMimeTypes: ReadonlySet<string>;
  maxShareSize?: number;
  maxArchiveBytes: number;
}

export const SHARE_POLICY_KEYS = [
  "SHARE_MIME_POLICY", "ALLOWED_SHARE_MIME_TYPES", "MAX_SHARE_SIZE", "MAX_PUBLIC_ARCHIVE_BYTES",
] as const;

export function parsePublicSharePolicy(
  config: Partial<Record<typeof SHARE_POLICY_KEYS[number], unknown>>,
): PublicSharePolicy {
  const reject = (name: typeof SHARE_POLICY_KEYS[number]): never => {
    throw new Error(`Invalid public share configuration: ${name}`);
  };
  const maxBytes = (name: "MAX_SHARE_SIZE" | "MAX_PUBLIC_ARCHIVE_BYTES"): number | undefined => {
    const raw = config[name];
    if (raw === undefined) return undefined;
    if (typeof raw !== "string" || !raw || /[^0-9]/.test(raw)) return reject(name);
    const bytes = Number(raw);
    if (!Number.isSafeInteger(bytes) || bytes <= 0) return reject(name);
    return bytes;
  };
  const rawList = config.ALLOWED_SHARE_MIME_TYPES;
  const mode = config.SHARE_MIME_POLICY ?? (rawList === undefined ? "all" : "allowlist");
  if (mode !== "all" && mode !== "allowlist") return reject("SHARE_MIME_POLICY");
  if (config.SHARE_MIME_POLICY === null) return reject("SHARE_MIME_POLICY");

  const allowedMimeTypes = new Set<string>();
  if (rawList !== undefined) {
    if (mode === "all" || typeof rawList !== "string" || NON_PRINTABLE.test(rawList))
      return reject("ALLOWED_SHARE_MIME_TYPES");
    for (const item of rawList.split(",")) {
      const mime = normalizePublicShareMime(item.trim());
      if (!mime) return reject("ALLOWED_SHARE_MIME_TYPES");
      allowedMimeTypes.add(mime);
    }
  } else if (mode === "allowlist") {
    return reject("ALLOWED_SHARE_MIME_TYPES");
  }
  return {
    mode,
    allowedMimeTypes,
    maxShareSize: maxBytes("MAX_SHARE_SIZE"),
    maxArchiveBytes: maxBytes("MAX_PUBLIC_ARCHIVE_BYTES") ?? DEFAULT_MAX_PUBLIC_ARCHIVE_BYTES,
  };
}

function normalizePublicShareMime(raw: unknown): string | undefined {
  return typeof raw === "string" && !NON_PRINTABLE.test(raw) && MEDIA_TYPE.test(raw)
    ? raw.toLowerCase() : undefined;
}

export function publicAttachmentMime(mime: unknown): string {
  return normalizePublicShareMime(mime) ?? "application/octet-stream";
}

export function isPublicMimeAllowed(policy: PublicSharePolicy, mime: unknown): boolean {
  if (policy.mode === "all") return true;
  const normalized = normalizePublicShareMime(mime);
  return normalized !== undefined && policy.allowedMimeTypes.has(normalized);
}

export function isPublicSizeAllowed(policy: PublicSharePolicy, size: number): boolean {
  return Number.isSafeInteger(size) && size >= 0 &&
    (policy.maxShareSize === undefined || size <= policy.maxShareSize);
}

export function publicArchiveIssue(
  policy: PublicSharePolicy, members: readonly { isFolder: boolean; mimeType: string | null; size: number }[],
): "member" | "total" | undefined {
  let remaining = policy.maxArchiveBytes;
  for (const member of members) {
    if (member.isFolder) continue;
    if (!isPublicMimeAllowed(policy, member.mimeType) || !isPublicSizeAllowed(policy, member.size)) {
      return "member";
    }
    remaining -= member.size;
    if (remaining < 0) return "total";
  }
}
