import { join } from "node:path";
import { superviseKernel } from "./kernel-supervisor";
import { PluginApplyJournal } from "./plugin-apply-journal";
import { resolvePluginDirectory } from "./plugin-directory";
import { pluginRestartPolicy } from "./plugin-restart-policy";

export function runKernelRunner(entry = join(__dirname, "main.js"), env: NodeJS.ProcessEnv = process.env) {
  const directory = resolvePluginDirectory(env);
  const policy = directory ? pluginRestartPolicy(new PluginApplyJournal(directory)) : null;
  return superviseKernel(entry, env, policy);
}

if (require.main === module) runKernelRunner();
