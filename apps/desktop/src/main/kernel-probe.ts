import http from "node:http";
import https from "node:https";
import type { IncomingMessage } from "node:http";
import { bootingProgress, type KernelBooting, type KernelProbe } from "../shared/kernel-ready.ts";
import { kernelOriginIsLoopback } from "./kernel-connect.ts";
import { PERSONAL_API_KEY_HEADER } from "./personal-api-key.ts";

const DEFAULT_PROBE_TIMEOUT_MS = 1_500;
const MAX_PROBE_JSON_BYTES = 2 * 1024 * 1024;

export async function probeKernelAuthority(
  origin: string,
  driver: "sqlite" | "postgres",
): Promise<KernelProbe | KernelBooting> {
  try {
    const body = await getJson<{ mode?: string; status?: string; authority?: string; sqlite?: string; postgres?: string }>(
      origin, "/health", DEFAULT_PROBE_TIMEOUT_MS,
    );
    const booting = bootingProgress(body);
    if (booting) return booting;
    return body.mode === "personal" && body.authority === `authority-${driver}` && body[driver] === "up"
      ? "personal" : "other";
  } catch {
    return "none";
  }
}
export async function probeKernelMode(
  origin: string,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
): Promise<KernelProbe | KernelBooting> {
  try {
    const body = await getHealth(origin, timeoutMs);
    return bootingProgress(body) ?? (body.mode === "personal" ? "personal" : "other");
  } catch {
    return "none";
  }
}

export async function probeKernelSqlite(
  origin: string,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  try {
    const body = await getJson<{ authority?: string; sqlite?: string }>(
      origin, "/health", timeoutMs,
    );
    return body.authority === "authority-sqlite" && body.sqlite === "up";
  } catch {
    return false;
  }
}

/** `none` means the kernel does not host app plugins, so the desktop can. */
export async function probeKernelAppHost(
  origin: string,
  key: string | null,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
): Promise<"kernel" | "none" | null> {
  if (!key && !kernelOriginIsLoopback(origin)) return null;
  try {
    const body = await getJson<{ host?: string }>(
      origin,
      "/v1/me/extensions",
      timeoutMs,
      key ? { [PERSONAL_API_KEY_HEADER]: key } : undefined,
    );
    return body.host === "kernel" || body.host === "none" ? body.host : null;
  } catch {
    return null;
  }
}

export async function probeKernelDatabase(
  origin: string,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
): Promise<string | null> {
  try {
    const body = await getJson<{ database_path?: unknown }>(
      origin,
      "/v1/me/engine?detail=0",
      timeoutMs,
    );
    return typeof body.database_path === "string" && body.database_path.trim()
      ? body.database_path
      : null;
  } catch {
    return null;
  }
}

function getHealth(
  origin: string,
  timeoutMs: number,
): Promise<{ mode?: string; status?: string; phase?: unknown; plugin?: unknown; progress?: unknown }> {
  return getJson(origin, "/health", timeoutMs);
}

function getJson<T>(
  origin: string,
  path: string,
  timeoutMs: number,
  headers?: Record<string, string>,
): Promise<T> {
  const url = new URL(path, origin);
  const transport = url.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const req = transport.request(
      {
        hostname: url.hostname,
        port: url.port || (url.protocol === "https:" ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: "GET",
        timeout: timeoutMs,
        family: url.hostname === "127.0.0.1" ? 4 : undefined,
        headers,
      },
      (response: IncomingMessage) => {
        const chunks: Buffer[] = [];
        let total = 0;
        let overflow = false;
        response.on("data", (chunk: Buffer | string) => {
          if (overflow) return;
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buffer.byteLength;
          if (total > MAX_PROBE_JSON_BYTES) {
            overflow = true;
            response.destroy();
            req.destroy();
            reject(new Error(`probe ${path} exceeded the size limit`));
            return;
          }
          chunks.push(buffer);
        });
        response.on("end", () => {
          if (overflow) return;
          if ((response.statusCode ?? 500) >= 400) {
            reject(new Error(`probe ${path} failed (${response.statusCode})`));
            return;
          }
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as T);
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error("timeout"));
    });
    req.on("error", reject);
    req.end();
  });
}
