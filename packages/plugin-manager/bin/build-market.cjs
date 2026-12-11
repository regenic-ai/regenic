#!/usr/bin/env node
// Build a format 2 market JSON from package directories.
//   node build-market.cjs <config.json> <out.json>
// Exits non-zero, writing nothing, when a version has no release notes.
const { readFileSync, writeFileSync, renameSync } = require("node:fs");
const { dirname, resolve } = require("node:path");
const { buildMarket } = require("../dist/market-build.js");

const [configPath, outPath] = process.argv.slice(2);
if (!configPath || !outPath) {
  console.error("usage: build-market <config.json> <out.json>");
  process.exit(2);
}
const config = JSON.parse(readFileSync(configPath, "utf8"));
buildMarket(config, dirname(resolve(configPath))).then((market) => {
  const tmp = `${outPath}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(market, null, 2)}\n`);
  renameSync(tmp, outPath);
}, (error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
