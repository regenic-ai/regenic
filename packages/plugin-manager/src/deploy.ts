import { timingSafeEqual } from "node:crypto";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const PROXY_HEADERS = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-real-ip"];

export type DeploymentMode = "local" | "server";

export class DeploymentError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "DeploymentError";
  }
}

export function deploymentMode(env: NodeJS.ProcessEnv, listenHost: string | undefined): DeploymentMode {
  const configured = env.REGENIC_KERNEL_MODE?.trim();
  const loopback = !listenHost || isLoopbackHost(listenHost);
  if (configured === "local") {
    if (!loopback) {
      throw new DeploymentError(
        "local_bind",
        "REGENIC_KERNEL_MODE=local cannot listen on a non-loopback address",
      );
    }
    return "local";
  }
  if (configured === "server") {
    return "server";
  }
  return loopback ? "local" : "server";
}

export function pluginAccessError(
  mode: DeploymentMode,
  headers: Record<string, string | string[] | undefined>,
  hostHeader: string | undefined,
): { status: 403; message: string } | null {
  const message = localRequestRejection(mode, headers, hostHeader);
  return message ? { status: 403, message } : null;
}

export const APP_PLUGIN_LOCAL_ONLY =
  "应用插件只能安装在本机内核上。远程内核没有应用宿主，装上之后也无法打开页面。";

/** App plugins run in the local kernel App Host; a server kernel has no host and would never start the page. */
export function appPluginInstallError(
  kind: string,
  mode: DeploymentMode,
): { code: "app_plugin_local_only"; message: string } | null {
  if (kind === "app" && mode === "server") {
    return { code: "app_plugin_local_only", message: APP_PLUGIN_LOCAL_ONLY };
  }
  return null;
}

/**
 * package: the kernel downloads and stores the plugin (market install, enable,
 * uninstall, rollback). The personal key is the owner, including from a remote desktop.
 * machine: the caller names a directory on the core computer. A remote desktop
 * cannot see those paths, so only a loopback CLI token or a local kernel may do it.
 * Whether an app package can run is a separate check (`appPluginInstallError`).
 */
export type PluginWriteScope = "package" | "machine";

/** Defaults to `machine`, the stricter scope, so a new write is not remotely writable by accident. */
export function authorizePluginWrite(
  mode: DeploymentMode,
  credential: "personal" | "cli" | "none",
  remote: boolean,
  scope: PluginWriteScope = "machine",
): boolean {
  if (credential === "cli") {
    return !remote;
  }
  if (mode === "local" && credential === "personal") {
    return true;
  }
  return scope === "package" && credential === "personal";
}

export function pluginWriteDeniedMessage(
  scope: PluginWriteScope,
  credential: "personal" | "cli" | "none",
): string {
  if (credential === "cli") {
    return "命令行令牌只能在核心本机使用。";
  }
  if (scope === "machine") {
    return "这个操作要用核心那台电脑上的文件夹，请在那台电脑上执行。";
  }
  return "个人密钥不能修改服务器上的插件。请在服务器本机使用命令行。";
}

/** A presented token is the CLI credential only when it matches `.cli-token`. */
export function cliCredential(
  presented: string,
  expected: string | null,
): "personal" | "cli" | "none" {
  const token = presented.trim();
  if (!token) {
    return "personal";
  }
  if (!expected) {
    return "none";
  }
  const left = Buffer.from(token);
  const right = Buffer.from(expected);
  if (left.length === 0 || left.length !== right.length) {
    return "none";
  }
  return timingSafeEqual(left, right) ? "cli" : "none";
}

export function hasProxyHeaders(
  headers: Record<string, string | string[] | undefined>,
): boolean {
  for (const name of PROXY_HEADERS) {
    const value = headers[name] ?? headers[name.toLowerCase()];
    if (value !== undefined && String(value).trim() !== "") {
      return true;
    }
  }
  return false;
}

/** Socket peer, not the Host header. Proxy headers make a loopback peer remote. */
export function pluginWriteIsRemote(
  peerAddress: string | undefined,
  headers: Record<string, string | string[] | undefined>,
): boolean {
  return !isLoopbackAddress(peerAddress) || hasProxyHeaders(headers);
}

export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) {
    return false;
  }
  let value = address.trim().toLowerCase();
  if (value.startsWith("::ffff:")) {
    value = value.slice("::ffff:".length);
  }
  return value === "127.0.0.1" || value === "::1";
}

export function localRequestRejection(
  mode: DeploymentMode,
  headers: Record<string, string | string[] | undefined>,
  hostHeader: string | undefined,
): string | null {
  if (mode !== "local") {
    return null;
  }
  if (hasProxyHeaders(headers)) {
    return "这台内核经过了代理，请设置 REGENIC_KERNEL_MODE=server";
  }
  if (hostHeader && !isLoopbackHost(hostHeader)) {
    return "这台内核经过了代理，请设置 REGENIC_KERNEL_MODE=server";
  }
  return null;
}

export function isLoopbackHost(host: string): boolean {
  const trimmed = host.trim().toLowerCase();
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end > 1 && LOOPBACK_HOSTS.has(trimmed.slice(1, end));
  }
  const name = trimmed.split(":")[0] ?? trimmed;
  return LOOPBACK_HOSTS.has(name);
}
