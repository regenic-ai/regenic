import { randomUUID } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import type { ExecutorRunHandle, WorkItem, WorkRun } from "@regenic/domain";
import {
  CLIENT_TOOLS_CAPABILITY,
  argumentProblem,
  clientToolResultText,
  clientToolStateKey,
  clientToolsFromConfig,
  pendingClientCalls,
  sameClientResult,
  unionDeclaredTools,
  type ClientToolCall,
  type ClientToolDefinition,
  type ClientToolState,
} from "./client-tools";
import { PersonalConnectorError } from "./personal-errors";
import { PersonalRuntimeService } from "./personal-runtime.service";

const REQUEST_ID = /^[^\s]{1,128}$/;
const CALL_ID = /^call-[0-9a-f-]{8,64}$/;

@Injectable()
export class ClientToolService {
  constructor(
    @Inject(PersonalRuntimeService)
    private readonly runtime: PersonalRuntimeService,
  ) {}

  capability() {
    return { capability: CLIENT_TOOLS_CAPABILITY };
  }

  toolsOf(run: WorkRun): ClientToolDefinition[] {
    return clientToolsFromConfig(run.executor_config as Record<string, unknown> | undefined);
  }

  async pending(runId: string): Promise<ClientToolCall[]> {
    return pendingClientCalls(await this.load(runId));
  }

  async hasOpenCalls(runId: string): Promise<boolean> {
    return (await this.pending(runId)).length > 0;
  }

  async holdObservation(run: WorkRun, handle: ExecutorRunHandle): Promise<ExecutorRunHandle> {
    if (!(await this.hasOpenCalls(run.id))) return handle;
    if (handle.status === "failed" || handle.status === "cancelled") return handle;
    const { result: _result, ...rest } = handle;
    return { ...rest, status: "waiting_human" };
  }

  async listDeclared(runId?: string): Promise<ClientToolDefinition[]> {
    const authority = this.runtime.requireHost().get("authority");
    const orgId = this.runtime.orgId();
    if (runId) {
      const run = await authority.getWorkRun(orgId, runId);
      return run ? this.toolsOf(run) : [];
    }
    const runs = await authority.listWorkRuns(orgId);
    return unionDeclaredTools(
      runs
        .filter((run) => run.status === "running" || run.status === "waiting_human")
        .map((run) => this.toolsOf(run)),
    );
  }

  async markedQuiet(runId: string): Promise<boolean> {
    return (await this.load(runId))?.quiet === true;
  }

  async listPending(): Promise<Array<ClientToolCall & { destination_id?: string }>> {
    const authority = this.runtime.requireHost().get("authority");
    const runs = await authority.listWorkRuns(this.runtime.orgId());
    const calls: Array<ClientToolCall & { destination_id?: string }> = [];
    for (const run of runs) {
      if (run.status !== "running" && run.status !== "waiting_human") continue;
      const destination = destinationOf(run.executor_config as Record<string, unknown> | undefined);
      for (const call of await this.pending(run.id)) {
        calls.push(destination ? { ...call, destination_id: destination } : call);
      }
    }
    return calls;
  }

  async invoke(
    run: WorkRun,
    item: WorkItem,
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ status: "waiting"; call_id: string }> {
    const tool = this.toolsOf(run).find((item) => item.name === name);
    if (!tool) {
      throw new Error(`Unknown tool: ${name}`);
    }
    const missing = argumentProblem(tool, args);
    if (missing) throw new Error(`${name} needs ${missing}`);
    if (run.status !== "running" && run.status !== "waiting_human") {
      throw new Error("This run is finished or unknown; context is no longer available");
    }
    const state = (await this.load(run.id)) ?? { calls: [] };
    const digest = JSON.stringify(args);
    const existing = state.calls.find((call) =>
      call.name === name
      && JSON.stringify(call.arguments) === digest
      && call.result === undefined
      && call.error === undefined);
    const call = existing ?? {
      call_id: `call-${randomUUID()}`,
      run_id: run.id,
      name,
      arguments: args,
      created_at: new Date().toISOString(),
    };
    if (!existing) {
      state.calls.push(call);
      await this.save(run.id, state);
    }
    const latest = await this.runtime.requireHost().get("authority").getWorkRun(run.org_id, run.id);
    await this.hold(latest ?? run, item);
    return { status: "waiting", call_id: call.call_id };
  }

  async submit(run: WorkRun, body: unknown): Promise<{
    run_id: string;
    call_id: string;
    client_request_id: string;
    status: "accepted";
    resume: boolean;
    text?: string;
  }> {
    const input = parseCallAnswer(body);
    const state = (await this.load(run.id)) ?? { calls: [] };
    const call = state.calls.find((item) => item.call_id === input.callId);
    if (!call) {
      throw new PersonalConnectorError("question_closed", "This call is no longer open.", 409);
    }
    if (call.client_request_id && call.client_request_id !== input.clientRequestId) {
      throw new PersonalConnectorError("answer_conflict", "This call already has a result.", 409);
    }
    const replayed = call.result !== undefined || call.error !== undefined;
    if (replayed) {
      if (!sameClientResult(call, input) || Boolean(state.quiet) !== Boolean(input.quiet)) {
        throw new PersonalConnectorError(
          "request_conflict",
          "This call was already answered with different content.",
          409,
        );
      }
    } else {
      if (run.status !== "running" && run.status !== "waiting_human") {
        throw new PersonalConnectorError("run_not_answerable", "This run is no longer waiting for an answer.", 409);
      }
      call.client_request_id = input.clientRequestId;
      if (input.error) call.error = input.error;
      else call.result = input.result ?? null;
      if (input.quiet) state.quiet = true;
      await this.save(run.id, state);
    }
    const open = pendingClientCalls(state);
    if (open.length > 0) {
      return {
        run_id: run.id,
        call_id: call.call_id,
        client_request_id: input.clientRequestId,
        status: "accepted",
        resume: false,
      };
    }
    if (!replayed) {
      state.resume_needed = true;
      await this.save(run.id, state);
    }
    return {
      run_id: run.id,
      call_id: call.call_id,
      client_request_id: input.clientRequestId,
      status: "accepted",
      resume: state.resume_needed === true,
    };
  }

  async claimResume(runId: string): Promise<string | undefined> {
    const state = await this.load(runId);
    if (!state?.resume_needed || pendingClientCalls(state).length > 0) return undefined;
    const delivered = new Set(state.delivered ?? []);
    const fresh = state.calls.filter((call) =>
      (call.result !== undefined || call.error !== undefined) && !delivered.has(call.call_id));
    delete state.resume_needed;
    state.resuming = fresh.map((call) => call.call_id);
    await this.save(runId, state);
    return fresh.length > 0 ? clientToolResultText(fresh, state.quiet === true) : undefined;
  }

  async ackResume(runId: string): Promise<void> {
    const state = await this.load(runId);
    if (!state) return;
    const delivered = new Set(state.delivered ?? []);
    for (const id of state.resuming ?? []) delivered.add(id);
    state.delivered = [...delivered];
    delete state.resuming;
    await this.save(runId, state);
  }

  async releaseResume(runId: string): Promise<void> {
    const state = await this.load(runId);
    if (!state || pendingClientCalls(state).length > 0) return;
    state.resume_needed = true;
    delete state.resuming;
    await this.save(runId, state);
  }

  private async hold(run: WorkRun, item: WorkItem): Promise<void> {
    if (run.status === "waiting_human") return;
    if (run.status !== "running") return;
    const authority = this.runtime.requireHost().get("authority");
    await authority.commitWorkObservation({
      expected_item: item,
      expected_run: run,
      handle: {
        external_run_id: run.external_run_id ?? run.id,
        ...(run.agent_thread_id ? { agent_thread_id: run.agent_thread_id } : {}),
        status: "waiting_human",
      },
      can_write_back: false,
      trigger_kind: run.trigger_kind ?? "manual",
      now: new Date().toISOString(),
    });
  }

  private async load(runId: string): Promise<ClientToolState | null> {
    const raw = await this.runtime.requireHost().get("authority").getUiPref(
      this.runtime.orgId(),
      clientToolStateKey(runId),
    );
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as ClientToolState;
      return Array.isArray(parsed.calls) ? parsed : null;
    } catch {
      return null;
    }
  }

  private async save(runId: string, state: ClientToolState): Promise<void> {
    await this.runtime.requireHost().get("authority").putUiPref(
      this.runtime.orgId(),
      clientToolStateKey(runId),
      JSON.stringify(state),
      new Date().toISOString(),
    );
  }
}

function destinationOf(config: Record<string, unknown> | undefined): string | undefined {
  const report = config?.report_to;
  if (report && typeof report === "object" && !Array.isArray(report)) {
    const session = (report as { session_id?: unknown }).session_id;
    if (typeof session === "string" && session.trim()) return session.trim();
  }
  const origin = config?.schedule_origin;
  if (origin && typeof origin === "object" && !Array.isArray(origin)) {
    const session = (origin as { session_id?: unknown }).session_id;
    if (typeof session === "string" && session.trim()) return session.trim();
  }
  return undefined;
}

function parseCallAnswer(body: unknown): {
  callId: string;
  clientRequestId: string;
  result?: unknown;
  error?: string;
  quiet?: boolean;
} {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new PersonalConnectorError("invalid_config", "Answer request must be an object", 400);
  }
  const record = body as Record<string, unknown>;
  if (typeof record.call_id !== "string" || !CALL_ID.test(record.call_id)) {
    throw new PersonalConnectorError("invalid_config", "call_id is invalid", 400);
  }
  if (typeof record.client_request_id !== "string" || !REQUEST_ID.test(record.client_request_id)) {
    throw new PersonalConnectorError("invalid_config", "client_request_id is invalid", 400);
  }
  const error = typeof record.error === "string" && record.error.trim() ? record.error.trim() : undefined;
  if (error && error.length > 2_000) {
    throw new PersonalConnectorError("invalid_config", "error is too long", 400);
  }
  if (record.result === undefined && !error) {
    throw new PersonalConnectorError("invalid_config", "result or error is required", 400);
  }
  return {
    callId: record.call_id,
    clientRequestId: record.client_request_id,
    ...(record.result !== undefined ? { result: record.result } : {}),
    ...(error ? { error } : {}),
    ...(record.quiet === true ? { quiet: true } : {}),
  };
}
