import { randomUUID } from "node:crypto";
import {
  isRecordClass,
  isThreadFacet,
  ConversationAttributeFilterError,
  normalizeRecipeMaxConcurrent,
  normalizeConversationAttributeFilter,
  normalizeRecipeTrigger,
  normalizeUnitKind,
  recipeMatchIsSpecific,
  recipeSpecificity,
  scheduledPullNextRun,
  visibleScopeMatch,
  type JsonValue,
  type Recipe,
  type RecipeMatch,
  type RecipeTrigger,
  type ReportTarget,
} from "@regenic/domain";
import { PersonalConnectorError } from "./personal-errors";

export interface RecipeInput {
  id?: string;
  name?: string;
  match?: RecipeMatch;
  trigger?: RecipeTrigger;
  executor_type?: string;
  executor_config?: Record<string, JsonValue>;
  can_write_back?: boolean;
  write_back_thread_id?: string | null;
  hide_on_success?: boolean;
  include_context?: boolean;
  unattended?: boolean;
  max_concurrent?: number | null;
  enabled?: boolean;
  /** `null` clears a saved receipt. Omitted keeps the one already stored. */
  report_to?: ReportTarget | null;
}

export function normalizeRecipe(
  input: RecipeInput,
  orgId: string,
  now: string,
  existing?: Recipe,
): Recipe {
  const name = (input.name ?? existing?.name ?? "").trim();
  if (!name) {
    throw new PersonalConnectorError("invalid_config", "Recipe name is required", 400);
  }
  const executor_type = (input.executor_type ?? existing?.executor_type ?? "").trim();
  if (!executor_type) {
    throw new PersonalConnectorError(
      "invalid_config",
      "executor_type is required",
      400,
    );
  }
  const match = normalizeMatch(input.match ?? existing?.match ?? {});
  const trigger = normalizeRecipeTrigger(input.trigger ?? existing?.trigger, match);
  if (trigger.kind === "attribute_change" && !match.attribute_filter) {
    throw new PersonalConnectorError(
      "invalid_config",
      "attribute_change recipes need an attribute filter",
      400,
    );
  }
  if (
    trigger.kind === "attribute_change" &&
    process.env.REGENIC_ATTRIBUTE_AUTOMATION === "0"
  ) {
    throw new PersonalConnectorError(
      "invalid_config",
      "Conversation column automation is disabled",
      409,
    );
  }
  if (recipeSpecificity(match) === 0 || !recipeMatchIsSpecific(match)) {
    throw new PersonalConnectorError(
      "invalid_config",
      "Recipe match needs a chat, an app, a task type, or all tasks",
      400,
    );
  }
  const pull = trigger.kind === "pull";
  const enabled = input.enabled ?? existing?.enabled ?? true;
  const max_concurrent = normalizeRecipeMaxConcurrent(
    input.max_concurrent === undefined ? existing?.max_concurrent : input.max_concurrent,
  );
  if (
    input.write_back_thread_id !== undefined &&
    input.write_back_thread_id !== null &&
    typeof input.write_back_thread_id !== "string"
  ) {
    throw new PersonalConnectorError(
      "invalid_config",
      "write_back_thread_id must be a conversation id",
      400,
    );
  }
  if (
    input.hide_on_success !== undefined &&
    typeof input.hide_on_success !== "boolean"
  ) {
    throw new PersonalConnectorError(
      "invalid_config",
      "hide_on_success must be a boolean",
      400,
    );
  }
  if (
    input.unattended !== undefined &&
    typeof input.unattended !== "boolean"
  ) {
    throw new PersonalConnectorError(
      "invalid_config",
      "unattended must be a boolean",
      400,
    );
  }
  const writeBackThreadId =
    input.write_back_thread_id === undefined
      ? existing?.write_back_thread_id
      : input.write_back_thread_id?.trim() || undefined;
  const receipt = reportReceipt(input.report_to, existing?.report_to);
  return {
    id: existing?.id ?? input.id?.trim() ?? `recipe-${randomUUID()}`,
    org_id: orgId,
    name,
    match,
    trigger,
    executor_type,
    executor_config: input.executor_config ?? existing?.executor_config ?? {},
    can_write_back: input.can_write_back ?? existing?.can_write_back ?? pull,
    ...(writeBackThreadId ? { write_back_thread_id: writeBackThreadId } : {}),
    hide_on_success:
      input.hide_on_success ??
      existing?.hide_on_success ??
      false,
    include_context: input.include_context ?? existing?.include_context ?? pull,
    unattended: input.unattended ?? existing?.unattended ?? true,
    enabled,
    ...(receipt ? { report_to: receipt } : {}),
    ...(max_concurrent ? { max_concurrent } : {}),
    ...(pull
      ? {
          next_run_at: scheduledPullNextRun(
            existing,
            { match, trigger, enabled },
            now,
          ),
        }
      : {}),
    created_at: existing?.created_at ?? now,
    updated_at: now,
  };
}

function reportReceipt(
  input: RecipeInput["report_to"],
  existing: Recipe["report_to"],
): Recipe["report_to"] | undefined {
  if (input === undefined) return existing;
  if (input === null) return undefined;
  const appId = input.app_id.trim();
  const sessionId = input.session_id.trim();
  if (!appId || !sessionId) {
    throw new PersonalConnectorError("invalid_config", "report_to needs app_id and session_id", 400);
  }
  const requestId = input.request_id?.trim();
  return { app_id: appId, session_id: sessionId, ...(requestId ? { request_id: requestId } : {}) };
}

export function normalizeMatch(match: RecipeMatch): RecipeMatch {
  let attribute_filter: RecipeMatch["attribute_filter"];
  try {
    attribute_filter = normalizeConversationAttributeFilter(match.attribute_filter);
  } catch (error) {
    if (error instanceof ConversationAttributeFilterError) {
      throw new PersonalConnectorError("invalid_config", error.message, 400);
    }
    throw error;
  }
  for (const key of ["text_contains", "text_excludes", "title_contains", "title_excludes"] as const) {
    if (
      match[key] !== undefined &&
      (typeof match[key] !== "string" || !match[key]?.trim())
    ) {
      throw new PersonalConnectorError(
        "invalid_config",
        `${key} must be a non-empty string`,
        400,
      );
    }
  }
  const record_class = match.record_class;
  if (record_class !== undefined && !isRecordClass(record_class)) {
    throw new PersonalConnectorError(
      "invalid_config",
      "record_class is not a closed class",
      400,
    );
  }
  const thread_facet = match.thread_facet;
  if (thread_facet !== undefined && !isThreadFacet(thread_facet)) {
    throw new PersonalConnectorError(
      "invalid_config",
      "thread_facet is not a closed facet",
      400,
    );
  }
  const unit_kind = normalizeUnitKind(match.unit_kind);
  return visibleScopeMatch({
    ...(record_class ? { record_class } : {}),
    ...(thread_facet ? { thread_facet } : {}),
    ...(match.source?.trim() ? { source: match.source.trim() } : {}),
    ...(match.thread_id?.trim() ? { thread_id: match.thread_id.trim() } : {}),
    ...(unit_kind ? { unit_kind } : {}),
    ...(match.text_contains !== undefined ? { text_contains: match.text_contains } : {}),
    ...(match.text_excludes !== undefined ? { text_excludes: match.text_excludes } : {}),
    ...(match.title_contains !== undefined ? { title_contains: match.title_contains } : {}),
    ...(match.title_excludes !== undefined ? { title_excludes: match.title_excludes } : {}),
    ...(attribute_filter ? { attribute_filter } : {}),
  });
}
