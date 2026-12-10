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

/** Local personal keys are the owner. Server writes need a loopback CLI token. */
export function authorizePluginWrite(
  mode: DeploymentMode,
  credential: "personal" | "cli" | "none",
  remote: boolean,
): boolean {
  if (credential === "cli") {
    return !remote;
  }
  return mode === "local" && credential === "personal";
}

export function localRequestRejection(
  mode: DeploymentMode,
  headers: Record<string, string | string[] | undefined>,
  hostHeader: string | undefined,
): string | null {
  if (mode !== "local") {
    return null;
  }
  for (const name of PROXY_HEADERS) {
    const value = headers[name] ?? headers[name.toLowerCase()];
    if (value !== undefined && String(value).trim() !== "") {
      return "这台内核经过了代理，请设置 REGENIC_KERNEL_MODE=server";
    }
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
