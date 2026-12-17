import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Injectable, ServiceUnavailableException } from "@nestjs/common";
import { CONNECTOR_PROTOCOL } from "@regenic/domain";
import { parseCatalog } from "@regenic/plugin-manager";
import { assembleOfficialCatalog, parsePackageList, pluginsById } from "./official-market-catalog";

const INDEX_TIMEOUT_MS = 8_000;
const MAX_INDEX_BYTES = 2 * 1024 * 1024;
const MAX_CONNECTORS = 200;
const MAX_RELEASES_PER_CONNECTOR = 100;
const NPM_PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/u;
const SEMVER =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
const SHA512_INTEGRITY = /^sha512-[A-Za-z0-9+/]+={0,2}$/u;
const CACHE_TTL_MS = 60_000;
const OFFICIAL_CACHE_TTL_MS = 15 * 60 * 1000;
const OFFICIAL_CACHE_KEY = "official-npm";
const OFFICIAL_DISK_CACHE = "official-market-cache.json";
const MAX_OFFICIAL_DISK_BYTES = 8 * 1024 * 1024;
/** Reviewed package names. Versions come from npm, not from this file. */
export const OFFICIAL_CONNECTOR_ALLOWLIST_URL =
  "https://raw.githubusercontent.com/regenic-ai/regenic/main/market/connectors.txt";

export type MarketFreshness = "live" | "cached" | "seed" | "mixed";

export interface ConnectorMarketRelease {
  version: string;
  published_at: string;
  engines_regenic: string;
  compatible: boolean;
  integrity: string;
  driver_exports: string[];
  executor_exports: string[];
}

export interface ConnectorMarketItem {
  name: string;
  title: string;
  description: string;
  publisher?: { id: string; name: string; official: boolean };
  author?: string;
  homepage?: string;
  repository?: string;
  keywords: string[];
  versions: ConnectorMarketRelease[];
}

export interface ConnectorMarketView {
  configured: boolean;
  title: string | null;
  connectors: ConnectorMarketItem[];
  /** `cached` and `seed` mean this list is not a current npm result. `mixed` means only `stale_ids` fell back. */
  freshness?: MarketFreshness;
  stale_ids?: string[];
}

interface CacheEntry {
  url: string;
  expiresAt: number;
  document: unknown;
  freshness?: MarketFreshness;
  staleIds?: string[];
  pluginsById?: Map<string, unknown>;
}

interface LocalOfficial {
  document: unknown;
  freshness: MarketFreshness;
  staleIds: string[];
  plugins: Map<string, unknown>;
}

/** The catalog document and the refresh state that belongs to it. */
export interface IndexDocumentRead {
  document: unknown;
  refreshing: boolean;
  freshness: MarketFreshness;
  staleIds: string[];
}

interface OfficialJobResult {
  document: unknown;
  freshness: MarketFreshness;
  staleIds: string[];
}

@Injectable()
export class ConnectorMarketService {
  private cache: CacheEntry | undefined;
  private fetchedUrl: string | null = null;
  private officialJob: Promise<OfficialJobResult> | null = null;
  /** Installed registry package names to read with the allowlist, so a rename still has a version. */
  private officialPackages: string[] = [];
  freshness: MarketFreshness = "live";
  staleIds: string[] = [];
  /** True while a list read returned local data and npm is still in flight. */
  refreshing = false;

  async getMarket(
    refresh = false,
    env: NodeJS.ProcessEnv = process.env,
    fetchImpl: typeof fetch = fetch,
    wait = false,
  ): Promise<ConnectorMarketView> {
    const configuredUrl = env.REGENIC_CONNECTOR_MARKET_INDEX_URL?.trim();
    if (configuredUrl?.toLowerCase() === "off") {
      return { configured: false, title: null, connectors: [] };
    }
    try {
      const read = await this.readIndexDocument(refresh, env, fetchImpl, wait);
      const index = parseMarketIndex(read.document);
      if (this.fetchedUrl) {
        this.cache = {
          url: this.fetchedUrl,
          document: read.document,
          expiresAt: Date.now() + CACHE_TTL_MS,
        };
        this.fetchedUrl = null;
      }
      return {
        configured: true,
        title: index.title,
        connectors: index.connectors,
        freshness: read.freshness,
        stale_ids: read.staleIds,
      };
    } catch (error) {
      this.fetchedUrl = null;
      if (error instanceof ServiceUnavailableException) throw error;
      console.warn("regenic connector market: index request failed", error);
      throw new ServiceUnavailableException({
        error: {
          code: "connector_market_unavailable",
          message: "The connector market is temporarily unavailable.",
        },
      });
    }
  }

  /**
   * Raw catalog JSON. The plugin catalog parses this directly.
   * `wait` blocks on the official npm round already started for a fast read.
   */
  async readIndexDocument(
    refresh = false,
    env: NodeJS.ProcessEnv = process.env,
    fetchImpl: typeof fetch = fetch,
    wait = false,
    additionalPackages: readonly string[] = [],
  ): Promise<IndexDocumentRead> {
    const configuredUrl = env.REGENIC_CONNECTOR_MARKET_INDEX_URL?.trim();
    if (configuredUrl) {
      this.refreshing = false;
      const document = await this.readConfiguredIndex(refresh, configuredUrl, fetchImpl);
      return { document, refreshing: false, freshness: this.freshness, staleIds: [...this.staleIds] };
    }
    return this.readOfficialIndex(refresh, env, fetchImpl, wait, additionalPackages);
  }

  /**
   * Waits until an install can trust the official catalog.
   * An npm round already in progress is joined even when the memory cache is
   * still fresh, so an explicit refresh is not skipped. A deployment that
   * overrides the index does not use that round.
   */
  async settleOfficial(
    env: NodeJS.ProcessEnv = process.env,
    fetchImpl: typeof fetch = fetch,
  ): Promise<void> {
    const configured = env.REGENIC_CONNECTOR_MARKET_INDEX_URL?.trim();
    if (configured) return;
    const pending = this.officialJob;
    if (pending) {
      await pending;
      return;
    }
    if (this.freshOfficial()) return;
    await this.readOfficialIndex(false, env, fetchImpl, true);
  }

  /** Deployment override: a static HTTPS index, cached for one minute. */
  private async readConfiguredIndex(
    refresh: boolean,
    configuredUrl: string,
    fetchImpl: typeof fetch,
  ): Promise<unknown> {
    const url = parseIndexUrl(configuredUrl);
    if (!refresh && this.cache?.url === url.href && this.cache.expiresAt > Date.now()) {
      this.freshness = "live";
      this.staleIds = [];
      this.fetchedUrl = null;
      return this.cache.document;
    }
    try {
      const response = await fetchImpl(url, {
        headers: { accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(INDEX_TIMEOUT_MS),
      });
      if (!response.ok) {
        throw new Error(`Market index returned HTTP ${response.status}`);
      }
      const document = await readIndex(response);
      this.freshness = "live";
      this.staleIds = [];
      this.fetchedUrl = url.href;
      return document;
    } catch (error) {
      console.warn("regenic connector market: index request failed", error);
      if (this.cache?.url === url.href) {
        console.warn("regenic connector market: serving the last saved index");
        this.freshness = "cached";
        this.staleIds = [];
        this.fetchedUrl = null;
        return this.cache.document;
      }
      throw new ServiceUnavailableException({
        error: {
          code: "connector_market_unavailable",
          message: "The connector market is temporarily unavailable.",
        },
      });
    }
  }

  /**
   * Official catalog. A list read returns the newest local document immediately
   * (fresh memory, the last npm snapshot on disk, or the committed seed) and
   * continues one npm round in the background. `refresh` and `wait` join that
   * round instead of starting a second one. A fresh cache still reports
   * `refreshing` when a round is already running, and `wait` joins it.
   * With nothing local, the read waits. A failed round keeps the last success, then the seed.
   */
  private async readOfficialIndex(
    refresh: boolean,
    env: NodeJS.ProcessEnv,
    fetchImpl: typeof fetch,
    wait: boolean,
    additionalPackages: readonly string[] = [],
  ): Promise<IndexDocumentRead> {
    this.noteOfficialPackages(additionalPackages);
    if (!refresh && this.freshOfficial()) {
      const pending = this.officialJob;
      if (wait && pending) {
        const settled = await pending;
        return { ...settled, refreshing: false };
      }
      this.refreshing = pending !== null;
      return {
        document: this.cachedOfficial(),
        refreshing: pending !== null,
        freshness: this.freshness,
        staleIds: [...this.staleIds],
      };
    }
    const local = refresh ? null : await this.localOfficial(env);
    const job = this.startOfficialJob(env, fetchImpl);
    if (refresh || wait || !local) {
      const settled = await job;
      return { ...settled, refreshing: false };
    }
    this.freshness = local.freshness;
    this.staleIds = local.staleIds;
    this.refreshing = true;
    this.fetchedUrl = null;
    return {
      document: local.document,
      refreshing: true,
      freshness: local.freshness,
      staleIds: [...local.staleIds],
    };
  }

  private noteOfficialPackages(names: readonly string[]): void {
    for (const name of names) {
      if (name && !this.officialPackages.includes(name)) this.officialPackages.push(name);
    }
  }

  private freshOfficial(): boolean {
    return this.cache?.url === OFFICIAL_CACHE_KEY && this.cache.expiresAt > Date.now();
  }

  private cachedOfficial(): unknown {
    this.freshness = this.cache?.freshness ?? "live";
    this.staleIds = this.cache?.staleIds ?? [];
    this.fetchedUrl = null;
    return this.cache?.document;
  }

  private startOfficialJob(env: NodeJS.ProcessEnv, fetchImpl: typeof fetch): Promise<OfficialJobResult> {
    if (this.officialJob) return this.officialJob;
    const job = this.runOfficialJob(env, fetchImpl).finally(() => {
      if (this.officialJob === job) this.officialJob = null;
      this.refreshing = false;
    });
    this.officialJob = job;
    return job;
  }

  private async runOfficialJob(env: NodeJS.ProcessEnv, fetchImpl: typeof fetch): Promise<OfficialJobResult> {
    const marketDir = officialMarketDirectory(env);
    const seed = await readOfficialSeed(marketDir);
    const local = await this.localOfficial(env);
    try {
      const text = marketDir
        ? await readFile(path.join(marketDir, "connectors.txt"), "utf8")
        : await readOfficialAllowlist(fetchImpl);
      const assembled = await assembleOfficialCatalog({
        packages: [...new Set([...parsePackageList(text), ...this.officialPackages])],
        fetchImpl,
        previous: local && local.freshness !== "seed" ? local.plugins : new Map(),
        seed: pluginsById(seed),
      });
      this.cache = {
        url: OFFICIAL_CACHE_KEY,
        document: assembled.document,
        expiresAt: Date.now() + OFFICIAL_CACHE_TTL_MS,
        freshness: assembled.freshness,
        staleIds: assembled.staleIds,
        pluginsById: assembled.pluginsById,
      };
      this.freshness = assembled.freshness;
      this.staleIds = assembled.staleIds;
      this.fetchedUrl = null;
      if (assembled.freshness !== "seed") {
        const identity = await marketIdentity(env, text);
        await writeOfficialDisk(env, assembled.document, assembled.staleIds, identity).catch((error: unknown) => {
          console.warn("regenic connector market: did not save the catalog", error);
        });
      }
      return { document: assembled.document, freshness: assembled.freshness, staleIds: assembled.staleIds };
    } catch (error) {
      console.warn("regenic connector market: npm catalog refresh failed", error);
      const disk = this.cache?.url === OFFICIAL_CACHE_KEY ? null : await readOfficialDisk(env);
      const fallback = this.cache?.url === OFFICIAL_CACHE_KEY
        ? { document: this.cache.document, freshness: "cached" as const, staleIds: this.cache.staleIds ?? [] }
        : disk
          ? { document: disk.document, freshness: "cached" as const, staleIds: disk.staleIds }
          : seed
            ? { document: seed, freshness: "seed" as const, staleIds: [] as string[] }
            : null;
      if (!fallback) {
        throw new ServiceUnavailableException({
          error: {
            code: "connector_market_unavailable",
            message: "The connector market is temporarily unavailable.",
          },
        });
      }
      console.warn(`regenic connector market: serving the ${fallback.freshness === "seed" ? "saved seed" : "last npm result"}`);
      this.freshness = fallback.freshness;
      this.staleIds = fallback.staleIds;
      this.fetchedUrl = null;
      return { document: fallback.document, freshness: fallback.freshness, staleIds: fallback.staleIds };
    }
  }

  private async localOfficial(env: NodeJS.ProcessEnv): Promise<LocalOfficial | null> {
    if (this.cache?.url === OFFICIAL_CACHE_KEY) {
      return {
        document: this.cache.document,
        freshness: "cached",
        staleIds: this.cache.staleIds ?? [],
        plugins: this.cache.pluginsById ?? pluginsById(this.cache.document),
      };
    }
    const disk = await readOfficialDisk(env);
    if (disk) {
      return { document: disk.document, freshness: "cached", staleIds: disk.staleIds, plugins: disk.plugins };
    }
    const seed = await readOfficialSeed(officialMarketDirectory(env));
    if (!seed) return null;
    return { document: seed, freshness: "seed", staleIds: [], plugins: pluginsById(seed) };
  }
}

/** Local allowlist when the checkout has one. An explicit repo root is not replaced by this file's neighbor. */
function officialMarketDirectory(env: NodeJS.ProcessEnv): string | null {
  const configured = env.REGENIC_REPO_ROOT?.trim();
  const roots = configured ? [configured] : [path.resolve(__dirname, "../../..")];
  for (const root of roots) {
    const dir = path.join(root, "market");
    if (existsSync(path.join(dir, "connectors.txt"))) return dir;
  }
  return null;
}

async function readOfficialSeed(marketDir: string | null): Promise<unknown | null> {
  if (!marketDir) return null;
  const file = path.join(marketDir, "connectors.json");
  if (!existsSync(file)) return null;
  return JSON.parse(await readFile(file, "utf8")) as unknown;
}

function officialDiskPath(env: NodeJS.ProcessEnv): string | null {
  const directory = env.REGENIC_PLUGIN_DIR?.trim();
  if (!directory) return null;
  return path.join(directory, OFFICIAL_DISK_CACHE);
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Hashes of the shipped allowlist and seed. Both are null when this process has neither file. */
async function localMarketIdentity(env: NodeJS.ProcessEnv): Promise<{ allowlist: string | null; seed: string | null }> {
  const marketDir = officialMarketDirectory(env);
  if (!marketDir) return { allowlist: null, seed: null };
  const allowlistFile = path.join(marketDir, "connectors.txt");
  const seedFile = path.join(marketDir, "connectors.json");
  const allowlist = existsSync(allowlistFile) ? sha256(await readFile(allowlistFile, "utf8")) : null;
  const seed = existsSync(seedFile) ? sha256(await readFile(seedFile, "utf8")) : null;
  return { allowlist, seed };
}

async function marketIdentity(
  env: NodeJS.ProcessEnv,
  allowlistText: string,
): Promise<{ allowlist: string; seed: string | null }> {
  const local = await localMarketIdentity(env);
  return { allowlist: local.allowlist ?? sha256(allowlistText), seed: local.seed };
}

function snapshotMatches(
  parsed: Record<string, unknown>,
  identity: { allowlist: string | null; seed: string | null },
): boolean {
  if (typeof parsed.allowlist_sha256 !== "string") return false;
  const seedHash = parsed.seed_sha256 == null ? null : parsed.seed_sha256;
  if (seedHash !== null && typeof seedHash !== "string") return false;
  if (identity.allowlist === null && identity.seed === null) return true;
  return parsed.allowlist_sha256 === identity.allowlist && seedHash === identity.seed;
}

function usableOfficialDocument(document: unknown): boolean {
  try {
    return parseCatalog(document, { id: "official", label: "npm", rank: "official" }).plugins.length > 0;
  } catch {
    return false;
  }
}

async function readOfficialDisk(env: NodeJS.ProcessEnv): Promise<{
  document: unknown;
  staleIds: string[];
  plugins: Map<string, unknown>;
} | null> {
  const file = officialDiskPath(env);
  if (!file || !existsSync(file)) return null;
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size > MAX_OFFICIAL_DISK_BYTES) {
      await rm(file, { force: true });
      return null;
    }
    const parsed = JSON.parse(await readFile(file, "utf8")) as unknown;
    if (!isRecord(parsed) || parsed.format !== 1 || !usableOfficialDocument(parsed.document)) {
      await rm(file, { force: true });
      return null;
    }
    const identity = await localMarketIdentity(env);
    if (!snapshotMatches(parsed, identity)) return null;
    const staleIds = Array.isArray(parsed.stale_ids)
      ? parsed.stale_ids.filter((id): id is string => typeof id === "string")
      : [];
    return { document: parsed.document, staleIds, plugins: pluginsById(parsed.document) };
  } catch {
    await rm(file, { force: true }).catch(() => undefined);
    return null;
  }
}

async function writeOfficialDisk(
  env: NodeJS.ProcessEnv,
  document: unknown,
  staleIds: string[],
  identity: { allowlist: string; seed: string | null },
): Promise<void> {
  const file = officialDiskPath(env);
  if (!file) return;
  const body = `${JSON.stringify({
    format: 1,
    allowlist_sha256: identity.allowlist,
    seed_sha256: identity.seed,
    stale_ids: staleIds,
    document,
  })}\n`;
  if (Buffer.byteLength(body) > MAX_OFFICIAL_DISK_BYTES) return;
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  try {
    await writeFile(temp, body, { flag: "w" });
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function readOfficialAllowlist(fetchImpl: typeof fetch): Promise<string> {
  const response = await fetchImpl(OFFICIAL_CONNECTOR_ALLOWLIST_URL, {
    headers: { accept: "text/plain" },
    redirect: "error",
    signal: AbortSignal.timeout(INDEX_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`Official package list returned HTTP ${response.status}`);
  }
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_INDEX_BYTES) {
    throw new Error("Official package list exceeds the response size limit");
  }
  const text = await response.text();
  if (Buffer.byteLength(text) > MAX_INDEX_BYTES) {
    throw new Error("Official package list exceeds the response size limit");
  }
  return text;
}

function parseIndexUrl(value: string): URL {
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      throw new Error("Invalid market index URL");
    }
    return url;
  } catch {
    throw new ServiceUnavailableException({
      error: {
        code: "connector_market_misconfigured",
        message: "The connector market index URL must be an HTTPS URL.",
      },
    });
  }
}

async function readIndex(response: Response): Promise<unknown> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_INDEX_BYTES) {
    throw new Error("Market index exceeds the response size limit");
  }
  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error("Market index response is empty");
  }
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > MAX_INDEX_BYTES) {
      await reader.cancel();
      throw new Error("Market index exceeds the response size limit");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new Error("Market index is not valid UTF-8 JSON");
  }
}

function parseMarketIndex(value: unknown): {
  title: string;
  connectors: ConnectorMarketItem[];
} {
  const document = format1Document(value);
  if (!isRecord(document) || document.format !== 1) {
    throw new Error("Unsupported market index format");
  }
  const title = boundedText(document.title, 200);
  if (!title || !Array.isArray(document.connectors) || document.connectors.length > MAX_CONNECTORS) {
    throw new Error("Invalid market index");
  }
  const seen = new Set<string>();
  const connectors = document.connectors.map((item) => {
    if (
      !isRecord(item) ||
      typeof item.name !== "string" ||
      !NPM_PACKAGE_NAME.test(item.name) ||
      seen.has(item.name) ||
      !Array.isArray(item.versions) ||
      item.versions.length === 0 ||
      item.versions.length > MAX_RELEASES_PER_CONNECTOR
    ) {
      throw new Error("Invalid connector entry in market index");
    }
    seen.add(item.name);
    const title = boundedText(item.title, 200) || item.name;
    const description = boundedText(item.description, 2_000) || "";
    const versions = item.versions.map(parseRelease);
    const author = boundedText(item.author, 200);
    const homepage = safeWebUrl(item.homepage);
    const repository = safeWebUrl(item.repository);
    const publisher = isRecord(item.publisher) ? item.publisher : null;
    const publisherId = publisher ? boundedText(publisher.id, 100) : undefined;
    return {
      name: item.name,
      title,
      description,
      ...(publisher && publisherId
        ? {
            publisher: {
              id: publisherId,
              name: boundedText(publisher.name, 200) ?? publisherId,
              official: publisher.official === true,
            },
          }
        : {}),
      ...(author ? { author } : {}),
      ...(homepage ? { homepage } : {}),
      ...(repository ? { repository } : {}),
      keywords: boundedStringList(item.keywords, 50, 100),
      versions,
    };
  });
  return {
    title,
    connectors,
  };
}

/** Format 2 indexes use the plugin catalog shape. The connector installer still wants package name and driver exports. */
function format1Document(value: unknown): unknown {
  if (!isRecord(value) || value.format !== 2 || !Array.isArray(value.plugins)) return value;
  return {
    format: 1,
    title: value.title,
    connectors: value.plugins.filter(
      (plugin) => isRecord(plugin) && plugin.kind !== "app",
    ).map((plugin) => ({
      name: plugin.id,
      title: plugin.name,
      description: plugin.summary,
      publisher: plugin.publisher,
      homepage: plugin.homepage,
      keywords: plugin.keywords,
      versions: (Array.isArray(plugin.versions) ? plugin.versions : [])
        .filter(isRecord)
        .map((release: Record<string, unknown>) => {
          const engines = isRecord(release.engines) ? release.engines : {};
          const contributes = isRecord(release.contributes) ? release.contributes : {};
          return {
            version: release.version,
            published_at: release.published_at,
            engines_regenic: engines.connector_protocol,
            integrity: release.integrity,
            driver_exports: contributes.drivers,
            executor_exports: contributes.executors,
          };
        }),
    })),
  };
}

function parseRelease(value: unknown): ConnectorMarketRelease {
  const driverExports = isRecord(value) && Array.isArray(value.driver_exports)
    ? value.driver_exports.filter(
        (name): name is string =>
          typeof name === "string" && Boolean(boundedText(name, 100)),
      )
    : [];
  const executorExports = isRecord(value) && Array.isArray(value.executor_exports)
    ? value.executor_exports.filter(
        (name): name is string =>
          typeof name === "string" && Boolean(boundedText(name, 100)),
      )
    : [];
  if (
    !isRecord(value) ||
    typeof value.version !== "string" ||
    !SEMVER.test(value.version) ||
    typeof value.published_at !== "string" ||
    !Number.isFinite(Date.parse(value.published_at)) ||
    typeof value.engines_regenic !== "string" ||
    !boundedText(value.engines_regenic, 200) ||
    typeof value.integrity !== "string" ||
    !validIntegrity(value.integrity) ||
    !Array.isArray(value.driver_exports) ||
    driverExports.length === 0 ||
    driverExports.length > 50 ||
    driverExports.length !== value.driver_exports.length ||
    (value.executor_exports !== undefined && !Array.isArray(value.executor_exports)) ||
    executorExports.length > 50 ||
    (Array.isArray(value.executor_exports) &&
      executorExports.length !== value.executor_exports.length)
  ) {
    throw new Error("Invalid connector release in market index");
  }
  return {
    version: value.version,
    published_at: new Date(value.published_at).toISOString(),
    engines_regenic: value.engines_regenic.trim(),
    compatible: value.engines_regenic.trim() === CONNECTOR_PROTOCOL,
    integrity: value.integrity,
    driver_exports: [...new Set(driverExports)].sort(),
    executor_exports: [...new Set(executorExports)].sort(),
  };
}

function validIntegrity(value: string): boolean {
  if (!SHA512_INTEGRITY.test(value)) return false;
  const encoded = value.slice("sha512-".length);
  const bytes = Buffer.from(encoded, "base64");
  return bytes.byteLength === 64 && bytes.toString("base64") === encoded;
}

function safeWebUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    if (
      (url.protocol !== "https:" && url.protocol !== "http:") ||
      url.username ||
      url.password
    ) {
      return undefined;
    }
    return url.href;
  } catch {
    return undefined;
  }
}

function boundedText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text && text.length <= maxLength ? text : undefined;
}

function boundedStringList(
  value: unknown,
  maxItems: number,
  maxLength: number,
): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.flatMap((item) => {
    const text = boundedText(item, maxLength);
    return text ? [text] : [];
  }))].slice(0, maxItems);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
