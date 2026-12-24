import { Inject, Injectable, forwardRef } from "@nestjs/common";
import type { Recipe } from "@regenic/domain";
import { PersonalRuntimeService } from "./personal-runtime.service";
import { PersonalWorkService } from "./personal-work.service";
import { ScheduleOperationService } from "./schedule-operation.service";
import {
  newOperationId,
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
    return {
      status: "committed",
      operation_id: operationId,
      tool: "list_schedules",
      schedules,
    };
  }

  async history(operationId: string, args: Record<string, unknown>): Promise<ScheduleToolReceipt> {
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
