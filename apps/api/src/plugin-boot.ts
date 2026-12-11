import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import {
  PluginSystem,
  deploymentMode,
  protectBoot,
  readManifest,
  resolvePluginDataRoot,
} from "@regenic/plugin-manager";
import { resolvePluginDirectory } from "./channel-plugins";
import { shareHostModules } from "./plugin-host-modules";

const nodeRequire = createRequire(__filename);

let booted: PluginSystem | undefined;
let bootError: string | undefined;

export function bootedPluginSystem(): { system?: PluginSystem; error?: string } {
  return { system: booted, error: bootError };
}

export function pluginDataVersionsPath(env: NodeJS.ProcessEnv, pluginDir: string): string {
  const database = env.REGENIC_DATABASE?.trim();
  return database && !database.includes("://")
    ? join(dirname(database), "plugin-data-versions.sqlite")
    : join(pluginDir, "plugin-data-versions.sqlite");
}

/**
 * Runs before Nest builds its modules, which is when the connector loader
 * requires plugin code. Rollback, safe mode and stuck detection settle
 * state.json before anything is loaded for real.
 */
export async function protectPluginBoot(
  env: NodeJS.ProcessEnv,
  port: number,
  host: string,
): Promise<void> {
  const pluginDir = resolvePluginDirectory(env);
  if (!pluginDir) {
    return;
  }
  shareHostModules(pluginDir);
  const system = new PluginSystem({
    pluginDir,
    dataRoot: resolvePluginDataRoot(env, pluginDir),
    databasePath: pluginDataVersionsPath(env, pluginDir),
    deployment: deploymentMode(env, host),
    load: async (_id, directory) => {
      const manifest = await readManifest(directory);
      if (manifest.kind === "connector" || manifest.kind === "executor") {
        nodeRequire(directory);
      }
    },
  });
  try {
    await protectBoot(system, { probe: { port, host } });
    booted = system;
    bootError = undefined;
  } catch (error) {
    bootError = error instanceof Error ? error.message : String(error);
    console.warn("regenic plugins: boot protection did not finish", bootError);
    system.close();
  }
}
