import { managedAppDirectoriesSync } from "@regenic/plugin-manager";
import { adoptLegacyDesktopAppData } from "./app-data-dir.ts";
import { forwardExtensionRequest } from "@regenic/plugin-manager/access";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { BrowserWindow } from "electron";
import { extensionPageNav, type ExtensionPageNav } from "../shared/extension-nav.ts";
import type { ExtensionPage, ExtensionPageTheme } from "./extension-page.ts";
import { rememberOutgoing } from "./extension-outbox.ts";
import { extensionLoopbackUrl, extensionProtocolSupported } from "./extension-protocol.ts";
import { kernelOriginIsLoopback } from "./kernel-connect.ts";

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
  if (!deps?.localKernel()) return;
  kernelUp = true;
  const run = registration.then(async () => {
    if (!kernelUp) return;
    const adopted = await adoptKernelApps();
    if (adopted !== "desktop") return;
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
}

export async function stopExtensionHost(): Promise<void> {
  kernelUp = false;
  try {
    // Keep kernelHostsApps until retire finishes. Clearing it first would
    // DELETE registrations the kernel App Host still owns.
    await Promise.all([...extensions.values()].map((extension) => retire(extension, false)));
  } finally {
    kernelHostsApps = false;
    extensions.clear();
    publish();
  }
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
  if (!deps?.localKernel() || !kernelUp) return;
  const run = registration.then(async () => {
    if (!kernelUp) return;
    const adopted = await adoptKernelApps();
    if (adopted !== "desktop") return;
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

const KERNEL_APPS_TIMEOUT_MS = 15_000;

async function readKernelApps(): Promise<{ host?: string; settled?: boolean; apps?: KernelApp[] } | null> {
  const headers = kernelAuthHeaders();
  if (!deps || !headers) return null;
  try {
    const response = await fetch(`${deps.getOrigin()}/v1/me/extensions`, {
      headers,
      signal: AbortSignal.timeout(KERNEL_APPS_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    return await response.json() as { host?: string; settled?: boolean; apps?: KernelApp[] };
  } catch {
    return null;
  }
}

async function readKernelAppsWithRetry(): Promise<{ host?: string; settled?: boolean; apps?: KernelApp[] } | null> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const started = Date.now();
    const body = await readKernelApps();
    if (body) return body;
    // A full timeout already waited long enough; retrying would stall startup again.
    if (Date.now() - started >= KERNEL_APPS_TIMEOUT_MS - 250) return null;
    if (attempt < 2) await delay(400);
  }
  return null;
}

async function adoptKernelApps(): Promise<"kernel" | "desktop" | "unknown"> {
  if (!deps) return "unknown";
  if (!kernelOriginIsLoopback(deps.getOrigin())) {
    kernelHostsApps = false;
    return "desktop";
  }
  let body = await readKernelAppsWithRetry();
  if (!body) return "unknown";
  if (body.host !== "kernel") {
    kernelHostsApps = false;
    return "desktop";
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
  return "kernel";
}

async function applyKernelApps(apps: KernelApp[]): Promise<void> {
  const seen = new Set<string>();
  for (const app of apps) {
    seen.add(app.id);
    const existing = extensions.get(app.id);
    const same = existing
      && existing.port === app.port
      && existing.pageSecret === app.page_secret
      && existing.directory === app.directory;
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
    const dataDir = adoptLegacyDesktopAppData(deps!.getPluginDir(), deps!.getDataRoot(), manifest.id);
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
  const headers = kernelAuthHeaders({ "content-type": "application/json" });
  if (!headers) return false;
  try {
    const response = await fetch(`${deps!.getOrigin()}/v1/me/extensions/${encodeURIComponent(extension.manifest.id)}`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        id: extension.manifest.id,
        subscribe: extension.manifest.subscribe ?? [],
        token: extension.token,
      }),
      signal: AbortSignal.timeout(KERNEL_APPS_TIMEOUT_MS),
    });
    return response.ok;
  } catch {
    return false;
  }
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
  const headers = kernelAuthHeaders();
  if (headers && !kernelHostsApps) {
    await fetch(`${deps!.getOrigin()}/v1/me/extensions/${encodeURIComponent(extension.manifest.id)}`, {
      method: "DELETE",
      headers,
      signal: AbortSignal.timeout(KERNEL_APPS_TIMEOUT_MS),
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
  entries: Array<{ client_id?: unknown; text?: unknown }>,
): Promise<void> {
  const extension = [...extensions.values()].find((item) => item.page?.matches(contents));
  if (!extension) throw new Error("没有可以保存消息的应用目录");
  const messages = entries.flatMap((item) => {
    const clientId = typeof item.client_id === "string" ? item.client_id : "";
    const text = typeof item.text === "string" ? item.text : "";
    return clientId.trim() && text.trim() ? [{ client_id: clientId, text }] : [];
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
  entries: Array<{ client_id: string; text: string }>,
): Promise<void> {
  if (entries.length === 0) return;
  if (dataDir) {
    rememberOutgoing(dataDir, entries);
    return;
  }
  const headers = outgoingAuthHeaders(target);
  if (!headers) throw new Error("没有可以保存消息的应用目录");
  const response = await fetch(
    `${target.origin}/v1/me/extensions/${encodeURIComponent(target.id)}/outgoing`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({ messages: entries }),
      signal: AbortSignal.timeout(KERNEL_APPS_TIMEOUT_MS),
    },
  ).catch(() => null);
  if (!response?.ok) throw new Error("没有可以保存消息的应用目录");
}

export async function openExtensionRecord(payload: { target?: string; record_id?: string }): Promise<void> {
  const window = deps?.getWindow();
  const headers = kernelAuthHeaders();
  if (!window || !headers || !payload.target || !payload.record_id) return;
  const response = await fetch(
    `${deps!.getOrigin()}/v1/me/extensions/resolve?target=${encodeURIComponent(payload.target)}&record_id=${encodeURIComponent(payload.record_id)}`,
    { headers },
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

function kernelAuthHeaders(extra?: Record<string, string>): Record<string, string> | null {
  if (!deps) return null;
  return originAuthHeaders(deps.getOrigin(), deps.getPersonalKey(), extra);
}

function outgoingAuthHeaders(target: { origin: string; key: string | null }): Record<string, string> | null {
  return originAuthHeaders(target.origin, target.key, { "content-type": "application/json" });
}

function originAuthHeaders(
  origin: string,
  key: string | null,
  extra?: Record<string, string>,
): Record<string, string> | null {
  if (key) return { ...extra, "x-regenic-personal-key": key };
  if (kernelOriginIsLoopback(origin)) return { ...extra };
  return null;
}

export function extensionNodeBinary(): string {
  const npmBinary = process.env.npm_node_execpath;
  return process.env.NODE_BINARY ?? (npmBinary && /^node(?:\.exe)?$/i.test(basename(npmBinary)) ? npmBinary : "node");
}
