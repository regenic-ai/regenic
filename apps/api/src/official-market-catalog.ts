const REGISTRY_URL = "https://registry.npmjs.org/";
const FETCH_TIMEOUT_MS = 15_000;
const MAX_PACKUMENT_BYTES = 5 * 1024 * 1024;
const NPM_PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/u;
const NUMERIC_IDENTIFIER = "(?:0|[1-9]\\d*)";
const PRERELEASE_IDENTIFIER = "(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)";
const SEMVER = new RegExp(
  `^${NUMERIC_IDENTIFIER}\\.${NUMERIC_IDENTIFIER}\\.${NUMERIC_IDENTIFIER}`
    + `(?:-${PRERELEASE_IDENTIFIER}(?:\\.${PRERELEASE_IDENTIFIER})*)?`
    + `(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`,
  "u",
);
const SHA512_INTEGRITY = /^sha512-[A-Za-z0-9+/]+={0,2}$/u;
const OFFICIAL_PUBLISHER = { id: "regenic", name: "Regenic", official: true };

export type OfficialFreshness = "live" | "cached" | "seed" | "mixed";

export interface OfficialCatalogResult {
  document: unknown;
  freshness: OfficialFreshness;
  staleIds: string[];
  pluginsById: Map<string, unknown>;
}

/** Reviewed package names, one per line. Blank lines and # comments are ignored. */
export function parsePackageList(text: string): string[] {
  const packages: string[] = [];
  const seen = new Set<string>();
  for (const [index, raw] of text.split(/\r?\n/u).entries()) {
    const name = raw.trim();
    if (!name || name.startsWith("#")) continue;
    if (!NPM_PACKAGE_NAME.test(name)) {
      throw new Error(`Invalid npm package name on line ${index + 1}: ${name}`);
    }
    if (!seen.has(name)) {
      seen.add(name);
      packages.push(name);
    }
  }
  if (packages.length === 0) {
    throw new Error("The package list contains no npm package names");
  }
  return packages;
}

export function pluginsById(document: unknown): Map<string, unknown> {
  const plugins = isRecord(document) && Array.isArray(document.plugins) ? document.plugins : [];
  const map = new Map<string, unknown>();
  for (const plugin of plugins) {
    if (isRecord(plugin) && typeof plugin.id === "string" && plugin.id) map.set(plugin.id, plugin);
  }
  return map;
}

/**
 * Asks npm for every allowlisted package at once.
 * A package that fails keeps its last result, or the seed entry, and is listed in `staleIds`.
 * The other packages stay on the npm result.
 */
export async function assembleOfficialCatalog(input: {
  packages: string[];
  fetchImpl: typeof fetch;
  previous: Map<string, unknown>;
  seed: Map<string, unknown>;
}): Promise<OfficialCatalogResult> {
  const rows = await Promise.all(input.packages.map(async (name) => {
    try {
      return { name, plugin: await fetchPlugin(name, input.fetchImpl), source: "live" as const };
    } catch (error) {
      console.warn(`regenic connector market: ${name} could not be read from npm`, error);
      const cached = input.previous.get(name);
      if (cached) return { name, plugin: cached, source: "cached" as const };
      const seeded = input.seed.get(name);
      if (seeded) return { name, plugin: seeded, source: "seed" as const };
      return { name, plugin: null, source: "missing" as const };
    }
  }));
  const shown = rows.filter((row) => row.plugin);
  if (shown.length === 0) {
    throw new Error("Official market packages could not be read");
  }
  const pluginsById = new Map(shown.map((row) => [row.name, row.plugin]));
  const staleIds = rows.filter((row) => row.source !== "live").map((row) => row.name);
  const live = rows.some((row) => row.source === "live");
  const freshness: OfficialFreshness = live && staleIds.length > 0
    ? "mixed"
    : live
      ? "live"
      : rows.some((row) => row.source === "cached")
        ? "cached"
        : "seed";
  return {
    document: {
      format: 2,
      title: "Regenic Connectors",
      registries: { npm: REGISTRY_URL },
      featured: [],
      categories: [],
      plugins: shown.map((row) => row.plugin),
    },
    freshness,
    staleIds,
    pluginsById,
  };
}

async function fetchPlugin(name: string, fetchImpl: typeof fetch): Promise<unknown> {
  const response = await fetchImpl(new URL(encodeURIComponent(name), REGISTRY_URL), {
    headers: { accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`Could not read npm package ${name}: HTTP ${response.status}`);
  }
  const packument = await readPackument(response);
  return pluginFromPackument(name, packument);
}

function pluginFromPackument(name: string, packument: unknown): unknown {
  if (!isRecord(packument) || packument.name !== name || !isRecord(packument.versions)) {
    throw new Error(`Invalid npm metadata for ${name}`);
  }
  const releases: Array<Record<string, unknown>> = [];
  let kind: "app" | "connector" | null = null;
  for (const [version, manifest] of Object.entries(packument.versions)) {
    if (!isRecord(manifest)) continue;
    const releaseKind = marketKind(manifest);
    if (!releaseKind) continue;
    const publishedAt = isRecord(packument.time) ? packument.time[version] : undefined;
    const dist = isRecord(manifest.dist) ? manifest.dist : {};
    const usable = usableRelease(name, version, manifest, publishedAt, sha512Integrity(dist.integrity));
    if ("defect" in usable) {
      console.warn(`regenic connector market: skipping ${name}@${version}: ${usable.defect}`);
      continue;
    }
    const { publishedAt: published, integrity } = usable;
    if (kind && kind !== releaseKind) {
      throw new Error(`${name}@${version} changes plugin kind from ${kind} to ${releaseKind}`);
    }
    kind = releaseKind;
    const regenic = manifest.regenic as Record<string, unknown>;
    const summaries = localizedText(regenic.releaseSummaries);
    const permissions = Array.isArray(regenic.permissions)
      ? regenic.permissions.filter((item): item is string => typeof item === "string")
      : [];
    const common = {
      version,
      published_at: new Date(published).toISOString(),
      channel: version.includes("-") ? "beta" : "stable",
      ...(Object.keys(summaries).length > 0 ? { summaries } : {}),
      permissions,
      integrity,
      registry: "npm",
    };
    releases.push(releaseKind === "app"
      ? {
        ...common,
        engines: stringEntries(regenic.engines),
        restart: "none",
        ...(Number.isInteger(regenic.data_version) ? { data_version: regenic.data_version } : {}),
        contributes: { pages: pageEntries(isRecord(regenic.contributes) ? regenic.contributes.pages : undefined) },
      }
      : {
        ...common,
        engines: { connector_protocol: String((regenic.engines as Record<string, unknown>).regenic).trim() },
        restart: "restart_kernel",
        contributes: {
          drivers: [...((regenic.contributes as Record<string, unknown>).drivers as string[])].sort(),
          executors: Array.isArray((regenic.contributes as Record<string, unknown>).executors)
            ? [...((regenic.contributes as Record<string, unknown>).executors as string[])].sort()
            : [],
        },
      });
  }
  releases.sort((left, right) => Date.parse(String(right.published_at)) - Date.parse(String(left.published_at))
    || String(left.version).localeCompare(String(right.version)));
  if (!kind || releases.length === 0) throw new Error(`${name} has no published Regenic plugin releases`);
  const featured = featuredRelease(releases);
  const latest = packument.versions[String(featured.version)];
  if (!isRecord(latest) || !isRecord(latest.regenic)) {
    throw new Error(`${name} has no published Regenic plugin releases`);
  }
  const regenic = latest.regenic;
  const names = localizedText(regenic.displayNames);
  const summaries = localizedText(regenic.summaries);
  const capabilities = localizedLists(regenic.capabilities);
  const dataUse = localizedText(regenic.dataUse);
  const purpose = catalogPurpose(regenic.purpose);
  const connectionMode = catalogConnectionMode(regenic.connectionMode);
  const primary = typeof regenic.primaryConnectorType === "string" ? regenic.primaryConnectorType.trim() : "";
  const description = typeof latest.description === "string" ? latest.description.trim() : "";
  const displayName = typeof regenic.displayName === "string" ? regenic.displayName.trim() : "";
  const categories = Array.isArray(regenic.categories)
    ? regenic.categories.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];
  const legacyIds = Array.isArray(regenic.legacyIds)
    ? regenic.legacyIds.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];
  const homepage = safeWebUrl(latest.homepage) || repositoryUrl(latest.repository);
  return {
    id: name,
    kind,
    ...(purpose ? { purpose } : {}),
    ...(connectionMode ? { connection_mode: connectionMode } : {}),
    ...(primary ? { primary_connector_type: primary } : {}),
    name: displayName || name,
    ...(Object.keys(names).length > 0 ? { names } : {}),
    publisher: OFFICIAL_PUBLISHER,
    summary: description,
    ...(Object.keys(summaries).length > 0 ? { summaries } : {}),
    ...(Object.keys(capabilities).length > 0 ? { capabilities } : {}),
    ...(Object.keys(dataUse).length > 0 ? { data_use: dataUse } : {}),
    categories,
    ...(legacyIds.length > 0 ? { legacy_ids: legacyIds } : {}),
    keywords: Array.isArray(latest.keywords)
      ? [...new Set(latest.keywords.filter((keyword): keyword is string => typeof keyword === "string" && keyword.trim().length > 0))].sort()
      : [],
    ...(homepage ? { homepage } : {}),
    versions: releases,
  };
}

async function readPackument(response: Response): Promise<unknown> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_PACKUMENT_BYTES) {
    throw new Error("npm package metadata exceeds the 5 MiB limit");
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > MAX_PACKUMENT_BYTES) {
    throw new Error("npm package metadata exceeds the 5 MiB limit");
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (error) {
    throw new Error("npm returned invalid UTF-8 JSON package metadata", { cause: error });
  }
}

function usableRelease(
  name: string,
  version: string,
  manifest: Record<string, unknown>,
  publishedAt: unknown,
  integrity: string | undefined,
): { publishedAt: string; integrity: string } | { defect: string } {
  if (manifest.name !== name || manifest.version !== version) {
    return { defect: `npm metadata for ${name}@${version} has a mismatched package identity` };
  }
  if (!SEMVER.test(version)) return { defect: `${name}@${version} is not an exact SemVer version` };
  if (typeof publishedAt !== "string" || !Number.isFinite(Date.parse(publishedAt))) {
    return { defect: `${name}@${version} has no valid npm publish time` };
  }
  if (!integrity) return { defect: `${name}@${version} has no valid SHA-512 npm integrity` };
  return { publishedAt, integrity };
}

/** Newest stable release. A beta is the card only when the package has no stable release. */
function featuredRelease(releases: Array<Record<string, unknown>>): Record<string, unknown> {
  const ranked = [...releases].sort((left, right) => compareSemver(String(right.version), String(left.version)));
  return ranked.find((release) => release.channel === "stable") ?? ranked[0];
}

function compareSemver(left: string, right: string): number {
  const parse = (value: string) => value.split("-")[0].split(".").map((part) => Number(part) || 0);
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff !== 0) return diff;
  }
  const aPre = left.includes("-");
  const bPre = right.includes("-");
  if (aPre !== bPre) return aPre ? -1 : 1;
  return left.localeCompare(right);
}

function marketKind(value: Record<string, unknown>): "app" | "connector" | null {
  const regenic = value.regenic;
  if (!isRecord(regenic) || regenic.plugin !== true) return null;
  const engines = isRecord(regenic.engines) ? regenic.engines : {};
  if (typeof engines.regenic !== "string" || engines.regenic.trim().length === 0) return null;
  if (regenic.kind === "app") return isMarketApp(regenic) ? "app" : null;
  return isMarketConnector(regenic) ? "connector" : null;
}

function isMarketApp(regenic: Record<string, unknown>): boolean {
  const runtime = isRecord(regenic.runtime) ? regenic.runtime : {};
  const start = isRecord(runtime.start) ? runtime.start : {};
  const contributes = isRecord(regenic.contributes) ? regenic.contributes : {};
  return typeof start.command === "string"
    && start.command.trim().length > 0
    && pageEntries(contributes.pages).length > 0;
}

function isMarketConnector(regenic: Record<string, unknown>): boolean {
  const contributes = isRecord(regenic.contributes) ? regenic.contributes : {};
  const drivers = contributes.drivers;
  const executors = contributes.executors;
  return Array.isArray(drivers)
    && drivers.length > 0
    && drivers.every((item) => typeof item === "string" && item.trim().length > 0)
    && (!Array.isArray(executors) || executors.every((item) => typeof item === "string" && item.trim().length > 0));
}

function pageEntries(pages: unknown): Array<{ id: string; nav_label: string; path: string }> {
  if (!Array.isArray(pages)) return [];
  return pages.flatMap((page) => {
    if (!isRecord(page)
      || typeof page.id !== "string" || !page.id.trim()
      || typeof page.nav_label !== "string" || !page.nav_label.trim()
      || typeof page.path !== "string" || !page.path.startsWith("/")) {
      return [];
    }
    return [{ id: page.id, nav_label: page.nav_label, path: page.path }];
  });
}

function localizedText(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(
    Object.entries(value)
      .filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].trim().length > 0)
      .map(([locale, copy]) => [locale, copy.trim()]),
  );
}

function localizedLists(value: unknown): Record<string, string[]> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(
    Object.entries(value)
      .map(([locale, items]) => [
        locale,
        Array.isArray(items)
          ? items.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim())
          : [],
      ])
      .filter((entry) => entry[1].length > 0),
  );
}

function stringEntries(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
}

function catalogPurpose(value: unknown): string {
  return value === "chat" || value === "tasks" || value === "board" || value === "tools" ? value : "";
}

function catalogConnectionMode(value: unknown): string {
  return value === "none" || value === "any" || value === "all" ? value : "";
}

function sha512Integrity(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  for (const token of value.trim().split(/\s+/u)) {
    if (!SHA512_INTEGRITY.test(token)) continue;
    const encoded = token.slice("sha512-".length);
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.byteLength === 64 && bytes.toString("base64") === encoded) return token;
  }
  return undefined;
}

function safeWebUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function repositoryUrl(repository: unknown): string | undefined {
  const value = typeof repository === "string"
    ? repository
    : isRecord(repository) && typeof repository.url === "string" ? repository.url : undefined;
  if (!value) return undefined;
  const normalized = value.replace(/^git\+|\.git$/gu, "");
  if (normalized.startsWith("github:")) return safeWebUrl(`https://github.com/${normalized.slice(7)}`);
  return safeWebUrl(normalized);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
