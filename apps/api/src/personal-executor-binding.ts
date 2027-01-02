import type { TaskExecutor, WorkRun } from "@regenic/domain";

/** A pooled run may only be observed or cancelled through its original installation. */
export function workExecutorMatchesInstallation(run: WorkRun, executor: TaskExecutor): boolean {
  const installation = run.executor_config?.agent_pool_installation_id;
  if (typeof installation !== "string") return true;
  try { return executor.catalog().installation_id === installation; }
  catch { return false; }
}
