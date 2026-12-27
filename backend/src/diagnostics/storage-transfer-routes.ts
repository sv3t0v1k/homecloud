/** Exact backend transfer/admission templates. No object names, tokens or paths
 * are retained by telemetry. Recovery polling and ordinary file metadata are
 * intentionally outside this HTTP status counter. */
type SegmentValidator = (value: string) => boolean;
const uuid: SegmentValidator = (value) =>
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
const hex64: SegmentValidator = (value) => /^[0-9a-f]{64}$/.test(value);
const hex32: SegmentValidator = (value) => /^[0-9a-f]{32}$/.test(value);
const fileId: SegmentValidator = (value) =>
  /^[1-9][0-9]{0,9}$/.test(value) && Number(value) <= 2147483647;
const publicToken: SegmentValidator = (value) =>
  /^[A-Za-z0-9-]{1,128}$/.test(value);
type RouteSpec = readonly [
  method: "GET" | "POST",
  template: string,
  parameters?: Readonly<Record<string, SegmentValidator>>,
];

const routes: readonly RouteSpec[] = [
  ["POST", "/uploads/session"],
  ["POST", "/uploads/version-session"],
  ["POST", "/uploads/session/:uploadId/chunk", { uploadId: uuid }],
  ["POST", "/uploads/session/:uploadId/complete", { uploadId: uuid }],
  ["POST", "/sharing/public/:token/uploads/session", { token: publicToken }],
  [
    "POST",
    "/sharing/public/:token/uploads/session/:uploadId/chunk",
    { token: publicToken, uploadId: uuid },
  ],
  [
    "POST",
    "/sharing/public/:token/uploads/session/:uploadId/complete",
    { token: publicToken, uploadId: uuid },
  ],
  [
    "POST",
    "/external-libraries/:id/folders/:folder/upload",
    { id: uuid, folder: hex64 },
  ],
  [
    "POST",
    "/external-libraries/:id/folders/:folder/nfs-append",
    { id: uuid, folder: hex64 },
  ],
  ["POST", "/external-libraries/:id/manage/replace", { id: uuid }],
  ["POST", "/external-libraries/:id/manage/captures/:operationId/chunk", { id: uuid, operationId: uuid }],
  ["POST", "/external-library-guest/:token/upload", { token: hex64 }],
  [
    "POST",
    "/external-library-downloads/:id/:file/prepare",
    { id: uuid, file: hex64 },
  ],
  ["POST", "/sharing/public/:token/download", { token: publicToken }],
  ["POST", "/native-downloads/:id/prepare", { id: fileId }],
  ["POST", "/files/download-archives/prepare"],
  ["GET", "/external-library-downloads/:ticket", { ticket: hex32 }],
  [
    "GET",
    "/external-library-guest/:token/files/:file",
    { token: hex64, file: hex64 },
  ],
  ["GET", "/files/:id/download", { id: fileId }],
  ["GET", "/native-downloads/:id", { id: fileId }],
  ["GET", "/native-download-archives/:id", { id: hex32 }],
];

const prefix = "/api/v1";
const allowedTemplates = new Set(
  routes.map(([method, template]) => method + " " + template),
);
const preparedRoutes = routes.map(([method, template, parameters]) => ({
  method,
  template,
  parameters,
  segments: template.slice(1).split("/"),
}));

export function isStorageTransferRoute(method: string, route: string): boolean {
  const template = route.startsWith(prefix + "/")
    ? route.slice(prefix.length)
    : route;
  return allowedTemplates.has(method + " " + template);
}

/** Pre-routing rejection fallback: recognize only canonical bounded transfer
 * path shapes for the actual method. It returns a static template, never URL
 * segments. Call only when no Express route matched; this is observability,
 * not authorization or a route/body admission decision. */
export function earlyStorageTransferRoute(
  method: string,
  originalUrl: string,
): string | undefined {
  if (
    (method !== "GET" && method !== "POST") ||
    typeof originalUrl !== "string"
  )
    return undefined;
  const query = originalUrl.indexOf("?");
  const length = query === -1 ? originalUrl.length : query;
  if (length > 256 || !originalUrl.startsWith(prefix + "/")) return undefined;
  const path = originalUrl.slice(prefix.length + 1, length);
  const segments = (path.endsWith("/") ? path.slice(0, -1) : path).split("/");
  for (const route of preparedRoutes) {
    if (method !== route.method || segments.length !== route.segments.length)
      continue;
    if (
      route.segments.every((segment, i) =>
        segment.startsWith(":")
          ? Boolean(route.parameters?.[segment.slice(1)]?.(segments[i]))
          : segment.toLowerCase() === segments[i].toLowerCase(),
      )
    )
      return route.template;
  }
  return undefined;
}
