import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginSystem, resolvePluginDataRoot, type PluginEntry } from "@regenic/plugin-manager";
import { x as extractTar } from "tar";

const PUBLIC_REGISTRY = "https://registry.npmjs.org/";
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/u;
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;
const SHA512 = /^sha512-[A-Za-z0-9+/]+={0,2}$/u;
const MAX_TARBALL_BYTES = 50 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 20_000;
const MAX_EXTRACTED_BYTES = 200 * 1024 * 1024;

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
  origin: () => string;
  personalKey: () => string | null;
}

let options: LocalAppPluginOptions | null = null;
let system: PluginSystem | null = null;

export function installLocalAppPlugins(next: LocalAppPluginOptions): void {
  options = next;
}

export async function openLocalAppPlugins(): Promise<void> {
  if (!options) throw new Error("local app plugins are not ready");
  if (system) return;
  const pluginDir = options.pluginDir();
  await mkdir(pluginDir, { recursive: true });
  system = new PluginSystem({
    pluginDir,
    dataRoot: resolvePluginDataRoot(process.env, pluginDir),
    databasePath: join(options.dataRoot(), "plugin-data-versions.sqlite"),
    deployment: "local",
  });
  try {
    await system.start("offline");
  } catch (error) {
    await system.close();
    system = null;
    throw error;
  }
}

export async function closeLocalAppPlugins(): Promise<void> {
  const current = system;
  system = null;
  if (current) await current.close();
}

export async function listLocalAppPlugins(): Promise<Record<string, PluginEntry & {
  runtime: { status: string; error: string | null; connector_types: string[]; executors: string[] };
}>> {
  if (!system) return {};
  const plugins = await system.list();
  const listed: Record<string, PluginEntry & {
    runtime: { status: string; error: string | null; connector_types: string[]; executors: string[] };
  }> = {};
  for (const [id, entry] of Object.entries(plugins)) {
    if (entry.kind !== "app") continue;
    listed[id] = {
      ...entry,
      runtime: {
        status: entry.enabled && !entry.uninstalled ? "running" : "stopped",
        error: null,
        connector_types: [],
        executors: [],
      },
    };
  }
  return listed;
}

export async function installLocalAppPlugin(id: string, version?: string): Promise<LocalAppInstallResult | null> {
  const catalog = await readRemoteCatalog();
  const plugin = findCatalogPlugin(catalog, id);
  if (!plugin || plugin.kind !== "app") return null;
  await openLocalAppPlugins();
  const release = pickRelease(plugin, version);
  if (!release.integrity) {
    throw new Error("市场没有给出这个版本的完整性校验值。");
  }
  const staged = await stageAppPackage(plugin.id, release.version, release.integrity);
  try {
    const installed = await requireSystem().installFromDirectory(staged, "copy", {
      type: "npm",
      registry: PUBLIC_REGISTRY,
      integrity: release.integrity,
    });
    await requireSystem().noteStable();
    const current = (await requireSystem().list())[plugin.id] ?? installed;
    return {
      id: plugin.id,
      version: current.pending?.to ?? current.version,
      restart_required: false,
      notes: [],
    };
  } finally {
    await rm(join(staged, ".."), { recursive: true, force: true });
  }
}

export async function setLocalAppPluginEnabled(id: string, enabled: boolean): Promise<boolean> {
  const entry = await localAppEntry(id);
  if (!entry) return false;
  await requireSystem().setEnabled(entry.id, enabled);
  return true;
}

export async function uninstallLocalAppPlugin(id: string, purgeData: boolean): Promise<boolean> {
  const entry = await localAppEntry(id);
  if (!entry) return false;
  await requireSystem().uninstall(entry.id, purgeData);
  return true;
}

export async function rollbackLocalAppPlugin(id: string, confirmed: boolean): Promise<boolean> {
  const entry = await localAppEntry(id);
  if (!entry) return false;
  await requireSystem().rollback(entry.id, confirmed);
  await requireSystem().noteStable();
  return true;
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

async function readRemoteCatalog(): Promise<LocalAppCatalogPlugin[]> {
  if (!options) throw new Error("local app plugins are not ready");
  const key = options.personalKey();
  const response = await fetch(`${options.origin()}/v1/me/plugins/catalog`, {
    headers: key ? { "x-regenic-personal-key": key } : {},
  });
  if (!response.ok) {
    throw new Error(`plugins ${response.status}`);
  }
  const body = await response.json() as { plugins?: LocalAppCatalogPlugin[] };
  return Array.isArray(body.plugins) ? body.plugins : [];
}

function findCatalogPlugin(plugins: LocalAppCatalogPlugin[], id: string): LocalAppCatalogPlugin | undefined {
  return plugins.find((plugin) => plugin.id === id || (plugin.legacy_ids ?? []).includes(id));
}

function pickRelease(plugin: LocalAppCatalogPlugin, version?: string): { version: string; integrity: string | null } {
  const wanted = version?.trim() || plugin.version;
  const release = plugin.releases.find((item) => item.version === wanted) ?? plugin.releases[0];
  if (!release || release.compatible === false) {
    throw new Error("没有和当前 Regenic 兼容的版本。");
  }
  return { version: release.version, integrity: release.integrity ?? null };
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
    const packument = await meta.json() as { name?: string; version?: string; dist?: { integrity?: string; tarball?: string } };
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
    const archive = Buffer.from(await download.arrayBuffer());
    if (archive.byteLength > MAX_TARBALL_BYTES) {
      throw new Error("应用插件包超过大小限制");
    }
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
    };
    if (manifest.name !== name || manifest.version !== version) {
      throw new Error("Package manifest does not match the requested version");
    }
    if (manifest.dependencies && Object.keys(manifest.dependencies).length > 0) {
      await installDependencies(packageDir);
    }
    return packageDir;
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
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

function installDependencies(packageDir: string): Promise<void> {
  const command = process.platform === "win32" ? "npm.cmd" : "npm";
  return new Promise((resolve, reject) => {
    const child = spawn(command, ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], {
      cwd: packageDir,
      shell: process.platform === "win32",
      stdio: "ignore",
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error("无法安装应用插件依赖"));
    });
  });
}
