import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { readManifest } from "./manifest";

/**
 * The section for `version` from a Keep-a-Changelog style file, without its
 * heading. Accepts `## 1.2.0`, `## [1.2.0] - date`, `## v1.2.0`.
 */
export function extractChangelog(markdown: string, version: string): string | null {
  const lines = markdown.split(/\r?\n/);
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const heading = new RegExp(`^(#{1,6})\\s*\\[?v?${escaped}\\]?(?=\\s|$|\\s*-)`);
  let level = 0;
  let start = -1;
  for (let index = 0; index < lines.length; index += 1) {
    const match = lines[index].match(heading);
    if (match) {
      level = match[1].length;
      start = index + 1;
      break;
    }
  }
  if (start < 0) {
    return null;
  }
  let end = lines.length;
  for (let index = start; index < lines.length; index += 1) {
    const match = lines[index].match(/^(#{1,6})\s/);
    if (match && match[1].length <= level) {
      end = index;
      break;
    }
  }
  const body = lines.slice(start, end).join("\n").trim();
  return body || null;
}

export interface MarketBuildConfig {
  title: string;
  registries?: Record<string, string>;
  categories?: Array<{ id: string; label: string }>;
  featured?: string[];
  plugins: Array<{
    dir: string;
    name?: string;
    summary?: string;
    purpose?: "chat" | "tasks" | "board" | "tools";
    connection_mode?: "none" | "any" | "all";
    primary_connector_type?: string;
    summaries?: Record<string, string>;
    capabilities?: Record<string, string[]>;
    data_use?: Record<string, string>;
    publisher: { id: string; name: string; official?: boolean };
    categories?: string[];
    registry?: string;
    integrity?: string;
    changelog_md?: string;
  }>;
}

export class MarketBuildError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MarketBuildError";
  }
}

/** Builds a format 2 market JSON. Every version must carry release notes. */
export async function buildMarket(config: MarketBuildConfig, baseDir = process.cwd()): Promise<Record<string, unknown>> {
  const plugins = [];
  for (const item of config.plugins) {
    const dir = resolve(baseDir, item.dir);
    const manifest = await readManifest(dir);
    const pkg = JSON.parse(await readFile(join(dir, "package.json"), "utf8")) as {
      description?: string;
      keywords?: string[];
      homepage?: string;
      regenic?: {
        changelog?: string;
        permissions?: string[];
        summaries?: Record<string, string>;
        capabilities?: Record<string, string[]>;
        dataUse?: Record<string, string>;
        releaseSummaries?: Record<string, string>;
        purpose?: "chat" | "tasks" | "board" | "tools";
        connectionMode?: "none" | "any" | "all";
        primaryConnectorType?: string;
        contributes?: Record<string, unknown>;
      };
    };
    let changelog = item.changelog_md?.trim() || null;
    if (!changelog) {
      const file = join(dir, pkg.regenic?.changelog ?? "CHANGELOG.md");
      const markdown = await readFile(file, "utf8").catch(() => null);
      if (markdown === null) {
        throw new MarketBuildError(`${manifest.id}: ${file} not found`);
      }
      changelog = extractChangelog(markdown, manifest.version);
      if (!changelog) {
        throw new MarketBuildError(`${manifest.id}: CHANGELOG has no section for ${manifest.version}`);
      }
    }
    plugins.push({
      id: manifest.id,
      kind: manifest.kind,
      ...(item.purpose ?? pkg.regenic?.purpose
        ? { purpose: item.purpose ?? pkg.regenic?.purpose }
        : {}),
      ...(item.connection_mode ?? pkg.regenic?.connectionMode
        ? { connection_mode: item.connection_mode ?? pkg.regenic?.connectionMode }
        : {}),
      ...(item.primary_connector_type ?? pkg.regenic?.primaryConnectorType
        ? { primary_connector_type: item.primary_connector_type ?? pkg.regenic?.primaryConnectorType }
        : {}),
      name: item.name ?? manifest.id,
      publisher: { official: false, ...item.publisher },
      summary: item.summary ?? pkg.description ?? "",
      ...(item.summaries ?? pkg.regenic?.summaries
        ? { summaries: item.summaries ?? pkg.regenic?.summaries }
        : {}),
      ...(item.capabilities ?? pkg.regenic?.capabilities
        ? { capabilities: item.capabilities ?? pkg.regenic?.capabilities }
        : {}),
      ...(item.data_use ?? pkg.regenic?.dataUse
        ? { data_use: item.data_use ?? pkg.regenic?.dataUse }
        : {}),
      categories: item.categories ?? [],
      keywords: pkg.keywords ?? [],
      ...(pkg.homepage ? { homepage: pkg.homepage } : {}),
      versions: [{
        version: manifest.version,
        published_at: new Date().toISOString(),
        channel: "stable",
        engines: manifest.engines ? { regenic: manifest.engines } : {},
        platforms: manifest.platforms ?? null,
        restart: manifest.restart ?? null,
        changelog_md: changelog,
        ...(pkg.regenic?.releaseSummaries ? { summaries: pkg.regenic.releaseSummaries } : {}),
        permissions: pkg.regenic?.permissions ?? [],
        requirements: Array.isArray(manifest.requirements) ? manifest.requirements : [],
        data_version: manifest.dataVersion,
        rollback: manifest.rollback,
        registry: item.registry ?? "npm",
        ...(item.integrity ? { integrity: item.integrity } : {}),
        contributes: pkg.regenic?.contributes ?? {},
      }],
    });
  }
  return {
    format: 2,
    title: config.title,
    updated_at: new Date().toISOString(),
    registries: config.registries ?? { npm: "https://registry.npmjs.org/" },
    featured: config.featured ?? [],
    categories: config.categories ?? [],
    plugins,
  };
}
