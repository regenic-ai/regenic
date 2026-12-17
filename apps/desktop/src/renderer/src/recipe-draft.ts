import { scheduledPullNextRun } from "../../../../../packages/domain/src/pull-schedule.ts";
import { formatChatTime, formatNextRunWhen, formatTime } from "./format.ts";
import { KernelRequestError } from "./kernel-request.ts";
import { configForRecipeEdit, configFromCatalog } from "./recipe-params.ts";
import {
  competesForChat,
  matchingConversations,
  previewRecipeMatch,
  recipeOutranks,
  recipesCanShareSubject,
  visibleScopeMatch,
} from "./recipe-preview.ts";
import {
  DEFAULT_AT_MINUTE,
  DEFAULT_MONTHDAY,
  DEFAULT_WEEKDAYS,
  localTimeZone,
  modeFromTrigger,
  pullTriggerFromDraft,
  scheduleCopy,
  type ScheduleMode,
} from "./schedule.ts";
import type { MessageKey } from "../../shared/i18n.ts";
import {
  summarizeAttributeFilter,
  type AttributeSummaryText,
} from "./attribute-filter-ui.ts";
import type {
  ExecutorCatalogEntry,
  RecipeConversationOption,
  ConversationAttributeFilter,
  ConversationAttributeOperator,
  ConversationFieldType,
  RecipeLastRun,
  RecipeMatch,
  RecipeSeed,
  RecipeSourceOption,
  RecipeTriggerKind,
  RecipeView,
  ThreadFacet,
} from "./types";

export type RecipeScope = "tasks" | "source" | "thread";

export function attributeOperatorLabel(
  type: ConversationFieldType,
  operator: ConversationAttributeOperator,
  t: Translate,
): string {
  const temporal = (type === "date" || type === "datetime")
    && (operator === "gt" || operator === "gte" || operator === "lt" || operator === "lte");
  return t((temporal ? `recipes.attributeOpTime.${operator}` : `recipes.attributeOp.${operator}`) as MessageKey);
}

export function attributeSummaryText(t: Translate): AttributeSummaryText {
  return {
    operator: (operator, type) => attributeOperatorLabel(type, operator, t),
    and: t("recipes.attributeSummaryAnd"),
    or: t("recipes.attributeSummaryOr"),
    list: t("recipes.attributeSummaryList"),
    range: (min, max) => t("recipes.attributeSummaryRange", { min, max }),
  };
}

export type Translate = (
  key: MessageKey,
  vars?: Record<string, string | number>,
) => string;

export function saveCoverageCopy(
  preview: ReturnType<typeof previewRecipeMatch>,
  draft: RecipeDraft,
  t: Translate,
): string {
  if (!preview.ready) {
    if (draft.scope === "tasks") {
      return t("recipes.scopeTasks");
    }
    if (draft.scope === "source") {
      return t("recipes.scopeSource");
    }
    return t("recipes.scopeThread");
  }
  const pull = draft.trigger_kind === "pull" && draft.scope !== "thread";
  if (preview.count === 0) {
    if ((preview.busy ?? 0) > 0) {
      return t("recipes.previewBusy", { count: preview.busy ?? 0 });
    }
    if (pull && (preview.stopped ?? 0) > 0) {
      return t("recipes.previewStopped", { count: preview.stopped ?? 0 });
    }
    return t(pull ? "recipes.previewPullNone" : "recipes.previewNone");
  }
  if (preview.count === 1) {
    return t(pull ? "recipes.previewPullOne" : "recipes.previewOne", {
      name: preview.samples[0] ?? "",
    });
  }
  return t(pull ? "recipes.previewPullMany" : "recipes.previewMany", { count: preview.count });
}

export function importErrorKey(code: string): MessageKey {
  if (code === "invalid_json") {
    return "recipes.importInvalidJson";
  }
  if (code === "unsupported_version") {
    return "recipes.importVersion";
  }
  if (code === "empty_recipes") {
    return "recipes.importEmpty";
  }
  if (code === "invalid_recipe") {
    return "recipes.importInvalidRecipe";
  }
  return "recipes.importError";
}

export function unitKindsForSource(
  sources: RecipeSourceOption[],
  sourceId: string,
): Array<{ id: string; label: string }> {
  return sources.find((item) => item.id === sourceId)?.unit_kinds ?? [];
}

export function scopeChoices(t: Translate): Array<{ id: RecipeScope; label: string }> {
  return [
    { id: "tasks", label: t("recipes.scopeTasks") },
    { id: "source", label: t("recipes.scopeSource") },
    { id: "thread", label: t("recipes.scopeThread") },
  ];
}

export function triggerChoices(
  t: Translate,
): Array<{ id: RecipeTriggerKind; label: string }> {
  return [
    { id: "push", label: t("recipes.triggerPush") },
    { id: "pull", label: t("recipes.triggerPull") },
    { id: "manual", label: t("recipes.triggerManual") },
    { id: "attribute_change", label: t("recipes.triggerAttributeChange") },
  ];
}

export function triggerHint(kind: RecipeTriggerKind, t: Translate): string {
  if (kind === "pull") {
    return t("recipes.triggerPullHint");
  }
  if (kind === "manual") {
    return t("recipes.triggerManualHint");
  }
  if (kind === "attribute_change") {
    return t("recipes.triggerAttributeChangeHint");
  }
  return t("recipes.triggerPushHint");
}

export function applyTriggerKind(draft: RecipeDraft, kind: RecipeTriggerKind): RecipeDraft {
  if (kind === "pull") {
    return {
      ...draft,
      trigger_kind: "pull",
      include_context: true,
      can_write_back: true,
      interval_ms: draft.interval_ms || 60 * 60 * 1000,
      schedule_mode: draft.schedule_mode,
      at_minute: draft.at_minute,
      weekdays: draft.weekdays.length ? draft.weekdays : [...DEFAULT_WEEKDAYS],
      monthdays: draft.monthdays.length ? draft.monthdays : [DEFAULT_MONTHDAY],
      timezone: draft.timezone || localTimeZone(),
    };
  }
  return { ...draft, trigger_kind: kind };
}

export interface RecipeDraft {
  id?: string;
  name: string;
  nameTouched: boolean;
  trigger_kind: RecipeTriggerKind;
  interval_ms: number;
  schedule_mode: ScheduleMode;
  at_minute: number;
  weekdays: number[];
  monthdays: number[];
  timezone: string;
  coalesce: boolean;
  scope: RecipeScope;
  source: string;
  thread_id: string;
  thread_title: string;
  thread_facet: ThreadFacet | "";
  unit_kind: string;
  text_contains: string;
  text_excludes: string;
  title_contains: string;
  title_excludes: string;
  attribute_filter?: ConversationAttributeFilter;
  executor_type: string;
  config: Record<string, string>;
  can_write_back: boolean;
  write_back_thread_id: string;
  hide_on_success: boolean;
  include_context: boolean;
  unattended: boolean;
  max_concurrent: string;
  enabled: boolean;
}

export type StarterKind = "chat" | "channel" | "schedule" | "sweep";

export function emptyDraft(executorType = ""): RecipeDraft {
  return {
    name: "",
    nameTouched: false,
    trigger_kind: "push",
    interval_ms: 60 * 60 * 1000,
    schedule_mode: "interval",
    at_minute: DEFAULT_AT_MINUTE,
    weekdays: [...DEFAULT_WEEKDAYS],
    monthdays: [DEFAULT_MONTHDAY],
    timezone: localTimeZone(),
    coalesce: true,
    scope: "thread",
    source: "",
    thread_id: "",
    thread_title: "",
    thread_facet: "",
    unit_kind: "",
    text_contains: "",
    text_excludes: "",
    title_contains: "",
    title_excludes: "",
    attribute_filter: undefined,
    executor_type: executorType,
    config: {},
    can_write_back: true,
    write_back_thread_id: "",
    hide_on_success: false,
    include_context: true,
    unattended: true,
    max_concurrent: "",
    enabled: true,
  };
}

export function emptyDraftFrom(
  executors: ExecutorCatalogEntry[],
  sources: RecipeSourceOption[] = [],
): RecipeDraft {
  const first = executors[0];
  const base = {
    ...emptyDraft(first?.executor_type ?? ""),
    config: configFromCatalog(first),
  };
  if (sources.length === 1) {
    return {
      ...base,
      source: sources[0].id,
      can_write_back: true,
    };
  }
  return base;
}

export function starterDraft(
  kind: StarterKind,
  base: RecipeDraft,
  sources: RecipeSourceOption[],
  conversations: RecipeConversationOption[],
): RecipeDraft {
  if (kind === "schedule") {
    const first = conversations[0];
    return applyTriggerKind(
      {
        ...base,
        scope: "thread",
        thread_id: first?.id ?? "",
        thread_title: first?.label ?? "",
        source: first?.source ?? base.source,
        can_write_back: first?.can_send !== false,
      },
      "pull",
    );
  }
  if (kind === "sweep") {
    const source = sources[0];
    return applyTriggerKind(
      {
        ...base,
        scope: "source",
        source: source?.id ?? "",
        thread_id: "",
        thread_title: "",
        can_write_back: true,
      },
      "pull",
    );
  }
  if (kind === "channel") {
    const source = sources[0];
    return {
      ...base,
      trigger_kind: "push",
      scope: "source",
      source: source?.id ?? "",
      thread_id: "",
      thread_title: "",
      can_write_back: true,
      include_context: true,
    };
  }
  const first = conversations[0];
  return {
    ...base,
    trigger_kind: "push",
    scope: "thread",
    thread_id: first?.id ?? "",
    thread_title: first?.label ?? "",
    source: first?.source ?? base.source,
    can_write_back: first?.can_send !== false,
    include_context: true,
  };
}

export function withCatalogDefaults(
  draft: RecipeDraft,
  executors: ExecutorCatalogEntry[],
): RecipeDraft {
  const executor_type = draft.executor_type || executors[0]?.executor_type || "";
  const catalog = executors.find((item) => item.executor_type === executor_type);
  const hasInvoke = Object.values(draft.config).some((value) => value.trim());
  return {
    ...draft,
    executor_type,
    config: hasInvoke ? draft.config : configFromCatalog(catalog, draft.config),
  };
}

export function applySeed(
  current: RecipeDraft,
  seed: RecipeSeed,
  executorType: string,
): RecipeDraft {
  return withSuggestedName({
    ...emptyDraft(executorType || current.executor_type),
    scope: "thread",
    source: seed.source ?? "",
    thread_id: seed.thread_id,
    thread_title: seed.title?.trim() || seed.thread_id,
    config: current.config,
  });
}

export function draftFromRecipe(
  recipe: RecipeView,
  catalog?: ExecutorCatalogEntry,
  conversations: RecipeConversationOption[] = [],
): RecipeDraft {
  const config: Record<string, string> = {};
  for (const [key, value] of Object.entries(recipe.executor_config ?? {})) {
    if (typeof value === "string") {
      config[key] = value;
    }
  }
  const scope: RecipeScope = recipe.match.thread_id
    ? "thread"
    : recipe.match.source
      ? "source"
      : "tasks";
  return {
    id: recipe.id,
    name: recipe.name,
    nameTouched: true,
    trigger_kind: recipe.trigger?.kind ?? "push",
    interval_ms: recipe.trigger?.interval_ms ?? 60 * 60 * 1000,
    schedule_mode: modeFromTrigger(recipe.trigger),
    at_minute: recipe.trigger?.at_minute ?? DEFAULT_AT_MINUTE,
    weekdays: recipe.trigger?.weekdays?.length
      ? [...recipe.trigger.weekdays]
      : [...DEFAULT_WEEKDAYS],
    monthdays: recipe.trigger?.monthdays?.length
      ? [...recipe.trigger.monthdays]
      : [DEFAULT_MONTHDAY],
    timezone: recipe.trigger?.timezone || localTimeZone(),
    coalesce: recipe.trigger?.coalesce !== false,
    scope,
    source: recipe.match.source ?? "",
    thread_id: recipe.match.thread_id ?? "",
    thread_title:
      conversations.find((item) => item.id === recipe.match.thread_id)?.label ??
      recipe.match.thread_id ??
      "",
    thread_facet: recipe.match.thread_facet ?? "",
    unit_kind: recipe.match.unit_kind ?? "",
    text_contains: recipe.match.text_contains ?? "",
    text_excludes: recipe.match.text_excludes ?? "",
    title_contains: recipe.match.title_contains ?? "",
    title_excludes: recipe.match.title_excludes ?? "",
    attribute_filter: recipe.match.attribute_filter,
    executor_type: recipe.executor_type,
    config: configForRecipeEdit(catalog, config),
    can_write_back: recipe.can_write_back,
    write_back_thread_id: recipe.write_back_thread_id ?? "",
    hide_on_success: recipe.hide_on_success === true,
    include_context: recipe.include_context,
    unattended: recipe.unattended !== false,
    max_concurrent:
      recipe.max_concurrent && recipe.max_concurrent > 0
        ? String(recipe.max_concurrent)
        : "",
    enabled: recipe.enabled,
  };
}

export function draftMatch(draft: RecipeDraft): RecipeMatch {
  return {
    ...draftScopeMatch(draft),
    ...(draft.text_contains.trim() ? { text_contains: draft.text_contains } : {}),
    ...(draft.text_excludes.trim() ? { text_excludes: draft.text_excludes } : {}),
    ...(draft.scope === "source" && draft.title_contains.trim()
      ? { title_contains: draft.title_contains }
      : {}),
    ...(draft.scope === "source" && draft.title_excludes.trim()
      ? { title_excludes: draft.title_excludes }
      : {}),
    ...(draft.attribute_filter ? { attribute_filter: draft.attribute_filter } : {}),
  };
}

function draftScopeMatch(draft: RecipeDraft): RecipeMatch {
  if (draft.scope === "thread") {
    const threadId = draft.thread_id.trim();
    return threadId ? { thread_id: threadId } : {};
  }
  const unitKind = draft.unit_kind.trim();
  if (draft.scope === "source") {
    const source = draft.source.trim();
    if (!source) {
      return {};
    }
    return {
      source,
      ...(unitKind ? { unit_kind: unitKind } : {}),
    };
  }
  return {
    record_class: "task",
    ...(unitKind ? { unit_kind: unitKind } : {}),
  };
}

export function draftTrigger(draft: RecipeDraft): RecipeView["trigger"] {
  if (draft.trigger_kind === "pull") {
    return pullTriggerFromDraft(draft);
  }
  if (draft.trigger_kind === "manual") {
    return { kind: "manual" };
  }
  if (draft.trigger_kind === "attribute_change") {
    return { kind: "attribute_change" };
  }
  return { kind: "push", coalesce: draft.coalesce };
}

function matchIsSpecific(match: RecipeMatch): boolean {
  const visible = visibleScopeMatch(match);
  return Boolean(
    visible.thread_id ||
      visible.source ||
      visible.unit_kind ||
      visible.record_class === "task",
  );
}

export function canAutoStart(match: RecipeMatch, draft: RecipeDraft): boolean {
  if (draft.trigger_kind === "pull") {
    return Boolean(matchIsSpecific(match) && draft.interval_ms);
  }
  if (draft.trigger_kind === "attribute_change") {
    return Boolean(matchIsSpecific(match) && match.attribute_filter);
  }
  return matchIsSpecific(match);
}

export function scopeError(draft: RecipeDraft, t: Translate): string {
  if (draft.trigger_kind === "pull" && !draft.interval_ms) {
    return t("recipes.errInterval");
  }
  if (draft.scope === "thread") {
    return t(draft.trigger_kind === "pull" ? "recipes.errPullThread" : "recipes.errThread");
  }
  if (draft.scope === "source" && !draft.source.trim()) {
    return t("recipes.errSource");
  }
  return t("recipes.errScope");
}

export function withSuggestedName(draft: RecipeDraft): RecipeDraft {
  if (draft.nameTouched) {
    return draft;
  }
  return { ...draft, name: "" };
}

export function suggestedRecipeName(
  draft: RecipeDraft,
  sources: RecipeSourceOption[],
  catalog: ExecutorCatalogEntry | undefined,
  t: Translate,
): string {
  const executor = catalog?.label ?? t("recipes.executorFallback");
  if (draft.trigger_kind === "pull" && draft.scope === "thread") {
    const title = draft.thread_title.trim() || t("recipes.thisConversation");
    return t("recipes.suggestedPull", { title, executor });
  }
  if (draft.trigger_kind === "manual" && draft.scope === "thread") {
    const title = draft.thread_title.trim() || t("recipes.thisConversation");
    return t("recipes.suggestedManual", { title, executor });
  }
  if (draft.scope === "thread") {
    const title = draft.thread_title.trim() || t("recipes.thisConversation");
    return t("recipes.suggestedThread", { title, executor });
  }
  if (draft.scope === "source") {
    const source =
      sources.find((item) => item.id === draft.source)?.label ??
      t("recipes.sourceFallback");
    if (draft.unit_kind.trim()) {
      return t("recipes.suggestedUnitKind", {
        source,
        kind: unitKindLabel(sources, draft.unit_kind) ?? draft.unit_kind,
        executor,
      });
    }
    return t("recipes.suggestedSource", { source, executor });
  }
  if (draft.unit_kind.trim()) {
    return t("recipes.suggestedUnitKind", {
      source: t("recipes.whenAll"),
      kind: unitKindLabel(sources, draft.unit_kind) ?? draft.unit_kind,
      executor,
    });
  }
  return t("recipes.suggestedTasks", { executor });
}

function unitKindLabel(
  sources: RecipeSourceOption[],
  unitKind: string,
): string | undefined {
  for (const source of sources) {
    const found = source.unit_kinds?.find((item) => item.id === unitKind);
    if (found) {
      return found.label;
    }
  }
  return undefined;
}

export function parseMaxConcurrent(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < 1) {
    return null;
  }
  return Math.min(Math.floor(n), 1_000);
}

export function formTitle(
  draft: RecipeDraft,
  returnToWork: boolean,
  t: Translate,
): string {
  if (draft.id) {
    return t("recipes.formEdit");
  }
  if (returnToWork) {
    return t("recipes.formBind");
  }
  return t("recipes.formNew");
}

/** Source id stored in front of a conversation id (`feishu:oc_…`). */
export function sourceIdFromThread(threadId: string | undefined): string | undefined {
  const id = threadId?.trim() ?? "";
  const cut = id.indexOf(":");
  if (cut <= 0) return undefined;
  const source = id.slice(0, cut).trim();
  return source || undefined;
}

/**
 * Connector shown beside a contact name.
 * The catalog display name wins, then the name already on the inbox row, then the source id.
 * The contact name itself stays unchanged so it can be stored as the conversation title.
 */
export function connectorChoiceDetail(
  source: string | undefined,
  labels: ReadonlyMap<string, string>,
  channelLabel?: string,
  threadId?: string,
): string | undefined {
  const id = source?.replace(/\s+/g, " ").trim() || sourceIdFromThread(threadId);
  const catalog = id ? labels.get(id)?.replace(/\s+/g, " ").trim() : undefined;
  if (catalog) return catalog;
  const named = channelLabel?.replace(/\s+/g, " ").trim();
  if (named) return named;
  return id || undefined;
}

export function annotateConnector<T extends {
  id?: string;
  source?: string;
  channel_label?: string;
}>(item: T, labels: ReadonlyMap<string, string>): T & { detail?: string } {
  const detail = connectorChoiceDetail(item.source, labels, item.channel_label, item.id);
  return detail ? { ...item, detail } : item;
}

export function conversationChoiceLabel(
  name: string,
  detail: string | undefined,
): string {
  return detail ? `${name} · ${detail}` : name;
}

export function conversationChoices(
  conversations: RecipeConversationOption[],
  draft: Pick<RecipeDraft, "thread_id" | "thread_title">,
): Array<RecipeConversationOption & { value: string }> {
  const options = conversations.map((item) => ({
    ...item,
    value: item.id,
  }));
  if (draft.thread_id && !options.some((item) => item.id === draft.thread_id)) {
    options.unshift({
      id: draft.thread_id,
      value: draft.thread_id,
      label: draft.thread_title || draft.thread_id,
    });
  }
  return options;
}

export type RecipeChainStage = "trigger" | "source" | "handler" | "destination";

export function recipeChain(
  recipe: RecipeView,
  sources: RecipeSourceOption[],
  conversations: RecipeConversationOption[],
  executor: string,
  t: Translate,
): Array<{ stage: RecipeChainStage; label: string }> {
  const kind = recipe.trigger?.kind ?? "push";
  const source = [
    matchWhenCopy(recipe, sources, conversations, t),
    ...(kind === "push" && recipe.match.text_contains
      ? [t("recipes.filterContainsSummary", { text: recipe.match.text_contains })]
      : []),
    ...(kind === "push" && recipe.match.text_excludes
      ? [t("recipes.filterExcludesSummary", { text: recipe.match.text_excludes })]
      : []),
    ...(recipe.match.title_contains
      ? [t("recipes.filterTitleContainsSummary", { text: recipe.match.title_contains })]
      : []),
    ...(recipe.match.title_excludes
      ? [t("recipes.filterTitleExcludesSummary", { text: recipe.match.title_excludes })]
      : []),
    ...columnConditionCopy(recipe, sources, t),
  ].join(" · ");
  const trigger = kind === "pull"
    ? scheduleCopy(recipe.trigger, t)
    : t(kind === "manual"
      ? "recipes.triggerManual"
      : kind === "attribute_change"
        ? "recipes.triggerAttributeChange"
        : "recipes.triggerPush");
  const handler =
    recipe.max_concurrent && recipe.max_concurrent > 0
      ? `${executor} · ${t("recipes.outcomeConcurrent", { count: String(recipe.max_concurrent) })}`
      : executor;
  return [
    { stage: "trigger", label: trigger },
    { stage: "source", label: source },
    { stage: "handler", label: handler },
    { stage: "destination", label: destinationLabel(recipe, sources, conversations, t) },
  ];
}

function destinationLabel(
  recipe: RecipeView,
  sources: readonly RecipeSourceOption[],
  conversations: RecipeConversationOption[],
  t: Translate,
): string {
  if (!recipe.can_write_back) {
    return t("recipes.outcomeKeep");
  }
  const target = recipe.write_back_thread_id?.trim();
  if (!target) {
    return t("recipes.outcomeBack");
  }
  const conversation = conversations.find((item) => item.id === target);
  const name = conversationChoiceLabel(
    conversation?.label ?? shortThread(target),
    connectorChoiceDetail(
      conversation?.source,
      sourceLabelMap(sources),
      conversation?.channel_label,
      target,
    ),
  );
  return t("recipes.outcomeBackTo", { name });
}

function sourceLabelMap(sources: readonly RecipeSourceOption[]): ReadonlyMap<string, string> {
  return new Map(sources.map((item) => [item.id, item.label]));
}

/** List on/off must resend the saved destination. Omitting it encodes as origin and clears it. */
export function recipeToggleInput(recipe: RecipeView) {
  return {
    name: recipe.name,
    match: recipe.match,
    trigger: recipe.trigger,
    executor_type: recipe.executor_type,
    executor_config: recipe.executor_config,
    can_write_back: recipe.can_write_back,
    write_back_thread_id: recipe.write_back_thread_id ?? null,
    hide_on_success: recipe.hide_on_success === true,
    include_context: recipe.include_context,
    unattended: recipe.unattended !== false,
    max_concurrent: recipe.max_concurrent ?? null,
    enabled: !recipe.enabled,
  };
}

function promptWriteBackSource(
  sourceId: string | undefined,
  sources: readonly RecipeSourceOption[],
): boolean {
  const source = sourceId?.trim();
  if (!source) {
    return false;
  }
  return sources.some((item) => item.id === source && item.can_prompt === true);
}

export function writeBackAvailable(
  draft: RecipeDraft,
  conversations: RecipeConversationOption[],
  sampleThreadId?: string,
  sources: readonly RecipeSourceOption[] = [],
): boolean {
  const destination =
    draft.write_back_thread_id || sampleThreadId || draftMatch(draft).thread_id;
  if (destination) {
    const found = conversations.find((item) => item.id === destination);
    if (found?.can_send === true) {
      return true;
    }
    return promptWriteBackSource(found?.source, sources);
  }
  if ((matchingConversations(draftScopeMatch(draft), conversations, draft.trigger_kind) ?? [])
    .some((item) => item.can_send === true)) {
    return true;
  }
  return promptWriteBackSource(draftScopeMatch(draft).source, sources);
}

export function writeBackChoices(
  draft: RecipeDraft,
  conversations: RecipeConversationOption[],
  t: Translate,
  sourceLabels: ReadonlyMap<string, string> = new Map(),
  sources: readonly RecipeSourceOption[] = [],
): Array<{ value: string; label: string; detail?: string }> {
  return [
    ...(writeBackAvailable({ ...draft, write_back_thread_id: "" }, conversations, undefined, sources)
      ? [{ value: "", label: t("recipes.writeBackOriginal") }]
      : []),
    ...conversations.filter((item) => item.can_send === true)
      .map((item) => {
        const detail = connectorChoiceDetail(
          item.source,
          sourceLabels,
          item.channel_label,
          item.id,
        );
        return {
          value: item.id,
          label: item.label,
          ...(detail ? { detail } : {}),
        };
      }),
  ];
}

export function runStatusCopy(status: string, t: Translate): string | null {
  if (status === "failed") {
    return t("recipes.lastRunFailed");
  }
  if (status === "completed") {
    return t("recipes.lastRunDone");
  }
  if (status === "cancelled") {
    return t("recipes.lastRunSkipped");
  }
  if (status === "waiting_human") {
    return t("run.status.waiting_human");
  }
  if (status === "running") {
    return t("recipes.lastRunRunning");
  }
  return null;
}

function runLineCopy(run: RecipeLastRun, t: Translate): string {
  const status = runStatusCopy(run.status, t) ?? run.status;
  return t("recipes.lastRunAt", { status, when: formatTime(run.at) });
}

export function lastRunCopy(recipe: RecipeView, t: Translate): string | null {
  const run = recipe.last_run;
  if (!run) {
    return null;
  }
  if (!runStatusCopy(run.status, t)) {
    return null;
  }
  return runLineCopy(run, t);
}

export function workStartErrorCopy(
  caught: unknown,
  t: Translate,
  fallback: string,
): string {
  if (caught instanceof KernelRequestError) {
    if (caught.code === "work_in_progress") return t("recipes.workInProgress");
    if (caught.code === "work_running_elsewhere") return t("recipes.workRunningElsewhere");
    if (caught.code === "work_bound") return t("recipes.workBound");
    if (caught.code === "disk_full") return t("engine.workspacePaused");
    return caught.message.trim() ? caught.message : fallback;
  }
  return caught instanceof Error && caught.message.trim() ? caught.message : fallback;
}

export function conflictCopy(
  recipe: RecipeView,
  recipes: RecipeView[],
  t: Translate,
): string | null {
  if (!recipe.enabled || !competesForChat(recipe.trigger?.kind ?? "push")) {
    return null;
  }
  const other = recipes.find(
    (item) =>
      item.id !== recipe.id &&
      item.enabled &&
      competesForChat(item.trigger?.kind ?? "push") &&
      recipesCanShareSubject(recipe.match, item.match, recipe.trigger?.kind ?? "push", item.trigger?.kind ?? "push") &&
      recipeOutranks(item, recipe),
  );
  if (!other) {
    return null;
  }
  return t("recipes.losesTo", { name: other.name });
}

/** What this save will store as the next pull, in the same words the form shows. */
export function pullSaveNextCopy(
  draft: RecipeDraft,
  saved: RecipeView | undefined,
  t: Translate,
  now = new Date(),
): { hint: string; confirm: string } | null {
  if (draft.trigger_kind !== "pull") {
    return null;
  }
  const trigger = draftTrigger(draft);
  if (!trigger || trigger.kind !== "pull") {
    return null;
  }
  const existing = saved?.trigger?.kind === "pull"
    ? {
        match: saved.match,
        trigger: saved.trigger,
        enabled: saved.enabled,
        next_run_at: saved.next_run_at,
      }
    : undefined;
  const iso = scheduledPullNextRun(
    existing,
    { match: draftMatch(draft), trigger, enabled: draft.enabled },
    now.toISOString(),
  );
  if (draft.enabled && Date.parse(iso) <= now.getTime()) {
    return {
      hint: t("recipes.nextRunDue"),
      confirm: t("recipes.scheduleNextDue"),
    };
  }
  const when = formatChatTime(iso, now);
  const hint = t(draft.enabled ? "recipes.scheduleNext" : "recipes.scheduleNextOff", { when });
  return { hint, confirm: hint };
}

export function nextRunCopy(recipe: RecipeView, t: Translate, now = new Date()): string | null {
  const trigger = recipe.trigger;
  if (!trigger || trigger.kind !== "pull") {
    return null;
  }
  if (!recipe.enabled) {
    const iso = scheduledPullNextRun(
      {
        match: recipe.match,
        trigger,
        enabled: false,
        next_run_at: recipe.next_run_at,
      },
      { match: recipe.match, trigger, enabled: true },
      now.toISOString(),
    );
    return t("recipes.scheduleNextOff", { when: formatChatTime(iso, now) });
  }
  const next = formatNextRunWhen(recipe.next_run_at, now);
  if (next === "due") {
    return t("recipes.nextRunDue");
  }
  if (next) {
    return t("recipes.nextRun", { when: next });
  }
  return null;
}

function columnConditionCopy(
  recipe: RecipeView,
  sources: RecipeSourceOption[],
  t: Translate,
): string[] {
  const root = recipe.match.attribute_filter?.root;
  if (!root) return [];
  const fields = sources.find((source) => source.id === recipe.match.source)?.conversation_fields ?? [];
  const summary = summarizeAttributeFilter(root, fields, attributeSummaryText(t));
  return summary ? [summary] : [];
}

function matchWhenCopy(
  recipe: RecipeView,
  sources: RecipeSourceOption[],
  conversations: RecipeConversationOption[],
  t: Translate,
): string {
  const shown = visibleScopeMatch(recipe.match);
  if (shown.thread_id) {
    const conversation = conversations.find((item) => item.id === shown.thread_id);
    const title = conversationChoiceLabel(
      conversation?.label ?? shortThread(shown.thread_id),
      connectorChoiceDetail(
        conversation?.source,
        sourceLabelMap(sources),
        conversation?.channel_label,
        shown.thread_id,
      ),
    );
    return t("recipes.whenOnly", { thread: title });
  }
  const sourceLabel = shown.source
    ? (sources.find((item) => item.id === shown.source)?.label ?? shown.source)
    : null;
  const kindLabel = shown.unit_kind
    ? (unitKindLabel(sources, shown.unit_kind) ?? shown.unit_kind)
    : null;
  if (kindLabel && sourceLabel) {
    return t("recipes.whenSourceUnitKind", { source: sourceLabel, kind: kindLabel });
  }
  if (kindLabel) {
    return t("recipes.whenUnitKind", { kind: kindLabel });
  }
  if (sourceLabel) {
    return t("recipes.whenSource", { source: sourceLabel });
  }
  if (shown.record_class === "task") {
    return t("recipes.whenAll");
  }
  return t("recipes.whenNone");
}

function shortThread(threadId: string): string {
  const cut = threadId.lastIndexOf(":");
  const tail = cut >= 0 ? threadId.slice(cut + 1) : threadId;
  return tail.length > 36 ? `${tail.slice(0, 34)}…` : tail;
}
