import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { session, WebContentsView, type BrowserWindow } from "electron";
import { extensionLoopbackUrl, extensionProtocolSupported } from "./extension-protocol";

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
  pages: Array<{ id: string; label: string }>;
}

interface Manifest {
  id: string;
  name: string;
  protocol: string;
  start: { command: string; args?: string[] };
  subscribe?: string[];
  pages?: Array<{ id: string; nav_label: string; path: string }>;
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
  view: WebContentsView | null;
  partition: string;
}

export interface ExtensionHostDeps {
  getWindow: () => BrowserWindow | null;
  getOrigin: () => string;
  getPersonalKey: () => string | null;
  getDataRoot: () => string;
  getLocale: () => "en" | "zh";
  nodeBinary: () => string;
  localKernel: () => boolean;
}

const extensions = new Map<string, RunningExtension>();
let deps: ExtensionHostDeps | null = null;
let removed = new Set<string>();
let duplicates: ExtensionStatus[] = [];
let kernelUp = false;
let registration: Promise<void> = Promise.resolve();

export function installExtensionHost(next: ExtensionHostDeps): void {
  deps = next;
}

export async function noteKernelReady(): Promise<void> {
  if (!deps?.localKernel()) return;
  kernelUp = true;
  const run = registration.then(async () => {
    if (!kernelUp) return;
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
  await Promise.all([...extensions.values()].map((extension) => retire(extension, false)));
  extensions.clear();
  publish();
}

export function listExtensions(): ExtensionStatus[] {
  return [...extensions.values()].map(statusOf).concat(duplicates);
}

export async function showExtension(extensionId: string, pageId: string, query?: string): Promise<void> {
  const extension = extensions.get(extensionId);
  const page = extension?.manifest.pages?.find((item) => item.id === pageId);
  const window = deps?.getWindow();
  const pageUrl = extension && page ? extensionLoopbackUrl(extension.port, page.path, query) : null;
  if (!extension || !page || !window || extension.status !== "ready" || !pageUrl) return;
  if (!extension.view) {
    extension.view = new WebContentsView({
      webPreferences: {
        preload: [".cjs", ".js", ".mjs"]
          .map((suffix) => join(__dirname, `../preload/extension${suffix}`))
          .find((path) => existsSync(path))
          ?? join(__dirname, "../preload/extension.cjs"),
        partition: extension.partition,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
      },
    });
    const partitionSession = session.fromPartition(extension.partition);
    partitionSession.webRequest.onBeforeSendHeaders(
      { urls: [`http://127.0.0.1:${extension.port}/*`] },
      (details, callback) => {
        callback({
          requestHeaders: {
            ...details.requestHeaders,
            "X-Regenic-Page-Secret": extension.pageSecret,
          },
        });
      },
    );
    extension.view.webContents.setWindowOpenHandler(({ url }) => {
      void import("electron").then(({ shell }) => shell.openExternal(url));
      return { action: "deny" };
    });
    extension.view.webContents.on("will-navigate", (event, url) => {
      const target = new URL(url);
      if (target.hostname !== "127.0.0.1" || target.port !== String(extension.port)) {
        event.preventDefault();
      }
    });
    window.contentView.addChildView(extension.view);
  }
  const theme = extensionTheme();
  const target = new URL(pageUrl);
  target.searchParams.set("theme", theme.mode);
  target.searchParams.set("locale", theme.locale);
  await extension.view.webContents.loadURL(target.toString());
  extension.view.webContents.send("regenic:theme", theme);
}

export function publishExtensionTheme(): void {
  const theme = extensionTheme();
  for (const extension of extensions.values()) {
    extension.view?.webContents.send("regenic:theme", theme);
  }
}

export function setExtensionBounds(bounds: { x: number; y: number; width: number; height: number }): void {
  for (const extension of extensions.values()) {
    extension.view?.setBounds({
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.max(0, Math.round(bounds.width)),
      height: Math.max(0, Math.round(bounds.height)),
    });
  }
}

export function hideExtension(): void {
  for (const extension of extensions.values()) detachView(extension);
}

function detachView(extension: RunningExtension): void {
  const window = deps?.getWindow();
  if (extension.view && window) {
    window.contentView.removeChildView(extension.view);
    extension.view = null;
  }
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
  const response = await fetch(url, {
    headers: { "X-Regenic-Page-Secret": extension.pageSecret },
    signal: AbortSignal.timeout(2000),
  }).catch(() => null);
  if (!response?.ok) return null;
  const body = await response.json() as {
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
  if (extension) {
    await retire(extension, true);
    extensions.delete(id);
  }
  removed.add(id);
  saveRemoved();
  publish();
}

async function discover(): Promise<void> {
  duplicates = [];
  const root = process.env.REGENIC_EXTENSION_DIR;
  if (!root || !existsSync(root)) return;
  const { readdirSync } = await import("node:fs");
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const directory = join(root, entry.name);
    const manifestPath = join(directory, "regenic-extension.json");
    if (!existsSync(manifestPath)) continue;
    let manifest: Manifest;
    try {
      manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Manifest;
    } catch {
      continue;
    }
    if (!manifest.id || !manifest.start?.command || removed.has(manifest.id)) continue;
    if (!extensionProtocolSupported(manifest.protocol)) {
      extensions.set(manifest.id, failed(manifest, directory, "extension.reason.protocol"));
      continue;
    }
    if (!manifest.name || !Array.isArray(manifest.subscribe) || manifest.subscribe.length === 0) {
      extensions.set(manifest.id, failed(manifest, directory, "extension.reason.manifest"));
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
      view: null,
      partition: `extension-${manifest.id}`,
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
    const response = await fetch(`http://127.0.0.1:${extension.port}/health`, {
      headers: { "X-Regenic-Page-Secret": extension.pageSecret },
    }).catch(() => null);
    if (response?.ok) {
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
  const key = deps?.getPersonalKey();
  if (key) {
    await fetch(`${deps!.getOrigin()}/v1/me/extensions/${encodeURIComponent(extension.manifest.id)}`, {
      method: "DELETE",
      headers: { "x-regenic-personal-key": key },
    }).catch(() => undefined);
  }
  extension.child?.kill();
  extension.child = null;
  detachView(extension);
  if (deleteData) rmSync(extension.dataDir, { recursive: true, force: true });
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
    pages: (extension.manifest.pages ?? []).map((page) => ({ id: page.id, label: page.nav_label })),
  };
}

function failed(manifest: Manifest, directory: string, reason: string): RunningExtension {
  return {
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
    view: null,
    partition: `extension-${manifest.id}`,
  };
}

function extensionTheme(): { mode: "light" | "dark"; locale: "en" | "zh"; font_scale: number } {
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
