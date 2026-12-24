import { Inject, Injectable, forwardRef } from "@nestjs/common";
import {
  flowConfigFromRecipe,
  sameReportTarget,
  type Recipe,
  type ScheduleToolOperationRecord,
  type ScheduleToolProposalRecord,
} from "@regenic/domain";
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
  operationIdForCall,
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
  schedule_id?: string;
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
        "retarget_schedule",
      ],
    };
  }

  async getOperation(operationId: string): Promise<ScheduleToolReceipt | null> {
    const stored = await this.readOp(operationId);
    if (!stored) return null;
    return (await this.recover(stored)).receipt;
  }

  async listOperations(runId?: string): Promise<ScheduleToolReceipt[]> {
    const stored = await this.listStored(runId);
    const receipts: ScheduleToolReceipt[] = [];
    for (const row of stored) {
      receipts.push((await this.recover(row)).receipt);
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
    callId?: string,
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
    if (name === "create_schedule") delete args.confirm_create;
    delete args.call_id;
    const digest = digestArgs({ name, args });
    const stableCall = typeof callId === "string" ? callId.trim() : "";
    if (stableCall) {
      const operationId = operationIdForCall(scope.run.id, stableCall);
      const existing = await this.readOp(operationId);
      if (existing) {
        if (existing.tool === name && existing.digest === digest) {
          return (await this.recover(existing)).receipt;
        }
        return {
          status: "rejected",
          operation_id: operationId,
          tool: isScheduleToolName(name) ? name : "list_schedules",
          message: "The same tool call changed its arguments.",
        };
      }
    }
    const replay = await this.replay(scope.run.id, digest);
    if (replay) {
      if (stableCall) {
        await this.rememberCall(scope.run.id, operationIdForCall(scope.run.id, stableCall), name, digest, args, replay);
      }
      return replay;
    }

    const operationId = stableCall ? operationIdForCall(scope.run.id, stableCall) : newOperationId();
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
      if (typeof args.notify === "string" && args.notify !== "always") {
        return {
          status: "unsupported",
          operation_id: operationId,
          tool: name,
          message: "Notify on change is not supported. Use always, or omit notify.",
        };
      }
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
    if (!origin && (name === "update_schedule" || name === "pause_schedule" || name === "resume_schedule" || name === "retarget_schedule")) {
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
    if (name === "retarget_schedule") return this.retarget(operationId, args, origin!);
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
    await this.noteSchedule(operationId, saved.id);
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
    await this.noteSchedule(operationId, saved.id);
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
    await this.noteSchedule(operationId, saved.id);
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

  private async retarget(
    operationId: string,
    args: Record<string, unknown>,
    origin: ScheduleOrigin,
  ): Promise<ScheduleToolReceipt> {
    const recipe = await this.requireRecipe(args.ref, "retarget_schedule");
    if ("receipt" in recipe) return { ...recipe.receipt, operation_id: operationId, tool: "retarget_schedule" };
    const conflict = await this.versionConflict(recipe.recipe.id, args.version, operationId, "retarget_schedule");
    if (conflict) return conflict;
    const current = flowConfigFromRecipe(recipe.recipe);
    const next = {
      app_id: origin.app_id,
      session_id: origin.session_id,
      ...(origin.request_id ? { request_id: origin.request_id } : {}),
    };
    if (sameReportTarget(current.report_to, next)) {
      return {
        status: "committed",
        operation_id: operationId,
        tool: "retarget_schedule",
        schedule_id: recipe.recipe.id,
        version: await this.versionOf(recipe.recipe.id),
        enabled: recipe.recipe.enabled !== false,
        timezone: current.trigger.timezone,
        ...(recipe.recipe.next_run_at ? { next_run_at: recipe.recipe.next_run_at } : {}),
        destination: "current_conversation",
        report_to: current.report_to ?? null,
      };
    }
    try {
      const saved = await this.work.patchFlowReportTarget(recipe.recipe.id, {
        expected_report_to: current.report_to ?? null,
        report_to: next,
      });
      await this.noteSchedule(operationId, saved.id);
      const version = await this.bumpVersion(saved.id);
      return {
        status: "committed",
        operation_id: operationId,
        tool: "retarget_schedule",
        schedule_id: saved.id,
        version,
        enabled: saved.config.enabled !== false,
        timezone: saved.config.trigger.timezone,
        ...(saved.next_run_at ? { next_run_at: saved.next_run_at } : {}),
        destination: "current_conversation",
        report_to: saved.config.report_to ?? null,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "The schedule destination changed.";
      const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : "";
      if (code === "daily_address_conflict" || message.includes("改过")) {
        return {
          status: "conflict",
          operation_id: operationId,
          tool: "retarget_schedule",
          schedule_id: recipe.recipe.id,
          version: await this.versionOf(recipe.recipe.id),
          message: "The schedule destination changed. Review the new version.",
        };
      }
      throw error;
    }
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

  private async requireRecipe(
    ref: unknown,
    tool: ScheduleToolName = "update_schedule",
  ): Promise<{ recipe: Recipe } | { receipt: ScheduleToolReceipt }> {
    if (typeof ref !== "string" || !ref.trim()) {
      return {
        receipt: {
          status: "needs_input",
          operation_id: newOperationId(),
          tool,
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
          tool,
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
    const authority = this.runtime.requireHost().get("authority");
    const stored = await authority.getScheduleToolVersion(this.runtime.orgId(), id);
    if (stored > 1) return stored;
    const raw = await authority.getUiPref(this.runtime.orgId(), versionKey(id));
    const value = raw ? Number(raw) : stored;
    return Number.isInteger(value) && value > 0 ? value : 1;
  }

  private async bumpVersion(id: string): Promise<number> {
    const next = (await this.versionOf(id)) + 1;
    await this.runtime.requireHost().get("authority").putScheduleToolVersion(
      this.runtime.orgId(),
      id,
      next,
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

  private async rememberCall(
    runId: string,
    operationId: string,
    tool: ScheduleToolName,
    digest: string,
    args: Record<string, unknown>,
    receipt: ScheduleToolReceipt,
  ): Promise<void> {
    if (await this.readOp(operationId)) return;
    const now = new Date().toISOString();
    await this.writeOp({
      operation_id: operationId,
      tool,
      run_id: runId,
      digest,
      args,
      receipt,
      ...(receipt.proposal_id ? { proposal_id: receipt.proposal_id } : {}),
      ...(receipt.schedule_id ? { schedule_id: receipt.schedule_id } : {}),
      created_at: now,
      updated_at: now,
    });
  }

  private async replay(runId: string, digest: string): Promise<ScheduleToolReceipt | undefined> {
    for (const stored of await this.listStored(runId)) {
      if (stored.digest !== digest) continue;
      const recovered = await this.recover(stored);
      return recovered.receipt;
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
    await this.writeOp({
      operation_id: operationId,
      tool,
      run_id: runId,
      digest,
      args,
      receipt: { status: "checking", operation_id: operationId, tool },
      created_at: now,
      updated_at: now,
    });
  }

  private async finish(operationId: string, receipt: ScheduleToolReceipt): Promise<void> {
    const stored = await this.readOp(operationId);
    if (!stored) return;
    stored.receipt = receipt;
    stored.updated_at = new Date().toISOString();
    if (receipt.proposal_id) stored.proposal_id = receipt.proposal_id;
    if (receipt.schedule_id) stored.schedule_id = receipt.schedule_id;
    await this.writeOp(stored);
  }

  private async noteSchedule(operationId: string, scheduleId: string): Promise<void> {
    const stored = await this.readOp(operationId);
    if (!stored) return;
    stored.schedule_id = scheduleId;
    stored.updated_at = new Date().toISOString();
    await this.writeOp(stored);
  }

  private async recover(stored: StoredOperation): Promise<StoredOperation> {
    if (stored.receipt.status !== "checking" || !stored.schedule_id) return stored;
    if (stored.tool === "run_schedule" || stored.tool === "list_schedules" || stored.tool === "get_schedule_history") {
      return stored;
    }
    const recipe = await this.recipe(stored.schedule_id);
    if (!recipe) return stored;
    const flow = flowConfigFromRecipe(recipe);
    const receipt: ScheduleToolReceipt = {
      status: "committed",
      operation_id: stored.operation_id,
      tool: stored.tool,
      schedule_id: recipe.id,
      version: await this.versionOf(recipe.id),
      enabled: recipe.enabled !== false,
      ...(flow.trigger.timezone ? { timezone: flow.trigger.timezone } : {}),
      ...(recipe.next_run_at ? { next_run_at: recipe.next_run_at } : {}),
      destination: flow.report_to ? "current_conversation" : undefined,
      report_to: flow.report_to ?? null,
    };
    await this.finish(stored.operation_id, receipt);
    return { ...stored, receipt };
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

  private async listStored(runId?: string): Promise<StoredOperation[]> {
    const authority = this.runtime.requireHost().get("authority");
    const orgId = this.runtime.orgId();
    const rows = (await authority.listScheduleToolOperations(orgId, runId)).map(fromOperationRecord);
    const seen = new Set(rows.map((row) => row.operation_id));
    const legacyIds = runId
      ? parseIds(await authority.getUiPref(orgId, runKey(runId)))
      : parseIds(await authority.getUiPref(orgId, "schedule-tool-ops"));
    for (const id of legacyIds) {
      if (seen.has(id)) continue;
      const legacy = await this.readOp(id);
      if (legacy) rows.push(legacy);
    }
    return rows;
  }

  private async readOp(id: string): Promise<StoredOperation | null> {
    const authority = this.runtime.requireHost().get("authority");
    const stored = await authority.getScheduleToolOperation(this.runtime.orgId(), id);
    if (stored) return fromOperationRecord(stored);
    const legacy = parseJson<StoredOperation>(
      await authority.getUiPref(this.runtime.orgId(), opKey(id)),
    );
    if (!legacy) return null;
    await this.writeOp(legacy);
    return legacy;
  }

  private async writeOp(stored: StoredOperation): Promise<void> {
    await this.runtime.requireHost().get("authority").putScheduleToolOperation(
      this.runtime.orgId(),
      toOperationRecord(stored),
    );
  }

  private async readProposal(id: string): Promise<StoredProposal | null> {
    const authority = this.runtime.requireHost().get("authority");
    const stored = await authority.getScheduleToolProposal(this.runtime.orgId(), id);
    if (stored) return fromProposalRecord(stored);
    const legacy = parseJson<StoredProposal>(
      await authority.getUiPref(this.runtime.orgId(), proposalKey(id)),
    );
    if (!legacy) return null;
    await this.writeProposal(legacy);
    return legacy;
  }

  private async writeProposal(proposal: StoredProposal): Promise<void> {
    await this.runtime.requireHost().get("authority").putScheduleToolProposal(
      this.runtime.orgId(),
      toProposalRecord(proposal),
    );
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

function toOperationRecord(stored: StoredOperation): ScheduleToolOperationRecord {
  return {
    operation_id: stored.operation_id,
    proposal_id: stored.proposal_id ?? null,
    tool: stored.tool,
    run_id: stored.run_id,
    digest: stored.digest,
    schedule_id: stored.schedule_id ?? stored.receipt.schedule_id ?? null,
    args: stored.args,
    receipt: stored.receipt as unknown as Record<string, unknown>,
    created_at: stored.created_at,
    updated_at: stored.updated_at,
  };
}

function fromOperationRecord(record: ScheduleToolOperationRecord): StoredOperation {
  return {
    operation_id: record.operation_id,
    ...(record.proposal_id ? { proposal_id: record.proposal_id } : {}),
    tool: record.tool as ScheduleToolName,
    run_id: record.run_id,
    digest: record.digest,
    ...(record.schedule_id ? { schedule_id: record.schedule_id } : {}),
    args: record.args,
    receipt: record.receipt as unknown as ScheduleToolReceipt,
    created_at: record.created_at,
    updated_at: record.updated_at,
  };
}

function toProposalRecord(proposal: StoredProposal): ScheduleToolProposalRecord {
  return {
    proposal_id: proposal.proposal_id,
    operation_id: proposal.operation_id,
    version: proposal.version,
    tool: proposal.tool,
    run_id: proposal.run_id,
    args: proposal.args,
    origin: proposal.origin as unknown as Record<string, unknown>,
    status: proposal.status,
    updated_at: new Date().toISOString(),
  };
}

function fromProposalRecord(record: ScheduleToolProposalRecord): StoredProposal {
  return {
    proposal_id: record.proposal_id,
    operation_id: record.operation_id,
    version: record.version,
    tool: record.tool as ScheduleToolName,
    run_id: record.run_id,
    args: record.args,
    origin: record.origin as unknown as ScheduleOrigin,
    status: record.status,
  };
}
