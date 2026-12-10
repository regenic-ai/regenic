import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  PluginSystem,
  acquireLock,
  lockKey,
  readLockHolder,
  resolvePluginDataRoot,
} from "@regenic/plugin-manager";
import type { CliOutput } from "../cli-runtime";

export async function pluginsCommand(
  args: string[],
  env: NodeJS.ProcessEnv,
  stdout: CliOutput,
): Promise<void> {
  const [action, ...rest] = args;
  const flags = new Set(rest.filter((arg) => arg.startsWith("--")));
  const values = rest.filter((arg) => !arg.startsWith("--"));
  const offline = flags.has("--offline");
  const pluginDir = env.REGENIC_PLUGIN_DIR?.trim() || join(env.HOME?.trim() || homedir(), ".regenic", "plugins");
  const holder = await readLockHolder(lockKey(pluginDir, "kernel"));
  if (!offline) {
    throw new Error(holder
      ? "内核正在运行。当前命令行还不能代替内核接口执行写操作，请在桌面端操作，或确认内核已停止后加 --offline。"
      : "内核未响应；确认内核已停止后可加 --offline");
  }
  if (holder) {
    throw new Error("内核正在运行，离线模式不会修改插件目录。");
  }
  await mkdir(pluginDir, { recursive: true });
  const database = env.REGENIC_DATABASE?.trim();
  const system = new PluginSystem({
    pluginDir,
    dataRoot: resolvePluginDataRoot(env, pluginDir),
    databasePath: database && !database.includes("://")
      ? join(dirname(database), "plugin-data-versions.sqlite")
      : join(pluginDir, "plugin-data-versions.sqlite"),
  });
  const lock = await acquireLock(lockKey(pluginDir, "kernel"), "offline");
  try {
    if (action === "list") {
      const plugins = await system.list();
      for (const [id, entry] of Object.entries(plugins)) {
        stdout.write(`${id}\t${entry.version}\t${entry.enabled ? "enabled" : "disabled"}\n`);
      }
      return;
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
      return;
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
      return;
    }
    throw new Error("Usage: plugins list|install|cancel|uninstall|enable|disable");
  } finally {
    await lock.release();
    system.close();
  }
}
