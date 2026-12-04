/** Protocol versions are `major` or `major.minor`. This desktop speaks major 1. */
export function extensionProtocolSupported(protocol: unknown): boolean {
  if (typeof protocol !== "string") return false;
  const match = /^(\d+)(?:\.\d+)?$/.exec(protocol.trim());
  return match?.[1] === "1";
}

/** A page or summary path may only resolve on the extension's own loopback origin. */
export function extensionLoopbackUrl(port: number, path: string, query?: string): string | null {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//") || path.includes("\\")) return null;
  let url: URL;
  try {
    url = new URL(path, `http://127.0.0.1:${port}`);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.port !== String(port)) return null;
  if (query) {
    for (const [key, value] of new URLSearchParams(query)) {
      if (key === "theme" || key === "locale") continue;
      url.searchParams.append(key, value);
    }
  }
  return url.toString();
}

/** A navigation or popup may stay only on this extension's loopback origin. */
export function extensionOriginAllowed(port: number, url: string): boolean {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return false;
  try {
    const target = new URL(url);
    return target.protocol === "http:" && target.hostname === "127.0.0.1" && target.port === String(port);
  } catch {
    return false;
  }
}

/** External links from an extension page open in the system browser. */
export function extensionBrowserLink(url: string): boolean {
  try {
    const target = new URL(url);
    return target.protocol === "http:" || target.protocol === "https:";
  } catch {
    return false;
  }
}
