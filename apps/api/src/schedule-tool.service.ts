import { Inject, Injectable, forwardRef } from "@nestjs/common";
import { flowConfigFromRecipe, type Recipe } from "@regenic/domain";
import type { AgentContextScope } from "./personal-agent-context-access.service";
import { PersonalRuntimeService } from "./personal-runtime.service";
import { PersonalWorkService } from "./personal-work.service";
import {
  SCHEDULE_TOOLS_CAPABILITY,
  SCHEDULE_WRITE_TOOLS,
  digestArgs,
  flowFromSchedule,
  isScheduleToolName,
  isScheduledOccurrence,
  newOperationId,
  newProposalId,
  originFromRun,
  parseScheduleArg,
  similarRecipes,
  summarizeRecipe,
  type ScheduleOrigin,
  type ScheduleToolName,
  type ScheduleToolReceipt,
} from "./schedule-tools";

interface StoredOperation {
  operation_id: string;
  proposal_id?: string;
  tool: ScheduleToolName;
  run_id: string;
  digest: string;
  args: Record<string, unknown>;
  receipt: ScheduleToolReceipt;
  created_at: string;
  updated_at: string;
}

interface StoredProposal {
  proposal_id: string;
  operation_id: string;
  version: number;
  tool: ScheduleToolName;
  run_id: string;
  args: Record<string, unknown>;
  origin: ScheduleOrigin;
  status: "open" | "accepted" | "declined" | "expired";
}

@Injectable()
export class ScheduleToolService {
  constructor(
    @Inject(PersonalRuntimeService)
    private readonly runtime: PersonalRuntimeService,
    @Inject(forwardRef(() => PersonalWorkService))
    private readonly work: PersonalWorkService,
  ) {}

  capability() {
    return {
      capability: SCHEDULE_TOOLS_CAPABILITY,
      tools: [
        "list_schedules",
        "create_schedule",
        "update_schedule",
        "pause_schedule",
        "resume_schedule",
        "run_schedule",
        "get_schedule_history",
      ],
    };
  }

  async getOperation(operationId: string): Promise<ScheduleToolReceipt | null> {
    const stored = await this.readOp(operationId);
    return stored?.receipt ?? null;
  }

  async listOperations(runId?: string): Promise<ScheduleToolReceipt[]> {
    const authority = this.runtime.requireHost().get("authority");
    const orgId = this.runtime.orgId();
    const ids = runId
      ? parseIds(await authority.getUiPref(orgId, runKey(runId)))
      : parseIds(await authority.getUiPref(orgId, "schedule-tool-ops"));
    const receipts: ScheduleToolReceipt[] = [];
    for (const id of ids) {
      const stored = await this.readOp(id);
      if (stored) receipts.push(stored.receipt);
    }
    return receipts;
  }

  async resolveProposal(
    proposalId: string,
    input: { decision?: unknown; version?: unknown },
  ): Promise<ScheduleToolReceipt> {
    const proposal = await this.readProposal(proposalId);
    if (!proposal) {
      return {
        status: "rejected",
        operation_id: newOperationId(),
        tool: "create_schedule",
        message: "This proposal is unknown or expired",
      };
    }
    if (typeof input.version === "number" && input.version !== proposal.version) {
      return {
        status: "conflict",
        operation_id: proposal.operation_id,
        proposal_id: proposal.proposal_id,
        tool: proposal.tool,
        version: proposal.version,
        message: "The proposal changed. Review the new choices.",
      };
    }
    if (proposal.status !== "open") {
      const stored = await this.readOp(proposal.operation_id);
      return stored?.receipt ?? {
        status: "rejected",
        operation_id: proposal.operation_id,
        tool: proposal.tool,
        message: "This proposal is no longer open",
      };
    }
    const decision = typeof input.decision === "string" ? input.decision : "";
    if (decision === "cancel" || decision === "decline") {
      proposal.status = "declined";
      await this.writeProposal(proposal);
      const receipt: ScheduleToolReceipt = {
        status: "rejected",
        operation_id: proposal.operation_id,
        proposal_id: proposal.proposal_id,
        tool: proposal.tool,
        message: "The proposal was cancelled. Nothing was created.",
      };
      await this.finish(proposal.operation_id, receipt);
      return receipt;
    }
    if (decision !== "create" && decision !== "confirm" && decision !== "keep") {
      return {
        status: "needs_confirmation",
        operation_id: proposal.operation_id,
        proposal_id: proposal.proposal_id,
        tool: proposal.tool,
        version: proposal.version,
        message: "Choose create, keep or cancel.",
      };
    }
    if (decision === "keep") {
      proposal.status = "accepted";
      await this.writeProposal(proposal);
      const receipt: ScheduleToolReceipt = {
        status: "committed",
        operation_id: proposal.operation_id,
        proposal_id: proposal.proposal_id,
        tool: proposal.tool,
        message: "The existing schedule was kept.",
      };
      await this.finish(proposal.operation_id, receipt);
      return receipt;
    }
    proposal.status = "accepted";
    await this.writeProposal(proposal);
    return this.commitCreate(proposal.run_id, proposal.operation_id, {
      ...proposal.args,
      confirm_create: true,
    }, proposal.origin);
  }

  async call(
    scope: AgentContextScope,
    name: string,
    args: Record<string, unknown>,
  ): Promise<ScheduleToolReceipt> {
    if (!isScheduleToolName(name)) {
      return {
        status: "unsupported",
        operation_id: newOperationId(),
        tool: "list_schedules",
        message: `Unknown tool: ${name}`,
      };
    }
    const occurrence = isScheduledOccurrence({
      trigger_kind: scope.run.trigger_kind,
      executor_config: scope.run.executor_config as Record<string, unknown> | undefined,
    });
    if (occurrence && SCHEDULE_WRITE_TOOLS.has(name)) {
      return {
        status: "unsupported",
        operation_id: newOperationId(),
        tool: name,
        message: "A scheduled run cannot create or change schedules.",
      };
    }
    const digest = digestArgs({ name, args });
    const replay = await this.replay(scope.run.id, digest);
    if (replay) return replay;

    const operationId = newOperationId();
    await this.begin(scope.run.id, operationId, name, digest, args);

    try {
      const receipt = await this.dispatch(scope, name, args, operationId);
      await this.finish(operationId, receipt);
      return receipt;
    } catch (error) {
      const receipt: ScheduleToolReceipt = {
        status: "rejected",
        operation_id: operationId,
        tool: name,
        message: error instanceof Error ? error.message : "Schedule tool failed",
      };
      await this.finish(operationId, receipt);
      return receipt;
    }
  }

  private async dispatch(
    scope: AgentContextScope,
    name: ScheduleToolName,
    args: Record<string, unknown>,
    operationId: string,
  ): Promise<ScheduleToolReceipt> {
    if (name === "list_schedules") return this.list(operationId, args);
    if (name === "get_schedule_history") return this.history(operationId, args);
    const origin = originFromRun({
      executor_config: scope.run.executor_config as Record<string, unknown> | undefined,
      recipe_id: scope.run.recipe_id,
    });
    if (name === "create_schedule") {
      if (!origin) {
        return {
          status: "needs_input",
          operation_id: operationId,
          tool: name,
          question: "Which conversation should receive the report?",
          message: "The current conversation is not bound.",
        };
      }
      return this.create(scope, operationId, args, origin);
    }
    if (!origin && (name === "update_schedule" || name === "pause_schedule" || name === "resume_schedule")) {
      return {
        status: "rejected",
        operation_id: operationId,
        tool: name,
        message: "The current conversation is not bound.",
      };
    }
    if (name === "update_schedule") return this.update(operationId, args);
    if (name === "pause_schedule") return this.setEnabled(operationId, args, false);
    if (name === "resume_schedule") return this.setEnabled(operationId, args, true);
    if (name === "run_schedule") return this.trial(operationId, args);
    return {
      status: "unsupported",
      operation_id: operationId,
      tool: name,
      message: `Unsupported tool: ${name}`,
    };
  }

  private async list(operationId: string, args: Record<string, unknown>): Promise<ScheduleToolReceipt> {
    const flows = await this.work.listFlows();
    const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
    const state = args.state === "enabled" || args.state === "paused" ? args.state : "all";
    const schedules = [];
    for (const flow of flows) {
      if (flow.id.startsWith("system:")) continue;
      if (state === "enabled" && flow.config.enabled === false) continue;
      if (state === "paused" && flow.config.enabled !== false) continue;
      if (query && !`${flow.name} ${JSON.stringify(flow.config)}`.toLowerCase().includes(query)) continue;
      const recipe = await this.recipe(flow.id);
      if (!recipe) continue;
      schedules.push(summarizeRecipe(recipe, await this.versionOf(recipe.id)));
    }
    return {
      status: "committed",
      operation_id: operationId,
      tool: "list_schedules",
      schedules,
    };
  }

  private async create(
    scope: AgentContextScope,
    operationId: string,
    args: Record<string, unknown>,
    origin: ScheduleOrigin,
  ): Promise<ScheduleToolReceipt> {
    const instruction = typeof args.instruction === "string" ? args.instruction.trim() : "";
    if (!instruction) {
      return {
        status: "needs_input",
        operation_id: operationId,
        tool: "create_schedule",
        question: "What should this schedule do?",
      };
    }
    const parsed = parseScheduleArg(args.schedule, defaultZone());
    if (parsed.unsupported) {
      return {
        status: "unsupported",
        operation_id: operationId,
        tool: "create_schedule",
        message: parsed.unsupported,
      };
    }
    if (parsed.missing_time || !parsed.schedule) {
      const proposal = await this.openProposal(scope.run.id, operationId, "create_schedule", args, origin);
      return {
        status: "needs_input",
        operation_id: operationId,
        proposal_id: proposal.proposal_id,
        tool: "create_schedule",
        version: proposal.version,
        question: "What time should this run?",
      };
    }
    const recipes = await this.runtime.requireHost().get("authority").listRecipes(this.runtime.orgId());
    const similar = similarRecipes(recipes, origin, instruction);
    if (similar.length > 0 && args.confirm_create !== true) {
      const proposal = await this.openProposal(scope.run.id, operationId, "create_schedule", args, origin);
      return {
        status: "needs_confirmation",
        operation_id: operationId,
        proposal_id: proposal.proposal_id,
        tool: "create_schedule",
        version: proposal.version,
        question: "A similar schedule already exists.",
        choices: [
          { id: "keep", label: "Keep the existing schedule" },
          { id: "create", label: "Create another schedule" },
          { id: "cancel", label: "Cancel" },
        ],
        schedule_id: similar[0]?.id,
      };
    }
    return this.commitCreate(scope.run.id, operationId, args, origin, scope.run.executor_type);
  }

  private async commitCreate(
    runId: string,
    operationId: string,
    args: Record<string, unknown>,
    origin: ScheduleOrigin,
    executorType?: string,
  ): Promise<ScheduleToolReceipt> {
    const parsed = parseScheduleArg(args.schedule, defaultZone());
    if (!parsed.schedule) {
      return {
        status: "needs_input",
        operation_id: operationId,
        tool: "create_schedule",
        question: "What time should this run?",
      };
    }
    const instruction = typeof args.instruction === "string" ? args.instruction.trim() : "";
    const title = typeof args.title === "string" && args.title.trim()
      ? args.title.trim()
      : instruction.slice(0, 48);
    const run = await this.runtime.requireHost().get("authority").getWorkRun(this.runtime.orgId(), runId);
    const flow = flowFromSchedule({
      title,
      instruction,
      schedule: parsed.schedule,
      origin,
      executor_type: await this.executorType(executorType || run?.executor_type),
      notify: typeof args.notify === "string" ? args.notify : undefined,
    });
    const saved = await this.work.putFlow(flow);
    const version = await this.bumpVersion(saved.id);
    return {
      status: "committed",
      operation_id: operationId,
      tool: "create_schedule",
      schedule_id: saved.id,
      version,
      enabled: saved.config.enabled !== false,
      timezone: parsed.schedule.timezone,
      ...(saved.next_run_at ? { next_run_at: saved.next_run_at } : {}),
      destination: "current_conversation",
      report_to: saved.config.report_to ?? null,
    };
  }

  private async update(operationId: string, args: Record<string, unknown>): Promise<ScheduleToolReceipt> {
    const recipe = await this.requireRecipe(args.ref);
    if ("receipt" in recipe) return { ...recipe.receipt, operation_id: operationId, tool: "update_schedule" };
    const conflict = await this.versionConflict(recipe.recipe.id, args.version, operationId, "update_schedule");
    if (conflict) return conflict;
    const current = flowConfigFromRecipe(recipe.recipe);
    let next = { ...current, handler: { ...current.handler } };
    if (typeof args.instruction === "string" && args.instruction.trim() && next.handler.kind === "agent") {
      next = { ...next, handler: { ...next.handler, task: args.instruction.trim() } };
    }
    if (args.schedule !== undefined) {
      const parsed = parseScheduleArg(args.schedule, current.trigger.timezone || defaultZone());
      if (parsed.unsupported) {
        return { status: "unsupported", operation_id: operationId, tool: "update_schedule", message: parsed.unsupported };
      }
      if (!parsed.schedule) {
        return { status: "needs_input", operation_id: operationId, tool: "update_schedule", question: "What time should this run?" };
      }
      next = {
        ...next,
        trigger: {
          ...current.trigger,
          kind: "pull",
          interval_ms: 86_400_000,
          at_minute: parsed.schedule.at_minute,
          timezone: parsed.schedule.timezone,
          ...(parsed.schedule.weekdays ? { weekdays: parsed.schedule.weekdays } : { weekdays: undefined }),
        },
      };
    }
    const saved = await this.work.putFlow({
      ...(typeof args.title === "string" && args.title.trim() ? { name: args.title.trim() } : {}),
      config: next,
    }, recipe.recipe.id);
    const version = await this.bumpVersion(saved.id);
    return {
      status: "committed",
      operation_id: operationId,
      tool: "update_schedule",
      schedule_id: saved.id,
      version,
      enabled: saved.config.enabled !== false,
      timezone: saved.config.trigger.timezone,
      ...(saved.next_run_at ? { next_run_at: saved.next_run_at } : {}),
      destination: "current_conversation",
      report_to: saved.config.report_to ?? null,
    };
  }

  private async setEnabled(
    operationId: string,
    args: Record<string, unknown>,
    enabled: boolean,
  ): Promise<ScheduleToolReceipt> {
    const tool = enabled ? "resume_schedule" : "pause_schedule";
    const recipe = await this.requireRecipe(args.ref);
    if ("receipt" in recipe) return { ...recipe.receipt, operation_id: operationId, tool };
    const conflict = await this.versionConflict(recipe.recipe.id, args.version, operationId, tool);
    if (conflict) return conflict;
    const current = flowConfigFromRecipe(recipe.recipe);
    const saved = await this.work.putFlow({
      config: { ...current, enabled },
      ...(!enabled && args.queue === "clear" ? { queue: "clear" } : {}),
    }, recipe.recipe.id);
    const version = await this.bumpVersion(saved.id);
    return {
      status: "committed",
      operation_id: operationId,
      tool,
      schedule_id: saved.id,
      version,
      enabled: saved.config.enabled !== false,
      timezone: saved.config.trigger.timezone,
      ...(saved.next_run_at ? { next_run_at: saved.next_run_at } : {}),
      destination: "current_conversation",
      report_to: saved.config.report_to ?? null,
    };
  }

  private async trial(operationId: string, args: Record<string, unknown>): Promise<ScheduleToolReceipt> {
    const recipe = await this.requireRecipe(args.ref);
    if ("receipt" in recipe) return { ...recipe.receipt, operation_id: operationId, tool: "run_schedule" };
    const started = await this.work.tryRecipe(recipe.recipe.id, {});
    return {
      status: "committed",
      operation_id: operationId,
      tool: "run_schedule",
      schedule_id: recipe.recipe.id,
      trial: {
        ...(started.run?.id ? { run_id: started.run.id } : {}),
        ...(started.work_item?.id ? { work_item_id: started.work_item.id } : {}),
      },
      message: "Trial recorded separately from the next occurrence.",
    };
  }

  private async history(operationId: string, args: Record<string, unknown>): Promise<ScheduleToolReceipt> {
    const recipe = await this.requireRecipe(args.ref);
    if ("receipt" in recipe) return { ...recipe.receipt, operation_id: operationId, tool: "get_schedule_history" };
    const history = await this.work.recipeActivity(recipe.recipe.id);
    return {
      status: "committed",
      operation_id: operationId,
      tool: "get_schedule_history",
      schedule_id: recipe.recipe.id,
      history,
    };
  }

  private async requireRecipe(ref: unknown): Promise<{ recipe: Recipe } | { receipt: ScheduleToolReceipt }> {
    if (typeof ref !== "string" || !ref.trim()) {
      return {
        receipt: {
          status: "needs_input",
          operation_id: newOperationId(),
          tool: "update_schedule",
          question: "Which schedule should change?",
        },
      };
    }
    const recipe = await this.recipe(ref.trim());
    if (!recipe) {
      return {
        receipt: {
          status: "rejected",
          operation_id: newOperationId(),
          tool: "update_schedule",
          message: "Schedule not found",
        },
      };
    }
    return { recipe };
  }

  private async recipe(id: string): Promise<Recipe | null> {
    return this.runtime.requireHost().get("authority").getRecipe(this.runtime.orgId(), id);
  }

  private async executorType(preferred?: string): Promise<string> {
    const catalog = await this.work.listExecutors();
    const match = preferred
      ? catalog.find((entry) => entry.executor_type === preferred)
      : undefined;
    const fallback = catalog.find((entry) => entry.agent === true) ?? catalog[0];
    const chosen = match ?? fallback;
    if (!chosen) {
      throw new Error("No executor is installed");
    }
    return chosen.executor_type;
  }

  private async versionOf(id: string): Promise<number> {
    const raw = await this.runtime.requireHost().get("authority").getUiPref(this.runtime.orgId(), versionKey(id));
    const value = raw ? Number(raw) : 1;
    return Number.isInteger(value) && value > 0 ? value : 1;
  }

  private async bumpVersion(id: string): Promise<number> {
    const next = (await this.versionOf(id)) + 1;
    await this.runtime.requireHost().get("authority").putUiPref(
      this.runtime.orgId(),
      versionKey(id),
      String(next),
      new Date().toISOString(),
    );
    return next;
  }

  private async versionConflict(
    id: string,
    version: unknown,
    operationId: string,
    tool: ScheduleToolName,
  ): Promise<ScheduleToolReceipt | undefined> {
    if (typeof version !== "number") return undefined;
    const current = await this.versionOf(id);
    if (version === current) return undefined;
    return {
      status: "conflict",
      operation_id: operationId,
      tool,
      schedule_id: id,
      version: current,
      message: "The schedule changed. Review the new version.",
    };
  }

  private async replay(runId: string, digest: string): Promise<ScheduleToolReceipt | undefined> {
    const ids = parseIds(await this.runtime.requireHost().get("authority").getUiPref(this.runtime.orgId(), runKey(runId)));
    for (const id of ids) {
      const stored = await this.readOp(id);
      if (stored && stored.digest === digest && stored.receipt.status !== "checking") {
        return stored.receipt;
      }
    }
    return undefined;
  }

  private async begin(
    runId: string,
    operationId: string,
    tool: ScheduleToolName,
    digest: string,
    args: Record<string, unknown>,
  ): Promise<void> {
    const now = new Date().toISOString();
    const stored: StoredOperation = {
      operation_id: operationId,
      tool,
      run_id: runId,
      digest,
      args,
      receipt: { status: "checking", operation_id: operationId, tool },
      created_at: now,
      updated_at: now,
    };
    await this.writeOp(stored);
    await this.pushId("schedule-tool-ops", operationId);
    await this.pushId(runKey(runId), operationId);
  }

  private async finish(operationId: string, receipt: ScheduleToolReceipt): Promise<void> {
    const stored = await this.readOp(operationId);
    if (!stored) return;
    stored.receipt = receipt;
    stored.updated_at = new Date().toISOString();
    if (receipt.proposal_id) stored.proposal_id = receipt.proposal_id;
    await this.writeOp(stored);
  }

  private async openProposal(
    runId: string,
    operationId: string,
    tool: ScheduleToolName,
    args: Record<string, unknown>,
    origin: ScheduleOrigin,
  ): Promise<StoredProposal> {
    const proposal: StoredProposal = {
      proposal_id: newProposalId(),
      operation_id: operationId,
      version: 1,
      tool,
      run_id: runId,
      args,
      origin,
      status: "open",
    };
    await this.writeProposal(proposal);
    return proposal;
  }

  private async readOp(id: string): Promise<StoredOperation | null> {
    return parseJson(await this.runtime.requireHost().get("authority").getUiPref(this.runtime.orgId(), opKey(id)));
  }

  private async writeOp(stored: StoredOperation): Promise<void> {
    await this.runtime.requireHost().get("authority").putUiPref(
      this.runtime.orgId(),
      opKey(stored.operation_id),
      JSON.stringify(stored),
      stored.updated_at,
    );
  }

  private async readProposal(id: string): Promise<StoredProposal | null> {
    return parseJson(await this.runtime.requireHost().get("authority").getUiPref(this.runtime.orgId(), proposalKey(id)));
  }

  private async writeProposal(proposal: StoredProposal): Promise<void> {
    await this.runtime.requireHost().get("authority").putUiPref(
      this.runtime.orgId(),
      proposalKey(proposal.proposal_id),
      JSON.stringify(proposal),
      new Date().toISOString(),
    );
  }

  private async pushId(key: string, id: string): Promise<void> {
    const authority = this.runtime.requireHost().get("authority");
    const ids = parseIds(await authority.getUiPref(this.runtime.orgId(), key));
    if (!ids.includes(id)) ids.push(id);
    await authority.putUiPref(this.runtime.orgId(), key, JSON.stringify(ids), new Date().toISOString());
  }
}

function defaultZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai";
}

function opKey(id: string): string {
  return `schedule-tool-op:${id}`;
}

function proposalKey(id: string): string {
  return `schedule-tool-proposal:${id}`;
}

function runKey(id: string): string {
  return `schedule-tool-run:${id}`;
}

function versionKey(id: string): string {
  return `schedule-tool-ver:${id}`;
}

function parseIds(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const value = JSON.parse(raw) as unknown;
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function parseJson<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}
