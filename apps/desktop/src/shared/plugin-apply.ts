export class PluginApplyConnectionError extends Error {}

/** A finished apply that did not succeed. The message stays the server reason. */
export class PluginApplyOutcomeError extends Error {
  readonly operation: PluginApplyOperation;
  constructor(operation: PluginApplyOperation) {
    super(operation.error || "Plugin changes were not applied.");
    this.name = "PluginApplyOutcomeError";
    this.operation = operation;
  }
}

export type PluginApplyPhase = "prepared" | "draining" | "restarting" | "verifying" | "stabilizing" | "succeeded" | "rolled_back" | "failed" | "cancelled";
export interface PluginApplyOperation {
  id: string;
  key?: string;
  core_id: string;
  boot_id: string;
  revision: string;
  phase: PluginApplyPhase;
  deadline: number;
  error?: string;
  before: Record<string, unknown>;
  target: Record<string, unknown>;
}
