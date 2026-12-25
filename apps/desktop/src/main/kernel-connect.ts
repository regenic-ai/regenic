import http from "node:http";
import https from "node:https";
import type { IncomingMessage } from "node:http";
import { PERSONAL_API_KEY_HEADER } from "./personal-api-key.ts";
import {
  loadSavedPersonalApiKey,
  savePersonalApiKey,
} from "./kernel-settings.ts";

const LOOPBACK_APPLY_TIMEOUT_MS = 4_000;
const REMOTE_APPLY_TIMEOUT_MS = 15_000;
const ENGINE_PATH = "/v1/me/engine?detail=0";
const DESKTOP_ORIGIN = "null";

export interface KernelConnectSnapshot {
  mode?: string;
  connect?: {
    auth?: "none" | "shared-secret";
    key_source?: string;
    pairing?: {
      open?: boolean;
      code?: string;
      expires_at?: string;
      reason?:
        | "bootstrap"
        | "admin"
        | "paired"
        | "expired"
        | "disabled"
        | "env_key";
    };
  };
}

export interface CustomKernelConnection {
  origin: string;
  key: string | null;
  paired: boolean;
}

export interface ConnectCustomKernelOptions {
  settingsFile: string;
  pendingKey?: string | null;
  timeoutMs?: number;
}

type ProbeResult =
  | { kind: "ok" }
  | { kind: "timeout"; check: string }
  | { kind: "unauthorized" }
  | { kind: "unreachable" };

/** Kernel-hosted app pages bind to the kernel machine's loopback address. */
export function kernelOriginIsLoopback(origin: string): boolean {
  try {
    const host = new URL(origin).hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

/** Loopback Apply stays on the short budget. A remote kernel gets one longer budget. */
export function customKernelProbeBudget(origin: string): number {
  return kernelOriginIsLoopback(origin) ? LOOPBACK_APPLY_TIMEOUT_MS : REMOTE_APPLY_TIMEOUT_MS;
}

export async function connectCustomKernel(
  origin: string,
  options: ConnectCustomKernelOptions,
): Promise<CustomKernelConnection> {
  const timeoutMs = options.timeoutMs ?? customKernelProbeBudget(origin);
  const health = await fetchKernelHealth(origin, timeoutMs);
  if (health.mode !== "personal") {
    throw new Error(
      `Kernel at ${origin} is not personal. On that server set REGENIC_PERSONAL_API=1; /v1/me stays off when LISTEN_HOST is not loopback.`,
    );
  }

  const results: ProbeResult[] = [];
  const candidates = uniqueKeys([
    loadSavedPersonalApiKey(options.settingsFile, origin),
    options.pendingKey?.trim() || null,
    process.env.REGENIC_PERSONAL_API_KEY?.trim() || null,
  ]);
  for (const key of candidates) {
    const result = await probePersonalApi(origin, key, timeoutMs);
    if (result.kind === "ok") {
      savePersonalApiKey(options.settingsFile, origin, key);
      return { origin, key, paired: false };
    }
    results.push(result);
    if (result.kind === "timeout") break;
  }

  const answered = !results.some((result) => result.kind === "timeout");
  if (answered && health.connect?.auth !== "shared-secret") {
    const result = await probePersonalApi(origin, null, timeoutMs);
    if (result.kind === "ok") {
      return { origin, key: null, paired: false };
    }
    results.push(result);
  }

  const pairingCode = health.connect?.pairing?.open
    ? health.connect.pairing.code?.trim()
    : undefined;
  const stillAnswering = !results.some((result) => result.kind === "timeout");
  if (stillAnswering && pairingCode) {
    try {
      const key = await pairPersonalKernel(origin, pairingCode, timeoutMs);
      savePersonalApiKey(options.settingsFile, origin, key);
      const result = await probePersonalApi(origin, key, timeoutMs);
      if (result.kind === "ok") {
        return { origin, key, paired: true };
      }
      results.push(result);
    } catch (error) {
      if (isTimeout(error)) {
        results.push({ kind: "timeout", check: "/v1/me/connect/pair" });
      } else {
        throw error;
      }
    }
  }

  throw new Error(
    connectFailureMessage(health, candidates.length > 0, results, timeoutMs),
  );
}

export async function fetchKernelHealth(
  origin: string,
  timeoutMs = customKernelProbeBudget(origin),
): Promise<KernelConnectSnapshot> {
  try {
    return await withTimeoutRetry(() => getJson(origin, "/health", timeoutMs));
  } catch (error) {
    if (isTimeout(error)) throw new Error(didNotAnswer("/health", timeoutMs));
    throw error;
  }
}

function connectFailureMessage(
  health: KernelConnectSnapshot,
  triedSavedOrManual: boolean,
  results: ProbeResult[],
  timeoutMs: number,
): string {
  if (results.some((result) => result.kind === "unauthorized")) {
    return rejectedKeyMessage(health, triedSavedOrManual);
  }
  const timeouts = results.flatMap((result) =>
    result.kind === "timeout" ? [result.check] : [],
  );
  if (timeouts.length > 0) {
    const checks = [...new Set(timeouts)];
    return checks.length === 1
      ? didNotAnswer(checks[0], timeoutMs)
      : didNotAnswer(null, timeoutMs);
  }
  if (results.some((result) => result.kind === "unreachable")) {
    return "Could not reach this kernel. Apply again.";
  }
  return rejectedKeyMessage(health, triedSavedOrManual);
}

function rejectedKeyMessage(
  health: KernelConnectSnapshot,
  triedSavedOrManual: boolean,
): string {
  const reason = health.connect?.pairing?.reason;
  if (reason === "bootstrap") {
    return "Could not authenticate with the remote kernel during bootstrap pairing. Retry Apply, or paste the Personal API key from your deployment.";
  }
  if (reason === "paired" || reason === "expired") {
    return triedSavedOrManual
      ? "Saved Personal API key was rejected. Paste the current key from your deployment secret, or ask the server admin to set REGENIC_PERSONAL_PAIRING=1 temporarily."
      : "Bootstrap pairing has closed on that server. Paste its Personal API key below, set REGENIC_PERSONAL_API_KEY in your desktop environment, or ask the admin to reopen pairing.";
  }
  if (reason === "env_key" || reason === "disabled") {
    return triedSavedOrManual
      ? "Saved Personal API key was rejected. Paste the current key from REGENIC_PERSONAL_API_KEY on the server."
      : "That server requires a shared Personal API key. Paste it below or set REGENIC_PERSONAL_API_KEY in your desktop environment.";
  }
  return "Could not authenticate with the remote kernel. Check REGENIC_PERSONAL_API=1 on the server and provide a valid Personal API key.";
}

function didNotAnswer(check: string | null, timeoutMs: number): string {
  const seconds = timeoutMs / 1000;
  const shown = Number.isInteger(seconds) ? String(seconds) : String(seconds);
  const unit = seconds === 1 ? "second" : "seconds";
  const target = check ? `${check} ` : "";
  return `This kernel did not answer ${target}within ${shown} ${unit}. Apply again.`;
}

async function probePersonalApi(
  origin: string,
  key: string | null,
  timeoutMs: number,
): Promise<ProbeResult> {
  try {
    await withTimeoutRetry(() =>
      getJson(origin, ENGINE_PATH, timeoutMs, desktopHeaders(key)),
    );
    return { kind: "ok" };
  } catch (error) {
    if (isTimeout(error)) return { kind: "timeout", check: "/v1/me/engine" };
    const status = httpStatus(error);
    if (status === 401 || status === 403) return { kind: "unauthorized" };
    return { kind: "unreachable" };
  }
}

async function pairPersonalKernel(
  origin: string,
  code: string,
  timeoutMs: number,
): Promise<string> {
  const body = await withTimeoutRetry(() =>
    postJson<{ personal_api_key?: string }>(
      origin,
      "/v1/me/connect/pair",
      { code },
      timeoutMs,
    ),
  );
  const key = body.personal_api_key?.trim();
  if (!key) {
    throw new Error("Remote kernel did not return a Personal API key.");
  }
  return key;
}

async function withTimeoutRetry<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!isTimeout(error)) throw error;
  }
  return run();
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && error.message === "timeout";
}

function httpStatus(error: unknown): number {
  if (!(error instanceof Error)) return 0;
  const status = (error as Error & { statusCode?: number }).statusCode;
  return typeof status === "number" ? status : 0;
}

function httpStatusError(statusCode: number, label: string, path: string): Error {
  const error = new Error(`${label} ${path} failed (${statusCode})`) as Error & {
    statusCode: number;
  };
  error.statusCode = statusCode;
  return error;
}

function desktopHeaders(key: string | null): Record<string, string> {
  return {
    origin: DESKTOP_ORIGIN,
    ...(key ? { [PERSONAL_API_KEY_HEADER]: key } : {}),
  };
}

function uniqueKeys(keys: Array<string | null>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const key of keys) {
    const trimmed = key?.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function getJson<T>(
  origin: string,
  path: string,
  timeoutMs: number,
  headers: Record<string, string> = {},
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
        readBody(response, (statusCode, text) => {
          if (statusCode >= 400) {
            reject(httpStatusError(statusCode, "probe", path));
            return;
          }
          try {
            resolve(JSON.parse(text) as T);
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

function postJson<T>(
  origin: string,
  path: string,
  body: unknown,
  timeoutMs: number,
): Promise<T> {
  const url = new URL(path, origin);
  const transport = url.protocol === "https:" ? https : http;
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = transport.request(
      {
        hostname: url.hostname,
        port: url.port || (url.protocol === "https:" ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: "POST",
        timeout: timeoutMs,
        family: url.hostname === "127.0.0.1" ? 4 : undefined,
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
          origin: DESKTOP_ORIGIN,
        },
      },
      (response: IncomingMessage) => {
        readBody(response, (statusCode, text) => {
          if (statusCode >= 400) {
            reject(httpStatusError(statusCode, "pair", path));
            return;
          }
          try {
            resolve(JSON.parse(text) as T);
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
    req.write(payload);
    req.end();
  });
}

function readBody(
  response: IncomingMessage,
  done: (statusCode: number, text: string) => void,
): void {
  const chunks: Buffer[] = [];
  response.on("data", (chunk: Buffer | string) => {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  });
  response.on("end", () => {
    done(response.statusCode ?? 500, Buffer.concat(chunks).toString("utf8"));
  });
}
