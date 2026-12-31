import {
  deleteRecipe,
  dismissWorkItem,
  fetchRuleExecutors,
  fetchInbox,
  fetchRecipeActivity,
  fetchRecipes,
  previewConversationAttributeMatch,
  saveRecipe,
  setRecipeFollow,
  tryRecipe,
} from "./api";
import { ChatIcon, ClockIcon, ConnectIcon, FlowIcon, PlusIcon } from "./Icons";
import { useLocale } from "./LocaleContext";
import { MenuSelect } from "./MenuSelect";
import { RecipeListFind } from "./RecipeListFind";
import {
  EMPTY_RECIPE_LIST_QUERY,
  RECIPE_LIST_PAGE_SIZE,
  filterRecipes,
  mergeRecipeOrder,
  paginateRecipes,
  sortRecipesByRecency,
  pruneRecipeListQuery,
  recipeListFacets,
  recipeSourceKey,
} from "./recipe-list-query";
import {
  MatchPreview,
  MoreOptions,
  PriorityPanel,
  SwitchRow,
  TextFilterConditions,
  AttributeFilterConditions,
  unitKindField,
} from "./RecipeEditor";
import { attributeFilterIncompleteCount } from "./attribute-filter-ui";
import { RecipeParams } from "./RecipeParams";
import { RecipeRow } from "./RecipeRow";
import { RecipeRunHistory } from "./RecipeRunHistory";
import { formatNextRunWhen } from "./format";
import { groupInboxThreads } from "./inbox";
import { ScheduleField } from "./ScheduleField";
import {
  annotateConnector,
  applySeed,
  applyTriggerKind,
  canAutoStart,
  conflictCopy,
  connectorChoiceDetail,
  conversationChoices,
  draftFromRecipe,
  draftMatch,
  draftTrigger,
  emptyDraft,
  emptyDraftFrom,
  formTitle,
  importErrorKey,
  lastRunCopy,
  nextRunCopy,
  pullSaveNextCopy,
  workStartErrorCopy,
  parseMaxConcurrent,
  recipeChain,
  recipeToggleInput,
  saveCoverageCopy,
  scopeChoices,
  scopeError,
  starterDraft,
  suggestedRecipeName,
  triggerChoices,
  triggerHint,
  unitKindsForSource,
  withCatalogDefaults,
  withSuggestedName,
  writeBackAvailable,
  writeBackChoices,
  type RecipeDraft,
  type StarterKind,
} from "./recipe-draft";
import {
  configFromCatalog,
  missingRequiredField,
  taskInstructionValue,
} from "./recipe-params";
import {
  overlappingPriorityGroup,
  previewRecipeMatch,
  shouldConfirmRecipeSave,
  trySampleConversations,
} from "./recipe-preview";
import {
  buildRecipeBundle,
  downloadRecipeBundle,
  parseRecipeBundle,
  type RecipeTransferItem,
} from "./recipe-transfer";
import type {
  ExecutorCatalogEntry,
  RecipeConversationOption,
  RecipeLastRun,
  RecipeSeed,
  RecipeSourceOption,
  RecipeView,
} from "./types";
import {
  mergeRecipeConversationOptions,
  recipeConversationOptions,
} from "./recipe-conversations";
import { useRecipeConversationCatalog } from "./use-recipe-conversations";
import { useEffect, useMemo, useRef, useState } from "react";

let recipeListCache: RecipeView[] | null = null;
let executorListCache: ExecutorCatalogEntry[] | null = null;

export function RecipesPage({
  sources,
  conversations: initialConversations = [],
  seed,
  onSeedConsumed,
  onBound,
  onGoEngine,
  onOpenThread,
  onOpenExtension,
}: {
  sources: RecipeSourceOption[];
  conversations?: RecipeConversationOption[];
  seed?: RecipeSeed | null;
  onSeedConsumed?: () => void;
  onBound?: () => void;
  onGoEngine?: () => void;
  onOpenThread?: (threadId: string) => void;
  onOpenExtension?: (page: { extensionId: string; pageId: string; query?: string }) => void;
}) {
  const { t, locale } = useLocale();
  const formRef = useRef<HTMLElement>(null);
  const savedListRef = useRef<HTMLElement>(null);
  const scrollListPage = useRef<number | null>(null);
  const reloadSeq = useRef(0);
  const activitySeq = useRef(0);
  // Entry may still adopt server order once. Paging or editing locks the rows in place.
  const orderPinned = useRef(false);
  const pinVisitOrder = () => {
    orderPinned.current = true;
  };
  const showListPage = (page: number) => {
    pinVisitOrder();
    scrollListPage.current = page;
    setListPage(page);
  };
  const openRecipeId = useRef<string | undefined>(undefined);
  const executorEmptyConfirmed = useRef(false);
  const [recipes, setRecipes] = useState<RecipeView[]>(() =>
    sortRecipesByRecency(recipeListCache ?? []),
  );
  const [composing, setComposing] = useState(false);
  const [executors, setExecutors] = useState<ExecutorCatalogEntry[]>(
    () => executorListCache ?? [],
  );
  const [recipesReady, setRecipesReady] = useState(() => recipeListCache !== null);
  const [executorsReady, setExecutorsReady] = useState(() => executorListCache !== null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [returnToWork, setReturnToWork] = useState(() => Boolean(seed));
  const [trySample, setTrySample] = useState("");
  const [filterEditorVersion, setFilterEditorVersion] = useState(0);
  const importRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState<RecipeDraft>(() =>
    seed ? applySeed(emptyDraft(), seed, "") : emptyDraft(),
  );
  const [listQueryDraft, setListQueryDraft] = useState(EMPTY_RECIPE_LIST_QUERY);
  const [exportIds, setExportIds] = useState<Set<string> | null>(null);
  const [listPage, setListPage] = useState(1);
  const [listPageQuery, setListPageQuery] = useState<string | null>(null);
  openRecipeId.current = draft.id || undefined;

  const applyActivity = (
    id: string,
    activity: { recent_runs: NonNullable<RecipeView["recent_runs"]>; stopped_thread_ids: string[] },
  ) => {
    setRecipes((current) => {
      if (!current.some((item) => item.id === id)) {
        return current;
      }
      const list = current.map((item) =>
        item.id === id
          ? {
              ...item,
              recent_runs: activity.recent_runs,
              ...(activity.stopped_thread_ids.length
                ? { stopped_thread_ids: activity.stopped_thread_ids }
                : { stopped_thread_ids: undefined }),
            }
          : item,
      );
      recipeListCache = list;
      return list;
    });
  };

  const loadActivity = (id: string) => {
    const seq = ++activitySeq.current;
    void fetchRecipeActivity(id)
      .then((activity) => {
        if (seq !== activitySeq.current) {
          return;
        }
        applyActivity(id, activity);
      })
      .catch(() => undefined);
  };

  const reload = async () => {
    const seq = ++reloadSeq.current;
    let recipesError: unknown;
    let executorsError: unknown;
    const applyExecutors = (nextExecutors: ExecutorCatalogEntry[]) => {
      executorListCache = nextExecutors;
      setExecutors(nextExecutors);
      setExecutorsReady(true);
      setDraft((current) => withCatalogDefaults(current, nextExecutors));
    };
    await Promise.all([
      fetchRecipes()
        .then((nextRecipes) => {
          if (seq !== reloadSeq.current) {
            return;
          }
          const adoptServerOrder = !orderPinned.current;
          orderPinned.current = true;
          setRecipes((current) => {
            const previous = new Map(current.map((item) => [item.id, item]));
            const incoming = nextRecipes.map((item) => {
              const kept = previous.get(item.id);
              if (kept && kept.updated_at > item.updated_at) {
                return kept;
              }
              if (!kept?.recent_runs?.length && !kept?.stopped_thread_ids?.length) {
                return item;
              }
              return {
                ...item,
                ...(kept.recent_runs?.length ? { recent_runs: kept.recent_runs } : {}),
                ...(kept.stopped_thread_ids?.length
                  ? { stopped_thread_ids: kept.stopped_thread_ids }
                  : {}),
              };
            });
            const next = adoptServerOrder ? incoming : mergeRecipeOrder(current, incoming);
            recipeListCache = next;
            return next;
          });
          setRecipesReady(true);
          const openId = openRecipeId.current;
          if (openId) {
            loadActivity(openId);
          }
        })
        .catch((caught: unknown) => {
          recipesError = caught;
        }),
      fetchRuleExecutors()
        .then(async (nextExecutors) => {
          if (seq !== reloadSeq.current) {
            return;
          }
          if (nextExecutors.length === 0 && !executorEmptyConfirmed.current) {
            try {
              const again = await fetchRuleExecutors();
              if (seq !== reloadSeq.current) {
                return;
              }
              executorEmptyConfirmed.current = true;
              applyExecutors(again);
            } catch {
              if (seq !== reloadSeq.current) {
                return;
              }
              applyExecutors(nextExecutors);
            }
            return;
          }
          applyExecutors(nextExecutors);
        })
        .catch((caught: unknown) => {
          executorsError = caught;
        }),
    ]);
    if (seq !== reloadSeq.current) {
      return;
    }
    if (recipesError) {
      throw recipesError;
    }
    if (executorsError) {
      throw executorsError;
    }
  };

  const rememberSaved = (saved: RecipeView) => {
    pinVisitOrder();
    setRecipes((current) => {
      const previous = current.find((item) => item.id === saved.id);
      const next: RecipeView = {
        ...saved,
        ...(previous?.last_run && !saved.last_run ? { last_run: previous.last_run } : {}),
        ...(previous?.recent_runs && !saved.recent_runs
          ? { recent_runs: previous.recent_runs }
          : {}),
        ...(previous?.stopped_thread_ids?.length && !saved.stopped_thread_ids?.length
          ? { stopped_thread_ids: previous.stopped_thread_ids }
          : {}),
      };
      const list = previous
        ? current.map((item) => (item.id === saved.id ? next : item))
        : [next, ...current];
      recipeListCache = list;
      return list;
    });
  };

  useEffect(() => {
    void reload().catch((caught: unknown) => {
      setError(caught instanceof Error ? caught.message : t("recipes.loadError"));
    });
  }, [locale, t]);

  useEffect(() => {
    if (scrollListPage.current !== listPage) return;
    scrollListPage.current = null;
    const list = savedListRef.current;
    const page = list?.closest(".page-recipes");
    if (!list || !(page instanceof HTMLElement)) return;
    const top =
      list.getBoundingClientRect().top - page.getBoundingClientRect().top + page.scrollTop;
    page.scrollTo({ top: Math.max(0, top - 12) });
  }, [listPage]);

  const hasRunningRun = recipes.some((recipe) => recipe.last_run?.status === "running");

  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === "visible") {
        void reload().catch(() => undefined);
      }
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    const timer = hasRunningRun ? window.setInterval(refresh, 15_000) : undefined;
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
      if (timer !== undefined) {
        window.clearInterval(timer);
      }
    };
  }, [hasRunningRun]);

  useEffect(() => {
    if (!seed) {
      return;
    }
    setReturnToWork(true);
    setDraft((current) => applySeed(current, seed, current.executor_type));
    setFilterEditorVersion((current) => current + 1);
    setError(null);
    onSeedConsumed?.();
  }, [seed, onSeedConsumed]);

  const catalog = useMemo(
    () => executors.find((item) => item.executor_type === draft.executor_type),
    [executors, draft.executor_type],
  );
  const savedRecipe = draft.id
    ? recipes.find((item) => item.id === draft.id)
    : undefined;
  const taskInstructionRequired =
    !draft.id ||
    Boolean(
      savedRecipe && taskInstructionValue(savedRecipe.executor_config).trim(),
    );
  const taskInstruction = taskInstructionValue(draft.config);
  const suggestedName = suggestedRecipeName(draft, sources, catalog, t);
  const saveBlocker = !draft.executor_type
    ? t("recipes.saveNeedExecutor")
    : taskInstructionRequired && !taskInstruction.trim()
      ? t("recipes.saveNeedInstruction")
      : draft.scope === "thread" && !draft.thread_id
        ? t("recipes.saveNeedConversation")
        : draft.scope === "source" && !draft.source.trim()
          ? t("recipes.saveNeedSource")
          : null;
  const executorByType = useMemo(
    () => new Map(executors.map((item) => [item.executor_type, item])),
    [executors],
  );
  const editing = Boolean(draft.id || returnToWork || composing);
  const pinnedConversations = [draft.thread_id, draft.write_back_thread_id]
    .flatMap((id) => {
      const trimmed = id?.trim() ?? "";
      return trimmed ? [trimmed] : [];
    });
  const {
    conversations,
    load: loadConversations,
    search: searchConversations,
    searchCapped: conversationsCapped,
    ready: conversationsReady,
  } = useRecipeConversationCatalog(
    initialConversations,
    editing,
    `${locale}\n${pinnedConversations.join("\n")}`,
    pinnedConversations,
  );
  const sweepSource = draft.scope === "source" ? draft.source.trim() : "";
  const [sweepConversations, setSweepConversations] = useState<RecipeConversationOption[]>([]);
  useEffect(() => {
    if (!editing || draft.trigger_kind !== "pull" || draft.scope === "thread") {
      setSweepConversations([]);
      return;
    }
    if (draft.scope === "source" && !sweepSource) {
      setSweepConversations([]);
      return;
    }
    const controller = new AbortController();
    fetchInbox({
      heads: true,
      sweep: true,
      ...(sweepSource ? { source: sweepSource } : {}),
    }, { signal: controller.signal })
      .then((items) => {
        if (controller.signal.aborted) {
          return;
        }
        setSweepConversations(recipeConversationOptions(groupInboxThreads(items)));
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [editing, draft.trigger_kind, draft.scope, sweepSource]);
  const audienceConversations = useMemo(
    () =>
      draft.trigger_kind === "pull" && draft.scope !== "thread"
        ? mergeRecipeConversationOptions(initialConversations, sweepConversations)
        : initialConversations,
    [draft.trigger_kind, draft.scope, initialConversations, sweepConversations],
  );
  const stoppedIds = useMemo(
    () => new Set(draft.trigger_kind === "pull" ? savedRecipe?.stopped_thread_ids ?? [] : []),
    [draft.trigger_kind, savedRecipe],
  );
  const previewConversations = useMemo(
    () => audienceConversations.map((item) => (
      stoppedIds.has(item.id) ? { ...item, sweep_stopped: true } : item
    )),
    [audienceConversations, stoppedIds],
  );
  const listFacets = useMemo(
    () => recipeListFacets(recipes, (recipe) => recipeSourceKey(recipe, conversations)),
    [recipes, conversations],
  );
  const listQuery = useMemo(
    () => pruneRecipeListQuery(listQueryDraft, listFacets),
    [listQueryDraft, listFacets],
  );
  useEffect(() => {
    if (listQuery !== listQueryDraft) {
      setListQueryDraft(listQuery);
    }
  }, [listQuery, listQueryDraft]);
  const recipeSearchText = useMemo(() => {
    const text = new Map<string, string>();
    for (const recipe of recipes) {
      const executor = executorByType.get(recipe.executor_type)?.label ?? recipe.executor_type;
      const summary = recipeChain(recipe, sources, conversations, executor, t)
        .map((step) => step.label)
        .filter(Boolean)
        .join(" ");
      const state = recipe.enabled ? t("recipes.on") : t("recipes.off");
      text.set(recipe.id, `${recipe.name}\n${summary}\n${state}`);
    }
    return text;
  }, [recipes, sources, conversations, executorByType, t]);
  const visibleRecipes = useMemo(
    () =>
      filterRecipes(recipes, listQuery, {
        haystack: (recipe) => recipeSearchText.get(recipe.id) ?? recipe.name,
        sourceKey: (recipe) => recipeSourceKey(recipe, conversations),
      }),
    [recipes, listQuery, recipeSearchText, conversations],
  );
  const listQueryKey = [
    listQuery.text,
    listQuery.enabled,
    listQuery.trigger,
    listQuery.source,
    listQuery.executor,
  ].join("\0");
  if (listPageQuery !== listQueryKey) {
    if (listPageQuery !== null) {
      pinVisitOrder();
      setListPage(1);
      if (exportIds) setExportIds(new Set());
    }
    setListPageQuery(listQueryKey);
  }
  const requestedPage = listPageQuery === listQueryKey ? listPage : 1;
  const recipePage = paginateRecipes(visibleRecipes, requestedPage);
  if (listPageQuery === listQueryKey && recipePage.page !== listPage) {
    setListPage(recipePage.page);
  }
  const sourceLabels = useMemo(
    () => new Map(sources.map((item) => [item.id, item.label])),
    [sources],
  );
  const executorLabels = useMemo(
    () => new Map(executors.map((item) => [item.executor_type, item.label])),
    [executors],
  );
  const awaitingStart = recipesReady && recipes.length === 0 && !editing;
  const showListSkeleton = !editing && !error && recipes.length === 0 && !recipesReady;
  const conversationOptions = useMemo(
    () => conversationChoices(conversations, draft).map((item) => annotateConnector(item, sourceLabels)),
    [conversations, draft.thread_id, draft.thread_title, sourceLabels],
  );
  const writeBackOptions = useMemo(
    () => writeBackChoices(draft, conversations, t, sourceLabels),
    [conversations, draft, sourceLabels, t],
  );
  const canWriteBack = writeBackAvailable(draft, conversations);
  const writeBackUnchanged = savedRecipe?.can_write_back &&
    (savedRecipe.write_back_thread_id ?? "") === draft.write_back_thread_id &&
    (Boolean(draft.write_back_thread_id) ||
      savedRecipe.match.thread_id === draftMatch(draft).thread_id);
  const writeBackAwaitsThread = draft.scope === "thread" &&
    !draft.thread_id && !draft.write_back_thread_id;
  const writeBackSaveBlocker = draft.can_write_back && !canWriteBack && !writeBackUnchanged &&
    !writeBackAwaitsThread
    ? t(writeBackOptions.length ? "recipes.writeBackUnavailable" : "recipes.writeBackNoTargets")
    : null;
  const writeBackLabel = draft.write_back_thread_id
    ? conversations.find((item) => item.id === draft.write_back_thread_id)?.label ??
      draft.write_back_thread_id
    : t("recipes.writeBackOriginal");
  const localMatchPreview = useMemo(
    () =>
      previewRecipeMatch({
        match: draftMatch(draft),
        draftId: draft.id,
        triggerKind: draft.trigger_kind,
        conversations: previewConversations,
        recipes,
      }),
    [previewConversations, draft, recipes],
  );
  const attributePreviewKey = JSON.stringify(draftMatch(draft));
  const [attributePreview, setAttributePreview] = useState<{
    key: string;
    count: number;
    sample_ids: string[];
    thread_ids: string[];
    thread_ids_complete: boolean;
    failed?: boolean;
  } | null>(null);
  useEffect(() => {
    const match = draftMatch(draft);
    if (!match.attribute_filter || attributeFilterIncompleteCount(match.attribute_filter.root) > 0) {
      setAttributePreview(null);
      return;
    }
    let active = true;
    const timer = window.setTimeout(() => {
      void previewConversationAttributeMatch({
        match,
        trigger_kind: draft.trigger_kind,
      }).then((result) => {
        if (active) {
          setAttributePreview({ key: attributePreviewKey, ...result });
        }
      }).catch(() => {
        if (active) {
          setAttributePreview({
            key: attributePreviewKey,
            count: 0,
            sample_ids: [],
            thread_ids: [],
            thread_ids_complete: false,
            failed: true,
          });
        }
      });
    }, 250);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [attributePreviewKey]);
  const matchPreview = draftMatch(draft).attribute_filter &&
    attributePreview?.key === attributePreviewKey &&
    !attributePreview.failed
    ? {
        ready: true,
        count: attributePreview.count,
        sample_ids: attributePreview.sample_ids,
        samples: attributePreview.sample_ids.map((id) =>
          previewConversations.find((item) => item.id === id)?.label ?? id
        ),
      }
    : localMatchPreview;
  const priorityGroup = useMemo(() => {
    const match = draftMatch(draft);
    if (!match || Object.keys(match).length === 0) {
      return [];
    }
    const name = (draft.name.trim() || suggestedName).trim() || t("recipes.formNew");
    return overlappingPriorityGroup(
      {
        id: draft.id ?? "~draft",
        name,
        match,
        enabled: draft.enabled,
        trigger: { kind: draft.trigger_kind },
      },
      recipes,
    );
  }, [draft, recipes, suggestedName, t]);
  const tryChoices = useMemo(() => {
    const match = draftMatch(draft);
    const columnMatch = !match.attribute_filter
      ? undefined
      : attributePreview?.key !== attributePreviewKey
        ? null
        : attributePreview.failed || !attributePreview.thread_ids_complete
          ? "open" as const
          : { ids: attributePreview.thread_ids };
    return trySampleConversations({
      match,
      conversations: previewConversations,
      triggerKind: draft.trigger_kind,
      boundLabel: draft.thread_title,
      columnMatch,
    });
  }, [attributePreview, attributePreviewKey, draft, previewConversations]);
  const unsendableCount = draft.trigger_kind === "pull" &&
    draft.can_write_back &&
    !draft.write_back_thread_id &&
    draft.scope !== "thread"
    ? tryChoices.filter((item) => item.can_send === false).length
    : 0;
  const tryThreadId = tryChoices.some((item) => item.id === trySample)
    ? trySample
    : (tryChoices[0]?.id ?? null);

  const payloadFor = (next: RecipeDraft) => ({
    name: (next.name.trim() || suggestedName).trim(),
    match: draftMatch(next),
    trigger: draftTrigger(next),
    executor_type: next.executor_type,
    executor_config: next.config,
    can_write_back: next.can_write_back,
    write_back_thread_id: next.write_back_thread_id || null,
    hide_on_success: next.hide_on_success,
    include_context: next.include_context,
    unattended: next.unattended,
    max_concurrent: parseMaxConcurrent(next.max_concurrent),
    enabled: next.enabled,
  });
  const dirty =
    !savedRecipe ||
    JSON.stringify(payloadFor(draft)) !==
      JSON.stringify(
        payloadFor(
          draftFromRecipe(
            savedRecipe,
            executorByType.get(savedRecipe.executor_type),
            conversations,
          ),
        ),
      );

  const runTryOnce = async (writeBack: boolean) => {
    if (!draft.id || !tryThreadId) {
      return;
    }
    if (formRef.current?.querySelector("form")?.reportValidity() === false) {
      return;
    }
    const confirmCopy = t(
      writeBack ? "recipes.tryConfirmSend" : "recipes.tryConfirmKeep",
    );
    if (
      !window.confirm(
        dirty ? `${confirmCopy}\n\n${t("recipes.trySavesFirst")}` : confirmCopy,
      )
    ) {
      return;
    }
    if (dirty && !readyToSave()) {
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      if (dirty) {
        rememberSaved(await saveRecipe(payloadFor(draft), draft.id));
      }
      const result = await tryRecipe(draft.id, {
        thread_id: tryThreadId,
        write_back: writeBack,
      });
      void reload().catch(() => undefined);
      setNotice(
        t(writeBack ? "recipes.tryStartedSend" : "recipes.tryStartedKeep"),
      );
      onOpenThread?.(result.thread_id);
    } catch (caught) {
      setError(workStartErrorCopy(caught, t, t("recipes.tryError")));
    } finally {
      setBusy(false);
    }
  };

  const selectedRecipes = exportIds
    ? visibleRecipes.filter((recipe) => exportIds.has(recipe.id))
    : [];

  const exportRules = () => {
    if (!selectedRecipes.length) return;
    downloadRecipeBundle(buildRecipeBundle(selectedRecipes));
    setExportIds(null);
    setError(null);
    setNotice(t("recipes.exportDone", { count: selectedRecipes.length }));
  };

  const importRules = async (file: File) => {
    pinVisitOrder();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const raw = await file.text();
      let bundle;
      try {
        bundle = parseRecipeBundle(raw);
      } catch (caught) {
        const code = caught instanceof Error ? caught.message : "invalid_bundle";
        setError(t(importErrorKey(code)));
        return;
      }
      const available = new Set(executors.map((item) => item.executor_type));
      const accepted: RecipeTransferItem[] = [];
      let skipped = 0;
      for (const item of bundle.recipes) {
        if (!available.has(item.executor_type)) {
          skipped += 1;
          continue;
        }
        accepted.push(item);
      }
      if (accepted.length === 0) {
        setError(t("recipes.importNoExecutor"));
        return;
      }
      if (
        !window.confirm(
          t("recipes.importConfirm", {
            count: accepted.length,
            skipped: skipped > 0 ? t("recipes.importSkipped", { count: skipped }) : "",
          }),
        )
      ) {
        return;
      }
      for (const item of accepted) {
        await saveRecipe({
          name: item.name,
          match: item.match,
          trigger: item.trigger,
          executor_type: item.executor_type,
          executor_config: item.executor_config,
          can_write_back: item.can_write_back,
          write_back_thread_id: item.write_back_thread_id ?? null,
          hide_on_success: item.hide_on_success,
          include_context: item.include_context,
          unattended: item.unattended !== false,
          max_concurrent: item.max_concurrent ?? null,
          enabled: item.enabled,
        });
      }
      await reload();
      setNotice(
        t("recipes.importDone", {
          count: accepted.length,
          skipped: skipped > 0 ? t("recipes.importSkipped", { count: skipped }) : "",
        }),
      );
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t("recipes.importError"));
    } finally {
      setBusy(false);
      if (importRef.current) {
        importRef.current.value = "";
      }
    }
  };

  const resetDraft = () => {
    openRecipeId.current = undefined;
    setReturnToWork(false);
    setComposing(false);
    setError(null);
    setNotice(null);
    setDraft(emptyDraftFrom(executors, sources));
    setFilterEditorVersion((current) => current + 1);
  };

  const editRecipe = (recipe: RecipeView) => {
    pinVisitOrder();
    setFilterEditorVersion((current) => current + 1);
    setReturnToWork(false);
    setError(null);
    setTrySample("");
    setDraft(
      draftFromRecipe(
        recipe,
        executorByType.get(recipe.executor_type),
        conversations,
      ),
    );
    openRecipeId.current = recipe.id;
    loadActivity(recipe.id);
    requestAnimationFrame(() => {
      formRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    });
  };

  const stopRecipeRun = async (run: RecipeLastRun) => {
    if (!run.work_item_id || run.work_item_version === undefined || !run.run_id) {
      setError(t("recipes.stopNeedsRefresh"));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await dismissWorkItem(
        run.work_item_id,
        run.work_item_version,
        `stop-${run.run_id}-${Date.now()}`,
        new Date().toISOString(),
        run.run_id,
      );
      await reload();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t("recipes.stopError"));
    } finally {
      setBusy(false);
    }
  };

  const toggleRecipe = async (recipe: RecipeView) => {
    pinVisitOrder();
    let queue: "keep" | "clear" | undefined;
    if (recipe.enabled) {
      if (!window.confirm(t("recipes.disableConfirm", { name: recipe.name }))) {
        return;
      }
      queue = window.confirm(t("recipes.disableClearQueue")) ? "clear" : "keep";
    }
    setBusy(true);
    setError(null);
    try {
      rememberSaved(await saveRecipe({ ...recipeToggleInput(recipe), queue }, recipe.id));
      setDraft((current) =>
        current.id === recipe.id
          ? { ...current, enabled: !recipe.enabled }
          : current,
      );
      await reload();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t("recipes.saveError"));
    } finally {
      setBusy(false);
    }
  };

  const openBlank = () => {
    pinVisitOrder();
    resetDraft();
    setComposing(true);
  };

  const applyStarter = (kind: StarterKind) => {
    pinVisitOrder();
    setComposing(true);
    setReturnToWork(false);
    setError(null);
    setFilterEditorVersion((current) => current + 1);
    setDraft(
      withSuggestedName(
        starterDraft(kind, emptyDraftFrom(executors, sources), sources, conversations),
      ),
    );
    requestAnimationFrame(() => {
      formRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    });
  };

  /** Validate and, for broad rules, confirm coverage. False means do not save. */
  const readyToSave = (): boolean => {
    if (formRef.current?.querySelector("form")?.reportValidity() === false) {
      return false;
    }
    if (!draft.executor_type) {
      return false;
    }
    if (taskInstructionRequired && !taskInstructionValue(draft.config).trim()) {
      setError(t("recipes.saveNeedInstruction"));
      return false;
    }
    if (writeBackSaveBlocker) {
      setError(writeBackSaveBlocker);
      return false;
    }
    const match = draftMatch(draft);
    if (!canAutoStart(match, draft)) {
      setError(scopeError(draft, t));
      return false;
    }
    if (attributeFilterIncompleteCount(match.attribute_filter?.root) > 0) {
      setError(t("recipes.attributeSaveBlocked"));
      return false;
    }
    const required = missingRequiredField(catalog, draft.config);
    if (required) {
      setError(t("recipes.errRequired", { field: required }));
      return false;
    }
    const writeBack = draft.can_write_back;
    const nextPull = pullSaveNextCopy(draft, savedRecipe, t);
    if (
      shouldConfirmRecipeSave({
        isNew: !draft.id,
        triggerKind: draft.trigger_kind,
        scope: draft.scope,
        canWriteBack: writeBack,
        preview: matchPreview,
      })
    ) {
      if (
        !window.confirm(
          t("recipes.saveConfirm", {
            coverage: saveCoverageCopy(matchPreview, draft, t),
            after: writeBack
              ? t("recipes.writeBackYes")
              : t("recipes.writeBackNo"),
            rhythm:
              draft.trigger_kind === "pull" && draft.scope !== "thread"
                ? t(writeBack ? "recipes.saveConfirmRhythmReply" : "recipes.saveConfirmRhythm")
                : "",
            next: nextPull ? `\n\n${nextPull.confirm}` : "",
          }),
        )
      ) {
        return false;
      }
    }
    return true;
  };

  const save = async () => {
    if (!readyToSave()) {
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      rememberSaved(await saveRecipe(payloadFor(draft), draft.id));
      const goBack = returnToWork && !draft.id;
      const wasEdit = Boolean(draft.id);
      resetDraft();
      setNotice(t(wasEdit ? "recipes.saveUpdated" : "recipes.saveCreated"));
      if (goBack) {
        onBound?.();
      }
      void reload().catch(() => undefined);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t("recipes.saveError"));
    } finally {
      setBusy(false);
    }
  };

  const listCard =
    recipes.length === 0 ? null : (
      <section className="card recipe-saved" ref={savedListRef}>
        <div className="card-head">
          <h2>{t("recipes.yours")}</h2>
          {exportIds ? (
            <div className="recipe-head-actions">
              <button type="button" className="ghost" onClick={() => setExportIds(null)}>
                {t("recipes.cancel")}
              </button>
              <button
                type="button"
                className="primary"
                disabled={busy || !selectedRecipes.length}
                onClick={exportRules}
              >
                {t("recipes.exportSelected", { count: selectedRecipes.length })}
              </button>
            </div>
          ) : (
            <div className="recipe-head-actions">
              <button
                type="button"
                className="ghost"
                disabled={busy || !visibleRecipes.length}
                onClick={() => {
                  setNotice(null);
                  setExportIds(new Set());
                }}
              >
                {t("recipes.export")}
              </button>
              <button
                type="button"
                className="ghost"
                disabled={busy || executors.length === 0}
                onClick={() => importRef.current?.click()}
              >
                {t("recipes.import")}
              </button>
              <button
                type="button"
                className="primary"
                disabled={busy || executors.length === 0}
                onClick={openBlank}
              >
                {t("recipes.new")}
              </button>
            </div>
          )}
        </div>
        <RecipeListFind
          query={listQuery}
          onChange={(patch) => setListQueryDraft((current) => ({ ...current, ...patch }))}
          onClear={() => setListQueryDraft(EMPTY_RECIPE_LIST_QUERY)}
          facets={listFacets}
          sourceLabels={sourceLabels}
          executorLabels={executorLabels}
          shown={visibleRecipes.length}
          total={recipes.length}
        />
        {exportIds && visibleRecipes.length > 0 ? (
          <div className="recipe-export-actions">
            <button
              type="button"
              className="ghost"
              disabled={selectedRecipes.length === visibleRecipes.length}
              onClick={() => setExportIds(new Set(visibleRecipes.map((recipe) => recipe.id)))}
            >
              {t("recipes.selectAll", { count: visibleRecipes.length })}
            </button>
            <button
              type="button"
              className="ghost"
              disabled={!selectedRecipes.length}
              onClick={() => setExportIds(new Set())}
            >
              {t("recipes.clearSelection")}
            </button>
          </div>
        ) : null}
        {visibleRecipes.length === 0 ? (
          <p className="recipe-find-empty" role="status">
            {t("recipes.findNone")}
            <button
              type="button"
              className="list-refine-clear"
              onClick={() => setListQueryDraft(EMPTY_RECIPE_LIST_QUERY)}
            >
              {t("recipes.findClear")}
            </button>
          </p>
        ) : (
        <ul className="recipe-list">
          {recipePage.items.map((recipe) => {
            const next = nextRunCopy(recipe, t);
            const last = lastRunCopy(recipe, t);
            const conflict = conflictCopy(recipe, recipes, t);
            const summary = recipeChain(
              recipe,
              sources,
              conversations,
              executorByType.get(recipe.executor_type)?.label ??
                recipe.executor_type,
              t,
            )
              .map((step) => step.label)
              .filter(Boolean)
              .join(" · ");
            const meta = [next, last].filter(Boolean).join(" · ");
            const runThread =
              recipe.last_run?.thread_id?.trim() ||
              recipe.match.thread_id?.trim() ||
              "";
            if (exportIds) {
              return (
                <li key={recipe.id} className="recipe-card">
                  <label className="recipe-export-row">
                    <input
                      type="checkbox"
                      checked={exportIds.has(recipe.id)}
                      onChange={() => {
                        const nextIds = new Set(exportIds);
                        if (!nextIds.delete(recipe.id)) nextIds.add(recipe.id);
                        setExportIds(nextIds);
                      }}
                    />
                    <span className="recipe-card-title">
                      <strong title={recipe.name}>{recipe.name}</strong>
                      <span className={`recipe-pill${recipe.enabled ? " is-on" : ""}`}>
                        {recipe.enabled ? t("recipes.on") : t("recipes.off")}
                      </span>
                    </span>
                    <span className="recipe-card-summary" title={summary}>{summary}</span>
                  </label>
                </li>
              );
            }
            const isOpen = draft.id === recipe.id;
            const priority = overlappingPriorityGroup(recipe, recipes);
            const selfRank = priority.find((row) => row.is_self);
            return (
              <li
                key={recipe.id}
                className={`recipe-card${isOpen ? " is-open" : ""}`}
              >
                <button
                  type="button"
                  className="recipe-card-hit"
                  onClick={() => editRecipe(recipe)}
                >
                  <div className="recipe-card-title">
                    <strong title={recipe.name}>{recipe.name}</strong>
                    <span className={`recipe-pill${recipe.enabled ? " is-on" : ""}`}>
                      {recipe.enabled ? t("recipes.on") : t("recipes.off")}
                    </span>
                    {selfRank && selfRank.rank > 0 ? (
                      <span className="recipe-pill">
                        {t("recipes.priorityRank", {
                          rank: selfRank.rank,
                          total: priority.filter((row) => row.enabled).length,
                        })}
                      </span>
                    ) : null}
                  </div>
                  {summary ? (
                    <span className="recipe-card-summary" title={summary}>
                      {summary}
                    </span>
                  ) : null}
                  {meta ? <span className="recipe-card-next">{meta}</span> : null}
                  {conflict ? (
                    <span className="recipe-card-next is-conflict">{conflict}</span>
                  ) : null}
                </button>
                {isOpen ? <RecipeExtensionSummary recipeId={recipe.id} onOpen={onOpenExtension} /> : null}
                <div className="install-actions">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={recipe.enabled}
                    className={`switch${recipe.enabled ? " is-on" : ""}`}
                    disabled={busy}
                    title={recipe.enabled ? t("recipes.off") : t("recipes.on")}
                    onClick={() => {
                      void toggleRecipe(recipe);
                    }}
                  />
                  {runThread && onOpenThread && recipe.last_run ? (
                    <button
                      type="button"
                      className="ghost"
                      disabled={busy}
                      onClick={() => onOpenThread(runThread)}
                    >
                      {t("recipes.openLastRun")}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="ghost"
                    disabled={busy}
                    onClick={() => {
                      pinVisitOrder();
                      if (!window.confirm(t("recipes.deleteConfirm", { name: recipe.name }))) {
                        return;
                      }
                      if (!window.confirm(t("recipes.deleteClearQueue"))) {
                        return;
                      }
                      setBusy(true);
                      void deleteRecipe(recipe.id)
                        .then(() => {
                          if (draft.id === recipe.id) {
                            resetDraft();
                          }
                          return reload();
                        })
                        .catch((caught: unknown) => {
                          setError(
                            caught instanceof Error
                              ? caught.message
                              : t("recipes.deleteError"),
                          );
                        })
                        .finally(() => setBusy(false));
                    }}
                  >
                    {t("recipes.delete")}
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
        )}
        {visibleRecipes.length > RECIPE_LIST_PAGE_SIZE ? (
          <nav className="recipe-pager" aria-label={t("recipes.pageNav")}>
            <button
              type="button"
              className="ghost"
              disabled={recipePage.page <= 1}
              onClick={() => showListPage(recipePage.page - 1)}
            >
              {t("recipes.pagePrev")}
            </button>
            <span className="recipe-pager-count">
              {t("recipes.pageRange", {
                start: recipePage.start,
                end: recipePage.end,
                total: visibleRecipes.length,
              })}
            </span>
            <button
              type="button"
              className="ghost"
              disabled={recipePage.page >= recipePage.pages}
              onClick={() => showListPage(recipePage.page + 1)}
            >
              {t("recipes.pageNext")}
            </button>
          </nav>
        ) : null}
      </section>
    );

  const formCard = (
    <section className="card recipe-editor" ref={formRef}>
      <header className="recipe-editor-head">
        <button
          type="button"
          className="ghost recipe-back"
          onClick={resetDraft}
        >
          {t("recipes.backToList")}
        </button>
        <h2>{formTitle(draft, returnToWork, t)}</h2>
      </header>
      {draft.id
        ? (() => {
            const editing = recipes.find((item) => item.id === draft.id);
            const runs = editing?.recent_runs?.length
              ? editing.recent_runs
              : editing?.last_run
                ? [editing.last_run]
                : [];
            if (!editing) return null;
            const next = (editing.trigger?.kind ?? "push") === "pull"
              ? formatNextRunWhen(editing.next_run_at)
              : null;
            return (
              <RecipeRunHistory
                runs={runs}
                nextRunWhen={next}
                currentTask={taskInstructionValue(editing.executor_config)}
                executorLabel={(type) => executorByType.get(type)?.label}
                onOpenThread={onOpenThread}
                onRunNow={tryThreadId ? () => void runTryOnce(false) : undefined}
                onStopRun={(run) => void stopRecipeRun(run)}
              />
            );
          })()
        : null}
      {!executorsReady && executors.length === 0 ? (
        <p className="muted recipe-loading" role="status">{t("recipes.loading")}</p>
      ) : executors.length === 0 ? (
        <div className="recipe-gate">
          <p className="muted">{t("recipes.noExecutor")}</p>
          {onGoEngine ? (
            <button type="button" className="primary" onClick={onGoEngine}>
              {t("recipes.goEngine")}
            </button>
          ) : null}
        </div>
      ) : (
        <form
          className="recipe-form"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <div className="recipe-stack">
              <section className="recipe-section">
                <header className="recipe-section-head">
                  <span className="recipe-step-no" aria-hidden="true">1</span>
                  <h3>{t("recipes.stageTrigger")}</h3>
                </header>
                <div className="recipe-rows">
                <RecipeRow label={t("recipes.triggerRow")} hint={triggerHint(draft.trigger_kind, t)}>
                  <div className="seg">
                    {triggerChoices(t).map((choice) => (
                      <button
                        key={choice.id}
                        type="button"
                        className={draft.trigger_kind === choice.id ? "active" : undefined}
                        onClick={() =>
                          setDraft((current) =>
                            withSuggestedName(applyTriggerKind(current, choice.id)),
                          )
                        }
                      >
                        {choice.label}
                      </button>
                    ))}
                  </div>
                </RecipeRow>
                {draft.trigger_kind === "pull" ? (
                  <RecipeRow label={t("recipes.interval")} hint={t("recipes.scheduleInstructionsHint")}>
                    <ScheduleField
                      draft={draft}
                      t={t}
                      nextRun={pullSaveNextCopy(draft, savedRecipe, t)?.hint}
                      onChange={(patch) =>
                        setDraft((current) => ({ ...current, ...patch }))
                      }
                    />
                  </RecipeRow>
                ) : null}

                </div>
              </section>

              <section className="recipe-section">
                <header className="recipe-section-head">
                  <span className="recipe-step-no" aria-hidden="true">2</span>
                  <h3>{t("recipes.stageScope")}</h3>
                </header>
                <div className="recipe-rows">
                <RecipeRow label={t("recipes.watchLegend")}>
                  <div className="seg">
                    {scopeChoices(t).map((choice) => (
                      <button
                        key={choice.id}
                        type="button"
                        className={draft.scope === choice.id ? "active" : undefined}
                        onClick={() => {
                          if (
                            choice.id === "tasks" &&
                            draft.scope !== "tasks" &&
                            !window.confirm(
                              t(
                                draft.trigger_kind === "pull"
                                  ? "recipes.scopeTasksConfirmPull"
                                  : "recipes.scopeTasksConfirm",
                              ),
                            )
                          ) {
                            return;
                          }
                          setDraft((current) =>
                            withSuggestedName({ ...current, scope: choice.id }),
                          );
                        }}
                      >
                        {choice.label}
                      </button>
                    ))}
                  </div>
                  {draft.scope === "tasks" ? (
                    <p className="recipe-hint recipe-scope-warn">{t("recipes.scopeTasksWarn")}</p>
                  ) : null}
                  {draft.trigger_kind === "pull" ? (
                    <p className="recipe-hint">
                      {t(draft.scope === "thread" ? "recipes.pullThreadHint" : "recipes.pullScopeHint")}
                    </p>
                  ) : null}
                </RecipeRow>

                {draft.scope === "source" ? (
                  <RecipeRow label={t("recipes.source")}>
                    <MenuSelect
                      value={draft.source}
                      placeholder={t("recipes.chooseSource")}
                      options={sources.map((source) => ({
                        value: source.id,
                        label: source.label,
                      }))}
                      onChange={(source) =>
                        setDraft((current) =>
                          withSuggestedName({
                            ...current,
                            source,
                            unit_kind: unitKindsForSource(sources, source).some(
                              (item) => item.id === current.unit_kind,
                            )
                              ? current.unit_kind
                              : "",
                          }),
                        )
                      }
                    />
                  </RecipeRow>
                ) : null}

                {draft.scope !== "thread"
                  ? unitKindField(draft, sources, setDraft, t)
                  : null}

                {draft.scope === "thread" ? (
                  <RecipeRow label={t("recipes.conversation")}>
                    <MenuSelect
                      value={draft.thread_id}
                      valueLabel={draft.thread_title || draft.thread_id || undefined}
                      valueDetail={connectorChoiceDetail(
                        draft.source,
                        sourceLabels,
                        undefined,
                        draft.thread_id,
                      )}
                      placeholder={t("recipes.chooseConversation")}
                      ariaLabel={t("recipes.conversation")}
                      searchable
                      onLoad={loadConversations}
                      onSearch={searchConversations}
                      resultsReady={conversationsReady}
                      resultsCapped={conversationsCapped}
                      options={conversationOptions}
                      onChange={(thread_id) => {
                        const picked = conversationOptions.find(
                          (item) => item.id === thread_id,
                        );
                        setDraft((current) =>
                          withSuggestedName({
                            ...current,
                            thread_id,
                            thread_title: picked?.label ?? thread_id,
                            source: picked?.source ?? current.source,
                          }),
                        );
                      }}
                    />
                  </RecipeRow>
                ) : null}
                <TextFilterConditions key={`${draft.id ?? "new"}:${filterEditorVersion}`} draft={draft} setDraft={setDraft} t={t} />
                <AttributeFilterConditions
                  draft={draft}
                  setDraft={setDraft}
                  sources={sources}
                  t={t}
                />
                <RecipeRow label={t(draft.trigger_kind === "pull" && draft.scope !== "thread" ? "recipes.previewPullTitle" : "recipes.previewTitle")}>
                  <MatchPreview
                    preview={matchPreview}
                    draft={draft}
                    t={t}
                  />
                  {draft.trigger_kind === "pull" && draft.scope !== "thread" ? (
                    <p className="recipe-hint">{t("recipes.pullScopeBeat")}</p>
                  ) : null}
                  {draft.trigger_kind === "pull" && draft.id && draft.scope !== "thread"
                    && (savedRecipe?.stopped_thread_ids?.length ?? 0) > 0 ? (
                    <ul className="recipe-preview-samples">
                      {savedRecipe?.stopped_thread_ids?.map((threadId) => {
                        const label = previewConversations.find((item) => item.id === threadId)?.label
                          ?? threadId;
                        return (
                          <li key={threadId}>
                            {label}
                            {" "}
                            <button
                              type="button"
                              className="ghost"
                              disabled={busy}
                              onClick={() => {
                                const recipeId = draft.id;
                                if (!recipeId) {
                                  return;
                                }
                                setBusy(true);
                                setError(null);
                                void setRecipeFollow(recipeId, threadId, false)
                                  .then(() => {
                                    setRecipes((current) => {
                                      const list = current.map((item) => {
                                        if (item.id !== recipeId) {
                                          return item;
                                        }
                                        const stopped = (item.stopped_thread_ids ?? [])
                                          .filter((stoppedId) => stoppedId !== threadId);
                                        return {
                                          ...item,
                                          ...(stopped.length
                                            ? { stopped_thread_ids: stopped }
                                            : { stopped_thread_ids: undefined }),
                                        };
                                      });
                                      recipeListCache = list;
                                      return list;
                                    });
                                  })
                                  .catch((caught: unknown) => {
                                    setError(caught instanceof Error
                                      ? caught.message
                                      : t("error.cannotStopFollow"));
                                  })
                                  .finally(() => setBusy(false));
                              }}
                            >
                              {t("thread.resumeFollow")}
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  ) : null}
                  {unsendableCount > 0 ? (
                    <p className="recipe-hint">{t("recipes.previewPullSkip", { count: unsendableCount })}</p>
                  ) : null}
                  {priorityGroup.length > 0 ? (
                    <PriorityPanel rows={priorityGroup} t={t} />
                  ) : null}
                </RecipeRow>
                </div>
              </section>

              <section className="recipe-section">
                <header className="recipe-section-head">
                  <span className="recipe-step-no" aria-hidden="true">3</span>
                  <h3>{t("recipes.stageHandler")}</h3>
                </header>
                <div className="recipe-rows">
                <RecipeRow label={t("recipes.runWith")} hint={catalog?.description}>
                  {executors.length === 1 ? (
                    <p className="recipe-chip">{executors[0].label}</p>
                  ) : (
                    <MenuSelect
                      value={draft.executor_type}
                      options={executors.map((item) => ({
                        value: item.executor_type,
                        label: item.label,
                      }))}
                      onChange={(executor_type) =>
                        setDraft((current) =>
                          withSuggestedName({
                            ...current,
                            executor_type,
                            config: configFromCatalog(
                              executors.find((item) => item.executor_type === executor_type),
                              current.config,
                            ),
                          }),
                        )
                      }
                    />
                  )}
                </RecipeRow>
                <RecipeRow label={t("recipes.instruction")} hint={t("recipes.instructionHint")}
                  descriptionId="recipe-instruction-hint">
                  <textarea
                    aria-label={t("recipes.instruction")} aria-describedby="recipe-instruction-hint"
                    value={taskInstruction}
                    placeholder={t("recipes.instructionPlaceholder")}
                    required={taskInstructionRequired}
                    rows={5}
                    onChange={(event) =>
                      setDraft((current) => {
                        const config: Record<string, string> = {
                          ...current.config,
                          prompt: event.target.value,
                        };
                        delete config.instruction;
                        return { ...current, config };
                      })
                    }
                  />
                </RecipeRow>
                {catalog?.fields.length ? (
                  <RecipeParams
                    catalog={catalog}
                    values={draft.config}
                    fallbackTitle={t("recipes.params")}
                    onChange={(key, value) =>
                      setDraft((current) => ({
                        ...current,
                        config: { ...current.config, [key]: value },
                      }))
                    }
                  />
                ) : null}
                <RecipeRow label={t("recipes.includeContextCheck")} descriptionId="recipe-context-hint"
                  hint={t(draft.trigger_kind === "pull" ? "recipes.includeContextHintPull" : "recipes.includeContextHint")}>
                  {draft.trigger_kind === "pull" ? (
                    <p className="recipe-chip">{t("recipes.contextIncluded")}</p>
                  ) : (
                    <>
                      <SwitchRow
                        label={t("recipes.includeContextCheck")} descriptionId="recipe-context-hint"
                        checked={draft.include_context}
                        onChange={(include_context) =>
                          setDraft((current) => ({ ...current, include_context }))
                        }
                      >
                        {""}
                      </SwitchRow>
                    </>
                  )}
                </RecipeRow>
                <RecipeRow label={t("recipes.unattendedCheck")} descriptionId="recipe-unattended-hint"
                  hint={t("recipes.unattendedHint")}>
                  <SwitchRow
                    label={t("recipes.unattendedCheck")} descriptionId="recipe-unattended-hint"
                    checked={draft.unattended}
                    onChange={(unattended) =>
                      setDraft((current) => ({ ...current, unattended }))
                    }
                  >
                    {""}
                  </SwitchRow>
                </RecipeRow>
                <MoreOptions
                  key={draft.id ?? "new"}
                  draft={draft}
                  setDraft={setDraft}
                  t={t}
                />
                </div>
              </section>

              <section className="recipe-section">
                <header className="recipe-section-head">
                  <span className="recipe-step-no" aria-hidden="true">4</span>
                  <h3>{t("recipes.stageDestination")}</h3>
                </header>
                <div className="recipe-rows">
                <RecipeRow label={t("recipes.result")}>
                  <div className="seg" role="group" aria-label={t("recipes.result")}>
                    <button
                      type="button"
                      className={draft.can_write_back ? "active" : undefined}
                      aria-pressed={draft.can_write_back}
                      onClick={() =>
                        setDraft((current) => ({ ...current, can_write_back: true }))
                      }
                    >
                      {t("recipes.writeBackYes")}
                    </button>
                    <button
                      type="button"
                      className={!draft.can_write_back ? "active" : undefined}
                      aria-pressed={!draft.can_write_back}
                      onClick={() =>
                        setDraft((current) => ({ ...current, can_write_back: false }))
                      }
                    >
                      {t("recipes.writeBackNo")}
                    </button>
                  </div>
                </RecipeRow>
                {draft.can_write_back ? (
                  <RecipeRow label={t("recipes.writeBackTo")}>
                    <MenuSelect
                      value={draft.write_back_thread_id}
                      options={writeBackOptions}
                      valueLabel={writeBackAwaitsThread
                        ? t("recipes.writeBackOriginal")
                        : draft.write_back_thread_id || writeBackOptions.length || writeBackUnchanged
                          ? t("recipes.writeBackTargetUnavailable", { name: writeBackLabel })
                          : t("recipes.writeBackNoTargets")}
                      placeholder={t("recipes.searchConversation")}
                      searchable
                      onLoad={loadConversations}
                      onSearch={searchConversations}
                      resultsReady={conversationsReady}
                      resultsCapped={conversationsCapped}
                      ariaLabel={t("recipes.writeBackTo")}
                      onChange={(write_back_thread_id) =>
                        setDraft((current) => ({ ...current, write_back_thread_id }))
                      }
                    />
                    {writeBackAwaitsThread ? (
                      <p className="recipe-hint">{t("recipes.writeBackHint")}</p>
                    ) : !canWriteBack && (writeBackOptions.length > 0 || draft.write_back_thread_id || writeBackUnchanged) ? (
                      <p className="recipe-hint" role="status">
                        {t(writeBackOptions.length
                          ? "recipes.writeBackUnavailable"
                          : "recipes.writeBackNoTargets")}
                        {writeBackUnchanged ? <> {t("recipes.writeBackPreserved")}</> : null}
                      </p>
                    ) : canWriteBack ? (
                      <p className="recipe-hint">
                        {t(draft.write_back_thread_id
                          ? "recipes.writeBackHintSelected"
                          : draft.trigger_kind === "pull" && draft.scope === "thread"
                            ? "recipes.writeBackHintPull"
                            : draft.trigger_kind === "pull"
                              ? "recipes.writeBackHintPullScope"
                              : "recipes.writeBackHint")}
                      </p>
                    ) : null}
                  </RecipeRow>
                ) : null}
                </div>
              </section>
          </div>

          <div className="recipe-form-foot">
            <label className="recipe-name">
              <span>{t("recipes.name")}</span>
              <input
                value={draft.name}
                placeholder={suggestedName}
                onChange={(event) =>
                  setDraft((current) => ({
                    ...current,
                    name: event.target.value,
                    nameTouched: true,
                  }))
                }
              />
            </label>
            <div className="recipe-enabled" title={draft.enabled ? undefined : t("recipes.enabledOffHint")}>
              <SwitchRow
                label={t("recipes.enabledCheck")}
                checked={draft.enabled}
                onChange={(enabled) => setDraft((current) => ({ ...current, enabled }))}
              >
                {t("recipes.enabledCheck")}
              </SwitchRow>
            </div>
            <div className="recipe-actions">
              {draft.id || returnToWork || composing ? (
                <button
                  type="button"
                  className="ghost"
                  onClick={resetDraft}
                >
                  {t("recipes.cancel")}
                </button>
              ) : null}
              {draft.id && tryChoices.length > 1 ? (
                <label className="recipe-try-sample">
                  <span>{t("recipes.trySample")}</span>
                  <MenuSelect
                    value={tryThreadId ?? ""}
                    options={tryChoices.map((item) => {
                      const row = annotateConnector(item, sourceLabels);
                      return {
                        value: row.id,
                        label: row.label,
                        ...(row.detail ? { detail: row.detail } : {}),
                      };
                    })}
                    onChange={setTrySample}
                  />
                </label>
              ) : null}
              {draft.id ? (
                <button
                  type="button"
                  className="ghost"
                  disabled={busy || !tryThreadId}
                  title={
                    !tryThreadId
                      ? t("recipes.tryNeedChat")
                      : dirty
                        ? `${t("recipes.tryTitle")} · ${t("recipes.trySavesFirst")}`
                        : t("recipes.tryTitle")
                  }
                  onClick={() => {
                    void runTryOnce(false);
                  }}
                >
                  {t("recipes.tryOnce")}
                </button>
              ) : null}
              {draft.id &&
              draft.can_write_back &&
              tryThreadId ? (
                <button
                  type="button"
                  className="ghost"
                  disabled={busy || !writeBackAvailable(draft, conversations, tryThreadId)}
                  title={t(writeBackAvailable(draft, conversations, tryThreadId)
                    ? "recipes.trySendTitle" : "recipes.writeBackUnavailable")}
                  onClick={() => {
                    void runTryOnce(true);
                  }}
                >
                  {t("recipes.tryOnceSend")}
                </button>
              ) : null}
              <button
                type="submit"
                className="primary"
                disabled={busy || Boolean(saveBlocker || writeBackSaveBlocker)}
                title={saveBlocker ?? writeBackSaveBlocker ?? undefined}
              >
                {busy
                  ? t("recipes.saving")
                  : draft.id
                    ? t("recipes.update")
                    : returnToWork
                      ? t("recipes.bindBack")
                      : t("recipes.save")}
              </button>
            </div>
            {saveBlocker ? (
              <p className="muted recipe-try-hint is-blocking" role="status">
                {saveBlocker}
              </p>
            ) : !draft.id ? (
              <p className="muted recipe-try-hint">{t("recipes.tryNeedSave")}</p>
            ) : !tryThreadId ? (
              <p className="muted recipe-try-hint">{t("recipes.tryNeedChat")}</p>
            ) : null}
          </div>
        </form>
      )}
    </section>
  );

  const showGuide = awaitingStart;
  const loadingCard = (
    <section className="card recipe-saved" aria-busy="true">
      <div className="card-head">
        <h2>{t("recipes.yours")}</h2>
      </div>
      <ul className="recipe-list">
        {[0, 1, 2].map((index) => (
          <li key={index} className="recipe-skeleton" aria-hidden="true">
            <span />
            <span />
          </li>
        ))}
      </ul>
      <p className="muted recipe-loading" role="status">{t("recipes.loading")}</p>
    </section>
  );

  return (
    <div className="page page-wide page-recipes">
      <header className="page-hero">
        <p className="page-eyebrow">{t("recipes.eyebrow")}</p>
        <h1>{t("recipes.title")}</h1>
        <p className="page-lead">{t("recipes.lead")}</p>
      </header>
      {notice ? <p className="action-ok recipe-page-notice">{notice}</p> : null}
      {error ? <p className="action-error recipe-page-notice">{error}</p> : null}
      {showGuide && executorsReady && executors.length === 0 ? (
        <section className="recipe-empty">
          <span className="recipe-empty-icon"><FlowIcon /></span>
          <h2>{t("recipes.noAgentTitle")}</h2>
          <p>{t("recipes.noExecutor")}</p>
          {onGoEngine ? (
            <button type="button" className="primary" onClick={onGoEngine}>
              {t("recipes.goEngine")}
            </button>
          ) : null}
        </section>
      ) : null}
      {showGuide && !(executorsReady && executors.length === 0) ? (
        <section className="recipe-start">
          <div className="recipe-start-head">
            <h2>{t("recipes.startersTitle")}</h2>
            <div className="recipe-start-actions">
              <button
                type="button"
                className="ghost"
                disabled={busy}
                onClick={() => importRef.current?.click()}
              >
                {t("recipes.import")}
              </button>
              <button type="button" className="primary" onClick={openBlank}>
                <PlusIcon />
                {t("recipes.startBlank")}
              </button>
            </div>
          </div>
          <div className="recipe-template-grid">
            {(
              [
                ["chat", ChatIcon, "recipes.starterChat", "recipes.starterChatBody",
                  ["recipes.flow.newMessage", "recipes.flow.agent", "recipes.flow.backToChat"]],
                ["channel", ConnectIcon, "recipes.starterChannel", "recipes.starterChannelBody",
                  ["recipes.flow.newTask", "recipes.flow.agent", "recipes.flow.backToSource"]],
                ["schedule", ClockIcon, "recipes.starterSchedule", "recipes.starterScheduleBody",
                  ["recipes.flow.hourly", "recipes.flow.agent", "recipes.flow.backToChat"]],
                ["sweep", ClockIcon, "recipes.starterSweep", "recipes.starterSweepBody",
                  ["recipes.flow.hourly", "recipes.flow.agent", "recipes.flow.backToSource"]],
              ] as const
            ).map(([kind, Icon, titleKey, bodyKey, flow]) => (
              <button
                key={kind}
                type="button"
                className="recipe-template"
                onClick={() => applyStarter(kind)}
              >
                <span className="recipe-template-title">
                  <span className="recipe-template-icon"><Icon /></span>
                  <strong>{t(titleKey)}</strong>
                </span>
                <span className="recipe-template-body">{t(bodyKey)}</span>
                <span className="recipe-template-flow">
                  {flow.map((step, index) => (
                    <span key={step}>
                      {index > 0 ? <span className="recipe-flow-arrow" aria-hidden="true">→</span> : null}
                      <span className="recipe-flow-chip">{t(step)}</span>
                    </span>
                  ))}
                </span>
              </button>
            ))}
          </div>
          <ol className="recipe-how" aria-label={t("recipes.howTitle")}>
            <li>
              <strong>{t("recipes.step1Title")}</strong>
              <span>{t("recipes.step1Body")}</span>
            </li>
            <li>
              <strong>{t("recipes.step2Title")}</strong>
              <span>{t("recipes.step2Body")}</span>
            </li>
            <li>
              <strong>{t("recipes.step3Title")}</strong>
              <span>{t("recipes.step3Body")}</span>
            </li>
          </ol>
        </section>
      ) : null}
      {showListSkeleton ? loadingCard : editing ? formCard : listCard}
      <input
        ref={importRef}
        type="file"
        accept="application/json,.json"
        hidden
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (file) {
            void importRules(file);
          }
        }}
      />
    </div>
  );
}

function RecipeExtensionSummary({
  recipeId,
  onOpen,
}: {
  recipeId: string;
  onOpen?: (page: { extensionId: string; pageId: string; query?: string }) => void;
}) {
  const [summary, setSummary] = useState<{
    extension_id?: string;
    items: Array<{ label: string; value: string; hint?: string }>;
    page?: { page_id: string; query?: string };
  } | null>(null);
  useEffect(() => {
    let active = true;
    void window.regenic.extensionSummary(recipeId).then((next) => {
      if (active) setSummary(next);
    });
    return () => {
      active = false;
    };
  }, [recipeId]);
  if (!summary?.items.length) return null;
  const text = summary.items.map((item) => `${item.label} ${item.value}`).join(" · ");
  const extensionId = summary.extension_id;
  const page = summary.page;
  if (!extensionId || !page) {
    return <div className="recipe-card-next">{text}</div>;
  }
  return (
    <button
      type="button"
      className="recipe-card-next"
      onClick={() => {
        onOpen?.({
          extensionId,
          pageId: page.page_id,
          query: page.query,
        });
      }}
    >
      {text}
    </button>
  );
}
