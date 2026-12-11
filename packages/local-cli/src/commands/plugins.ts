import { access, readFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  PluginSystem,
  acquireLock,
  autoUpdateDecision,
  dependencyLockMatches,
  deploymentMode,
  exportPluginManifest,
  findRecordKey,
  identitiesOverlap,
  lockKey,
  readLockHolder,
  resolvePluginDataRoot,
} from "@regenic/plugin-manager";
import type { CliOutput } from "../cli-runtime";
import { safeMcpBaseUrl } from "./mcp-runtime";

const OFFLINE_HINT = "内核未响应；确认内核已停止后可加 --offline";

interface CatalogUpdateRelease {
  version?: string;
  data_version?: number | null;
  rollback?: "safe" | "backup_required" | "blocked";
  restart?: string | null;
  permissions?: string[];
  registry?: string | null;
  plugin_dependencies?: string[];
}

interface CatalogUpdatePlugin {
  id: string;
  version?: string;
  kind?: string;
  releases?: CatalogUpdateRelease[];
}

/** Policy fields live on the release that matches the offered version. */
function releaseForUpdate(plugin: CatalogUpdatePlugin): CatalogUpdateRelease | undefined {
  const releases = plugin.releases ?? [];
  return releases.find((item) => item.version === plugin.version) ?? releases[0];
}

export interface InstalledPluginView {
  version?: string;
  enabled?: boolean;
  uninstalled?: boolean;
  data_version?: number;
  integrity?: string | null;
  release_integrity?: string | null;
  deps_integrity?: string | null;
  aliases?: string[];
  source?: { type?: string; mode?: string; path?: string; registry?: string };
}

export interface PluginManifestFile {
  format?: number;
  mode?: "record" | "authoritative";
  source?: unknown;
  plugins?: Record<string, string | {
    version?: string;
    enabled?: boolean;
    dir?: string;
    mode?: "link" | "copy";
    data_version?: number;
    rollback?: "safe" | "backup_required" | "blocked";
  }>;
  lock?: Record<string, { version: string; registry: string | null; integrity: string | null; deps_integrity: string | null }>;
}

export function renderPluginManifest(installed: Record<string, InstalledPluginView>): PluginManifestFile {
  return exportPluginManifest(
    Object.fromEntries(
      Object.entries(installed).map(([id, entry]) => [id, {
        version: entry.version ?? "",
        enabled: entry.enabled,
        uninstalled: entry.uninstalled,
        source: entry.source,
        release_integrity: entry.release_integrity,
        deps_integrity: entry.deps_integrity,
      }]),
    ),
  ) as PluginManifestFile;
}

export function searchPlugins<T extends { id: string; name?: string; description?: string; keywords?: string[]; version?: string; legacy_ids?: string[] }>(
  plugins: T[],
  query: string,
): T[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return plugins;
  return plugins.filter((plugin) => {
    const keywords = Array.isArray(plugin.keywords) ? plugin.keywords.join(" ") : "";
    const aliases = Array.isArray(plugin.legacy_ids) ? plugin.legacy_ids.join(" ") : "";
    return `${plugin.id} ${plugin.name ?? ""} ${plugin.description ?? ""} ${keywords} ${aliases}`.toLowerCase().includes(needle);
  });
}

export function planPluginSync(
  manifest: PluginManifestFile,
  installed: Record<string, InstalledPluginView>,
  prune = false,
  options: { allowRegistryChange?: boolean } = {},
): { install: string[]; update: string[]; remove: string[]; dataVersion: string[]; blocked: string[] } {
  const wanted = manifest.plugins ?? {};
  const install: string[] = [];
  const update: string[] = [];
  const remove: string[] = [];
  const dataVersion: string[] = [];
  const blocked: string[] = [];
  for (const [id, spec] of Object.entries(wanted)) {
    const currentKey = findRecordKey(installed, { id }, (entry) => entry.aliases ?? []);
    const current = currentKey ? installed[currentKey] : undefined;
    const declared = typeof spec === "string" ? spec : spec.version;
    const version = manifest.lock?.[id]?.version || declared;
    const lockedRegistry = manifest.lock?.[id]?.registry;
    if (
      lockedRegistry
      && current?.source?.registry
      && lockedRegistry !== current.source.registry
      && !options.allowRegistryChange
    ) {
      blocked.push(`${id} 来源将从 ${current.source.registry} 变为 ${lockedRegistry}`);
      continue;
    }
    const nextData = typeof spec === "string" ? undefined : spec.data_version;
    if (!current || current.uninstalled) {
      install.push(version ? `${id} ${version}` : id);
      continue;
    }
    if (typeof nextData === "number" && nextData !== current.data_version) {
      dataVersion.push(`${id} 会转换数据 ${current.data_version ?? 0} → ${nextData}`);
    }
    if (typeof spec !== "string" && (spec.rollback === "blocked" || spec.rollback === "backup_required")) {
      dataVersion.push(`${id} 需要确认回滚方式`);
    }
    if (version && version !== "latest" && !version.startsWith("^") && current.version !== version) {
      update.push(`${id} ${current.version ?? "?"} → ${version}`);
    }
  }
  if (prune) {
    for (const [id, entry] of Object.entries(installed)) {
      if (entry.uninstalled) continue;
      const wantedHit = Object.keys(wanted).some((want) => identitiesOverlap(
        { id, aliases: entry.aliases },
        { id: want },
      ));
      if (!wantedHit) remove.push(id);
    }
  }
  return { install, update, remove, dataVersion, blocked };
}

export async function pluginsCommand(
  args: string[],
  env: NodeJS.ProcessEnv,
  stdout: CliOutput,
): Promise<number> {
  const [action, ...rest] = args;
  const flags = new Set(rest.filter((arg) => arg.startsWith("--")));
  const values = rest.filter((arg) => !arg.startsWith("--"));
  const offline = flags.has("--offline");
  const pluginDir = env.REGENIC_PLUGIN_DIR?.trim() || join(env.HOME?.trim() || homedir(), ".regenic", "plugins");
  const holder = await readLockHolder(lockKey(pluginDir, "kernel"));
  if (offline) {
    if (holder) {
      throw new Error("内核正在运行，离线模式不会修改插件目录。");
    }
    return runOffline(action, rest, values, flags, pluginDir, env, stdout);
  }
  if (!holder) {
    throw new Error(OFFLINE_HINT);
  }
  const token = (await readFile(join(pluginDir, ".cli-token"), "utf8").catch(() => "")).trim();
  if (!token) {
    throw new Error(OFFLINE_HINT);
  }
  return runOnline(action, rest, values, flags, env, stdout, token);
}

async function runOnline(
  action: string | undefined,
  rest: string[],
  values: string[],
  flags: Set<string>,
  env: NodeJS.ProcessEnv,
  stdout: CliOutput,
  token: string,
): Promise<number> {
  const base = kernelBaseUrl(env);
  const personal = env.REGENIC_PERSONAL_API_KEY?.trim();
  const headers: Record<string, string> = {
    accept: "application/json",
    "x-regenic-cli-token": token,
    ...(personal ? { "x-regenic-personal-key": personal } : {}),
  };
  if (action === "list" || action === undefined) {
    if (action === undefined) {
      throw new Error("Usage: plugins list|search|install|update|sync|export|stats|cancel|uninstall|enable|disable");
    }
    const body = await kernelRequest(base, "GET", "/v1/me/plugins/state", headers);
    const plugins = asRecord(asRecord(body).plugins);
    for (const [id, entry] of Object.entries(plugins)) {
      const item = asRecord(entry);
      stdout.write(`${id}\t${String(item.version ?? "")}\t${item.enabled ? "enabled" : "disabled"}\n`);
    }
    return 0;
  }
  if (action === "search") {
    const query = values.join(" ");
    const body = await kernelRequest(base, "GET", "/v1/me/plugins/catalog", headers);
    const plugins = Array.isArray(asRecord(body).plugins) ? asRecord(body).plugins as Array<{
      id: string; name?: string; description?: string; keywords?: string[]; version?: string;
    }> : [];
    for (const plugin of searchPlugins(plugins, query)) {
      stdout.write(`${plugin.id}\t${plugin.version ?? ""}\t${plugin.name ?? ""}\n`);
    }
    return 0;
  }
  if (action === "export") {
    const body = await kernelRequest(base, "GET", "/v1/me/plugins/manifest", headers);
    stdout.write(`${JSON.stringify(body, null, 2)}\n`);
    return 0;
  }
  if (action === "stats") {
    const body = await kernelRequest(base, "GET", "/v1/me/plugins/state", headers);
    const plugins = Object.values(asRecord(asRecord(body).plugins)) as InstalledPluginView[];
    const enabled = plugins.filter((entry) => entry.enabled && !entry.uninstalled).length;
    const disabled = plugins.filter((entry) => !entry.enabled && !entry.uninstalled).length;
    const retained = plugins.filter((entry) => entry.uninstalled).length;
    stdout.write(`enabled ${enabled}\ndisabled ${disabled}\nretained ${retained}\n`);
    return 0;
  }
  if (action === "update") {
    if (!flags.has("--all") && !values[0]) {
      throw new Error("Usage: plugins update <id> | plugins update --all");
    }
    if (flags.has("--all")) {
      const catalog = await kernelRequest(base, "GET", "/v1/me/plugins/catalog", headers);
      const state = await kernelRequest(base, "GET", "/v1/me/plugins/state", headers);
      const installed = asRecord(asRecord(state).plugins) as Record<string, InstalledPluginView>;
      const listed = Array.isArray(asRecord(catalog).plugins) ? asRecord(catalog).plugins as CatalogUpdatePlugin[] : [];
      const policyFile = env.REGENIC_PLUGIN_DIR?.trim();
      const policyManifest = policyFile
        ? await readFile(join(policyFile, "regenic-plugins.json"), "utf8").then((text) => JSON.parse(text) as PluginManifestFile).catch(() => null)
        : null;
      const authoritative = policyManifest?.mode === "authoritative";
      for (const plugin of listed) {
        const current = installed[plugin.id];
        if (!current || current.uninstalled || !plugin.version || plugin.version === current.version) continue;
        const release = releaseForUpdate(plugin);
        const decision = autoUpdateDecision(
          {
            version: current.version ?? "",
            data_version: current.data_version,
            permissions: [],
            kind: "connector",
            registry: current.source?.registry,
            restart: "restart_kernel",
          },
          {
            version: release?.version ?? plugin.version ?? "",
            data_version: release?.data_version,
            rollback: release?.rollback,
            restart: release?.restart ?? undefined,
            permissions: release?.permissions,
            kind: plugin.kind,
            registry: release?.registry,
            plugin_dependencies: release?.plugin_dependencies,
          },
          { policy: authoritative ? "prompt" : "no_restart", authoritative },
        );
        if (!decision.install) {
          stdout.write(`${plugin.id} ${release?.version ?? plugin.version ?? ""} ${decision.reason}\n`);
          continue;
        }
        await kernelRequest(base, "POST", "/v1/admin/plugins/install", headers, { id: plugin.id, version: plugin.version });
        stdout.write(`updated ${plugin.id} ${plugin.version}\n`);
      }
      return 0;
    }
    const id = values[0];
    await kernelRequest(base, "POST", "/v1/admin/plugins/install", headers, { id });
    stdout.write(`updated ${id}\n`);
    return 0;
  }
  if (action === "sync") {
    const file = values[0];
    if (!file) throw new Error("Usage: plugins sync <regenic-plugins.json>");
    const manifest = await manifestForSync(file);
    const state = await kernelRequest(base, "GET", "/v1/me/plugins/state", headers);
    const installed = asRecord(asRecord(state).plugins) as Record<string, InstalledPluginView>;
    const plan = planPluginSync(manifest, installed, flags.has("--prune"), {
      allowRegistryChange: flags.has("--allow-registry-change"),
    });
    stdout.write(`将要安装：  ${plan.install.join("、") || "无"}\n`);
    stdout.write(`将要更新：  ${plan.update.join("、") || "无"}\n`);
    stdout.write(`将要移除：  ${plan.remove.join("、") || "无"}\n`);
    if (plan.dataVersion.length > 0 && !flags.has("--yes")) {
      for (const line of plan.dataVersion) stdout.write(`${line}\n`);
      return 2;
    }
    if (!flags.has("--yes") && !flags.has("--non-interactive")) return 0;
    for (const line of plan.blocked) stdout.write(`${line}\n`);
    const blockedIds = new Set(plan.blocked.map((line) => line.split(" ")[0]));
    let failed = plan.blocked.length;
    for (const [id, spec] of Object.entries(manifest.plugins ?? {})) {
      if (blockedIds.has(id)) continue;
      if (await rejectLocked(manifest, id, file, stdout)) {
        failed += 1;
        continue;
      }
      if (typeof spec !== "string" && spec.dir) {
        if (!await pathExists(spec.dir)) {
          stdout.write(`${id} 目录不存在\n`);
          failed += 1;
          continue;
        }
        await kernelRequest(base, "POST", "/v1/admin/plugins/install-directory", headers, {
          path: spec.dir,
          mode: spec.mode === "link" ? "link" : "copy",
        });
      } else {
        const version = manifest.lock?.[id]?.version || (typeof spec === "string" ? spec : spec.version);
        await kernelRequest(base, "POST", "/v1/admin/plugins/install", headers, {
          id,
          ...(version && version !== "latest" && !version.startsWith("^") ? { version } : {}),
        });
      }
      stdout.write(`synced ${id}\n`);
    }
    return failed > 0 ? 1 : 0;
  }
  if (action === "install") {
    const dirFlag = rest.indexOf("--dir");
    const dir = dirFlag >= 0 ? rest[dirFlag + 1] : "";
    if (!dir || dir.startsWith("--")) {
      throw new Error("Missing --dir");
    }
    const mode = flags.has("--link") ? "link" : "copy";
    const body = await kernelRequest(base, "POST", "/v1/admin/plugins/install-directory", headers, { path: dir, mode });
    const entry = asRecord(body);
    stdout.write(`installed ${String(entry.version ?? "")} (${mode})\n`);
    return 0;
  }
  if (action === "cancel" || action === "uninstall" || action === "enable" || action === "disable") {
    const id = values[0];
    if (!id) {
      throw new Error(`Missing plugin id for ${action}`);
    }
    const encoded = encodeURIComponent(id);
    if (action === "cancel") {
      await kernelRequest(base, "POST", `/v1/admin/plugins/${encoded}/cancel`, headers, {});
    } else if (action === "uninstall") {
      await kernelRequest(base, "POST", `/v1/admin/plugins/${encoded}/uninstall`, headers, {
        purge_data: flags.has("--purge-data"),
      });
    } else {
      await kernelRequest(base, "POST", `/v1/admin/plugins/${encoded}/enabled`, headers, {
        enabled: action === "enable",
      });
    }
    stdout.write(`${action} ${id}\n`);
    return 0;
  }
  throw new Error("Usage: plugins list|search|install|update|sync|export|stats|cancel|uninstall|enable|disable");
}

function kernelBaseUrl(env: NodeJS.ProcessEnv): URL {
  const configured = env.REGENIC_API_URL?.trim();
  if (configured) {
    return safeMcpBaseUrl(configured, "REGENIC_API_URL");
  }
  const port = env.REGENIC_DESKTOP_API_PORT?.trim() || env.PORT?.trim() || "4370";
  return safeMcpBaseUrl(`http://127.0.0.1:${port}`, "kernel");
}

async function kernelRequest(
  base: URL,
  method: "GET" | "POST",
  path: string,
  headers: Record<string, string>,
  payload?: unknown,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(new URL(path, base), {
      method,
      signal: AbortSignal.timeout(120_000),
      headers: {
        ...headers,
        ...(method === "POST" ? { "content-type": "application/json" } : {}),
      },
      ...(method === "POST" ? { body: JSON.stringify(payload ?? {}) } : {}),
    });
  } catch {
    throw new Error(OFFLINE_HINT);
  }
  const text = await response.text();
  let body: unknown = {};
  if (text) {
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      throw new Error(`Regenic API returned invalid JSON (${response.status})`);
    }
  }
  if (!response.ok) {
    const error = asRecord(asRecord(body).error);
    throw new Error(typeof error.message === "string" ? error.message : `Regenic API returned ${response.status}`);
  }
  return body;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

async function syncOffline(
  values: string[],
  flags: Set<string>,
  system: PluginSystem,
  stdout: CliOutput,
): Promise<number> {
  const file = values[0];
  if (!file) throw new Error("Usage: plugins sync <regenic-plugins.json>");
  stdout.write("离线模式：内核未运行，变更在下次启动后生效。\n");
  const manifest = await manifestForSync(file);
  const installed = await system.list();
  const plan = planPluginSync(manifest, installed, flags.has("--prune"), {
    allowRegistryChange: flags.has("--allow-registry-change"),
  });
  stdout.write(`将要安装：  ${plan.install.join("、") || "无"}\n`);
  stdout.write(`将要更新：  ${plan.update.join("、") || "无"}\n`);
  stdout.write(`将要移除：  ${plan.remove.join("、") || "无"}\n`);
  if (plan.dataVersion.length > 0 && !flags.has("--yes")) {
    for (const line of plan.dataVersion) stdout.write(`${line}\n`);
    return 2;
  }
  if (!flags.has("--yes") && !flags.has("--non-interactive")) return 0;
  for (const line of plan.blocked) stdout.write(`${line}\n`);
  const blockedIds = new Set(plan.blocked.map((line) => line.split(" ")[0]));
  let failed = plan.blocked.length;
  for (const [id, spec] of Object.entries(manifest.plugins ?? {})) {
    if (blockedIds.has(id)) continue;
    if (await rejectLocked(manifest, id, file, stdout)) {
      failed += 1;
      continue;
    }
    if (typeof spec === "string" || !spec.dir) {
      throw new Error(`${id} 离线对齐需要目录`);
    }
    if (!await pathExists(spec.dir)) {
      stdout.write(`${id} 目录不存在\n`);
      failed += 1;
      continue;
    }
    await system.installFromDirectory(spec.dir, spec.mode === "link" ? "link" : "copy");
    stdout.write(`synced ${id}\n`);
  }
  return failed > 0 ? 1 : 0;
}

async function manifestForSync(file: string): Promise<PluginManifestFile> {
  const local = JSON.parse(await readFile(file, "utf8")) as PluginManifestFile & {
    source?: { type?: string; path?: string; url?: string } | null;
  };
  const source = local.mode === "authoritative" ? local.source : null;
  if (source?.path) {
    return JSON.parse(await readFile(source.path, "utf8")) as PluginManifestFile;
  }
  if (source?.url) {
    const response = await fetch(source.url, { redirect: "error", signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error(`清单来源返回 HTTP ${response.status}`);
    return await response.json() as PluginManifestFile;
  }
  return local;
}

async function rejectLocked(
  manifest: PluginManifestFile,
  id: string,
  manifestPath: string,
  stdout: CliOutput,
): Promise<boolean> {
  const locked = manifest.lock?.[id];
  if (!locked?.deps_integrity) return false;
  const text = await readFile(join(dirname(manifestPath), "regenic-plugins.lock.json"), "utf8").catch(() => "");
  if (dependencyLockMatches(text, locked.deps_integrity)) return false;
  stdout.write(`${id} 依赖锁与安装结果不一致\n`);
  return true;
}

async function pathExists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false);
}

async function runOffline(
  action: string | undefined,
  rest: string[],
  values: string[],
  flags: Set<string>,
  pluginDir: string,
  env: NodeJS.ProcessEnv,
  stdout: CliOutput,
): Promise<number> {
  await mkdir(pluginDir, { recursive: true });
  const database = env.REGENIC_DATABASE?.trim();
  const system = new PluginSystem({
    pluginDir,
    dataRoot: resolvePluginDataRoot(env, pluginDir),
    databasePath: database && !database.includes("://")
      ? join(dirname(database), "plugin-data-versions.sqlite")
      : join(pluginDir, "plugin-data-versions.sqlite"),
    deployment: deploymentMode(env, undefined),
  });
  const lock = await acquireLock(lockKey(pluginDir, "kernel"), "offline");
  try {
    if (action === "rollback" || (action === "uninstall" && flags.has("--purge-data"))) {
      throw new Error("需要运行中的内核");
    }
    if (action === "sync") {
      return await syncOffline(values, flags, system, stdout);
    }
    if (action === "list") {
      const plugins = await system.list();
      for (const [id, entry] of Object.entries(plugins)) {
        stdout.write(`${id}\t${entry.version}\t${entry.enabled ? "enabled" : "disabled"}\n`);
      }
      return 0;
    }
    if (action === "export") {
      stdout.write(`${JSON.stringify(exportPluginManifest(await system.list()), null, 2)}\n`);
      return 0;
    }
    if (action === "install") {
      const dirFlag = rest.indexOf("--dir");
      const dir = dirFlag >= 0 ? rest[dirFlag + 1] : "";
      if (!dir || dir.startsWith("--")) {
        throw new Error("Missing --dir");
      }
      const mode = flags.has("--link") ? "link" : "copy";
      const entry = await system.installFromDirectory(dir, mode);
      stdout.write(`installed ${entry.version} (${mode})\n`);
      return 0;
    }
    if (action === "cancel" || action === "uninstall" || action === "enable" || action === "disable") {
      const id = values[0];
      if (!id) {
        throw new Error(`Missing plugin id for ${action}`);
      }
      if (action === "cancel") {
        await system.cancel(id);
      } else if (action === "uninstall") {
        await system.uninstall(id, flags.has("--purge-data"));
      } else {
        await system.setEnabled(id, action === "enable");
      }
      stdout.write(`${action} ${id}\n`);
      return 0;
    }
    throw new Error("Usage: plugins list|search|install|update|sync|export|stats|cancel|uninstall|enable|disable");
  } finally {
    await lock.release();
    system.close();
  }
}
