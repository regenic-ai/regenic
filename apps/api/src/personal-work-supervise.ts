import {
  heldSourceBody,
  recipeTriggerOf,
  recipeWantsWriteBack,
  runItemsFromHandle,
  type PlannedRunItem,
  workRunHandleMatchesExecution,
  type ExecutorContext,
  type ExecutorRunHandle,
  type Recipe,
  type TaskExecutor,
  type WorkItem,
  type WorkRun,
  finishWithin,
  workCancelMs,
  workIdleStallMs,
  workStallDecision,
  workToolStallMs,
} from "@regenic/domain";
import { PersonalWorkChannel } from "./personal-work-channel";
import { releaseFinishedAgentThread } from "./personal-work-lifecycle";
import { PersonalRuntimeService } from "./personal-runtime.service";
import type { PersonalWorkWait } from "./personal-work-wait";
import { isWorkTickShutdown } from "./personal-work-support";
import {
  answerFromInboxEnd,
  holdUnprovenRequest,
  isStaleWork,
  mergeRunCheckpoint,
  promptRequestIdOf,
  shouldForceReap,
  workAgeMs,
  workReapStaleMs,
  WORK_REAP_FOLLOW_COOLDOWN_MS,
  WORK_REAP_LOG_EVERY_MS,
} from "./personal-work-reap";
import { isSystemRecipeId } from "./personal-system-work";
import { PersonalConnectorError } from "./personal-errors";
import { workExecutorMatchesInstallation } from "./personal-executor-binding";

export class PersonalWorkSupervise {
  private waits?: PersonalWorkWait;
  private holdClientTools?: (run: WorkRun, handle: ExecutorRunHandle) => Promise<ExecutorRunHandle>;
  private readonly lastReapLog = new Map<string, number>();
  private readonly lastFollow = new Map<string, number>();
  /** Per-work-item override for try-once / dry write-back. */
  private readonly writeBackOverride = new Map<string, boolean>();

  constructor(
    private readonly runtime: PersonalRuntimeService,
    private readonly channel: PersonalWorkChannel,
    private readonly touchInboxDigest?: () => void,
    private readonly workUpdated?: (workItemId: string) => void,
    private readonly runUpdated?: (runId: string) => void,
  ) {}

  bindWaits(waits: PersonalWorkWait): void {
    this.waits = waits;
  }

  bindClientTools(hold: (run: WorkRun, handle: ExecutorRunHandle) => Promise<ExecutorRunHandle>): void {
    this.holdClientTools = hold;
  }

  setWriteBackOverride(workItemId: string, value: boolean): void {
    this.writeBackOverride.set(workItemId, value);
  }

  clearWriteBackOverride(workItemId: string): void {
    this.writeBackOverride.delete(workItemId);
  }

  /** Respect try-once keep-here when deciding whether to flush a queued delivery. */
  allowsWriteBack(itemId: string, recipe: Recipe): boolean {
    return this.wantsWriteBack(itemId, recipe);
  }

  private wantsWriteBack(itemId: string, recipe: Recipe): boolean {
    if (this.writeBackOverride.has(itemId)) {
      return this.writeBackOverride.get(itemId) === true;
    }
    return recipeWantsWriteBack(recipe);
  }

  async refreshRuns(): Promise<void> {
    const host = this.runtime.requireHost();
    const orgId = this.runtime.orgId();
    const items = await host.get("authority").listWorkItems(orgId, {
      statuses: ["running", "waiting_human", "skipped"],
    });
    const active = [...items].sort((left, right) =>
      left.created_at.localeCompare(right.created_at),
    );
    for (const item of active) {
      const recipe = item.recipe_id
        ? await host.get("authority").getRecipe(orgId, item.recipe_id)
        : null;
      const run = await host.get("authority").getActiveWorkRun(orgId, item.id);
      if (!run && (item.status === "running" || item.status === "waiting_human")) {
        const closed = await host.get("authority").closeOrphanActiveWork(
          orgId, item.id, new Date().toISOString(),
        );
        if (closed) {
          console.error("personal work current run requires reconciliation", {
            org_id: orgId,
            work_item_id: item.id,
            current_run_id: item.current_run_id,
            code: item.current_run_id ? "current_run_not_found" : "execution_identity_unknown",
          });
          this.workUpdated?.(item.id);
          this.touchInboxDigest?.();
          continue;
        }
      }
      if (recipe && !run && !item.current_run_id) {
        console.error("personal work current run requires reconciliation", {
          org_id: orgId,
          work_item_id: item.id,
          code: "execution_identity_unknown",
        });
      }
      if (!run || (!recipe && run.write_back_required === undefined)) {
        continue;
      }
      try {
        await this.refreshOne(item, recipe, run);
      } catch (error) {
        if (isWorkTickShutdown(error)) {
          throw error;
        }
        console.error("personal work run refresh failed", {
          org_id: orgId,
          work_item_id: item.id,
          run_id: run.id,
          executor_type: run.executor_type,
        }, error);
      }
    }
    this.retainSupervision(new Set(active.map((item) => item.id)));
  }

  async refreshOne(
    item: WorkItem,
    recipe: Recipe | null,
    run: WorkRun,
  ): Promise<void> {
    if (run.start_state === "pending") {
      return;
    }
    if (run.start_state === "uncertain") {
      if (item.status === "skipped") return;
      await this.reconcileUncertainStart(item, recipe, run);
      return;
    }
    if ((!run.external_run_id && !run.agent_thread_id)
      || (item.status === "skipped" && !run.external_run_id)) {
      console.error("personal work execution requires identity reconciliation", {
        org_id: item.org_id, work_item_id: item.id, run_id: run.id,
        code: "execution_identity_unknown",
      });
      return;
    }
    const host = this.runtime.requireHost();
    const executor = host.get("executors").get(run.executor_type);
    if (!executor || !workExecutorMatchesInstallation(run, executor)) {
      return;
    }
    const ctx = this.channel.contextFor(executor);
    let handle = await executor.status(run, ctx);
    this.requireMatchingHandle(run, handle);
    const now = Date.now();
    if (item.status !== "skipped" && handle.status === "running") {
      handle = await this.stopIfStalled(item, run, handle, executor, ctx, now);
    }
    const requestId = promptRequestIdOf(run.checkpoint);
    const stale = item.status !== "skipped" && isStaleWork(run.created_at, now, workReapStaleMs());
    // A stored request id is not a session watermark. Do not reap it from inbox text.
    if (!requestId && stale && handle.status === "running") {
      // App chains reuse one work item for every question. Age the attempt, not the chain,
      // or a new question is reaped as soon as the first turn/end lands.
      handle = await this.reapIfInboxEnded(item, run, handle, executor, ctx, now);
    }
    await this.applyFreshHandle(item, recipe, run, handle);
  }

  /**
   * Follow and the wait loop can commit thread state after this run was read.
   * Reload the same run before observing it, and once more if that commit loses the race.
   */
  private async applyFreshHandle(
    item: WorkItem,
    recipe: Recipe | null,
    run: WorkRun,
    handle: ExecutorRunHandle,
  ): Promise<void> {
    const target = await this.loadObservationTarget(item, run);
    try {
      await this.applyHandle(target.item, recipe, target.run, handle);
    } catch (error) {
      if (!isStaleObservation(error)) throw error;
      const latest = await this.loadObservationTarget(item, run);
      await this.applyHandle(latest.item, recipe, latest.run, handle);
    }
  }

  private async loadObservationTarget(
    item: WorkItem,
    run: WorkRun,
  ): Promise<{ item: WorkItem; run: WorkRun }> {
    const authority = this.runtime.requireHost().get("authority");
    const freshItem = await authority.getWorkItem(item.org_id, item.id);
    const freshRun = freshItem
      ? await authority.getWorkRun(item.org_id, run.id)
      : null;
    if (!freshItem || !freshRun
      || freshItem.current_run_id !== run.id
      || freshRun.work_item_id !== item.id) {
      throw new PersonalConnectorError(
        "execution_observation_conflict",
        "Work changed while its executor was being observed. Refresh the work item before applying another observation.",
        409,
      );
    }
    if (JSON.stringify(freshRun.prompts) !== JSON.stringify(run.prompts)) {
      throw new PersonalConnectorError(
        "execution_observation_conflict",
        "The run questions changed during observation. Read a fresh executor status.",
        409,
      );
    }
    return { item: freshItem, run: freshRun };
  }

  /** A stored request id is not completed by session text or a session-level exit. */
  private async correlateCommittedHandle(
    run: WorkRun,
    handle: ExecutorRunHandle,
  ): Promise<ExecutorRunHandle> {
    // Start, observation and recovery all pass the executor handle through here.
    // Drop a planted request id before the observation replaces the checkpoint.
    if (handle.checkpoint) {
      const checkpoint = mergeRunCheckpoint(run.checkpoint, handle.checkpoint);
      handle = checkpoint ? { ...handle, checkpoint } : { ...handle, checkpoint: undefined };
    }
    if (!this.executorHoldsUnproven(run)) return handle;
    return holdUnprovenRequest(run, handle);
  }

  /**
   * Only an executor that says its output is not proven keeps a request open.
   * A mounted executor that omits the field still finishes the previous way.
   * An unknown executor shape keeps the stored request unresolved.
   */
  private executorHoldsUnproven(run: WorkRun): boolean {
    if (!promptRequestIdOf(run.checkpoint)) return false;
    const found = this.runtime.requireHost().get("executors").get(run.executor_type);
    if (!found || typeof found.capabilities !== "function") return true;
    return found.capabilities().output_proven === false;
  }

  private async reconcileUncertainStart(
    item: WorkItem,
    recipe: Recipe | null,
    run: WorkRun,
  ): Promise<void> {
    if (!run.external_run_id && !run.agent_thread_id) return;
    const host = this.runtime.requireHost();
    const executor = host.get("executors").get(run.executor_type);
    if (!executor || !workExecutorMatchesInstallation(run, executor)) return;
    const handle = await executor.status(run, this.channel.contextFor(executor));
    if (!hasPositiveStartEvidence(handle)
      || !handle.external_run_id?.trim()
      || !workRunHandleMatchesExecution(run, handle)) return;
    const authority = host.get("authority");
    const confirmed = await authority.checkpointWorkRunStart({
      expected_item: item,
      expected_run: run,
      kind: "submitted",
      external_run_id: handle.external_run_id,
      ...(run.agent_thread_id ? { agent_thread_id: run.agent_thread_id } : {}),
      ...(handle.result ? { result: handle.result } : {}),
      now: new Date().toISOString(),
    });
    if (confirmed.outcome === "conflict") {
      throw new PersonalConnectorError(
        "execution_start_conflict",
        `Work start confirmation rejected: ${confirmed.reason}. Refresh the work item.`,
        409,
      );
    }
    await this.applyHandle(confirmed.item, recipe, confirmed.run, handle);
  }

  /**
   * A synthetic working heartbeat is not progress. When the executor reports
   * real progress and that progress has stopped, cancel the run and fail it.
   * Executors that omit progress keep the inbox-end reap.
   */
  private async stopIfStalled(
    item: WorkItem,
    run: WorkRun,
    handle: ExecutorRunHandle,
    executor: TaskExecutor,
    ctx: ExecutorContext,
    now: number,
  ): Promise<ExecutorRunHandle> {
    const decision = workStallDecision({
      now,
      progress: handle.progress,
      idleMs: workIdleStallMs(),
      toolMs: workToolStallMs(),
    });
    if (!decision.stalled || !decision.reason) return handle;
    console.error("personal work progress stalled", {
      org_id: item.org_id,
      work_item_id: item.id,
      run_id: run.id,
      executor_type: run.executor_type,
      reason: decision.reason,
      current_tool: handle.progress?.current_tool,
      last_progress_at: handle.progress?.last_progress_at,
      owner_alive: handle.progress?.owner_alive,
    });
    let stopped = handle.progress?.owner_alive === false;
    if (executor.cancel) {
      try {
        const cancelled = await finishWithin(executor.cancel(run, ctx), workCancelMs());
        if (cancelled.done && cancelled.value?.status === "cancelled") stopped = true;
        if (!cancelled.done) {
          console.error("personal work stall cancel timed out", {
            work_item_id: item.id,
            run_id: run.id,
            executor_type: run.executor_type,
          });
        }
      } catch (error) {
        console.error("personal work stall cancel failed", {
          work_item_id: item.id,
          run_id: run.id,
        }, error);
      }
    }
    const reason = stopped ? decision.reason
      : decision.reason + " 尚未确认执行器已停止，请先核对原会话，避免重复执行。";
    return {
      external_run_id: handle.external_run_id,
      agent_thread_id: handle.agent_thread_id ?? run.agent_thread_id,
      status: "failed",
      request_closed: true,
      result: { summary: reason, kind: "error", reason },
      transcript: {
        kind: "system",
        text: reason,
        turn: { state: "ended", ok: false, reason },
      },
      ...(handle.progress ? { progress: handle.progress } : {}),
    };
  }

  private async reapIfInboxEnded(
    item: WorkItem,
    run: WorkRun,
    handle: ExecutorRunHandle,
    executor: TaskExecutor,
    ctx: ExecutorContext,
    now: number,
  ): Promise<ExecutorRunHandle> {
    const sysoutId = run.agent_thread_id ?? run.external_run_id;
    const waitAttached = this.waits?.attached(run.id) ?? false;
    if (!waitAttached) {
      this.waits?.attach(item, run, executor);
    }
    let followed = false;
    const dueFollow =
      !this.lastFollow.has(item.id) ||
      now - (this.lastFollow.get(item.id) ?? 0) >= WORK_REAP_FOLLOW_COOLDOWN_MS;
    if (sysoutId && dueFollow) {
      this.lastFollow.set(item.id, now);
      try {
        followed = (await this.waits?.followSysout(item, run)) ?? false;
      } catch (error) {
        console.error("personal work follow-before-reap failed", error);
      }
      if (followed) {
        handle = await executor.status(run, ctx);
        this.requireMatchingHandle(run, handle);
      }
    }
    if (handle.status !== "running" || !sysoutId) {
      this.logReapProbe(item, run, handle, {
        waitAttached,
        followed,
        sysoutId,
        now,
      });
      return handle;
    }
    let scan;
    let transcript;
    try {
      const inspected = await this.channel.inspectSysout(sysoutId);
      scan = inspected.scan;
      transcript = inspected.transcript;
    } catch (error) {
      console.error("personal work transcript inspect failed", error);
      this.logReapProbe(item, run, handle, {
        waitAttached,
        followed,
        sysoutId,
        now,
      });
      return handle;
    }
    const force = shouldForceReap({
      handleStatus: handle.status,
      inboxEnded: scan.inboxEnded,
      requestBound: promptRequestIdOf(run.checkpoint) !== undefined,
    });
    this.logReapProbe(item, run, handle, {
      waitAttached,
      followed,
      sysoutId,
      now,
      liveTurn: scan.liveTurn,
      liveActivity: scan.liveActivity,
      inboxEnded: scan.inboxEnded,
      transcriptTurn: transcript?.turn?.state,
      transcriptActivity: transcript?.activity,
      forced: force,
    });
    if (!force) {
      return handle;
    }
    const latest = await executor.status(run, ctx);
    this.requireMatchingHandle(run, latest);
    if (latest.status !== "running") {
      return latest;
    }
    return answerFromInboxEnd(run, scan, transcript) ?? handle;
  }

  private requireMatchingHandle(run: WorkRun, handle: ExecutorRunHandle): void {
    if (!workRunHandleMatchesExecution(run, handle)) {
      throw new PersonalConnectorError(
        "execution_observation_conflict",
        "Executor observation does not match the bound run identity.",
        409,
      );
    }
  }

  private logReapProbe(
    item: WorkItem,
    _run: WorkRun,
    handle: ExecutorRunHandle,
    extra: {
      now: number;
      waitAttached: boolean;
      followed: boolean;
      sysoutId?: string;
      liveTurn?: string;
      liveActivity?: string;
      inboxEnded?: boolean;
      transcriptTurn?: string;
      transcriptActivity?: string;
      forced?: boolean;
    },
  ): void {
    const previous = this.lastReapLog.get(item.id) ?? 0;
    if (extra.now - previous < WORK_REAP_LOG_EVERY_MS && extra.forced !== true) {
      return;
    }
    this.lastReapLog.set(item.id, extra.now);
    console.warn("personal work reap probe", {
      work_item_id: item.id,
      status: item.status,
      handle: handle.status,
      age_ms: workAgeMs(item.created_at, extra.now),
      wait_attached: extra.waitAttached,
      followed: extra.followed,
      sysout: extra.sysoutId,
      live_turn: extra.liveTurn,
      live_activity: extra.liveActivity,
      inbox_ended: extra.inboxEnded,
      transcript_turn: extra.transcriptTurn,
      transcript_activity: extra.transcriptActivity,
      forced: extra.forced === true,
    });
  }

  async applyHandle(
    item: WorkItem,
    recipe: Recipe | null,
    run: WorkRun,
    handle: ExecutorRunHandle,
  ): Promise<void> {
    const held = this.holdClientTools ? await this.holdClientTools(run, handle) : handle;
    const observed = await this.correlateCommittedHandle(run, held);
    const host = this.runtime.requireHost();
    const authority = host.get("authority");
    const now = new Date().toISOString();
    const triggerKind = run.trigger_kind ?? (recipe ? recipeTriggerOf(recipe).kind : undefined);
    if (!triggerKind) throw new Error("Historical execution requires recipe reconciliation");
    const runItems = this.plannedRunItems(run, observed, handle);
    const result = await authority.commitWorkObservation({
      expected_item: item,
      expected_run: run,
      handle: observed,
      can_write_back: run.write_back_required ?? (recipe ? this.wantsWriteBack(item.id, recipe) : false),
      trigger_kind: triggerKind,
      now,
      ...(runItems.length > 0 ? { run_items: runItems } : {}),
    });
    const savedItems = result.outcome !== "conflict" && (result.saved_run_items?.length ?? 0) > 0;
    if (result.outcome === "ignored") {
      if (savedItems) this.runUpdated?.(run.id);
      this.waits?.drop(run.id);
      this.forgetWork(item.id);
      return;
    }
    if (result.outcome === "conflict") {
      throw new PersonalConnectorError(
        "execution_observation_conflict",
        result.reason === "completed_result_changed"
          ? "Completed work results are immutable. Start a new attempt to change the result."
          : result.reason === "execution_identity_mismatch"
          ? "Executor observation does not match the bound run identity."
          : result.reason === "execution_start_unconfirmed"
          ? "Executor start must be confirmed before applying an observation."
          : result.reason === "execution_identity_unknown"
          ? "Executor identity could not be verified. Reconcile this run before applying an observation."
          : "Work changed while its executor was being observed. Refresh the work item before applying another observation.",
        409,
      );
    }
    if (savedItems) this.runUpdated?.(run.id);
    const { transition } = result;
    const nextRun = transition.run;
    if (transition.item.status === "skipped" && item.status === "skipped") {
      this.waits?.drop(run.id);
      this.writeBackOverride.delete(item.id);
      this.forgetWork(item.id);
      if (transition.changed) this.workUpdated?.(item.id);
      return;
    }
    if (transition.settled) {
      this.writeBackOverride.delete(item.id);
      this.waits?.drop(run.id);
      this.forgetWork(item.id);
      if (!isSystemRecipeId(run.recipe_id)) {
        releaseFinishedAgentThread(nextRun.agent_thread_id);
        if (transition.item.status !== item.status) {
          this.touchInboxDigest?.();
        }
      }
    }
    if (transition.changed) {
      this.workUpdated?.(item.id);
    }
  }

  /** Source thread for an unproven request. Not a result, and not tied to one adapter. */
  private plannedRunItems(
    run: WorkRun,
    observed: ExecutorRunHandle,
    claimed: ExecutorRunHandle,
  ): PlannedRunItem[] {
    const items = runItemsFromHandle(observed);
    const thread = observed.agent_thread_id ?? run.agent_thread_id;
    if (thread && this.executorHoldsUnproven(run) && observed.output_proven !== true && observed.request_closed !== true) {
      const held = (claimed.status === "completed" || claimed.status === "failed")
        && observed.status === "running";
      const requestId = promptRequestIdOf(run.checkpoint);
      items.push({
        kind: "source",
        body: {
          ...(held
            ? heldSourceBody(thread, claimed.status as "completed" | "failed")
            : { thread_id: thread, output: "unresolved" }),
          ...(requestId ? { request_id: requestId } : {}),
        },
      });
    }
    return items;
  }

  private forgetWork(workItemId: string): void {
    this.lastFollow.delete(workItemId);
    this.lastReapLog.delete(workItemId);
  }

  private retainSupervision(activeIds: ReadonlySet<string>): void {
    for (const id of this.lastFollow.keys()) {
      if (!activeIds.has(id)) this.lastFollow.delete(id);
    }
    for (const id of this.lastReapLog.keys()) {
      if (!activeIds.has(id)) this.lastReapLog.delete(id);
    }
  }
}

function isStaleObservation(error: unknown): boolean {
  return error instanceof PersonalConnectorError
    && error.code === "execution_observation_conflict"
    && error.message.startsWith("Work changed while its executor was being observed.");
}

function hasPositiveStartEvidence(handle: ExecutorRunHandle): boolean {
  if (handle.status === "completed" || handle.status === "cancelled") return true;
  if (handle.status === "running") {
    return handle.transcript?.turn?.state === "open"
      || handle.transcript?.activity === "working";
  }
  if (handle.status === "waiting_human") {
    return (handle.prompts?.length ?? 0) > 0
      || handle.transcript?.activity === "awaiting_user";
  }
  return false;
}
