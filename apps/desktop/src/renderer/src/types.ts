import type { DriverCatalogField, DriverCatalogFieldWhen, ConnectorCatalogFieldOption } from "@regenic/connector-contract";

export type NavId = "inbox" | "search" | "recipes" | "plugins" | "status" | "settings";

export interface PersonalSyncSettings {
  quota_tokens: number;
  quota_window_ms: number;
  installation_concurrency: number;
  live_concurrency: number;
  history_concurrency: number;
  media_concurrency: number;
  steady_claim_limit: number;
  bootstrap_claim_limit: number;
  first_seed_limit: number;
}

export interface PersonalSyncSettingsView {
  settings: PersonalSyncSettings;
  defaults: PersonalSyncSettings;
  ranges: Record<keyof PersonalSyncSettings, [number, number]>;
  customized: boolean;
}

export interface SemanticIndexStatus {
  configured: boolean;
  healthy: boolean;
  vector_status: string;
  provider_issue?: string;
  server_now?: string;
  generations: Array<{
    id: string;
    active: boolean;
    jobs: { pending: number; running: number; succeeded: number; skipped?: number; failed: number; quarantined: number; superseded: number };
    timing?: { as_of: string; running_elapsed_ms?: number; recent_processing_ms?: number };
    failures?: Array<{ code: string; failed: number; quarantined: number }>;
  }>;
}

export type KernelMode = "local" | "custom";
export type Locale = "en" | "zh";
export type DataPathSource = "env" | "settings" | "repo" | "default" | "relocated";
export type DataDirectoryAction = "migrate" | "empty" | "adopt" | "replace";

export interface DataDirectoryView {
  path: string;
  database: string;
  blobRoot: string;
  source: DataPathSource;
  envOverride: boolean;
  productRoot: string;
  checkoutRoot?: string;
  relocatedFrom?: string;
  splitLayout: boolean;
  canChange: boolean;
  remoteWarning: boolean;
}

export interface DataDirectoryPlan {
  path: string;
  currentRoot: string;
  sameAsCurrent: boolean;
  sourceHasData: boolean;
  destHasData: boolean;
  destLooksLikeStore: boolean;
  remoteWarning: boolean;
  relocatedTo?: string;
  pickedPath?: string;
  canChange: boolean;
  reason?: string;
}

export interface SourceRetentionView {
  path: string;
  size: string;
  bytes: number;
  canDelete: boolean;
}

export interface KernelSettingsView {
  mode: KernelMode;
  customOrigin: string;
  activeOrigin: string;
  hasSavedPersonalApiKey?: boolean;
  locale: Locale;
  databaseDriver?: "sqlite" | "postgres";
  dataDirectory: DataDirectoryView;
  sourceRetention?: SourceRetentionView;
}

export interface ArrangementDecision {
  event_id: string;
  org_id: string;
  disposition: "current_work" | "outside_current_work" | "pending";
  layer: string;
  reason_codes: string[];
  score: number;
  decided_at: string;
}

export interface EventRecord {
  id: string;
  org_id: string;
  source: string;
  external_id: string;
  operation: string;
  content_hash?: string;
  parent_event_id?: string;
  occurred_at: string;
  ingested_at: string;
  attrs?: { payload?: unknown };
}

export interface InboxAttachment {
  filename: string;
  media_type: string;
  part_index?: number;
  byte_size?: number;
  content_hash?: string;
  data_base64?: string;
  /** Set only while the bytes are not stored yet. */
  fetch?: "syncing" | "available" | "failed";
}

export type MessageKind = "user" | "assistant" | "system";
export type MessageDirection = "inbound" | "outbound";
export type ThreadActivity = "awaiting_user" | "working";
export type ListTitleMode = "conversation" | "face" | "prompt";
export type PromptPresentation = "choice" | "approval" | "plan_review";
export type ReceiptState = "sent" | "read";

export interface MessageReceipt {
  state: ReceiptState;
  read_at?: string;
  read_count?: number;
}

export interface PromptOption {
  label: string;
  description?: string;
  emphasized?: boolean;
}

export interface PromptQuestion {
  id: string;
  prompt: string;
  options?: PromptOption[];
  multi_select?: boolean;
  allow_custom?: boolean;
  detail?: string;
  allow_skip?: boolean;
}

export interface ThreadPrompt {
  prompt_run_id?: string | null;
  prompt_id: string;
  presentation: PromptPresentation;
  title?: string;
  detail?: string;
  questions: PromptQuestion[];
}

export interface PromptAnswerItem {
  id: string;
  selected: string[];
  custom?: string;
}

export function normalizeListTitle(value: unknown): ListTitleMode {
  if (value === "conversation" || value === "prompt") {
    return value;
  }
  return "face";
}

export type RecordClass = "utterance" | "task" | "status" | "activity" | "prompt";
export type ThreadFacet = "chat" | "agent" | "ticket";
export type AttentionClass =
  | "waiting_you"
  | "needs_ack"
  | "running"
  | "unread"
  | "quiet";
export type InboxSortMode = "normal" | "attention";
export type InboxListView = "shown" | "hidden";
export type WorkItemStatus =
  | "open"
  | "running"
  | "waiting_human"
  | "done"
  | "failed"
  | "skipped";

export type WorkDeliveryStatus =
  | "queued"
  | "running"
  | "write_back"
  | "uncertain"
  | "acked"
  | "dead";

export type WorkWriteBackState = "pending" | "sent" | "skipped" | "failed";

export interface WorkDeliveryFace {
  id: string;
  version: number;
  status: WorkDeliveryStatus;
  write_back: WorkWriteBackState;
  attempts: number;
  last_error?: string;
}

export interface WorkFace {
  id: string;
  status: WorkItemStatus;
  version: number;
  start_state?: "pending" | "submitted" | "uncertain";
  recipe_id?: string;
  executor_type?: string;
  run_id?: string;
  run_version?: number;
  acknowledged_run_id?: string;
  auto_completed?: boolean;
  agent_thread_id?: string;
  head_event_id?: string;
  can_write_back?: boolean;
  has_result?: boolean;
  output_state?: "unresolved";
  source_thread_id?: string;
  needs_operator?: boolean;
  result_kind?: RunResultKind;
  /** Outcome text of a run that did not fail. The reply protocol may still apply. */
  result_summary?: string;
  /** Why the run failed. Never shown as an answer. */
  failure_reason?: string;
  delivery?: WorkDeliveryFace;
  updated_at?: string;
}

export interface InboxViewItem {
  decision: ArrangementDecision;
  event: EventRecord;
  body_text?: string;
  media_type?: string;
  attachments?: InboxAttachment[];
  channel: string;
  channel_label: string;
  kind: MessageKind;
  direction: MessageDirection;
  can_send: boolean;
  await_reply?: boolean;
  hold_while_working?: boolean;
  list_title?: ListTitleMode;
  thread_id?: string;
  title?: string | null;
  pinned?: boolean;
  hidden?: boolean;
  visibility_version?: number;
  pref_updated_at?: string | null;
  conversation_label?: string | null;
  conversation_kind?: string | null;
  unit_kind?: string | null;
  unit_kind_label?: string | null;
  actor_label?: string | null;
  activity?: ThreadActivity;
  native_type?: string;
  purpose?: "message" | "status" | "tool" | "question" | "unknown";
  prompts?: ThreadPrompt[];
  unread?: boolean;
  unread_count?: number;
  can_receipt?: boolean;
  receipt?: MessageReceipt;
  /** Local optimistic send lifecycle; absent on server items. */
  send_state?: "sending" | "failed";
  /** Client txn id used to replace optimistic rows with ReplyView.item. */
  client_request_id?: string;
  record_class?: RecordClass;
  thread_facet?: ThreadFacet;
  attention?: AttentionClass;
  work?: WorkFace;
  /** Scheduled rules this conversation can stop or resume, one entry each. */
  pull_follows?: Array<{ recipe_id: string; name: string; stopped: boolean; running?: boolean }>;
  /** Rules that still have an open run on this conversation. */
  sweep_active_recipe_ids?: string[];
  forwarded_from?: {
    thread_id: string;
    event_ids: string[];
    source: string;
    channel_label?: string;
  };
  forwarded_to?: {
    thread_id: string;
    event_ids: string[];
    source: string;
    channel_label?: string;
  };
}

export interface ExecutorCatalogField {
  key: string;
  label: string;
  required?: boolean;
  placeholder?: string;
  default?: string;
  hint?: string;
  kind?: "text" | "textarea" | "select";
  options?: Array<{ value: string; label: string }>;
}

export type ExecutorKind = "local_connector" | "http";
export type ExecutorInstallStatus = "enabled" | "disabled";

export interface ExecutorCatalogEntry {
  executor_type: string;
  label: string;
  description?: string;
  params_label?: string;
  source?: string;
  attach?: "interactive" | "absentee";
  installation_id?: string;
  kind?: ExecutorKind;
  agent?: boolean;
  fields: ExecutorCatalogField[];
  capabilities?: {
    interactive: boolean;
    steer: boolean;
    cancel: boolean;
    prompts: boolean;
    continue: boolean;
    mcp: boolean;
  };
}

export interface AgentContextRead {
  at: string;
  tool: string;
  query?: string;
  thread_id?: string;
  title?: string;
  messages: number;
}

export interface EngineExecutorView {
  id: string;
  kind: ExecutorKind;
  name: string;
  status: ExecutorInstallStatus;
  label: string;
  detail: string | null;
  context_self_serve?: boolean;
  connector_id?: string;
  runs_on?: string;
  capabilities: {
    prompts: boolean;
    cancel: boolean;
    interactive?: boolean;
    steer?: boolean;
    continue?: boolean;
    mcp?: boolean;
  };
  base_url?: string;
  auth_env?: string;
}

export interface ExecutorKindField {
  key: string;
  label: string;
  required: boolean;
  placeholder?: string;
  hint?: string;
  options?: Array<{ value: string; label: string }>;
}

export interface ExecutorKindCatalogItem {
  kind: ExecutorKind;
  title: string;
  description: string;
  credential_hint: string;
  installed: boolean;
  instance_count: number;
  setup_ready: boolean;
  fields: ExecutorKindField[];
  docs: CatalogDocRef[];
}

export interface RecipeMatch {
  record_class?: RecordClass;
  thread_facet?: ThreadFacet;
  source?: string;
  thread_id?: string;
  unit_kind?: string;
  text_contains?: string;
  text_excludes?: string;
  title_contains?: string;
  title_excludes?: string;
  attribute_filter?: ConversationAttributeFilter;
}

export type ConversationFieldType = "text" | "number" | "date" | "datetime" | "enum";
export type ConversationAttributeOperator =
  | "eq" | "ne" | "in" | "contains" | "not_contains" | "between"
  | "lt" | "lte" | "gt" | "gte" | "empty" | "not_empty";
export type ConversationAttributeFilterNode =
  | {
      kind: "predicate";
      key: string;
      field_type: ConversationFieldType;
      operator: ConversationAttributeOperator;
      value?: string;
      values?: string[];
      min?: string;
      max?: string;
      catalog_version?: string;
    }
  | { kind: "group"; operator: "and" | "or"; children: ConversationAttributeFilterNode[] };
export interface ConversationAttributeFilter {
  version: 1;
  root: ConversationAttributeFilterNode;
}
export interface ConversationFieldOption {
  value: string;
  label: string;
}
export interface ConversationFieldOptionDefinition {
  key: string;
  label: string;
  type?: Exclude<ConversationFieldType, "text">;
  options?: ConversationFieldOption[];
  catalog_version?: string;
}

export type RecipeTriggerKind = "push" | "pull" | "manual" | "attribute_change";

export interface RecipeTrigger {
  kind: RecipeTriggerKind;
  interval_ms?: number;
  /** Minute of day in `timezone` (0–1439). Set for a daily, weekly, or monthly clock. */
  at_minute?: number;
  /** ISO weekdays, Monday = 1. Omit to run every day. */
  weekdays?: number[];
  /** Days of the month, 1–31. Months without that day are skipped. */
  monthdays?: number[];
  timezone?: string;
  coalesce?: boolean;
}

export type RunResultKind = "message" | "quiet" | "empty" | "error" | "truncated";

export interface RecipeLastRun {
  /** Optional for compatibility with older API responses. */
  run_id?: string;
  work_item_id?: string;
  work_item_version?: number;
  status: string;
  started_at?: string;
  at: string;
  result_kind?: RunResultKind;
  /** Outcome text of a run that did not fail. Older API responses also put failures here. */
  summary?: string;
  /** Why the run failed. Never shown as an answer. */
  failure_reason?: string;
  thread_id?: string;
  executor_type?: string;
  trigger_kind?: "push" | "pull" | "manual";
  delivery?: {
    status: WorkDeliveryStatus;
    write_back: WorkWriteBackState;
    /** True only when the channel accepted the outbound message. */
    accepted?: boolean;
    last_error?: string;
  };
}

export interface WorkRunDetail {
  review_preview?: string;
  run: RecipeLastRun;
  task?: string;
  trigger_text?: string;
}

export interface RecipeView {
  id: string;
  org_id: string;
  name: string;
  match: RecipeMatch;
  trigger: RecipeTrigger;
  executor_type: string;
  executor_config: Record<string, string>;
  can_write_back: boolean;
  write_back_thread_id?: string;
  /** Optional for compatibility with older API responses. */
  hide_on_success?: boolean;
  include_context: boolean;
  /** Optional for older API responses; missing means on. */
  unattended?: boolean;
  max_concurrent?: number;
  enabled: boolean;
  next_run_at?: string;
  last_run?: RecipeLastRun;
  recent_runs?: RecipeLastRun[];
  /** Conversations this scheduled rule was told to skip. */
  stopped_thread_ids?: string[];
  created_at: string;
  updated_at: string;
}

export interface RecipeSeed {
  thread_id: string;
  source?: string;
  title?: string;
}

export interface RecipeUnitKindOption {
  id: string;
  label: string;
}

export interface RecipeSourceOption {
  id: string;
  label: string;
  unit_kinds?: RecipeUnitKindOption[];
  conversation_fields?: ConversationFieldOptionDefinition[];
}

export interface RecipeConversationOption {
  id: string;
  label: string;
  source?: string;
  /** Connector display name already resolved for this chat, when the inbox has one. */
  channel_label?: string;
  can_send?: boolean;
  record_class?: RecordClass;
  thread_facet?: ThreadFacet;
  unit_kind?: string;
  /** True when Current work already has a work face. */
  has_work?: boolean;
  /** Foreground job status. A schedule does not read this for membership. */
  work_status?: WorkItemStatus;
  /** This rule was told to stop following the conversation. */
  sweep_stopped?: boolean;
  /** Rules with an open run here. An intake card is not one of them. */
  sweep_active_recipe_ids?: string[];
  body_text?: string;
  /** Name the kernel filters on: a workbench rename, or the app's conversation name. */
  conversation_name?: string;
}

export interface UiPrefsView {
  inbox_sort: InboxSortMode;
  inbox_list: InboxListView;
}

export type MessageDisposition = "current_work" | "outside_current_work" | "pending";

export interface PersonalDispatchPolicy {
  version: 1;
  high_hint_disposition: MessageDisposition;
  actionable_disposition: MessageDisposition;
  short_text_disposition: MessageDisposition;
  default_disposition: MessageDisposition;
}

export interface CancellationJobView {
  id: string;
  run_id: string;
  status: "pending" | "running" | "succeeded" | "failed" | "dead";
  attempts: number;
  last_error_code?: string;
  last_error?: string;
  updated_at: string;
}

export interface WorkIdentityDiagnosticView {
  work_item_id: string;
  thread_id: string;
  unit_key: string;
  item_status: "open" | "running" | "waiting_human" | "done" | "failed" | "skipped";
  current_run_id?: string;
  reason:
    | "missing_current_run"
    | "current_run_not_found"
    | "current_run_identity_mismatch"
    | "current_run_recipe_mismatch"
    | "current_run_not_active";
  candidate_run_ids: string[];
}

export interface PersonalContextEvidence {
  event_id: string;
}

export interface PersonalContextBundleItem {
  candidate_id: string;
  resource_id: string;
  kind: string;
  status?: "current" | "superseded" | "retracted";
  text?: string;
  content_hash?: string;
  evidence: PersonalContextEvidence[];
  estimated_tokens: number;
}

export interface PersonalContextBundle {
  snapshot_id: string;
  sections: Array<{
    kind: string;
    items: PersonalContextBundleItem[];
    tokens: number;
  }>;
  citations: PersonalContextEvidence[];
  conflicts: Array<{ code: string; message?: string }>;
  redactions: Array<{ category: string; count: number }>;
  degradation_flags: string[];
  content_hash: string;
}

export interface PersonalContextSnapshot {
  id: string;
  created_at: string;
  retrieval_profile_version?: string;
  retrieval_trace?: Array<{
    retriever_id: string;
    profile: string;
    mode: "lexical" | "hybrid";
    generation?: string;
    model_revision?: string;
    authorized_count: number;
    covered_count: number;
    routes: Array<{
      event_id: string;
      lexical_rank?: number;
      vector_rank?: number;
      vector_score?: number;
      chunk_ordinal?: number;
      start?: number;
      end?: number;
    }>;
  }>;
}

export interface PersonalContextSearchResult {
  request_id: string;
  snapshot_id: string;
  read_epoch: string;
  retrieval_profile: string;
  generation: string | null;
  coverage: { authorized_count: number; covered_count: number } | null;
  items: Array<{
    event_id: string;
    content_hash: string;
    source: string;
    occurred_at: string;
    rank: number;
    snippet: string;
    snippet_start: number;
    snippet_end: number;
    evidence: PersonalContextEvidence[];
    matches?: PersonalSearchMatch[];
  }>;
  degradation_flags: string[];
  truncated: boolean;
  has_more: boolean;
  next_cursor?: string;
  exhausted: boolean;
  result_limit?: number;
  search_session?: string;
  timing?: {
    total_ms: number;
    stages: Array<{
      id: "read" | "policy" | "epoch" | "prepare" | "materialize" | "tokenize" | "lexical" | "embed" | "vector" | "authorize" | "rerank" | "confirm" | "publish" | "expand" | "label_events" | "labels";
      elapsed_ms: number;
      cache?: "hit" | "miss";
    }>;
  };
}

export interface PersonalSearchMatch {
  kind: "message" | "file" | "event";
  part_index?: number;
  content_hash?: string;
  filename?: string;
  media_type?: string;
  via: Array<"filename" | "metadata" | "text" | "semantic" | "visual">;
  snippet?: string;
  start?: number;
  end?: number;
}

export interface PersonalSearchBoundary {
  occurred_at: string;
  event_id: string;
}

export interface PersonalSearchMessage {
  event_id: string;
  external_id: string;
  content_hash: string;
  source: string;
  thread_id: string;
  actor_id?: string;
  actor_label: string | null;
  parent_external_id?: string;
  reply_to_event_id?: string;
  occurred_at: string;
  text: string;
  attachments?: Array<{ media_type: string; filename?: string }>;
  selection_reason: "hit" | "reply_target" | "neighbor";
}

export interface PersonalSearchConversation {
  thread_id: string;
  title: string | null;
  channel_label: string | null;
  read_epoch: string;
  anchor_event_ids: string[];
  messages: PersonalSearchMessage[];
  continuation: {
    before: PersonalSearchBoundary | null;
    after: PersonalSearchBoundary | null;
    gaps: Array<{ after: PersonalSearchBoundary; before: PersonalSearchBoundary }>;
    gaps_authoritative?: boolean;
  };
  truncated: boolean;
}

export interface PersonalSearchWindow {
  thread_id: string;
  read_epoch: string;
  messages: PersonalSearchMessage[];
  has_more: boolean;
}

export type PersonalSearchAnswerStatus =
  | "running"
  | "waiting_human"
  | "completed"
  | "failed"
  | "timed_out"
  | "cancelled";

export interface PersonalSearchAnswerProgress {
  phase: "planning" | "mapping" | "reducing";
  completed_batches: number;
  total_batches: number;
  processed_messages: number;
  total_messages: number;
  current_attempt: number;
  max_attempts: number;
  active_batches: number;
  pending_batches: number;
  retrying_batches: number;
  max_parallelism: number;
  cache_hits?: number;
  cache_misses?: number;
  conflict_count?: number;
}

export interface PersonalSearchAnswer {
  answer_id: string;
  work_item_id: string;
  status: PersonalSearchAnswerStatus;
  executor_type: string;
  agent_thread_id?: string;
  answer?: string;
  citations?: Array<{ ref: number; event_id: string }>;
  scope?: {
    intent: "lookup" | "aggregate" | "list";
    complete: boolean;
    total_count: number | null;
    included_count: number;
    omitted_count: number | null;
    incomplete_reason?: string;
    conflict_count?: number;
    spec_hash?: string;
    plan?: {
      operation: "count" | "list" | "status_summary";
      metric: { id: string; label: string };
      group_dimensions: Array<{ id: string; label: string }>;
    };
  };
  progress?: PersonalSearchAnswerProgress;
}

export interface PersonalExpandedSearchResult extends PersonalContextSearchResult {
  conversations: PersonalSearchConversation[];
  expansion: { returned_messages: number; max_messages: number };
  /** Client-only. Time spent parsing the search response, not sent by the server. */
  client_decode_ms?: number;
}

export interface PersonalSearchSource {
  event_id: string;
  content_hash: string;
  text: string;
  snapshot_id: string;
  item: InboxViewItem | null;
  attachment?: { part_index: number; content_hash?: string; filename?: string; media_type: string };
}

export interface PersonalContextSnapshotIndexEntry {
  thread_id: string;
  snapshot_id: string;
  purpose: string;
  allowed_uses: string[];
  created_at: string;
}

export interface PersonalContextDiffItem {
  candidate_id: string;
  resource_id: string;
  kind: string;
  section: string;
  content_hash?: string;
}

export interface PersonalContextDiff {
  from_snapshot_id: string;
  to_snapshot_id: string;
  added: PersonalContextDiffItem[];
  removed: PersonalContextDiffItem[];
  changed: Array<{ before: PersonalContextDiffItem; after: PersonalContextDiffItem }>;
  unchanged: PersonalContextDiffItem[];
}

export interface PersonalContextView {
  snapshot: PersonalContextSnapshot;
  bundle: PersonalContextBundle;
}

export interface IngestAttempt {
  id: string;
  status: "running" | "succeeded" | "failed";
  accepted_count: number;
  duplicate_count: number;
  quarantined_count: number;
  retryable_failure_count: number;
  started_at: string;
  finished_at?: string;
  error_code?: string;
}

export type ConnectorFieldWhen = DriverCatalogFieldWhen;

export interface ConnectorInstallConfirm {
  when: ConnectorFieldWhen;
  warning: string;
  ack: string;
}

export interface ConnectorFieldOption extends Omit<ConnectorCatalogFieldOption, "label"> {
  label: string;
}

export interface ConnectorField extends Omit<DriverCatalogField, "label" | "placeholder" | "description" | "group" | "options"> {
  label: string;
  required: boolean;
  placeholder?: string;
  description?: string;
  group?: string;
  options?: ConnectorFieldOption[];
}

export interface ConnectorPrerequisite {
  kind: "env" | "local_service";
  key: string;
  label: string;
  required: boolean;
  hint?: string;
  ready: boolean;
  phase?: "missing" | "signed_out" | "ready" | "outdated" | "wrong_target";
  required_version?: string;
  found_version?: string;
  visible_when?: ConnectorFieldWhen;
}

export interface ConnectorSetupStep {
  title: string;
  body?: string;
  command?: string;
  href?: string;
  visible_when?: ConnectorFieldWhen;
  when_service?: string;
  when_phase?: "missing" | "signed_out" | "ready" | "outdated";
}

export interface ConnectorImportFiles {
  accept: string;
  max_bytes?: number;
  title?: string;
  description?: string;
}

export interface CatalogDocRef {
  id: string;
  title: string;
  href: string;
  href_zh: string;
}

export interface ConnectorCatalogItem {
  connector_type: string;
  source?: string;
  title: string;
  description: string;
  credential_hint: string;
  sync_unavailable_hint?: string;
  installed: boolean;
  instance_count: number;
  setup_ready: boolean;
  singleton: boolean;
  account_support?: "none" | "single" | "multiple" | "unknown";
  identity_scope?: "none" | "installation" | "shared_cli" | "organization" | "unknown";
  form_version?: 2;
  fields: ConnectorField[];
  prerequisites: ConnectorPrerequisite[];
  setup_steps: ConnectorSetupStep[];
  install_confirm?: ConnectorInstallConfirm;
  import_files?: ConnectorImportFiles;
  unit_kinds?: RecipeUnitKindOption[];
  conversation_fields?: ConversationFieldOptionDefinition[];
  docs: CatalogDocRef[];
}

export interface EngineInstallationView {
  id: string;
  connector_type: string;
  status: "enabled" | "disabled" | "needs_attention";
  label: string;
  detail: string | null;
  settings?: Record<string, string | number | boolean | string[]>;
  syncable: boolean;
  can_reply: boolean;
  can_create: boolean;
  create_with_task?: boolean;
  can_pair?: boolean;
  channel?: string;
  channel_label?: string;
  source_mode?: "poll" | "webhook" | "hybrid";
  last_push_at?: string;
  last_checked_at?: string;
  last_attempt: IngestAttempt | null;
  /** Newest hard failure still in the retained attempt window. */
  last_hard_failure?: IngestAttempt | null;
  pairing_code?: string;
  sync?: SyncProgressView;
}

export interface SyncProgressView {
  discovered: number;
  seeded: number;
  unseeded: number;
  backfilling: number;
  media_pending: number;
  catalog_complete: boolean;
  /** A directory page is in hand. Absent means the walk is not running. */
  catalog_scanning?: boolean;
  bootstrap_pending: number;
  steady: number;
}

export interface CreatedConversation {
  thread_id: string;
  channel: string;
  channel_label: string;
  can_send: boolean;
  await_reply?: boolean;
  list_title?: ListTitleMode;
  title?: string | null;
  pinned?: boolean;
  opened_at?: string;
  draft_installation_id?: string;
  hold_while_working?: boolean;
}

export interface ConversationPrefView {
  thread_id: string;
  title: string | null;
  pinned: boolean;
  hidden: boolean;
  visibility_version: number;
  updated_at: string;
}

export interface ConnectorSyncView {
  installation_id: string;
  pages_attempted: number;
  streams_attempted: number;
  accepted_count: number;
  duplicate_count: number;
  quarantined_count: number;
  last_run_status: "completed" | "retryable_failure" | "lease_unavailable" | "idle";
  installation: EngineInstallationView;
}

export type SyncRunMode = "quick_start" | "continuous" | "archive";
export type SyncRunStatus =
  | "queued"
  | "running"
  | "paused"
  | "succeeded"
  | "failed"
  | "cancelled";

export interface SyncEtaRange {
  low_ms: number;
  high_ms: number;
}

export type SyncThrottleReason = "source_429" | "throttled" | "writer_wait";

export interface SyncReadinessView {
  remaining_streams: number;
  freshness_ms: number | null;
  freshness_source: "poll" | "push" | "none";
  accepted_count: number;
  throttle_reason: SyncThrottleReason | null;
  eta: SyncEtaRange | null;
}

export interface SyncRunView {
  id: string;
  org_id: string;
  installation_id: string;
  mode: SyncRunMode;
  status: SyncRunStatus;
  options: {
    max_pages?: number;
    stream_keys?: string[];
    archive_from?: string;
    archive_to?: string;
    run_window?: {
      start_hour: number;
      end_hour: number;
      timezone?: string;
    };
  };
  total_work: number;
  completed_work: number;
  failed_work: number;
  accepted_count: number;
  started_at?: string;
  finished_at?: string;
  last_error?: string;
  created_at: string;
  updated_at: string;
}

export interface LocalNetworkWatch {
  kind: "ok" | "proxy" | "blocked";
  proxy: string | null;
  hint: string | null;
}

export type PullPhase = "idle" | "pulling";
export type PullStreamPhase = "idle" | "pulling" | "catching_up" | "error";
export type PullStreamWork = "live" | "history" | "media";

export interface PullStreamStatus {
  stream_key: string;
  thread_id: string | null;
  label: string | null;
  phase: PullStreamPhase;
  work?: PullStreamWork | null;
  last_error: string | null;
}

export interface PullStatusView {
  interval_ms: number;
  last_tick_at: string | null;
  last_error: string | null;
  last_error_hint: string | null;
  network: LocalNetworkWatch;
  phase: PullPhase;
  catching_up_count: number;
  last_accepted_count: number;
  last_pages: number;
  streams: PullStreamStatus[];
}

export interface ProcessMemoryView {
  rss_bytes: number;
  heap_used_bytes: number;
}

export type PluginOrigin = "first_party" | "extra";
export type PluginTrust = "core" | "unsigned";
export type PluginInstallSource = "built_in" | "market" | "local";
export type PluginLoadStatus = "loaded" | "skipped" | "failed" | "uninstall_pending" | "update_pending";

export interface PluginInventoryItem {
  id: string;
  spec: string;
  package_name: string | null;
  version: string | null;
  display_name: string | null;
  origin: PluginOrigin;
  install_source: PluginInstallSource;
  previous_version: string | null;
  pending_version: string | null;
  pending_operation: "update" | "rollback" | null;
  trust: PluginTrust;
  status: PluginLoadStatus;
  path: string | null;
  drivers: string[];
  executors: string[];
  error: string | null;
}

export interface ConnectorMarketRelease {
  version: string;
  published_at: string;
  engines_regenic: string;
  compatible: boolean;
  integrity: string;
  driver_exports: string[];
  executor_exports: string[];
}

export interface ConnectorMarketItem {
  name: string;
  title: string;
  description: string;
  author?: string;
  homepage?: string;
  repository?: string;
  keywords: string[];
  versions: ConnectorMarketRelease[];
}

export interface ConnectorMarketView {
  configured: boolean;
  title: string | null;
  connectors: ConnectorMarketItem[];
}

export type ConnectorInstallPhase =
  | "checking"
  | "downloading"
  | "verifying"
  | "installing_dependencies"
  | "registering"
  | "staging_update"
  | "completed"
  | "failed";

export interface ConnectorInstallJob {
  id: string;
  package_name: string;
  version: string;
  operation?: "install" | "update";
  phase: ConnectorInstallPhase;
  installed: boolean;
  started_at: string;
  updated_at: string;
  result?: {
    package_name: string;
    version: string;
    installed: boolean;
    registered: boolean;
    pending_restart?: boolean;
    driver_types: string[];
    registered_driver_types: string[];
    executor_sources: string[];
    registered_executor_sources: string[];
    message: string | null;
  };
  error?: string;
}

export interface PersonalHeartbeatInstallationPulse {
  id: string;
  sync: SyncProgressView | null;
  last_attempt?: IngestAttempt | null;
  watermark_updated_at?: string;
  last_pull_at?: string;
}

export interface ConnectorTimingView {
  source: string;
  slot_wait_max_ms: number;
  subprocess_max_ms: number;
}

export interface ObservationPeak {
  max_ms: number;
  lane?: string;
  connection?: string;
  operation?: string;
}

export interface EngineObservation {
  connector_timing: ConnectorTimingView[];
  connection_wait?: ObservationPeak;
  exec?: ObservationPeak;
  wal_blocked?: ObservationPeak;
}

export interface PersonalHeartbeatView {
  kernel: "running" | "stopped";
  org_id: string;
  inbox_count: number;
  inbox_hidden_count: number;
  inbox_digest: string;
  memory: ProcessMemoryView;
  pressure: {
    level: "ok" | "elevated" | "critical";
    interactive_ready: boolean;
    throttle_history: boolean;
    throttle_media: boolean;
    event_loop_lag_ms?: number;
  };
  reachability: "live" | "degraded" | "offline";
  pull: Pick<
    PullStatusView,
    | "phase"
    | "catching_up_count"
    | "last_tick_at"
    | "last_accepted_count"
    | "streams"
  >;
  installations: PersonalHeartbeatInstallationPulse[];
  observation?: EngineObservation;
}

export interface PersonalEngineView {
  kernel: "running" | "stopped";
  org_id: string;
  database_path: string | null;
  inbox_count: number;
  inbox_hidden_count: number;
  inbox_digest?: string;
  memory?: ProcessMemoryView;
  pressure?: PersonalHeartbeatView["pressure"];
  pull?: PullStatusView;
  installations: EngineInstallationView[];
  sync_runs?: SyncRunView[];
  sync_readiness?: SyncReadinessView;
  catalog: ConnectorCatalogItem[];
  executor_installations: EngineExecutorView[];
  executor_catalog: ExecutorKindCatalogItem[];
  plugins?: PluginInventoryItem[];
  plugin_dir?: string | null;
  observation?: EngineObservation;
  workspace?: { automations: "running" | "paused" };
}

export interface StoreView {
  events: number;
  conversations: number;
  work_items: number;
  blobs: number;
  context_artifacts: number;
  context_snapshots: number;
  context_snapshot_index: number;
  context_bundles: number;
  context_checkpoints: number;
  recipes: number;
  connectors: number;
  executors: number;
}

export interface StoreClearView {
  cleared: {
    events: number;
    conversations: number;
    work_items: number;
    blobs: number;
    context_artifacts: number;
    context_snapshots: number;
    context_snapshot_index: number;
    context_bundles: number;
    context_checkpoints: number;
  };
  kept: {
    recipes: number;
    connectors: number;
    executors: number;
  };
}

export type EngineChipState = "running" | "syncing" | "degraded" | "error" | "stopped";

export interface ReplyAttachmentInput {
  filename: string;
  media_type: string;
  data_base64: string;
}

export interface ReplyView {
  accepted: true;
  source: string;
  thread_id: string;
  rpc_id?: string;
  client_request_id?: string;
  item: InboxViewItem;
}

export type ForwardMode = "messages" | "transcript";

export interface ForwardView {
  accepted: true;
  source_thread_id: string;
  target_thread_id: string;
  created: boolean;
  item: InboxViewItem;
  truncated?: boolean;
}

export interface ConnectorImportView {
  file_hash: string;
  accepted_count: number;
  duplicate_count: number;
  invalid_line_count: number;
  errors: Array<{ line?: number; code?: string; message: string }>;
}
