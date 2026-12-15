#!/usr/bin/env node

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";

const REGISTRY_URL = "https://registry.npmjs.org/";
const NUMERIC_IDENTIFIER = "(?:0|[1-9]\\d*)";
const PRERELEASE_IDENTIFIER = "(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)";
const SEMVER = new RegExp(
  `^${NUMERIC_IDENTIFIER}\\.${NUMERIC_IDENTIFIER}\\.${NUMERIC_IDENTIFIER}`
    + `(?:-${PRERELEASE_IDENTIFIER}(?:\\.${PRERELEASE_IDENTIFIER})*)?`
    + `(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`,
  "u",
);
const SHA512_INTEGRITY = /^sha512-[A-Za-z0-9+/]+={0,2}$/u;
const NPM_PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/u;
const MAX_PACKUMENT_BYTES = 5 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 15_000;
/** This index lists only Regenic's own packages; the kernel honors the flag from the official source only. */
const OFFICIAL_PUBLISHER = { id: "regenic", name: "Regenic", official: true };

export function parsePackageList(text) {
  const packages = [];
  const seen = new Set();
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

export async function generateMarketIndex({
  packages,
  title,
  fetchImpl = fetch,
  changelogs,
  presentations = {},
  includeReleaseNotes = true,
}) {
  if (typeof title !== "string" || title.trim().length === 0) {
    throw new Error("Market title is required");
  }
  if (!Array.isArray(packages) || packages.length === 0) {
    throw new Error("At least one npm package is required");
  }
  if (packages.some((name) => typeof name !== "string" || !NPM_PACKAGE_NAME.test(name))) {
    throw new Error("Package names must be valid npm package identifiers");
  }

  const connectors = [];
  for (const name of new Set(packages)) {
    const response = await fetchImpl(
      new URL(encodeURIComponent(name), REGISTRY_URL),
      {
        // The abbreviated install-v1 representation intentionally omits
        // package-defined metadata (including `regenic`) and publish times.
        headers: { accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      },
    );
    if (!response.ok) {
      throw new Error(`Could not read npm package ${name}: HTTP ${response.status}`);
    }
    const packument = await readPackument(response);
    if (!isRecord(packument) || packument.name !== name || !isRecord(packument.versions)) {
      throw new Error(`Invalid npm metadata for ${name}`);
    }

    const releases = [];
    let kind = null;
    for (const [version, manifest] of Object.entries(packument.versions)) {
      const releaseKind = marketKind(manifest);
      if (!releaseKind) continue;
      const publishedAt = packument.time?.[version];
      const usable = usableRelease(
        name,
        version,
        manifest,
        publishedAt,
        sha512Integrity(manifest.dist?.integrity),
      );
      if (usable.defect) {
        console.warn(`regenic connector market: skipping ${name}@${version}: ${usable.defect}`);
        continue;
      }
      const { publishedAt: published, integrity } = usable;
      if (kind && kind !== releaseKind) {
        throw new Error(`${name}@${version} changes plugin kind from ${kind} to ${releaseKind}`);
      }
      kind = releaseKind;
      const notes = includeReleaseNotes
        ? await releaseNotes(name, version, manifest, changelogs, fetchImpl)
        : "";
      if (includeReleaseNotes && !notes) {
        throw new Error(`${name}: CHANGELOG has no section for ${version}`);
      }
      const permissions = Array.isArray(manifest.regenic.permissions)
        ? manifest.regenic.permissions.filter((item) => typeof item === "string")
        : [];
      const releaseSummaries = localizedText(manifest.regenic.releaseSummaries);
      const common = {
        version,
        published_at: new Date(published).toISOString(),
        channel: version.includes("-") ? "beta" : "stable",
      };
      releases.push(releaseKind === "app"
        ? {
          ...common,
          engines: stringEntries(manifest.regenic.engines),
          restart: "none",
          changelog_md: notes,
          ...(Object.keys(releaseSummaries).length > 0 ? { summaries: releaseSummaries } : {}),
          permissions,
          ...(Number.isInteger(manifest.regenic.data_version) ? { data_version: manifest.regenic.data_version } : {}),
          integrity,
          registry: "npm",
          contributes: {
            pages: pageEntries(manifest.regenic.contributes.pages),
          },
        }
        : {
          ...common,
          engines: { connector_protocol: manifest.regenic.engines.regenic.trim() },
          restart: "restart_kernel",
          changelog_md: notes,
          ...(Object.keys(releaseSummaries).length > 0 ? { summaries: releaseSummaries } : {}),
          permissions,
          integrity,
          registry: "npm",
          contributes: {
            drivers: [...manifest.regenic.contributes.drivers].sort(),
            executors: Array.isArray(manifest.regenic.contributes.executors)
              ? [...manifest.regenic.contributes.executors].sort()
              : [],
          },
        });
    }
    releases.sort((left, right) => Date.parse(right.published_at) - Date.parse(left.published_at)
      || left.version.localeCompare(right.version));

    if (releases.length === 0) {
      throw new Error(`${name} has no published Regenic plugin releases`);
    }

    const featured = featuredRelease(releases);
    const latest = packument.versions[featured.version];
    const presentationOverride = isRecord(presentations[name]) ? presentations[name] : {};
    const presentation = { ...latest, ...presentationOverride };
    const presentationRegenic = {
      ...latest.regenic,
      ...(isRecord(presentationOverride.regenic) ? presentationOverride.regenic : {}),
    };
    const displayName = typeof presentationRegenic.displayName === "string"
      ? presentationRegenic.displayName.trim()
      : "";
    const names = localizedNames(presentationRegenic);
    const summaries = localizedText(presentationRegenic.summaries);
    const capabilities = localizedLists(presentationRegenic.capabilities);
    const dataUse = localizedText(presentationRegenic.dataUse);
    const presentedReleaseSummaries = localizedText(
      isRecord(presentationOverride.regenic) ? presentationOverride.regenic.releaseSummaries : undefined,
    );
    if (releases[0] && Object.keys(presentedReleaseSummaries).length > 0) {
      releases[0] = { ...releases[0], summaries: presentedReleaseSummaries };
    }
    const purpose = catalogPurpose(presentationRegenic.purpose);
    const connectionMode = catalogConnectionMode(presentationRegenic.connectionMode);
    const primaryConnectorType = typeof presentationRegenic.primaryConnectorType === "string"
      ? presentationRegenic.primaryConnectorType.trim()
      : "";
    const description = typeof presentation.description === "string" ? presentation.description.trim() : "";
    const categories = Array.isArray(presentationRegenic.categories)
      ? presentationRegenic.categories.filter((item) => typeof item === "string" && item.trim())
      : [];
    const legacyIds = Array.isArray(presentationRegenic.legacyIds)
      ? presentationRegenic.legacyIds.filter((item) => typeof item === "string" && item.trim())
      : [];
    connectors.push({
      id: name,
      kind,
      ...(purpose ? { purpose } : {}),
      ...(connectionMode ? { connection_mode: connectionMode } : {}),
      ...(primaryConnectorType ? { primary_connector_type: primaryConnectorType } : {}),
      name: displayName || name,
      ...(Object.keys(names).length > 0 ? { names } : {}),
      publisher: OFFICIAL_PUBLISHER,
      summary: description,
      ...(Object.keys(summaries).length > 0 ? { summaries } : {}),
      ...(Object.keys(capabilities).length > 0 ? { capabilities } : {}),
      ...(Object.keys(dataUse).length > 0 ? { data_use: dataUse } : {}),
      categories,
      ...(legacyIds.length > 0 ? { legacy_ids: legacyIds } : {}),
      keywords: Array.isArray(presentation.keywords)
        ? [...new Set(presentation.keywords.filter((keyword) => typeof keyword === "string" && keyword.trim()))].sort()
        : [],
      ...(safeWebUrl(presentation.homepage) || repositoryUrl(presentation.repository)
        ? { homepage: safeWebUrl(presentation.homepage) || repositoryUrl(presentation.repository) }
        : {}),
      versions: releases,
    });
  }

  return {
    format: 2,
    title: title.trim(),
    registries: { npm: REGISTRY_URL },
    featured: [],
    categories: [],
    plugins: connectors,
  };
}

export async function writeMarketIndex(outputPath, index) {
  const destination = resolve(outputPath);
  const temporary = `${destination}.${process.pid}.tmp`;
  await mkdir(dirname(destination), { recursive: true });
  try {
    await writeFile(temporary, `${JSON.stringify(index, null, 2)}\n`, "utf8");
    await rename(temporary, destination);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

async function releaseNotes(name, version, manifest, changelogs, fetchImpl) {
  const provided = changelogs?.[name];
  if (typeof provided === "string") {
    return extractChangelog(provided, version);
  }
  const tarball = manifest.dist?.tarball;
  if (typeof tarball !== "string" || !tarball.startsWith("https://")) {
    return null;
  }
  const response = await fetchImpl(tarball, { redirect: "follow", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) {
    throw new Error(`Could not read CHANGELOG for ${name}@${version}: HTTP ${response.status}`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  const text = readTarText(gunzipSync(bytes), "CHANGELOG.md");
  return text ? extractChangelog(text, version) : null;
}

function extractChangelog(markdown, version) {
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
  if (start < 0) return null;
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

function readTarText(buffer, filename) {
  let offset = 0;
  let fallback = null;
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/u, "");
    const prefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/u, "");
    const full = prefix ? `${prefix}/${name}` : name;
    const size = Number.parseInt(header.subarray(124, 136).toString("utf8").replace(/\0.*$/u, "").trim(), 8) || 0;
    const start = offset + 512;
    const parts = full.split("/");
    const packageFile = (full === filename || full.endsWith(`/${filename}`))
      && !parts.includes("PaxHeader")
      && !parts.includes("node_modules");
    if (packageFile) {
      const text = buffer.subarray(start, start + size).toString("utf8");
      if (full === `package/${filename}` || full === filename) return text;
      fallback ??= text;
    }
    offset = start + Math.ceil(size / 512) * 512;
  }
  return fallback;
}

/** "connector", "app", or null when the version is not a market plugin. */
function marketKind(value) {
  if (!isRecord(value)
    || !isRecord(value.regenic)
    || value.regenic.plugin !== true
    || typeof value.regenic.engines?.regenic !== "string"
    || value.regenic.engines.regenic.trim().length === 0) {
    return null;
  }
  if (value.regenic.kind === "app") return isMarketApp(value) ? "app" : null;
  return isMarketConnector(value) ? "connector" : null;
}

function isMarketApp(value) {
  const start = value.regenic.runtime?.start;
  return isRecord(start)
    && typeof start.command === "string"
    && start.command.trim().length > 0
    && Array.isArray(value.regenic.contributes?.pages)
    && pageEntries(value.regenic.contributes.pages).length > 0;
}

function localizedNames(regenic) {
  return localizedText(regenic.displayNames);
}

function localizedText(value) {
  if (!isRecord(value)) return {};
  return Object.fromEntries(
    Object.entries(value)
      .filter((entry) => typeof entry[1] === "string" && entry[1].trim())
      .map(([locale, copy]) => [locale, copy.trim()]),
  );
}

function localizedLists(value) {
  if (!isRecord(value)) return {};
  return Object.fromEntries(
    Object.entries(value)
      .map(([locale, items]) => [
        locale,
        Array.isArray(items)
          ? items.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim())
          : [],
      ])
      .filter(([, items]) => items.length > 0),
  );
}

function catalogPurpose(value) {
  return value === "chat" || value === "tasks" || value === "board" || value === "tools"
    ? value
    : "";
}

function catalogConnectionMode(value) {
  if (value === "none" || value === "any" || value === "all") return value;
  return "";
}

function pageEntries(pages) {
  if (!Array.isArray(pages)) return [];
  return pages
    .filter((page) => isRecord(page)
      && typeof page.id === "string" && page.id.trim()
      && typeof page.nav_label === "string" && page.nav_label.trim()
      && typeof page.path === "string" && page.path.startsWith("/"))
    .map((page) => ({ id: page.id, nav_label: page.nav_label, path: page.path }));
}

function stringEntries(value) {
  if (!isRecord(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry) => typeof entry[1] === "string"));
}

function isMarketConnector(value) {
  return value.regenic.kind !== "app"
    && Array.isArray(value.regenic.contributes?.drivers)
    && value.regenic.contributes.drivers.length > 0
    && value.regenic.contributes.drivers.every((item) => typeof item === "string" && item.trim())
    && (!Array.isArray(value.regenic.contributes?.executors)
      || value.regenic.contributes.executors.every(
        (item) => typeof item === "string" && item.trim(),
      ));
}

function usableRelease(name, version, manifest, publishedAt, integrity) {
  if (manifest.name !== name || manifest.version !== version) {
    return { defect: `npm metadata for ${name}@${version} has a mismatched package identity` };
  }
  if (!SEMVER.test(version)) return { defect: `${name}@${version} is not an exact SemVer version` };
  if (typeof publishedAt !== "string" || !Number.isFinite(Date.parse(publishedAt))) {
    return { defect: `${name}@${version} has no valid npm publish time` };
  }
  if (integrity === undefined) return { defect: `${name}@${version} has no valid SHA-512 npm integrity` };
  return { publishedAt, integrity };
}

/** Newest stable release. A beta is the card only when the package has no stable release. */
function featuredRelease(releases) {
  const ranked = [...releases].sort((left, right) => compareSemver(right.version, left.version));
  return ranked.find((release) => release.channel === "stable") ?? ranked[0];
}

function compareSemver(left, right) {
  const parse = (value) => value.split("-")[0].split(".").map((part) => Number(part) || 0);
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

function sha512Integrity(value) {
  if (typeof value !== "string") return undefined;
  for (const token of value.trim().split(/\s+/u)) {
    if (!SHA512_INTEGRITY.test(token)) continue;
    const encoded = token.slice("sha512-".length);
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.byteLength === 64 && bytes.toString("base64") === encoded) return token;
  }
  return undefined;
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function readPackument(response) {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_PACKUMENT_BYTES) {
    throw new Error("npm package metadata exceeds the 5 MiB limit");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("npm returned an empty package metadata response");
  const chunks = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > MAX_PACKUMENT_BYTES) {
      await reader.cancel();
      throw new Error("npm package metadata exceeds the 5 MiB limit");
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
  } catch (error) {
    throw new Error("npm returned invalid UTF-8 JSON package metadata", { cause: error });
  }
}

function authorName(author) {
  const value = typeof author === "string"
    ? author.trim()
    : isRecord(author) && typeof author.name === "string" ? author.name.trim() : "";
  return value || undefined;
}

function safeWebUrl(value) {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function repositoryUrl(repository) {
  const value = typeof repository === "string" ? repository : repository?.url;
  if (typeof value !== "string") return undefined;
  const normalized = value.replace(/^git\+|\.git$/gu, "");
  if (normalized.startsWith("github:")) return safeWebUrl(`https://github.com/${normalized.slice(7)}`);
  return safeWebUrl(normalized);
}

function argumentsFrom(argv) {
  const options = new Map();
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!key?.startsWith("--") || !value || value.startsWith("--")) {
      throw new Error("Usage: generate-market-index.mjs --input <file> --output <file> --title <title>");
    }
    if (options.has(key)) throw new Error(`Duplicate option: ${key}`);
    options.set(key, value);
  }
  for (const key of options.keys()) {
    if (!["--input", "--output", "--title"].includes(key)) {
      throw new Error(`Unknown option: ${key}`);
    }
  }
  const input = options.get("--input");
  const output = options.get("--output");
  const title = options.get("--title");
  if (!input || !output || !title) {
    throw new Error("Usage: generate-market-index.mjs --input <file> --output <file> --title <title>");
  }
  return { input, output, title };
}

async function main(argv) {
  const options = argumentsFrom(argv);
  const packages = parsePackageList(await readFile(options.input, "utf8"));
  const index = await generateMarketIndex({ packages, title: options.title });
  await writeMarketIndex(options.output, index);
  console.log(`Wrote ${index.plugins.length} plugin(s) to ${resolve(options.output)}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
