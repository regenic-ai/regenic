import { identitiesOverlap, mergeIdentity, resolveIdentity } from "./plugin-id";

/** §9 market catalog: format 2 model, format 1 adapter, source precedence, search. */

export type SourceRank = "locked" | "user" | "official";

export interface CatalogSource {
  id: string;
  label: string;
  rank: SourceRank;
}

export interface CatalogVersion {
  version: string;
  published_at: string | null;
  channel: "stable" | "beta";
  engines: Record<string, string>;
  platforms: string[] | null;
  restart: string | null;
  changelog_md: string;
  summaries?: Record<string, string>;
  permissions: string[];
  plugin_dependencies: string[];
  requirements: unknown[];
  data_version: number | null;
  rollback: "safe" | "backup_required" | "blocked";
  registry: string;
  integrity: string | null;
  contributes: Record<string, unknown>;
}

export interface CatalogPlugin {
  id: string;
  kind: string;
  purpose: "chat" | "tasks" | "board" | "tools";
  connection_mode: "none" | "any" | "all";
  primary_connector_type: string | null;
  name: string;
  publisher: { id: string; name: string; official: boolean };
  summary: string;
  description_md: string;
  icon_url: string | null;
  categories: string[];
  keywords: string[];
  homepage: string | null;
  legacy_ids: string[];
  /** Locale-specific titles. `name` stays the default when a locale is missing. */
  names?: Record<string, string>;
  /** Publisher-authored card summaries, capability bullets, and data-use copy. */
  summaries?: Record<string, string>;
  capabilities?: Record<string, string[]>;
  data_use?: Record<string, string>;
  versions: CatalogVersion[];
  source: CatalogSource;
}

export interface Catalog {
  source: CatalogSource;
  title: string;
  categories: Array<{ id: string; label: string }>;
  featured: string[];
  registries: Record<string, string>;
  plugins: CatalogPlugin[];
}

export interface CatalogQuery {
  q?: string;
  kind?: string[];
  category?: string;
  source?: string;
  page?: number;
  page_size?: number;
}

export interface CatalogPage {
  items: CatalogPlugin[];
  total: number;
  page: number;
  page_size: number;
}

export const NO_CHANGELOG = "发布者未提供更新说明";

const RANK_ORDER: Record<SourceRank, number> = { locked: 0, user: 1, official: 2 };

export class CatalogError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CatalogError";
  }
}

/** Reads a format 2 catalog, or adapts a format 1 connector index to the same model. */
export function parseCatalog(data: unknown, source: CatalogSource): Catalog {
  if (!isRecord(data)) {
    throw new CatalogError("market JSON must be an object");
  }
  if (data.format === 1) {
    return adaptFormat1(data, source);
  }
  if (data.format !== 2) {
    throw new CatalogError(`unsupported market format ${String(data.format)}`);
  }
  const plugins = list(data.plugins).map((item) => parsePlugin(item, source));
  return {
    source,
    title: text(data.title) || source.label,
    categories: list(data.categories)
      .filter(isRecord)
      .map((item) => ({ id: text(item.id), label: text(item.label) || text(item.id) }))
      .filter((item) => item.id),
    featured: strings(data.featured),
    registries: isRecord(data.registries)
      ? Object.fromEntries(Object.entries(data.registries).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
      : {},
    plugins: absorbPlugins(plugins),
  };
}

function parsePlugin(value: unknown, source: CatalogSource): CatalogPlugin {
  if (!isRecord(value) || !text(value.id)) {
    throw new CatalogError("plugin entry needs an id");
  }
  const id = text(value.id);
  const versions = list(value.versions).map((item) => parseVersion(item, id));
  if (versions.length === 0) {
    throw new CatalogError(`${id} has no versions`);
  }
  const publisher = isRecord(value.publisher) ? value.publisher : {};
  return {
    id,
    kind: text(value.kind) || "connector",
    purpose: catalogPurpose(value.purpose),
    connection_mode: connectionMode(value.connection_mode, text(value.kind) || "connector"),
    primary_connector_type: text(value.primary_connector_type) || null,
    name: text(value.name) || id,
    publisher: {
      id: text(publisher.id),
      name: text(publisher.name) || text(publisher.id),
      official: source.rank === "official" && publisher.official === true,
    },
    summary: text(value.summary),
    description_md: text(value.description_md),
    icon_url: text(value.icon_url) || null,
    categories: strings(value.categories),
    keywords: strings(value.keywords),
    homepage: text(value.homepage) || null,
    legacy_ids: [...new Set([...strings(value.legacy_ids), ...strings(value.legacyIds)])].filter((item) => item !== id),
    ...localizedNames(value.names),
    ...localizedText(value.summaries, "summaries"),
    ...localizedLists(value.capabilities, "capabilities"),
    ...localizedText(value.data_use, "data_use"),
    versions: sortVersions(versions),
    source,
  };
}

function parseVersion(value: unknown, id: string): CatalogVersion {
  if (!isRecord(value) || !text(value.version)) {
    throw new CatalogError(`${id} has a version without a version number`);
  }
  const engines = isRecord(value.engines)
    ? Object.fromEntries(Object.entries(value.engines).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
    : {};
  const rollback = value.rollback === "backup_required" || value.rollback === "blocked" ? value.rollback : "safe";
  return {
    version: text(value.version),
    published_at: text(value.published_at) || null,
    channel: value.channel === "beta" ? "beta" : "stable",
    engines,
    platforms: Array.isArray(value.platforms) ? strings(value.platforms) : null,
    restart: text(value.restart) || null,
    changelog_md: text(value.changelog_md) || NO_CHANGELOG,
    ...localizedText(value.summaries, "summaries"),
    permissions: strings(value.permissions),
    plugin_dependencies: strings(value.plugin_dependencies),
    requirements: list(value.requirements),
    data_version: typeof value.data_version === "number" ? value.data_version : null,
    rollback,
    registry: text(value.registry) || "npm",
    integrity: text(value.integrity) || null,
    contributes: isRecord(value.contributes) ? value.contributes : {},
  };
}

function adaptFormat1(data: Record<string, unknown>, source: CatalogSource): Catalog {
  const plugins = list(data.connectors).map((item) => {
    if (!isRecord(item) || !text(item.name)) {
      throw new CatalogError("connector entry needs a name");
    }
    const id = text(item.name);
    const versions = list(item.versions).map((release) => {
      if (!isRecord(release) || !text(release.version)) {
        throw new CatalogError(`${id} has a release without a version`);
      }
      const engine = text(release.engines_regenic);
      const engines: Record<string, string> = engine ? { connector_protocol: engine } : {};
      return {
        version: text(release.version),
        published_at: text(release.published_at) || null,
        channel: "stable" as const,
        engines,
        platforms: null,
        restart: "restart_kernel",
        changelog_md: NO_CHANGELOG,
        permissions: [],
        plugin_dependencies: [],
        requirements: [],
        data_version: null,
        rollback: "safe" as const,
        registry: "npm",
        integrity: text(release.integrity) || null,
        contributes: {
          drivers: strings(release.driver_exports),
          executors: strings(release.executor_exports),
        },
      };
    });
    const author = text(item.author);
    const publisher = isRecord(item.publisher) ? item.publisher : {};
    return {
      id,
      kind: "connector",
      purpose: "tools" as const,
      connection_mode: "any" as const,
      primary_connector_type: null,
      name: text(item.title) || id,
      publisher: {
        id: text(publisher.id) || author,
        name: text(publisher.name) || text(publisher.id) || author,
        official: source.rank === "official" && publisher.official === true,
      },
      summary: text(item.description),
      description_md: "",
      icon_url: null,
      categories: [],
      keywords: strings(item.keywords),
      homepage: text(item.homepage) || text(item.repository) || null,
      legacy_ids: [],
      versions: sortVersions(versions),
      source,
    };
  });
  return {
    source,
    title: text(data.title) || source.label,
    categories: [],
    featured: [],
    registries: { npm: "https://registry.npmjs.org/" },
    plugins: absorbPlugins(plugins),
  };
}

/**
 * §9.3: one entry per plugin identity. Locked sources win in their given order,
 * then user sources, then official. `legacy_ids` collapse a renamed package
 * (for example `@regenicapi/feishu-connector` → `@regenic/feishu-connector`)
 * onto the higher-ranked current id.
 */
export function mergeCatalogs(catalogs: Catalog[]): CatalogPlugin[] {
  const ordered = catalogs
    .map((catalog, index) => ({ catalog, index }))
    .sort((a, b) => RANK_ORDER[a.catalog.source.rank] - RANK_ORDER[b.catalog.source.rank] || a.index - b.index);
  const seen: CatalogPlugin[] = [];
  for (const { catalog } of ordered) {
    for (const plugin of catalog.plugins) {
      absorbPlugin(seen, plugin);
    }
  }
  return seen;
}

/** Look up a catalog plugin by its current package name or a previous name. */
export function findCatalogPlugin(plugins: CatalogPlugin[], requested: string): CatalogPlugin | undefined {
  return resolveIdentity(
    requested,
    plugins.map((plugin) => ({ ...plugin, aliases: plugin.legacy_ids })),
  );
}

/** `/kind:connector /category:crm /source:acme words` → query. */
export function parseSearchText(input: string): CatalogQuery {
  const query: CatalogQuery = {};
  const words: string[] = [];
  for (const token of input.trim().split(/\s+/).filter(Boolean)) {
    const match = token.match(/^\/(kind|category|source):(.+)$/);
    if (!match) {
      words.push(token);
      continue;
    }
    const [, key, value] = match;
    if (key === "kind") {
      query.kind = [...(query.kind ?? []), value];
    } else if (key === "category") {
      query.category = value;
    } else {
      query.source = value;
    }
  }
  if (words.length > 0) {
    query.q = words.join(" ");
  }
  return query;
}

export function searchCatalog(plugins: CatalogPlugin[], query: CatalogQuery): CatalogPage {
  const pageSize = Math.max(1, Math.min(query.page_size ?? 50, 200));
  const page = Math.max(1, query.page ?? 1);
  const needle = query.q?.trim().toLowerCase() ?? "";
  const matched = plugins.filter((plugin) => {
    if (query.kind?.length && !query.kind.includes(plugin.kind)) return false;
    if (query.category && !plugin.categories.includes(query.category)) return false;
    if (query.source && plugin.source.id !== query.source) return false;
    if (!needle) return true;
    const haystack = [
      plugin.id,
      plugin.name,
      plugin.summary,
      plugin.publisher.name,
      ...Object.values(plugin.names ?? {}),
      ...Object.values(plugin.summaries ?? {}),
      ...Object.values(plugin.capabilities ?? {}).flat(),
      ...Object.values(plugin.data_use ?? {}),
      ...plugin.legacy_ids,
      ...plugin.keywords,
    ]
      .join("\n")
      .toLowerCase();
    return needle.split(/\s+/).every((word) => haystack.includes(word));
  });
  return {
    items: matched.slice((page - 1) * pageSize, page * pageSize),
    total: matched.length,
    page,
    page_size: pageSize,
  };
}

/**
 * One row per plugin identity. The current npm name wins when a later entry
 * lists an earlier id in `legacy_ids`; otherwise the first (higher-rank) row
 * keeps its metadata and collects the other names as aliases.
 */
function absorbPlugins(plugins: CatalogPlugin[]): CatalogPlugin[] {
  const seen: CatalogPlugin[] = [];
  for (const plugin of plugins) {
    absorbPlugin(seen, plugin);
  }
  return seen;
}

function absorbPlugin(seen: CatalogPlugin[], plugin: CatalogPlugin): void {
  const existing = seen.find((item) => identitiesOverlap(
    { id: item.id, aliases: item.legacy_ids },
    { id: plugin.id, aliases: plugin.legacy_ids },
  ));
  if (!existing) {
    seen.push({ ...plugin, legacy_ids: [...plugin.legacy_ids] });
    return;
  }
  const pluginIsCurrent = plugin.legacy_ids.includes(existing.id) && !existing.legacy_ids.includes(plugin.id);
  const canonical = pluginIsCurrent ? plugin.id : existing.id;
  const aliases = mergeIdentity(
    { id: canonical, aliases: existing.legacy_ids },
    { id: plugin.id, aliases: plugin.legacy_ids },
  );
  if (pluginIsCurrent && existing.source.id === plugin.source.id) {
    const index = seen.indexOf(existing);
    seen[index] = { ...plugin, id: canonical, legacy_ids: aliases };
    return;
  }
  existing.id = canonical;
  existing.legacy_ids = aliases;
}

function sortVersions(versions: CatalogVersion[]): CatalogVersion[] {
  return [...versions].sort((a, b) => compareSemver(b.version, a.version));
}

export function compareSemver(left: string, right: string): number {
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function localizedNames(value: unknown): { names?: Record<string, string> } {
  return localizedText(value, "names");
}

function localizedText<K extends string>(
  value: unknown,
  key: K,
): { [P in K]?: Record<string, string> } {
  if (!isRecord(value)) return {};
  const entries = Object.fromEntries(
    Object.entries(value)
      .filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].trim() !== "")
      .map(([locale, copy]) => [locale, copy.trim()]),
  );
  return Object.keys(entries).length > 0 ? { [key]: entries } as { [P in K]?: Record<string, string> } : {};
}

function localizedLists<K extends string>(
  value: unknown,
  key: K,
): { [P in K]?: Record<string, string[]> } {
  if (!isRecord(value)) return {};
  const entries = Object.fromEntries(
    Object.entries(value)
      .map(([locale, items]) => [locale, strings(items)] as const)
      .filter(([, items]) => items.length > 0),
  );
  return Object.keys(entries).length > 0 ? { [key]: entries } as { [P in K]?: Record<string, string[]> } : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function strings(value: unknown): string[] {
  return list(value).filter((item): item is string => typeof item === "string" && item.trim() !== "").map((item) => item.trim());
}

function catalogPurpose(value: unknown): CatalogPlugin["purpose"] {
  return value === "chat" || value === "tasks" || value === "board" || value === "tools"
    ? value
    : "tools";
}

function connectionMode(value: unknown, kind: string): CatalogPlugin["connection_mode"] {
  if (value === "none" || value === "any" || value === "all") return value;
  return kind === "app" ? "none" : "any";
}
