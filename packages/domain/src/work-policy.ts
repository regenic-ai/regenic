import { randomUUID } from "node:crypto";
import {
  resultText,
  runResultFace,
  workOutboundReply,
  type ExecutorRunHandle,
} from "./executor";
import {
  recipeAllowsBind,
  recipeAllowsPushDispatch,
  recipeMatchIsSpecific,
  recipeWantsCoalesce,
  recipeWantsWriteBack,
} from "./recipe-trigger";
import { recordClassFromType, type RecordClass } from "./record-class";
import { readHeldSource } from "./run-item";
import { recipeMatches, recipeSpecificity, type RecipeSubject } from "./recipe-match";
import { normalizeUnitKind } from "./unit-kind";
import type { PromptAnswer, ThreadPrompt } from "./thread-surface";
import {
  mergeThreadFacet,
  projectThreadFacet,
  type ThreadFacet,
} from "./thread-facet";
import { deliveryFaceOf } from "./work-delivery";
import {
  isActiveWorkStatus,
  type Recipe,
  type WorkDelivery,
  type WorkFace,
  type WorkItem,
  type WorkItemStatus,
  type WorkRun,
  type WorkRunStatus,
} from "./work";

export function shouldOpenWorkItem(input: {
  record_class: RecordClass;
  recipe?: Recipe;
}): boolean {
  if (input.record_class === "task") {
    return true;
  }
  return input.recipe !== undefined && recipeAllowsPushDispatch(input.recipe);
}

export function workSubjectFromEvent(input: {
  type?: string;
  source: string;
  thread_id: string;
  unit_kind?: string;
  await_reply?: boolean;
  prompts?: boolean;
  hint?: ThreadFacet;
  prior_facet?: ThreadFacet;
  body_text?: string;
  title?: string;
  attributes?: Readonly<Record<string, string>> | null;
}): RecipeSubject | undefined {
  const record_class = recordClassFromType(input.type);
  if (!record_class) {
    return undefined;
  }
  const projected = projectThreadFacet({
    record_class,
    type: input.type,
    prompts: input.prompts,
    hint: input.hint,
  });
  const unit_kind = normalizeUnitKind(input.unit_kind);
  return {
    record_class,
    thread_facet: mergeThreadFacet(input.prior_facet, projected),
    source: input.source,
    thread_id: input.thread_id,
    body_text: input.body_text,
    title: input.title,
    attributes: input.attributes,
    ...(unit_kind ? { unit_kind } : {}),
  };
}

export function openOrUpdateWorkItem(input: {
  existing?: WorkItem | null;
  org_id: string;
  subject: RecipeSubject;
  head_event_id?: string;
  recipe?: Recipe;
  now: string;
}): WorkItem | undefined {
  if (!shouldOpenWorkItem({ record_class: input.subject.record_class, recipe: input.recipe })) {
    return input.existing ?? undefined;
  }
  const current = input.existing;
  const unit_key = input.head_event_id ?? current?.unit_key ?? `job:${input.subject.thread_id}`;
  if (current && isActiveWorkStatus(current.status)) {
    if (
      !recipeWantsCoalesce(input.recipe) &&
      input.head_event_id &&
      input.head_event_id !== current.head_event_id
    ) {
      return {
        id: `work-${randomUUID()}`,
        org_id: input.org_id,
        thread_id: input.subject.thread_id,
        unit_key,
        head_event_id: input.head_event_id,
        record_class: input.subject.record_class,
        thread_facet: input.subject.thread_facet,
        status: "open",
        recipe_id: input.recipe?.id,
        created_at: input.now,
        updated_at: input.now,
      };
    }
    const next = {
      ...current,
      record_class: input.subject.record_class,
      thread_facet: input.subject.thread_facet,
      recipe_id: input.recipe?.id ?? current.recipe_id,
      updated_at: input.now,
    };
    if (
      next.head_event_id === current.head_event_id &&
      next.record_class === current.record_class &&
      next.thread_facet === current.thread_facet &&
      next.recipe_id === current.recipe_id
    ) {
      return current;
    }
    return next;
  }
  if (current && current.head_event_id && current.head_event_id === input.head_event_id) {
    return current;
  }
  if (current && !input.head_event_id) {
    return current;
  }
  return {
    id: `work-${randomUUID()}`,
    org_id: input.org_id,
    thread_id: input.subject.thread_id,
    unit_key,
    head_event_id: input.head_event_id,
    record_class: input.subject.record_class,
    thread_facet: input.subject.thread_facet,
    status: "open",
    recipe_id: input.recipe?.id,
    created_at: input.now,
    updated_at: input.now,
  };
}

export function selectRecipeForSubject(
  recipes: Recipe[],
  subject: RecipeSubject,
): Recipe | undefined {
  const hits = recipes
    .filter(
      (recipe) => recipeAllowsBind(recipe) && recipeMatches(recipe.match, subject, recipe.trigger.kind),
    )
    .sort((left, right) => {
      const bySpec =
        recipeSpecificity(right.match) - recipeSpecificity(left.match);
      if (bySpec !== 0) {
        return bySpec;
      }
      const byPush =
        Number(recipeAllowsPushDispatch(right)) -
        Number(recipeAllowsPushDispatch(left));
      if (byPush !== 0) {
        return byPush;
      }
      return left.id < right.id ? -1 : 1;
    });
  const matched = hits[0];
  if (!matched || !recipeMatchIsSpecific(matched.match)) {
    return undefined;
  }
  return matched;
}

export function isAbandonedWorkItem(
  status: WorkItemStatus | null | undefined,
): boolean {
  return status === "skipped";
}

export function shouldRefreshActiveRun(status: WorkItemStatus): boolean {
  return !isAbandonedWorkItem(status);
}

export function workRunNeedsStartConfirmation(run: Pick<WorkRun, "start_state">): boolean {
  return run.start_state === "pending" || run.start_state === "uncertain";
}

export function cancelWorkRun<T extends { status: WorkRunStatus; updated_at: string }>(
  run: T,
  now: string,
): T {
  return { ...run, status: "cancelled", start_state: undefined, updated_at: now };
}

export function workStatusFromRun(status: WorkRunStatus): WorkItemStatus {
  switch (status) {
    case "waiting_human":
      return "waiting_human";
    case "completed":
      return "done";
    case "failed":
      return "failed";
    case "cancelled":
      return "skipped";
    default:
      return "running";
  }
}

export function shouldWriteBackHandle(
  handle: Pick<ExecutorRunHandle, "status" | "result">,
  canWriteBack: boolean,
): boolean {
  return handle.status === "completed" && canWriteBack;
}

export function failedWorkStart(input: {
  item: WorkItem;
  recipe: Recipe;
  error: string;
  now: string;
}): WorkRun {
  return {
    id: `run-${randomUUID()}`,
    org_id: input.item.org_id,
    work_item_id: input.item.id,
    recipe_id: input.recipe.id,
    executor_type: input.recipe.executor_type,
    status: "failed",
    result: { summary: input.error, kind: "error", reason: input.error },
    created_at: input.now,
    updated_at: input.now,
  };
}

export function matchWriteBackPrompt(
  prompts: readonly ThreadPrompt[],
  summary: string,
  labelsFor: (label: string) => readonly string[] = writeBackExactLabels,
): PromptAnswer | undefined {
  const candidates = writeBackConclusionLines(summary);
  if (candidates.length === 0) {
    return undefined;
  }
  for (const prompt of prompts) {
    const question = prompt.questions[0];
    const options = question?.options ?? [];
    for (const candidate of candidates) {
      const matched = options.find((option) =>
        labelsFor(option.label).includes(candidate),
      );
      if (matched && question && question.id && question.read_only !== true) {
        const comment = writeBackComment(summary);
        return {
          prompt_id: prompt.prompt_id,
          answers: [{ id: question.id, selected: [matched.label] }],
          ...(comment ? { comment } : {}),
        };
      }
    }
  }
  return undefined;
}

export function writeBackExactLabels(label: string): string[] {
  const trimmed = label.trim();
  return trimmed ? [trimmed] : [];
}

function writeBackConclusionLines(summary: string): string[] {
  const text = summary.trim();
  if (!text) {
    return [];
  }
  const firstLine = text.split(/\r?\n/, 1)[0]?.trim() ?? "";
  return firstLine && firstLine !== text ? [text, firstLine] : [text];
}

const WHY_PREFIX = /^(?:why|原因)\s*[:：]\s*/i;

/** Text after the first line of the executor conclusion. */
function writeBackComment(summary: string): string | undefined {
  const text = summary.trim();
  const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
  const rest = text.slice(firstLine.length).trim();
  if (!rest) {
    return undefined;
  }
  const stripped = rest.replace(WHY_PREFIX, "").trim();
  return stripped || undefined;
}

export function workStatusFromHandle(
  handle: ExecutorRunHandle,
): WorkItemStatus {
  return workStatusFromRun(handle.status);
}

export function hiddenExecutorThreadIds(
  items: WorkItem[],
  runs: WorkRun[],
): Set<string> {
  const sources = new Set(items.map((item) => item.thread_id));
  const hidden = new Set<string>();
  for (const run of runs) {
    if (run.agent_thread_id && !sources.has(run.agent_thread_id)) {
      hidden.add(run.agent_thread_id);
    }
  }
  return hidden;
}

export function automaticWorkCompletionReady(
  item: WorkItem,
  run?: WorkRun | null,
  delivery?: WorkDelivery | null,
): boolean {
  if (!run || run.completion_policy_version !== 1 || run.status !== "completed"
    || run.start_state === "pending" || run.start_state === "uncertain"
    || !run.external_run_id || item.status !== "done"
    || item.current_run_id !== run.id || item.org_id !== run.org_id
    || item.id !== run.work_item_id || item.recipe_id !== run.recipe_id) return false;
  const reply = workOutboundReply(resultText(run.result), {
    protocol: run.reply_protocol !== false,
  });
  if (reply.kind === "hold") return false;
  // A quiet check has nothing to send, including a timer run with no triggering message.
  if (run.write_back_required === false || reply.kind === "silent") {
    return true;
  }
  if (!item.head_event_id) return false;
  return run.write_back_required === true && Boolean(
    delivery && delivery.org_id === item.org_id && delivery.work_item_id === item.id
    && delivery.run_id === run.id && delivery.status === "acked" && delivery.write_back === "sent",
  );
}

export function applyHeldSource(
  face: WorkFace,
  body: unknown,
  status: string,
): WorkFace {
  if (status !== "running") return face;
  const claim = readHeldSource(body);
  if (!claim) return face;
  return {
    ...face,
    output_state: "unresolved",
    source_thread_id: claim.threadId,
  };
}

export function workFaceOf(
  item: WorkItem,
  recipe?: Recipe | null,
  run?: WorkRun | null,
  delivery?: WorkDelivery | null,
): WorkFace {
  const outcome = run ? runResultFace(run) : {};
  const result_summary = outcome.text;
  const delivery_face = deliveryFaceOf(delivery);
  const needsOperator = workOutboundReply(result_summary, {
    protocol: run?.reply_protocol !== false,
  }).kind === "hold";
  return {
    id: item.id,
    status: item.status,
    version: item.version ?? 0,
    recipe_id: item.recipe_id,
    executor_type: run?.executor_type ?? recipe?.executor_type,
    ...(run?.start_state ? { start_state: run.start_state } : {}),
    ...(run ? { run_id: run.id } : {}),
    ...(run ? { run_version: run.version ?? 0 } : {}),
    ...(item.acknowledged_run_id ? { acknowledged_run_id: item.acknowledged_run_id } : {}),
    ...(automaticWorkCompletionReady(item, run, delivery) ? { auto_completed: true } : {}),
    agent_thread_id: run?.agent_thread_id,
    head_event_id: item.head_event_id,
    can_write_back: run?.write_back_required ?? (recipe ? recipeWantsWriteBack(recipe) : undefined),
    has_result: Boolean(result_summary || outcome.failure_reason),
    ...(needsOperator ? { needs_operator: true } : {}),
    ...(outcome.kind ? { result_kind: outcome.kind } : {}),
    ...(result_summary ? { result_summary } : {}),
    ...(outcome.failure_reason ? { failure_reason: outcome.failure_reason } : {}),
    ...(delivery_face ? { delivery: delivery_face } : {}),
    updated_at: item.updated_at,
  };
}
