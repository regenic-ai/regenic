import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Inject, Injectable, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { kernelRestartRequired, type PluginEntry } from "@regenic/plugin-manager";
import { resolvePluginDirectory } from "./channel-plugins";
import { PluginLoadBaseline } from "./plugin-load-baseline";
import { PluginApplyRequestGate } from "./plugin-apply-request-gate";
import { PLUGIN_APPLY_RUNTIME, type PluginApplyRuntime } from "./plugin-apply-runtime";
import { PluginApplyJournal, PluginApplyError, changedPlugins, pluginSnapshot, pluginRevision,
  type PluginSnapshot, type PluginApplyOperation } from "./plugin-apply-journal";

@Injectable()
export class PluginApplyService implements OnModuleInit, OnModuleDestroy {
  readonly bootId = randomUUID();
  private readonly journal: PluginApplyJournal | null;
  private coreId: string | null = null;
  private timer?: ReturnType<typeof setInterval>;
  private busy = false;
  private stop?: () => Promise<void>;
  private initialized = false;
  private journalError: string | null = null;

  constructor(
    @Inject(PLUGIN_APPLY_RUNTIME) private readonly runtime: PluginApplyRuntime,
    @Inject(PluginApplyRequestGate) private readonly requests: PluginApplyRequestGate,
    @Inject(PluginLoadBaseline) private readonly baseline: PluginLoadBaseline,
  ) {
    const directory = resolvePluginDirectory();
    this.journal = directory ? new PluginApplyJournal(resolve(directory)) : null;
  }
  async onModuleInit(): Promise<void> {
    if (!this.journal) return;
    try {
      this.coreId = await this.journal.initialize();
      this.baseline.replace(pluginSnapshot(await this.entries()));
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
    const { supported, controller } = this.runtime.deployment();
    return { mode: this.initialized && this.runtime.isReady() && supported && controller ? "automatic" as const : "manual" as const,
      controller, reason: this.journalError ? "apply_journal_unavailable" : !supported ? "single_sqlite_core_required" : !controller ? "supervisor_required" : null };
  }
  async state() {
    const desired = pluginSnapshot(await this.entries());
    const active = this.journalError ? null : await this.journal?.active() ?? null;
    const loaded = this.baseline.snapshot;
    const changes = changedPlugins(loaded, desired);
    return { core_id: this.coreId, boot_id: this.bootId, desired_revision: pluginRevision(desired),
      applied_revision: pluginRevision(active?.before ?? loaded), restart_required: changes,
      pending_changes: changes.map((id) => ({ id, from: loaded[id] ?? null, to: desired[id] ?? null })),
      apply_capability: this.capability(), active_operation: active,
      latest_operation: this.journalError ? null : await this.journal?.latest() ?? null };
  }
  async accept(key: string, expected: string): Promise<PluginApplyOperation> {
    if (!this.journal || !this.initialized) throw new PluginApplyError("plugin_apply_unavailable", "Plugin manager is unavailable.", 503);
    return this.journal.exclusive(async () => {
      // Idempotent recovery remains available even if the supervisor has since disconnected.
      const old = (await this.journal!.read()).operations.find((op) => op.key === key);
      if (!old && !(await this.runtime.pluginsReady())) {
        throw new PluginApplyError("plugin_apply_unavailable", "Wait for the core and plugin manager to become ready.", 503);
      }
      if (!old && this.capability().mode !== "automatic") throw new PluginApplyError("plugin_apply_manual", "Restart Regenic on the core computer to apply these changes.");
      const entries = await this.entries();
      if (!old && Object.values(entries).some((entry) => !entry.enabled && entry.pending?.to)) {
        throw new PluginApplyError("plugin_apply_disabled_update", "Enable plugins with staged updates before applying the changes.");
      }
      const target = pluginSnapshot(entries);
      if (!old && pluginRevision(target) === pluginRevision(this.baseline.snapshot) && Object.values(entries).some((entry) => entry.pending)) {
        throw new PluginApplyError("plugin_apply_stabilizing", "Plugins are still starting. Wait for the current versions to settle.");
      }
      return this.journal!.accept(key, expected, target, this.baseline.snapshot, this.bootId);
    });
  }
  async operation(id: string): Promise<PluginApplyOperation> {
    if (!this.journal || this.journalError) {
      throw new PluginApplyError("plugin_apply_unavailable", "Plugin application is unavailable.", 503);
    }
    return this.journal.get(id);
  }

  /** Serialize plugin mutations with operation acceptance. */
  async withPluginMutation(run: () => Promise<void>): Promise<void> {
    const journal = this.journal;
    if (!journal) return run();
    if (this.journalError) {
      throw new PluginApplyError("plugin_apply_unavailable", "Plugin application metadata requires repair before changing plugins.", 503);
    }
    await journal.exclusive(async () => {
      if (await journal.active()) {
        throw new PluginApplyError("plugin_apply_busy", "Wait for the active plugin operation to finish.");
      }
      await run();
    });
  }

  start(stop: () => Promise<void>): void {
    this.stop = stop;
    // The timer also recovers accepted operations when a response/desktop disappears.
    this.timer = setInterval(() => { void this.tick().catch((error) => console.error("Plugin application failed", error)); }, 1_000);
    this.timer.unref();
    void this.runtime.signalReady().catch(() => undefined);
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
      if (op.phase === "prepared" && this.stop && !this.requests.hasApplyResponses) await this.drainAndRestart(op);
    } finally { this.busy = false; }
  }
  private async drainAndRestart(op: PluginApplyOperation): Promise<void> {
    this.requests.holdWrites();
    try {
      await this.journal!.update(op.id, { phase: "draining" });
      const deadline = Date.now() + 30_000;
      await this.runtime.pauseStoreMaintenance();
      await this.requests.drainWrites(deadline);
      await this.runtime.pauseBackground(deadline);
      if (Date.now() > deadline) throw new Error("The core did not become quiet in time. Apply changes later.");
      if (await this.runtime.hasActiveWork()) throw new Error("Work is still active. Apply changes after it finishes.");
      if (pluginRevision(pluginSnapshot(await this.entries())) !== op.revision) throw new Error("Plugin changes changed during application. Refresh and confirm again.");
      await this.runtime.requestRestart(op.id);
      await this.stop!();
    } catch (error) {
      try {
        await this.journal!.update(op.id, { phase: "failed", error: (error as Error).message });
      } finally {
        this.requests.releaseWrites();
        this.runtime.resumeBackground();
      }
    }
  }
  private async verify(op: PluginApplyOperation): Promise<void> {
    if (op.core_id !== this.coreId) throw new Error("Operation belongs to a different core.");
    if (!(await this.runtime.pluginsReady())) return;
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
      if (target.enabled && kernelRestartRequired(entries[id]) && !this.runtime.isPluginLoaded(id)) return;
    }
    const boot = JSON.parse(await readFile(join(this.journal!.directory, "boot.json"), "utf8")) as { phase: string };
    if (boot.phase !== "idle" || pluginRevision(actual) !== op.revision) {
      if (op.phase !== "stabilizing") await this.journal!.update(op.id, { phase: "stabilizing" });
      return;
    }
    this.baseline.replace(actual);
    await this.journal!.update(op.id, { phase: "succeeded" });
  }
  onModuleDestroy(): void { if (this.timer) clearInterval(this.timer); }
}
