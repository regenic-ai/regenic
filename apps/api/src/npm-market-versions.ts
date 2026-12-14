import { autoUpdateDecision, compareSemver, effectiveRestart, type ManagedRelease } from "@regenic/plugin-manager";

/** How often a running app asks npm for newer versions of installed plugins. */
export const NPM_RELEASE_REFRESH_MS = 5 * 60 * 60 * 1000;
const FAILURE_RETRY_MS = 5 * 60 * 1000;
const REGISTRY_URL = "https://registry.npmjs.org/";
const FETCH_TIMEOUT_MS = 15_000;
const MAX_PACKUMENT_BYTES = 5 * 1024 * 1024;
const NPM_PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/u;
const STABLE_SEMVER = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;
const SHA512_INTEGRITY = /^sha512-[A-Za-z0-9+/]+={0,2}$/u;

export interface HotRelease {
  version: string;
  compatible: boolean;
  restart: string | null;
  published_at?: string | null;
  kind?: string;
  data_version?: number | null;
  rollback?: ManagedRelease["rollback"];
  permissions?: string[];
  plugin_dependencies?: string[];
}

interface LivePackage {
  name?: string;
  names?: Record<string, string>;
  versions: Record<string, unknown>[];
}

export interface NpmReleaseRefreshOptions {
  force?: boolean;
  /** When set, only these package ids are fetched. Others keep the last result. */
  ids?: string[];
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  now?: () => number;
  intervalMs?: number;
}

/** Official packages still come from the market index. Their versions are read from npm. */
export function npmReleaseRefreshDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.REGENIC_NPM_RELEASE_REFRESH?.trim().toLowerCase() === "off"
    || env.REGENIC_CONNECTOR_MARKET_INDEX_URL?.trim().toLowerCase() === "off";
}

/** Runs `work` after `previous` settles, including when `previous` failed. */
export function runAfterSettled<T>(previous: Promise<void>, work: () => Promise<T>): Promise<T> {
  return previous.then(work, work);
}

/**
 * Newest compatible release to install.
 * A kernel-restart release is included only when the user asked to check.
 * A quiet inbox is not an idle kernel, so scheduled checks leave those updates for the banner.
 */
export function selectNpmUpdate(
  installedVersion: string,
  releases: HotRelease[],
  options: { kernel?: boolean } = {},
): string | null {
  const latest = releases.find((release) => release.compatible);
  if (!latest) return null;
  if (latest.restart !== "none" && options.kernel !== true) return null;
  if (compareSemver(latest.version, installedVersion) <= 0) return null;
  return latest.version;
}

/**
 * Version to install now.
 * Scheduled checks use the restart the kernel will actually require, then the
 * same refusal rules as `plugins update --all`. A check the user started may
 * stage a kernel restart. It still refuses a data migration, a new permission,
 * a rollback that needs confirmation, a new plugin dependency, or an
 * authoritative manifest.
 */
export function chooseNpmUpdate(
  installedVersion: string,
  installed: ManagedRelease,
  releases: HotRelease[],
  options: { kernel?: boolean; authoritative?: boolean } = {},
): string | null {
  const normalized = releases.map((release) => ({
    ...release,
    restart: effectiveRestart(release.kind ?? installed.kind ?? "connector", release.restart ?? undefined),
  }));
  const version = selectNpmUpdate(installedVersion, normalized, { kernel: options.kernel });
  if (!version) return null;
  const chosen = normalized.find((release) => release.version === version);
  if (!chosen) return null;
  const decision = autoUpdateDecision(
    installed,
    {
      version: chosen.version,
      kind: chosen.kind ?? installed.kind,
      data_version: chosen.data_version,
      rollback: chosen.rollback,
      restart: chosen.restart,
      permissions: chosen.permissions,
      plugin_dependencies: chosen.plugin_dependencies,
    },
    {
      policy: options.kernel === true ? "all" : "no_restart",
      authoritative: options.authoritative === true,
    },
  );
  return decision.install ? version : null;
}

/** Remembers npm releases for five hours and overlays them onto the official market document. */
export class NpmReleaseRefresh {
  private fetchedAt = new Map<string, number>();
  private failedAt = new Map<string, number>();
  private live = new Map<string, LivePackage>();
  private tail: Promise<void> = Promise.resolve();

  restore(state: unknown): void {
    if (!isRecord(state) || !isRecord(state.packages)) return;
    for (const [id, value] of Object.entries(state.packages)) {
      if (!isRecord(value) || !Array.isArray(value.versions) || typeof value.fetchedAt !== "number") continue;
      this.fetchedAt.set(id, value.fetchedAt);
      this.live.set(id, {
        ...(text(value.name) ? { name: text(value.name) } : {}),
        ...(isRecord(value.names) ? { names: localizedText(value.names) } : {}),
        versions: value.versions.filter(isRecord),
      });
    }
  }

  /** True after npm has described this exact release. A failed check keeps the last success. */
  hasLiveRelease(id: string, version: string): boolean {
    const found = this.live.get(id);
    if (!found) return false;
    return found.versions.some((item) => text(item.version) === version);
  }

  snapshot(): { packages: Record<string, unknown> } {
    const packages: Record<string, unknown> = {};
    for (const [id, item] of this.live) {
      packages[id] = { ...item, fetchedAt: this.fetchedAt.get(id) ?? null };
    }
    return { packages };
  }

  async apply(document: unknown, options: NpmReleaseRefreshOptions = {}): Promise<unknown> {
    if (npmReleaseRefreshDisabled(options.env ?? process.env)) return document;
    const ids = options.ids ?? npmPackageIds(document);
    const due = options.force ? ids : ids.filter((id) => this.due(id, options));
    if (due.length > 0) await this.load(due, options);
    return mergeNpmVersions(document, this.live);
  }

  private due(id: string, options: NpmReleaseRefreshOptions): boolean {
    const now = options.now?.() ?? Date.now();
    const interval = options.intervalMs ?? NPM_RELEASE_REFRESH_MS;
    const fetched = this.fetchedAt.get(id);
    if (fetched !== undefined && now - fetched < interval) return false;
    const failed = this.failedAt.get(id);
    return failed === undefined || now - failed >= FAILURE_RETRY_MS;
  }

  private load(ids: string[], options: NpmReleaseRefreshOptions): Promise<void> {
    const run = this.tail.then(() => this.fetchAll(ids, options));
    this.tail = run.catch(() => undefined);
    return run;
  }

  private async fetchAll(ids: string[], options: NpmReleaseRefreshOptions): Promise<void> {
    const fetchImpl = options.fetchImpl ?? fetch;
    const now = options.now?.() ?? Date.now();
    await Promise.all(ids.map(async (id) => {
      try {
        const live = await fetchPackageReleases(id, fetchImpl);
        if (live) this.live.set(id, live);
        this.fetchedAt.set(id, now);
        this.failedAt.delete(id);
      } catch (error) {
        this.failedAt.set(id, now);
        console.warn(
          "regenic plugin market: npm version check failed",
          id,
          error instanceof Error ? error.message : error,
        );
      }
    }));
  }
}

/** Official npm ids to refresh for these install keys, including a renamed package's legacy id. */
export function canonicalNpmPackageIds(document: unknown, keys: readonly string[]): string[] {
  const official = new Set(npmPackageIds(document));
  const wanted = new Set(keys);
  const ids = new Set<string>();
  for (const key of wanted) {
    if (official.has(key)) ids.add(key);
  }
  if (!isRecord(document) || !Array.isArray(document.plugins)) return [...ids];
  for (const plugin of document.plugins) {
    if (!isRecord(plugin) || typeof plugin.id !== "string" || !official.has(plugin.id)) continue;
    const aliases = Array.isArray(plugin.legacy_ids) ? plugin.legacy_ids : [];
    if (aliases.some((alias) => typeof alias === "string" && wanted.has(alias))) ids.add(plugin.id);
  }
  return [...ids];
}

export function npmPackageIds(document: unknown): string[] {
  if (!isRecord(document) || !Array.isArray(document.plugins)) return [];
  const ids: string[] = [];
  for (const plugin of document.plugins) {
    if (!isRecord(plugin) || typeof plugin.id !== "string" || !NPM_PACKAGE_NAME.test(plugin.id)) continue;
    const versions = Array.isArray(plugin.versions) ? plugin.versions : [];
    const fromNpm = versions.length === 0 || versions.some((item) =>
      isRecord(item) && (item.registry === undefined || item.registry === "npm"));
    if (fromNpm) ids.push(plugin.id);
  }
  return ids;
}

export function mergeNpmVersions(document: unknown, live: Map<string, LivePackage>): unknown {
  if (!isRecord(document) || !Array.isArray(document.plugins) || live.size === 0) return document;
  return {
    ...document,
    plugins: document.plugins.map((plugin) => mergePlugin(plugin, live)),
  };
}

function mergePlugin(plugin: unknown, live: Map<string, LivePackage>): unknown {
  if (!isRecord(plugin) || typeof plugin.id !== "string") return plugin;
  const found = live.get(plugin.id);
  if (!found) return plugin;
  const liveByVersion = new Map(found.versions.filter(isRecord).map((item) => [text(item.version), item]));
  const existing = Array.isArray(plugin.versions) ? plugin.versions.filter(isRecord) : [];
  const merged = existing.map((item) => applyNpmSafety(item, liveByVersion.get(text(item.version))));
  const seen = new Set(merged.map((item) => text(item.version)));
  const added = found.versions.filter((item) => !seen.has(text(item.version)));
  const names = {
    ...(isRecord(plugin.names) ? localizedText(plugin.names) : {}),
    ...(found.names ?? {}),
  };
  return {
    ...plugin,
    ...(found.name ? { name: found.name } : {}),
    ...(Object.keys(names).length > 0 ? { names } : {}),
    versions: [...added, ...merged],
  };
}

/** Indexed rows keep their changelog. npm supplies the fields that decide whether an update may install. */
function applyNpmSafety(indexed: Record<string, unknown>, live: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!live) return indexed;
  const next: Record<string, unknown> = { ...indexed };
  if ("restart" in live) next.restart = live.restart;
  if ("rollback" in live) next.rollback = live.rollback;
  if ("data_version" in live) next.data_version = live.data_version;
  else delete next.data_version;
  if ("plugin_dependencies" in live) next.plugin_dependencies = live.plugin_dependencies;
  else delete next.plugin_dependencies;
  if ("permissions" in live) next.permissions = live.permissions;
  else delete next.permissions;
  return next;
}

async function fetchPackageReleases(name: string, fetchImpl: typeof fetch): Promise<LivePackage | null> {
  const response = await fetchImpl(new URL(encodeURIComponent(name), REGISTRY_URL), {
    headers: { accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  const packument = await readJson(response, MAX_PACKUMENT_BYTES);
  if (!isRecord(packument) || packument.name !== name || !isRecord(packument.versions)) return null;
  const versions: Record<string, unknown>[] = [];
  let latestManifest: Record<string, unknown> | null = null;
  for (const [version, manifest] of Object.entries(packument.versions)) {
    if (!isRecord(manifest)) continue;
    const publishedAt = isRecord(packument.time) ? text(packument.time[version]) : "";
    const release = releaseFromManifest(name, version, manifest, publishedAt);
    if (!release) continue;
    versions.push(release);
    if (!latestManifest || compareSemver(version, text(latestManifest.version)) > 0) {
      latestManifest = manifest;
    }
  }
  if (!latestManifest || versions.length === 0) return null;
  return { ...presentationOf(latestManifest), versions };
}

function releaseFromManifest(
  name: string,
  version: string,
  manifest: Record<string, unknown>,
  publishedAt: string,
): Record<string, unknown> | null {
  const kind = marketKind(manifest);
  if (!kind || !STABLE_SEMVER.test(version)) return null;
  if (manifest.name !== name || manifest.version !== version) return null;
  if (!Number.isFinite(Date.parse(publishedAt))) return null;
  const integrity = sha512Integrity(isRecord(manifest.dist) ? manifest.dist.integrity : undefined);
  if (!integrity || !isRecord(manifest.regenic)) return null;
  const regenic = manifest.regenic;
  const summaries = localizedText(regenic.releaseSummaries);
  const permissions = Array.isArray(regenic.permissions)
    ? regenic.permissions.filter((item): item is string => typeof item === "string")
    : [];
  const dependencies = dependencyIds(regenic.plugin_dependencies);
  const rollback = regenic.rollback === "backup_required" || regenic.rollback === "blocked"
    ? regenic.rollback
    : "safe";
  const release: Record<string, unknown> = {
    version,
    published_at: new Date(publishedAt).toISOString(),
    channel: "stable",
    restart: effectiveRestart(kind, typeof regenic.restart === "string" ? regenic.restart : undefined),
    rollback,
    changelog_md: Object.values(summaries)[0] || "Published on npm.",
    ...(Object.keys(summaries).length > 0 ? { summaries } : {}),
    permissions,
    ...(dependencies.length > 0 ? { plugin_dependencies: dependencies } : {}),
    ...(Number.isInteger(regenic.data_version) ? { data_version: regenic.data_version } : {}),
    integrity,
    registry: "npm",
  };
  if (kind === "app") {
    const contributes = isRecord(regenic.contributes) ? regenic.contributes : {};
    return {
      ...release,
      engines: stringEntries(regenic.engines),
      contributes: { pages: pageEntries(contributes.pages) },
    };
  }
  const engines = isRecord(regenic.engines) ? regenic.engines : {};
  const contributes = isRecord(regenic.contributes) ? regenic.contributes : {};
  return {
    ...release,
    engines: { connector_protocol: text(engines.regenic) },
    contributes: {
      drivers: strings(contributes.drivers).sort(),
      executors: strings(contributes.executors).sort(),
    },
  };
}

function presentationOf(manifest: Record<string, unknown>): { name?: string; names?: Record<string, string> } {
  const regenic = isRecord(manifest.regenic) ? manifest.regenic : {};
  const names = localizedText(regenic.displayNames);
  const displayName = text(regenic.displayName);
  if (displayName && !names.zh) names.zh = displayName;
  return {
    ...(displayName || names.zh ? { name: names.zh || displayName } : {}),
    ...(Object.keys(names).length > 0 ? { names } : {}),
  };
}

function marketKind(value: Record<string, unknown>): "app" | "connector" | null {
  if (!isRecord(value.regenic) || value.regenic.plugin !== true) return null;
  const engines = isRecord(value.regenic.engines) ? value.regenic.engines : {};
  if (!text(engines.regenic)) return null;
  if (value.regenic.kind === "app") return isMarketApp(value.regenic) ? "app" : null;
  return isMarketConnector(value.regenic) ? "connector" : null;
}

function isMarketApp(regenic: Record<string, unknown>): boolean {
  const runtime = isRecord(regenic.runtime) ? regenic.runtime : {};
  const start = isRecord(runtime.start) ? runtime.start : {};
  const contributes = isRecord(regenic.contributes) ? regenic.contributes : {};
  return text(start.command).length > 0 && pageEntries(contributes.pages).length > 0;
}

function isMarketConnector(regenic: Record<string, unknown>): boolean {
  if (regenic.kind === "app") return false;
  const contributes = isRecord(regenic.contributes) ? regenic.contributes : {};
  const drivers = strings(contributes.drivers);
  const executors = Array.isArray(contributes.executors) ? strings(contributes.executors) : [];
  return drivers.length > 0
    && (!Array.isArray(contributes.executors) || executors.length === contributes.executors.length);
}

function pageEntries(pages: unknown): Array<{ id: string; nav_label: string; path: string }> {
  if (!Array.isArray(pages)) return [];
  return pages
    .filter((page) => isRecord(page) && text(page.id) && text(page.nav_label) && text(page.path).startsWith("/"))
    .map((page) => ({ id: text(page.id), nav_label: text(page.nav_label), path: text(page.path) }));
}

function dependencyIds(value: unknown): string[] {
  if (Array.isArray(value)) return strings(value);
  if (!isRecord(value)) return [];
  return Object.keys(value).map((key) => key.trim()).filter(Boolean);
}

function sha512Integrity(value: unknown): string | null {
  if (typeof value !== "string") return null;
  for (const token of value.trim().split(/\s+/u)) {
    if (!SHA512_INTEGRITY.test(token)) continue;
    const encoded = token.slice("sha512-".length);
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.byteLength === 64 && bytes.toString("base64") === encoded) return token;
  }
  return null;
}

async function readJson(response: Response, limit: number): Promise<unknown> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) {
    throw new Error("npm metadata is too large");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("npm metadata is empty");
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > limit) {
      await reader.cancel();
      throw new Error("npm metadata is too large");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

function stringEntries(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

function localizedText(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(
    Object.entries(value)
      .filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].trim() !== "")
      .map(([locale, copy]) => [locale, copy.trim()]),
  );
}

function strings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => text(item)).filter(Boolean);
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
