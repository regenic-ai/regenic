import { readdir, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { generateMarketIndex, parsePackageList, writeMarketIndex } from "./generate-market-index.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const listPath = resolve(root, "market/connectors.txt");
const indexPath = resolve(root, "market/connectors.json");
const changelogDir = resolve(root, "market/changelogs");

const packages = parsePackageList(await readFile(listPath, "utf8"));
const changelogs = {};
for (const name of await readdir(changelogDir).catch(() => [])) {
  if (!name.endsWith(".md")) continue;
  changelogs[name.slice(0, -3).replaceAll("__", "/")] = await readFile(resolve(changelogDir, name), "utf8");
}
const generated = await generateMarketIndex({
  packages,
  title: "Regenic Connectors",
  changelogs,
});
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
