import { Inject, Injectable, OnModuleDestroy } from "@nestjs/common";
import { KernelRuntimeService } from "./kernel-runtime.service";
import { PersonalConnectorService } from "./personal-connector.service";
import { HUMAN_IDLE_MS, isHumanIdle } from "./personal-human-pace";
import { STORE_BUSY_MESSAGE } from "./personal-errors";
import { pullStatus } from "./personal-pull-status";
import { PersonalRuntimeService } from "./personal-runtime.service";
import { PersonalWorkService } from "./personal-work.service";

@Injectable()
export class PersonalStoreMaintenanceService implements OnModuleDestroy {
  private maintainTimer: ReturnType<typeof setTimeout> | undefined;
  private maintainFinished = false;
  private pluginApplyHold = false;
  private maintenanceRunning = false;

  constructor(
    @Inject(PersonalRuntimeService)
    private readonly runtime: PersonalRuntimeService,
    @Inject(KernelRuntimeService)
    private readonly kernelRuntime: KernelRuntimeService,
    @Inject(PersonalConnectorService)
    private readonly connectors: PersonalConnectorService,
    @Inject(PersonalWorkService)
    private readonly work: PersonalWorkService,
  ) {}

  startAfterListen(): void {
    this.scheduleStoreMaintenance();
  }

  stopBackground(): void {
    if (this.maintainTimer) {
      clearTimeout(this.maintainTimer);
      this.maintainTimer = undefined;
    }
  }

  onModuleDestroy(): void {
    this.maintainFinished = true;
    this.stopBackground();
  }

  async pauseForPluginApply(): Promise<void> {
    this.pluginApplyHold = true;
    this.stopBackground();
    const deadline = Date.now() + 10_000;
    while (this.maintenanceRunning) {
      if (Date.now() > deadline) throw new Error("Store maintenance is still running. Apply changes later.");
      await new Promise((done) => setTimeout(done, 50));
    }
  }

  resumeAfterPluginApply(): void {
    this.pluginApplyHold = false;
    this.scheduleStoreMaintenance();
  }

  private scheduleStoreMaintenance(): void {
    if (this.pluginApplyHold || this.maintainFinished || this.maintainTimer || !this.runtime.isReady()) {
      return;
    }
    this.maintainTimer = setTimeout(() => {
      this.maintainTimer = undefined;
      void this.maybeMaintainStore();
    }, HUMAN_IDLE_MS);
  }

  private async maybeMaintainStore(): Promise<void> {
    if (this.pluginApplyHold || this.maintainFinished || !this.runtime.isReady()) {
      return;
    }
    if (
      !isHumanIdle() ||
      this.kernelRuntime.shouldDeferBackgroundSync() ||
      pullStatus.phase === "pulling"
    ) {
      this.scheduleStoreMaintenance();
      return;
    }
    const authority = this.runtime.requireHost().get("authority") as {
      maintainStore?: () => Promise<{ deleted: number }>;
    };
    if (typeof authority.maintainStore !== "function") {
      this.maintainFinished = true;
      return;
    }
    const databasePath = this.runtime.getOptions()?.database;
    this.maintenanceRunning = true;
    try {
      await this.work.pauseForMaintenance();
      try {
        await this.connectors.pauseForMaintenance();
        try {
          await authority.maintainStore();
        } finally {
          this.connectors.resumeAfterMaintenance();
        }
      } finally {
        this.work.resumeAfterMaintenance();
      }
    } catch (error) {
      if (isStoreMaintenanceBusy(error)) {
        this.scheduleStoreMaintenance();
        return;
      }
      const target = databasePath ? ` (${databasePath})` : "";
      console.warn(`authority store maintenance failed${target}`, error);
    } finally { this.maintenanceRunning = false; }
    this.scheduleStoreMaintenance();
  }
}

function isStoreMaintenanceBusy(error: unknown): boolean {
  return error instanceof Error && error.message === STORE_BUSY_MESSAGE;
}
