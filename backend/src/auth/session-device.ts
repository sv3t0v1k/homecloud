/** Only bounded, coarse device/browser labels. Never retain the supplied UA. */
export function deviceLabel(userAgent: unknown): string | null {
  if (typeof userAgent !== 'string' || userAgent.length > 1024) return null;
  const platform = /iPhone|iPad|iPod/i.test(userAgent) ? 'iOS/iPadOS'
    : /Android/i.test(userAgent) ? 'Android'
    : /Windows/i.test(userAgent) ? 'Windows'
    : /Macintosh|Mac OS/i.test(userAgent) ? 'macOS'
    : /Linux/i.test(userAgent) ? 'Linux' : null;
  const browser = /Edg(?:A|iOS)?\//i.test(userAgent) ? 'Edge'
    : /OPR\/|Opera\//i.test(userAgent) ? 'Opera'
    : /Firefox\/|FxiOS\//i.test(userAgent) ? 'Firefox'
    : /Chrome\/|CriOS\//i.test(userAgent) ? 'Chrome'
    : /Safari\//i.test(userAgent) && /Version\//i.test(userAgent) ? 'Safari' : null;
  return [browser, platform].filter(Boolean).join(' · ') || null;
}
