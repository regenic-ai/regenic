import { Inject, Injectable, forwardRef } from "@nestjs/common";
import { flowConfigFromRecipe, sameReportTarget } from "@regenic/domain";
import type { AgentContextScope } from "./personal-agent-context-access.service";
import { PersonalRuntimeService } from "./personal-runtime.service";
import { PersonalWorkService } from "./personal-work.service";
import { ScheduleOperationService } from "./schedule-operation.service";
import { ScheduleQueryService } from "./schedule-query.service";
import {
  defaultScheduleZone,
  flowFromSchedule,
  parseScheduleArg,
  similarRecipes,
  type ScheduleOrigin,
  type ScheduleToolReceipt,
} from "./schedule-tools";

@Injectable()
export class ScheduleCommandService {
  constructor(
    @Inject(PersonalRuntimeService)
    private readonly runtime: PersonalRuntimeService,
    @Inject(forwardRef(() => PersonalWorkService))
    private readonly work: PersonalWorkService,
    @Inject(ScheduleOperationService)
    private readonly operations: ScheduleOperationService,
    @Inject(ScheduleQueryService)
    private readonly queries: ScheduleQueryService,
  ) {}

  async create(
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
    const parsed = parseScheduleArg(args.schedule, defaultScheduleZone());
    if (parsed.unsupported) {
      return {
        status: "unsupported",
        operation_id: operationId,
        tool: "create_schedule",
        message: parsed.unsupported,
      };
    }
    if (parsed.missing_time || !parsed.schedule) {
      const proposal = await this.operations.openProposal(scope.run.id, operationId, "create_schedule", args, origin);
      return {
        status: "needs_input",
        operation_id: operationId,
        proposal_id: proposal.proposal_id,
        tool: "create_schedule",
        version: proposal.version,
        question: "What time should this run?",
        ...(typeof proposal.args.expires_at === "string" ? { expires_at: proposal.args.expires_at } : {}),
      };
    }
    const recipes = await this.queries.listRecipes();
    const similar = similarRecipes(recipes, origin, instruction);
    if (similar.length > 0 && args.confirm_create !== true) {
      const existing = similar[0]!;
      const proposal = await this.operations.openProposal(scope.run.id, operationId, "create_schedule", {
        ...args,
        similar_id: existing.id,
        target_version: await this.operations.versionOf(existing.id),
      }, origin);
      const paused = existing.enabled === false;
      return {
        status: "needs_confirmation",
        operation_id: operationId,
        proposal_id: proposal.proposal_id,
        tool: "create_schedule",
        version: proposal.version,
        question: paused ? "A similar paused schedule already exists." : "A similar schedule already exists.",
        choices: [
          { id: "keep", label: "Keep the existing schedule" },
          ...(paused ? [{ id: "resume", label: "Resume the existing schedule" }] : []),
          { id: "edit", label: "Update the existing schedule" },
          { id: "create", label: "Create another schedule" },
          { id: "cancel", label: "Cancel" },
        ],
        schedule_id: existing.id,
        similar_id: existing.id,
        changes: {
          ...(typeof args.title === "string" ? { title: args.title } : {}),
          instruction,
          ...(parsed.schedule ? { schedule: parsed.schedule } : {}),
        },
        expected_destination: origin,
        ...(typeof proposal.args.expires_at === "string" ? { expires_at: proposal.args.expires_at } : {}),
      };
    }
    return this.commitCreate(scope.run.id, operationId, args, origin, scope.run.executor_type);
  }

  async commitCreate(
    runId: string,
    operationId: string,
    args: Record<string, unknown>,
    origin: ScheduleOrigin,
    executorType?: string,
  ): Promise<ScheduleToolReceipt> {
    const parsed = parseScheduleArg(args.schedule, defaultScheduleZone());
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
    await this.operations.noteSchedule(operationId, saved.id);
    const version = await this.operations.bumpVersion(saved.id);
    const created = await this.operations.recipe(saved.id);
    if (!created) {
      return {
        status: "checking",
        operation_id: operationId,
        tool: "create_schedule",
        schedule_id: saved.id,
        message: "The schedule was saved. Checking the stored result.",
      };
    }
    return this.operations.writeReceipt(operationId, "create_schedule", created, version, origin, saved.next_run_at);
  }

  async update(
    operationId: string,
    args: Record<string, unknown>,
    origin?: ScheduleOrigin,
  ): Promise<ScheduleToolReceipt> {
    const recipe = await this.queries.requireRecipe(args.ref);
    if ("receipt" in recipe) return { ...recipe.receipt, operation_id: operationId, tool: "update_schedule" };
    const current = flowConfigFromRecipe(recipe.recipe);
    let next = { ...current, handler: { ...current.handler } };
    if (typeof args.instruction === "string" && args.instruction.trim() && next.handler.kind === "agent") {
      next = { ...next, handler: { ...next.handler, task: args.instruction.trim() } };
    }
    if (args.schedule !== undefined) {
      const parsed = parseScheduleArg(args.schedule, current.trigger.timezone || defaultScheduleZone());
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
    const claimed = await this.operations.claimVersion(
      recipe.recipe.id,
      args.version,
      operationId,
      "update_schedule",
    );
    if ("receipt" in claimed) return claimed.receipt;
    let saved: Awaited<ReturnType<PersonalWorkService["putFlow"]>>;
    try {
      saved = await this.work.putFlow({
        ...(typeof args.title === "string" && args.title.trim() ? { name: args.title.trim() } : {}),
        config: next,
      }, recipe.recipe.id, { expected_recipe: recipe.recipe });
    } catch (error) {
      if (error && typeof error === "object" && "code" in error
        && String((error as { code?: unknown }).code) === "recipe_conflict") {
        return {
          status: "conflict",
          operation_id: operationId,
          tool: "update_schedule",
          schedule_id: recipe.recipe.id,
          version: await this.operations.versionOf(recipe.recipe.id),
          message: "The schedule changed. Review the new version.",
        };
      }
      throw error;
    }
    await this.operations.noteSchedule(operationId, saved.id);
    const updated = await this.operations.recipe(saved.id);
    if (!updated) {
      return {
        status: "checking",
        operation_id: operationId,
        tool: "update_schedule",
        schedule_id: saved.id,
        message: "The schedule was saved. Checking the stored result.",
      };
    }
    return this.operations.writeReceipt(operationId, "update_schedule", updated, claimed.version, origin, saved.next_run_at);
  }

  async setEnabled(
    operationId: string,
    args: Record<string, unknown>,
    enabled: boolean,
    origin?: ScheduleOrigin,
  ): Promise<ScheduleToolReceipt> {
    const tool = enabled ? "resume_schedule" : "pause_schedule";
    const recipe = await this.queries.requireRecipe(args.ref);
    if ("receipt" in recipe) return { ...recipe.receipt, operation_id: operationId, tool };
    const current = flowConfigFromRecipe(recipe.recipe);
    const claimed = await this.operations.claimVersion(recipe.recipe.id, args.version, operationId, tool);
    if ("receipt" in claimed) return claimed.receipt;
    let saved: Awaited<ReturnType<PersonalWorkService["putFlow"]>>;
    try {
      saved = await this.work.putFlow({
        config: { ...current, enabled },
        ...(!enabled && args.queue === "clear" ? { queue: "clear" } : {}),
      }, recipe.recipe.id, { expected_recipe: recipe.recipe });
    } catch (error) {
      if (error && typeof error === "object" && "code" in error
        && String((error as { code?: unknown }).code) === "recipe_conflict") {
        return {
          status: "conflict",
          operation_id: operationId,
          tool,
          schedule_id: recipe.recipe.id,
          version: await this.operations.versionOf(recipe.recipe.id),
          message: "The schedule changed. Review the new version.",
        };
      }
      throw error;
    }
    await this.operations.noteSchedule(operationId, saved.id);
    const updated = await this.operations.recipe(saved.id);
    if (!updated) {
      return {
        status: "checking",
        operation_id: operationId,
        tool,
        schedule_id: saved.id,
        message: "The schedule was saved. Checking the stored result.",
      };
    }
    return this.operations.writeReceipt(operationId, tool, updated, claimed.version, origin, saved.next_run_at);
  }

  async retarget(
    operationId: string,
    args: Record<string, unknown>,
    origin: ScheduleOrigin,
  ): Promise<ScheduleToolReceipt> {
    const recipe = await this.queries.requireRecipe(args.ref, "retarget_schedule");
    if ("receipt" in recipe) return { ...recipe.receipt, operation_id: operationId, tool: "retarget_schedule" };
    const conflict = await this.operations.versionConflict(recipe.recipe.id, args.version, operationId, "retarget_schedule");
    if (conflict) return conflict;
    const current = flowConfigFromRecipe(recipe.recipe);
    const next = {
      app_id: origin.app_id,
      session_id: origin.session_id,
      ...(origin.request_id ? { request_id: origin.request_id } : {}),
    };
    if (sameReportTarget(current.report_to, next)) {
      return this.operations.writeReceipt(
        operationId,
        "retarget_schedule",
        recipe.recipe,
        await this.operations.versionOf(recipe.recipe.id),
        origin,
        recipe.recipe.next_run_at,
      );
    }
    const claimed = await this.operations.claimVersion(
      recipe.recipe.id,
      args.version,
      operationId,
      "retarget_schedule",
    );
    if ("receipt" in claimed) return claimed.receipt;
    try {
      const saved = await this.work.patchFlowReportTarget(recipe.recipe.id, {
        expected_report_to: current.report_to ?? null,
        report_to: next,
      });
      await this.operations.noteSchedule(operationId, saved.id);
      const updated = await this.operations.recipe(saved.id);
      if (!updated) {
        return {
          status: "checking",
          operation_id: operationId,
          tool: "retarget_schedule",
          schedule_id: saved.id,
          message: "The schedule was saved. Checking the stored result.",
        };
      }
      return this.operations.writeReceipt(
        operationId,
        "retarget_schedule",
        updated,
        claimed.version,
        origin,
        saved.next_run_at,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : "The schedule destination changed.";
      const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : "";
      if (code === "daily_address_conflict" || message.includes("改过")) {
        return {
          status: "conflict",
          operation_id: operationId,
          tool: "retarget_schedule",
          schedule_id: recipe.recipe.id,
          version: await this.operations.versionOf(recipe.recipe.id),
          message: "The schedule destination changed. Review the new version.",
        };
      }
      throw error;
    }
  }

  async trial(
    operationId: string,
    args: Record<string, unknown>,
    origin?: ScheduleOrigin,
  ): Promise<ScheduleToolReceipt> {
    const recipe = await this.queries.requireRecipe(args.ref);
    if ("receipt" in recipe) return { ...recipe.receipt, operation_id: operationId, tool: "run_schedule" };
    const started = await this.work.tryRecipe(recipe.recipe.id, {});
    return {
      ...await this.operations.writeReceipt(
        operationId,
        "run_schedule",
        recipe.recipe,
        await this.operations.versionOf(recipe.recipe.id),
        origin,
        recipe.recipe.next_run_at,
      ),
      trial: {
        ...(started.run?.id ? { run_id: started.run.id } : {}),
        ...(started.work_item?.id ? { work_item_id: started.work_item.id } : {}),
      },
      message: "Trial recorded separately from the next occurrence.",
    };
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
}
