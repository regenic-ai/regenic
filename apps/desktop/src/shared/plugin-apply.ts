export class PluginApplyConnectionError extends Error {}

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
