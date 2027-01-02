import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import {
  agentPoolId, agentSourceId,
  advanceRecipePull,
  WORK_FILE_FETCH_LIMIT,
  composeWorkConversation,
  conversationId,
  deliveryErrorMessage,
  failedWorkStart,
  appendAttributeChangeEvidence,
  formatWorkEvidence,
  formatWorkRunHistory,
  currentJobOnSession,
  isActiveWorkStatus,
  isBlobReservationConflict,
  isPullDue,
  parseConversationThread,
  processSyncMetrics,
  pullUnitKey,
  ACTIVE_WORK_STATUSES,
  OCCUPIED_RECIPE_STATUSES,
  WORK_OBSERVE_AGAIN_STATUSES,
  failedStartRetriesRemain,
  recipeAllowsPullDispatch,
  recipeAllowsAttributeChangeDispatch,
  recipeAllowsPushDispatch,
  recipeHasStartCapacity,
  recipeStartInflight,
  recipeWantsContext,
  conversationDirectoryLabel,
  recipeConversationTitle,
  recipeCoversConversation,
  recipeMatches,
  recipeSpecificity,
  conversationAttributeFilterKeys,
  recipeTextMatches,
  recipeTitleMatches,
  recipeTriggerOf,
  isPushInboxDecision,
  shouldRetryFailedPush,
  recipeWantsUnattended,
  taskInstructionOf,
  withUnattendedReplyRules,
  workSubjectFromEvent,
  type ExecutorContext,
  type ExecutorRunMode,
  type JsonValue,
  type Recipe,
  type TaskExecutor,
  type WorkItem,
  type WorkRun,
  type WorkRunStartCheckpoint,
  type WorkRunStartCheckpointResult,
  type WorkContextAccess,
} from "@regenic/domain";
import { resolveInboxBodies, resolveInboxBody } from "./inbox-body";
import { forEachInboxSweepPage } from "./inbox-sweep-page";
import { loadRememberedTaskStamps } from "./personal-task-stamp";
import {
  definiteDriverStartRefusal,
  isDiskFullError,
  localProgramStartError,
  localWorkspaceStartError,
  PersonalConnectorError,
} from "./personal-errors";
import { WORKSPACE_PAUSED_MESSAGE } from "./workspace-disk";
import { PersonalWorkChannel } from "./personal-work-channel";
import { PersonalWorkWait } from "./personal-work-wait";
import { PersonalWorkSupervise } from "./personal-work-supervise";
import { PersonalRuntimeService } from "./personal-runtime.service";
import { shouldDeferWorkForThread } from "./personal-sync-phase";
import { isSystemRecipeId } from "./personal-system-work";
import { appClientToolsKey, parseClientTools, reportAppId, withDeclaredClientTools } from "./client-tools";
import { freezeReportConfig, receiptForAttempt, visibleExecutorConfig } from "./schedule-deliveries";
import {
  mergeRunCheckpoint,
  promptRequestIdOf,
  withPromptRequestId,
} from "./personal-work-reap";

/** Failed retries are a second pass so open work is not stuck behind them. */
const FAILED_RETRY_PAGE = 20;
// Bound executor handshakes across ticks, independently of the active-run cap.
const PULL_START_LIMIT = 4;
const PULL_STARTS_PER_RECIPE = 2;

function persistedRunTriggerKind(recipe: Recipe): "push" | "pull" | "manual" {
  const kind = recipeTriggerOf(recipe).kind;
  return kind === "attribute_change" ? "push" : kind;
}

/** Pull attempts record a receipt. Other runs keep the instruction they were given. */
function persistedExecutorConfig(
  recipe: Recipe,
  priorRuns: readonly { id: string; created_at?: string; updated_at?: string; executor_config?: { report_to?: unknown } }[],
  override: Record<string, JsonValue> | undefined,
): WorkRun["executor_config"] {
  const base = override ?? recipe.executor_config;
  if (persistedRunTriggerKind(recipe) !== "pull") return base;
  return freezeReportConfig(base, receiptForAttempt(priorRuns, recipe.report_to)) as WorkRun["executor_config"];
}

type RulePools = Pick<import("./personal-agent-pools").PersonalAgentPools, "acquireRule" | "poolForSource">;

export type ExecutorStartObserver = (result: { accepted: true } | { accepted: false; error: unknown }) => boolean | void | Promise<boolean | void>;

interface RunStartOptions {
  write_back?: boolean;
  write_back_thread_id?: string;
  rebind?: boolean;
  run_mode?: ExecutorRunMode;
  executor_config?: Record<string, JsonValue>;
  command?: {
    org_id: string;
    work_item_id: string;
    expected_version: number;
    command_id: string;
    issued_at: string;
  };
  onReplay?: () => void;
  eligible_executor_ids?: ReadonlySet<string>;
  validate_executor?: (executor: TaskExecutor) => Promise<boolean>;
  onExecutorStart?: ExecutorStartObserver;
  expected_agent_pool?: { key: string; value: string; installation_id: string; max_active: number; executor_ids: string[]; recovery_probe?: boolean; health?: import("@regenic/domain").AgentHealth };
  executor?: TaskExecutor;
  /** Reuse this agent session instead of opening a new one. */
  continue_thread_id?: string;
  /** The caller sends its own conversation context. */
  own_context?: boolean;
}

export class PersonalWorkDispatch {
  private readonly starting = new Map<string, string>();
  /** Per-recipe claim order so parallel starts reserve slots one at a time. */
  private readonly startLanes = new Map<string, Promise<void>>();
  private autoWork: Promise<void>[] = [];
  private failedScan = 0;
  private pullScan = { open: 0, failed: 0 };
  private retryFirst = false;
  private readonly pullStarts = new Map<string, string>();

  get hasPendingPullStarts(): boolean {
    return this.pullStarts.size > 0;
  }

  constructor(
    private readonly runtime: PersonalRuntimeService,
    private readonly channel: PersonalWorkChannel,
    private readonly supervise: PersonalWorkSupervise,
    private readonly waits: PersonalWorkWait,
    private readonly contextAccess?: {
      accessFor(runId: string, options?: { agent_key?: boolean }): WorkContextAccess;
    },
    private readonly onCommittedWorkUpdate?: (workItemId: string) => void,
    private readonly completionPolicyVersion?: () => 1 | undefined,
    private readonly pools?: RulePools,
  ) {}

  /** Start atomically observed open work up to each recipe's concurrency cap. */
  async fillOpenSlots(): Promise<void> {
    if (await this.workspacePaused()) {
      return;
    }
    try {
      const host = this.runtime.requireHost();
      const orgId = this.runtime.orgId();
      const authority = host.get("authority");
      await this.dispatchAttributeChanges();
      const [recipes, items, hiddenIds, stops] = await Promise.all([
        authority.listRecipes(orgId),
        authority.listWorkItems(orgId, {
          statuses: [...WORK_OBSERVE_AGAIN_STATUSES],
        }),
        authority.listHiddenExecutorThreadIds(orgId),
        authority.listRecipeStops(orgId),
      ]);
      const hidden = new Set(hiddenIds);
      const stopped = new Set(stops.map((stop) => `${stop.recipe_id}\0${stop.thread_id}`));
      const open: WorkItem[] = [];
      const failed: WorkItem[] = [];
      const pulls: Record<"open" | "failed", WorkItem[]> = { open: [], failed: [] };
      const pullIds = new Set(recipes.filter(recipeAllowsPullDispatch).map((r) => r.id));
      for (const item of items) {
        if (item.status === "failed" && item.current_run_id &&
          item.acknowledged_run_id === item.current_run_id) continue;
        if (item.recipe_id && pullIds.has(item.recipe_id)) {
          if (!hidden.has(item.thread_id) && !stopped.has(`${item.recipe_id}\0${item.thread_id}`)) {
            pulls[item.status === "open" ? "open" : "failed"].push(item);
          }
        } else if (item.status === "open") {
          open.push(item);
        } else if (item.status === "failed") {
          failed.push(item);
        }
      }
      // Keep a large history of exhausted failures out of the open-work cursor.
      const first = this.retryFirst ? "failed" : "open";
      const second = this.retryFirst ? "open" : "failed";
      this.retryFirst = !this.retryFirst;
      this.launchPullStarts(first, pulls[first], recipes, hidden, stopped);
      this.launchPullStarts(second, pulls[second], recipes, hidden, stopped);
      for (const item of interleaveByRecipe(open)) {
        await this.resumeListedItem(item, recipes, hidden, stopped);
      }
      const failedPage = takeRingPage(failed, this.failedScan, FAILED_RETRY_PAGE);
      this.failedScan = failedPage.next;
      for (const item of failedPage.page) {
        await this.resumeListedItem(item, recipes, hidden, stopped);
      }
    } finally {
      await this.drainAutoWork();
    }
  }

  private launchPullStarts(
    kind: "open" | "failed",
    pulls: WorkItem[],
    recipes: Recipe[],
    hidden: Set<string>,
    stopped: ReadonlySet<string>,
  ): void {
    if (!pulls.length || this.pullStarts.size >= PULL_START_LIMIT) return;
    const queue = interleaveByRecipe(pulls);
    // Rotate past deferred conversations and full recipes even if they stay open.
    const start = this.pullScan[kind];
    for (let scanned = 0; scanned < queue.length; scanned++) {
      if (this.pullStarts.size >= PULL_START_LIMIT) break;
      const index = (start + scanned) % queue.length;
      const item = queue[index]!;
      if (!item.recipe_id || this.pullStarts.has(item.id)) continue;
      const pending = [...this.pullStarts.values()].filter((id) => id === item.recipe_id);
      if (pending.length >= PULL_STARTS_PER_RECIPE) continue;
      this.pullStarts.set(item.id, item.recipe_id);
      this.pullScan[kind] = index + 1;
      // Own the entire start here, including capped recipes. Attaching it to
      // autoWork would make the dispatch tick wait for the executor again.
      void this.resumeListedItem(item, recipes, hidden, stopped, false)
        .catch((error) => {
          console.error("personal pull start failed", { work_item_id: item.id, error });
        })
        .finally(() => this.pullStarts.delete(item.id));
    }
  }

  private async dispatchAttributeChanges(): Promise<void> {
    const startedAt = Date.now();
    const host = this.runtime.requireHost();
    const authority = host.get("authority");
    const orgId = this.runtime.orgId();
    const disabled = process.env.REGENIC_ATTRIBUTE_AUTOMATION === "0";
    const changes = await authority.listPendingConversationAttributeChanges(
      orgId,
      disabled ? 500 : 100,
    );
    if (changes.length === 0) return;
    if (disabled) {
      const skippedAt = new Date().toISOString();
      await Promise.all(changes.map((change) =>
        authority.markConversationAttributeChangeConsumed(orgId, change.id, skippedAt)
      ));
      return;
    }
    processSyncMetrics.record({
      name: "attribute_automation_candidates",
      value: changes.length,
      labels: { operation: "attribute_change" },
    });
    const oldest = changes[0];
    if (oldest) {
      processSyncMetrics.record({
        name: "attribute_automation_outbox_lag_ms",
        value: Math.max(0, Date.now() - Date.parse(oldest.occurred_at)),
        labels: { operation: "attribute_change" },
      });
    }
    const [recipes, stops] = await Promise.all([
      authority.listRecipes(orgId),
      authority.listRecipeStops(orgId),
    ]);
    const stopped = new Set(stops.map((stop) => `${stop.recipe_id}\0${stop.thread_id}`));
    const candidates = recipes
      .filter(recipeAllowsAttributeChangeDispatch)
      .sort((left, right) =>
        recipeSpecificity(right.match) - recipeSpecificity(left.match) ||
        left.id.localeCompare(right.id));

    for (const change of changes) {
      let matched = false;
      let pending = false;
      for (const recipe of candidates) {
        if (
          stopped.has(`${recipe.id}\0${change.thread_id}`) ||
          (recipe.match.source && recipe.match.source !== change.source) ||
          !conversationAttributeFilterKeys(recipe.match.attribute_filter)
            .some((key) => change.changed_keys.includes(key))
        ) {
          continue;
        }
        const [target] = await this.pullThreadTarget(
          recipe,
          change.thread_id,
          change.after ?? {},
        );
        if (!target) continue;
        matched = true;
        const now = new Date().toISOString();
        const ordinal = await authority.claimAttributeTrigger({
          org_id: orgId,
          recipe_id: recipe.id,
          thread_id: change.thread_id,
          event_id: change.id,
          now,
        });
        if (ordinal === null) {
          pending = true;
          continue;
        }
        const unit_key = `attribute:${recipe.id}:${change.id}`;
        const existing = await authority.getWorkItemByUnitKey(orgId, change.thread_id, unit_key);
        if (!existing) {
          const result = await authority.createWorkItem({
            item: {
              id: `work-${randomUUID()}`,
              org_id: orgId,
              thread_id: change.thread_id,
              unit_key,
              record_class: target.subject.record_class,
              thread_facet: target.subject.thread_facet,
              status: "open",
              recipe_id: recipe.id,
              trigger_context: {
                event_id: change.id,
                ordinal,
                changed_keys: change.changed_keys,
                before: change.before,
                after: change.after,
              },
              created_at: now,
              updated_at: now,
            },
            recipe,
            expected_recipe: recipe,
          });
          if (result.outcome === "conflict") pending = true;
        }
      }
      if (matched && pending) continue;
      await authority.markConversationAttributeChangeConsumed(
        orgId,
        change.id,
        new Date().toISOString(),
      );
    }
    processSyncMetrics.record({
      name: "attribute_automation_dispatch_ms",
      value: Math.max(0, Date.now() - startedAt),
      labels: { operation: "attribute_change" },
    });
  }

  private async resumeListedItem(
    item: WorkItem,
    recipes: Recipe[],
    hidden: Set<string>,
    stopped: ReadonlySet<string>,
    schedule = true,
  ): Promise<void> {
    if (hidden.has(item.thread_id) || !item.recipe_id) {
      return;
    }
    if (stopped.has(`${item.recipe_id}\0${item.thread_id}`)) {
      return;
    }
    const recipe = recipes.find((row) => row.id === item.recipe_id);
    if (
      !recipe ||
      (!recipeAllowsPushDispatch(recipe) &&
        !recipeAllowsPullDispatch(recipe) &&
        !recipeAllowsAttributeChangeDispatch(recipe))
    ) {
      return;
    }
    if (!(await this.hasCurrentWorkTrigger(item))) {
      return;
    }
    await this.retryOrResume(
      item,
      recipe,
      undefined,
      schedule && recipe.max_concurrent !== undefined,
    );
  }

  private async hasCurrentWorkTrigger(item: WorkItem): Promise<boolean> {
    if (!item.head_event_id) {
      return true;
    }
    const result = await this.runtime.requireHost().get("authority").observeWorkItem({
      expected_item: item,
      item,
    });
    return result.outcome !== "conflict";
  }

  // Only persist occurrences here. The next slot pass reads the advanced
  // recipe snapshot before reserving any start.
  async dispatchPullRecipes(): Promise<void> {
    if (await this.workspacePaused()) {
      return;
    }
    const host = this.runtime.requireHost();
    const orgId = this.runtime.orgId();
    const authority = host.get("authority");
    const [recipes, items, failedItems] = await Promise.all([
      authority.listRecipes(orgId),
      authority.listWorkItems(orgId, { statuses: [...ACTIVE_WORK_STATUSES] }),
      authority.listWorkItems(orgId, { statuses: ["failed"] }),
    ]);
    const now = new Date();
    for (const recipe of recipes) {
      if (!recipeAllowsPullDispatch(recipe)) {
        continue;
      }
      const nowIso = now.toISOString();
      if (!isPullDue(recipe, nowIso)) {
        continue;
      }
      const stoppedThreads = await this.stoppedThreadsFor(recipe.id);
      const targets = await this.pullTargets(recipe, stoppedThreads);
      const explicitThread = Boolean(recipe.match.thread_id?.trim());
      if (explicitThread && targets.length === 0) {
        continue;
      }
      const fireAt = recipe.next_run_at ?? nowIso;
      const unit_key = pullUnitKey(recipe.id, fireAt);
      let conflict = false;
      for (const target of targets) {
        if (stoppedThreads.has(target.threadId)) {
          continue;
        }
        if (
          items.some(
            (item) =>
              item.recipe_id === recipe.id &&
              item.thread_id === target.threadId &&
              isActiveWorkStatus(item.status),
          ) ||
          (await this.pullFailureStillRetries(recipe.id, target.threadId, failedItems))
        ) {
          continue;
        }
        if (await this.pullReplyUnavailable(recipe, target.threadId)) {
          continue;
        }
        const existing = await authority.getWorkItemByUnitKey(
          orgId,
          target.threadId,
          unit_key,
        );
        if (existing) {
          continue;
        }
        const created = await authority.createWorkItem({
          item: {
            id: `work-${randomUUID()}`,
            org_id: orgId,
            thread_id: target.threadId,
            unit_key,
            record_class: target.subject.record_class,
            thread_facet: target.subject.thread_facet,
            status: "open",
            recipe_id: recipe.id,
            created_at: nowIso,
            updated_at: nowIso,
          },
          recipe,
          expected_recipe: recipe,
        });
        if (created.outcome === "conflict") {
          conflict = true;
          break;
        }
        items.push(created.item);
      }
      if (conflict) {
        continue;
      }
      await authority.advanceRecipePullSchedule({
        expected_recipe: recipe,
        next_run_at: advanceRecipePull(recipe.trigger, fireAt, nowIso),
        updated_at: nowIso,
      });
    }
  }

  /**
   * A failed start on this rule still retries for a few minutes.
   * The next beat waits so the same conversation does not run twice.
   */
  private async pullFailureStillRetries(
    recipeId: string,
    threadId: string,
    failedItems: readonly WorkItem[],
  ): Promise<boolean> {
    const pending = failedItems.filter(
      (item) => item.recipe_id === recipeId && item.thread_id === threadId,
    );
    const authority = this.runtime.requireHost().get("authority");
    for (const item of pending) {
      const attempts = failedRunCount(await authority.listWorkRuns(item.org_id, item.id));
      if (failedStartRetriesRemain(attempts)) {
        return true;
      }
    }
    return false;
  }

  /**
   * A conversation that cannot take the reply is skipped for this occurrence.
   * No work item is opened, so a read-only chat does not leave a failure behind.
   */
  private async pullReplyUnavailable(recipe: Recipe, threadId: string): Promise<boolean> {
    if (!this.supervise.allowsWriteBack("", recipe)) {
      return false;
    }
    const destination = recipe.write_back_thread_id ?? threadId;
    try {
      await this.channel.freezeWriteBackTarget(destination);
      return false;
    } catch (error) {
      const definite = definiteLocalStartFailure(error);
      if (!definite) {
        throw error;
      }
      console.error("personal scheduled reply unavailable", {
        recipe_id: recipe.id,
        thread_id: destination,
        error: definite.message,
      });
      return true;
    }
  }

  /**
   * Conversations this tick should open. A saved chat is that conversation.
   * A wider match is every conversation still in scope: app, task type, and
   * name. Leaving current work does not remove it. A finished run stays in.
   * A conversation the user hid, or one this rule stopped following, stays out.
   * A saved chat is still returned when stopped, so the caller can skip it
   * and move the clock.
   */
  private async pullTargets(
    recipe: Recipe,
    stoppedThreads: ReadonlySet<string>,
  ): Promise<Array<{
    threadId: string;
    subject: NonNullable<ReturnType<typeof workSubjectFromEvent>>;
  }>> {
    const threadId = recipe.match.thread_id?.trim();
    if (threadId) {
      try {
        parseConversationThread(threadId);
      } catch {
        return [];
      }
      return this.pullThreadTarget(recipe, threadId);
    }
    const host = this.runtime.requireHost();
    const orgId = this.runtime.orgId();
    const authority = host.get("authority");
    const source = recipe.match.source?.trim();
    const [listed, prefs, hiddenExecutors] = await Promise.all([
      (async () => {
        const rows: Awaited<ReturnType<typeof authority.listInboxSweep>> = [];
        const walk = await forEachInboxSweepPage(
          (query) => authority.listInboxSweep(orgId, query),
          {
            ...(source ? { source } : {}),
            ...(recipe.match.attribute_filter
              ? { attribute_filter: recipe.match.attribute_filter }
              : {}),
          },
          (page) => {
            rows.push(...page);
          },
        );
        if (!walk.complete) {
          throw new Error("Inbox sweep page did not advance");
        }
        return rows;
      })(),
      authority.listConversationPrefs(orgId),
      authority.listHiddenExecutorThreadIds(orgId),
    ]);
    const hiddenExecutorIds = new Set(hiddenExecutors);
    const prefByThread = new Map(prefs.map((pref) => [pref.thread_id, pref]));
    const heads = new Map<string, (typeof listed)[number]>();
    for (const item of listed) {
      const id = item.event.thread_id?.trim();
      if (!id || hiddenExecutorIds.has(id) || heads.has(id)) {
        continue;
      }
      heads.set(id, item);
    }
    const blobs = host.get("blobs");
    const [bodies, jobs, conversationAttributes] = await Promise.all([
      resolveInboxBodies(
        authority,
        blobs,
        [...heads.values()].map((item) => item.event.content_hash),
        "meta",
      ),
      authority.listWorkItemsByThreads(orgId, [...heads.keys()]),
      authority.getConversationAttributes(orgId, [...heads.keys()]),
    ]);
    const wantsTitle = Boolean(
      recipe.match.title_contains || recipe.match.title_excludes,
    );
    const needsStamp = [...heads.entries()].flatMap(([id, item]) => {
      const surface = item.event.content_hash
        ? bodies.get(item.event.content_hash)?.surface
        : undefined;
      const missingKind = !surface?.unit_kind?.trim();
      const missingLabel = wantsTitle && !surface?.conversation_label?.trim();
      return missingKind || missingLabel ? [id] : [];
    });
    const stamps = await loadRememberedTaskStamps(authority, blobs, orgId, needsStamp);
    const jobsByThread = new Map<string, WorkItem[]>();
    for (const job of jobs) {
      if (isSystemRecipeId(job.recipe_id)) {
        continue;
      }
      const list = jobsByThread.get(job.thread_id);
      if (list) {
        list.push(job);
      } else {
        jobsByThread.set(job.thread_id, [job]);
      }
    }
    const faces = new Map<string, WorkItem>();
    for (const id of heads.keys()) {
      const job = currentJobOnSession(jobsByThread.get(id) ?? [], id);
      if (job) {
        faces.set(id, job);
      }
    }
    const unnamed = wantsTitle
      ? [...heads.keys()].filter((id) => {
          const item = heads.get(id);
          const surface = item?.event.content_hash
            ? bodies.get(item.event.content_hash)?.surface
            : undefined;
          return !recipeConversationTitle({
            customTitle: prefByThread.get(id)?.title,
            conversationLabel: surface?.conversation_label ?? stamps.get(id)?.conversation_label,
          });
        })
      : [];
    const rememberedNames = await this.directoryNames(unnamed);
    const targets: Array<{
      threadId: string;
      subject: NonNullable<ReturnType<typeof workSubjectFromEvent>>;
    }> = [];
    for (const [id, item] of heads) {
      const surface = item.event.content_hash
        ? bodies.get(item.event.content_hash)?.surface
        : undefined;
      const stamp = stamps.get(id);
      const pref = prefByThread.get(id);
      const job = faces.get(id);
      const unitKind = surface?.unit_kind?.trim() || stamp?.unit_kind;
      const type = job?.record_class === "task" || surface?.type === "task" || stamp?.type === "task"
        ? "task"
        : surface?.type ?? stamp?.type;
      const projected = workSubjectFromEvent({
        type,
        source: item.event.source,
        thread_id: id,
        unit_kind: unitKind,
        title: recipeConversationTitle({
          customTitle: pref?.title,
          conversationLabel:
            surface?.conversation_label ??
            stamp?.conversation_label ??
            rememberedNames.get(id),
        }),
        attributes: conversationAttributes.get(id),
        hint: surface?.thread_facet,
      });
      // A previous run still names the class and facet. Columns live on the
      // conversation, so a later schedule sees the same match a trial does.
      const subject = job
        ? {
            record_class: job.record_class,
            thread_facet: job.thread_facet,
            source: item.event.source,
            thread_id: id,
            ...(projected?.unit_kind ? { unit_kind: projected.unit_kind } : {}),
            ...(projected?.title ? { title: projected.title } : {}),
            attributes: conversationAttributes.get(id),
          }
        : projected;
      if (
        !subject ||
        !recipeCoversConversation({
          trigger: "pull",
          dismissed: stoppedThreads.has(id),
          closed: pref?.hidden === true && pref.hidden_reason !== "policy",
          matched: recipeMatches(recipe.match, subject, "pull"),
        })
      ) {
        continue;
      }
      targets.push({ threadId: id, subject });
    }
    targets.sort((left, right) => (left.threadId < right.threadId ? -1 : 1));
    return targets;
  }

  private async stoppedThreadsFor(recipeId: string): Promise<Set<string>> {
    const stops = await this.runtime.requireHost().get("authority").listRecipeStops(
      this.runtime.orgId(),
    );
    return new Set(
      stops
        .filter((stop) => stop.recipe_id === recipeId)
        .map((stop) => stop.thread_id),
    );
  }

  /**
   * The chat named on the form. When it already has a head, class and task
   * type come from that head. Fields stored beside the chat id are not used.
   * A stop is applied by the caller so this beat can still move the clock.
   */
  private async pullThreadTarget(
    recipe: Recipe,
    threadId: string,
    attributeSnapshot?: Readonly<Record<string, string>>,
  ): Promise<Array<{
    threadId: string;
    subject: NonNullable<ReturnType<typeof workSubjectFromEvent>>;
  }>> {
    const host = this.runtime.requireHost();
    const orgId = this.runtime.orgId();
    const authority = host.get("authority");
    const [shown, hidden, pref, attributes] = await Promise.all([
      authority.listInbox(orgId, { heads: true, list: "shown", thread_ids: [threadId] }),
      authority.listInbox(orgId, { heads: true, list: "hidden", thread_ids: [threadId] }),
      authority.getConversationPref(orgId, threadId),
      attributeSnapshot === undefined
        ? authority.getConversationAttributes(orgId, [threadId])
        : Promise.resolve(new Map([[threadId, { ...attributeSnapshot }]])),
    ]);
    const item = [...shown, ...hidden].find((row) => row.event.thread_id?.trim() === threadId);
    const bodies = item?.event.content_hash
      ? await resolveInboxBodies(
        authority,
        host.get("blobs"),
        [item.event.content_hash],
        "meta",
      )
      : undefined;
    const surface = item?.event.content_hash
      ? bodies?.get(item.event.content_hash)?.surface
      : undefined;
    // No head yet: the form still named this chat. Do not copy a stored
    // task type or facet onto it.
    const subject = workSubjectFromEvent({
      type: item ? surface?.type : "message",
      source: item?.event.source ?? threadId.split(":")[0] ?? "",
      thread_id: threadId,
      unit_kind: surface?.unit_kind,
      title: recipeConversationTitle({
        customTitle: pref?.title,
        conversationLabel: surface?.conversation_label,
      }),
      attributes: attributes.get(threadId),
      hint: surface?.thread_facet,
    });
    if (!subject || !recipeMatches(recipe.match, subject, "pull")) {
      return [];
    }
    return [{ threadId, subject }];
  }

  async retryOrResume(
    item: WorkItem,
    recipe: Recipe,
    evidenceText?: string,
    schedule = false,
  ): Promise<void> {
    const host = this.runtime.requireHost();
    const authority = host.get("authority");
    if (item.status === "done" || item.status === "skipped") {
      return;
    }
    if (item.status === "running" || item.status === "waiting_human") {
      return;
    }
    if (item.status === "open") {
      const active = await authority.getActiveWorkRun(item.org_id, item.id);
      if (active) {
        return;
      }
      const attempts = failedRunCount(
        await authority.listWorkRuns(item.org_id, item.id),
      );
      if (
        attempts > 0 &&
        !shouldRetryFailedPush({
          status: "failed",
          updated_at: item.updated_at,
          attempts,
          now: new Date().toISOString(),
        })
      ) {
        return;
      }
      await this.beginStart(item, recipe, evidenceText, schedule);
      return;
    }
    if (
      !shouldRetryFailedPush({
        status: item.status,
        updated_at: item.updated_at,
        attempts: failedRunCount(
          await authority.listWorkRuns(item.org_id, item.id),
        ),
        now: new Date().toISOString(),
      })
    ) {
      return;
    }
    await this.beginStart(item, recipe, evidenceText, schedule);
  }

  private beginStart(
    item: WorkItem,
    recipe: Recipe,
    evidenceText: string | undefined,
    schedule: boolean,
  ): Promise<void> {
    if (schedule && recipe.max_concurrent !== undefined) {
      const job = this.startItem(item, recipe, evidenceText, "auto").then(
        () => undefined,
      );
      this.autoWork.push(job);
      return Promise.resolve();
    }
    return this.startItem(item, recipe, evidenceText, "auto").then(
      () => undefined,
    );
  }

  private async drainAutoWork(): Promise<void> {
    const pending = this.autoWork.splice(0);
    if (pending.length === 0) {
      return;
    }
    await Promise.all(pending);
  }

  private async withRecipeTurn<T>(
    recipeId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const previous = this.startLanes.get(recipeId) ?? Promise.resolve();
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const settled = previous.then(
      () => undefined,
      () => undefined,
    );
    this.startLanes.set(
      recipeId,
      settled.then(() => gate),
    );
    await settled;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async startItem(
    item: WorkItem,
    recipe: Recipe,
    evidenceText?: string,
    mode: "auto" | "manual" | "auxiliary" = "auto",
    options?: RunStartOptions,
  ): Promise<WorkRun | undefined> {
    if (await this.workspacePaused()) {
      if (mode === "auto") {
        return undefined;
      }
      throw new PersonalConnectorError("disk_full", WORKSPACE_PAUSED_MESSAGE, 507);
    }
    const host = this.runtime.requireHost();
    if (
      mode === "auto" &&
      recipe.trigger.kind === "push" &&
      item.record_class !== "task" &&
      !(await this.canAutoStartMessage(item))
    ) {
      return undefined;
    }
    if (
      recipe.trigger.kind === "push" &&
      (recipe.match.text_contains || recipe.match.text_excludes) &&
      !recipeTextMatches(
        recipe.match,
        await this.filterBodyText(item.thread_id, item.head_event_id),
      )
    ) {
      if (mode !== "auto") {
        throw new PersonalConnectorError(
          "invalid_config",
          "This message does not match the rule's text filters",
          400,
        );
      }
      return undefined;
    }
    if (
      (recipe.match.title_contains || recipe.match.title_excludes) &&
      !recipeTitleMatches(
        recipe.match,
        await this.conversationTitle(item.thread_id, item.head_event_id),
      )
    ) {
      if (mode !== "auto") {
        throw new PersonalConnectorError(
          "invalid_config",
          "This conversation title does not match the rule's title filters",
          400,
        );
      }
      return undefined;
    }
    const source = agentSourceId(recipe.executor_type);
    const pool = agentPoolId(recipe.executor_type);
    const pooled = pool !== undefined || source !== undefined;
    const executor = !pooled ? options?.executor ?? host.get("executors").get(recipe.executor_type) : undefined;
    if (!executor && !pooled) {
      await this.noteStartFailed(item, recipe, "Unknown executor", mode, options?.rebind);
      if (mode !== "auto") {
        throw new PersonalConnectorError("invalid_config", `Unknown executor: ${recipe.executor_type}`, 400);
      }
      return undefined;
    }
    if (recipeWantsContext(recipe)) {
      const deferred = await shouldDeferWorkForThread(
        host.get("authority"),
        this.runtime.orgId(),
        item.thread_id,
      );
      if (deferred) {
        if (mode !== "auto") {
          throw new PersonalConnectorError(
            "bootstrap_pending",
            "Thread history sync is still in progress",
            409,
          );
        }
        return undefined;
      }
    }
    if (this.starting.has(item.id)) {
      if (mode !== "auto") {
        if (options?.command) {
          const replay = await host.get("authority").getWorkRunStartReplay(options.command);
          if (replay.outcome === "replayed") {
            options.onReplay?.();
            return replay.run;
          }
          if (replay.outcome === "conflict") {
            throw new PersonalConnectorError(
              "command_conflict",
              "This command id was already used for a different operation. Refresh and try again.",
              409,
            );
          }
        }
        throw new PersonalConnectorError("execution_start_conflict", "Work start is already in progress. Refresh the work item.", 409);
      }
      return undefined;
    }
    const acquired = await this.acquireStart(recipe, item.id, mode);
    if (!acquired) {
      return undefined;
    }
    let lease: Awaited<ReturnType<RulePools["acquireRule"]>> | undefined;
    try {
      if (pooled && this.pools) {
        try {
          const selectedPool = pool ?? await this.pools.poolForSource(source!);
          lease = await this.pools.acquireRule(selectedPool, item, recipe, options?.eligible_executor_ids);
        } catch (error) {
          // Leave work open for the next tick. Never turn saturation into a failed run.
          if (mode === "auto" && error instanceof PersonalConnectorError &&
              (error.code === "agent_pool_unavailable" || error.code === "not_found")) return;
          throw error;
        }
        options = {
          ...options, onExecutorStart: lease.observe, expected_agent_pool: lease.expectedPool,
          executor_config: {
            ...(options?.executor_config ?? recipe.executor_config),
            agent_pool_id: lease.poolId, agent_pool_installation_id: lease.member.installation_id,
            ...(lease.expectedPool.recovery_probe ? { agent_pool_probe: true } : {}),
          },
        };
      }
      const selected = lease?.executor ?? executor;
      if (!selected) throw new PersonalConnectorError("agent_pool_unavailable", "No Agent pool available", 409);
      if (options?.validate_executor && !await options.validate_executor(selected))
        throw new PersonalConnectorError("executor_session_unavailable", "The selected Agent no longer provides the required capability", 409);
      return await this.startClaimedItem(item, recipe, selected, evidenceText, mode, options);
    } finally {
      this.starting.delete(item.id);
      await lease?.release();
    }
  }

  private async acquireStart(
    recipe: Recipe,
    itemId: string,
    mode: "auto" | "manual" | "auxiliary",
  ): Promise<boolean> {
    if (mode === "manual") {
      this.starting.set(itemId, recipe.id);
      return true;
    }
    if (recipe.max_concurrent === undefined) {
      if (!(await this.hasStartCapacity(recipe, itemId))) {
        return false;
      }
      if (this.starting.has(itemId)) {
        return false;
      }
      this.starting.set(itemId, recipe.id);
      return true;
    }
    return this.withRecipeTurn(recipe.id, async () => {
      if (this.starting.has(itemId)) {
        return false;
      }
      if (!(await this.hasStartCapacity(recipe, itemId))) {
        return false;
      }
      this.starting.set(itemId, recipe.id);
      return true;
    });
  }

  private async startClaimedItem(
    item: WorkItem,
    recipe: Recipe,
    executor: TaskExecutor,
    evidenceText: string | undefined,
    mode: "auto" | "manual" | "auxiliary",
    options?: RunStartOptions,
  ): Promise<WorkRun | undefined> {
    const host = this.runtime.requireHost();
    const now = new Date().toISOString();
    const includeContext = recipeWantsContext(recipe);
    const workspace = Boolean(executor.capabilities().local_workspace);
    const thread = includeContext
      ? await this.channel.threadContextLines(item.thread_id, {
          fetchLimit: workspace ? WORK_FILE_FETCH_LIMIT : undefined,
          anchorEventId: item.head_event_id,
        })
      : { lines: [], overflow: false };
    const runId = `run-${randomUUID()}`;
    const priorRuns = await host.get("authority").listWorkRuns(item.org_id, item.id);
    const history = options?.continue_thread_id || options?.own_context
      ? undefined
      : formatWorkRunHistory(priorRuns, runId);
    const composed = composeWorkConversation({
      include_context: includeContext,
      history,
      trigger_text: evidenceText,
      current_event_id: item.head_event_id,
      head_text:
        evidenceText || !item.head_event_id
          ? undefined
          : await this.channel.evidenceText(item.thread_id, item.head_event_id),
      thread_lines: thread.lines,
      thread_overflow: thread.overflow,
    });
    const authority = host.get("authority");
    const writeBackRequired = options?.write_back ?? this.supervise.allowsWriteBack(item.id, recipe);
    let writeBackTarget;
    if (writeBackRequired) {
      try {
        writeBackTarget = await this.channel.freezeWriteBackTarget(
          options?.write_back_thread_id ?? recipe.write_back_thread_id ?? item.thread_id,
        );
      } catch (error) {
        const definite = definiteLocalStartFailure(error);
        if (!definite || mode !== "auto") {
          throw error;
        }
        // One conversation that cannot take a reply fails only that item.
        // The rest of a sweep still starts, and the clock still advances.
        await this.noteStartFailed(item, recipe, definite.message, mode);
        return undefined;
      }
    }
    const visibilityIntentVersion =
      (await authority.getConversationPref(item.org_id, item.thread_id))
        ?.visibility_version ?? 0;
    const runMode: ExecutorRunMode = options?.run_mode
      ?? (mode === "auxiliary" ? "interactive" : "unattended");
    const persistedConfig = persistedExecutorConfig(recipe, priorRuns, options?.executor_config);
    const reportApp = reportAppId(persistedConfig as Record<string, unknown> | undefined);
    let declared;
    if (reportApp) {
      try {
        const raw = await authority.getUiPref(item.org_id, appClientToolsKey(reportApp));
        declared = raw ? parseClientTools(JSON.parse(raw)) : undefined;
      } catch {
        declared = undefined;
      }
    }
    const executorConfig = (withDeclaredClientTools(
      persistedConfig as Record<string, unknown> | undefined,
      declared,
    ) ?? persistedConfig) as WorkRun["executor_config"];
    const run: WorkRun & { status: "running"; start_state: "pending" } = {
      id: runId,
      org_id: item.org_id,
      work_item_id: item.id,
      recipe_id: recipe.id,
      executor_type: executor.executor_type,
      executor_config: executorConfig,
      include_context: includeContext,
      status: "running",
      start_state: "pending",
      write_back_required: writeBackRequired,
      trigger_kind: persistedRunTriggerKind(recipe),
      hide_on_success: recipe.hide_on_success === true,
      run_mode: runMode,
      reply_protocol: runMode === "unattended" && (
        options?.run_mode === "unattended" || recipeWantsUnattended(recipe)
      ),
      ...(!isSystemRecipeId(recipe.id) && this.completionPolicyVersion?.() === 1
        ? { completion_policy_version: 1 as const } : {}),
      ...(writeBackTarget ? { write_back_target: writeBackTarget } : {}),
      created_at: now,
      updated_at: now,
    };
    const claimed = await authority.claimWorkRunStart({
      run,
      ...(options?.expected_agent_pool ? { expected_agent_pool: options.expected_agent_pool } : {}),
      expected_recipe: recipe,
      expected_item: item,
      ...(options?.command ? {
        expected_version: options.command.expected_version,
        command_id: options.command.command_id,
        issued_at: options.command.issued_at,
      } : {}),
      retry: mode === "manual" ? "manual" : item.status === "failed" ? "automatic" : undefined,
      rebind: mode === "manual" && options?.rebind ? "manual"
        : mode === "auto" && recipe.trigger.kind === "push" && item.recipe_id !== recipe.id
          && (recipe.match.text_contains || recipe.match.text_excludes ||
            recipe.match.title_contains || recipe.match.title_excludes) ? "automatic" : undefined,
      max_concurrent: mode === "manual" ? undefined : recipe.max_concurrent,
      require_current_work_trigger:
        mode === "auto" &&
        recipe.trigger.kind === "push" &&
        Boolean(item.head_event_id),
      visibility_intent_version: visibilityIntentVersion,
    });
    if (!claimed) {
      if (mode !== "auto") {
        if (options?.command) {
          const replay = await authority.getWorkRunStartReplay(options.command);
          if (replay.outcome === "replayed") {
            options.onReplay?.();
            return replay.run;
          }
          if (replay.outcome === "conflict") {
            throw new PersonalConnectorError(
              "command_conflict",
              "This command id was already used for a different operation. Refresh and try again.",
              409,
            );
          }
        }
        throw new PersonalConnectorError("execution_start_conflict", "Work item changed before start could be reserved. Refresh the work item.", 409);
      }
      return undefined;
    }
    try {
      return await this.startReservedItem(
        item,
        recipe,
        executor,
        run,
        composed,
        workspace,
        mode,
        options,
      );
    } catch (error) {
      if (mode === "auxiliary") {
        const [savedItem, savedRun] = await Promise.all([
          authority.getWorkItem(item.org_id, item.id),
          authority.getWorkRun(item.org_id, run.id),
        ]);
        if (savedItem?.current_run_id === run.id && savedRun &&
          (savedRun.status === "running" || savedRun.status === "waiting_human" || savedRun.status === "completed")) {
          console.error("personal auxiliary start recovering reserved execution", {
            work_item_id: item.id, run_id: run.id, error,
          });
          return savedRun;
        }
      }
      throw error;
    }
  }

  private async startReservedItem(
    item: WorkItem,
    recipe: Recipe,
    executor: TaskExecutor,
    run: WorkRun,
    composed: ReturnType<typeof composeWorkConversation>,
    workspace: boolean,
    mode: "auto" | "manual" | "auxiliary",
    options?: RunStartOptions,
  ): Promise<WorkRun | undefined> {
    const host = this.runtime.requireHost();
    const authority = host.get("authority");
    const frozenRecipe = {
      ...recipe,
      executor_type: run.executor_type,
      executor_config: visibleExecutorConfig(run.executor_config ?? recipe.executor_config) ?? {},
      include_context: run.include_context ?? recipeWantsContext(recipe),
    };
    const runningItem = await authority.getWorkItem(item.org_id, item.id);
    if (!runningItem || runningItem.current_run_id !== run.id) {
      throw new Error(`Claimed work item identity disappeared: ${item.id}`);
    }
    if (!isActiveWorkStatus(runningItem.status)) throw new PersonalConnectorError(
      "work_abandoned", "Work start is no longer active", 409,
    );
    let handle;
    const startGuard = { sessionCreated: false };
    try {
      const instruction = taskInstructionOf(frozenRecipe.executor_config);
      const injectUnattendedRules =
        run.reply_protocol === true;
      handle = await startExecutorWithBlobRetry(() => executor.start(
        {
          run_id: run.id,
          mode: run.run_mode ?? (mode === "auxiliary" ? "interactive" : "unattended"),
          work_item: runningItem,
          recipe: frozenRecipe,
          task_instruction: injectUnattendedRules
            ? withUnattendedReplyRules(instruction)
            : instruction,
          evidence_text: options?.own_context
            ? composed.inline_text ?? ""
            : appendAttributeChangeEvidence(
              formatWorkEvidence({
                thread_id: item.thread_id,
                record_class: item.record_class,
                thread_facet: item.thread_facet,
                source: item.thread_id.split(":")[0] ?? "",
                text: composed.inline_text,
              }),
              runningItem.trigger_context,
            ),
          ...(runningItem.trigger_context
            ? { attribute_change: runningItem.trigger_context }
            : {}),
          ...(options?.continue_thread_id
            ? { continue_thread_id: options.continue_thread_id }
            : {}),
          conversation: frozenRecipe.include_context || (workspace && this.contextAccess)
            ? {
                current: composed.current,
                current_line: composed.current_line,
                background: composed.background,
                omitted: composed.omitted,
                history: composed.history,
                task: {
                  thread_id: item.thread_id,
                  ...(item.head_event_id ? { event_id: item.head_event_id } : {}),
                },
                ...(options?.own_context ? { own_context: true } : {}),
                ...(workspace && this.contextAccess
                  ? { access: this.contextAccess.accessFor(run.id, { agent_key: true }) }
                  : {}),
              }
            : undefined,
        },
        this.startContext(run, executor, this.channel.contextFor(executor), startGuard, !!options?.expected_agent_pool),
      ), async () => {
        if (startGuard.sessionCreated) return false;
        const saved = await authority.getWorkRun(item.org_id, run.id);
        return Boolean(
          saved
          && saved.start_state === "pending"
          && !saved.external_run_id
          && !saved.agent_thread_id,
        );
      });
      await options?.onExecutorStart?.({ accepted: true });
    } catch (error) {
      const healthSaved = await options?.onExecutorStart?.({ accepted: false, error }) !== false;
      const saved = await authority.getWorkRun(item.org_id, run.id);
      const latestItem = await authority.getWorkItem(item.org_id, item.id);
      const definite = startGuard.sessionCreated
        ? undefined
        : definiteLocalStartFailure(error)
          ?? preSubmitStartFailure(error, saved);
      if (
        definite && healthSaved &&
        saved?.start_state === "pending" &&
        !saved.external_run_id &&
        !saved.agent_thread_id &&
        latestItem &&
        latestItem.status !== "skipped"
      ) {
        if (isDiskFullError(error) || isDiskFullError(definite)) {
          this.noteWorkspaceDiskFull();
        }
        const failedAt = new Date().toISOString();
        await this.checkpointStart({
          expected_item: latestItem, expected_run: saved,
          kind: "failed", error: definite.message, now: failedAt,
        });
        this.publishCommittedWorkUpdate(item.id);
        console.error("personal work start failed", {
          run_id: run.id,
          error: definite.message,
        });
        if (mode !== "auto") {
          throw definite;
        }
        return undefined;
      }
      console.error("personal work start could not be confirmed", {
        run_id: run.id,
        error,
      });
      if (saved && latestItem && saved.status !== "cancelled" && latestItem.status !== "skipped") {
        if (saved.start_state === "pending") {
          await this.checkpointStart({
            expected_item: latestItem, expected_run: saved, kind: "uncertain",
            error: healthSaved
              ? `Executor start could not be confirmed: ${deliveryErrorMessage(error)}. Check the executor before dismissing this attempt and starting a new one.`
              : "Agent health could not be saved. Check the executor and account before closing this attempt.",
            now: new Date().toISOString(),
          });
          this.publishCommittedWorkUpdate(item.id);
        }
      }
      if (mode !== "auto") {
        if (saved?.start_state === "submitted") {
          throw new PersonalConnectorError(
            "execution_recovery_pending",
            `Executor submission is recorded (run ${run.id}). Refresh to recover the existing execution.`,
            503,
          );
        }
        throw new PersonalConnectorError(
          "execution_start_uncertain",
          `Executor start could not be confirmed (run ${run.id}). Check the executor before starting another attempt.`,
          409,
        );
      }
      return undefined;
    }
    const saved = await authority.getWorkRun(item.org_id, run.id);
    if (!saved) {
      throw new Error(`Claimed work run disappeared: ${run.id}`);
    }
    if (saved.status === "cancelled" || saved.start_state === undefined) {
      if (saved.status === "running" || saved.status === "waiting_human") {
        const latestItem = await authority.getWorkItem(item.org_id, item.id);
        if (latestItem?.current_run_id === saved.id && isActiveWorkStatus(latestItem.status)) {
          this.waits.attach(latestItem, saved, executor);
        }
      }
      return saved;
    }
    const latestStartItem = await authority.getWorkItem(item.org_id, item.id);
    if (!latestStartItem) throw new Error(`Claimed work item disappeared: ${item.id}`);
    const checkpoint = mergeRunCheckpoint(saved.checkpoint, handle.checkpoint);
    const acknowledged = await this.checkpointStart({
      expected_item: latestStartItem, expected_run: saved, kind: "submitted",
      external_run_id: handle.external_run_id,
      agent_thread_id: handle.agent_thread_id, result: handle.result,
      ...(checkpoint ? { checkpoint } : {}),
      now: new Date().toISOString(),
    });
    await this.supervise.applyHandle(acknowledged.item, recipe, acknowledged.run, handle);
    const latest = await host.get("authority").getActiveWorkRun(item.org_id, item.id);
    const latestItem = await host.get("authority").getWorkItem(item.org_id, item.id);
    if (latest?.id === run.id && latestItem?.current_run_id === run.id
      && isActiveWorkStatus(latestItem.status)) {
      this.waits.attach(latestItem, latest, executor);
    }
    const finishedStart = await authority.getWorkRun(item.org_id, run.id);
    if (!finishedStart) throw new Error(`Claimed work run disappeared: ${run.id}`);
    return finishedStart;
  }

  private startContext(
    run: WorkRun,
    executor: TaskExecutor,
    ctx: ExecutorContext,
    startGuard?: { sessionCreated: boolean },
    deferPoolSubmission = false,
  ): ExecutorContext {
    const authority = this.runtime.requireHost().get("authority");
    const current = async (): Promise<{ expected_run: WorkRun; expected_item: WorkItem }> => {
      const [saved, item] = await Promise.all([
        authority.getWorkRun(run.org_id, run.id),
        authority.getWorkItem(run.org_id, run.work_item_id),
      ]);
      if (
        !saved || !item || saved.start_state !== "pending" || !isActiveWorkStatus(item.status)
        || item.current_run_id !== saved.id ||
        saved.status === "cancelled" || saved.status === "completed" || saved.status === "failed"
      ) {
        throw new PersonalConnectorError("work_abandoned", "Work start is no longer active", 409);
      }
      return { expected_run: saved, expected_item: item };
    };
    return {
      ...ctx,
      spawnSysout: async (options) => {
        const expected = await current();
        const worktreeCwd = typeof run.executor_config?.workspace_path === "string"
          ? run.executor_config.workspace_path
          : undefined;
        if (worktreeCwd) {
          const present = await stat(worktreeCwd).then((info) => info.isDirectory()).catch(() => false);
          if (!present) {
            throw new PersonalConnectorError(
              "worktree_failed",
              "This run did not start. The worktree is missing.",
              409,
            );
          }
        }
        const thread = await ctx.spawnSysout(
          worktreeCwd ? { ...options, cwd: worktreeCwd } : options,
        );
        if (startGuard) startGuard.sessionCreated = true;
        const sysoutId = `${thread.source}:${thread.target}`;
        await this.checkpointStart({
          ...expected, kind: "bound",
          external_run_id: sysoutId,
          agent_thread_id: sysoutId,
          now: new Date().toISOString(),
        });
        return thread;
      },
      writeStdin: async (thread, text) => {
        const expected = await current();
        const sysoutId = `${thread.source}:${thread.target}`;
        const requestId = executor.capabilities().output_proven === false
          ? promptRequestIdOf(expected.expected_run.checkpoint) ?? randomUUID()
          : undefined;
        const bound = await this.checkpointStart({
          expected_item: expected.expected_item,
          expected_run: expected.expected_run,
          kind: "bound",
          external_run_id: expected.expected_run.external_run_id ?? sysoutId,
          agent_thread_id: expected.expected_run.agent_thread_id ?? sysoutId,
          ...(requestId
            ? { checkpoint: withPromptRequestId(expected.expected_run.checkpoint, requestId) }
            : {}),
          now: new Date().toISOString(),
        });
        await ctx.writeStdin(
          thread,
          text,
          requestId ? { idempotency_key: requestId } : undefined,
        );
        // Keep the pool's durable start fence until the executor returns and
        // its health result is saved. The bound identity and request id were
        // already checkpointed before sending; a crash must never replay it.
        if (!deferPoolSubmission) {
          await this.checkpointStart({
            expected_item: bound.item,
            expected_run: bound.run,
            kind: "submitted",
            external_run_id: sysoutId,
            agent_thread_id: bound.run.agent_thread_id ?? sysoutId,
            checkpoint: bound.run.checkpoint,
            now: new Date().toISOString(),
          });
        }
      },
    };
  }

  private async checkpointStart(
    input: WorkRunStartCheckpoint,
  ): Promise<Extract<WorkRunStartCheckpointResult, { outcome: "applied" }>> {
    const result = await this.runtime.requireHost().get("authority").checkpointWorkRunStart(input);
    if (result.outcome === "conflict") throw new PersonalConnectorError(
      "execution_start_conflict", `Work start checkpoint rejected: ${result.reason}. Refresh the work item.`, 409,
    );
    return result;
  }

  private async workspacePaused(): Promise<boolean> {
    const ask = (this.runtime as { workspaceAutomationsPaused?: () => Promise<boolean> })
      .workspaceAutomationsPaused;
    if (typeof ask !== "function") {
      return false;
    }
    return ask.call(this.runtime);
  }

  private noteWorkspaceDiskFull(): void {
    const note = (this.runtime as { noteWorkspaceDiskFull?: () => void }).noteWorkspaceDiskFull;
    if (typeof note === "function") {
      note.call(this.runtime);
    }
  }

  private async canAutoStartMessage(item: WorkItem): Promise<boolean> {
    if (!item.head_event_id) {
      return false;
    }
    const authority = this.runtime.requireHost().get("authority");
    const [decision, pref] = await Promise.all([
      authority.getDisposition(item.head_event_id),
      authority.getConversationPref(item.org_id, item.thread_id),
    ]);
    return Boolean(decision && isPushInboxDecision(decision) &&
      (!pref?.hidden || pref.hidden_reason === "policy"));
  }

  private async hasStartCapacity(recipe: Recipe, exceptItemId: string): Promise<boolean> {
    if (recipe.max_concurrent === undefined) {
      return true;
    }
    const items = await this.runtime
      .requireHost()
      .get("authority")
      .listWorkItems(this.runtime.orgId(), {
        statuses: [...OCCUPIED_RECIPE_STATUSES],
      });
    const inflight = recipeStartInflight({
      recipeId: recipe.id,
      starting: [...this.starting].map(([item_id, recipe_id]) => ({
        item_id,
        recipe_id,
      })),
      occupiedItemIds: items
        .filter((row) => row.recipe_id === recipe.id)
        .map((row) => row.id),
      exceptItemId,
    });
    return recipeHasStartCapacity({
      recipe,
      items,
      exceptItemId,
      inflight,
    });
  }

  private async filterBodyText(threadId: string, eventId?: string): Promise<string | undefined> {
    if (!eventId) return undefined;
    const host = this.runtime.requireHost();
    const authority = host.get("authority");
    const orgId = this.runtime.orgId();
    const event = await authority.getEvent(orgId, eventId);
    if (event && conversationId(event.source, event.external_id, event.id) !== threadId) {
      return undefined;
    }
    return (await resolveInboxBody(authority, host.get("blobs"), event?.content_hash, "meta")).body_text;
  }

  private async conversationTitle(threadId: string, eventId?: string): Promise<string | undefined> {
    const host = this.runtime.requireHost();
    const authority = host.get("authority");
    const orgId = this.runtime.orgId();
    const [pref, listed] = await Promise.all([
      authority.getConversationPref(orgId, threadId),
      authority.listInbox(orgId, { heads: true, sweep: true, thread_ids: [threadId] }),
    ]);
    const face = listed.find((row) => row.event.thread_id?.trim() === threadId);
    const faceLabel = await this.eventConversationLabel(face?.event, threadId);
    const event = !faceLabel && eventId ? await authority.getEvent(orgId, eventId) : null;
    const eventLabel = faceLabel ?? await this.eventConversationLabel(event, threadId);
    if (pref?.title?.trim() || eventLabel) {
      return recipeConversationTitle({
        customTitle: pref?.title,
        conversationLabel: eventLabel,
      });
    }
    const stamps = await loadRememberedTaskStamps(
      authority,
      host.get("blobs"),
      orgId,
      [threadId],
    );
    const stampLabel = stamps.get(threadId)?.conversation_label;
    if (stampLabel) {
      return recipeConversationTitle({ conversationLabel: stampLabel });
    }
    const names = await this.directoryNames([threadId]);
    return recipeConversationTitle({
      customTitle: pref?.title,
      conversationLabel: names.get(threadId),
    });
  }

  /** Names the preview uses. Current work is not required. */
  private async directoryNames(threadIds: readonly string[]): Promise<Map<string, string>> {
    const names = new Map<string, string>();
    const ids = [...new Set(threadIds.map((id) => id.trim()).filter((id) => id.length > 0))];
    if (ids.length === 0) {
      return names;
    }
    const authority = this.runtime.requireHost().get("authority");
    const orgId = this.runtime.orgId();
    for (let index = 0; index < ids.length; index += 200) {
      const rows = await authority.searchConversationDirectory(orgId, {
        thread_ids: ids.slice(index, index + 200),
      });
      for (const row of rows) {
        const label = conversationDirectoryLabel(row).conversation_name;
        if (label) {
          names.set(row.thread_id, label);
        }
      }
    }
    return names;
  }

  private async eventConversationLabel(
    event: { id: string; source: string; external_id: string; content_hash?: string } | null | undefined,
    threadId: string,
  ): Promise<string | undefined> {
    if (!event?.content_hash) {
      return undefined;
    }
    if (conversationId(event.source, event.external_id, event.id) !== threadId) {
      return undefined;
    }
    const host = this.runtime.requireHost();
    const body = await resolveInboxBody(
      host.get("authority"),
      host.get("blobs"),
      event.content_hash,
      "meta",
    );
    return body.surface?.conversation_label;
  }

  private async noteStartFailed(
    item: WorkItem,
    recipe: Recipe,
    error: string,
    mode: "auto" | "manual" | "auxiliary",
    rebind = false,
  ): Promise<void> {
    const now = new Date().toISOString();
    const host = this.runtime.requireHost();
    const priorRuns = await host.get("authority").listWorkRuns(item.org_id, item.id);
    const result = await host.get("authority").recordWorkRunStartFailure({
      expected_item: item,
      run: {
        ...failedWorkStart({ item, recipe, error, now }),
        executor_config: persistedExecutorConfig(recipe, priorRuns, undefined),
        include_context: recipeWantsContext(recipe),
        status: "failed", write_back_required: false,
        trigger_kind: persistedRunTriggerKind(recipe),
      },
      mode: mode === "auto" ? "automatic" : mode,
      rebind: mode === "manual" && rebind ? "manual" : undefined,
    });
    if (result.outcome === "conflict") {
      if (mode !== "auto") throw new PersonalConnectorError(
        "execution_start_conflict", `Work start failure rejected: ${result.reason}. Refresh the work item.`, 409,
      );
      console.error("personal work start failure rejected", result.reason, error);
      return;
    }
    this.publishCommittedWorkUpdate(item.id);
    if (mode === "auto") {
      console.error("personal work start failed", error);
    }
  }

  private publishCommittedWorkUpdate(workItemId: string): void {
    try {
      this.onCommittedWorkUpdate?.(workItemId);
    } catch (error) {
      console.error("personal work start lifecycle notification failed", {
        work_item_id: workItemId,
        error,
      });
    }
  }
}

const BLOB_START_ATTEMPTS = 4;
const BLOB_START_WAIT_MS = 200;

async function startExecutorWithBlobRetry<T>(
  start: () => Promise<T>,
  canRetry: () => Promise<boolean>,
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < BLOB_START_ATTEMPTS; attempt += 1) {
    try {
      return await start();
    } catch (error) {
      lastError = error;
      if (
        !isBlobReservationConflict(error)
        || attempt + 1 >= BLOB_START_ATTEMPTS
        || !(await canRetry())
      ) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, BLOB_START_WAIT_MS * (attempt + 1)));
    }
  }
  throw lastError;
}

function preSubmitStartFailure(
  error: unknown,
  saved: WorkRun | null | undefined,
): PersonalConnectorError | undefined {
  if (!saved || saved.start_state !== "pending" || saved.external_run_id || saved.agent_thread_id) {
    return undefined;
  }
  if (isBlobReservationConflict(error)) {
    return new PersonalConnectorError(
      "blob_reservation_conflict",
      "Work context is busy. This start did not reach the executor.",
      409,
    );
  }
  if (error instanceof PersonalConnectorError && (error.code === "unauthorized" || error.code === "unavailable")) {
    return error;
  }
  return undefined;
}

function definiteLocalStartFailure(
  error: unknown,
): PersonalConnectorError | undefined {
  if (
    error instanceof PersonalConnectorError &&
    (error.code === "unsupported_channel" ||
      error.code === "no_sender" ||
      error.code === "workspace_unavailable")
  ) {
    return error;
  }
  // The work folder is created before any executor identity is saved.
  // A filesystem refusal there means the run never started. So does a
  // programming error that fires before any session identity exists.
  // A driver refusal with a definite code is the same kind of fact.
  return definiteDriverStartRefusal(error)
    ?? localWorkspaceStartError(error)
    ?? localProgramStartError(error);
}

function failedRunCount(runs: WorkRun[]): number {
  return runs.filter((run) => run.status === "failed").length;
}

function interleaveByRecipe(items: WorkItem[]): WorkItem[] {
  const groups = new Map<string, WorkItem[]>();
  for (const item of items) {
    const key = item.recipe_id ?? "";
    const list = groups.get(key);
    if (list) {
      list.push(item);
    } else {
      groups.set(key, [item]);
    }
  }
  const queues = [...groups.values()];
  const mixed: WorkItem[] = [];
  let added = true;
  while (added) {
    added = false;
    for (const queue of queues) {
      const next = queue.shift();
      if (!next) {
        continue;
      }
      mixed.push(next);
      added = true;
    }
  }
  return mixed;
}

function takeRingPage<T>(items: T[], start: number, limit: number): { page: T[]; next: number } {
  if (items.length === 0 || items.length <= limit) {
    return { page: items, next: 0 };
  }
  const index = start >= 0 && start < items.length ? start : 0;
  const page = items.slice(index, index + limit);
  const next = index + page.length;
  return { page, next: next >= items.length ? 0 : next };
}
