import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { CONNECTOR_PROTOCOL } from "@regenic/domain";
import {
  DIVERGENCE_NOTICE,
  appPluginInstallError,
  pluginWriteDeniedMessage,
  exportPluginManifest,
  hashText,
  installedPackageDirectory,
  mergeCatalogs,
  installRestartRequired,
  kernelRestartRequired,
  noteLocalDivergence,
  parseCatalog,
  recordInstalledRelease,
  resolveIdentity,
  type Catalog,
  type CatalogPlugin,
  type CatalogSource,
  type PluginEntry,
} from "@regenic/plugin-manager";

import { ConnectorMarketService, type MarketFreshness } from "./connector-market.service";
import { PluginLoadBaseline } from "./plugin-load-baseline";
import { PersonalPluginService } from "./personal-plugin.service";
import { marketInstallRegistry, parseRegistries, readUserNpmrc, stagePluginPackage } from "./plugin-npm";

const NPM_REGISTRY_ORIGIN = "https://registry.npmjs.org";
/** One registry check after the kernel is up, so a release published around startup is visible. */
const MARKET_RECHECK_AFTER_START_MS = 2 * 60 * 1000;

/** True when the startup registry round is due and has not yet returned a registry result. */
export function scheduledRecheckDue(input: {
  recheckAt: number | null;
  done: boolean;
  now: number;
}): boolean {
  return input.recheckAt !== null && !input.done && input.now >= input.recheckAt;
}

/**
 * A forced read counts only when the registry answered.
 * A seed or the previous cache leaves the check pending so the open page can read again.
 */
export function officialRecheckSettled(freshness: string | undefined): boolean {
  return freshness === "live" || freshness === "mixed";
}

const GIT_TIMEOUT_MS = 20_000;
const BUILD_TIMEOUT_MS = 180_000;
const HISTORY_TTL_MS = 30_000;

export type MarketSourceType = "official" | "directory" | "npm";

export interface MarketRelease {
  version: string;
  published_at: string | null;
  compatible: boolean;
  note: string | null;
  changelog: string | null;
  summaries?: Record<string, string>;
  restart: string | null;
  data_version: number | null;
  rollback: "safe" | "backup_required" | "blocked";
  channel: "stable" | "beta";
  permissions: string[];
  plugin_dependencies: string[];
}

export interface MarketChange {
  commit: string;
  date: string;
  subject: string;
}

export interface MarketPlugin {
  id: string;
  name: string;
  names?: Record<string, string>;
  description: string;
  summaries?: Record<string, string>;
  capabilities?: Record<string, string[]>;
  data_use?: Record<string, string>;
  publisher: string;
  official: boolean;
  kind: string;
  purpose: "chat" | "tasks" | "board" | "tools";
  connection_mode: "none" | "any" | "all";
  primary_connector_type: string | null;
  categories: string[];
  keywords: string[];
  icon_url: string | null;
  version: string;
  source: { type: MarketSourceType; label: string; path?: string };
  releases: MarketRelease[];
  changes: MarketChange[];
  behind: number;
  homepage: string | null;
  legacy_ids: string[];
  local_only: boolean;
  install_blocked: string | null;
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
  /** Older files recorded a one-time move. Opening the catalog no longer replaces a directory link. */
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
    displayNames?: Record<string, string>;
    summaries?: Record<string, string>;
    capabilities?: Record<string, string[]>;
    dataUse?: Record<string, string>;
    releaseSummaries?: Record<string, string>;
    purpose?: "chat" | "tasks" | "board" | "tools";
    legacyIds?: string[];
    legacy_ids?: string[];
    connectionMode?: "none" | "any" | "all";
    primaryConnectorType?: string;
    categories?: string[];
    publisher?: string;
    contributes?: { drivers?: unknown; executors?: unknown };
  };
}

@Injectable()
export class PluginMarketService {
  private readonly restartNeeded = new Set<string>();
  private readonly history = new Map<string, { at: number; changes: MarketChange[]; behind: number }>();
  private readonly marketEntries = new Map<string, CatalogPlugin>();
  private recheckTimer: ReturnType<typeof setTimeout> | null = null;
  private recheckAt: number | null = null;
  private recheckDone = false;
  constructor(
    @Inject(PersonalPluginService)
    private readonly plugins: PersonalPluginService,
    @Inject(ConnectorMarketService)
    private readonly npmMarket: ConnectorMarketService,
    @Optional() @Inject(PluginLoadBaseline) private readonly baseline?: PluginLoadBaseline,
  ) {}

  async catalog(refresh = false, env: NodeJS.ProcessEnv = process.env, wait = false): Promise<{
    plugins: MarketPlugin[];
    sources: Array<{ type: MarketSourceType; label: string; path?: string; error?: string; freshness?: MarketFreshness }>;
    freshness?: MarketFreshness;
    stale_ids?: string[];
    refreshing: boolean;
    /** When the kernel will ask the registry again. Absent after that round returns a registry result. */
    recheck_at?: number;
  }> {
    const marketOff = env.REGENIC_CONNECTOR_MARKET_INDEX_URL?.trim().toLowerCase() === "off";
    const due = scheduledRecheckDue({
      recheckAt: this.recheckAt,
      done: this.recheckDone,
      now: Date.now(),
    });
    const force = refresh || (wait && due);
    const seen = new Set<string>();
    const plugins: MarketPlugin[] = [];
    const sources: Array<{ type: MarketSourceType; label: string; path?: string; error?: string; freshness?: MarketFreshness }> = [];

    const catalogs: Catalog[] = [];
    for (const config of lockedMarkets(env)) {
      await this.loadMarket(config, "locked", catalogs, sources);
    }
    for (const config of (await this.readSources(env)).markets ?? []) {
      await this.loadMarket(config, "user", catalogs, sources);
    }
    let officialFreshness: MarketFreshness | undefined;
    let officialStaleIds: string[] | undefined;
    let officialRefreshing = false;
    if (env.REGENIC_CONNECTOR_MARKET_INDEX_URL?.trim().toLowerCase() !== "off") {
      try {
        const read = await this.npmMarket.readIndexDocument(force, env, fetch, wait);
        const document = read.document;
        officialFreshness = read.freshness;
        officialStaleIds = read.staleIds;
        officialRefreshing = read.refreshing;
        const source: CatalogSource = {
          id: "official",
          label: catalogTitle(document) ?? "npm",
          rank: "official",
        };
        catalogs.push(officialPluginCatalog(document, source));
        sources.push({ type: "npm", label: source.label, freshness: officialFreshness });
      } catch (error) {
        sources.push({
          type: "npm",
          label: "npm",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    this.marketEntries.clear();
    const mode = this.plugins.deployment(env);
    for (const entry of mergeCatalogs(catalogs)) {
      this.rememberMarketEntry(entry);
      if (!seen.has(entry.id)) {
        seen.add(entry.id);
        plugins.push(catalogPlugin(entry, mode));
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
    if (this.recheckAt !== null && !this.recheckDone && (marketOff || (force && officialRecheckSettled(officialFreshness)))) {
      this.recheckDone = true;
    }
    const recheckAt = this.recheckDone ? null : this.recheckAt;
    return {
      plugins,
      sources,
      ...(officialFreshness ? { freshness: officialFreshness, stale_ids: officialStaleIds ?? [] } : {}),
      refreshing: officialRefreshing,
      ...(recheckAt !== null ? { recheck_at: recheckAt } : {}),
    };
  }

  async state(env: NodeJS.ProcessEnv = process.env) {
    const base = await this.plugins.managedState();
    const plugins: Record<string, unknown> = {};
    const pluginDir = this.plugins.managedPluginDirectory(env);
    for (const [id, entry] of Object.entries(base.plugins as Record<string, PluginEntry>)) {
      const directory = pluginDir ? installedPackageDirectory(pluginDir, id, entry) : null;
      const manifest = directory ? readPackage(directory) : null;
      const shown = packageTitle(manifest);
      const purpose = manifest?.regenic?.purpose;
      const presentation = packagePresentation(manifest);
      const description = manifest?.description?.trim() ?? "";
      const aliases = publishedAliases(id, entry.aliases, manifest, directory ? readExtensionId(directory) : "");
      // The recorded version waits out the stable window; the UI should show the package that is loaded.
      const activeVersion = typeof manifest?.version === "string" ? manifest.version.trim() : "";
      plugins[id] = {
        ...entry,
        ...(activeVersion ? { version: activeVersion } : {}),
        ...(aliases ? { aliases } : {}),
        runtime: this.plugins.runtime(id, aliases ?? (entry as PluginEntry).aliases),
        ...(shown?.name ? { name: shown.name } : {}),
        ...(shown?.names ? { names: shown.names } : {}),
        ...(description ? { description } : {}),
        ...presentation,
        ...(["chat", "tasks", "board", "tools"].includes(purpose ?? "") ? { purpose } : {}),
      };
    }
    return {
      ...base,
      plugins,
      plugin_dir: this.plugins.managedPluginDirectory(env),
      restart_required: [...this.restartNeeded],
    };
  }

  async exportManifest(_env: NodeJS.ProcessEnv = process.env) {
    const state = await this.plugins.managedState();
    return exportPluginManifest(state.plugins as Record<string, PluginEntry>);
  }

  async install(
    id: string,
    version: string | undefined,
    env: NodeJS.ProcessEnv = process.env,
    authorizeDirectory?: () => Promise<void>,
  ): Promise<MarketInstallResult> {
    const { plugins } = await this.catalog(false, env);
    const item = resolveIdentity(
      id,
      plugins.map((candidate) => ({ ...candidate, aliases: candidate.legacy_ids })),
    );
    if (!item) {
      throw new NotFoundException({
        error: { code: "catalog_plugin_not_found", message: "这个插件不在应用市场里。" },
      });
    }
    const blocked = appPluginInstallError(item.kind, this.plugins.deployment(env));
    if (blocked) {
      throw new ConflictException({ error: { code: blocked.code, message: blocked.message } });
    }
    if (item.source.type === "npm") {
      await this.npmMarket.settleOfficial?.(env);
      const settled = await this.catalog(false, env);
      const current = resolveIdentity(
        id,
        settled.plugins.map((candidate) => ({ ...candidate, aliases: candidate.legacy_ids })),
      ) ?? item;
      return this.installFromMarket(current.id, version, env);
    }

    // Source resolution, rather than the route name, determines directory access.
    if (authorizeDirectory) {
      await authorizeDirectory();
    } else if (this.plugins.deployment(env) === "server") {
      throw new ForbiddenException({ error: {
        code: "server_write_forbidden",
        message: pluginWriteDeniedMessage("machine", "personal"),
      } });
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
    await this.markLocalDivergence(env);
    return this.finish(item.id, entry.version, notes.filter(Boolean), entry);
  }

  /** Downloads, verifies and copy-installs one market release, the same way for every plugin. */
  private async installFromMarket(
    id: string,
    version: string | undefined,
    env: NodeJS.ProcessEnv,
  ): Promise<MarketInstallResult> {
    const entry = this.marketEntries.get(id);
    const release = version
      ? entry?.versions.find((candidate) => candidate.version === version)
      : entry
        ? currentMarketRelease(entry.versions, versionCompatible)
        : undefined;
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
    const sources = await this.readSources(env);
    const aliases = entry.legacy_ids;
    const locked = lockEntry(sources.lock, id, aliases);
    const dependencyLock = await this.dependencyLock(id, env) ?? await this.dependencyLock(aliases[0] ?? "", env);
    const staged = await stagePluginPackage({
      name: entry.id,
      version: release.version,
      integrity: release.integrity,
      registries: sources.registries ?? parseRegistries(env.REGENIC_NPM_REGISTRIES),
      ...(locked?.registry ? { lockedRegistryUrl: locked.registry } : {}),
      ...(dependencyLock ? { dependencyLock } : {}),
      credentials: { npmrc: await readUserNpmrc(env) },
      stagingRoot: path.join(pluginDir, ".staging"),
    }).catch((error: unknown) => {
      throw new ConflictException({
        error: { code: "npm_install_failed", message: error instanceof Error ? error.message : String(error) },
      });
    });
    try {
      const registry = marketInstallRegistry(
        locked?.registry,
        sources.registries ?? parseRegistries(env.REGENIC_NPM_REGISTRIES),
        staged.registry,
      );
      const installed = await this.plugins.installDirectory(staged.directory, "copy", {
        type: "npm",
        registry,
        integrity: release.integrity,
        deps_integrity: dependencyLock ? hashText(dependencyLock) : null,
      });
      await this.markLocalDivergence(env);
      await this.recordMarketInstall(env, {
        id: entry.id,
        aliases,
        version: installed.pending?.to ?? installed.version,
        integrity: release.integrity,
        registry,
        deps_integrity: dependencyLock ? hashText(dependencyLock) : null,
      });
      return this.finish(entry.id, installed.pending?.to ?? installed.version, [], installed);
    } finally {
      await rm(path.dirname(staged.directory), { recursive: true, force: true });
    }
  }

  /**
   * Ask the registry once after startup. The first paint can stay on the saved
   * catalog. A newer published version shows after this round, on the same install path.
   */
  scheduleOfficialRecheck(env: NodeJS.ProcessEnv = process.env): void {
    if (this.recheckTimer || this.recheckAt !== null) return;
    this.recheckAt = Date.now() + MARKET_RECHECK_AFTER_START_MS;
    const timer = setTimeout(() => {
      this.recheckTimer = null;
      if (this.recheckDone) return;
      void this.catalog(true, env).catch((error: unknown) => {
        console.warn("regenic plugin market: scheduled update check failed", error);
      });
    }, MARKET_RECHECK_AFTER_START_MS);
    timer.unref?.();
    this.recheckTimer = timer;
  }

  stopBackground(): void {
    if (this.recheckTimer) clearTimeout(this.recheckTimer);
    this.recheckTimer = null;
    this.recheckAt = null;
    this.recheckDone = false;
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
    this.noteRestart(id, entry);
    return entry;
  }

  async uninstall(id: string, purge: boolean) {
    const state = await this.plugins.managedState();
    const plugins = state.plugins as Record<string, { kind?: string; pending?: { restart?: string } | null; aliases?: string[] }>;
    const match = Object.entries(plugins).find(([key, entry]) =>
      key === id || (entry.aliases ?? []).includes(id)
    );
    await this.plugins.uninstallManaged(id, purge);
    this.noteRestart(match?.[0] ?? id, match?.[1]);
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
    sources: Array<{ type: MarketSourceType; label: string; path?: string; error?: string; freshness?: MarketFreshness }>,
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
    notes: string[],
    entry: { kind?: string; pending?: { to?: string; restart?: string } | null; aliases?: string[] },
  ): MarketInstallResult {
    const restart = installRestartRequired(entry, this.plugins.runtime(id, entry.aliases));
    if (restart) this.restartNeeded.add(id);
    else {
      this.restartNeeded.delete(id);
      this.baseline?.noteHotApplied(id, entry as PluginEntry);
    }
    return { id, version, restart_required: restart, notes };
  }

  private noteRestart(
    id: string,
    entry: { kind?: string; pending?: { restart?: string } | null } | null | undefined,
  ): void {
    if (kernelRestartRequired(entry)) this.restartNeeded.add(id);
    else this.restartNeeded.delete(id);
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
      ...packageTitle(manifest),
      description: manifest.description ?? "",
      ...packagePresentation(manifest),
      publisher: manifest.regenic.publisher ?? publisherOf(manifest),
      official: false,
      kind,
      purpose: manifest.regenic.purpose ?? "tools",
      connection_mode: manifest.regenic.connectionMode ?? (kind === "app" ? "none" : "any"),
      primary_connector_type: manifest.regenic.primaryConnectorType?.trim() || null,
      categories: Array.isArray(manifest.regenic.categories)
        ? manifest.regenic.categories.filter((item): item is string => typeof item === "string")
        : [],
      keywords: Array.isArray(manifest.keywords) ? manifest.keywords.filter((item): item is string => typeof item === "string") : [],
      icon_url: null,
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
        changelog: null,
        ...(manifest.regenic.releaseSummaries
          ? { summaries: localizedText(manifest.regenic.releaseSummaries) }
          : {}),
        restart: null,
        data_version: null,
        rollback: "safe",
        channel: "stable",
        permissions: [],
        plugin_dependencies: [],
      }],
      changes,
      behind,
      homepage: manifest.homepage ?? null,
      legacy_ids: [],
      local_only: appPluginInstallError(kind, this.plugins.deployment()) !== null,
      install_blocked: appPluginInstallError(kind, this.plugins.deployment())?.message
        ?? (this.plugins.deployment() === "server" ? pluginWriteDeniedMessage("machine", "personal") : null),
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

  private async dependencyLock(id: string, env: NodeJS.ProcessEnv): Promise<string | null> {
    const dir = this.plugins.managedPluginDirectory(env);
    if (!dir) return null;
    try {
      const parsed = JSON.parse(await readFile(path.join(dir, "regenic-plugins.lock.json"), "utf8")) as Record<string, unknown>;
      const entry = parsed[id];
      if (typeof entry === "string") return entry;
      return entry && typeof entry === "object" ? JSON.stringify(entry) : null;
    } catch {
      return null;
    }
  }

  private rememberMarketEntry(entry: CatalogPlugin): void {
    this.marketEntries.set(entry.id, entry);
    for (const alias of entry.legacy_ids) {
      if (!this.marketEntries.has(alias)) {
        this.marketEntries.set(alias, entry);
      }
    }
  }

  private async recordMarketInstall(
    env: NodeJS.ProcessEnv,
    install: { id: string; version: string; integrity: string; registry: string | null; deps_integrity: string | null; aliases?: string[] },
  ): Promise<void> {
    const file = this.sourcesPath(env);
    if (!file) return;
    await this.importLegacySources(file);
    let parsed: Parameters<typeof recordInstalledRelease>[0] = { format: 1, mode: "record", plugins: {}, lock: {} };
    if (existsSync(file)) {
      parsed = JSON.parse(await readFile(file, "utf8")) as Parameters<typeof recordInstalledRelease>[0];
    }
    const next = recordInstalledRelease(parsed, install);
    if (next === parsed) return;
    await mkdir(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    await writeFile(temp, `${JSON.stringify(next, null, 2)}\n`);
    await rename(temp, file);
  }

  private async markLocalDivergence(env: NodeJS.ProcessEnv): Promise<void> {
    const file = this.sourcesPath(env);
    if (!file || !existsSync(file)) return;
    const parsed = JSON.parse(await readFile(file, "utf8")) as Parameters<typeof noteLocalDivergence>[0];
    if (parsed.mode !== "authoritative") return;
    const next = noteLocalDivergence(parsed);
    next.plugins = parsed.plugins;
    await writeFile(file, `${JSON.stringify({ ...next, divergence_notice: DIVERGENCE_NOTICE }, null, 2)}\n`);
  }

  private sourcesPath(env: NodeJS.ProcessEnv): string | null {
    const dir = this.plugins.managedPluginDirectory(env);
    return dir ? path.join(dir, "regenic-plugins.json") : null;
  }

  private async readSources(env: NodeJS.ProcessEnv): Promise<SourcesFile & { removed?: string[]; registries?: ReturnType<typeof parseRegistries>; lock?: Record<string, unknown> }> {
    const file = this.sourcesPath(env);
    if (!file) {
      return { directories: [], lock: {} };
    }
    await this.importLegacySources(file);
    try {
      const parsed = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
      const catalogs = Array.isArray(parsed.catalogs) ? parsed.catalogs.filter((item): item is string => typeof item === "string") : [];
      const markets = Array.isArray(parsed.markets)
        ? parsed.markets.filter((item): item is MarketSourceConfig =>
            Boolean(item) && typeof item === "object" && typeof (item as MarketSourceConfig).id === "string" && typeof (item as MarketSourceConfig).url === "string")
        : catalogs.map((url, index) => ({ id: `catalog-${index + 1}`, url }));
      return {
        directories: Array.isArray(parsed.directories) ? parsed.directories.filter((item): item is string => typeof item === "string") : [],
        removed: Array.isArray(parsed.removed) ? parsed.removed.filter((item): item is string => typeof item === "string") : [],
        markets,
        moved_to_market: Array.isArray(parsed.moved_to_market)
          ? parsed.moved_to_market.filter((item): item is string => typeof item === "string")
          : [],
        registries: registriesFrom(parsed.registries, env),
        lock: isRecord(parsed.lock) ? parsed.lock : {},
      };
    } catch {
      return { directories: [], registries: parseRegistries(env.REGENIC_NPM_REGISTRIES), lock: {} };
    }
  }

  private async importLegacySources(manifestPath: string): Promise<void> {
    const legacy = path.join(path.dirname(manifestPath), "sources.json");
    if (existsSync(manifestPath) || !existsSync(legacy)) return;
    const parsed = JSON.parse(await readFile(legacy, "utf8")) as SourcesFile & { removed?: string[] };
    const document = {
      format: 1,
      mode: "record",
      source: null,
      registries: { npm: { url: NPM_REGISTRY_ORIGIN, scopes: [] } },
      catalogs: (parsed.markets ?? []).map((item) => item.url),
      directories: Array.isArray(parsed.directories) ? parsed.directories : [],
      removed: parsed.removed ?? [],
      moved_to_market: parsed.moved_to_market ?? [],
      plugins: {},
      lock: {},
    };
    await mkdir(path.dirname(manifestPath), { recursive: true });
    await writeFile(manifestPath, `${JSON.stringify(document, null, 2)}\n`);
    await rm(legacy, { force: true });
  }

  private async writeSources(value: SourcesFile & { removed?: string[] }, env: NodeJS.ProcessEnv): Promise<void> {
    const file = this.sourcesPath(env);
    if (!file) {
      return;
    }
    let previous: Record<string, unknown> = {};
    try {
      previous = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
    } catch {
      previous = {};
    }
    const catalogs = (value.markets ?? []).map((item) => item.url);
    const document = {
      format: 1,
      mode: previous.mode === "authoritative" ? "authoritative" : "record",
      source: previous.source ?? null,
      diverged: previous.diverged === true,
      divergence_notice: typeof previous.divergence_notice === "string" ? previous.divergence_notice : undefined,
      registries: isRecord(previous.registries) ? previous.registries : registriesDocument(env),
      catalogs,
      directories: value.directories,
      removed: value.removed ?? [],
      moved_to_market: value.moved_to_market ?? [],
      plugins: isRecord(previous.plugins) ? previous.plugins : {},
      lock: isRecord(previous.lock) ? previous.lock : {},
    };
    await mkdir(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    await writeFile(temp, `${JSON.stringify(document, null, 2)}\n`);
    await rename(temp, file);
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function registriesDocument(env: NodeJS.ProcessEnv): Record<string, { url: string; scopes: string[] }> {
  const parsed = parseRegistries(env.REGENIC_NPM_REGISTRIES);
  return Object.fromEntries(parsed.map((item) => [item.id, { url: item.url, scopes: item.scopes }]));
}

function registriesFrom(value: unknown, env: NodeJS.ProcessEnv): ReturnType<typeof parseRegistries> {
  if (!isRecord(value) || Object.keys(value).length === 0) {
    return parseRegistries(env.REGENIC_NPM_REGISTRIES);
  }
  return parseRegistries(JSON.stringify(value));
}

function catalogTitle(document: unknown): string | null {
  if (!document || typeof document !== "object" || Array.isArray(document)) return null;
  const title = (document as { title?: unknown }).title;
  return typeof title === "string" && title.trim() ? title : null;
}

/** The plugin page reads format 2 directly. Every official package can be installed. */
export function officialPluginCatalog(document: unknown, source: CatalogSource): Catalog {
  return parseCatalog(document, source);
}

function versionCompatible(engines: Record<string, string>): boolean {
  return (!engines.connector_protocol || engines.connector_protocol === CONNECTOR_PROTOCOL)
    && (!engines.regenic || engines.regenic === CONNECTOR_PROTOCOL);
}

function incompatibilityNote(release: { engines: Record<string, string> }): string {
  const protocol = release.engines.connector_protocol;
  if (protocol && protocol !== CONNECTOR_PROTOCOL) {
    return `需要连接器协议 ${protocol}`;
  }
  if (release.engines.regenic) {
    return `需要 Regenic ${release.engines.regenic}`;
  }
  return "不支持这台机器的系统";
}

/**
 * The release Add and update install.
 * Versions are newest-first. A compatible stable release wins; a beta is used
 * only when nothing stable fits this Regenic.
 */
export function currentMarketRelease<T extends { channel?: string; engines: Record<string, string> }>(
  versions: readonly T[],
  compatible: (engines: Record<string, string>) => boolean,
): T | undefined {
  return versions.find((release) => release.channel !== "beta" && compatible(release.engines))
    ?? versions.find((release) => compatible(release.engines))
    ?? versions[0];
}

function catalogPlugin(entry: CatalogPlugin, mode: "local" | "server" = "local"): MarketPlugin {
  const latest = currentMarketRelease(entry.versions, versionCompatible);
  const blocked = appPluginInstallError(entry.kind, mode);
  return {
    id: entry.id,
    name: entry.name,
    ...(entry.names ? { names: entry.names } : {}),
    description: entry.summary,
    ...(entry.summaries ? { summaries: entry.summaries } : {}),
    ...(entry.capabilities ? { capabilities: entry.capabilities } : {}),
    ...(entry.data_use ? { data_use: entry.data_use } : {}),
    publisher: entry.publisher.name || (entry.id.startsWith("@") ? entry.id.slice(1).split("/")[0] : ""),
    official: entry.publisher.official,
    kind: entry.kind,
    purpose: entry.purpose,
    connection_mode: entry.connection_mode,
    primary_connector_type: entry.primary_connector_type,
    categories: entry.categories,
    keywords: entry.keywords,
    icon_url: entry.icon_url,
    version: latest?.version ?? "",
    source: { type: "npm", label: entry.source.label },
    legacy_ids: entry.legacy_ids,
    local_only: blocked !== null,
    install_blocked: blocked?.message ?? null,
    releases: entry.versions.map((release) => {
      const compatible = versionCompatible(release.engines);
      return {
        version: release.version,
        published_at: release.published_at,
        compatible,
        note: compatible ? null : incompatibilityNote(release),
        changelog: release.changelog_md,
        ...(release.summaries ? { summaries: release.summaries } : {}),
        restart: release.restart,
        data_version: release.data_version,
        rollback: release.rollback,
        channel: release.channel,
        permissions: release.permissions,
        plugin_dependencies: release.plugin_dependencies,
      };
    }),
    changes: [],
    behind: 0,
    homepage: entry.homepage,
  };
}

function lockEntry(
  lock: Record<string, unknown> | undefined,
  id: string,
  aliases: string[] = [],
): { registry?: string } | null {
  for (const key of [id, ...aliases]) {
    const entry = lock?.[key];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const registry = (entry as { registry?: unknown }).registry;
    return { registry: typeof registry === "string" ? registry : undefined };
  }
  return null;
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

/**
 * Previous names plus the name in the package now on disk. The state key can
 * still be the extension id from an earlier install.
 */
function publishedAliases(
  id: string,
  current: string[] | undefined,
  manifest: PackageJson | null,
  extensionId: string,
): string[] | undefined {
  const names = new Set((current ?? []).filter((name) => name && name !== id));
  if (manifest?.name && manifest.name !== id) names.add(manifest.name);
  for (const legacy of [...(manifest?.regenic?.legacyIds ?? []), ...(manifest?.regenic?.legacy_ids ?? [])]) {
    if (typeof legacy === "string" && legacy.trim() && legacy.trim() !== id) names.add(legacy.trim());
  }
  if (extensionId && extensionId !== id) names.add(extensionId);
  return names.size > 0 ? [...names] : current;
}

function readExtensionId(directory: string): string {
  try {
    const parsed = JSON.parse(readFileSync(path.join(directory, "regenic-extension.json"), "utf8")) as { id?: unknown };
    return typeof parsed.id === "string" ? parsed.id.trim() : "";
  } catch {
    return "";
  }
}

function packageTitle(manifest: PackageJson | null): { name?: string; names?: Record<string, string> } {
  const regenic = manifest?.regenic;
  const names: Record<string, string> = {};
  for (const [locale, value] of Object.entries(regenic?.displayNames ?? {})) {
    if (typeof value === "string" && value.trim()) names[locale] = value.trim();
  }
  const displayName = typeof regenic?.displayName === "string" ? regenic.displayName.trim() : "";
  if (displayName && !names.zh) names.zh = displayName;
  if (Object.keys(names).length === 0) return {};
  return { name: names.zh || displayName || manifest?.name, names };
}

function packagePresentation(manifest: PackageJson | null): {
  summaries?: Record<string, string>;
  capabilities?: Record<string, string[]>;
  data_use?: Record<string, string>;
} {
  const summaries = localizedText(manifest?.regenic?.summaries);
  const capabilities = localizedLists(manifest?.regenic?.capabilities);
  const dataUse = localizedText(manifest?.regenic?.dataUse);
  return {
    ...(Object.keys(summaries).length > 0 ? { summaries } : {}),
    ...(Object.keys(capabilities).length > 0 ? { capabilities } : {}),
    ...(Object.keys(dataUse).length > 0 ? { data_use: dataUse } : {}),
  };
}

function localizedText(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value)
      .filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].trim() !== "")
      .map(([locale, copy]) => [locale, copy.trim()]),
  );
}

function localizedLists(value: unknown): Record<string, string[]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value)
      .map(([locale, items]) => [
        locale,
        Array.isArray(items)
          ? items.filter((item): item is string => typeof item === "string" && item.trim() !== "")
            .map((item) => item.trim())
          : [],
      ] as const)
      .filter((entry) => entry[1].length > 0),
  );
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
