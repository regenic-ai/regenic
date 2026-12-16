import { managedAppDirectoriesSync } from "@regenic/plugin-manager";
import { forwardExtensionRequest } from "@regenic/plugin-manager/access";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { basename, join } from "node:path";
import type { BrowserWindow } from "electron";
import { extensionPageNav, type ExtensionPageNav } from "../shared/extension-nav.ts";
import type { ExtensionPage, ExtensionPageTheme } from "./extension-page.ts";
import { extensionLoopbackUrl, extensionProtocolSupported } from "./extension-protocol.ts";

export interface ExtensionPageView {
  id: string;
  extensionId: string;
  label: string;
  path: string;
}

export interface ExtensionStatus {
  id: string;
  name: string;
  status: "starting" | "ready" | "unavailable";
  reason?: string;
  pages: ExtensionPageNav[];
  /** Installed through the plugin manager. Uninstall it there; settings must not delete its data. */
  managed?: boolean;
}

interface Manifest {
  id: string;
  name: string;
  protocol: string;
  start: { command: string; args?: string[] };
  subscribe?: string[];
  pages?: Array<{ id: string; nav_label: string; nav_labels?: unknown; path: string }>;
  summaries?: Array<{ slot: string; path: string }>;
}

interface RunningExtension {
  manifest: Manifest;
  directory: string;
  /** Port the page opens. A remote kernel uses a local relay, not the server's app port. */
  port: number;
  /** Port reported by the kernel. Equal to `port` when this desktop spawned the process. */
  upstreamPort: number;
  relay: Server | null;
  token: string;
  pageSecret: string;
  dataDir: string;
  child: ChildProcess | null;
  status: ExtensionStatus["status"];
  reason?: string;
  failures: number;
  page: ExtensionPage | null;
  partition: string;
  managed: boolean;
}

export interface ExtensionHostDeps {
  getWindow: () => BrowserWindow | null;
  getOrigin: () => string;
  getPersonalKey: () => string | null;
  getDataRoot: () => string;
  getPluginDir: () => string;
  getLocale: () => "en" | "zh";
  nodeBinary: () => string;
  localKernel: () => boolean;
}

const extensions = new Map<string, RunningExtension>();
let deps: ExtensionHostDeps | null = null;
let removed = new Set<string>();
let duplicates: ExtensionStatus[] = [];
let kernelUp = false;
let kernelHostsApps = false;
let registration: Promise<void> = Promise.resolve();

export function installExtensionHost(next: ExtensionHostDeps): void {
  deps = next;
}

export async function noteKernelReady(): Promise<void> {
  if (!deps) return;
  kernelUp = true;
  const run = registration.then(async () => {
    if (!kernelUp) return;
    if (await adoptKernelApps()) return;
    if (!deps?.localKernel()) return;
    loadRemoved();
    await discover();
    if (!kernelUp) return;
    await attachAll();
  });
  registration = run.then(() => undefined, () => undefined);
  await run;
}

export function noteKernelLost(): void {
  kernelUp = false;
  kernelHostsApps = false;
}

export async function stopExtensionHost(): Promise<void> {
  kernelUp = false;
  kernelHostsApps = false;
  await Promise.all([...extensions.values()].map((extension) => retire(extension, false)));
  extensions.clear();
  publish();
}

export function listExtensions(): ExtensionStatus[] {
  return [...extensions.values()].map(statusOf).concat(duplicates);
}

/** Loopback URL the sidebar would open for this page, or null if the plugin is not ready. */
export function extensionPageUrl(extensionId: string, pageId: string, query?: string): string | null {
  const extension = extensions.get(extensionId);
  const page = extension?.manifest.pages?.find((item) => item.id === pageId);
  if (!extension || !page || extension.status !== "ready") return null;
  return extensionLoopbackUrl(extension.port, page.path, query);
}

export async function showExtension(extensionId: string, pageId: string, query?: string): Promise<void> {
  const extension = extensions.get(extensionId);
  const window = deps?.getWindow();
  const pageUrl = extensionPageUrl(extensionId, pageId, query);
  if (!extension || !window || extension.status !== "ready" || !pageUrl) return;
  if (!extension.page) {
    const { ExtensionPage } = await import("./extension-page.ts");
    extension.page = new ExtensionPage(extension.partition, extension.port, extension.pageSecret);
  }
  await extension.page.show(window, pageUrl, extensionTheme());
}

export function publishExtensionTheme(): void {
  const theme = extensionTheme();
  for (const extension of extensions.values()) extension.page?.publishTheme(theme);
}

export function setExtensionBounds(bounds: { x: number; y: number; width: number; height: number }): void {
  for (const extension of extensions.values()) extension.page?.setBounds(bounds);
}

export function hideExtension(): void {
  const window = deps?.getWindow() ?? null;
  for (const extension of extensions.values()) extension.page?.unmount(window);
}

export async function extensionSummary(recipeId: string): Promise<{
  extension_id: string;
  items: Array<{ label: string; value: string; hint?: string }>;
  page?: { page_id: string; query?: string };
} | null> {
  const extension = [...extensions.values()].find((item) =>
    item.manifest.summaries?.some((summary) => summary.slot === "recipe") && item.status === "ready",
  );
  const summary = extension?.manifest.summaries?.find((item) => item.slot === "recipe");
  if (!extension || !summary) return null;
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const url = extensionLoopbackUrl(
    extension.port,
    summary.path,
    new URLSearchParams({ recipe_id: recipeId, timezone }).toString(),
  );
  if (!url) return null;
  const response = await forwardExtensionRequest(url, {
    pluginId: extension.manifest.id,
    targetPluginId: extension.manifest.id,
    extensionProtocol: extension.manifest.protocol,
    pageSecret: extension.pageSecret,
    signal: AbortSignal.timeout(2000),
  }).catch(() => null);
  if (!response || response.status !== 200) return null;
  const body = JSON.parse(response.body) as {
    items: Array<{ label: string; value: string; hint?: string }>;
    page?: { page_id: string; query?: string };
  };
  return { ...body, extension_id: extension.manifest.id };
}

export async function removeExtension(id: string): Promise<void> {
  if (id.startsWith("duplicate:")) {
    duplicates = duplicates.filter((item) => item.id !== id);
    publish();
    return;
  }
  const extension = extensions.get(id);
  if (extension?.managed) return;
  if (extension) {
    await retire(extension, true);
    extensions.delete(id);
  }
  removed.add(id);
  saveRemoved();
  publish();
}

/** Pick up app plugins installed, enabled, disabled, or removed through the plugin manager. */
export async function syncManagedExtensions(): Promise<void> {
  if (!kernelUp || !deps) return;
  if (!deps.localKernel()) {
    const run = registration.then(async () => {
      if (!kernelUp) return;
      await adoptKernelApps();
    });
    registration = run.then(() => undefined, () => undefined);
    await run;
    return;
  }
  const run = registration.then(async () => {
    if (!kernelUp) return;
    if (await adoptKernelApps()) return;
    if (kernelHostsApps) return;
    const wanted = new Set(managedAppDirectoriesSync(deps!.getPluginDir()).map((item) => item.directory));
    for (const [id, extension] of extensions) {
      if (!extension.managed || wanted.has(extension.directory)) continue;
      await retire(extension, false);
      extensions.delete(id);
    }
    await discover();
    if (!kernelUp) return;
    await attachAll();
  });
  registration = run.then(() => undefined, () => undefined);
  await run;
}

type KernelApp = {
  id: string;
  name: string;
  status: ExtensionStatus["status"];
  reason?: string;
  protocol: string;
  port: number;
  page_secret: string;
  directory: string;
  managed: boolean;
  subscribe: string[];
  pages?: Manifest["pages"];
  summaries?: Manifest["summaries"];
};

async function readKernelApps(): Promise<{ host?: string; settled?: boolean; apps?: KernelApp[] } | null> {
  const key = deps?.getPersonalKey();
  if (!deps || !key) return null;
  const response = await fetch(`${deps.getOrigin()}/v1/me/extensions`, {
    headers: { "x-regenic-personal-key": key },
  }).catch(() => null);
  if (!response?.ok) return null;
  return await response.json() as { host?: string; settled?: boolean; apps?: KernelApp[] };
}

async function adoptKernelApps(): Promise<boolean> {
  let body = await readKernelApps();
  if (!body) return !deps?.localKernel();
  if (body.host !== "kernel") {
    if (!deps?.localKernel() && kernelHostsApps) await dropHostedApps();
    return false;
  }
  kernelHostsApps = true;
  await applyKernelApps(body.apps ?? []);
  const deadline = Date.now() + 8_000;
  while (
    kernelUp
    && kernelHostsApps
    && (body.settled === false || (body.apps ?? []).some((item) => item.status === "starting"))
    && Date.now() < deadline
  ) {
    await delay(150);
    body = await readKernelApps();
    if (body?.host !== "kernel") break;
    await applyKernelApps(body.apps ?? []);
  }
  return true;
}

async function dropHostedApps(): Promise<void> {
  kernelHostsApps = false;
  for (const extension of [...extensions.values()]) {
    await retire(extension, false);
  }
  extensions.clear();
  publish();
}

async function applyKernelApps(apps: KernelApp[]): Promise<void> {
  const remote = deps?.localKernel() === false;
  const seen = new Set<string>();
  for (const app of apps) {
    seen.add(app.id);
    const existing = extensions.get(app.id);
    const same = existing
      && existing.upstreamPort === app.port
      && existing.pageSecret === app.page_secret
      && existing.directory === app.directory
      && (remote ? existing.relay !== null || app.port <= 0 : existing.relay === null);
    if (same && existing) {
      existing.status = app.status;
      existing.reason = app.reason;
      existing.manifest = {
        id: app.id,
        name: app.name,
        protocol: app.protocol,
        start: existing.manifest.start,
        subscribe: app.subscribe,
        pages: app.pages,
        summaries: app.summaries,
      };
      continue;
    }
    if (existing) await retire(existing, false);
    const relay = remote && app.port > 0 ? await openPageRelay(app.id) : null;
    extensions.set(app.id, {
      manifest: {
        id: app.id,
        name: app.name,
        protocol: app.protocol,
        start: { command: "node" },
        subscribe: app.subscribe,
        pages: app.pages,
        summaries: app.summaries,
      },
      directory: app.directory,
      port: relay?.port ?? app.port,
      upstreamPort: app.port,
      relay: relay?.server ?? null,
      token: "",
      pageSecret: app.page_secret,
      dataDir: "",
      child: null,
      status: app.status,
      reason: app.reason,
      failures: 0,
      page: existing?.page ?? null,
      partition: `extension-${app.id}`,
      managed: app.managed,
    });
  }
  for (const [id, extension] of extensions) {
    if (seen.has(id)) continue;
    await retire(extension, false);
    extensions.delete(id);
  }
  publish();
}

async function discover(): Promise<void> {
  duplicates = [];
  const candidates: Array<{ directory: string; managed: boolean }> = [];
  const root = process.env.REGENIC_EXTENSION_DIR;
  if (root && existsSync(root)) {
    const { readdirSync } = await import("node:fs");
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (entry.isDirectory()) candidates.push({ directory: join(root, entry.name), managed: false });
    }
  }
  for (const app of managedAppDirectoriesSync(deps!.getPluginDir())) {
    candidates.push({ directory: app.directory, managed: true });
  }
  for (const { directory, managed } of candidates) {
    const manifestPath = join(directory, "regenic-extension.json");
    if (!existsSync(manifestPath)) continue;
    let manifest: Manifest;
    try {
      manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Manifest;
    } catch {
      continue;
    }
    if (!manifest.id || !manifest.start?.command || (!managed && removed.has(manifest.id))) continue;
    if (extensions.get(manifest.id)?.directory === directory) continue;
    if (!extensionProtocolSupported(manifest.protocol)) {
      extensions.set(manifest.id, failed(manifest, directory, "extension.reason.protocol", managed));
      continue;
    }
    if (!manifest.name || !Array.isArray(manifest.subscribe) || manifest.subscribe.length === 0) {
      extensions.set(manifest.id, failed(manifest, directory, "extension.reason.manifest", managed));
      continue;
    }
    if (extensions.has(manifest.id)) {
      const existing = extensions.get(manifest.id);
      if (existing && existing.directory !== directory) noteDuplicate(manifest);
      continue;
    }
    const port = await freePort();
    const dataDir = join(deps!.getDataRoot(), "extensions", manifest.id);
    mkdirSync(dataDir, { recursive: true });
    extensions.set(manifest.id, {
      manifest,
      directory,
      port,
      upstreamPort: port,
      relay: null,
      token: randomBytes(32).toString("base64url"),
      pageSecret: randomBytes(32).toString("base64url"),
      dataDir,
      child: null,
      status: "starting",
      failures: 0,
      page: null,
      partition: `extension-${manifest.id}`,
      managed,
    });
  }
}

function startProcess(extension: RunningExtension): void {
  const command = extension.manifest.start.command === "node"
    ? deps!.nodeBinary()
    : extension.manifest.start.command;
  const child = spawn(command, extension.manifest.start.args ?? [], {
    cwd: extension.directory,
    env: {
      ...process.env,
      REGENIC_EXTENSION_ID: extension.manifest.id,
      REGENIC_API_ORIGIN: deps!.getOrigin(),
      REGENIC_EXTENSION_TOKEN: extension.token,
      REGENIC_EXTENSION_PAGE_SECRET: extension.pageSecret,
      PORT: String(extension.port),
      REGENIC_EXTENSION_DATA_DIR: extension.dataDir,
    },
    stdio: "ignore",
  });
  extension.child = child;
  extension.status = "starting";
  extension.reason = undefined;
  publish();
  child.on("error", (error: NodeJS.ErrnoException) => {
    if (extension.child === child) extension.child = null;
    if (error.code === "ESRCH") return;
    extension.status = "unavailable";
    extension.reason = "extension.reason.spawn";
    publish();
  });
  child.on("exit", () => {
    if (extension.child === child) extension.child = null;
    if (!extensions.has(extension.manifest.id) || !kernelUp || extension.status === "unavailable") {
      publish();
      return;
    }
    extension.failures += 1;
    if (extension.failures >= 5) {
      extension.status = "unavailable";
      extension.reason ??= "extension.reason.restart";
      publish();
      return;
    }
    const delay = Math.min(30_000, 1000 * 2 ** (extension.failures - 1));
    setTimeout(() => {
      if (
        extensions.get(extension.manifest.id) === extension
        && kernelUp
        && !extension.child
        && extension.status !== "unavailable"
      ) startProcess(extension);
    }, delay);
  });
  void waitUntilHealthy(extension);
}

async function waitUntilHealthy(extension: RunningExtension): Promise<void> {
  const child = extension.child;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (extension.child !== child || child == null) return;
    const response = await forwardExtensionRequest(`http://127.0.0.1:${extension.port}/health`, {
      pluginId: extension.manifest.id,
      targetPluginId: extension.manifest.id,
      extensionProtocol: extension.manifest.protocol,
      pageSecret: extension.pageSecret,
    }).catch(() => null);
    if (response?.status === 200) {
      extension.status = "ready";
      extension.failures = 0;
      publish();
      return;
    }
    await delay(250);
  }
  if (child == null || extension.child !== child) return;
  extension.reason = "extension.reason.health";
  child.kill();
}

async function register(extension: RunningExtension): Promise<boolean> {
  const key = deps?.getPersonalKey();
  if (!key) return false;
  const response = await fetch(`${deps!.getOrigin()}/v1/me/extensions/${encodeURIComponent(extension.manifest.id)}`, {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      "x-regenic-personal-key": key,
    },
    body: JSON.stringify({
      id: extension.manifest.id,
      subscribe: extension.manifest.subscribe ?? [],
      token: extension.token,
    }),
  }).catch(() => null);
  return Boolean(response?.ok);
}

async function attachAll(): Promise<void> {
  for (const extension of extensions.values()) {
    if (!kernelUp) {
      publish();
      return;
    }
    if (extension.port === 0) continue;
    if (!await register(extension)) {
      extension.status = "unavailable";
      extension.reason = "extension.reason.register";
      extension.child?.kill();
      continue;
    }
    if (extension.status === "unavailable" && extension.reason === "extension.reason.register") {
      extension.status = "starting";
      extension.reason = undefined;
    }
    if (!extension.child && extension.status !== "unavailable") startProcess(extension);
  }
  publish();
}

async function retire(extension: RunningExtension, deleteData: boolean): Promise<void> {
  extension.relay?.close();
  extension.relay = null;
  const key = deps?.getPersonalKey();
  if (key && !kernelHostsApps) {
    await fetch(`${deps!.getOrigin()}/v1/me/extensions/${encodeURIComponent(extension.manifest.id)}`, {
      method: "DELETE",
      headers: { "x-regenic-personal-key": key },
    }).catch(() => undefined);
  }
  if (!kernelHostsApps) {
    extension.child?.kill();
    extension.child = null;
  }
  extension.page?.dispose(deps?.getWindow() ?? null);
  extension.page = null;
  if (deleteData && extension.dataDir) rmSync(extension.dataDir, { recursive: true, force: true });
}

export async function openExtensionRecord(payload: { target?: string; record_id?: string }): Promise<void> {
  const window = deps?.getWindow();
  const key = deps?.getPersonalKey();
  if (!window || !key || !payload.target || !payload.record_id) return;
  const response = await fetch(
    `${deps!.getOrigin()}/v1/me/extensions/resolve?target=${encodeURIComponent(payload.target)}&record_id=${encodeURIComponent(payload.record_id)}`,
    { headers: { "x-regenic-personal-key": key } },
  ).catch(() => null);
  if (!response?.ok) {
    window.webContents.send("regenic:extension-open-failed");
    return;
  }
  const body = await response.json() as { thread_id?: string; event_id?: string; recipe_id?: string; run_id?: string };
  window.webContents.send("regenic:extension-open", { target: payload.target, ...body });
}

function publish(): void {
  deps?.getWindow()?.webContents.send("regenic:extensions", listExtensions());
}

function statusOf(extension: RunningExtension): ExtensionStatus {
  return {
    id: extension.manifest.id,
    name: extension.manifest.name,
    status: extension.status,
    reason: extension.reason,
    pages: navigationPages(extension.manifest.pages),
    managed: extension.managed,
  };
}

function navigationPages(pages: Manifest["pages"]): ExtensionPageNav[] {
  if (!Array.isArray(pages)) return [];
  return pages.flatMap((page) => {
    const nav = extensionPageNav(page);
    return nav ? [nav] : [];
  });
}

function failed(manifest: Manifest, directory: string, reason: string, managed: boolean): RunningExtension {
  return {
    managed,
    manifest,
    directory,
    port: 0,
    upstreamPort: 0,
    relay: null,
    token: "",
    pageSecret: "",
    dataDir: "",
    child: null,
    status: "unavailable",
    reason,
    failures: 0,
    page: null,
    partition: `extension-${manifest.id}`,
  };
}

const RELAY_DROP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
  "host",
  "x-regenic-page-secret",
  "x-regenic-personal-key",
  "x-regenic-plugin-token",
  "x-regenic-cli-token",
]);

function openPageRelay(extensionId: string): Promise<{ server: Server; port: number }> {
  const server = createServer((request, response) => {
    forwardRelay(extensionId, request, response);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({ server, port });
    });
  });
}

function forwardRelay(extensionId: string, request: IncomingMessage, response: ServerResponse): void {
  const origin = deps?.getOrigin();
  const key = deps?.getPersonalKey();
  const raw = request.url ?? "/";
  const queryAt = raw.indexOf("?");
  const pathname = queryAt === -1 ? raw : raw.slice(0, queryAt);
  const search = queryAt === -1 ? "" : raw.slice(queryAt + 1);
  if (!origin || !key || !pathname.startsWith("/") || pathname.startsWith("//") || pathname.includes("\\")) {
    response.writeHead(400);
    response.end();
    return;
  }
  let target: URL;
  try {
    target = new URL(origin);
  } catch {
    response.writeHead(502);
    response.end();
    return;
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    response.writeHead(502);
    response.end();
    return;
  }
  target.pathname = `/v1/me/extensions/${encodeURIComponent(extensionId)}/page${pathname}`;
  target.search = search;
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (value == null || RELAY_DROP.has(name.toLowerCase())) continue;
    headers[name] = Array.isArray(value) ? value.join(", ") : value;
  }
  headers["x-regenic-personal-key"] = key;
  const send = target.protocol === "https:" ? httpsRequest : httpRequest;
  const upstream = send(target, { method: request.method, headers }, (incoming) => {
    const responseHeaders = { ...incoming.headers };
    delete responseHeaders["transfer-encoding"];
    delete responseHeaders.connection;
    response.writeHead(incoming.statusCode ?? 502, responseHeaders);
    incoming.pipe(response);
  });
  upstream.on("error", () => {
    if (response.headersSent) {
      response.end();
      return;
    }
    response.writeHead(502);
    response.end();
  });
  request.pipe(upstream);
}

function extensionTheme(): ExtensionPageTheme {
  return { mode: "light", locale: deps?.getLocale() ?? "zh", font_scale: 1 };
}

function noteDuplicate(manifest: Manifest): void {
  const id = `duplicate:${manifest.id}`;
  if (duplicates.some((item) => item.id === id)) return;
  duplicates.push({
    id,
    name: manifest.name || manifest.id,
    status: "unavailable",
    reason: "extension.reason.duplicate",
    pages: [],
  });
}

function removedFile(): string {
  return join(deps!.getDataRoot(), "extensions", "removed.json");
}

function loadRemoved(): void {
  try {
    removed = new Set(JSON.parse(readFileSync(removedFile(), "utf8")) as string[]);
  } catch {
    removed = new Set();
  }
}

function saveRemoved(): void {
  mkdirSync(join(deps!.getDataRoot(), "extensions"), { recursive: true });
  writeFileSync(removedFile(), JSON.stringify([...removed]));
}

async function freePort(): Promise<number> {
  const net = await import("node:net");
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function extensionNodeBinary(): string {
  const npmBinary = process.env.npm_node_execpath;
  return process.env.NODE_BINARY ?? (npmBinary && /^node(?:\.exe)?$/i.test(basename(npmBinary)) ? npmBinary : "node");
}
