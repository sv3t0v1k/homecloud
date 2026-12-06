// Внутренние метаданные предпросмотра не входят в контракт HTTP API.
const INTERNAL_PREVIEW_FIELDS = new Set([
  "contentGeneration",
  "contentSha256",
  "contentSize",
  "previewBinding",
  "previewVisibilityVersion",
]);

export function omitPreviewIdentity(
  key: string,
  value: unknown,
): unknown {
  return INTERNAL_PREVIEW_FIELDS.has(key) ? undefined : value;
}
