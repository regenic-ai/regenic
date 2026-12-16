import path from "node:path";

export function defaultPluginDirectory(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const home = env.HOME?.trim() || env.USERPROFILE?.trim();
  if (!home) {
    return null;
  }
  return path.join(home, ".regenic", "plugins");
}

export function resolvePluginDirectory(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const explicit = env.REGENIC_PLUGIN_DIR?.trim();
  if (explicit) {
    return explicit;
  }
  return defaultPluginDirectory(env);
}
