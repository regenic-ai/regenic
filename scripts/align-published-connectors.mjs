/**
 * Published connector packages ship bundled @regenic/* SDK copies.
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

const scopes = [
  { prefix: "@regenicapi+", dir: "@regenicapi" },
  { prefix: "@regenic-ai+", dir: "@regenic-ai" },
];

for (const entry of readdirSync(pnpmRoot)) {
  const scope = scopes.find((item) => entry.startsWith(item.prefix) && entry.includes("-connector@"));
  if (!scope) {
    continue;
  }
  const packageName = entry.slice(scope.prefix.length).replace(/@[^@]+$/, "");
  const installed = join(
    pnpmRoot,
    entry,
    "node_modules",
    scope.dir,
    packageName,
    "node_modules",
    "@regenic",
  );
  if (existsSync(installed)) {
    rmSync(installed, { recursive: true, force: true });
  }
}
