import { Inject, Injectable, forwardRef } from "@nestjs/common";
import type { Recipe } from "@regenic/domain";
import { PersonalRuntimeService } from "./personal-runtime.service";
import { PersonalWorkService } from "./personal-work.service";
import { ScheduleOperationService } from "./schedule-operation.service";
import {
  newOperationId,
  pageLimit,
  summarizeRecipe,
  type ScheduleOrigin,
  type ScheduleToolName,
  type ScheduleToolReceipt,
} from "./schedule-tools";

@Injectable()
export class ScheduleQueryService {
  constructor(
    @Inject(PersonalRuntimeService)
    private readonly runtime: PersonalRuntimeService,
    @Inject(forwardRef(() => PersonalWorkService))
    private readonly work: PersonalWorkService,
    @Inject(ScheduleOperationService)
    private readonly operations: ScheduleOperationService,
  ) {}

  async list(
    operationId: string,
    args: Record<string, unknown>,
    origin?: ScheduleOrigin,
  ): Promise<ScheduleToolReceipt> {
    const flows = await this.work.listFlows();
    const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
    const state = args.state === "enabled" || args.state === "paused" ? args.state : "all";
    const schedules = [];
    for (const flow of flows) {
      if (flow.id.startsWith("system:")) continue;
      if (state === "enabled" && flow.config.enabled === false) continue;
      if (state === "paused" && flow.config.enabled !== false) continue;
      if (query && !`${flow.name} ${JSON.stringify(flow.config)}`.toLowerCase().includes(query)) continue;
      const recipe = await this.operations.recipe(flow.id);
      if (!recipe) continue;
      schedules.push(summarizeRecipe(recipe, await this.operations.versionOf(recipe.id), origin));
    }
    schedules.sort((left, right) => left.ref.localeCompare(right.ref));
    const cursor = typeof args.cursor === "string" ? args.cursor.trim() : "";
    const cursorIndex = cursor ? schedules.findIndex((row) => row.ref === cursor) : -1;
    if (cursor && cursorIndex < 0) {
      return {
        status: "rejected",
        operation_id: operationId,
        tool: "list_schedules",
        message: "Invalid schedule cursor",
      };
    }
    const start = cursor ? cursorIndex + 1 : 0;
    const limit = pageLimit(args.limit);
    const page = schedules.slice(Math.max(start, 0), Math.max(start, 0) + limit);
    const next = schedules[Math.max(start, 0) + limit];
    return {
      status: "committed",
      operation_id: operationId,
      tool: "list_schedules",
      schedules: page,
      ...(next ? { next_cursor: page[page.length - 1]?.ref } : {}),
    };
  }

  async history(operationId: string, args: Record<string, unknown>): Promise<ScheduleToolReceipt> {
    const recipe = await this.requireRecipe(args.ref, "get_schedule_history");
    if ("receipt" in recipe) return { ...recipe.receipt, operation_id: operationId, tool: "get_schedule_history" };
    const limit = pageLimit(args.limit, 5);
    const cursor = typeof args.cursor === "string" ? args.cursor.trim() : "";
    let history;
    try {
      history = await this.work.recipeActivity(recipe.recipe.id, limit + 1, cursor || undefined);
    } catch (error) {
      if (cursor && error instanceof Error && error.message === "Invalid history cursor") {
        return {
          status: "rejected",
          operation_id: operationId,
          tool: "get_schedule_history",
          schedule_id: recipe.recipe.id,
          message: error.message,
        };
      }
      throw error;
    }
    const runs = Array.isArray(history.recent_runs) ? history.recent_runs : [];
    const page = runs.slice(0, limit);
    const next = runs[limit];
    return {
      status: "committed",
      operation_id: operationId,
      tool: "get_schedule_history",
      schedule_id: recipe.recipe.id,
      history: { ...history, recent_runs: page },
      ...(next ? { next_cursor: historyRunId(page[page.length - 1]) } : {}),
    };
  }

  async requireRecipe(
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
    const recipe = await this.operations.recipe(ref.trim());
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

  async listRecipes(): Promise<Recipe[]> {
    return this.runtime.requireHost().get("authority").listRecipes(this.runtime.orgId());
  }
}

function historyRunId(row: unknown): string {
  if (!row || typeof row !== "object") return "";
  const record = row as { id?: unknown; run_id?: unknown; run?: { id?: unknown } };
  if (typeof record.run_id === "string") return record.run_id;
  if (typeof record.id === "string") return record.id;
  return typeof record.run?.id === "string" ? record.run.id : "";
}
