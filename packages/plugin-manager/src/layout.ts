import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { lstat, readdir, readFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { readJson } from "./json-file";
import type { PluginEntry, StateFile } from "./types";

export function encodePluginId(id: string): string {
  return id.replace(/\//g, "__");
}

/** Plugin data lives beside the kernel database unless REGENIC_PLUGIN_DATA_ROOT is set. */
export function resolvePluginDataRoot(env: NodeJS.ProcessEnv, pluginDir: string): string {
  const explicit = env.REGENIC_PLUGIN_DATA_ROOT?.trim();
  if (explicit) {
    return explicit;
  }
  const database = env.REGENIC_DATABASE?.trim();
  if (database && !database.includes("://")) {
    return join(dirname(database), "extensions");
  }
  return join(pluginDir, "..", "extensions");
}

export async function contentIntegrity(directory: string): Promise<string> {
  const files: string[] = [];
  await collectFiles(directory, directory, files);
  files.sort();
  const hash = createHash("sha512");
  for (const rel of files) {
    hash.update(rel);
    hash.update("\0");
    hash.update(await readFile(join(directory, rel)));
    hash.update("\0");
  }
  return `sha512-${hash.digest("base64")}`;
}

async function collectFiles(root: string, directory: string, files: string[]): Promise<void> {
  for (const name of await readdir(directory)) {
    if (name === "node_modules" || name === ".git" || name.endsWith(".previous") || name.endsWith(".incoming")) {
      continue;
    }
    const full = join(directory, name);
    const stat = await lstat(full);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) {
      await collectFiles(root, full, files);
      continue;
    }
    files.push(relative(root, full));
  }
}

export async function directoryFingerprint(directory: string): Promise<string> {
  const files: string[] = [];
  await walk(directory, directory, files);
  files.sort();
  return createHash("sha256").update(files.join("\n")).digest("hex");
}

async function walk(root: string, directory: string, files: string[]): Promise<void> {
  for (const name of await readdir(directory)) {
    if (name === "node_modules" || name === ".git") {
      continue;
    }
    const full = join(directory, name);
    const stat = await lstat(full);
    const rel = relative(root, full);
    if (stat.isSymbolicLink()) {
      continue;
    }
    if (stat.isDirectory()) {
      await walk(root, full, files);
      continue;
    }
    files.push(`${rel}:${stat.size}:${Math.floor(stat.mtimeMs)}`);
  }
}

/** Installed package directory, including disabled plugins. Uninstalled entries have no package left to read. */
export function installedPackageDirectory(pluginDir: string, id: string, entry: PluginEntry): string | null {
  if (entry.uninstalled) return null;
  return entryDirectory(pluginDir, id, entry);
}

/** Code the running kernel should load. A restart-required update stays on the committed copy until boot marks the journal loaded. */
export function runningPluginDirectory(pluginDir: string, id: string, entry: PluginEntry): string | null {
  if (!entry.enabled || entry.uninstalled) {
    return null;
  }
  if (entry.kind !== "connector" && entry.kind !== "executor") {
    return null;
  }
  return entryDirectory(pluginDir, id, entry);
}

export function entryDirectory(pluginDir: string, id: string, entry: PluginEntry): string | null {
  const pending = entry.pending;
  const phase = journalPhaseSync(pluginDir, id);
  const activated = phase === "loaded" || phase === "migrated" || phase === "committing";
  const source = pending && !activated && pending.previous_source ? pending.previous_source : entry.source;
  if (source?.mode === "link" && source.path) {
    return source.path;
  }
  const version = pending?.action === "update" && pending.to && activated ? pending.to : entry.version;
  if (!version) {
    return null;
  }
  return join(pluginDir, encodePluginId(id), version);
}

function journalPhaseSync(pluginDir: string, id: string): string | null {
  try {
    const parsed = JSON.parse(readFileSync(
      join(pluginDir, "journal", `${encodeURIComponent(id)}.json`),
      "utf8",
    )) as { phase?: unknown };
    return typeof parsed.phase === "string" ? parsed.phase : null;
  } catch {
    return null;
  }
}

export function managedLoadPathsSync(pluginDir: string): string[] {
  let state: StateFile;
  try {
    state = JSON.parse(readFileSync(join(pluginDir, "state.json"), "utf8")) as StateFile;
  } catch {
    return [];
  }
  const paths: string[] = [];
  for (const [id, entry] of Object.entries(state.plugins ?? {})) {
    const directory = runningPluginDirectory(pluginDir, id, entry);
    if (directory) {
      paths.push(directory);
    }
  }
  return paths;
}

/** Identifies an app update that is on disk but not committed yet. Null once it is loaded or gone. */
export function pendingAppUpdateToken(pluginDir: string, pluginId: string): string | null {
  const file = join(pluginDir, "journal", `${encodeURIComponent(pluginId)}.json`);
  try {
    const journal = JSON.parse(readFileSync(file, "utf8")) as { phase?: string; to_version?: string };
    if (journal.phase !== "migrated") return null;
    return `${journal.to_version ?? ""}:${statSync(file).mtimeMs}`;
  } catch {
    return null;
  }
}

/** Enabled `app` plugins; the kernel App Host starts these as separate processes. */
export function managedAppDirectoriesSync(pluginDir: string): Array<{ id: string; directory: string; dataId: string }> {
  let state: StateFile;
  try {
    state = JSON.parse(readFileSync(join(pluginDir, "state.json"), "utf8")) as StateFile;
  } catch {
    return [];
  }
  const apps: Array<{ id: string; directory: string; dataId: string }> = [];
  for (const [id, entry] of Object.entries(state.plugins ?? {})) {
    if (entry.kind !== "app" || !entry.enabled || entry.uninstalled) {
      continue;
    }
    const directory = entryDirectory(pluginDir, id, entry);
    if (directory) {
      apps.push({ id, directory, dataId: entry.data_id ?? id });
    }
  }
  return apps;
}

export async function managedLoadPaths(pluginDir: string): Promise<string[]> {
  const state = await readJson<StateFile>(join(pluginDir, "state.json"), { plugins: {} });
  const paths: string[] = [];
  for (const [id, entry] of Object.entries(state.plugins)) {
    const directory = runningPluginDirectory(pluginDir, id, entry);
    if (directory) {
      paths.push(directory);
    }
  }
  return paths;
}
