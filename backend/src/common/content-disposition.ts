export function attachmentContentDisposition(name: string): string {
  // Keep the ASCII fallback and provide the exact safe Unicode name through
  // RFC 5987. Legacy control characters never reach either header parameter.
  const downloadName = [...(name || "download")]
    .map((character) => {
      const code = character.codePointAt(0)!;
      return code < 32 ||
        (code >= 127 && code <= 159) ||
        (code >= 0xd800 && code <= 0xdfff)
        ? "_"
        : character;
    })
    .join("");
  const safeFileName = downloadName.replace(/[^\x20-\x7e]|["\\]/g, "_");
  const encodedFileName = encodeURIComponent(downloadName).replace(
    /['()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${safeFileName}"; filename*=UTF-8''${encodedFileName}`;
}
