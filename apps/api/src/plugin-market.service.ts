import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { CONNECTOR_PROTOCOL } from "@regenic/domain";
import {
  mergeCatalogs,
  parseCatalog,
  type Catalog,
  type CatalogPlugin,
  type CatalogSource,
} from "@regenic/plugin-manager";
import {
  ConnectorMarketService,
  type ConnectorMarketItem,
} from "./connector-market.service";
import { NPM_REGISTRY_ORIGIN } from "./connector-market-installer";
import { PersonalPluginService } from "./personal-plugin.service";
import { parseRegistries, readUserNpmrc, stagePluginPackage } from "./plugin-npm";

const GIT_TIMEOUT_MS = 20_000;
const BUILD_TIMEOUT_MS = 180_000;
const HISTORY_TTL_MS = 30_000;

export type MarketSourceType = "official" | "directory" | "npm";

export interface MarketRelease {
  version: string;
  published_at: string | null;
  compatible: boolean;
  note: string | null;
}

export interface MarketChange {
  commit: string;
  date: string;
  subject: string;
}

export interface MarketPlugin {
  id: string;
  name: string;
  description: string;
  publisher: string;
  official: boolean;
  kind: string;
  keywords: string[];
  version: string;
  source: { type: MarketSourceType; label: string; path?: string };
  releases: MarketRelease[];
  changes: MarketChange[];
  behind: number;
  homepage: string | null;
}

export interface MarketInstallResult {
  id: string;
  version: string;
  restart_required: boolean;
  notes: string[];
}

interface SourcesFile {
  directories: string[];
  /** User-added market JSON sources, in the order they were added. */
  markets?: MarketSourceConfig[];
  /** Linked installs already moved to their market release; never moved twice. */
  moved_to_market?: string[];
}

interface MarketSourceConfig {
  id: string;
  label?: string;
  url: string;
}

interface PackageJson {
  name?: string;
  version?: string;
  description?: string;
  homepage?: string;
  keywords?: unknown;
  author?: unknown;
  scripts?: Record<string, string>;
  regenic?: {
    plugin?: boolean;
    kind?: string;
    displayName?: string;
    publisher?: string;
    contributes?: { drivers?: unknown; executors?: unknown };
  };
}

@Injectable()
export class PluginMarketService {
  private readonly restartNeeded = new Set<string>();
  private readonly history = new Map<string, { at: number; changes: MarketChange[]; behind: number }>();
  private readonly marketEntries = new Map<string, CatalogPlugin>();
  private migrated = false;
  private movingLinks = false;

  constructor(
    @Inject(PersonalPluginService)
    private readonly plugins: PersonalPluginService,
    @Inject(ConnectorMarketService)
    private readonly npmMarket: ConnectorMarketService,
  ) {}

  async catalog(refresh = false, env: NodeJS.ProcessEnv = process.env): Promise<{
    plugins: MarketPlugin[];
    sources: Array<{ type: MarketSourceType; label: string; path?: string; error?: string }>;
  }> {
    await this.migrateLegacyMarketDirs(env);
    const seen = new Set<string>();
    const plugins: MarketPlugin[] = [];
    const sources: Array<{ type: MarketSourceType; label: string; path?: string; error?: string }> = [];

    const catalogs: Catalog[] = [];
    for (const config of lockedMarkets(env)) {
      await this.loadMarket(config, "locked", catalogs, sources);
    }
    for (const config of (await this.readSources(env)).markets ?? []) {
      await this.loadMarket(config, "user", catalogs, sources);
    }
    try {
      const market = await this.npmMarket.getMarket(refresh, env);
      if (market.configured) {
        const source: CatalogSource = { id: "official", label: market.title ?? "npm", rank: "official" };
        catalogs.push(parseCatalog(format1Of(market.title ?? "npm", market.connectors), source));
        sources.push({ type: "npm", label: source.label });
      }
    } catch (error) {
      sources.push({
        type: "npm",
        label: "npm",
        error: error instanceof Error ? error.message : String(error),
      });
    }
    this.marketEntries.clear();
    for (const entry of mergeCatalogs(catalogs)) {
      this.marketEntries.set(entry.id, entry);
      if (!seen.has(entry.id)) {
        seen.add(entry.id);
        plugins.push(catalogPlugin(entry));
      }
    }

    for (const directory of await this.sourceDirectories(env)) {
      sources.push({ type: "directory", label: path.basename(directory), path: directory });
      for (const packageDir of pluginPackagesIn(directory)) {
        const item = await this.directoryPlugin(packageDir);
        if (item && !seen.has(item.id)) {
          seen.add(item.id);
          plugins.push(item);
        }
      }
    }
    void this.moveLinkedToMarket(env).catch((error: unknown) => {
      console.warn("regenic plugins: moving linked installs to the market failed", error);
    });
    return { plugins, sources };
  }

  async state(env: NodeJS.ProcessEnv = process.env) {
    const base = await this.plugins.managedState();
    const plugins: Record<string, unknown> = {};
    for (const [id, entry] of Object.entries(base.plugins as Record<string, object>)) {
      plugins[id] = { ...entry, runtime: this.plugins.runtime(id) };
    }
    return {
      ...base,
      plugins,
      plugin_dir: this.plugins.managedPluginDirectory(env),
      restart_required: [...this.restartNeeded],
    };
  }

  async install(id: string, version: string | undefined, env: NodeJS.ProcessEnv = process.env): Promise<MarketInstallResult> {
    const { plugins } = await this.catalog(false, env);
    const item = plugins.find((candidate) => candidate.id === id);
    if (!item) {
      throw new NotFoundException({
        error: { code: "catalog_plugin_not_found", message: "这个插件不在应用市场里。" },
      });
    }
    const before = await this.currentEntry(id);
    if (item.source.type === "npm") {
      return this.installFromMarket(id, version, before, env);
    }

    const directory = item.source.path;
    if (!directory) {
      throw new ConflictException({
        error: { code: "source_missing", message: "插件源目录不存在。" },
      });
    }
    const notes = [await pullLatest(directory), await buildPackage(directory)];
    this.history.delete(directory);
    const entry = await this.plugins.installDirectory(directory, "link");
    return this.finish(id, entry.version, before, notes.filter(Boolean));
  }

  /** Downloads, verifies and copy-installs one market release, the same way for every plugin. */
  private async installFromMarket(
    id: string,
    version: string | undefined,
    before: { version?: string } | null,
    env: NodeJS.ProcessEnv,
  ): Promise<MarketInstallResult> {
    const entry = this.marketEntries.get(id);
    const release = version
      ? entry?.versions.find((candidate) => candidate.version === version)
      : entry?.versions.find((candidate) => versionCompatible(candidate.engines));
    if (!entry || !release || !versionCompatible(release.engines)) {
      throw new BadRequestException({
        error: { code: "incompatible", message: "没有和当前 Regenic 兼容的版本。" },
      });
    }
    if (!release.integrity) {
      throw new BadRequestException({
        error: { code: "integrity_missing", message: "市场没有给出这个版本的完整性校验值。" },
      });
    }
    const pluginDir = this.plugins.managedPluginDirectory(env);
    if (!pluginDir) {
      throw new ConflictException({
        error: { code: "plugin_dir_unavailable", message: "插件目录不可用。" },
      });
    }
    const staged = await stagePluginPackage({
      name: id,
      version: release.version,
      integrity: release.integrity,
      registries: parseRegistries(env.REGENIC_NPM_REGISTRIES),
      credentials: { npmrc: await readUserNpmrc(env) },
      stagingRoot: path.join(pluginDir, ".staging"),
    }).catch((error: unknown) => {
      throw new ConflictException({
        error: { code: "npm_install_failed", message: error instanceof Error ? error.message : String(error) },
      });
    });
    try {
      const installed = await this.plugins.installDirectory(staged.directory, "copy", {
        type: "npm",
        registry: staged.registry,
      });
      return this.finish(id, installed.pending?.to ?? installed.version, before, []);
    } finally {
      await rm(path.dirname(staged.directory), { recursive: true, force: true });
    }
  }

  /**
   * Plugins that were linked to a source checkout before they were published
   * move once to the market release, like any other market install. Later
   * links made on purpose (development mode) are left alone.
   */
  private async moveLinkedToMarket(env: NodeJS.ProcessEnv): Promise<void> {
    if (this.movingLinks) {
      return;
    }
    this.movingLinks = true;
    try {
      const file = await this.readSources(env);
      const moved = new Set(file.moved_to_market ?? []);
      const state = await this.plugins.managedState();
      const entries = state.plugins as Record<string, {
        version?: string;
        source?: { type?: string; mode?: string };
        uninstalled?: boolean;
      }>;
      for (const [id, entry] of Object.entries(entries)) {
        if (moved.has(id) || entry.uninstalled || entry.source?.type !== "directory" || entry.source.mode !== "link") {
          continue;
        }
        const market = this.marketEntries.get(id);
        if (!market || market.source.rank !== "official" || !market.publisher.official) {
          continue;
        }
        try {
          await this.installFromMarket(id, undefined, entry, env);
          moved.add(id);
        } catch (error) {
          console.warn(`regenic plugins: cannot move ${id} to its market release`, error);
        }
      }
      if (moved.size !== (file.moved_to_market ?? []).length) {
        await this.writeSources({ ...file, moved_to_market: [...moved].sort() }, env);
      }
    } finally {
      this.movingLinks = false;
    }
  }

  /** Fetches remotes for directory sources so `behind` reflects what pull would bring in. */
  async checkUpdates(env: NodeJS.ProcessEnv = process.env) {
    for (const directory of await this.sourceDirectories(env)) {
      for (const packageDir of pluginPackagesIn(directory)) {
        await git(packageDir, ["fetch", "--quiet"]).catch(() => "");
        this.history.delete(packageDir);
      }
    }
    return this.catalog(true, env);
  }

  async setEnabled(id: string, enabled: boolean) {
    const entry = await this.plugins.setManagedEnabled(id, enabled);
    this.restartNeeded.add(id);
    return entry;
  }

  async uninstall(id: string, purge: boolean) {
    await this.plugins.uninstallManaged(id, purge);
    this.restartNeeded.add(id);
  }

  async disableAllNonBuiltin() {
    const state = await this.plugins.managedState();
    const changed: string[] = [];
    for (const [id, entry] of Object.entries(state.plugins as Record<string, { enabled?: boolean; source?: { type?: string } }>)) {
      if (entry.enabled && entry.source?.type !== "builtin") {
        await this.setEnabled(id, false);
        changed.push(id);
      }
    }
    return { disabled: changed };
  }

  async addSource(directory: string, env: NodeJS.ProcessEnv = process.env) {
    const resolved = path.resolve(directory);
    if (!existsSync(resolved)) {
      throw new BadRequestException({
        error: { code: "invalid_path", message: "目录不存在。" },
      });
    }
    if (pluginPackagesIn(resolved).length === 0) {
      throw new BadRequestException({
        error: { code: "no_plugins", message: "这个目录里没有 Regenic 插件包。" },
      });
    }
    const file = await this.readSources(env);
    if (!file.directories.includes(resolved)) {
      file.directories.push(resolved);
      await this.writeSources(file, env);
    }
    return this.catalog(false, env);
  }

  async removeSource(directory: string, env: NodeJS.ProcessEnv = process.env) {
    const resolved = path.resolve(directory);
    const file = await this.readSources(env);
    file.directories = file.directories.filter((item) => item !== resolved);
    file.removed = [...new Set([...(file.removed ?? []), resolved])];
    await this.writeSources(file, env);
    return this.catalog(false, env);
  }

  private async loadMarket(
    config: MarketSourceConfig,
    rank: "locked" | "user",
    catalogs: Catalog[],
    sources: Array<{ type: MarketSourceType; label: string; path?: string; error?: string }>,
  ): Promise<void> {
    const source: CatalogSource = { id: config.id, label: config.label ?? config.id, rank };
    try {
      catalogs.push(parseCatalog(await fetchMarketJson(config.url), source));
      sources.push({ type: "npm", label: source.label, path: config.url });
    } catch (error) {
      sources.push({
        type: "npm",
        label: source.label,
        path: config.url,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private finish(
    id: string,
    version: string,
    before: { version?: string } | null,
    notes: string[],
  ): MarketInstallResult {
    const restart = Boolean(before) || this.plugins.runtime(id)?.status !== "loaded";
    if (restart) {
      this.restartNeeded.add(id);
    }
    return { id, version, restart_required: restart, notes };
  }

  private async currentEntry(id: string): Promise<{ version?: string } | null> {
    const state = await this.plugins.managedState();
    const entry = (state.plugins as Record<string, { version?: string; uninstalled?: boolean }>)[id];
    return entry && !entry.uninstalled ? entry : null;
  }

  private async directoryPlugin(directory: string): Promise<MarketPlugin | null> {
    const manifest = readPackage(directory);
    if (!manifest?.name || manifest.regenic?.plugin !== true) {
      return null;
    }
    const kind = manifest.regenic.kind ?? "connector";
    const { changes, behind } = await this.gitHistory(directory);
    return {
      id: manifest.name,
      name: manifest.regenic.displayName || manifest.name,
      description: manifest.description ?? "",
      publisher: manifest.regenic.publisher ?? publisherOf(manifest),
      official: false,
      kind,
      keywords: Array.isArray(manifest.keywords) ? manifest.keywords.filter((item): item is string => typeof item === "string") : [],
      version: manifest.version ?? "0.0.0",
      source: {
        type: "directory",
        label: "本机目录",
        path: directory,
      },
      releases: [{
        version: manifest.version ?? "0.0.0",
        published_at: changes[0]?.date ?? null,
        compatible: true,
        note: null,
      }],
      changes,
      behind,
      homepage: manifest.homepage ?? null,
    };
  }

  private async gitHistory(directory: string): Promise<{ changes: MarketChange[]; behind: number }> {
    const cached = this.history.get(directory);
    if (cached && Date.now() - cached.at < HISTORY_TTL_MS) {
      return cached;
    }
    const log = await git(directory, ["log", "-n", "12", "--date=short", "--format=%h%x09%ad%x09%s", "--", "."]).catch(() => "");
    const changes = log.split("\n").filter(Boolean).map((line) => {
      const [commit = "", date = "", ...subject] = line.split("\t");
      return { commit, date, subject: subject.join("\t") };
    });
    const behindText = await git(directory, ["rev-list", "--count", "HEAD..@{upstream}", "--", "."]).catch(() => "0");
    const behind = Number(behindText.trim()) || 0;
    const value = { at: Date.now(), changes, behind };
    this.history.set(directory, value);
    return value;
  }

  private async sourceDirectories(env: NodeJS.ProcessEnv): Promise<string[]> {
    const file = await this.readSources(env);
    const fromEnv = (env.REGENIC_PLUGIN_SOURCE_DIRS ?? "")
      .split(path.delimiter)
      .map((item) => item.trim())
      .filter(Boolean)
      .map((item) => path.resolve(item))
      .filter((item) => !(file.removed ?? []).includes(item));
    const missing = fromEnv.filter((item) => !file.directories.includes(item));
    if (missing.length > 0) {
      file.directories.push(...missing);
      await this.writeSources(file, env);
    }
    return file.directories.filter((item) => existsSync(item));
  }

  private sourcesPath(env: NodeJS.ProcessEnv): string | null {
    const dir = this.plugins.managedPluginDirectory(env);
    return dir ? path.join(dir, "sources.json") : null;
  }

  private async readSources(env: NodeJS.ProcessEnv): Promise<SourcesFile & { removed?: string[] }> {
    const file = this.sourcesPath(env);
    if (!file) {
      return { directories: [] };
    }
    try {
      const parsed = JSON.parse(await readFile(file, "utf8")) as Partial<SourcesFile & { removed: string[] }>;
      return {
        directories: Array.isArray(parsed.directories) ? parsed.directories.filter((item) => typeof item === "string") : [],
        removed: Array.isArray(parsed.removed) ? parsed.removed.filter((item) => typeof item === "string") : [],
        markets: Array.isArray(parsed.markets)
          ? parsed.markets.filter((item): item is MarketSourceConfig =>
              Boolean(item) && typeof item.id === "string" && typeof item.url === "string")
          : [],
        moved_to_market: Array.isArray(parsed.moved_to_market)
          ? parsed.moved_to_market.filter((item) => typeof item === "string")
          : [],
      };
    } catch {
      return { directories: [] };
    }
  }

  private async writeSources(value: SourcesFile & { removed?: string[] }, env: NodeJS.ProcessEnv): Promise<void> {
    const file = this.sourcesPath(env);
    if (!file) {
      return;
    }
    await mkdir(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`);
    await rename(temp, file);
  }

  /** Old `market-*` installs move once into the new versioned layout. */
  private async migrateLegacyMarketDirs(env: NodeJS.ProcessEnv): Promise<void> {
    if (this.migrated) {
      return;
    }
    const dir = this.plugins.managedPluginDirectory(env);
    const state = await this.plugins.managedState();
    if (!dir || !state.available || !existsSync(dir)) {
      return;
    }
    this.migrated = true;
    for (const name of readdirSync(dir)) {
      if (!/^market-[0-9a-f]{24}$/u.test(name)) {
        continue;
      }
      const legacy = path.join(dir, name);
      const marker = path.join(legacy, ".regenic-market-install.json");
      if (!existsSync(marker)) {
        continue;
      }
      try {
        await this.plugins.installDirectory(legacy, "copy", { type: "npm", registry: NPM_REGISTRY_ORIGIN });
        await rename(legacy, path.join(dir, `.migrated-${name}`));
      } catch (error) {
        console.warn(`regenic plugins: cannot migrate ${name}`, error);
      }
    }
  }
}

/** Reads one locked or user market JSON (https URL or local file). */
async function fetchMarketJson(url: string): Promise<unknown> {
  if (/^https:\/\//i.test(url)) {
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(15_000) });
    if (!response.ok) {
      throw new Error(`market returned HTTP ${response.status}`);
    }
    return response.json();
  }
  if (/^[a-z]+:\/\//i.test(url)) {
    throw new Error("market source must be an https URL or a local file");
  }
  return JSON.parse(await readFile(url, "utf8"));
}

/** REGENIC_MARKET_SOURCES: deployment-locked sources, highest priority, in array order. */
function lockedMarkets(env: NodeJS.ProcessEnv): MarketSourceConfig[] {
  const raw = env.REGENIC_MARKET_SOURCES?.trim();
  if (!raw) {
    return [];
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is MarketSourceConfig =>
          Boolean(item) && typeof item === "object" && typeof item.id === "string" && typeof item.url === "string")
      : [];
  } catch {
    return [];
  }
}

function format1Of(title: string, connectors: ConnectorMarketItem[]): Record<string, unknown> {
  return {
    format: 1,
    title,
    connectors: connectors.map((connector) => ({
      ...connector,
      versions: connector.versions.map((release) => ({
        version: release.version,
        published_at: release.published_at,
        engines_regenic: release.engines_regenic,
        integrity: release.integrity,
        driver_exports: release.driver_exports,
        executor_exports: release.executor_exports,
      })),
    })),
  };
}

function versionCompatible(engines: Record<string, string>): boolean {
  return !engines.connector_protocol || engines.connector_protocol === CONNECTOR_PROTOCOL;
}

function catalogPlugin(entry: CatalogPlugin): MarketPlugin {
  const latest = entry.versions.find((release) => versionCompatible(release.engines)) ?? entry.versions[0];
  return {
    id: entry.id,
    name: entry.name,
    description: entry.summary,
    publisher: entry.publisher.name || (entry.id.startsWith("@") ? entry.id.slice(1).split("/")[0] : ""),
    official: entry.publisher.official,
    kind: entry.kind,
    keywords: entry.keywords,
    version: latest?.version ?? "",
    source: { type: "npm", label: entry.source.label },
    releases: entry.versions.map((release) => ({
      version: release.version,
      published_at: release.published_at,
      compatible: versionCompatible(release.engines),
      note: versionCompatible(release.engines)
        ? release.changelog_md
        : `需要连接器协议 ${release.engines.connector_protocol}`,
    })),
    changes: [],
    behind: 0,
    homepage: entry.homepage,
  };
}

function publisherOf(manifest: PackageJson): string {
  if (typeof manifest.author === "string" && manifest.author.trim()) {
    return manifest.author.trim();
  }
  if (manifest.author && typeof manifest.author === "object" && "name" in manifest.author) {
    const name = (manifest.author as { name?: unknown }).name;
    if (typeof name === "string" && name.trim()) {
      return name.trim();
    }
  }
  const scope = manifest.name?.startsWith("@") ? manifest.name.slice(1).split("/")[0] : null;
  return scope ?? "";
}

function readPackage(directory: string): PackageJson | null {
  try {
    return JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8")) as PackageJson;
  } catch {
    return null;
  }
}

function pluginPackagesIn(directory: string): string[] {
  if (readPackage(directory)?.regenic?.plugin === true) {
    return [directory];
  }
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    return [];
  }
  return names
    .filter((name) => !name.startsWith(".") && name !== "node_modules")
    .map((name) => path.join(directory, name))
    .filter((child) => readPackage(child)?.regenic?.plugin === true);
}

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", ["-C", cwd, ...args], { timeout: GIT_TIMEOUT_MS }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

async function pullLatest(directory: string): Promise<string> {
  const inside = await git(directory, ["rev-parse", "--is-inside-work-tree"]).catch(() => "");
  if (inside.trim() !== "true") {
    return "";
  }
  const before = (await git(directory, ["rev-parse", "--short", "HEAD"]).catch(() => "")).trim();
  try {
    await git(directory, ["pull", "--ff-only", "--quiet"]);
  } catch (error) {
    const message = error instanceof Error ? error.message.split("\n")[0] : String(error);
    return `拉取最新代码失败，使用本地代码安装：${message}`;
  }
  const after = (await git(directory, ["rev-parse", "--short", "HEAD"]).catch(() => "")).trim();
  return before === after ? `代码已是最新（${after}）` : `已拉取最新代码：${before} → ${after}`;
}

async function buildPackage(directory: string): Promise<string> {
  const manifest = readPackage(directory);
  if (!manifest?.scripts?.build) {
    return "";
  }
  if (!existsSync(path.join(directory, "node_modules"))) {
    return "目录里还没有安装依赖，跳过构建";
  }
  const command = process.platform === "win32" ? "npm.cmd" : "npm";
  return new Promise((resolve, reject) => {
    execFile(
      command,
      ["run", "build", "--silent"],
      { cwd: directory, timeout: BUILD_TIMEOUT_MS, shell: process.platform === "win32", maxBuffer: 4 * 1024 * 1024 },
      (error, _stdout, stderr) => {
        if (error) {
          reject(new ConflictException({
            error: {
              code: "build_failed",
              message: `构建失败：${(stderr || error.message).trim().split("\n").slice(-3).join(" ")}`,
            },
          }));
        } else {
          resolve("已用最新代码重新构建");
        }
      },
    );
  });
}
