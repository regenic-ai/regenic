import { managedAppDirectoriesSync, waitForAppHealth } from "@regenic/plugin-manager";
import { forwardExtensionRequest } from "@regenic/plugin-manager/access";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { BrowserWindow } from "electron";
import { extensionPageNav, type ExtensionPageNav } from "../shared/extension-nav.ts";
import type { ExtensionPage, ExtensionPageSource, ExtensionPageTheme } from "./extension-page.ts";
import { rememberOutgoing } from "./extension-outbox.ts";
import { extensionLoopbackUrl, extensionProtocolSupported, extensionSchemeUrl } from "./extension-protocol.ts";
import { kernelAppWatchAction, kernelAppsPending } from "./kernel-app-watch.ts";
import { fetchKernelPage, forwardKernelPage, type KernelPageTarget } from "./extension-proxy.ts";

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
  port: number;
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
  /** Set when a remote kernel hosts the app; its pages are reachable only through this proxy prefix. */
  pageProxy: string | null;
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

/** Open a ready extension page the way the sidebar does, with the page secret. */
export async function openExtensionPage(
  extensionId: string,
  pageId: string,
): Promise<{ status: number; body: string } | null> {
  const extension = extensions.get(extensionId);
  const url = extensionPageUrl(extensionId, pageId);
  if (!extension || !url) return null;
  const kernel = kernelPageTarget(extension);
  if (kernel) return fetchKernelPage(kernel, pagePath(url));
  return forwardExtensionRequest(url, {
    pluginId: extension.manifest.id,
    targetPluginId: extension.manifest.id,
    extensionProtocol: extension.manifest.protocol,
    pageSecret: extension.pageSecret,
  });
}

/** Loopback URL the sidebar would open for this page, or null if the plugin is not ready. */
export function extensionPageUrl(extensionId: string, pageId: string, query?: string): string | null {
  const extension = extensions.get(extensionId);
  const page = extension?.manifest.pages?.find((item) => item.id === pageId);
  if (!extension || !page || extension.status !== "ready") return null;
  if (extension.pageProxy) return extensionSchemeUrl(extension.manifest.id, page.path, query);
  return extensionLoopbackUrl(extension.port, page.path, query);
}

function kernelPageTarget(extension: RunningExtension): KernelPageTarget | null {
  if (!extension.pageProxy || !deps) return null;
  return {
    origin: deps.getOrigin(),
    pageProxy: extension.pageProxy,
    id: extension.manifest.id,
    key: deps.getPersonalKey(),
  };
}

function pagePath(url: string): string {
  const parsed = new URL(url);
  return `${parsed.pathname}${parsed.search}`;
}

function pageSource(extension: RunningExtension): ExtensionPageSource {
  if (!extension.pageProxy) {
    return { kind: "loopback", port: extension.port, pageSecret: extension.pageSecret };
  }
  return {
    kind: "kernel",
    id: extension.manifest.id,
    forward: (request) => {
      const target = kernelPageTarget(extension);
      return target ? forwardKernelPage(request, target) : Promise.resolve(new Response(null, { status: 503 }));
    },
  };
}

export async function showExtension(extensionId: string, pageId: string, query?: string): Promise<void> {
  const extension = extensions.get(extensionId);
  const window = deps?.getWindow();
  const pageUrl = extensionPageUrl(extensionId, pageId, query);
  if (!extension || !window || extension.status !== "ready" || !pageUrl) return;
  if (!extension.page) {
    const { ExtensionPage } = await import("./extension-page.ts");
    extension.page = new ExtensionPage(extension.partition, pageSource(extension));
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
  const query = new URLSearchParams({ recipe_id: recipeId, timezone }).toString();
  const kernel = kernelPageTarget(extension);
  const url = kernel
    ? extensionSchemeUrl(extension.manifest.id, summary.path, query)
    : extensionLoopbackUrl(extension.port, summary.path, query);
  if (!url) return null;
  const response = kernel
    ? await fetchKernelPage(kernel, pagePath(url), { signal: AbortSignal.timeout(5000) }).catch(() => null)
    : await forwardExtensionRequest(url, {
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
  if (!deps || !kernelUp) return;
  const run = registration.then(async () => {
    if (!kernelUp) return;
    if (await adoptKernelApps()) return;
    if (kernelHostsApps || !deps?.localKernel()) return;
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

type KernelApps = { host?: string; settled?: boolean; page_proxy?: string; apps?: KernelApp[] };

async function readKernelApps(): Promise<KernelApps | null> {
  const key = deps?.getPersonalKey();
  if (!deps || (!key && deps.localKernel())) return null;
  const response = await fetch(`${deps.getOrigin()}/v1/me/extensions`, {
    headers: key ? { "x-regenic-personal-key": key } : {},
  }).catch(() => null);
  if (!response?.ok) return null;
  return await response.json() as KernelApps;
}

/** A remote kernel's loopback ports are not reachable from here; its pages need the proxy. */
function kernelPageProxy(body: KernelApps): string | null {
  if (deps?.localKernel()) return null;
  return typeof body.page_proxy === "string" && body.page_proxy.startsWith("/") ? body.page_proxy : null;
}

async function adoptKernelApps(): Promise<boolean> {
  let body = await readKernelApps();
  if (body?.host !== "kernel") return false;
  if (!deps?.localKernel() && !kernelPageProxy(body)) return false;
  kernelHostsApps = true;
  await applyKernelApps(body.apps ?? [], kernelPageProxy(body));
  watchKernelApps();
  return true;
}

/** Kernel app status changes after the first read; the sidebar has to see ready without another user action. */
let kernelWatch = 0;

function watchKernelApps(): void {
  const ticket = ++kernelWatch;
  void (async () => {
    while (kernelUp && kernelHostsApps && ticket === kernelWatch) {
      try {
        const body = await readKernelApps();
        if (ticket !== kernelWatch) return;
        const action = kernelAppWatchAction(body);
        if (action === "stop") return;
        if (action === "update" && body) {
          await applyKernelApps(body.apps ?? [], kernelPageProxy(body));
          if (!kernelAppsPending(body)) return;
        }
      } catch {
        // A failed read or apply leaves the last published status in place; try again.
      }
      await delay(250);
    }
  })();
}

async function applyKernelApps(apps: KernelApp[], pageProxy: string | null): Promise<void> {
  const seen = new Set<string>();
  for (const app of apps) {
    seen.add(app.id);
    const existing = extensions.get(app.id);
    const same = existing
      && existing.port === app.port
      && existing.pageSecret === app.page_secret
      && existing.directory === app.directory
      && existing.pageProxy === pageProxy;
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
      port: app.port,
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
      pageProxy,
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
      token: randomBytes(32).toString("base64url"),
      pageSecret: randomBytes(32).toString("base64url"),
      dataDir,
      child: null,
      status: "starting",
      failures: 0,
      page: null,
      partition: `extension-${manifest.id}`,
      managed,
      pageProxy: null,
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
      REGENIC_PERSONAL_API_KEY: deps!.getPersonalKey() ?? "",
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
  const result = await waitForAppHealth({
    alive: () => extension.child === child && child != null,
    probe: async () => {
      const response = await forwardExtensionRequest(`http://127.0.0.1:${extension.port}/health`, {
        pluginId: extension.manifest.id,
        targetPluginId: extension.manifest.id,
        extensionProtocol: extension.manifest.protocol,
        pageSecret: extension.pageSecret,
        signal: AbortSignal.timeout(1_000),
      }).catch(() => null);
      return response?.status === 200;
    },
  });
  if (result === "ready") {
    extension.status = "ready";
    extension.failures = 0;
    publish();
    return;
  }
  if (result !== "timeout" || child == null || extension.child !== child) return;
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

/**
 * Save messages for the extension page that asked, and return only after they are on disk.
 * A directory this desktop process created is written here. When the kernel hosts the app,
 * the kernel writes its own directory; this process never learns that path.
 */
export async function rememberExtensionOutgoing(
  contents: { id: number },
  entries: Array<{ client_id?: unknown; text?: unknown; conversation_id?: unknown; executor_id?: unknown; schedule_ref?: unknown }>,
): Promise<void> {
  const extension = [...extensions.values()].find((item) => item.page?.matches(contents));
  if (!extension) throw new Error("无法保存消息：没有可用的应用目录");
  const messages = entries.flatMap((item) => {
    const clientId = typeof item.client_id === "string" ? item.client_id : "";
    const text = typeof item.text === "string" ? item.text : "";
    return clientId.trim() && text.trim() ? [{
      client_id: clientId, text,
      conversation_id: typeof item.conversation_id === "string" ? item.conversation_id : undefined,
      executor_id: typeof item.executor_id === "string" ? item.executor_id : undefined,
      schedule_ref: typeof item.schedule_ref === "string" ? item.schedule_ref : undefined,
    }] : [];
  });
  await saveExtensionOutgoing(extension.dataDir, {
    id: extension.manifest.id,
    origin: deps?.getOrigin() ?? "",
    key: deps?.getPersonalKey() ?? null,
  }, messages);
}

/** Write a journal this process owns, or ask the kernel host to write the one it owns. */
export async function saveExtensionOutgoing(
  dataDir: string,
  target: { id: string; origin: string; key: string | null },
  entries: Array<{ client_id: string; text: string; conversation_id?: string; executor_id?: string; schedule_ref?: string }>,
): Promise<void> {
  if (entries.length === 0) return;
  if (dataDir) {
    rememberOutgoing(dataDir, entries);
    return;
  }
  if (!target.key) throw new Error("无法保存消息：没有可用的应用目录");
  const response = await fetch(
    `${target.origin}/v1/me/extensions/${encodeURIComponent(target.id)}/outgoing`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-regenic-personal-key": target.key,
      },
      body: JSON.stringify({ messages: entries }),
    },
  ).catch(() => null);
  if (!response?.ok) throw new Error("无法保存消息：没有可用的应用目录");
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
    token: "",
    pageSecret: "",
    dataDir: "",
    child: null,
    status: "unavailable",
    reason,
    failures: 0,
    page: null,
    partition: `extension-${manifest.id}`,
    pageProxy: null,
  };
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
