/**
 * Published @regenicapi/* connectors ship bundled @regenic/* SDK copies.
 * In this monorepo we always resolve those SDKs from workspace packages instead.
 */
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const repo = join(import.meta.dirname, "..");
const workspaceSdk = join(repo, "packages", "connector-contract", "package.json");
if (!existsSync(workspaceSdk)) {
  process.exit(0);
}
const pnpmRoot = join(repo, "node_modules", ".pnpm");
if (!existsSync(pnpmRoot)) {
  process.exit(0);
}

for (const entry of readdirSync(pnpmRoot)) {
  if (!entry.startsWith("@regenicapi+") || !entry.includes("-connector@")) {
    continue;
  }
  const packageName = entry.slice("@regenicapi+".length).replace(/@[^@]+$/, "");
  const installed = join(
    pnpmRoot,
    entry,
    "node_modules",
    "@regenicapi",
    packageName,
    "node_modules",
    "@regenic",
  );
  if (existsSync(installed)) {
    rmSync(installed, { recursive: true, force: true });
  }
}