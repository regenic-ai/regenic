import { All, Controller, Inject, Param, Req, Res, UseGuards } from "@nestjs/common";
import type { Request, Response } from "express";
import http from "node:http";
import { appLoopbackUrl, appProtocolSupported } from "@regenic/plugin-manager";
import { AppHostService } from "./app-host.service";
import { PersonalApiGuard } from "./personal-api.guard";

const HOP_BY_HOP = new Set([
  "connection",
  "host",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** Kernel credentials never reach the app; the proxy adds the page secret itself. */
const KERNEL_SECRETS = new Set([
  "x-regenic-live-key",
  "x-regenic-page-secret",
  "x-regenic-personal-key",
  "x-regenic-plugin-token",
  "x-regenic-user-assertion",
]);

const PAGE_PATH = /^\/v1\/me\/apps\/[^/?#]+\/page(\/[^?#]*)(\?[^#]*)?$/;

/**
 * Pages of kernel-hosted apps for desktops that are not on the kernel computer.
 * The app process keeps listening on kernel loopback; this route is its only way out.
 */
@Controller("v1/me/apps")
@UseGuards(PersonalApiGuard)
export class AppPageProxyController {
  constructor(@Inject(AppHostService) private readonly apps: AppHostService) {}

  @All(":id/page/*")
  proxy(@Param("id") id: string, @Req() req: Request, @Res() res: Response): void {
    const app = this.apps.app(id);
    if (!app) {
      res.status(404).json({ error: { code: "extension_unavailable", message: "This app is not hosted here" } });
      return;
    }
    if (app.status !== "ready" || app.port === 0) {
      res.status(503).json({ error: { code: "extension_not_ready", message: "This app is not ready yet" } });
      return;
    }
    const target = appPageTarget(req.originalUrl, app.port);
    if (!target) {
      res.status(404).json({ error: { code: "not_found", message: "Not Found" } });
      return;
    }
    forwardPage(req, res, target, appProtocolSupported(app.protocol) ? app.page_secret : null);
  }
}

/** Loopback URL for one proxied request, or null when the path would leave the app's origin. */
export function appPageTarget(originalUrl: string, port: number): string | null {
  const match = PAGE_PATH.exec(originalUrl);
  if (!match) return null;
  const url = appLoopbackUrl(port, match[1]);
  if (!url) return null;
  return `${url.split("?")[0]}${match[2] ?? ""}`;
}

/**
 * A redirect back onto the app's own loopback origin becomes an app-root path.
 * Paths stay app-root relative because desktops map `regenic-plugin://<id>/` onto this route.
 */
export function proxiedLocation(location: string, port: number): string {
  let url: URL;
  try {
    url = new URL(location);
  } catch {
    return location;
  }
  if (url.protocol === "http:" && url.hostname === "127.0.0.1" && url.port === String(port)) {
    return `${url.pathname}${url.search}${url.hash}`;
  }
  return location;
}

export function proxiedRequestHeaders(
  incoming: http.IncomingHttpHeaders,
  pageSecret: string | null,
): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(incoming)) {
    const lower = name.toLowerCase();
    if (value === undefined || HOP_BY_HOP.has(lower) || KERNEL_SECRETS.has(lower)) continue;
    headers[lower] = value;
  }
  if (pageSecret) headers["x-regenic-page-secret"] = pageSecret;
  return headers;
}

function forwardPage(req: Request, res: Response, target: string, pageSecret: string | null): void {
  const url = new URL(target);
  const port = Number(url.port);
  const headers = proxiedRequestHeaders(req.headers, pageSecret);
  const raw = (req as Request & { rawBody?: Buffer }).rawBody;
  const consumed = raw !== undefined || req.readableEnded || (req as Request & { _body?: boolean })._body === true;
  if (raw) headers["content-length"] = String(raw.length);
  else if (consumed && req.method !== "GET" && req.method !== "HEAD") headers["content-length"] = "0";

  const upstream = http.request(
    {
      hostname: "127.0.0.1",
      port,
      family: 4,
      method: req.method,
      path: `${url.pathname}${url.search}`,
      headers,
    },
    (answer) => {
      const out: http.OutgoingHttpHeaders = {};
      for (const [name, value] of Object.entries(answer.headers)) {
        const lower = name.toLowerCase();
        if (value === undefined || HOP_BY_HOP.has(lower)) continue;
        out[lower] = lower === "location" && typeof value === "string" ? proxiedLocation(value, port) : value;
      }
      if (String(answer.headers["content-type"] ?? "").startsWith("text/event-stream")) {
        out["x-accel-buffering"] = "no";
        out["cache-control"] ??= "no-cache";
      }
      res.writeHead(answer.statusCode ?? 502, out);
      res.flushHeaders();
      answer.pipe(res);
    },
  );
  upstream.on("error", () => {
    if (!res.headersSent) {
      res.status(502).json({ error: { code: "extension_unreachable", message: "This app did not answer" } });
    } else {
      res.destroy();
    }
  });
  res.on("close", () => upstream.destroy());

  if (raw) upstream.end(raw);
  else if (consumed) upstream.end();
  else req.pipe(upstream);
}
