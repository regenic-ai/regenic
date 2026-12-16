export const PLUGIN_APPLY_RUNTIME = Symbol("PluginApplyRuntime");

export interface PluginApplyRuntime {
  deployment(): { supported: boolean; controller: string | null };
  isReady(): boolean;
  pluginsReady(): Promise<boolean>;
  isPluginLoaded(id: string): boolean;
  pauseStoreMaintenance(): Promise<void>;
  pauseBackground(deadline: number): Promise<void>;
  resumeBackground(): void;
  hasActiveWork(): Promise<boolean>;
  signalReady(): Promise<void>;
  requestRestart(operationId: string): Promise<void>;
}
