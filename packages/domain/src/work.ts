import type {
  ResultEnvelope,
  ResultKind,
  ExecutorRunHandle,
  WorkRun,
  WorkRunStatus,
  WorkWriteBackTarget,
} from "@regenic/connector-contract";
import type { ContentPart, JsonValue } from "./ingestion";
import type { RecordClass } from "./record-class";
import type { ThreadFacet } from "./thread-facet";
import type { ConversationAttributeFilter } from "./conversation-attribute-filter";
import type { SearchAnswerRecord } from "./search-answer";
import type {
  ClaimRunAnswerInput,
  ClaimRunAnswerResult,
  RunAnswerRequest,
  SettleRunAnswerInput,
} from "./run-answer";
import type {
  ClaimRunInput,
  ClaimRunInputResult,
  RunInputRequest,
  SettleRunInput,
} from "./run-input";
import type { PlannedRunItem, RunItem, RunItemKind } from "./run-item";
import type {
  CommitWorkObservation, CommitWorkObservationResult,
  WorkRunStartCheckpoint, WorkRunStartCheckpointResult,
  WorkRunPromptCheckpoint, WorkRunPromptCheckpointResult,
  WorkRunStartFailure, WorkRunStartFailureResult,
  WorkDismissal, WorkDismissalResult,
  WorkAcknowledgment, WorkAcknowledgmentResult,
  WorkItemCreation, WorkItemCreationResult,
  WorkItemObservation, WorkItemObservationResult,
  WorkItemCreationAbort, WorkItemCreationAbortResult,
} from "./work-transition";

export type { ResultEnvelope, WorkRun, WorkRunStatus };
export type { WorkWriteBackTarget } from "@regenic/connector-contract";

export const WORK_ITEM_STATUSES = [
  "open",
  "running",
  "waiting_human",
  "done",
  "failed",
  "skipped",
] as const;

export type WorkItemStatus = (typeof WORK_ITEM_STATUSES)[number];

export const ACTIVE_WORK_STATUSES: readonly WorkItemStatus[] = [
  "open",
  "running",
  "waiting_human",
];

/** Statuses a background observe pass may still retry. Settled rows stay in the table. */
export const WORK_OBSERVE_AGAIN_STATUSES: readonly WorkItemStatus[] = [
  "open",
  "failed",
];

export function isActiveWorkStatus(status: WorkItemStatus): boolean {
  return ACTIVE_WORK_STATUSES.includes(status);
}

export interface RecipeMatch {
  record_class?: RecordClass;
  thread_facet?: ThreadFacet;
  source?: string;
  thread_id?: string;
  /** Opaque connector stamp. Equality only. Not conversation_kind. */
  unit_kind?: string;
  /** Push only: literal, case-insensitive substrings of the triggering body. Both must pass. */
  text_contains?: string;
  text_excludes?: string;
  /**
   * Literal, case-insensitive substrings of the conversation name.
   * Used when a rule watches one app. Both must pass. A missing name does not pass.
   * Having either field ranks above the same scope without a name, and below one conversation.
   */
  title_contains?: string;
  title_excludes?: string;
  /** Typed, versioned predicates over the conversation's connector-owned columns. */
  attribute_filter?: ConversationAttributeFilter;
}

export const RECIPE_TRIGGER_KINDS = ["push", "pull", "manual", "attribute_change"] as const;

export type RecipeTriggerKind = (typeof RECIPE_TRIGGER_KINDS)[number];

export const PULL_INTERVAL_MIN_MS = 60 * 1000;
/** Pure intervals stop at a week. Longer cadences use a clock time. */
export const PULL_INTERVAL_MAX_MS = 7 * 24 * 60 * 60 * 1000;

export const PULL_INTERVAL_MS = {
  "15m": 15 * 60 * 1000,
  "1h": 60 * 60 * 1000,
  "1d": 24 * 60 * 60 * 1000,
} as const;

/** Common choices. Any whole minute inside the min/max range is valid. */
export const PULL_INTERVALS_MS = [
  PULL_INTERVAL_MS["15m"],
  PULL_INTERVAL_MS["1h"],
  PULL_INTERVAL_MS["1d"],
] as const;

export interface RecipeTrigger {
  kind: RecipeTriggerKind;
  /**
   * Pull only. Period between occurrences when no clock time is set.
   * Whole minutes, from 1 minute through 7 days.
   */
  interval_ms?: number;
  /**
   * Pull only. Minute of day in `timezone` (0–1439).
   * With `timezone`, runs align to that clock instead of repeating `interval_ms`.
   */
  at_minute?: number;
  /** Pull only. ISO weekdays, Monday = 1. Omit to run every day. */
  weekdays?: number[];
  /**
   * Pull only. Days of the month, 1–31.
   * A month that does not contain the day is skipped.
   * When set, `weekdays` is ignored.
   */
  monthdays?: number[];
  /** Pull only. IANA zone for `at_minute`. */
  timezone?: string;
  /** Push only. Default true: one follow-up on the latest head after the current run. */
  coalesce?: boolean;
}

export interface AttributeChangeTriggerContext {
  event_id: string;
  ordinal: number;
  changed_keys: string[];
  before: Record<string, string> | null;
  after: Record<string, string> | null;
}

/** Assistant that asked for a scheduled report, saved with the task itself. */
export interface ReportTarget {
  app_id: string;
  /** Session that receives the report. This is not the conversation being analyzed. */
  session_id: string;
  request_id?: string;
}

export function sameReportTarget(
  left?: ReportTarget | null,
  right?: ReportTarget | null,
): boolean {
  const current = left ?? null;
  const expected = right ?? null;
  if (!current && !expected) return true;
  if (!current || !expected) return false;
  return current.app_id === expected.app_id
    && current.session_id === expected.session_id
    && reportRequestId(current.request_id) === reportRequestId(expected.request_id);
}

function reportRequestId(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function recipeWithReportTarget(
  recipe: Recipe,
  reportTo: ReportTarget | null,
  updatedAt: string,
): Recipe {
  const next = { ...recipe, updated_at: updatedAt };
  if (reportTo) next.report_to = reportTo;
  else delete next.report_to;
  return next;
}

export interface Recipe {
  id: string;
  org_id: string;
  name: string;
  match: RecipeMatch;
  trigger: RecipeTrigger;
  executor_type: string;
  executor_config: Record<string, JsonValue>;
  can_write_back: boolean;
  /** Optional fixed destination; omitted means the conversation that triggered the work. */
  write_back_thread_id?: string;
  /**
   * Where a finished pull report returns. Absent means this task has no
   * assistant receipt, so a later trigger is not published as one.
   */
  report_to?: ReportTarget;
  /** Hide source and executor conversations after a successful run. */
  hide_on_success: boolean;
  /** Kernel evidence: send visible thread history, not just the head. */
  include_context: boolean;
  /**
   * Inject unattended reply rules (QUIET / REPLY / HOLD, no questions).
   * Default true for automations. Off lets the agent ask and skip that format.
   */
  unattended: boolean;
  /**
   * Auto-start cap for this recipe. Counts `running` + `waiting_human`.
   * Omit for unlimited. Does not gate ingest or opening WorkItems.
   */
  max_concurrent?: number;
  enabled: boolean;
  /** Pull only. Next wall-clock fire. Survives sleep and restart. */
  next_run_at?: string;
  created_at: string;
  updated_at: string;
}

export interface RecipeThreadStop {
  org_id: string;
  recipe_id: string;
  thread_id: string;
  stopped_at: string;
}

export interface RecipePullScheduleAdvance {
  expected_recipe: Recipe;
  next_run_at: string;
  updated_at: string;
}

export interface RecipeWrite {
  recipe: Recipe;
  expected_recipe: Recipe | null;
  /** Skip leftover open/failed items in the same write as a disable. */
  clear_unstarted?: boolean;
}

export type RecipeWriteResult =
  | { outcome: "applied"; recipe: Recipe }
  | { outcome: "conflict" };

export interface RecipeReportTargetWrite {
  org_id: string;
  id: string;
  expected_report_to: ReportTarget | null;
  report_to: ReportTarget | null;
  updated_at: string;
}

export type RecipeReportTargetWriteResult =
  | { outcome: "applied"; recipe: Recipe }
  | { outcome: "conflict" }
  | { outcome: "missing" };

export interface WorkItem {
  id: string;
  org_id: string;
  thread_id: string;
  /** Work-unit identity. A session may have many jobs over time. */
  unit_key: string;
  /** Persisted row version; omitted only by pre-migration callers and fixtures. */
  version?: number;
  /** Explicit current attempt. Historical rows with no pointer remain unknown. */
  current_run_id?: string;
  /** The exact completed or failed run a user acknowledged. */
  acknowledged_run_id?: string;
  /** Manual visibility version captured when this work attempt was reserved. */
  visibility_intent_version?: number;
  head_event_id?: string;
  record_class: RecordClass;
  thread_facet: ThreadFacet;
  status: WorkItemStatus;
  recipe_id?: string;
  /** Present for a work item opened by an attribute-change automation. */
  trigger_context?: AttributeChangeTriggerContext;
  created_at: string;
  updated_at: string;
}

export type WorkItemIdentityDiagnosticReason =
  | "missing_current_run"
  | "current_run_not_found"
  | "current_run_identity_mismatch"
  | "current_run_recipe_mismatch"
  | "current_run_not_active";

export interface WorkItemIdentityDiagnostic {
  work_item_id: string;
  thread_id: string;
  unit_key: string;
  item_status: WorkItemStatus;
  current_run_id?: string;
  reason: WorkItemIdentityDiagnosticReason;
  candidate_run_ids: string[];
}

export const INBOX_SORT_MODES = ["normal", "attention"] as const;

export type InboxSortMode = (typeof INBOX_SORT_MODES)[number];

export const INBOX_SORT_PREF_KEY = "inbox_sort";

export function normalizeInboxSort(value: unknown): InboxSortMode {
  return value === "attention" ? "attention" : "normal";
}

export const WORK_DELIVERY_STATUSES = [
  "queued",
  "running",
  "write_back",
  "acked",
  "dead",
  "uncertain",
] as const;

export type WorkDeliveryStatus = (typeof WORK_DELIVERY_STATUSES)[number];

export const WORK_WRITE_BACK_STATES = [
  "pending",
  "sent",
  "skipped",
  "failed",
] as const;

export type WorkWriteBackState = (typeof WORK_WRITE_BACK_STATES)[number];

export interface WorkDelivery {
  id: string;
  org_id: string;
  work_item_id: string;
  version?: number;
  run_id?: string;
  target?: WorkWriteBackTarget;
  recipe_id: string;
  kind: RecipeTriggerKind;
  unit_key: string;
  event_id?: string;
  status: WorkDeliveryStatus;
  write_back: WorkWriteBackState;
  attempts: number;
  payload?: {
    summary: string;
    content?: ContentPart[];
  };
  idempotency_key?: string;
  channel_receipt?: { accepted: boolean; rpc_id?: string };
  last_error?: string;
  next_retry_at?: string;
  lease_expires_at?: string;
  lease_owner?: string;
  claim_token?: string;
  cancel_requested_at?: string;
  created_at: string;
  updated_at: string;
}

export interface WorkDeliveryFace {
  id: string;
  version: number;
  status: WorkDeliveryStatus;
  write_back: WorkWriteBackState;
  attempts: number;
  last_error?: string;
}

export type WorkDeliveryRetrySnapshot = Pick<
  WorkDelivery,
  "id" | "status" | "write_back" | "attempts"
> & { version: number };

export interface WorkFace {
  id: string;
  status: WorkItemStatus;
  version: number;
  start_state?: WorkRun["start_state"];
  recipe_id?: string;
  executor_type?: string;
  run_id?: string;
  run_version?: number;
  acknowledged_run_id?: string;
  agent_thread_id?: string;
  auto_completed?: boolean;
  head_event_id?: string;
  can_write_back?: boolean;
  has_result?: boolean;
  /**
   * The executor reported a finish that is not a proven result.
   * The run stays active. This is not a completion and not a new attempt.
   */
  output_state?: "unresolved";
  source_thread_id?: string;
  /** The agent finished but a person must choose. Nothing was sent. */
  needs_operator?: boolean;
  result_kind?: ResultKind;
  /** Outcome text of a run that did not fail. The reply protocol may still apply. */
  result_summary?: string;
  /** Why the run failed. Never shown as an answer. */
  failure_reason?: string;
  delivery?: WorkDeliveryFace;
  updated_at?: string;
}

export interface WorkRunStartClaim {
  /** Optional configuration snapshot checked atomically with the run reservation. */
  expected_agent_pool?: { key: string; value: string; installation_id: string; max_active: number; executor_ids: string[]; recovery_probe?: boolean; health?: import("./agent-pool").AgentHealth };
  run: WorkRun & { status: "running"; start_state: "pending" };
  /** Recipe configuration used to prepare the execution; validated in the reservation transaction. */
  expected_recipe?: Recipe;
  /** Required for retries; omitted only by legacy open-item callers. */
  expected_item?: WorkItem;
  /** Client-observed version for an explicit start command. */
  expected_version?: number;
  command_id?: string;
  issued_at?: string;
  /** Retry eligibility is applied inside the same transaction as the new run. */
  retry?: "automatic" | "manual";
  /** Bind the selected rule only when the expected item is atomically reserved. */
  rebind?: "automatic" | "manual";
  /** Auto-start limit; manual starts may omit it. */
  max_concurrent?: number;
  /** Recheck a message-triggered auto-start against durable disposition at reservation time. */
  require_current_work_trigger?: boolean;
  /** Conversation visibility version read before reservation; validated in the claim transaction. */
  visibility_intent_version?: number;
}

export interface WorkRunStartCommand {
  org_id: string;
  work_item_id: string;
  expected_version: number;
  command_id: string;
  issued_at: string;
}

export type WorkRunStartReplay =
  | { outcome: "not_found" }
  | { outcome: "replayed"; run: WorkRun }
  | { outcome: "conflict" };

export type CancellationJobStatus = "pending" | "running" | "succeeded" | "failed" | "dead";

export interface CancellationJob {
  id: string;
  org_id: string;
  event_id: string;
  job_type: "cancel_execution";
  run_id: string;
  schema_version: number;
  status: CancellationJobStatus;
  attempts: number;
  lease_owner?: string;
  claim_token?: string;
  lease_expires_at?: string;
  next_retry_at?: string;
  last_error_code?: string;
  last_error?: string;
  outcome_code?: string;
  created_at: string;
  updated_at: string;
  completed_at?: string;
}

export interface RetryCancellationJob {
  org_id: string;
  id: string;
  expected_attempts: number;
  command_id: string;
  issued_at: string;
}

export type RetryCancellationJobResult =
  | { outcome: "applied"; job: CancellationJob }
  | { outcome: "replayed"; job: CancellationJob }
  | { outcome: "not_found" }
  | { outcome: "conflict" };

export interface ClaimCancellationJobs {
  org_id: string;
  owner: string;
  now: string;
  lease_ms: number;
  limit: number;
}

export interface RenewCancellationJob {
  org_id: string;
  id: string;
  owner: string;
  claim_token: string;
  now: string;
  lease_ms: number;
}

export type SettleCancellationJob =
  | {
      kind: "succeeded";
      org_id: string;
      id: string;
      owner: string;
      claim_token: string;
      now: string;
      outcome_code: string;
    }
  | {
      kind: "failed";
      org_id: string;
      id: string;
      owner: string;
      claim_token: string;
      now: string;
      next_retry_at: string;
      error_code: string;
      error: string;
    };

export interface CommitCancellationJobObservation {
  org_id: string;
  id: string;
  owner: string;
  claim_token: string;
  expected_run: WorkRun;
  handle: ExecutorRunHandle;
  now: string;
}

export type CommitCancellationJobObservationResult =
  | { outcome: "applied"; run: WorkRun }
  | { outcome: "already_terminal"; run: WorkRun }
  | { outcome: "conflict" };

/** A run plus the conversation it belongs to. */
export interface RecipeRunHead {
  run: WorkRun;
  thread_id?: string;
}

export interface WorkStore {
  listRecipes(orgId: string): Promise<Recipe[]>;
  getRecipe(orgId: string, id: string): Promise<Recipe | null>;
  putRecipe(recipe: Recipe): Promise<Recipe>;
  putRecipeIfUnchanged(input: RecipeWrite): Promise<RecipeWriteResult>;
  putRecipeReportTarget(input: RecipeReportTargetWrite): Promise<RecipeReportTargetWriteResult>;
  advanceRecipePullSchedule(input: RecipePullScheduleAdvance): Promise<boolean>;
  deleteRecipe(orgId: string, id: string): Promise<boolean>;
  /** Skip open/failed items that have not started. In-flight runs stay. */
  clearUnstartedRecipeWork(orgId: string, recipeId: string, now: string): Promise<number>;
  /** Conversations a scheduled rule was told to stop following. */
  listRecipeStops(orgId: string): Promise<RecipeThreadStop[]>;
  stopRecipeThread(input: {
    org_id: string;
    recipe_id: string;
    thread_id: string;
    now: string;
  }): Promise<void>;
  resumeRecipeThread(orgId: string, recipeId: string, threadId: string): Promise<void>;
  listWorkItems(
    orgId: string,
    options?: { statuses?: readonly WorkItemStatus[] },
  ): Promise<WorkItem[]>;
  getWorkItem(orgId: string, id: string): Promise<WorkItem | null>;
  /** Foreground job on the session, not a unique thread identity. */
  getWorkItemByThread(
    orgId: string,
    threadId: string,
  ): Promise<WorkItem | null>;
  getWorkItemByUnitKey(
    orgId: string,
    threadId: string,
    unitKey: string,
  ): Promise<WorkItem | null>;
  /** Create without overwriting existing work; compare-and-set its recipe in the same commit. */
  createWorkItem(input: WorkItemCreation): Promise<WorkItemCreationResult>;
  /** Atomically apply an ingested event's open-item creation or coalescing update. */
  observeWorkItem(input: WorkItemObservation): Promise<WorkItemObservationResult>;
  /** Remove only a fresh, unreserved preparation and its optional answer metadata. */
  abortWorkItemCreation(input: WorkItemCreationAbort): Promise<WorkItemCreationAbortResult>;
  listWorkRuns(orgId: string, workItemId?: string): Promise<WorkRun[]>;
  /** Work items on the given conversations. */
  listWorkItemsByThreads(orgId: string, threadIds: readonly string[]): Promise<WorkItem[]>;
  /** Runs with these ids. */
  listWorkRunsByIds(orgId: string, runIds: readonly string[]): Promise<WorkRun[]>;
  /** Current executions still active after their work item was dismissed. */
  listDismissedActiveWorkRuns(orgId: string): Promise<WorkRun[]>;
  /** Newest run of each recipe, one row per recipe. */
  listLatestRecipeRuns(orgId: string): Promise<RecipeRunHead[]>;
  /** Newest runs of one recipe. */
  listRecipeRuns(orgId: string, recipeId: string, limit: number, cursor?: string): Promise<RecipeRunHead[]>;
  getWorkRun(orgId: string, id: string): Promise<WorkRun | null>;
  /** Resolves only current_run_id; NULL historical identity is never guessed from timestamps. */
  getActiveWorkRun(
    orgId: string,
    workItemId: string,
  ): Promise<WorkRun | null>;
  /**
   * Closes a running or waiting item that no longer has an active run.
   * Returns the closed item, or null when the item still has a live run.
   */
  closeOrphanActiveWork(
    orgId: string,
    workItemId: string,
    now: string,
  ): Promise<WorkItem | null>;
  /** Executor sessions that are not themselves a work thread. */
  listHiddenExecutorThreadIds(orgId: string): Promise<string[]>;
  /** Source conversation to the executor session of its current active run. */
  listBoundPromptThreads(
    orgId: string,
  ): Promise<Array<{ thread_id: string; agent_thread_id: string }>>;
  /** Finds an already-reserved manual start command without starting or refreshing its executor. */
  getWorkRunStartReplay(command: WorkRunStartCommand): Promise<WorkRunStartReplay>;
  claimCancellationJobs(input: ClaimCancellationJobs): Promise<CancellationJob[]>;
  renewCancellationJob(input: RenewCancellationJob): Promise<boolean>;
  settleCancellationJob(input: SettleCancellationJob): Promise<boolean>;
  commitCancellationJobObservation(
    input: CommitCancellationJobObservation,
  ): Promise<CommitCancellationJobObservationResult>;
  listCancellationJobs(
    orgId: string,
    limit?: number,
    statuses?: CancellationJobStatus[],
  ): Promise<CancellationJob[]>;
  retryCancellationJob(input: RetryCancellationJob): Promise<RetryCancellationJobResult>;
  /** Atomically reserve the expected eligible item and persist its run before external start. */
  claimWorkRunStart(input: WorkRunStartClaim): Promise<boolean>;
  /** Atomically checkpoint a current reserved start and its matching item status. */
  checkpointWorkRunStart(input: WorkRunStartCheckpoint): Promise<WorkRunStartCheckpointResult>;
  /** Persist a Core-owned prompt request before a later send on the same run. */
  checkpointWorkRunPrompt(input: WorkRunPromptCheckpoint): Promise<WorkRunPromptCheckpointResult>;
  recordWorkRunStartFailure(input: WorkRunStartFailure): Promise<WorkRunStartFailureResult>;
  dismissWorkItem(input: WorkDismissal): Promise<WorkDismissalResult>;
  acknowledgeWorkResult(input: WorkAcknowledgment): Promise<WorkAcknowledgmentResult>;
  /** Atomically apply an observed run, work status and compatible delivery change. */
  commitWorkObservation(input: CommitWorkObservation): Promise<CommitWorkObservationResult>;
  listWorkDeliveries(orgId: string): Promise<WorkDelivery[]>;
  /** Deliveries for a known set of runs. */
  listWorkDeliveriesForRuns(
    orgId: string,
    runIds: readonly string[],
  ): Promise<WorkDelivery[]>;
  /** Deliveries for a known set of work items. */
  listWorkDeliveriesForItems(
    orgId: string,
    itemIds: readonly string[],
  ): Promise<WorkDelivery[]>;
  /** Sendable deliveries and expired claims to recover; unknown acceptance without a receipt stays out. */
  listDueWorkDeliveries(orgId: string, now: string): Promise<WorkDelivery[]>;
  getWorkDelivery(orgId: string, id: string): Promise<WorkDelivery | null>;
  getWorkDeliveryByItem(
    orgId: string,
    workItemId: string,
  ): Promise<WorkDelivery | null>;
  /** Atomic claim, fenced settlement, expiry recovery or cancellation of one delivery. */
  transitionWorkDelivery(input: WorkDeliveryCommand): Promise<WorkDeliveryCommandResult>;
  listUiPrefKeys(orgId: string, prefix: string): Promise<string[]>;
  getUiPref(orgId: string, key: string): Promise<string | null>;
  compareAndSetUiPref(orgId: string, key: string, expected: string | null, value: string, updatedAt: string): Promise<boolean>;
  putUiPref(
    orgId: string,
    key: string,
    value: string,
    updatedAt: string,
  ): Promise<void>;
  getSearchAnswer(
    orgId: string,
    id: string,
  ): Promise<SearchAnswerRecord | null>;
  /** One answer attempt for a run question. Missing means it was never claimed. */
  getRunAnswer(
    orgId: string,
    runId: string,
    clientRequestId: string,
  ): Promise<RunAnswerRequest | null>;
  /**
   * Claim a question for one client request. Same key and body replays.
   * A different body, or another key on an unfinished question, conflicts.
   */
  claimRunAnswer(input: ClaimRunAnswerInput): Promise<ClaimRunAnswerResult>;
  /** Move a claimed attempt to accepted, rejected, or uncertain. */
  settleRunAnswer(input: SettleRunAnswerInput): Promise<RunAnswerRequest | null>;
  /** One follow-up sent into a run. Missing means it was never claimed. */
  getRunInput(
    orgId: string,
    runId: string,
    clientRequestId: string,
  ): Promise<RunInputRequest | null>;
  /**
   * Claim one follow-up for a client request. Same key and text replays.
   * A different text on that key conflicts. Another key can queue another line.
   */
  claimRunInput(input: ClaimRunInput): Promise<ClaimRunInputResult>;
  /** Move a claimed follow-up to delivered, rejected, or uncertain. */
  settleRunInput(input: SettleRunInput): Promise<RunInputRequest | null>;
  /**
   * Append executor reports that differ from the latest item of the same kind.
   * Returns only the rows inserted.
   */
  appendRunItems(input: {
    org_id: string;
    run_id: string;
    items: PlannedRunItem[];
    now: string;
    /** A kind already stored on the run is left untouched, even when the body differs. */
    preserveKinds?: readonly RunItemKind[];
  }): Promise<RunItem[]>;
  /** Items with seq greater than `after`, in order, at most `limit`. */
  listRunItems(
    orgId: string,
    runId: string,
    after: number,
    limit: number,
  ): Promise<RunItem[]>;
  /** Newest `source` item for each run. Runs with none are omitted. */
  listLatestSourceItems(
    orgId: string,
    runIds: readonly string[],
  ): Promise<Array<{ run_id: string; body: Record<string, unknown> }>>;
  putSearchAnswer(record: SearchAnswerRecord): Promise<SearchAnswerRecord>;
  deleteSearchAnswer(orgId: string, id: string): Promise<boolean>;
  getAggregateFactCache(
    orgId: string,
    specHash: string,
    extractorVersion: string,
    eventIds: readonly string[],
  ): Promise<import("./search-answer").AggregateFactCacheRecord[]>;
  putAggregateFactCache(
    records: readonly import("./search-answer").AggregateFactCacheRecord[],
  ): Promise<void>;
  /** Delivery facts in commit order. `afterSeq` 0 reads from the first fact. */
  listScheduleDeliveryLog(
    orgId: string,
    afterSeq: number,
    limit: number,
  ): Promise<ScheduleDeliveryRecord[]>;
  /** Every delivery fact for one org, oldest first. */
  listScheduleDeliveryFacts(orgId: string): Promise<ScheduleDeliveryRecord[]>;
  /** Assign the next positions in this call's order. An identical latest fact is not repeated. */
  appendScheduleDeliveryLog(
    orgId: string,
    rows: readonly ScheduleDeliveryAppend[],
    now: string,
  ): Promise<void>;
  getScheduleToolOperation(
    orgId: string,
    operationId: string,
  ): Promise<ScheduleToolOperationRecord | null>;
  putScheduleToolOperation(
    orgId: string,
    record: ScheduleToolOperationRecord,
  ): Promise<void>;
  listScheduleToolOperations(
    orgId: string,
    runId?: string,
  ): Promise<ScheduleToolOperationRecord[]>;
  getScheduleToolProposal(
    orgId: string,
    proposalId: string,
  ): Promise<ScheduleToolProposalRecord | null>;
  putScheduleToolProposal(
    orgId: string,
    record: ScheduleToolProposalRecord,
  ): Promise<void>;
  claimScheduleToolProposal(
    orgId: string,
    proposalId: string,
    expectedVersion: number,
    args: Record<string, unknown>,
    now: string,
  ): Promise<ScheduleToolProposalRecord | null>;
  getScheduleToolVersion(orgId: string, scheduleId: string): Promise<number>;
  putScheduleToolVersion(
    orgId: string,
    scheduleId: string,
    version: number,
    now: string,
  ): Promise<void>;
  claimScheduleToolVersion(
    orgId: string,
    scheduleId: string,
    expectedVersion: number,
    now: string,
  ): Promise<number | null>;
}

export interface ScheduleDeliveryRecord {
  seq: number;
  key: string;
  schedule_id: string;
  run_id: string;
  destination_id: string;
  app_id: string;
  request_id: string | null;
  /** Source message. Absent on a trigger-level quiet, cancel, or summary. */
  message_id: string | null;
  /** Revision of that message. A lower revision does not replace a higher one. */
  revision: number | null;
  /** The trigger instance. A retry reuses it. The next trigger has its own. */
  occurrence_id: string | null;
  /** `occurrence` covers every unshown message of that trigger. `message` covers one message. */
  scope: "occurrence" | "message" | null;
  body: string | null;
  disposition: "notify" | "quiet" | "cancelled" | "failed";
  result_kind?: "message" | "quiet" | "empty" | "error" | "truncated" | null;
}

export interface ScheduleDeliveryAppend {
  key: string;
  schedule_id: string;
  run_id: string;
  destination_id: string;
  app_id: string;
  request_id: string | null;
  message_id?: string | null;
  revision?: number | null;
  occurrence_id?: string | null;
  scope?: "occurrence" | "message" | null;
  body: string | null;
  disposition: "notify" | "quiet" | "cancelled" | "failed";
  result_kind?: "message" | "quiet" | "empty" | "error" | "truncated" | null;
}

export interface ScheduleToolOperationRecord {
  operation_id: string;
  proposal_id: string | null;
  tool: string;
  run_id: string;
  digest: string;
  schedule_id: string | null;
  args: Record<string, unknown>;
  receipt: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface ScheduleToolProposalRecord {
  proposal_id: string;
  operation_id: string;
  version: number;
  tool: string;
  run_id: string;
  args: Record<string, unknown>;
  origin: Record<string, unknown>;
  status: "open" | "accepted" | "declined" | "expired";
  updated_at: string;
}

export type WorkDeliveryCommand = {
  org_id: string;
  delivery_id: string;
  now: string;
} & (
  | {
      kind: "retry";
      expected_delivery: WorkDeliveryRetrySnapshot;
      expected_item_version: number;
      command_id: string;
      issued_at: string;
    }
  | {
      kind: "reconcile";
      resolution: "sent" | "not_sent";
      expected_delivery: WorkDeliveryRetrySnapshot;
      expected_item_version: number;
      command_id: string;
      issued_at: string;
    }
  | { kind: "claim"; owner: string; force?: boolean }
  | { kind: "expire" }
  | { kind: "cancel" }
  | {
      kind: "receipt" | "sent" | "skipped" | "failed" | "uncertain" | "renew";
      owner: string;
      token: string;
      receipt?: { accepted: boolean; rpc_id?: string };
      error?: string;
    }
);

export type WorkDeliveryCommandResult =
  | { outcome: "applied"; delivery: WorkDelivery }
  | { outcome: "replayed"; delivery: WorkDelivery }
  | { outcome: "conflict"; reason: "missing_delivery" | "not_claimable" | "stale_claim" | "receipt_conflict" };
