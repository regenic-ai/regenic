import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Polling and outbound delivery both require an enabled installation and an enabled plugin. */
export function connectorTrafficAllowed(
  installation: { status: string; connector_type: string },
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return installation.status === "enabled" && pluginScheduleAllowed(installation.connector_type, env);
}

/** A disabled plugin is not polled or sent. A missing plugin directory leaves existing installs alone. */
export function pluginScheduleAllowed(connectorType: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const dir = env.REGENIC_PLUGIN_DIR?.trim();
  if (!dir) return true;
  const file = join(dir, "state.json");
  if (!existsSync(file)) return true;
  try {
    const state = JSON.parse(readFileSync(file, "utf8")) as {
      plugins?: Record<string, { enabled?: boolean; connector_types?: string[]; instance_types?: string[] }>;
    };
    let mentioned = false;
    let enabledOwner = false;
    for (const entry of Object.values(state.plugins ?? {})) {
      const types = entry.instance_types ?? entry.connector_types ?? [];
      if (!types.includes(connectorType)) continue;
      mentioned = true;
      if (entry.enabled !== false) enabledOwner = true;
    }
    if (mentioned && !enabledOwner) return false;
  } catch {
    return true;
  }
  return true;
}
