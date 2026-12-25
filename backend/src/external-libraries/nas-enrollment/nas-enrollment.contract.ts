import { BadRequestException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { isIPv4 } from "node:net";

export const REQUEST_FORMAT = "homecloud-nas-enrollment-v1" as const;
const STATUS_FORMAT = "homecloud-nas-enrollment-status-v1" as const;
const states = [
  "disabled",
  "idle",
  "queued",
  "probing",
  "verified",
  "activating",
  "connected",
  "failed",
  "manual-recovery-required",
] as const;
const reasons = [
  "POLICY_DISABLED",
  "ADDRESS_NOT_ALLOWED",
  "INVALID_SOURCE",
  "SOURCE_CONFLICT",
  "MOUNT_FAILED",
  "IDENTITY_MISMATCH",
  "UPLOADS_BUSY",
  "HOST_BUSY",
  "PROBE_TIMEOUT",
  "ACTIVATION_FAILED",
  "RECOVERY_REQUIRED",
  "STALE_RECEIPT",
  "PROBE_FAILED",
  "CANCELLED",
  "NETWORK_UNREACHABLE",
  "NAS_PREPARATION_REQUIRED",
  "UNAVAILABLE",
] as const;
type Mode = "read-only" | "append-only";
export type Action = "probe" | "activate" | "cancel";
type Selection = {
  mode: Mode;
  sourceKey: string;
  server: string;
  exportPath: string;
  markerSha256: string;
};
type Append = {
  uploadDirectory: string;
  serverDurability: "operator-confirmed-sync";
  exportIsolation: "operator-confirmed-no-alias";
};
export type NasRequest =
  | ({
      format: typeof REQUEST_FORMAT;
      action: "probe";
      requestId: string;
    } & Selection &
      Partial<Append>)
  | {
      format: typeof REQUEST_FORMAT;
      action: "activate" | "cancel";
      requestId: string;
      receiptSha256: string;
    };
export type NasStatus = {
  format: typeof STATUS_FORMAT;
  enabled: boolean;
  state: (typeof states)[number];
  allowedServers: string[];
  requestId: string | null;
  sourceKey: string | null;
  server: string | null;
  exportPath: string | null;
  mode: Mode | null;
  markerSha256: string | null;
  uploadDirectory: string | null;
  receiptSha256: string | null;
  reasonCode: (typeof reasons)[number] | null;
  updatedAt: string | null;
};

const statusKeys = [
  "format",
  "enabled",
  "state",
  "allowedServers",
  "requestId",
  "sourceKey",
  "server",
  "exportPath",
  "mode",
  "markerSha256",
  "uploadDirectory",
  "receiptSha256",
  "reasonCode",
  "updatedAt",
];
const selectKeys = [
  "mode",
  "sourceKey",
  "server",
  "exportPath",
  "markerSha256",
];
const appendKeys = ["uploadDirectory", "serverDurability", "exportIsolation"];
function object(v: unknown): v is Record<string, unknown> {
  return (
    typeof v === "object" &&
    v !== null &&
    (Object.getPrototypeOf(v) === Object.prototype ||
      Object.getPrototypeOf(v) === null)
  );
}
function exact(v: Record<string, unknown>, keys: readonly string[]) {
  return (
    Object.keys(v).length === keys.length &&
    keys.every((k) => Object.hasOwn(v, k))
  );
}
function member<T extends string>(
  choices: readonly T[],
  value: unknown,
): value is T {
  return (
    typeof value === "string" && (choices as readonly string[]).includes(value)
  );
}
const isMode = (v: unknown): v is Mode =>
  v === "read-only" || v === "append-only";
const isKey = (v: unknown): v is string =>
  typeof v === "string" && /^[a-z0-9][a-z0-9-]{0,62}$/.test(v);
const isDigest = (v: unknown): v is string =>
  typeof v === "string" && /^[0-9a-f]{64}$/.test(v) && v !== "0".repeat(64);
const isUuid = (v: unknown): v is string =>
  typeof v === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
    v,
  );
function isServer(v: unknown): v is string {
  if (typeof v !== "string" || !isIPv4(v)) return false;
  const [a, b] = v.split(".").map(Number);
  return (
    a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
  );
}
function isExport(v: unknown): v is string {
  return (
    typeof v === "string" &&
    v.length <= 255 &&
    /^\/(?:[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)?$/.test(v) &&
    v.split("/").every((p) => p !== "." && p !== "..")
  );
}
function isUploadDir(v: unknown): v is string {
  if (
    typeof v !== "string" ||
    !v.length ||
    v.length > 255 ||
    [".", "..", ".homecloud-nfs-source", ".homecloud-nfs-staging"].includes(
      v,
    ) ||
    v.includes("/") ||
    v.includes("\\") ||
    Array.from(v).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
  )
    return false;
  const utf8 = Buffer.from(v, "utf8");
  return utf8.length <= 255 && utf8.toString("utf8") === v;
}
const isTime = (v: unknown): v is string =>
  typeof v === "string" &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|\+00:00)$/.test(v) &&
  Number.isFinite(Date.parse(v));
function invalid(): never {
  throw new BadRequestException({
    code: "INVALID_SOURCE",
    message: "Invalid NAS request",
  });
}

/** The host reparses every request, independently of these input checks. */
export function nasRequest(action: Action, v: unknown): NasRequest {
  if (!object(v)) return invalid();
  if (action === "activate" || action === "cancel") {
    if (
      !exact(v, ["requestId", "receiptSha256"]) ||
      !isUuid(v.requestId) ||
      !isDigest(v.receiptSha256)
    )
      return invalid();
    return {
      format: REQUEST_FORMAT,
      action,
      requestId: v.requestId,
      receiptSha256: v.receiptSha256,
    };
  }
  if (
    action !== "probe" ||
    !isMode(v.mode) ||
    !exact(
      v,
      v.mode === "append-only" ? [...selectKeys, ...appendKeys] : selectKeys,
    ) ||
    !isKey(v.sourceKey) ||
    !isServer(v.server) ||
    !isExport(v.exportPath) ||
    !isDigest(v.markerSha256)
  )
    return invalid();
  const base = {
    format: REQUEST_FORMAT,
    action,
    requestId: randomUUID(),
    mode: v.mode,
    sourceKey: v.sourceKey,
    server: v.server,
    exportPath: v.exportPath,
    markerSha256: v.markerSha256,
  };
  if (v.mode === "read-only") return base;
  if (
    !isUploadDir(v.uploadDirectory) ||
    v.serverDurability !== "operator-confirmed-sync" ||
    v.exportIsolation !== "operator-confirmed-no-alias"
  )
    return invalid();
  return {
    ...base,
    uploadDirectory: v.uploadDirectory,
    serverDurability: v.serverDurability,
    exportIsolation: v.exportIsolation,
  };
}

export function disabled(
  reasonCode: "UNAVAILABLE" | "POLICY_DISABLED",
): NasStatus {
  return {
    format: STATUS_FORMAT,
    enabled: false,
    state: "disabled",
    allowedServers: [],
    requestId: null,
    sourceKey: null,
    server: null,
    exportPath: null,
    mode: null,
    markerSha256: null,
    uploadDirectory: null,
    receiptSha256: null,
    reasonCode,
    updatedAt: null,
  };
}
/** Root receipts have exactly one flat object and no nested records. JSON.parse
 * otherwise discards duplicate names. Count actual JSON member tokens (not
 * strings containing escaped quotes/colons) in the already bounded input. */
export function parseNasStatus(raw: string): NasStatus {
  const value = readNasStatus(JSON.parse(raw));
  let members = 0;
  for (const token of raw.matchAll(/"(?:\\.|[^"\\])*"\s*(:)?/g)) {
    if (token[1]) members++;
  }
  if (members !== statusKeys.length) throw Error("Ambiguous NAS status");
  return value;
}

function readNasStatus(v: unknown): NasStatus {
  if (
    !object(v) ||
    !exact(v, statusKeys) ||
    v.format !== STATUS_FORMAT ||
    typeof v.enabled !== "boolean" ||
    !member(states, v.state) ||
    v.enabled === (v.state === "disabled") ||
    !Array.isArray(v.allowedServers) ||
    v.allowedServers.length > 16 ||
    v.allowedServers.length < (v.enabled ? 1 : 0) ||
    !v.allowedServers.every(isServer) ||
    new Set(v.allowedServers).size !== v.allowedServers.length ||
    (!v.enabled && v.allowedServers.length !== 0) ||
    !(v.requestId === null || isUuid(v.requestId)) ||
    !(v.sourceKey === null || isKey(v.sourceKey)) ||
    !(
      v.server === null ||
      (isServer(v.server) && v.allowedServers.includes(v.server))
    ) ||
    !(v.exportPath === null || isExport(v.exportPath)) ||
    !(v.mode === null || isMode(v.mode)) ||
    !(v.markerSha256 === null || isDigest(v.markerSha256)) ||
    !(
      v.uploadDirectory === null ||
      (v.mode === "append-only" && isUploadDir(v.uploadDirectory))
    ) ||
    !(v.receiptSha256 === null || isDigest(v.receiptSha256)) ||
    !(v.reasonCode === null || member(reasons, v.reasonCode)) ||
    !(v.updatedAt === null || isTime(v.updatedAt))
  )
    throw Error("Invalid NAS host status");

  const {
    requestId,
    sourceKey,
    server,
    exportPath,
    mode,
    markerSha256,
    uploadDirectory,
    receiptSha256,
  } = v;
  if (
    v.state === "verified" &&
    (!requestId ||
      !sourceKey ||
      !server ||
      !exportPath ||
      !mode ||
      !markerSha256 ||
      !receiptSha256 ||
      (mode === "append-only" && !uploadDirectory))
  )
    throw Error("Incomplete verified NAS receipt");
  if (
    (v.state === "disabled" || v.state === "idle") &&
    [
      requestId,
      sourceKey,
      server,
      exportPath,
      mode,
      markerSha256,
      uploadDirectory,
      receiptSha256,
    ].some((x) => x !== null)
  )
    throw Error("Unexpected NAS identity");
  return {
    format: STATUS_FORMAT,
    enabled: v.enabled,
    state: v.state,
    allowedServers: [...v.allowedServers],
    requestId,
    sourceKey,
    server,
    exportPath,
    mode,
    markerSha256,
    uploadDirectory,
    receiptSha256,
    reasonCode: v.reasonCode,
    updatedAt: v.updatedAt,
  };
}

/** These are acknowledgements of an exclusive publication, not host receipts. */
export function queued(status: NasStatus, request?: NasRequest): NasStatus {
  const view: NasStatus = {
    ...disabled("UNAVAILABLE"),
    enabled: true,
    state: "queued",
    allowedServers: status.allowedServers,
    reasonCode: request ? null : "HOST_BUSY",
  };
  if (!request) return view;
  const source = request.action === "probe" ? request : status;
  return {
    ...view,
    requestId: request.requestId,
    sourceKey: source.sourceKey,
    server: source.server,
    exportPath: source.exportPath,
    mode: source.mode,
    markerSha256: source.markerSha256,
    uploadDirectory: source.uploadDirectory ?? null,
  };
}
