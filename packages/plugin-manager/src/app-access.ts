import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export type PluginRole = "owner" | "admin" | "member";

const PAGE_TOKEN_MS = 15 * 60 * 1000;

export function pluginPageOrigin(id: string): string {
  return `regenic-plugin://${encodeURIComponent(id)}`;
}

export function issuePageToken(now: number): { token: string; expires_at: number } {
  return { token: randomBytes(16).toString("hex"), expires_at: now + PAGE_TOKEN_MS };
}

export function pageTokenUsable(expiresAt: number, now: number): boolean {
  return now < expiresAt;
}

/** Members cannot write through a plugin page. Missing write permission is refused. */
export function authorizeAppWrite(input: {
  role: PluginRole;
  permissions: string[];
  pluginId: string;
  tokenPluginId: string;
}): { status: number; ok: boolean } {
  if (input.tokenPluginId !== input.pluginId) return { status: 401, ok: false };
  if (!input.permissions.includes("events:write")) return { status: 403, ok: false };
  if (input.role === "member") return { status: 403, ok: false };
  return { status: 200, ok: true };
}

export function permissionEnforcement(permission: string): "enforced" | "declared" {
  if (permission === "filesystem" || permission === "network:internet" || permission === "network:loopback" || permission === "process:exec") {
    return "declared";
  }
  return "enforced";
}

export function permissionEnforcementLabel(permission: string): string {
  return permissionEnforcement(permission) === "declared" ? "声明，未强制" : "已强制";
}

/** Protocol 1 plugins still receive the page secret the kernel gave them at start. */
export function proxyHeaders(input: {
  extensionProtocol: string | null;
  pageSecret: string | null;
  user: { id: string; role: PluginRole; pluginId: string };
  secret: string;
}): Record<string, string> {
  const headers: Record<string, string> = {
    "X-Regenic-User-Assertion": signAssertion(input.user, input.secret),
  };
  if (isProtocol1(input.extensionProtocol) && input.pageSecret) {
    headers["X-Regenic-Page-Secret"] = input.pageSecret;
  }
  return headers;
}

export function signAssertion(user: { id: string; role: PluginRole; pluginId: string }, secret: string): string {
  const body = `${user.id}.${user.role}.${user.pluginId}`;
  const mac = createHmac("sha256", secret).update(body).digest("base64url");
  return `${body}.${mac}`;
}

const HIDDEN_HEADERS = ["x-regenic-plugin-token", "x-regenic-page-secret", "x-regenic-personal-key"];

function isProtocol1(value: string | null | undefined): boolean {
  const match = /^(\d+)(?:\.\d+)?$/.exec(value?.trim() ?? "");
  return match?.[1] === "1";
}

/** The desktop extension host forwards through this gate before it calls the plugin. */
export async function forwardExtensionRequest(
  url: string,
  input: {
    method?: string;
    headers?: Record<string, string>;
    pluginId?: string;
    targetPluginId?: string;
    role?: PluginRole;
    permissions?: string[];
    tokenPluginId?: string;
    pageTokenExpiresAt?: number;
    now?: number;
    extensionProtocol?: string | null;
    pageSecret?: string | null;
    user?: { id: string; role: PluginRole; pluginId: string };
    assertionSecret?: string;
    signal?: AbortSignal;
  } = {},
): Promise<{ status: number; body: string }> {
  const headers = input.headers ?? {};
  if (input.targetPluginId && input.pluginId && input.targetPluginId !== input.pluginId) {
    return { status: 404, body: "" };
  }
  const pageToken = headers["x-regenic-page-token"];
  if (pageToken && (url.includes("/v1/me/plugins") || (input.tokenPluginId != null && input.tokenPluginId !== input.pluginId))) {
    return { status: 401, body: "" };
  }
  if (pageToken && input.pageTokenExpiresAt != null && !pageTokenUsable(input.pageTokenExpiresAt, input.now ?? Date.now())) {
    return { status: 401, body: "" };
  }
  const method = (input.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD" && input.role && input.pluginId) {
    const decision = authorizeAppWrite({
      role: input.role,
      permissions: input.permissions ?? [],
      pluginId: input.pluginId,
      tokenPluginId: input.tokenPluginId ?? input.pluginId,
    });
    if (!decision.ok) return { status: decision.status, body: "" };
  }
  const forwarded: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!HIDDEN_HEADERS.includes(key.toLowerCase())) forwarded[key] = value;
  }
  if (input.user && input.assertionSecret && input.pluginId) {
    Object.assign(forwarded, proxyHeaders({
      extensionProtocol: input.extensionProtocol ?? null,
      pageSecret: input.pageSecret ?? null,
      user: input.user,
      secret: input.assertionSecret,
    }));
  } else if (isProtocol1(input.extensionProtocol) && input.pageSecret) {
    forwarded["X-Regenic-Page-Secret"] = input.pageSecret;
  }
  const response = await fetch(url, { method, headers: forwarded, signal: input.signal });
  return { status: response.status, body: await response.text() };
}

export function verifyAssertion(value: string, secret: string): { id: string; role: PluginRole; pluginId: string } | null {
  const parts = value.split(".");
  if (parts.length !== 4) return null;
  const body = parts.slice(0, 3).join(".");
  const expected = createHmac("sha256", secret).update(body).digest("base64url");
  const given = Buffer.from(parts[3]);
  const actual = Buffer.from(expected);
  if (given.length !== actual.length || !timingSafeEqual(given, actual)) return null;
  const role = parts[1];
  if (role !== "owner" && role !== "admin" && role !== "member") return null;
  return { id: parts[0], role, pluginId: parts[2] };
}
