import { readdir, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { generateMarketIndex, parsePackageList, writeMarketIndex } from "./generate-market-index.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const listPath = resolve(root, "market/connectors.txt");
const indexPath = resolve(root, "market/connectors.json");
const changelogDir = resolve(root, "market/changelogs");
const presentationsPath = resolve(root, "market/presentations.json");

const packages = parsePackageList(await readFile(listPath, "utf8"));
const changelogs = {};
for (const name of await readdir(changelogDir).catch(() => [])) {
  if (!name.endsWith(".md")) continue;
  changelogs[name.slice(0, -3).replaceAll("__", "/")] = await readFile(resolve(changelogDir, name), "utf8");
}
const presentations = JSON.parse(await readFile(presentationsPath, "utf8"));
for (const directory of await readdir(resolve(root, "packages"), { withFileTypes: true })) {
  if (!directory.isDirectory()) continue;
  const file = resolve(root, "packages", directory.name, "package.json");
  const manifest = JSON.parse(await readFile(file, "utf8").catch(() => "null"));
  if (manifest && packages.includes(manifest.name) && manifest.regenic?.plugin === true) {
    presentations[manifest.name] = manifest;
  }
}
const generated = await generateMarketIndex({
  packages,
  title: "Regenic Connectors",
  changelogs,
  presentations,
});
for (const plugin of generated.plugins) {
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
if (process.argv.includes("--write")) {
  await writeMarketIndex(indexPath, generated);
  console.log(`Wrote ${generated.plugins.length} plugin(s) to market/connectors.json.`);
  process.exit(0);
}
const expected = await readFile(indexPath, "utf8");
const actual = `${JSON.stringify(generated, null, 2)}\n`;
if (actual !== expected) {
  throw new Error("market/connectors.json is stale. Regenerate it from market/connectors.txt.");
}
console.log(`Official connector index matches ${packages.length} reviewed package(s).`);
