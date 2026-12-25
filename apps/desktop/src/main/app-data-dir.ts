import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { encodePluginId, resolvePluginDataRoot } from "@regenic/plugin-manager";

const UNSAFE_ID = /[\\/]/u;

/** Same plugin data root the kernel App Host uses. */
export function hostedAppPluginDataRoot(
  pluginDir: string,
  dataRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const next = { ...env };
  if (!next.REGENIC_PLUGIN_DATA_ROOT?.trim()) {
    const database = next.REGENIC_DATABASE?.trim();
    if (!database || database.includes("://")) {
      next.REGENIC_DATABASE = join(dataRoot, "regenic.db");
    }
  }
  return resolvePluginDataRoot(next, pluginDir);
}

/** Kernel App Host path: `{pluginDataRoot}/extensions/{extensionId}`. */
export function hostedAppDataDir(pluginDir: string, dataRoot: string, extensionId: string): string {
  return join(hostedAppPluginDataRoot(pluginDir, dataRoot), "extensions", safeExtensionId(extensionId));
}

/** Path this desktop host used before it matched the kernel App Host. */
export function legacyDesktopAppDataDir(dataRoot: string, extensionId: string): string {
  return join(dataRoot, "extensions", safeExtensionId(extensionId));
}

export function adoptLegacyDesktopAppData(
  pluginDir: string,
  dataRoot: string,
  extensionId: string,
): string {
  const dataDir = hostedAppDataDir(pluginDir, dataRoot, extensionId);
  const legacy = legacyDesktopAppDataDir(dataRoot, extensionId);
  if (legacy === dataDir || !existsSync(legacy) || pluginManagerOwns(pluginDir, dataRoot, legacy)) {
    mkdirSync(dataDir, { recursive: true });
    return dataDir;
  }
  if (!directoryHasEntries(dataDir)) {
    mkdirSync(join(dataDir, ".."), { recursive: true });
    try {
      renameSync(legacy, dataDir);
    } catch {
      cpSync(legacy, dataDir, { recursive: true });
    }
  }
  mkdirSync(dataDir, { recursive: true });
  return dataDir;
}

export function purgeHostedAppData(
  pluginDir: string,
  dataRoot: string,
  extensionIds: string[],
): void {
  const seen = new Set<string>();
  for (const extensionId of extensionIds) {
    if (!extensionId || seen.has(extensionId) || !isSafeExtensionId(extensionId)) continue;
    seen.add(extensionId);
    const canonical = hostedAppDataDir(pluginDir, dataRoot, extensionId);
    rmSync(canonical, { recursive: true, force: true });
    const legacy = legacyDesktopAppDataDir(dataRoot, extensionId);
    if (legacy !== canonical && !pluginManagerOwns(pluginDir, dataRoot, legacy)) {
      rmSync(legacy, { recursive: true, force: true });
    }
  }
}

function isSafeExtensionId(extensionId: string): boolean {
  const id = extensionId.trim();
  return Boolean(id) && id !== "." && id !== ".." && !UNSAFE_ID.test(id);
}

function safeExtensionId(extensionId: string): string {
  const id = extensionId.trim();
  if (!isSafeExtensionId(id)) {
    throw new Error("invalid extension id");
  }
  return id;
}

function directoryHasEntries(directory: string): boolean {
  try {
    return readdirSync(directory).length > 0;
  } catch {
    return false;
  }
}

function pluginManagerOwns(pluginDir: string, dataRoot: string, directory: string): boolean {
  const pluginDataRoot = hostedAppPluginDataRoot(pluginDir, dataRoot);
  try {
    const state = JSON.parse(
      readFileSync(join(pluginDir, "state.json"), "utf8"),
    ) as { plugins?: Record<string, { kind?: string; data_id?: string; aliases?: string[] }> };
    for (const [id, entry] of Object.entries(state.plugins ?? {})) {
      // App runtime data lives under `{pluginDataRoot}/extensions/{extensionId}`.
      // Alias and data_id directories such as `bioby.insights` are leftover app data,
      // not connector plugin-manager directories.
      if (entry.kind === "app") continue;
      const dataId = entry.data_id ?? id;
      if (join(pluginDataRoot, encodePluginId(dataId)) === directory) return true;
      if (join(pluginDataRoot, encodePluginId(id)) === directory) return true;
      for (const alias of entry.aliases ?? []) {
        if (join(pluginDataRoot, encodePluginId(alias)) === directory) return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}
