import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export function pluginManifestJson(index: number): string {
  return `${JSON.stringify({
    name: `@bench/plugin-${index}`,
    version: "1.0.0",
    regenic: { protocol: "0.3.0", contributions: [] },
  }, null, 2)}\n`;
}

export async function writePluginManifests(root: string, pluginCount: number): Promise<void> {
  for (let index = 0; index < pluginCount; index += 1) {
    const directory = join(root, `plugin-${index}`);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "package.json"), pluginManifestJson(index));
  }
}

export interface BenchPluginInventoryItem {
  id: string;
  origin: "first_party" | "extra";
  status: "ready";
  package_name: string;
}

/**
 * Extra plugins from disk plus optional first-party stubs, sorted the same way
 * as API `listPluginInventory` (first_party then id). plugin-perf does not
 * import the API.
 */
export async function listBenchInventory(
  root: string,
  firstParty = 0,
): Promise<BenchPluginInventoryItem[]> {
  const extras: BenchPluginInventoryItem[] = [];
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      const text = await readFile(join(root, entry.name, "package.json"), "utf8");
      const manifest = JSON.parse(text) as { name?: string; regenic?: { protocol?: string } };
      if (typeof manifest.name !== "string" || !manifest.regenic?.protocol) continue;
      extras.push({
        id: manifest.name,
        origin: "extra",
        status: "ready",
        package_name: manifest.name,
      });
    } catch {
      continue;
    }
  }
  const first = Array.from({ length: firstParty }, (_, index) => ({
    id: `first-party-${index}`,
    origin: "first_party" as const,
    status: "ready" as const,
    package_name: `@regenic/first-${index}`,
  }));
  return [...first, ...extras].sort((left, right) => {
    if (left.origin !== right.origin) {
      return left.origin === "first_party" ? -1 : 1;
    }
    return left.id.localeCompare(right.id);
  });
}

export async function countPluginManifests(root: string): Promise<number> {
  const entries = await readdir(root, { withFileTypes: true });
  let loaded = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      const text = await readFile(join(root, entry.name, "package.json"), "utf8");
      const manifest = JSON.parse(text) as { name?: string; regenic?: { protocol?: string } };
      if (typeof manifest.name === "string" && manifest.regenic?.protocol) loaded += 1;
    } catch {
      continue;
    }
  }
  return loaded;
}
