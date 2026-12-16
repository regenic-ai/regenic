import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { NestFactory, NestApplication } from "@nestjs/core";
import {
  isAllowedPersonalCorsOrigin,
  isLoopbackListenHost,
  isPersonalApiEnabled,
  loadEnv,
  type AppEnv,
} from "@regenic/config";
import { readAppPageRequest } from "@regenic/plugin-manager";
import { AppHostService } from "./app-host.service";
import { pluginApplyMiddleware } from "./plugin-apply-middleware";
import { PluginApplyRequestGate } from "./plugin-apply-request-gate";
import { AppModule } from "./app.module";
import { PersonalApiKeyService } from "./personal-api-key.service";
import { startPersonalBackgroundWork } from "./personal-background";

/** 8 attachments × 8 MiB × 4/3 base64, plus envelope. */
export const JSON_BODY_LIMIT = "96mb";

/**
 * Node's default keepAliveTimeout is 5s. Istio/Envoy pools idle upstream
 * connections longer than that, then reuses a socket Node already closed and
 * returns 503 "upstream connect error ... connection termination".
 */
export const HTTP_KEEP_ALIVE_TIMEOUT_MS = 65_000;
export const HTTP_HEADERS_TIMEOUT_MS = 66_000;

export async function createHttpApp(
  options: { logger?: false } = {},
): Promise<NestApplication> {
  const app = await NestFactory.create<NestApplication>(AppModule, {
    logger: options.logger,
    bodyParser: false,
  });
  // Before the body parser, so a page POST still has its raw stream to forward.
  app.use((
    req: IncomingMessage & { originalUrl?: string },
    res: ServerResponse,
    next: (error?: unknown) => void,
  ) => {
    const matched = readAppPageRequest(req.originalUrl ?? req.url ?? "");
    if (!matched) {
      next();
      return;
    }
    if (!allowAppPageProxy(app, req)) {
      const missing = !isPersonalApiEnabled();
      res.statusCode = missing ? 404 : 401;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(missing
        ? { error: { code: "not_found", message: "Not Found" } }
        : {
          error: {
            code: "personal_api_unauthorized",
            message: "Personal API browser authentication is required",
          },
        }));
      return;
    }
    try {
      app.get(AppHostService).proxyPage(matched.id, matched.suffix, req, res);
    } catch {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end();
      }
    }
  });
  app.useBodyParser("json", {
    limit: JSON_BODY_LIMIT,
    verify: (req: { rawBody?: Buffer }, _res: unknown, buf: Buffer) => {
      req.rawBody = buf;
    },
  });
  app.useBodyParser("urlencoded", { limit: JSON_BODY_LIMIT, extended: true });
  app.use(pluginApplyMiddleware(app.get(PluginApplyRequestGate)));
  return app;
}

function allowAppPageProxy(
  app: NestApplication,
  request: IncomingMessage,
): boolean {
  if (!isPersonalApiEnabled()) return false;
  const publicBind = !isLoopbackListenHost(loadEnv().LISTEN_HOST);
  const expected = app.get(PersonalApiKeyService).expectedKey()?.trim() ?? "";
  const provided = headerValue(request, "x-regenic-personal-key")?.trim() ?? "";
  if (expected && provided && sameSecret(expected, provided)) return true;
  if (!headerValue(request, "origin") && !publicBind) return true;
  return false;
}

function headerValue(request: IncomingMessage, name: string): string | undefined {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function sameSecret(expected: string, provided: string): boolean {
  const left = Buffer.from(expected);
  const right = Buffer.from(provided);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Personal API CORS is loopback and extension pages only — never third-party web pages. */
export function enablePersonalCors(
  app: NestApplication,
  env: AppEnv | NodeJS.ProcessEnv = process.env,
): void {
  if (!isPersonalApiEnabled(env)) {
    return;
  }
  app.enableCors({
    origin: (requestOrigin, callback) => {
      callback(
        null,
        !requestOrigin || isAllowedPersonalCorsOrigin(requestOrigin),
      );
    },
    allowedHeaders: [
      "content-type",
      "x-regenic-live-key",
      "x-regenic-personal-key",
    ],
    methods: ["GET", "HEAD", "PUT", "PATCH", "POST", "DELETE", "OPTIONS"],
  });
}

/** Bind the port first, then start connector/work ticks. */
export async function listenHttpApp(
  app: NestApplication,
  port: number,
  host: string,
): Promise<void> {
  await app.listen(port, host);
  const server = app.getHttpServer() as {
    keepAliveTimeout: number;
    headersTimeout: number;
  };
  server.keepAliveTimeout = HTTP_KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = HTTP_HEADERS_TIMEOUT_MS;
  startPersonalBackgroundWork(app);
}
