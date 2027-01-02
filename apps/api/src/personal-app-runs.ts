import { randomUUID } from "node:crypto";
import { canonicalContextJson, normalizeResult, openRunQuestions } from "@regenic/domain";
import type {
  ExecutorCatalogEntry,
  ExecutorRunMode,
  JsonValue,
  ThreadPrompt,
  WorkItem,
  WorkItemStatus,
  WorkRun,
  WorkRunStatus,
} from "@regenic/domain";
import { PersonalConnectorError } from "./personal-errors";
import { parseClientTools, type ClientToolDefinition } from "./client-tools";
import { parseWorktreeRequest, type WorktreeRequest, type WorktreeSnapshot } from "./personal-worktree";

const APP_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const CHAIN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const REQUEST_ID = /^[^\s]{1,128}$/;
const TASK_LIMIT = 32_000;
const CONTEXT_LIMIT = 8_000;

export interface AppRunDeliverNone {
  kind: "none";
}

export interface AppRunDeliverThread {
  kind: "thread";
  thread_id: string;
}

export type AppRunDeliver = AppRunDeliverNone | AppRunDeliverThread;

export interface ParsedAppRunCreate {
  appId: string;
  chainId: string;
  chainProvided: boolean;
  executorId?: string;
  poolId?: string;
  agentSource?: string;
  mode: ExecutorRunMode;
  task: string;
  context?: JsonValue;
  deliver: AppRunDeliver;
  clientRequestId?: string;
  continue: boolean;
  clientTools?: ClientToolDefinition[];
  workspace?: WorktreeRequest;
  origin?: { app_id: string; session_id: string; request_id?: string; schedule_ref?: string };
}

export interface AppRunView {
  run_id: string;
  chain_id: string;
  app_id: string;
  executor_id: string;
  agent_source?: string;
  installation_id?: string;
  mode: ExecutorRunMode;
  status: WorkRunStatus;
  work_status: WorkItemStatus;
  /** Present while the start is pending, submitted, or unconfirmed. */
  start_state?: "pending" | "submitted" | "uncertain";
  reply_protocol: boolean;
  continued: boolean;
  remote_stop?: "requested" | "unsupported" | "not_running";
  result?: { summary: string; kind?: string; reason?: string };
  /** Original executor session. Present when this run is bound to one. */
  source?: { thread_id: string };
  prompts?: ThreadPrompt[];
  questions?: ReturnType<typeof openRunQuestions>;
  pending_calls?: Array<{
    call_id: string;
    run_id: string;
    name: string;
    arguments: Record<string, unknown>;
    created_at: string;
  }>;
  workspace?: WorktreeSnapshot;
  created_at: string;
  updated_at: string;
}

export function appRunThreadId(appId: string, chainId: string): string {
  return `app:${appId}:${chainId}`;
}

export function appRunWorkItemId(appId: string, chainId: string): string {
  return `app-chain:${appId}:${chainId}`;
}

export function parseAppRunCreate(body: unknown): ParsedAppRunCreate {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw invalid("Run request must be an object");
  }
  const record = body as Record<string, unknown>;
  const appId = requiredId(record.app_id, "app_id", APP_ID);
  const chainProvided = record.chain_id !== undefined && record.chain_id !== null;
  const chainId = chainProvided
    ? requiredId(record.chain_id, "chain_id", CHAIN_ID)
    : randomUUID();
  const executorId = optionalId(record.executor_id, "executor_id");
  const poolId = record.agent_pool_id === undefined ? undefined
    : requiredId(record.agent_pool_id, "agent_pool_id", /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/);
  const agentSource = optionalId(record.agent_source, "agent_source");
  if ([poolId, executorId, agentSource].filter(Boolean).length > 1)
    throw invalid("Choose one Agent source, pool or executor");
  if (record.mode !== "interactive" && record.mode !== "unattended") {
    throw invalid("mode must be interactive or unattended");
  }
  if (typeof record.task !== "string" || !record.task.trim() || record.task.trim().length > TASK_LIMIT) {
    throw invalid("task is empty or too long");
  }
  const context = record.context === undefined ? undefined : jsonValue(record.context);
  if (context !== undefined && JSON.stringify(context).length > CONTEXT_LIMIT) {
    throw invalid("context is too long");
  }
  const deliver = parseDeliver(record.deliver);
  const clientRequestId = record.client_request_id === undefined || record.client_request_id === null
    ? undefined
    : requiredId(record.client_request_id, "client_request_id", REQUEST_ID);
  const origin = parseOrigin(record.origin, appId);
  if (record.continue !== undefined && record.continue !== null && typeof record.continue !== "boolean") {
    throw invalid("continue must be a boolean");
  }
  const clientTools = parseClientTools(record.client_tools);
  const workspace = parseWorktreeRequest(record.workspace);
  return {
    appId,
    chainId,
    chainProvided,
    ...(executorId ? { executorId } : {}),
    ...(poolId ? { poolId } : {}),
    ...(agentSource ? { agentSource } : {}),
    mode: record.mode,
    task: record.task.trim(),
    ...(context !== undefined ? { context } : {}),
    deliver,
    ...(clientRequestId ? { clientRequestId } : {}),
    continue: record.continue === true,
    ...(clientTools ? { clientTools } : {}),
    ...(workspace ? { workspace } : {}),
    ...(origin ? { origin } : {}),
  };
}

function parseOrigin(
  value: unknown,
  appId: string,
): { app_id: string; session_id: string; request_id?: string; schedule_ref?: string } | undefined {
  if (value === undefined || value === null) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw invalid("origin must be an object");
  }
  const record = value as Record<string, unknown>;
  const sessionId = requiredId(record.session_id, "origin.session_id", REQUEST_ID);
  const requestId = record.request_id === undefined || record.request_id === null
    ? sessionId
    : requiredId(record.request_id, "origin.request_id", REQUEST_ID);
  const scheduleRef = typeof record.schedule_ref === "string" && record.schedule_ref.trim()
    ? requiredId(record.schedule_ref, "origin.schedule_ref", REQUEST_ID)
    : undefined;
  return {
    app_id: appId,
    session_id: sessionId,
    request_id: requestId,
    ...(scheduleRef ? { schedule_ref: scheduleRef } : {}),
  };
}

export function continueAgentThread(
  requested: boolean,
  capable: boolean,
  runs: readonly { agent_thread_id?: string; status: string; updated_at: string }[],
  /** A thread from another Agent is never continued, so a chain stays on its Agent. */
  source?: string,
): string | undefined {
  if (!requested || !capable) return undefined;
  const prefix = source?.trim() ? `${source.trim()}:` : undefined;
  const prior = runs
    .filter((run) => {
      const thread = run.agent_thread_id?.trim() ?? "";
      return thread.length > 0
        && (!prefix || thread.startsWith(prefix))
        && run.status !== "running"
        && run.status !== "waiting_human";
    })
    .sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at))[0];
  return prior?.agent_thread_id?.trim();
}

export function appRunConfig(
  input: ParsedAppRunCreate,
  continued: boolean,
): Record<string, JsonValue> {
  return {
    prompt: input.task,
    ...(input.poolId ? { agent_pool_id: input.poolId } : {}),
    ...(input.agentSource ? { agent_source: input.agentSource } : {}),
    app_id: input.appId,
    chain_id: input.chainId,
    ...(input.clientRequestId ? { client_request_id: input.clientRequestId } : {}),
    ...((input.origin ?? originFromRequest(input))
      ? { schedule_origin: input.origin ?? originFromRequest(input) }
      : {}),
    ...(input.continue ? { continue: true } : {}),
    ...(continued ? { continued: true } : {}),
    deliver_kind: input.deliver.kind,
    ...(input.deliver.kind === "thread" ? { deliver_thread_id: input.deliver.thread_id } : {}),
    ...(input.context !== undefined ? { context: input.context } : {}),
    ...(input.clientTools ? { client_tools: input.clientTools as unknown as JsonValue } : {}),
    ...(input.workspace ? {
      workspace_kind: input.workspace.kind,
      workspace_repo: input.workspace.repo,
      workspace_base: input.workspace.base,
      workspace_name: input.workspace.name,
    } : {}),
  };
}

export function withWorktreeConfig(
  config: Record<string, JsonValue>,
  snapshot: WorktreeSnapshot & { name: string },
): Record<string, JsonValue> {
  return {
    ...config,
    workspace_name: snapshot.name,
    workspace_path: snapshot.path,
    workspace_branch: snapshot.branch,
    workspace_base_commit: snapshot.base,
    workspace_head: snapshot.head,
    workspace_target: snapshot.target,
  };
}

export function workspaceFromRun(run: WorkRun): WorktreeSnapshot | undefined {
  const config = run.executor_config ?? {};
  if (
    typeof config.workspace_path !== "string"
    || typeof config.workspace_branch !== "string"
    || typeof config.workspace_base_commit !== "string"
  ) {
    return undefined;
  }
  return {
    path: config.workspace_path,
    branch: config.workspace_branch,
    base: config.workspace_base_commit,
    head: typeof config.workspace_head === "string" ? config.workspace_head : config.workspace_base_commit,
    target: typeof config.workspace_target === "string" ? config.workspace_target : "HEAD",
  };
}

function originFromRequest(input: ParsedAppRunCreate): {
  app_id: string;
  session_id: string;
  request_id?: string;
} | undefined {
  const requestId = input.clientRequestId;
  if (requestId?.startsWith("turn-") && requestId.length > 5) {
    const session = requestId.slice(5);
    return { app_id: input.appId, session_id: session, request_id: session };
  }
  return undefined;
}

/** The task travels as the prompt. Evidence carries only the caller's context. */
export function appRunEvidence(input: ParsedAppRunCreate): string {
  return input.context === undefined ? "" : `CONTEXT\n${JSON.stringify(input.context)}`;
}

export function replayedAppRun(
  runs: WorkRun[],
  input: ParsedAppRunCreate,
): WorkRun | undefined {
  if (!input.clientRequestId) {
    return undefined;
  }
  const prior = runs.find((run) =>
    run.executor_config?.client_request_id === input.clientRequestId);
  if (!prior) {
    return undefined;
  }
  if (!sameAppRunRequest(prior, input)) {
    throw new PersonalConnectorError(
      "request_conflict",
      "This client_request_id was already used with different content.",
      409,
    );
  }
  return prior;
}

export function appRunView(
  item: WorkItem,
  run: WorkRun,
  remoteStop?: AppRunView["remote_stop"],
): AppRunView {
  const parsed = parseAppThread(item.thread_id);
  if (!parsed) {
    throw new PersonalConnectorError("not_found", "Run not found", 404);
  }
  const mode = run.run_mode;
  if (mode !== "interactive" && mode !== "unattended") {
    throw new PersonalConnectorError("not_found", "Run not found", 404);
  }
  const result = normalizeResult(run.result, run.status);
  return {
    run_id: run.id,
    chain_id: parsed.chainId,
    app_id: parsed.appId,
    executor_id: run.executor_type,
    ...(typeof run.executor_config?.agent_source === "string" ? { agent_source: run.executor_config.agent_source } : {}),
    ...(typeof run.executor_config?.agent_pool_installation_id === "string" ? { installation_id: run.executor_config.agent_pool_installation_id } : {}),
    mode,
    status: run.status,
    work_status: item.status,
    ...(run.start_state ? { start_state: run.start_state } : {}),
    reply_protocol: run.reply_protocol === true,
    continued: run.executor_config?.continued === true,
    ...(remoteStop ? { remote_stop: remoteStop } : {}),
    ...(result ? { result: {
      summary: result.summary,
      kind: result.kind,
      ...(result.reason ? { reason: result.reason } : {}),
    } } : {}),
    ...(run.agent_thread_id ? { source: { thread_id: run.agent_thread_id } } : {}),
    ...(run.prompts?.length ? { prompts: run.prompts } : {}),
    ...(run.prompts?.length ? { questions: openRunQuestions(run) } : {}),
    ...(workspaceFromRun(run) ? { workspace: workspaceFromRun(run) } : {}),
    created_at: run.created_at,
    updated_at: run.updated_at,
  };
}

export function selectAppExecutor(
  catalog: ExecutorCatalogEntry[],
  input: ParsedAppRunCreate,
): ExecutorCatalogEntry {
  const requested = input.executorId;
  const entry = requested
    ? catalog.find((item) => item.executor_type === requested)
    : catalog.find((item) => item.agent === true && item.capabilities?.interactive)
      ?? catalog.find((item) => item.capabilities?.interactive);
  if (!entry) {
    throw new PersonalConnectorError(
      "executor_unavailable",
      requested ? "That executor is not installed" : "No executor is installed",
      409,
    );
  }
  if (input.mode === "interactive" && entry.capabilities?.interactive !== true) {
    throw new PersonalConnectorError(
      "executor_not_interactive",
      "This executor cannot run interactive work",
      409,
    );
  }
  return entry;
}

function sameAppRunRequest(run: WorkRun, input: ParsedAppRunCreate): boolean {
  const config = run.executor_config ?? {};
  const deliverThread = input.deliver.kind === "thread" ? input.deliver.thread_id : undefined;
  return config.prompt === input.task
    && run.run_mode === input.mode
    && config.app_id === input.appId
    && config.chain_id === input.chainId
    && (config.continue === true) === input.continue
    && config.deliver_kind === input.deliver.kind
    && config.deliver_thread_id === deliverThread
    && canonicalContextJson(config.context ?? null) === canonicalContextJson(input.context ?? null)
    && canonicalContextJson(config.client_tools ?? null) === canonicalContextJson(input.clientTools ?? null)
    && (input.agentSource === undefined || config.agent_source === input.agentSource)
    && (input.poolId === undefined || config.agent_pool_id === input.poolId)
    && canonicalContextJson(workspaceRequestOf(config) ?? null) === canonicalContextJson(input.workspace ?? null)
    && (input.executorId === undefined || run.executor_type === input.executorId);
}

function workspaceRequestOf(config: Record<string, JsonValue>): WorktreeRequest | undefined {
  if (
    config.workspace_kind !== "git-worktree"
    || typeof config.workspace_repo !== "string"
    || typeof config.workspace_base !== "string"
    || typeof config.workspace_name !== "string"
  ) {
    return undefined;
  }
  return {
    kind: "git-worktree",
    repo: config.workspace_repo,
    base: config.workspace_base,
    name: config.workspace_name,
  };
}

function parseAppThread(threadId: string): { appId: string; chainId: string } | undefined {
  const match = /^app:([^:]+):([^:]+)$/.exec(threadId);
  if (!match?.[1] || !match[2]) {
    return undefined;
  }
  return { appId: match[1], chainId: match[2] };
}

function parseDeliver(value: unknown): AppRunDeliver {
  if (value === undefined || value === null) {
    return { kind: "none" };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw invalid("deliver must be an object");
  }
  const record = value as Record<string, unknown>;
  if (record.kind === "none") {
    return { kind: "none" };
  }
  if (record.kind === "thread") {
    if (typeof record.thread_id !== "string" || !record.thread_id.trim() || record.thread_id.length > 256) {
      throw invalid("deliver.thread_id is empty or too long");
    }
    return { kind: "thread", thread_id: record.thread_id.trim() };
  }
  throw invalid("deliver.kind must be none or thread");
}

function jsonValue(value: unknown): JsonValue {
  if (
    value === null
    || typeof value === "string"
    || typeof value === "boolean"
    || (typeof value === "number" && Number.isFinite(value))
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => jsonValue(item));
  }
  if (typeof value === "object") {
    const out: Record<string, JsonValue> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = jsonValue(item);
    }
    return out;
  }
  throw invalid("context must be JSON");
}

function requiredId(value: unknown, name: string, pattern: RegExp): string {
  if (typeof value !== "string" || !pattern.test(value)) {
    throw invalid(`${name} is invalid`);
  }
  return value;
}

function optionalId(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  if (typeof value !== "string" || !value.trim() || value !== value.trim() || value.length > 128) {
    throw invalid(`${name} is invalid`);
  }
  return value;
}

function invalid(message: string): PersonalConnectorError {
  return new PersonalConnectorError("invalid_config", message, 400);
}
