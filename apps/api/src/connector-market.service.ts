import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Injectable, ServiceUnavailableException } from "@nestjs/common";
import { CONNECTOR_PROTOCOL } from "@regenic/domain";
import { BUILTIN_CONNECTOR_SPECS } from "@regenic/connector-host";

const BUILTIN_MARKET_IDS = new Set<string>(BUILTIN_CONNECTOR_SPECS);

const INDEX_TIMEOUT_MS = 8_000;
const MAX_INDEX_BYTES = 2 * 1024 * 1024;
const MAX_CONNECTORS = 200;
const MAX_RELEASES_PER_CONNECTOR = 100;
const NPM_PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/u;
const SEMVER =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
const SHA512_INTEGRITY = /^sha512-[A-Za-z0-9+/]+={0,2}$/u;
const CACHE_TTL_MS = 60_000;
export const OFFICIAL_CONNECTOR_MARKET_INDEX_URL =
  "https://raw.githubusercontent.com/regenic-ai/regenic/main/market/connectors.json";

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
      return { configured: true, title: index.title, connectors: index.connectors };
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

  /** Raw index JSON, including format 2 changelogs. The plugin catalog parses this directly. */
  async readIndexDocument(
    refresh = false,
    env: NodeJS.ProcessEnv = process.env,
    fetchImpl: typeof fetch = fetch,
  ): Promise<unknown> {
    const configuredUrl = env.REGENIC_CONNECTOR_MARKET_INDEX_URL?.trim();
    const repoIndex = configuredUrl ? null : repoMarketIndex(env);
    if (repoIndex) {
      this.fetchedUrl = null;
      return JSON.parse(await readFile(repoIndex, "utf8"));
    }
    const url = parseIndexUrl(configuredUrl || OFFICIAL_CONNECTOR_MARKET_INDEX_URL);
    if (!refresh && this.cache?.url === url.href && this.cache.expiresAt > Date.now()) {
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
      this.fetchedUrl = url.href;
      return document;
    } catch (error) {
      console.warn("regenic connector market: index request failed", error);
      if (this.cache?.url === url.href) {
        console.warn("regenic connector market: serving stale index");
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
}

/** A source checkout reads the official index it ships with, not the copy on GitHub main. */
function repoMarketIndex(env: NodeJS.ProcessEnv): string | null {
  const root = env.REGENIC_REPO_ROOT?.trim();
  const file = root ? path.join(root, "market", "connectors.json") : null;
  return file && existsSync(file) ? file : null;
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
    connectors: connectors.filter((connector) => !BUILTIN_MARKET_IDS.has(connector.name)),
  };
}

/** Format 2 indexes use the plugin catalog shape. The connector installer still wants package name and driver exports. */
function format1Document(value: unknown): unknown {
  if (!isRecord(value) || value.format !== 2 || !Array.isArray(value.plugins)) return value;
  return {
    format: 1,
    title: value.title,
    connectors: value.plugins.filter(isRecord).map((plugin) => ({
      name: plugin.id,
      title: plugin.name,
      description: plugin.summary,
      publisher: plugin.publisher,
      homepage: plugin.homepage,
      keywords: plugin.keywords,
      versions: (Array.isArray(plugin.versions) ? plugin.versions : []).filter(isRecord).map((release) => {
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
