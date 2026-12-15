import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Inject, Injectable, OnModuleDestroy, OnModuleInit, Optional } from "@nestjs/common";
import { loadEnv, replicaCount, resolveAuthorityBackend } from "@regenic/config";
import { kernelRestartRequired, type PluginEntry } from "@regenic/plugin-manager";
import type { NextFunction, Request, Response } from "express";
import { resolvePluginDirectory } from "./channel-plugins";
import { bootedPluginSystem } from "./plugin-boot";
import { kernelController, kernelControlRequest } from "./kernel-control";
import { PersonalPluginService } from "./personal-plugin.service";
import { PersonalRuntimeService } from "./personal-runtime.service";
import { PersonalWorkService } from "./personal-work.service";
import { PersonalStoreMaintenanceService } from "./personal-store-maintenance.service";
import { PersonalConnectorService } from "./personal-connector.service";
import { PluginApplyJournal, PluginApplyError, changedPlugins, pluginSnapshot, pluginRevision,
  type PluginSnapshot, type PluginApplyOperation } from "./plugin-apply-journal";

@Injectable()
export class PluginApplyService implements OnModuleInit, OnModuleDestroy {
  readonly bootId = randomUUID();
  readonly journal: PluginApplyJournal | null;
  private loaded: PluginSnapshot = {};
  private coreId: string | null = null;
  private maintaining = false;
  private writes = 0;
  private applyResponses = 0;
  private timer?: ReturnType<typeof setInterval>;
  private busy = false;
  private stop?: () => Promise<void>;
  private initialized = false;
  private journalError: string | null = null;

  constructor(
    @Inject(PersonalPluginService) private readonly plugins: PersonalPluginService,
    @Inject(PersonalRuntimeService) private readonly runtime: PersonalRuntimeService,
    @Inject(PersonalWorkService) private readonly work: PersonalWorkService,
    @Inject(PersonalConnectorService) private readonly connectors: PersonalConnectorService,
    @Optional() @Inject(PersonalStoreMaintenanceService) private readonly storeMaintenance?: PersonalStoreMaintenanceService,
  ) {
    const directory = resolvePluginDirectory();
    this.journal = directory ? new PluginApplyJournal(resolve(directory)) : null;
  }
  async onModuleInit(): Promise<void> {
    if (!this.journal) return;
    try {
      this.coreId = await this.journal.initialize();
      this.loaded = pluginSnapshot(await this.entries());
      this.initialized = true;
    } catch (error) {
      // Optional update metadata must not take down inbox, replies, or task APIs.
      this.initialized = false;
      this.coreId = null;
      this.journalError = (error as Error).message;
      console.error("Plugin application metadata is unavailable", error);
    }
  }
  async entries(): Promise<Record<string, PluginEntry>> {
    if (!this.journal) return {};
    try { return (JSON.parse(await readFile(join(this.journal.directory, "state.json"), "utf8")) as { plugins: Record<string, PluginEntry> }).plugins; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}; throw error; }
  }
  capability() {
    const backend = resolveAuthorityBackend(loadEnv());
    const supported = backend.driver === "sqlite" && replicaCount() === 1;
    return { mode: this.initialized && this.runtime.isReady() && supported && kernelController() ? "automatic" as const : "manual" as const,
      controller: kernelController(), reason: this.journalError ? "apply_journal_unavailable" : !supported ? "single_sqlite_core_required" : !kernelController() ? "supervisor_required" : null };
  }
  async state() {
    const desired = pluginSnapshot(await this.entries());
    const active = this.journalError ? null : await this.journal?.active() ?? null;
    return { core_id: this.coreId, boot_id: this.bootId, desired_revision: pluginRevision(desired),
      applied_revision: pluginRevision(active?.before ?? this.loaded), restart_required: changedPlugins(this.loaded, desired),
      pending_changes: changedPlugins(this.loaded, desired).map((id) => ({ id, from: this.loaded[id] ?? null, to: desired[id] ?? null })),
      apply_capability: this.capability(), active_operation: active,
      latest_operation: this.journalError ? null : await this.journal?.latest() ?? null };
  }
  /** Hot registrations do not require a restart, but other changes keep their boot baseline. */
  noteHotApplied(id: string, entry: PluginEntry): void {
    const snapshot = pluginSnapshot({ [id]: entry });
    if (snapshot[id]) this.loaded[id] = snapshot[id]; else delete this.loaded[id];
  }
  async accept(key: string, expected: string): Promise<PluginApplyOperation> {
    if (!this.journal || !this.initialized) throw new PluginApplyError("plugin_apply_unavailable", "Plugin manager is unavailable.", 503);
    return this.journal.exclusive(async () => {
      // Idempotent recovery remains available even if the supervisor has since disconnected.
      const old = (await this.journal!.read()).operations.find((op) => op.key === key);
      if (!old && (!(await this.plugins.managedState()).available || !this.runtime.isReady() || bootedPluginSystem().error)) {
        throw new PluginApplyError("plugin_apply_unavailable", "Wait for the core and plugin manager to become ready.", 503);
      }
      if (!old && this.capability().mode !== "automatic") throw new PluginApplyError("plugin_apply_manual", "Restart Regenic on the core computer to apply these changes.");
      const entries = await this.entries();
      if (!old && Object.values(entries).some((entry) => !entry.enabled && entry.pending?.to)) {
        throw new PluginApplyError("plugin_apply_disabled_update", "Enable plugins with staged updates before applying the changes.");
      }
      const target = pluginSnapshot(entries);
      if (!old && pluginRevision(target) === pluginRevision(this.loaded) && Object.values(entries).some((entry) => entry.pending)) {
        throw new PluginApplyError("plugin_apply_stabilizing", "Plugins are still starting. Wait for the current versions to settle.");
      }
      return this.journal!.accept(key, expected, target, this.loaded, this.bootId);
    });
  }
  /** Installed before route dispatch. All plugin mutations share the acceptance lock. */
  middleware = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const write = !["GET", "HEAD", "OPTIONS"].includes(req.method);
    const apply = req.path === "/v1/admin/plugins/apply";
    if (!write) { next(); return; }
    if (this.maintaining && !apply) {
      res.status(503).json({ error: { code: "plugin_maintenance", message: "Plugin changes are being applied. Try again after the core reconnects." } }); return;
    }
    let applyResponse = apply;
    if (applyResponse) this.applyResponses++;
    let counted = !apply;
    if (counted) this.writes++;
    const finished = () => { if (applyResponse) { applyResponse = false; this.applyResponses--; } if (counted) { counted = false; this.writes--; } };
    res.once("finish", finished); res.once("close", finished);
    if (!req.path.startsWith("/v1/admin/plugins") || apply || !this.journal) { next(); return; }
    try {
      if (this.journalError) throw new PluginApplyError("plugin_apply_unavailable", "Plugin application metadata requires repair before changing plugins.", 503);
      await this.journal.exclusive(async () => {
        if (await this.journal!.active()) throw new PluginApplyError("plugin_apply_busy", "Wait for the active plugin operation to finish.");
        await new Promise<void>((done) => { res.once("finish", done); res.once("close", done); next(); });
      });
    } catch (error) {
      finished();
      if (!res.headersSent) res.status(error instanceof PluginApplyError ? error.status : 500).json({ error: {
        code: error instanceof PluginApplyError ? error.code : "plugin_apply_failed", message: (error as Error).message,
      } });
    }
  };
  start(stop: () => Promise<void>): void {
    this.stop = stop;
    // The timer also recovers accepted operations when a response/desktop disappears.
    this.timer = setInterval(() => { void this.tick().catch((error) => console.error("Plugin application failed", error)); }, 1_000);
    this.timer.unref();
    void kernelControlRequest("ready").catch(() => undefined);
  }
  async tick(): Promise<void> {
    if (this.busy || !this.journal || this.journalError) return;
    this.busy = true;
    try {
      const op = await this.journal.active();
      if (!op) return;
      if (op.deadline < Date.now()) { await this.journal.update(op.id, { phase: "failed", error: "Plugin application timed out. Check the core before retrying." }); return; }
      if (op.boot_id !== this.bootId) {
        await this.verify(op); return;
      }
      if (op.phase === "prepared" && this.stop && this.applyResponses === 0) await this.drainAndRestart(op);
    } finally { this.busy = false; }
  }
  private async drainAndRestart(op: PluginApplyOperation): Promise<void> {
    this.maintaining = true;
    try {
      await this.journal!.update(op.id, { phase: "draining" });
      const deadline = Date.now() + 30_000;
      await this.storeMaintenance?.pauseForPluginApply();
      while (this.writes > 0) {
        if (Date.now() > deadline) throw new Error("Requests are still running. Apply changes later.");
        await new Promise((done) => setTimeout(done, 50));
      }
      await this.work.pauseForMaintenance(Math.max(1, deadline - Date.now()));
      await this.connectors.pauseForMaintenance(Math.max(1, deadline - Date.now()));
      if (Date.now() > deadline) throw new Error("The core did not become quiet in time. Apply changes later.");
      const active = await this.runtime.requireHost().get("authority").listWorkItems(this.runtime.orgId(), { statuses: ["running", "waiting_human"] });
      if (active.length) throw new Error("Work is still active. Apply changes after it finishes.");
      if (pluginRevision(pluginSnapshot(await this.entries())) !== op.revision) throw new Error("Plugin changes changed during application. Refresh and confirm again.");
      await kernelControlRequest("restart", op.id);
      await this.stop!();
    } catch (error) {
      await this.journal!.update(op.id, { phase: "failed", error: (error as Error).message });
      this.maintaining = false;
      this.connectors.resumeAfterMaintenance(); this.work.resumeAfterMaintenance();
      this.storeMaintenance?.resumeAfterPluginApply();
    }
  }
  private async verify(op: PluginApplyOperation): Promise<void> {
    if (op.core_id !== this.coreId) throw new Error("Operation belongs to a different core.");
    const managed = await this.plugins.managedState();
    if (!this.runtime.isReady() || !managed.available || bootedPluginSystem().error) return;
    const entries = await this.entries();
    const actual = pluginSnapshot(entries, false);
    const desired = pluginSnapshot(entries);
    if (pluginRevision(desired) !== op.revision) {
      const runtimeRevision = (snapshot: PluginSnapshot) => pluginRevision(Object.fromEntries(Object.entries(snapshot)
        .map(([id, entry]) => [id, { ...entry, source: "" }])));
      const restored = runtimeRevision(actual) === runtimeRevision(op.before);
      await this.journal!.update(op.id, { phase: restored ? "rolled_back" : "failed", error: restored ? "Update failed; the previous plugin configuration was restored." : "The requested plugin configuration could not be loaded." }); return;
    }
    for (const [id, target] of Object.entries(op.target)) {
      if (target.enabled && kernelRestartRequired(entries[id]) && this.plugins.runtime(id)?.status !== "loaded") return;
    }
    const boot = JSON.parse(await readFile(join(this.journal!.directory, "boot.json"), "utf8")) as { phase: string };
    if (boot.phase !== "idle" || pluginRevision(actual) !== op.revision) {
      if (op.phase !== "stabilizing") await this.journal!.update(op.id, { phase: "stabilizing" });
      return;
    }
    this.loaded = actual;
    await this.journal!.update(op.id, { phase: "succeeded" });
  }
  onModuleDestroy(): void { if (this.timer) clearInterval(this.timer); }
}
