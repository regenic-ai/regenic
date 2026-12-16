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
  private maintenanceHeld = false;
  private maintenanceRunning = false;
  private inFlight: Promise<void> | null = null;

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

  async pauseForMaintenance(): Promise<void> {
    this.maintenanceHeld = true;
    this.stopBackground();
    const running = this.inFlight;
    if (!running) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        running,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Store maintenance is still running. Apply changes later.")), 10_000);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  resumeAfterMaintenance(): void {
    this.maintenanceHeld = false;
    this.scheduleStoreMaintenance();
  }

  private scheduleStoreMaintenance(): void {
    if (this.maintenanceHeld || this.maintainFinished || this.maintainTimer || !this.runtime.isReady()) {
      return;
    }
    this.maintainTimer = setTimeout(() => {
      this.maintainTimer = undefined;
      void this.maybeMaintainStore();
    }, HUMAN_IDLE_MS);
  }

  private async maybeMaintainStore(): Promise<void> {
    if (this.maintenanceHeld || this.maintainFinished || !this.runtime.isReady()) {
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
    const run = this.performStoreMaintenance();
    this.inFlight = run;
    try {
      await run;
    } finally {
      if (this.inFlight === run) this.inFlight = null;
    }
  }

  private async performStoreMaintenance(): Promise<void> {
    if (this.maintenanceHeld) return;
    const authority = this.runtime.requireHost().get("authority") as {
      maintainStore?: () => Promise<{ deleted: number }>;
    };
    if (typeof authority.maintainStore !== "function") {
      this.maintainFinished = true;
      return;
    }
    if (this.maintenanceHeld) return;
    const databasePath = this.runtime.getOptions()?.database;
    this.maintenanceRunning = true;
    try {
      await this.work.pauseForMaintenance();
      try {
        await this.connectors.pauseForMaintenance();
        try {
          if (this.maintenanceHeld) return;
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
