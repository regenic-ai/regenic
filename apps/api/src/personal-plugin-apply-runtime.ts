import { Inject, Injectable } from "@nestjs/common";
import { loadEnv, replicaCount, resolveAuthorityBackend } from "@regenic/config";
import { kernelController, kernelControlRequest } from "./kernel-control";
import { PersonalConnectorService } from "./personal-connector.service";
import { PersonalPluginService } from "./personal-plugin.service";
import { PersonalRuntimeService } from "./personal-runtime.service";
import { PersonalStoreMaintenanceService } from "./personal-store-maintenance.service";
import { PersonalWorkService } from "./personal-work.service";
import { bootedPluginSystem } from "./plugin-boot";
import type { PluginApplyRuntime } from "./plugin-apply-runtime";

@Injectable()
export class PersonalPluginApplyRuntime implements PluginApplyRuntime {
  private workPaused = false;
  private connectorsInterrupted = false;

  constructor(
    @Inject(PersonalPluginService) private readonly plugins: PersonalPluginService,
    @Inject(PersonalRuntimeService) private readonly runtime: PersonalRuntimeService,
    @Inject(PersonalWorkService) private readonly work: PersonalWorkService,
    @Inject(PersonalConnectorService) private readonly connectors: PersonalConnectorService,
    @Inject(PersonalStoreMaintenanceService) private readonly storeMaintenance: PersonalStoreMaintenanceService,
  ) {}

  deployment() {
    const backend = resolveAuthorityBackend(loadEnv());
    return {
      supported: backend.driver === "sqlite" && replicaCount() === 1,
      controller: kernelController(),
    };
  }

  isReady(): boolean {
    return this.runtime.isReady();
  }

  async pluginsReady(): Promise<boolean> {
    return this.isReady() && (await this.plugins.managedState()).available && !bootedPluginSystem().error;
  }

  isPluginLoaded(id: string): boolean {
    return this.plugins.runtime(id)?.status === "loaded";
  }

  pauseStoreMaintenance(): Promise<void> {
    return this.storeMaintenance.pauseForMaintenance();
  }

  async pauseBackground(deadline: number): Promise<void> {
    await this.work.pauseForMaintenance(Math.max(1, deadline - Date.now()));
    this.workPaused = true;
    this.connectorsInterrupted = true;
    await this.connectors.pauseForMaintenance(Math.max(1, deadline - Date.now()));
  }

  resumeBackground(): void {
    if (this.connectorsInterrupted) this.connectors.resumeAfterMaintenance();
    if (this.workPaused) this.work.resumeAfterMaintenance();
    this.connectorsInterrupted = false;
    this.workPaused = false;
    this.storeMaintenance.resumeAfterMaintenance();
  }

  async hasActiveWork(): Promise<boolean> {
    const active = await this.runtime.requireHost().get("authority")
      .listWorkItems(this.runtime.orgId(), { statuses: ["running", "waiting_human"] });
    return active.length > 0;
  }

  async signalReady(): Promise<void> {
    await kernelControlRequest("ready");
  }

  async requestRestart(operationId: string): Promise<void> {
    await kernelControlRequest("restart", operationId);
  }
}
