import type { PluginLocaleTable, CopyRef } from "./copy";
import type { PromptAnswer, ThreadPrompt } from "./attention";
import type { ConversationThread } from "./driver";
import type { ContentPart, JsonValue } from "./ingest";
import type { MessageKind, MessageTurn, RunUsage } from "./message";

/** Plan 9 con vs rx; CTSS foreground vs absentee. */
export type AttachMode = "interactive" | "absentee";

/** Conversation face for absentee wait. Usage belongs on the run result. */
export interface Transcript {
  kind: MessageKind;
  text?: string;
  activity?: string;
  turn?: MessageTurn;
}

/**
 * Real executor progress. A poll, a synthetic heartbeat, or a fresh
 * observation time is not progress. Absent when the executor cannot say.
 */
export interface WorkProgress {
  /** Time of the latest real executor event. */
  last_progress_at?: string;
  /** Tool currently in flight. */
  current_tool?: string;
  /** When that tool call started. */
  tool_started_at?: string;
  /** False when the process that owned the run is gone. */
  owner_alive?: boolean;
}

/**
 * wait(2) / sd_notify.
 * The words in a bubble are not exit. Public DSH notify is turn/end, or a
 * dead session. An open turn or working bit stays running. Humans dismiss
 * a job; they do not fake exited.
 */
export type WaitStatus =
  | { state: "running"; transcript?: Transcript }
  | {
      state: "waiting_human";
      prompts: ThreadPrompt[];
      transcript?: Transcript;
    }
  | {
      state: "exited";
      ok: boolean;
      result?: ResultEnvelope;
      transcript?: Transcript;
    };

/** Sysout locator. Not a Session; absentee inferiors stay out of the inbox. */
export interface InferiorRef {
  external_run_id: string;
  sysout_id?: string;
}

export type WorkRunStatus =
  | "running"
  | "waiting_human"
  | "completed"
  | "failed"
  | "cancelled";

export type ResultKind = "message" | "quiet" | "empty" | "error" | "truncated";

interface ResultFields {
  /**
   * Executor text for this outcome. The kind decides what it means.
   * Read it through `answerSummary`, `failureReason`, or `resultText`.
   */
  summary: string;
  content?: ContentPart[];
  evidence_event_ids?: string[];
  /** Reported by the executor. Regenic does not price a run that omits this. */
  usage?: RunUsage;
}

/** One outcome. The face is the kind. Only a message summary is an answer. */
export type ResultEnvelope =
  | (ResultFields & {
      kind: Exclude<ResultKind, "error">;
      /** Native end reason, such as why an answer was cut short. */
      reason?: string;
    })
  | (ResultFields & {
      kind: "error";
      /** Native end reason. The failure face shows this text. */
      reason: string;
    });

const RESULT_KINDS = new Set<ResultKind>(["message", "quiet", "empty", "error", "truncated"]);

export function resultKindOf(value: unknown): ResultKind | undefined {
  return typeof value === "string" && RESULT_KINDS.has(value as ResultKind) ? value as ResultKind : undefined;
}

/**
 * Bring a reported or stored result to the current contract.
 * An executor built against an older contract, and a row written before kinds
 * existed, may omit the kind. A failed run has no answer.
 * A result that already fits is returned unchanged, so normalizing is idempotent
 * and leaves completed results byte-for-byte equal.
 */
export function normalizeResult(
  value: unknown,
  status?: WorkRunStatus,
): ResultEnvelope | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const summary = typeof record.summary === "string" ? record.summary : undefined;
  const reason = typeof record.reason === "string" && record.reason.trim() ? record.reason : undefined;
  const declared = resultKindOf(record.kind);
  const answerless = status === "failed" && (declared === undefined || declared === "message" || declared === "empty");
  const kind: ResultKind = answerless ? "error" : declared ?? (summary?.trim() ? "message" : "empty");
  if (kind !== "error") {
    if (declared === kind && summary !== undefined) return value as ResultEnvelope;
    return { ...record, summary: summary ?? "", kind } as ResultEnvelope;
  }
  if (declared === "error" && summary !== undefined && reason) return value as ResultEnvelope;
  const text = reason ?? (summary?.trim() ? summary : undefined) ?? "failed";
  return { ...record, summary: summary?.trim() ? summary : text, kind, reason: text } as ResultEnvelope;
}

/** Text that may be shown or delivered as an answer. */
export function answerSummary(result: Pick<ResultEnvelope, "summary" | "kind"> | undefined): string | undefined {
  if (result?.kind && result.kind !== "message") return undefined;
  return trimmedText(result?.summary);
}

/** Why the run failed. Absent unless the outcome is an error. */
export function failureReason(result: ResultEnvelope | undefined): string | undefined {
  if (result?.kind !== "error") return undefined;
  return trimmedText(result.reason) ?? trimmedText(result.summary);
}

/**
 * The executor's raw outcome text, for the reply protocol and for records.
 * Not a face: use `answerSummary` or `failureReason` to show it.
 */
export function resultText(result: Pick<ResultEnvelope, "summary"> | undefined): string | undefined {
  return trimmedText(result?.summary);
}

function trimmedText(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

/** What a person sees for a run's outcome. Error text is never the answer. */
export interface RunResultFace {
  kind?: ResultKind;
  /** Outcome text other than a failure; the reply protocol may still apply. */
  text?: string;
  failure_reason?: string;
}

export function runResultFace(run: Pick<WorkRun, "status" | "result">): RunResultFace {
  const result = normalizeResult(run.result, run.status);
  if (!result) return {};
  const failure = failureReason(result);
  if (failure) return { kind: result.kind, failure_reason: failure };
  const text = resultText(result);
  return { kind: result.kind, ...(text ? { text } : {}) };
}

/**
 * Opaque notes for this run. The kernel stores them and returns them on the
 * next status call. It does not interpret the keys or publish them.
 */
export type RunCheckpoint = Record<string, JsonValue>;

export interface WorkRun {
  id: string;
  org_id: string;
  work_item_id: string;
  /** Persisted row version; omitted only by pre-migration callers and fixtures. */
  version?: number;
  recipe_id: string;
  executor_type: string;
  /** Frozen configuration used for this attempt; absent only for historical runs. */
  executor_config?: Record<string, JsonValue>;
  /** Whether conversation history was included; absent only for historical runs. */
  include_context?: boolean;
  external_run_id?: string;
  agent_thread_id?: string;
  status: WorkRunStatus;
  start_state?: "pending" | "submitted" | "uncertain";
  result?: ResultEnvelope;
  /** Latest unresolved structured prompts reported by this execution. */
  prompts?: ThreadPrompt[];
  /**
   * How many times each prompt body has already been closed on this run.
   * The next time that body is asked, its question id uses this count.
   */
  question_epochs?: Record<string, number>;
  /** Executor notes for this attempt. Absent until the executor writes them. */
  checkpoint?: RunCheckpoint;
  /** Frozen before external start; absent only for historical runs. */
  write_back_required?: boolean;
  write_back_target?: WorkWriteBackTarget;
  trigger_kind?: "push" | "pull" | "manual";
  /** Kernel-owned completion policy frozen at reservation; absent for legacy attempts. */
  completion_policy_version?: 1;
  /** Frozen rule preference; completion and visibility remain separate decisions. */
  hide_on_success?: boolean;
  /**
   * Whether this attempt was given the QUIET / REPLY / HOLD protocol.
   * Absent on historical runs, which always received it.
   */
  reply_protocol?: boolean;
  /**
   * Why this run was opened. Absent only on runs started before the column
   * existed; those keep their historical reply_protocol behavior.
   */
  run_mode?: ExecutorRunMode;
  created_at: string;
  updated_at: string;
}

export interface WorkWriteBackTarget {
  installation_id: string;
  source: string;
  target: string;
}

export interface ExecutorCapabilities {
  start: boolean;
  resume: boolean;
  status: boolean;
  prompts?: boolean;
  /** Foreground chat. Omitted means the executor can run interactive work. */
  interactive?: boolean;
  /** Accept more input while a run is still going. */
  steer?: boolean;
  /** Stop the remote execution. The cancel method is the source of truth. */
  cancel?: boolean;
  /** Reuse the previous agent session on the next run of the same chain. */
  continue?: boolean;
  /** Accept caller MCP servers for this run. */
  mcp?: boolean;
  /** Call client tools declared on the run and wait for the caller to return a result. */
  client_tools?: boolean;
  /**
   * Same-machine absentee agents can read a workspace file. The kernel may
   * pack a longer background and let the executor point at it instead of
   * stuffing the whole thread into stdin.
   */
  local_workspace?: boolean;
  /**
   * The inferior can notify instead of the kernel polling status.
   * After start, the kernel subscribes via ChannelDriver.waitThread.
   */
  wait?: boolean;
  /**
   * The protocol proves which request a final output belongs to.
   * Explicit false means a stored request id stays unresolved.
   * Omitted means this executor still finishes the previous way.
   * Message text is not that proof.
   */
  output_proven?: boolean;
}

/** Capabilities an application can branch on. Read from the mounted executor. */
export interface PublicExecutorCapabilities {
  interactive: boolean;
  steer: boolean;
  cancel: boolean;
  prompts: boolean;
  continue: boolean;
  mcp: boolean;
  client_tools: boolean;
  /** Kernel creates an isolated git worktree for this executor's runs. */
  worktree: boolean;
}

export function projectExecutorCapabilities(
  executor: {
    capabilities(): ExecutorCapabilities;
    cancel?: unknown;
  },
  options?: { prompts?: boolean },
): PublicExecutorCapabilities {
  const declared = executor.capabilities();
  return {
    interactive: declared.start === true && declared.interactive !== false,
    steer: declared.steer === true,
    cancel: typeof executor.cancel === "function",
    prompts: options?.prompts ?? declared.prompts === true,
    continue: declared.continue === true,
    mcp: declared.mcp === true,
    client_tools: declared.client_tools === true,
    worktree: false,
  };
}

/**
 * Executor-specific invoke schema. The shared task instruction is configured
 * separately and is not declared as a catalog field.
 */
export interface ExecutorCatalogField {
  key: string;
  label: CopyRef;
  required?: boolean;
  placeholder?: CopyRef;
  default?: string;
  hint?: CopyRef;
  kind?: "text" | "textarea" | "select";
  options?: Array<{ value: string; label: CopyRef }>;
}

export interface ExecutorCatalogEntry {
  executor_type: string;
  label: CopyRef;
  description?: CopyRef;
  /** Section title above invoke fields. Desktop falls back to its own copy. */
  params_label?: CopyRef;
  source?: string;
  attach?: AttachMode;
  /** Host-owned local binding, also used to pin spawnSysout. */
  installation_id?: string;
  kind?: "local_connector" | "http";
  /** This executor is an Agent. Connectors are not executors. */
  agent?: boolean;
  fields: ExecutorCatalogField[];
  /** Resolved from the mounted executor, not from a static name. */
  capabilities?: PublicExecutorCapabilities;
}

export interface ExecutorContext {
  org_id: string;
  /** Optional operation deadline or cancellation signal supplied by a lifecycle worker. */
  signal?: AbortSignal;
  /**
   * Host-owned pinned connector installation for a local executor, not recipe
   * configuration. Absent for unpinned and HTTP executors. Direct runtimes must
   * require it and verify that an existing run belongs to this org/installation.
   */
  readonly installation_id?: string;
  env: NodeJS.ProcessEnv;
  /** Absentee sysout. Not a Session. */
  spawnSysout(options?: {
    cwd?: string;
    mcp_servers?: Record<string, WorkMcpServer>;
    /** First task for connectors that open a session only with text. */
    text?: string;
  }): Promise<ConversationThread>;
  writeStdin(
    thread: ConversationThread,
    text: string,
    options?: { idempotency_key?: string },
  ): Promise<void>;
  listPrompts(thread: ConversationThread): Promise<ThreadPrompt[]>;
  promptSnapshot?(thread: ConversationThread): Promise<readonly ThreadPrompt[] | { questions_empty: true } | undefined>;
  /**
   * Answer a structured prompt owned by the spawned agent thread. Executors
   * call this from resume; orchestration must not know the connector protocol.
   */
  answerPrompt?(
    thread: ConversationThread,
    answer: PromptAnswer,
  ): Promise<{ accepted: boolean }>;
  readTranscript(sysoutId: string): Promise<Transcript | null>;
  /**
   * Whether spawnSysout honors `mcp_servers`, i.e. the spawned agent can call
   * the context tools itself. Absent means no.
   */
  sysoutSupportsMcp?(): Promise<boolean>;
  /** Whether the connector starts the run from `spawnSysout({ text })`. */
  sysoutCreateWithTask?(): Promise<boolean>;
  /** Write files the local agent can read from cwd. Same machine only. */
  writeWorkFiles?(
    files: Record<string, string>,
    options?: { work_item_id?: string },
  ): Promise<{ cwd: string }>;
}

export interface WorkConversationEvidence {
  current?: string;
  current_line?: string;
  background?: string;
  omitted?: boolean;
  /** Earlier runs on this work item, newest first (formatWorkRunHistory). */
  history?: string;
  /** Where the task came from, so a self-serving agent can read around it. */
  task?: WorkTaskRef;
  /** Context tools a local agent may call during this run. */
  access?: WorkContextAccess;
  /** The caller sends its own context, so no source chat is staged. */
  own_context?: boolean;
}

export interface WorkTaskRef {
  thread_id: string;
  event_id?: string;
  title?: string;
  channel?: string;
}

/** HTTP MCP server config, as Cursor, Claude Code and DSH accept it. */
export interface WorkMcpServer {
  url: string;
  headers?: Record<string, string>;
}

export interface WorkContextAccess {
  /** Streamable HTTP MCP endpoint on this machine. */
  url: string;
  run_id: string;
  /** Bearer valid only while this run is running or waiting on a human. */
  run_token: string;
  /**
   * Read-only key for agents whose MCP config outlives one run (DSH profile).
   * Every call made with it must name an active run_id.
   */
  agent_key?: string;
}

export const WORK_CONTEXT_MCP_SERVER = "regenic-context";
/**
 * Non-MCP method on the context endpoint. With the agent key it returns
 * `{ agent_connected_at }`: when an agent holding that key last listed tools.
 */
export const WORK_CONTEXT_AGENT_STATUS_METHOD = "regenic/agent_status";

export function workContextMcpServers(
  access: WorkContextAccess,
): Record<string, WorkMcpServer> {
  return {
    [WORK_CONTEXT_MCP_SERVER]: {
      url: access.url,
      headers: { Authorization: `Bearer ${access.run_token}` },
    },
  };
}

/**
 * The column change that opened this run. Delivered to the executor for this
 * run only. Inbox, directory, context retrieval and MCP do not receive it.
 */
export interface ExecutorAttributeChange {
  event_id: string;
  ordinal: number;
  changed_keys: string[];
  before: Record<string, string> | null;
  after: Record<string, string> | null;
}

/** Fields an executor may read. A full WorkItem remains assignable. */
export interface ExecutorWorkRef {
  id: string;
  thread_id: string;
  record_class: string;
  thread_facet: string;
}

/** Fields an executor may read. A full Recipe remains assignable. */
export interface ExecutorRecipeRef {
  id: string;
  executor_config: Record<string, JsonValue>;
}

/**
 * Why the kernel opened this run. Executors receive a fully composed task and
 * must not add policy based on this value.
 */
export type ExecutorRunMode = "unattended" | "interactive";

export interface ExecutorStartInput {
  /** Durable kernel run identity, allocated before any external side effect. */
  run_id?: string;
  mode: ExecutorRunMode;
  work_item: ExecutorWorkRef;
  recipe: ExecutorRecipeRef;
  /** Final task instruction, including any policy selected by the kernel. */
  task_instruction?: string;
  evidence_text: string;
  /** Set when this run was opened by a conversation-column change. */
  attribute_change?: ExecutorAttributeChange;
  conversation?: WorkConversationEvidence;
  /**
   * Previous agent session on this chain. Present only when the executor
   * declared continue and the caller asked to reuse it.
   */
  continue_thread_id?: string;
}

export function taskInstructionOf(
  config: Record<string, JsonValue> | undefined,
): string | undefined {
  for (const key of ["prompt", "instruction"]) {
    const value = config?.[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

export interface ExecutorResumeInput {
  run: WorkRun;
  work_item: ExecutorWorkRef;
  recipe: ExecutorRecipeRef;
  answer?: PromptAnswer;
  /** More text for a run that is still going. Absent on an answer. */
  input?: string;
}

export interface ExecutorRunHandle {
  external_run_id: string;
  agent_thread_id?: string;
  status: WorkRunStatus;
  result?: ResultEnvelope;
  checkpoint?: RunCheckpoint;
  /** Complete snapshot when present. Omission leaves the last observation intact. */
  prompts?: ThreadPrompt[];
  /** Observed questions that do not replace other pending questions. */
  prompt_updates?: ThreadPrompt[];
  transcript?: Transcript;
  /** Latest real progress. The kernel watchdog reads this; it does not invent it. */
  progress?: WorkProgress;
  /**
   * This observation is the proven final output of the stored request.
   * Absent means the kernel must not treat session text or a session-level
   * exit as that request's result.
   */
  output_proven?: true;
  /**
   * This observation closed the stored request.
   * The body may be delivered only when `output_proven` is also set.
   * A verified failure, cancel, or quiet end sets this without `output_proven`.
   * A session-level exit leaves this absent.
   */
  request_closed?: true;
}

export function handleFromWait(
  wait: WaitStatus,
  ref: InferiorRef,
): ExecutorRunHandle {
  const transcript = wait.transcript;
  if (wait.state === "waiting_human") {
    return {
      external_run_id: ref.external_run_id,
      agent_thread_id: ref.sysout_id,
      status: "waiting_human",
      prompts: wait.prompts,
      transcript,
    };
  }
  if (wait.state === "exited") {
    const status = wait.ok ? "completed" : "failed";
    return {
      external_run_id: ref.external_run_id,
      agent_thread_id: ref.sysout_id,
      status,
      result: normalizeResult(wait.result, status),
      transcript,
    };
  }
  return {
    external_run_id: ref.external_run_id,
    agent_thread_id: ref.sysout_id,
    status: "running",
    transcript,
  };
}

/** Optional machine-readable start failure. Never infer account health from task output. */
export type AgentStartFailure =
  | { kind: "credentials" | "configuration" | "transient" }
  | { kind: "throttled"; retry_after_ms?: number };

export class AgentStartError extends Error {
  constructor(message: string, readonly agent_start_failure: AgentStartFailure) {
    super(message);
    this.name = "AgentStartError";
  }
}

export interface TaskExecutor {
  readonly executor_type: string;
  locales?(): readonly PluginLocaleTable[];
  capabilities(): ExecutorCapabilities;
  catalog(): ExecutorCatalogEntry;
  start(
    input: ExecutorStartInput,
    ctx: ExecutorContext,
  ): Promise<ExecutorRunHandle>;
  resume(
    input: ExecutorResumeInput,
    ctx: ExecutorContext,
  ): Promise<ExecutorRunHandle>;
  status(run: WorkRun, ctx: ExecutorContext): Promise<ExecutorRunHandle>;
  cancel?(run: WorkRun, ctx: ExecutorContext): Promise<ExecutorRunHandle | void>;
  /** Whether the agent can look up chat context itself (Mode 1) when a recipe includes context. */
  contextSelfServe?(ctx: ExecutorContext): Promise<boolean>;
}

/**
 * Public absentee wait. Speech is still not exit; DSH turn/end (or a gone
 * session) is notify. An open turn stays running even after an assistant face.
 */
export function waitFromAbsentee(input: {
  prompts: ThreadPrompt[];
  transcript: Transcript | null;
  alive?: boolean;
}): WaitStatus {
  const transcript = input.transcript ?? undefined;
  if (input.prompts.length > 0) {
    return {
      state: "waiting_human",
      prompts: input.prompts,
      transcript,
    };
  }
  if (transcript?.activity === "working" || transcript?.turn?.state === "open") {
    return { state: "running", transcript };
  }
  if (input.alive === false) {
    if (transcript?.turn?.state === "ended") {
      return exitedFromTranscript(transcript, transcript.turn.ok !== false);
    }
    return exitedFromTranscript(transcript, false);
  }
  if (transcript?.activity === "awaiting_user") {
    return {
      state: "waiting_human",
      prompts: [],
      transcript,
    };
  }
  if (transcript?.turn?.state === "ended") {
    return exitedFromTranscript(transcript, transcript.turn.ok !== false);
  }
  return { state: "running", transcript };
}

function exitedFromTranscript(
  transcript: Transcript | undefined,
  ok: boolean,
): WaitStatus {
  const text = transcript?.text?.trim() ?? "";
  if (!ok) {
    // Only the assistant's own words explain a failure. A user prompt or a
    // status line is not that explanation; the turn reason is.
    const spoken = transcript?.kind === "assistant" ? text : "";
    const reason = spoken || transcript?.turn?.reason?.trim() || "";
    return {
      state: "exited",
      ok: false,
      ...(reason ? { result: { summary: reason, kind: "error", reason } } : {}),
      transcript,
    };
  }
  // The prompt the user sent is never the answer to it.
  const answer = transcript?.kind === "user" ? "" : text;
  return {
    state: "exited",
    ok: true,
    ...(answer ? { result: { summary: answer, kind: "message" } } : {}),
    transcript,
  };
}

export const WORK_EVIDENCE_OMITTED = "[Earlier messages omitted]";
export const WORK_EVIDENCE_GAP = "[Messages omitted]";
export const WORK_EVIDENCE_AFTER_CURRENT = "[Sent after the current message]";
export const WORK_CONVERSATION_FILENAME = "conversation.md";
export const WORK_AGENTS_FILENAME = "AGENTS.md";
export const WORK_AGENTS_INLINE_LIMIT = 4_000;
export const WORK_EVIDENCE_BACKGROUND_OPEN = "<background>";
export const WORK_EVIDENCE_BACKGROUND_CLOSE = "</background>";
export const WORK_EVIDENCE_CURRENT_OPEN = "<current>";
export const WORK_EVIDENCE_CURRENT_CLOSE = "</current>";
export const WORK_EVIDENCE_SPLIT_HINT =
  "Treat <background> as established context. Act on <current>.";
export const WORK_WORKSPACE_PULL_HINT =
  "Review the conversation in this workspace and work from it.";

/** First line when Regenic should send the chat message that follows. */
export const WORK_REPLY_SEND = "REPLY";
/** First line when nothing should be sent. */
export const WORK_REPLY_QUIET = "QUIET";
/** Older name for QUIET. */
export const WORK_REPLY_SILENCE = "NO_REPLY";
/** First line when the operator must decide and nothing should be sent. */
export const WORK_REPLY_HOLD = "HOLD";
/** Line that starts evidence for the run. Everything after it stays unsent. */
export const WORK_REPLY_NOTE = "NOTE";

/**
 * Standing rules for every agent run. Regenic cannot answer a question or
 * approve a tool, and it is the only sender back to the source chat.
 */
export const WORK_UNATTENDED_RULES = [
  "## Unattended",
  "",
  "This run finishes by itself. Do not ask the operator a question, request confirmation, or pause for approval. Do not send chat messages yourself or ask for permission to send. Regenic is the only sender.",
  "The first line is exactly one of QUIET, REPLY, or HOLD.",
  "On the next lines, write only what the person in the source chat should read, in their language, as if speaking to them. That is not a status report to the operator.",
  "A line that is exactly NOTE starts the evidence for this run. NOTE is never sent.",
  "",
  "QUIET",
  "Send nothing. Use this when the check is already done, the message needs no reply, the same reminder was already sent, or there is nothing new and the task did not ask for a report.",
  "",
  "REPLY",
  "Send the message. Use this to answer their question, remind them, or deliver a report the task asked for. A requested digest is still a message when nothing changed.",
  "",
  "HOLD",
  "Send nothing and leave this run for the operator. Use this only when a person must choose, such as money, approval, or two real options. Do not guess.",
  "If an earlier run already sent the same reminder and nothing material changed, answer QUIET.",
].join("\n");

export function withUnattendedReplyRules(instruction: string | undefined): string {
  const body = instruction?.trim() ?? "";
  return body ? `${body}\n\n${WORK_UNATTENDED_RULES}` : WORK_UNATTENDED_RULES;
}

export type WorkOutboundReply =
  | { kind: "send"; text: string }
  | { kind: "silent" }
  | { kind: "hold" }
  | { kind: "unmarked"; text: string };

const NOTE_LINE = /(?:^|\r?\n)NOTE[ \t]*(?:\r?\n|$)/;
const PROTOCOL_LINE = /^(QUIET|NO_REPLY|REPLY|HOLD)(?:[ \t]+(.*))?$/;

/** Chat text before a NOTE line. The note itself is never delivered. */
export function workChatMessage(body: string): string {
  const match = NOTE_LINE.exec(body);
  return (match ? body.slice(0, match.index) : body).trim();
}

function splitUnattendedAnswer(summary: string | undefined): {
  token: string | null;
  message: string;
  note: string;
} {
  const text = summary?.trim() ?? "";
  if (!text) return { token: null, message: "", note: "" };
  const breakAt = text.search(/\r?\n/);
  const first = (breakAt === -1 ? text : text.slice(0, breakAt)).trim();
  const rest = breakAt === -1 ? "" : text.slice(breakAt).replace(/^\r?\n/, "");
  const token = PROTOCOL_LINE.exec(first);
  const inline = token?.[2]?.trim() ?? "";
  const body = token ? [inline, rest].filter(Boolean).join("\n") : text;
  const noteAt = NOTE_LINE.exec(body);
  return {
    token: token?.[1] ?? null,
    message: (noteAt ? body.slice(0, noteAt.index) : body).trim(),
    note: noteAt ? body.slice(noteAt.index + noteAt[0].length).trim() : "",
  };
}

/** How a finished answer should be delivered. Unmarked text keeps the old whole-answer send. */
export function workOutboundReply(
  summary: string | undefined,
  options?: { protocol?: boolean },
): WorkOutboundReply {
  if (options?.protocol === false) {
    const text = summary?.trim() ?? "";
    return text ? { kind: "unmarked", text } : { kind: "silent" };
  }
  const parsed = splitUnattendedAnswer(summary);
  if (parsed.token === WORK_REPLY_QUIET || parsed.token === WORK_REPLY_SILENCE) {
    return { kind: "silent" };
  }
  if (parsed.token === WORK_REPLY_HOLD) {
    return { kind: "hold" };
  }
  if (parsed.token === WORK_REPLY_SEND) {
    return parsed.message ? { kind: "send", text: parsed.message } : { kind: "silent" };
  }
  // A note with no chat text is evidence, not a message. An ordinary answer is unchanged.
  if (parsed.note && !parsed.message) return { kind: "silent" };
  return { kind: "unmarked", text: parsed.message };
}

export function wrapEvidenceSection(
  tagOpen: string,
  tagClose: string,
  body: string,
): string {
  return `${tagOpen}\n${body}\n${tagClose}`;
}

export function composeWorkspaceTaskEvidence(input: {
  current_line?: string;
}): string {
  const current = input.current_line?.trim();
  if (!current) {
    return WORK_WORKSPACE_PULL_HINT;
  }
  return wrapEvidenceSection(
    WORK_EVIDENCE_CURRENT_OPEN,
    WORK_EVIDENCE_CURRENT_CLOSE,
    current,
  );
}

/** @deprecated Use composeWorkspaceTaskEvidence. */
export function composeWorkspacePointerEvidence(input: {
  current_line?: string;
  omitted?: boolean;
}): string {
  void input.omitted;
  return composeWorkspaceTaskEvidence(input);
}

export const WORK_HISTORY_FILENAME = "history.md";

/** How a self-serving agent reaches the context tools for this run. */
export interface WorkSelfServe {
  /** Set when the agent's key spans runs: every tool call must pass it. */
  run_id?: string;
}

export function composeWorkspaceInstructionFiles(input: {
  background?: string;
  omitted?: boolean;
  history?: string;
  task?: WorkTaskRef;
  /** The agent can call the context tools; nothing from the chat is pushed. */
  self_serve?: WorkSelfServe;
}): Record<string, string> {
  const history = input.history?.trim() ?? "";
  const historyLine = history
    ? `Earlier runs on this work item and their results are in ${WORK_HISTORY_FILENAME}. Do not redo finished work.`
    : "";
  if (input.self_serve && input.task) {
    const files: Record<string, string> = {
      [WORK_AGENTS_FILENAME]: selfServeAgents(input.task, input.self_serve, historyLine),
    };
    if (history) files[WORK_HISTORY_FILENAME] = history;
    return files;
  }
  const background = input.background?.trim() ?? "";
  const omitted =
    input.omitted && !background.startsWith(WORK_EVIDENCE_OMITTED)
      ? `${WORK_EVIDENCE_OMITTED}\n\n`
      : "";
  const inline = Boolean(background) && background.length <= WORK_AGENTS_INLINE_LIMIT;
  const agents = [
    "This session handles one work item from a source chat.",
    "The user message is the task. Prior turns are established background.",
    !background
      ? ""
      : inline
        ? "Prior turns follow. Use them as context. Do not restate them."
        : `Prior turns are in ${WORK_CONVERSATION_FILENAME}. Read that file only if you need background. Do not restate it.`,
    background && input.omitted
      ? "Older messages in this chat were left out. Do not assume anything that depends on them."
      : "",
    historyLine,
    inline && background ? `\n## Prior turns\n\n${omitted}${background}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  const files: Record<string, string> = { [WORK_AGENTS_FILENAME]: agents };
  if (background && !inline) {
    files[WORK_CONVERSATION_FILENAME] = `${omitted}${background}`.trim();
  }
  if (history) files[WORK_HISTORY_FILENAME] = history;
  return files;
}

function selfServeAgents(
  task: WorkTaskRef,
  selfServe: WorkSelfServe,
  historyLine: string,
): string {
  const where = [task.channel, task.title]
    .map((part) => part?.trim())
    .filter(Boolean)
    .join(" · ");
  const ids = [
    `thread_id: ${task.thread_id}`,
    task.event_id ? `current event_id: ${task.event_id}` : "",
    selfServe.run_id ? `run_id: ${selfServe.run_id}` : "",
  ]
    .filter(Boolean)
    .join(", ");
  const tool = (name: string) => `${WORK_CONTEXT_MCP_SERVER} ${name}`;
  return [
    "This session handles one work item from a source chat.",
    "The user message is the task. Only the current message is included; the rest of the chat is not.",
    `Source: ${where ? `${where} (${ids})` : ids}.`,
    "",
    "## Before you act",
    "",
    `1. Read the chat with ${tool("read_task_conversation")}. It returns the messages around the current one, including what it replies to.`,
    `2. If the task depends on something earlier, page back with ${tool("read_conversation_window")} using the returned boundary and read_epoch.`,
    `3. Use ${tool("search_conversations")} only when the task needs other chats (for example the same customer's earlier orders). Pass newest or oldest when the task needs the latest or earliest message that shares the query words; those sorts miss a paraphrase. Pass relevance when the wording may differ. Pass a source, person, conversation, or time window in filters when one is given. Each call is one page; if has_more is true, continue with the returned next_cursor before concluding. newest and oldest can keep paging until exhausted. relevance stops at the top 100. Hits may be about someone else; check before you rely on them.`,
    "Attachments include a file_url. Fetch it with the same Authorization bearer as these tools. The response is the original file; parse it yourself.",
    selfServe.run_id
      ? `\nPass run_id "${selfServe.run_id}" on every ${WORK_CONTEXT_MCP_SERVER} call.`
      : "",
    "Do not restate the chat. Do not guess facts the chat would tell you; read it.",
    historyLine,
  ]
    .filter((line, index, lines) => line || lines[index - 1])
    .join("\n")
    .trim();
}

export async function stageConversationWorkspace(
  ctx: ExecutorContext,
  conversation: WorkConversationEvidence | undefined,
  workItemId?: string,
  options?: { self_serve?: WorkSelfServe },
): Promise<{ cwd: string } | undefined> {
  if (!ctx.writeWorkFiles || !conversation) {
    return undefined;
  }
  const selfServe = options?.self_serve && conversation.task && !conversation.own_context
    ? options.self_serve
    : undefined;
  const background = conversation.background?.trim();
  const history = conversation.history?.trim();
  if (!selfServe && !background && !history) {
    return undefined;
  }
  return ctx.writeWorkFiles(
    composeWorkspaceInstructionFiles({
      background: selfServe ? undefined : background,
      omitted: conversation.omitted,
      history,
      task: conversation.task,
      self_serve: selfServe,
    }),
    workItemId ? { work_item_id: workItemId } : undefined,
  );
}

/**
 * Plugin policy for {@link prepareLocalAgentStart}. Omit it and the helper
 * asks the context whether this session can call the context tools, then
 * attaches those tools on spawn. A plugin that connects the tools itself
 * passes `self_serve` and does not get a second MCP attachment.
 */
export interface LocalAgentStartOptions {
  /** When false, keep `input.evidence_text` and do not stage a workspace. */
  local?: boolean;
  /**
   * The plugin already decided whether the agent reads context itself.
   * `true` stages only the task. It does not attach MCP on spawn.
   */
  self_serve?: boolean;
  /** Identifiers written into the self-serve task file, such as `run_id`. */
  self_serve_fields?: WorkSelfServe;
}

/**
 * Stages the workspace for a local agent spawned through spawnSysout. When the
 * agent can call the context tools itself, only the task is staged and the
 * tools ride along on the spawn; otherwise the chat is pushed as files.
 * Column-change evidence is applied here, after a workspace replaces the
 * original evidence. Executors pass policy; they do not format that evidence.
 */
export async function prepareLocalAgentStart(
  input: ExecutorStartInput,
  ctx: ExecutorContext,
  options?: LocalAgentStartOptions,
): Promise<{
  spawn: { cwd?: string; mcp_servers?: Record<string, WorkMcpServer> };
  evidence_text: string;
  self_serve: boolean;
}> {
  const conversation = input.conversation;
  const local = options?.local !== false;
  const access = local ? conversation?.access : undefined;
  const canStage = Boolean(local && access && conversation?.task && ctx.writeWorkFiles);
  let selfServe = false;
  let attachMcp = false;
  if (canStage) {
    if (options?.self_serve === undefined) {
      selfServe = (await ctx.sysoutSupportsMcp?.().catch(() => false)) === true;
      attachMcp = selfServe;
    } else {
      selfServe = options.self_serve;
    }
  }
  const staged = local
    ? await stageConversationWorkspace(
        ctx,
        conversation,
        input.work_item.id,
        selfServe ? { self_serve: options?.self_serve_fields ?? {} } : undefined,
      )
    : undefined;
  const evidence_text = appendAttributeChangeEvidence(
    staged?.cwd
      ? formatWorkEvidence({
          thread_id: input.work_item.thread_id,
          record_class: input.work_item.record_class,
          thread_facet: input.work_item.thread_facet,
          source: input.work_item.thread_id.split(":")[0] ?? "",
          text: composeWorkspaceTaskEvidence({
            current_line: conversation?.current_line,
          }),
        })
      : input.evidence_text,
    staged?.cwd ? input.attribute_change : undefined,
  );
  return {
    spawn: {
      ...(staged?.cwd ? { cwd: staged.cwd } : {}),
      ...(attachMcp && staged?.cwd && access
        ? { mcp_servers: workContextMcpServers(access) }
        : {}),
    },
    evidence_text,
    self_serve: selfServe && Boolean(staged?.cwd),
  };
}

function attributeBagLines(title: string, values: Record<string, string> | null): string[] {
  const entries = Object.entries(values ?? {}).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  if (entries.length === 0) return [`${title}:`, "(empty)"];
  return [
    `${title}:`,
    ...entries.map(([key, value]) => `${key}: ${value.replace(/[\r\n]+/g, " ")}`),
  ];
}

/** Readable column change for the executor prompt. Stable key order. */
export function formatAttributeChangeEvidence(change: ExecutorAttributeChange): string {
  return [
    `Column change ${change.ordinal}`,
    `event: ${change.event_id}`,
    `changed: ${change.changed_keys.join(", ")}`,
    ...attributeBagLines("before", change.before),
    ...attributeBagLines("after", change.after),
  ].join("\n");
}

export function appendAttributeChangeEvidence(
  evidence: string,
  change: ExecutorAttributeChange | undefined,
): string {
  if (!change) return evidence;
  const block = formatAttributeChangeEvidence(change);
  return evidence.trim() ? `${evidence.trim()}\n\n${block}` : block;
}

export function formatWorkEvidence(input: {
  thread_id: string;
  record_class: string;
  thread_facet: string;
  source: string;
  text?: string;
  extra?: Record<string, JsonValue>;
}): string {
  const lines = [
    `Work item ${input.thread_id}`,
    `record_class=${input.record_class} thread_facet=${input.thread_facet} source=${input.source}`,
  ];
  if (input.text?.trim()) {
    lines.push("", input.text.trim());
  }
  if (input.extra && Object.keys(input.extra).length > 0) {
    lines.push("", JSON.stringify(input.extra));
  }
  return lines.join("\n");
}
