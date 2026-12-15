import {
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
} from "node:http";

const HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
  "host",
]);

const DROPPED_REQUEST_HEADERS = new Set([
  "x-regenic-personal-key",
  "x-regenic-plugin-token",
  "x-regenic-page-secret",
  "x-regenic-cli-token",
]);

const PAGE_PATH = /^\/v1\/me\/extensions\/([^/]+)\/page(\/.*)?$/;

/** `/v1/me/extensions/:id/page...` → the app id and the path the app itself should see. */
export function readAppPageRequest(originalUrl: string): { id: string; suffix: string } | null {
  const queryAt = originalUrl.indexOf("?");
  const path = queryAt === -1 ? originalUrl : originalUrl.slice(0, queryAt);
  const query = queryAt === -1 ? "" : originalUrl.slice(queryAt);
  const match = PAGE_PATH.exec(path);
  if (!match) return null;
  let id = match[1] ?? "";
  try {
    id = decodeURIComponent(id);
  } catch {
    return null;
  }
  if (!id || id.includes("/") || id.includes("\\") || id.includes("\0")) return null;
  const rest = match[2] && match[2].length > 0 ? match[2] : "/";
  if (!rest.startsWith("/") || rest.startsWith("//") || rest.includes("\\") || rest.includes("\0")) return null;
  return { id, suffix: `${rest}${query}` };
}

/** A proxy target stays on this app's own loopback origin, including the page's query string. */
export function appProxyTarget(port: number, pathAndQuery: string): string | null {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  if (!pathAndQuery.startsWith("/") || pathAndQuery.startsWith("//") || pathAndQuery.includes("\\")) return null;
  let url: URL;
  try {
    url = new URL(pathAndQuery, `http://127.0.0.1:${port}`);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.port !== String(port)) return null;
  if (url.username || url.password) return null;
  return url.toString();
}

/**
 * Forward one page request to the app process. The personal key stays on the
 * kernel hop. The app receives the page secret the kernel gave it at start.
 * A redirect back to the app's loopback port becomes a relative path so the
 * desktop relay remains the page origin.
 */
export function forwardAppPage(input: {
  port: number;
  pageSecret: string;
  pathAndQuery: string;
  request: IncomingMessage;
  response: ServerResponse;
}): void {
  const target = appProxyTarget(input.port, input.pathAndQuery);
  if (!target || !input.pageSecret) {
    input.response.writeHead(400, { "content-type": "application/json" });
    input.response.end(JSON.stringify({
      error: { code: "invalid_app_page", message: "应用页面地址无效。" },
    }));
    return;
  }
  const headers = forwardedRequestHeaders(input.request.headers);
  headers["x-regenic-page-secret"] = input.pageSecret;
  headers.host = `127.0.0.1:${input.port}`;
  const upstream = httpRequest(target, { method: input.request.method, headers }, (incoming) => {
    const responseHeaders = rewriteAppHeaders(incoming.headers, input.port);
    input.response.writeHead(incoming.statusCode ?? 502, responseHeaders);
    incoming.pipe(input.response);
  });
  upstream.on("error", () => {
    if (input.response.headersSent) {
      input.response.end();
      return;
    }
    input.response.writeHead(502, { "content-type": "application/json" });
    input.response.end(JSON.stringify({
      error: { code: "app_page_unavailable", message: "应用页面暂时打不开。" },
    }));
  });
  input.request.pipe(upstream);
}

function forwardedRequestHeaders(source: IncomingHttpHeaders): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) {
    if (value == null) continue;
    const lower = name.toLowerCase();
    if (HOP_HEADERS.has(lower) || DROPPED_REQUEST_HEADERS.has(lower)) continue;
    headers[name] = Array.isArray(value) ? value.join(", ") : value;
  }
  return headers;
}

function rewriteAppHeaders(source: IncomingHttpHeaders, port: number): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = { ...source };
  delete headers["transfer-encoding"];
  delete headers.connection;
  const location = headers.location;
  if (typeof location === "string") {
    headers.location = relativeAppLocation(location, port);
  }
  return headers;
}

function relativeAppLocation(value: string, port: number): string {
  try {
    const url = new URL(value, `http://127.0.0.1:${port}`);
    if (url.protocol === "http:" && url.hostname === "127.0.0.1" && url.port === String(port)) {
      return `${url.pathname}${url.search}`;
    }
  } catch {
    return value;
  }
  return value;
}
