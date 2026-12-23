import {
  currentJobOnSession,
  deliveryNeedsAttention,
  recipeSweepPolicy,
  recipeSweepWaits,
  applyHeldSource,
  workFaceOf,
  type AttentionClass,
  type RecordClass,
  type Recipe,
  type ThreadFacet,
  type ThreadPrompt,
  type WorkDelivery,
  type WorkFace,
  type WorkItem,
  type WorkRun,
} from "@regenic/domain";

export interface WorkInboxFace {
  record_class: RecordClass;
  thread_facet: ThreadFacet;
  attention: AttentionClass;
  work?: WorkFace;
  agent_thread_id?: string;
  extra_prompts?: ThreadPrompt[];
  /** Every job on the conversation, not the card currently in front. */
  sweep: ReturnType<typeof recipeSweepPolicy>;
  /** Scheduled rules that have run here, or were told to stop. One entry each. */
  pull_follows?: Array<{
    recipe_id: string;
    name: string;
    stopped: boolean;
    /** This rule already has a run on this conversation, so this beat waits. */
    running: boolean;
  }>;
}

export function workInboxFaces(input: {
  threadIds: string[];
  items: WorkItem[];
  runs: WorkRun[];
  recipes: Recipe[];
  deliveries: WorkDelivery[];
  extraPrompts?: ReadonlyMap<string, ThreadPrompt[]>;
  /** Newest source item body, keyed by run id. */
  sources?: ReadonlyMap<string, Record<string, unknown>>;
  /** Keys are `recipeId` + NUL + `threadId`. */
  stops?: ReadonlySet<string>;
}): Map<string, WorkInboxFace> {
  const recipesById = new Map(input.recipes.map((recipe) => [recipe.id, recipe]));
  const runsById = new Map(input.runs.map((run) => [run.id, run]));
  const deliveriesByItem = new Map<string, WorkDelivery[]>();
  for (const delivery of input.deliveries) {
    const rows = deliveriesByItem.get(delivery.work_item_id) ?? [];
    rows.push(delivery);
    deliveriesByItem.set(delivery.work_item_id, rows);
  }
  const jobsByThread = new Map<string, WorkItem[]>();
  for (const item of input.items) {
    const list = jobsByThread.get(item.thread_id);
    if (list) {
      list.push(item);
    } else {
      jobsByThread.set(item.thread_id, [item]);
    }
  }
  const faces = new Map<string, WorkInboxFace>();
  for (const threadId of new Set(input.threadIds)) {
    const item = currentJobOnSession(input.items, threadId);
    if (!item) {
      continue;
    }
    const recipe = item.recipe_id ? recipesById.get(item.recipe_id) : undefined;
    const run = item.current_run_id ? runsById.get(item.current_run_id) : undefined;
    const deliveries = deliveriesByItem.get(item.id) ?? [];
    const delivery = deliveries.find((row) => row.run_id
      ? row.run_id === item.current_run_id : run?.write_back_required === undefined);
    const work = applyHeldSource(
      workFaceOf(item, recipe, run, delivery),
      run ? input.sources?.get(run.id) : undefined,
      item.status,
    );
    const persistedPrompts = run && (run.status === "running" || run.status === "waiting_human")
      ? run.prompts ?? []
      : [];
    const extraPrompts = mergePrompts(
      run?.agent_thread_id && (run.status === "running" || run.status === "waiting_human")
        ? input.extraPrompts?.get(run.agent_thread_id) ?? []
        : [],
      persistedPrompts,
    );
    const unresolvedHistory = deliveries.some((row) => row !== delivery && row.status !== "acked");
    const jobs = jobsByThread.get(threadId) ?? [];
    const follows = pullFollowsOf(threadId, jobs, recipesById, input.stops);
    faces.set(threadId, {
      record_class: item.record_class,
      thread_facet: item.thread_facet,
      attention: unresolvedHistory ? "waiting_you"
        : attentionForWork(work, extraPrompts.length),
      work,
      agent_thread_id: run?.agent_thread_id,
      ...(extraPrompts.length > 0 ? { extra_prompts: extraPrompts } : {}),
      sweep: recipeSweepPolicy(jobs),
      ...(follows.length > 0 ? { pull_follows: follows } : {}),
    });
  }
  return faces;
}

function mergePrompts(
  first: readonly ThreadPrompt[],
  second: readonly ThreadPrompt[],
): ThreadPrompt[] {
  const seen = new Set<string>();
  return [...first, ...second].filter((prompt) => {
    if (seen.has(prompt.prompt_id)) return false;
    seen.add(prompt.prompt_id);
    return true;
  });
}

function pullFollowsOf(
  threadId: string,
  jobs: readonly WorkItem[],
  recipesById: Map<string, Recipe>,
  stops?: ReadonlySet<string>,
): Array<{ recipe_id: string; name: string; stopped: boolean; running: boolean }> {
  const ids = new Set<string>();
  for (const job of jobs) {
    const recipeId = job.recipe_id?.trim();
    const bound = recipeId ? recipesById.get(recipeId) : undefined;
    if (recipeId && bound?.trigger?.kind === "pull") {
      ids.add(recipeId);
    }
  }
  for (const recipe of recipesById.values()) {
    if (recipe.trigger?.kind === "pull" && stops?.has(`${recipe.id}\0${threadId}`)) {
      ids.add(recipe.id);
    }
  }
  return [...ids].map((recipeId) => ({
    recipe_id: recipeId,
    name: recipesById.get(recipeId)?.name.trim() || recipeId,
    stopped: stops?.has(`${recipeId}\0${threadId}`) === true,
    running: jobs.some((job) =>
      job.recipe_id?.trim() === recipeId && recipeSweepWaits(job.status)),
  })).sort((left, right) => {
    if (left.name !== right.name) {
      return left.name < right.name ? -1 : 1;
    }
    return left.recipe_id < right.recipe_id ? -1 : 1;
  });
}

export function attentionForWork(
  work: WorkFace,
  extraPrompts: number,
): AttentionClass {
  if (
    extraPrompts > 0 ||
    (work.output_state === "unresolved" && work.status !== "running") ||
    work.status === "waiting_human" ||
    work.needs_operator === true ||
    work.status === "failed" ||
    work.start_state === "uncertain" ||
    deliveryNeedsAttention(work.delivery)
  ) {
    return "waiting_you";
  }
  if (work.status === "done" && work.has_result && work.can_write_back === false
    && work.auto_completed !== true) {
    return "needs_ack";
  }
  if (work.output_state === "unresolved" && work.status === "running") {
    return "needs_ack";
  }
  if (work.status === "running") {
    return "running";
  }
  return "quiet";
}
