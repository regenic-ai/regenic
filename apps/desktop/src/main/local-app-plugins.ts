import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { LockHeldError, PluginSystem, acquireLock, installedPackageDirectory, lockKey, resolvePluginDataRoot, type HeldLock, type PluginEntry } from "@regenic/plugin-manager";
import { purgeHostedAppData } from "./app-data-dir.ts";
import { x as extractTar } from "tar";

const PUBLIC_REGISTRY = "https://registry.npmjs.org/";
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/u;
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;
const SHA512 = /^sha512-[A-Za-z0-9+/]+={0,2}$/u;
const MAX_CATALOG_BYTES = 8 * 1024 * 1024;
const MAX_PACKUMENT_BYTES = 2 * 1024 * 1024;
const MAX_TARBALL_BYTES = 50 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 20_000;
const MAX_EXTRACTED_BYTES = 200 * 1024 * 1024;
const CATALOG_TIMEOUT_MS = 15_000;
const INSTALL_TIMEOUT_MS = 5 * 60_000;

export interface LocalAppCatalogPlugin {
  id: string;
  kind: string;
  version: string;
  legacy_ids?: string[];
  releases: Array<{ version: string; compatible?: boolean; integrity?: string | null }>;
}

export interface LocalAppInstallResult {
  id: string;
  version: string;
  restart_required: boolean;
  notes: string[];
}

interface LocalAppPluginOptions {
  pluginDir: () => string;
  dataRoot: () => string;
  database?: () => string;
  origin: () => string;
  personalKey: () => string | null;
}

interface ListedAppPlugin extends PluginEntry {
  runtime: { status: string; error: string | null; connector_types: string[]; executors: string[] };
}

let options: LocalAppPluginOptions | null = null;
let system: PluginSystem | null = null;
let hostWanted = false;
let hostEpoch = 0;
let hostQueue: Promise<void> = Promise.resolve();

export function installLocalAppPlugins(next: LocalAppPluginOptions): void {
  options = next;
}

export async function openLocalAppPlugins(): Promise<boolean> {
  hostWanted = true;
  await enqueueHost(openLocked);
  return system != null;
}

export function localAppPluginsOpen(): boolean {
  return system != null;
}

export async function closeLocalAppPlugins(): Promise<void> {
  hostWanted = false;
  hostEpoch += 1;
  await enqueueHost(closeLocked);
}

export async function listLocalAppPlugins(): Promise<Record<string, ListedAppPlugin>> {
  if (system) return listedApps(await system.list());
  if (!options) return {};
  return listedApps(await readPluginState(options.pluginDir()));
}

export function localAppDataVersionsPath(database: string, pluginDir: string): string {
  const trimmed = database.trim();
  return trimmed && !trimmed.includes("://")
    ? join(dirname(trimmed), "plugin-data-versions.sqlite")
    : join(pluginDir, "plugin-data-versions.sqlite");
}

export async function installLocalAppPlugin(id: string, version?: string): Promise<LocalAppInstallResult | null> {
  const epoch = hostEpoch;
  assertHostOpen(epoch);
  const catalog = await readRemoteCatalog();
  assertHostOpen(epoch);
  const plugin = findCatalogPlugin(catalog, id);
  if (!plugin || plugin.kind !== "app") return null;
  const release = pickRelease(plugin, version);
  const integrity = release.integrity;
  if (!integrity) {
    throw new Error("市场没有给出这个版本的完整性校验值。");
  }
  const staged = await stageAppPackage(plugin.id, release.version, integrity);
  try {
    return await enqueueHost(async () => {
      assertHostOpen(epoch);
      const installed = await requireSystem().installFromDirectory(staged, "copy", {
        type: "npm",
        registry: PUBLIC_REGISTRY,
        integrity,
      });
      await requireSystem().noteStable();
      const current = (await requireSystem().list())[plugin.id] ?? installed;
      if (current.pending) {
        throw new Error("应用更新还没生效");
      }
      return {
        id: plugin.id,
        version: current.version,
        restart_required: false,
        notes: [],
      };
    });
  } finally {
    await rm(join(staged, ".."), { recursive: true, force: true });
  }
}

export async function setLocalAppPluginEnabled(id: string, enabled: boolean): Promise<boolean> {
  return enqueueHost(async () => {
    const entry = await localAppEntry(id);
    if (!entry) return false;
    await requireSystem().setEnabled(entry.id, enabled);
    return true;
  });
}

export async function uninstallLocalAppPlugin(id: string, purgeData: boolean): Promise<string[] | null> {
  return enqueueHost(async () => {
    const entry = await localAppEntry(id);
    if (!entry) return null;
    const extensionIds = purgeData ? await installedExtensionIds(entry.id, entry.entry) : [];
    await requireSystem().uninstall(entry.id, purgeData);
    return extensionIds;
  });
}

export function purgeUninstalledAppData(extensionIds: string[]): void {
  if (!options) throw new Error("local app plugins are not ready");
  purgeHostedAppData(options.pluginDir(), options.dataRoot(), extensionIds);
}

export async function rollbackLocalAppPlugin(id: string, confirmed: boolean): Promise<boolean> {
  return enqueueHost(async () => {
    const entry = await localAppEntry(id);
    if (!entry) return false;
    await requireSystem().rollback(entry.id, confirmed);
    await requireSystem().noteStable();
    const current = (await requireSystem().list())[entry.id];
    if (current?.pending) {
      throw new Error("应用回滚还没生效");
    }
    return true;
  });
}

export function pickRelease(
  plugin: LocalAppCatalogPlugin,
  version?: string,
): { version: string; integrity: string | null } {
  const requested = version?.trim();
  const wanted = requested || plugin.version;
  const release = plugin.releases.find((item) => item.version === wanted);
  if (!release || release.compatible === false) {
    throw new Error("没有和当前 Regenic 兼容的版本。");
  }
  return { version: release.version, integrity: release.integrity ?? null };
}

async function openLocked(): Promise<void> {
  if (!options) throw new Error("local app plugins are not ready");
  if (!hostWanted) return;
  if (system) return;
  const pluginDir = options.pluginDir();
  await mkdir(pluginDir, { recursive: true });
  if (!hostWanted) return;
  // Copy the version database only while this process holds the plugin lock.
  // PluginSystem opens that file in its constructor, before start() takes the lock.
  let held: HeldLock;
  try {
    held = await acquireLock(lockKey(pluginDir, "kernel"), "offline");
  } catch (error) {
    if (error instanceof LockHeldError) {
      process.stderr.write(`[plugins] local app host skipped: ${error.message}\n`);
      return;
    }
    throw error;
  }
  const databasePath = localAppDataVersionsPath(
    options.database?.() ?? join(options.dataRoot(), "regenic.db"),
    pluginDir,
  );
  try {
    await adoptPluginDataVersions(databasePath, [
      join(options.dataRoot(), "plugin-data-versions.sqlite"),
      join(pluginDir, "plugin-data-versions.sqlite"),
    ]);
  } finally {
    await held.release();
  }
  if (!hostWanted) return;
  const next = new PluginSystem({
    pluginDir,
    dataRoot: resolvePluginDataRoot(process.env, pluginDir),
    databasePath,
    deployment: "local",
    managedKinds: ["app"],
  });
  try {
    await next.start("offline");
  } catch (error) {
    await stopPluginSystem(next);
    if (error instanceof LockHeldError) {
      process.stderr.write(`[plugins] local app host skipped: ${error.message}\n`);
      return;
    }
    throw error;
  }
  if (!hostWanted) {
    await stopPluginSystem(next);
    return;
  }
  system = next;
}

async function closeLocked(): Promise<void> {
  const current = system;
  system = null;
  if (current) await stopPluginSystem(current);
}

async function stopPluginSystem(current: PluginSystem): Promise<void> {
  try {
    await current.requestStop("ready");
  } finally {
    await current.close();
  }
}

function enqueueHost<T>(fn: () => Promise<T>): Promise<T> {
  const run = hostQueue.then(fn, fn);
  hostQueue = run.then(() => undefined, () => undefined);
  return run;
}

function assertHostOpen(epoch: number): void {
  if (epoch !== hostEpoch || !hostWanted || !system) {
    throw new Error("local app host unavailable");
  }
}

async function installedExtensionIds(pluginId: string, entry: PluginEntry): Promise<string[]> {
  if (!options) throw new Error("local app plugins are not ready");
  const ids = new Set<string>([pluginId, ...(entry.aliases ?? [])]);
  const directory = installedPackageDirectory(options.pluginDir(), pluginId, entry);
  if (directory) {
    try {
      const manifest = JSON.parse(await readFile(join(directory, "regenic-extension.json"), "utf8")) as { id?: unknown };
      if (typeof manifest.id === "string" && manifest.id.trim()) ids.add(manifest.id.trim());
    } catch {
      // The package can already be gone; plugin id and aliases still identify leftover data.
    }
  }
  return [...ids];
}

async function localAppEntry(id: string): Promise<{ id: string; entry: PluginEntry } | null> {
  if (!system) return null;
  const plugins = await system.list();
  if (plugins[id]?.kind === "app") return { id, entry: plugins[id] };
  for (const [pluginId, entry] of Object.entries(plugins)) {
    if (entry.kind === "app" && (entry.aliases ?? []).includes(id)) {
      return { id: pluginId, entry };
    }
  }
  return null;
}

function requireSystem(): PluginSystem {
  if (!system) throw new Error("本机应用插件还没准备好");
  return system;
}

function listedApps(plugins: Record<string, PluginEntry>): Record<string, ListedAppPlugin> {
  const listed: Record<string, ListedAppPlugin> = {};
  for (const [id, entry] of Object.entries(plugins)) {
    if (entry.kind !== "app" || entry.uninstalled) continue;
    listed[id] = {
      ...entry,
      runtime: {
        status: entry.enabled ? "running" : "stopped",
        error: null,
        connector_types: [],
        executors: [],
      },
    };
  }
  return listed;
}

async function readPluginState(pluginDir: string): Promise<Record<string, PluginEntry>> {
  try {
    const state = JSON.parse(await readFile(join(pluginDir, "state.json"), "utf8")) as {
      plugins?: Record<string, PluginEntry>;
    };
    return state.plugins && typeof state.plugins === "object" ? state.plugins : {};
  } catch {
    return {};
  }
}

async function adoptPluginDataVersions(canonical: string, candidates: string[]): Promise<void> {
  if (existsSync(canonical)) return;
  for (const candidate of candidates) {
    if (candidate === canonical || !existsSync(candidate)) continue;
    await mkdir(dirname(canonical), { recursive: true });
    await copyFile(candidate, canonical);
    for (const suffix of ["-wal", "-shm"]) {
      if (existsSync(candidate + suffix)) await copyFile(candidate + suffix, canonical + suffix);
    }
    return;
  }
}

async function readRemoteCatalog(): Promise<LocalAppCatalogPlugin[]> {
  if (!options) throw new Error("local app plugins are not ready");
  const key = options.personalKey();
  const response = await fetch(`${options.origin()}/v1/me/plugins/catalog`, {
    headers: key ? { "x-regenic-personal-key": key } : {},
    signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`plugins ${response.status}`);
  }
  const body = JSON.parse((await readLimited(response, MAX_CATALOG_BYTES)).toString("utf8")) as {
    plugins?: LocalAppCatalogPlugin[];
  };
  return Array.isArray(body.plugins) ? body.plugins : [];
}

function findCatalogPlugin(plugins: LocalAppCatalogPlugin[], id: string): LocalAppCatalogPlugin | undefined {
  return plugins.find((plugin) => plugin.id === id || (plugin.legacy_ids ?? []).includes(id));
}

async function stageAppPackage(name: string, version: string, integrity: string): Promise<string> {
  if (!PACKAGE_NAME.test(name) || !SEMVER.test(version) || !SHA512.test(integrity)) {
    throw new Error("市场给出的应用插件版本无效");
  }
  const staging = await mkdtemp(join(tmpdir(), "regenic-app-"));
  try {
    const metaUrl = `${PUBLIC_REGISTRY}${encodeURIComponent(name).replace(/^%40/, "@")}/${encodeURIComponent(version)}`;
    const meta = await fetch(metaUrl, { redirect: "error", signal: AbortSignal.timeout(15_000) });
    if (!meta.ok) throw new Error(`npm registry returned HTTP ${meta.status}`);
    const packument = JSON.parse((await readLimited(meta, MAX_PACKUMENT_BYTES)).toString("utf8")) as {
      name?: string;
      version?: string;
      dist?: { integrity?: string; tarball?: string };
    };
    if (packument.name !== name || packument.version !== version) {
      throw new Error("npm metadata does not match the requested version");
    }
    if (!String(packument.dist?.integrity ?? "").split(/\s+/).includes(integrity)) {
      throw new Error("npm integrity does not match the market JSON");
    }
    const tarball = new URL(String(packument.dist?.tarball ?? ""));
    if (tarball.protocol !== "https:" || tarball.origin !== "https://registry.npmjs.org") {
      throw new Error("Tarball URL must be https on the same registry");
    }
    const download = await fetch(tarball, { redirect: "error", signal: AbortSignal.timeout(60_000) });
    if (!download.ok) throw new Error(`npm registry returned HTTP ${download.status} for the tarball`);
    const archive = await readLimited(download, MAX_TARBALL_BYTES);
    if (`sha512-${createHash("sha512").update(archive).digest("base64")}` !== integrity) {
      throw new Error("Downloaded package integrity does not match the market JSON");
    }
    const archivePath = join(staging, "package.tgz");
    const packageDir = join(staging, "package");
    await mkdir(packageDir);
    await writeFile(archivePath, archive);
    await extractAppPackage(archivePath, packageDir);
    const manifest = JSON.parse(await readFile(join(packageDir, "package.json"), "utf8")) as {
      name?: string;
      version?: string;
      dependencies?: Record<string, string>;
      bundleDependencies?: unknown;
      bundledDependencies?: unknown;
    };
    if (manifest.name !== name || manifest.version !== version) {
      throw new Error("Package manifest does not match the requested version");
    }
    if (unbundledDependencies(manifest).length > 0) {
      await installDependencies(packageDir, name, version);
    }
    return packageDir;
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

export async function readLimited(response: Response, maxBytes: number): Promise<Buffer> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error("响应超过大小限制");
  }
  if (!response.body) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.byteLength > maxBytes) throw new Error("响应超过大小限制");
    return buffer;
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new Error("响应超过大小限制");
      }
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  }
  return Buffer.concat(chunks, total);
}

export async function extractAppPackage(archivePath: string, packageDir: string): Promise<void> {
  let unsafe = false;
  let entries = 0;
  let bytes = 0;
  await extractTar({
    file: archivePath,
    cwd: packageDir,
    strip: 1,
    preservePaths: false,
    filter: (entryPath, entry) => {
      entries += 1;
      bytes += entry.size ?? 0;
      const parts = entryPath.split("/");
      const safePath = parts[0] === "package" && parts.every((part) => part !== "." && part !== ".." && !part.includes("\\"));
      const safeType = "type" in entry && (entry.type === "File" || entry.type === "Directory");
      if (!safePath || !safeType || entries > MAX_ARCHIVE_ENTRIES || bytes > MAX_EXTRACTED_BYTES) {
        unsafe = true;
        return false;
      }
      return true;
    },
  });
  if (unsafe) {
    throw new Error("应用插件包包含越界路径、链接或过大的内容");
  }
}

function unbundledDependencies(manifest: {
  dependencies?: Record<string, string>;
  bundleDependencies?: unknown;
  bundledDependencies?: unknown;
}): string[] {
  const listed = manifest.bundleDependencies ?? manifest.bundledDependencies;
  const names = Object.keys(manifest.dependencies ?? {});
  if (listed === true) return [];
  const bundled = new Set(Array.isArray(listed) ? listed.filter((name) => typeof name === "string") : []);
  return names.filter((name) => !bundled.has(name));
}

function withoutNpmConfig(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !/^npm_config_/i.test(key)));
}

function dependencyLockPath(name: string, version: string): string {
  if (!options) throw new Error("local app plugins are not ready");
  return join(options.dataRoot(), "app-plugin-locks", `${encodeURIComponent(name)}@${version}.json`);
}

async function readDependencyLock(packageDir: string, name: string, version: string): Promise<string | null> {
  const packaged = await readFile(join(packageDir, "package-lock.json"), "utf8").catch(() => null);
  if (packaged?.trim()) return packaged;
  return readFile(dependencyLockPath(name, version), "utf8").catch(() => null);
}

async function installDependencies(packageDir: string, name: string, version: string): Promise<void> {
  const lock = await readDependencyLock(packageDir, name, version);
  const npmrc = join(packageDir, ".regenic-npmrc");
  const globalNpmrc = join(packageDir, ".regenic-global-npmrc");
  await writeFile(npmrc, `registry=${PUBLIC_REGISTRY}\nignore-scripts=true\n`, { mode: 0o600 });
  await writeFile(globalNpmrc, "", { mode: 0o600 });
  if (lock) {
    await writeFile(join(packageDir, "package-lock.json"), lock);
  }
  const args = lock
    ? ["ci", "--omit=dev", "--omit=peer", "--ignore-scripts", "--no-audit", "--no-fund", `--userconfig=${npmrc}`]
    : ["install", "--omit=dev", "--omit=peer", "--legacy-peer-deps", "--ignore-scripts", "--no-audit", "--no-fund", `--userconfig=${npmrc}`];
  try {
    await runNpm(args, packageDir, {
      ...withoutNpmConfig(process.env),
      npm_config_userconfig: npmrc,
      npm_config_globalconfig: globalNpmrc,
      npm_config_ignore_scripts: "true",
    });
    const written = await readFile(join(packageDir, "package-lock.json"), "utf8").catch(() => null);
    if (written?.trim()) {
      await mkdir(join(options!.dataRoot(), "app-plugin-locks"), { recursive: true });
      await writeFile(dependencyLockPath(name, version), written);
    }
  } finally {
    await rm(npmrc, { force: true });
    await rm(globalNpmrc, { force: true });
  }
}

function runNpm(args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
  const command = process.platform === "win32" ? "npm.cmd" : "npm";
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      shell: process.platform === "win32",
      stdio: "ignore",
    });
    let settled = false;
    const finish = (next: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      next();
    };
    const timer = setTimeout(() => {
      killProcessTree(child);
      finish(() => reject(new Error("无法安装应用插件依赖")));
    }, INSTALL_TIMEOUT_MS);
    child.on("error", (error) => {
      finish(() => reject(error));
    });
    child.on("close", (code) => {
      finish(() => {
        if (code === 0) resolve();
        else reject(new Error("无法安装应用插件依赖"));
      });
    });
  });
}

function killProcessTree(child: ChildProcess): void {
  if (process.platform === "win32" && child.pid) {
    spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore" });
    return;
  }
  child.kill("SIGKILL");
}
