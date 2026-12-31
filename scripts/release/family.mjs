import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Published SDK packages keep their own version lines. */
export const SDK_DIRECTORIES = [
  "packages/connector-contract",
  "packages/connector-test-utils",
  "packages/plugin-host",
];

const SDK_DIRECTORY_SET = new Set(SDK_DIRECTORIES);

export function readManifest(root, relativePath) {
  const parsed = JSON.parse(readFileSync(join(root, relativePath), "utf8"));
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${relativePath} is not a JSON object`);
  }
  return parsed;
}

export function productManifestPaths(root) {
  const paths = ["package.json"];
  for (const group of ["apps", "packages"]) {
    const groupPath = join(root, group);
    if (!existsSync(groupPath)) continue;
    for (const name of readdirSync(groupPath).sort()) {
      const directory = `${group}/${name}`;
      if (SDK_DIRECTORY_SET.has(directory)) continue;
      const manifestPath = `${directory}/package.json`;
      if (!existsSync(join(root, manifestPath))) continue;
      paths.push(manifestPath);
    }
  }
  return paths;
}

export function sdkManifestPaths() {
  return SDK_DIRECTORIES.map((directory) => `${directory}/package.json`);
}

export function productMembers(root) {
  return productManifestPaths(root).map((manifestPath) => {
    const manifest = readManifest(root, manifestPath);
    return {
      manifestPath,
      name: typeof manifest.name === "string" ? manifest.name : manifestPath,
      version: manifest.version,
    };
  });
}

export function sdkMembers(root) {
  return sdkManifestPaths().map((manifestPath) => {
    const manifest = readManifest(root, manifestPath);
    return {
      manifestPath,
      name: typeof manifest.name === "string" ? manifest.name : manifestPath,
      version: manifest.version,
    };
  });
}
