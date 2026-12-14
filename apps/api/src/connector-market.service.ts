import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Injectable, ServiceUnavailableException } from "@nestjs/common";
import { CONNECTOR_PROTOCOL } from "@regenic/domain";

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
/** Reviewed package names. Versions come from npm, not from this file. */
export const OFFICIAL_CONNECTOR_ALLOWLIST_URL =
  "https://raw.githubusercontent.com/regenic-ai/regenic/main/market/connectors.txt";

export type MarketFreshness = "live" | "cached" | "seed";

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
  /** `cached` and `seed` mean this list is not a current npm result. */
  freshness?: MarketFreshness;
}

interface CacheEntry {
  url: string;
  expiresAt: number;
  document: unknown;
}

@Injectable()
export class ConnectorMarketService {
  private cache: CacheEntry | undefined;
  private fetchedUrl: string | null = null;
  freshness: MarketFreshness = "live";

  async getMarket(
    refresh = false,
    env: NodeJS.ProcessEnv = process.env,
    fetchImpl: typeof fetch = fetch,
  ): Promise<ConnectorMarketView> {
    const configuredUrl = env.REGENIC_CONNECTOR_MARKET_INDEX_URL?.trim();
    if (configuredUrl?.toLowerCase() === "off") {
      return { configured: false, title: null, connectors: [] };
    }
    try {
      const document = await this.readIndexDocument(refresh, env, fetchImpl);
      const index = parseMarketIndex(document);
      if (this.fetchedUrl) {
        this.cache = {
          url: this.fetchedUrl,
          document,
          expiresAt: Date.now() + CACHE_TTL_MS,
        };
        this.fetchedUrl = null;
      }
      return {
        configured: true,
        title: index.title,
        connectors: index.connectors,
        freshness: this.freshness,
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

  /** Raw catalog JSON. The plugin catalog parses this directly. */
  async readIndexDocument(
    refresh = false,
    env: NodeJS.ProcessEnv = process.env,
    fetchImpl: typeof fetch = fetch,
  ): Promise<unknown> {
    const configuredUrl = env.REGENIC_CONNECTOR_MARKET_INDEX_URL?.trim();
    if (configuredUrl) return this.readConfiguredIndex(refresh, configuredUrl, fetchImpl);
    return this.readOfficialIndex(refresh, env, fetchImpl);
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
      this.fetchedUrl = url.href;
      return document;
    } catch (error) {
      console.warn("regenic connector market: index request failed", error);
      if (this.cache?.url === url.href) {
        console.warn("regenic connector market: serving the last saved index");
        this.freshness = "cached";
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
   * Official catalog: query npm for the reviewed package list.
   * A failed refresh keeps the last success. The committed JSON is only the
   * first-launch seed, used when npm has never succeeded in this process.
   */
  private async readOfficialIndex(
    refresh: boolean,
    env: NodeJS.ProcessEnv,
    fetchImpl: typeof fetch,
  ): Promise<unknown> {
    if (!refresh && this.cache?.url === OFFICIAL_CACHE_KEY && this.cache.expiresAt > Date.now()) {
      this.freshness = "live";
      this.fetchedUrl = null;
      return this.cache.document;
    }
    const marketDir = officialMarketDirectory(env);
    try {
      const document = await buildOfficialIndex(marketDir, env, fetchImpl);
      this.cache = {
        url: OFFICIAL_CACHE_KEY,
        document,
        expiresAt: Date.now() + OFFICIAL_CACHE_TTL_MS,
      };
      this.freshness = "live";
      this.fetchedUrl = null;
      return document;
    } catch (error) {
      console.warn("regenic connector market: npm catalog refresh failed", error);
      if (this.cache?.url === OFFICIAL_CACHE_KEY) {
        console.warn("regenic connector market: serving the last npm result");
        this.freshness = "cached";
        this.fetchedUrl = null;
        return this.cache.document;
      }
      const seed = await readOfficialSeed(marketDir);
      if (seed) {
        console.warn("regenic connector market: serving the saved seed");
        this.freshness = "seed";
        this.fetchedUrl = null;
        return seed;
      }
      throw new ServiceUnavailableException({
        error: {
          code: "connector_market_unavailable",
          message: "The connector market is temporarily unavailable.",
        },
      });
    }
  }
}

interface MarketGenerator {
  parsePackageList: (text: string) => string[];
  generateMarketIndex: (input: {
    packages: string[];
    title: string;
    fetchImpl: typeof fetch;
    includeReleaseNotes: boolean;
  }) => Promise<unknown>;
}

let generatorPromise: Promise<MarketGenerator> | undefined;

function loadMarketGenerator(env: NodeJS.ProcessEnv): Promise<MarketGenerator> {
  if (!generatorPromise) {
    const configured = env.REGENIC_REPO_ROOT?.trim();
    const candidates = [
      configured ? path.join(configured, "scripts/connectors/generate-market-index.mjs") : "",
      path.resolve(__dirname, "../../../scripts/connectors/generate-market-index.mjs"),
    ].filter((file) => file && existsSync(file));
    const file = candidates[0];
    if (!file) {
      return Promise.reject(new Error("Official market generator is not available"));
    }
    // The API compiles to CommonJS, which rewrites import() into require().
    // The generator is ESM, so the real dynamic import has to stay in a string.
    const load = new Function("specifier", "return import(specifier)") as (
      specifier: string,
    ) => Promise<MarketGenerator>;
    generatorPromise = load(pathToFileURL(file).href).catch((error: unknown) => {
      generatorPromise = undefined;
      throw error;
    });
  }
  return generatorPromise;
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

/** Packuments only. Release notes stay in the package summary until a version is opened. */
async function buildOfficialIndex(
  marketDir: string | null,
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch,
): Promise<unknown> {
  const { parsePackageList, generateMarketIndex } = await loadMarketGenerator(env);
  const text = marketDir
    ? await readFile(path.join(marketDir, "connectors.txt"), "utf8")
    : await readOfficialAllowlist(fetchImpl);
  return generateMarketIndex({
    packages: parsePackageList(text),
    title: "Regenic Connectors",
    fetchImpl,
    includeReleaseNotes: false,
  });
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
