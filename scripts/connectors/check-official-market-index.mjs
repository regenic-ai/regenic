import { readdir, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { generateMarketIndex, parsePackageList, writeMarketIndex } from "./generate-market-index.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const listPath = resolve(root, "market/connectors.txt");
const indexPath = resolve(root, "market/connectors.json");
const changelogDir = resolve(root, "market/changelogs");
const presentationsPath = resolve(root, "market/presentations.json");
const live = process.argv.includes("--live");
const write = process.argv.includes("--write");

if (live && write) {
  throw new Error("Use either --live or --write");
}

const packages = parsePackageList(await readFile(listPath, "utf8"));

if (!live && !write) {
  const seed = JSON.parse(await readFile(indexPath, "utf8"));
  checkSeed(packages, seed);
  await checkLocalPackages(packages);
  console.log(`Official package list matches the saved market seed (${packages.length} package(s)).`);
  process.exit(0);
}

const changelogs = {};
const presentations = JSON.parse(await readFile(presentationsPath, "utf8"));
if (write) {
  for (const name of await readdir(changelogDir).catch(() => [])) {
    if (!name.endsWith(".md")) continue;
    changelogs[name.slice(0, -3).replaceAll("__", "/")] = await readFile(resolve(changelogDir, name), "utf8");
  }
  for (const directory of await readdir(resolve(root, "packages"), { withFileTypes: true })) {
    if (!directory.isDirectory()) continue;
    const file = resolve(root, "packages", directory.name, "package.json");
    const manifest = JSON.parse(await readFile(file, "utf8").catch(() => "null"));
    if (manifest && packages.includes(manifest.name) && manifest.regenic?.plugin === true) {
      presentations[manifest.name] = manifest;
    }
  }
}

const generated = await generateMarketIndex({
  packages,
  title: "Regenic Connectors",
  ...(write ? { changelogs, presentations } : { includeReleaseNotes: false }),
});
if (write) {
  checkPluginCopy(generated.plugins);
  await writeMarketIndex(indexPath, generated);
  console.log(`Wrote ${generated.plugins.length} plugin(s) to market/connectors.json.`);
  process.exit(0);
}

const listed = new Set(generated.plugins.map((plugin) => plugin.id));
const missing = packages.filter((name) => !listed.has(name));
if (missing.length > 0) {
  throw new Error(`npm has no Regenic plugin release for ${missing.join(", ")}`);
}
const versions = generated.plugins.map((plugin) => `${plugin.id}@${plugin.versions[0]?.version ?? "?"}`);
console.log(`Official packages are still on npm: ${versions.join(", ")}`);

function checkSeed(allowlist, seed) {
  if (!seed || seed.format !== 2 || !Array.isArray(seed.plugins)) {
    throw new Error("market/connectors.json is not a format 2 market seed");
  }
  const ids = seed.plugins.map((plugin) => plugin?.id).filter((id) => typeof id === "string");
  const listed = new Set(ids);
  const absent = allowlist.filter((name) => !listed.has(name));
  const extra = ids.filter((id) => !allowlist.includes(id));
  if (absent.length > 0 || extra.length > 0) {
    throw new Error(
      `market/connectors.json packages must match market/connectors.txt.`
      + ` Missing: ${absent.join(", ") || "none"}. Extra: ${extra.join(", ") || "none"}.`,
    );
  }
  checkPluginCopy(seed.plugins);
}

function checkPluginCopy(plugins) {
  for (const plugin of plugins) {
    const missing = [
      !plugin.purpose && "purpose",
      !plugin.connection_mode && "connection_mode",
      !plugin.names?.en && "names.en",
      !plugin.names?.zh && "names.zh",
      !plugin.summaries?.en && "summaries.en",
      !plugin.summaries?.zh && "summaries.zh",
      !plugin.capabilities?.en?.length && "capabilities.en",
      !plugin.capabilities?.zh?.length && "capabilities.zh",
      plugin.capabilities?.en?.length > 3 && "capabilities.en (max 3)",
      plugin.capabilities?.zh?.length > 3 && "capabilities.zh (max 3)",
      !plugin.data_use?.en && "data_use.en",
      !plugin.data_use?.zh && "data_use.zh",
      !plugin.versions[0]?.summaries?.en && "latest summaries.en",
      !plugin.versions[0]?.summaries?.zh && "latest summaries.zh",
    ].filter(Boolean);
    if (missing.length > 0) {
      throw new Error(`${plugin.id} is missing Apps metadata: ${missing.join(", ")}`);
    }
  }
}

async function checkLocalPackages(allowlist) {
  for (const directory of await readdir(resolve(root, "packages"), { withFileTypes: true })) {
    if (!directory.isDirectory()) continue;
    const manifest = JSON.parse(
      await readFile(resolve(root, "packages", directory.name, "package.json"), "utf8").catch(() => "null"),
    );
    if (!manifest || !allowlist.includes(manifest.name) || manifest.regenic?.plugin !== true) continue;
    const copy = manifest.regenic;
    const missing = [
      !copy.purpose && "purpose",
      !copy.connectionMode && "connectionMode",
      !copy.displayNames?.en && "displayNames.en",
      !copy.displayNames?.zh && "displayNames.zh",
      !copy.summaries?.en && "summaries.en",
      !copy.summaries?.zh && "summaries.zh",
      !copy.capabilities?.en?.length && "capabilities.en",
      !copy.capabilities?.zh?.length && "capabilities.zh",
      copy.capabilities?.en?.length > 3 && "capabilities.en (max 3)",
      copy.capabilities?.zh?.length > 3 && "capabilities.zh (max 3)",
      !copy.dataUse?.en && "dataUse.en",
      !copy.dataUse?.zh && "dataUse.zh",
      !copy.releaseSummaries?.en && "releaseSummaries.en",
      !copy.releaseSummaries?.zh && "releaseSummaries.zh",
    ].filter(Boolean);
    if (missing.length > 0) {
      throw new Error(`${manifest.name} is missing Apps metadata: ${missing.join(", ")}`);
    }
  }
}
