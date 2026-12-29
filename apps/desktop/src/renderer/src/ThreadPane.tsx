import { memo, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  answerConversationPrompt,
  ConversationPromptError,
  currentApiOrigin,
  fetchWorkRunDetail,
  isKernelNetworkError,
  isKernelTimeoutError,
  sendForward,
  sendReply,
} from "./api";
import { Composer, type ComposerDraft } from "./Composer";
import { formatSelectedCopy, writeClipboard } from "./copy-message";
import { ForwardSheet } from "./ForwardSheet";
import {
  canForwardItem,
  forwardAttachmentNames,
  forwardPickerTargets,
  previewForwardText,
  type ForwardPickerTarget,
} from "./forward-preview";
import { nextMessageSelection, selectedInOrder } from "./message-selection";
import type { CreateTarget } from "./inbox-drafts";
import { WorkContextStrip } from "./WorkContextStrip";
import { ThreadRunCard } from "./ThreadRuns";
import { PromptHandoffDock } from "./PromptHandoffDock";
import { promptKey, ThreadPromptPanel } from "./ThreadPromptPanel";
import { threadSyncLabel, threadSyncTone } from "./format";
import { ThreadAttributes } from "./ThreadAttributes";
import { inboxListNavDelta, isTypingShortcutTarget, latestMessage, type InboxThread } from "./inbox";
import {
  messageRole,
  readingMessages,
  sameUtterance,
  threadActivityNote,
  threadFaceTags,
  threadLoadedCountCopy,
  threadTitle,
  deliveryNeedsYou,
  workCanAcknowledge,
  workNextStepCopy,
  workOperatorText,
} from "./message-view";
import { ThreadFaceTags } from "./ThreadFaceTags";
import { useLocale } from "./LocaleContext";
import { HideIcon, PinIcon, ShowIcon, ChevronIcon, SearchIcon, SparkleIcon } from "./Icons";
import {
  ThreadMessageList,
  type ThreadMessageListHandle,
} from "./ThreadMessageList";
import { isAgentTranscript, threadDisplayRows } from "./agent-transcript";
import { ThreadTitleField } from "./ThreadTitleField";
import type { FindHit } from "./context-search";
import { ThreadFindBar } from "./ThreadFindBar";
import type {
  ForwardView,
  InboxViewItem,
  PersonalEngineView,
  PromptAnswerItem,
  ReplyView,
  ThreadPrompt,
} from "./types";
import type { MessageKey } from "../../shared/i18n.ts";

function newClientRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `local-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export const ThreadPane = memo(function ThreadPane({
  thread,
  locateEventId,
  pull,
  opening,
  openError,
  hasOlder,
  loadingOlder,
  onLoadOlder,
  onRetry,
  onRefresh,
  onApplyOutbound,
  onRefreshThread,
  onCommitDraft,
  onRename,
  onPin,
  onHide,
  hasPrevious = false,
  hasNext = false,
  onSelectPrevious,
  onSelectNext,
  paneRef,
  onRunWork,
  onReconcileDelivery,
  onDismissWork,
  onSetFollow,
  onAcknowledgeWork,
  onBindRecipe,
  forwardTargets = [],
  createTargets = [],
  onForwardCreated,
  onAskAbout,
  onRevealFind,
  onOpenSource,
}: {
  thread: InboxThread;
  locateEventId?: string;
  pull?: PersonalEngineView["pull"];
  opening: boolean;
  openError: string | null;
  hasOlder: boolean;
  loadingOlder: boolean;
  onLoadOlder: () => void;
  onRetry: () => void;
  onRefresh: () => Promise<void>;
  onApplyOutbound?: (item: InboxViewItem, clientRequestId?: string) => void;
  onRefreshThread?: () => Promise<void>;
  onCommitDraft?: (
    installationId: string,
    draft: ComposerDraft,
    draftId: string,
  ) => Promise<unknown>;
  onRename: (title: string | null) => Promise<void>;
  onPin: (pinned: boolean) => Promise<void>;
  onHide?: (hidden: boolean) => Promise<void>;
  hasPrevious?: boolean;
  hasNext?: boolean;
  onSelectPrevious?: () => void;
  onSelectNext?: () => void;
  paneRef?: { current: HTMLElement | null };
  onRunWork?: () => Promise<void>;
  onReconcileDelivery?: (resolution: "sent" | "not_sent") => Promise<void>;
  onDismissWork?: () => Promise<void>;
  onSetFollow?: (recipeId: string, stopped: boolean) => Promise<void>;
  onAcknowledgeWork?: () => Promise<void>;
  onBindRecipe?: () => void;
  forwardTargets?: InboxThread[];
  createTargets?: CreateTarget[];
  onForwardCreated?: (result: ForwardView) => Promise<void>;
  onAskAbout?: () => void;
  onRevealFind?: (hit: FindHit) => Promise<boolean>;
  onOpenSource?: (threadId: string) => void;
}) {
  const { t } = useLocale();
  const [findOpen, setFindOpen] = useState(false);
  const [findState, setFindState] = useState<{ query: string; eventId: string | null }>({ query: "", eventId: null });
  const [findMiss, setFindMiss] = useState(false);
  const findTicket = useRef(0);
  const [composerSeed, setComposerSeed] = useState<{ text: string; nonce: number } | null>(null);
  const [quote, setQuote] = useState<InboxViewItem | null>(null);
  const [pending, setPending] = useState<InboxViewItem[]>([]);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [forward, setForward] = useState<{
    mode: "messages" | "transcript";
    eventIds?: string[];
    preview: string;
    files: string[];
  } | null>(null);
  const [forwardError, setForwardError] = useState<string | null>(null);
  const [forwarding, setForwarding] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [selectAnchor, setSelectAnchor] = useState<string | null>(null);
  const selectedIdsRef = useRef<string[]>([]);
  const selectAnchorRef = useRef<string | null>(null);
  const selectableIdsRef = useRef<string[]>([]);
  const listRef = useRef<ThreadMessageListHandle>(null);
  const readingRef = useRef<{
    threadId: string;
    source: InboxViewItem[];
    reading: InboxViewItem[];
  }>({ threadId: "", source: [], reading: [] });
  const { merged, activityNote } = useMemo(() => {
    const seen = new Set(thread.messages.map((item) => item.event.id));
    const source = [
      ...thread.messages,
      ...pending.filter((item) => !seen.has(item.event.id)),
    ];
    const previous =
      readingRef.current.threadId === thread.id
        ? { source: readingRef.current.source, reading: readingRef.current.reading }
        : undefined;
    const reading = readingMessages({ ...thread, messages: source }, previous);
    readingRef.current = { threadId: thread.id, source, reading };
    return {
      merged: reading,
      activityNote: threadActivityNote({ ...thread, messages: source }),
    };
  }, [thread, pending, t]);
  const [retiredPrompts, setRetiredPrompts] = useState<ReadonlySet<string>>(() => new Set());
  const [promptNotice, setPromptNotice] = useState<string | null>(null);
  const cardIdentity = (prompt: ThreadPrompt) => JSON.stringify([thread.id, promptKey(prompt), prompt.questions]);
  const prompts = thread.prompts.filter((prompt) => !retiredPrompts.has(cardIdentity(prompt)));
  useEffect(() => {
    setRetiredPrompts(new Set());
    setPromptNotice(null);
  }, [thread.id]);
  const locatedRef = useRef<string | null>(null);
  const [locateUnavailable, setLocateUnavailable] = useState(false);
  useEffect(() => {
    if (!locateEventId) { setLocateUnavailable(false); return; }
    const key = `${thread.id}:${locateEventId}`;
    if (locatedRef.current === key) return;
    const frame = requestAnimationFrame(() => {
      const located = listRef.current?.scrollToEvent(locateEventId) ?? false;
      setLocateUnavailable(!located && !opening);
      if (located) locatedRef.current = key;
    });
    return () => cancelAnimationFrame(frame);
  }, [thread.id, locateEventId, merged, opening]);
  const canReply = thread.can_send && prompts.length === 0;
  const syncNote = threadSyncLabel(thread.id, pull);
  const syncTone = threadSyncTone(thread.id, pull);
  const quoteMessage = useCallback((item: InboxViewItem) => {
    setQuote(item);
  }, []);
  const pickerTargets = useMemo(
    () =>
      forwardPickerTargets({
        sourceThreadId: thread.id,
        threads: forwardTargets.map((item) => ({
          id: item.id,
          can_send: item.can_send,
          channel_label: item.channel_label,
          title: threadTitle(item),
        })),
        createTargets,
        newChannel: (channel) => t("inbox.newChannel", { channel }),
      }),
    [createTargets, forwardTargets, t, thread.id],
  );
  const selectableIds = useMemo(
    () => merged.filter(canForwardItem).map((item) => item.event.id),
    [merged],
  );
  selectedIdsRef.current = selectedIds;
  selectAnchorRef.current = selectAnchor;
  selectableIdsRef.current = selectableIds;
  const selectedItems = useMemo(
    () => selectedInOrder(merged.filter(canForwardItem), selectedIds),
    [merged, selectedIds],
  );
  const openForwardItems = useCallback(
    (items: InboxViewItem[], mode: "messages" | "transcript") => {
      const utterances = items.filter(canForwardItem);
      if (utterances.length === 0) {
        return;
      }
      setForwardError(null);
      setForward({
        mode,
        eventIds: utterances.map((item) => item.event.id),
        preview: previewForwardText({
          mode,
          title: mode === "transcript" ? threadTitle(thread) : undefined,
          utterances: utterances.map((item) => ({
            occurred_at: item.event.occurred_at,
            channel_label: item.channel_label,
            actor_label: item.actor_label,
            body_text: item.body_text,
            attachments: item.attachments,
          })),
        }),
        files: forwardAttachmentNames(utterances),
      });
    },
    [thread],
  );
  const openForwardMessage = useCallback(
    (item: InboxViewItem) => {
      const batch =
        selectedIds.includes(item.event.id) && selectedItems.length > 1
          ? selectedItems
          : [item];
      openForwardItems(batch, "messages");
    },
    [openForwardItems, selectedIds, selectedItems],
  );
  const openForwardConversation = useCallback(() => {
    openForwardItems(merged.filter(canForwardItem), "transcript");
  }, [merged, openForwardItems]);
  const toggleSelect = useCallback((id: string, range: boolean) => {
    const next = nextMessageSelection({
      selected: selectedIdsRef.current,
      id,
      orderedIds: selectableIdsRef.current,
      range,
      anchor: selectAnchorRef.current,
    });
    selectedIdsRef.current = next.selected;
    selectAnchorRef.current = next.anchor;
    setSelectedIds(next.selected);
    setSelectAnchor(next.anchor);
  }, []);
  const copySelected = useCallback(() => {
    void writeClipboard(formatSelectedCopy(selectedItems));
  }, [selectedItems]);

  useEffect(() => {
    setQuote(null);
    setComposerSeed(null);
    setSendError(null);
    setPending([]);
    setForward(null);
    setForwardError(null);
    selectedIdsRef.current = [];
    selectAnchorRef.current = null;
    setSelectedIds([]);
    setSelectAnchor(null);
    setFindOpen(false);
  }, [thread.id]);

  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key.toLowerCase() !== "f" || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      event.preventDefault();
      setFindOpen(true);
      window.requestAnimationFrame(() => document.querySelector<HTMLInputElement>(".thread-find input")?.select());
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    setPending((current) =>
      current.filter((item) => !ackedOutbound(item, thread.messages)),
    );
  }, [thread.messages]);

  const answerPrompt = async (prompt: ThreadPrompt, answers: PromptAnswerItem[]) => {
    setSending(true);
    setSendError(null);
    setPromptNotice(null);
    const identity = cardIdentity(prompt);
    try {
      await answerConversationPrompt({
        thread_id: thread.id,
        prompt_id: prompt.prompt_id,
        prompt_run_id: prompt.prompt_run_id,
        answers,
      });
      setRetiredPrompts((current) => new Set(current).add(identity));
    } catch (caught) {
      if (!(caught instanceof ConversationPromptError) || ![404, 409, 410].includes(caught.status)) {
        setSendError(caught instanceof Error ? caught.message : t("error.cannotSend"));
        setSending(false);
        return;
      }
      if (caught.status !== 409) {
        setRetiredPrompts((current) => new Set(current).add(identity));
      }
      setPromptNotice(t(caught.status === 409 ? "prompt.refreshRequired" : "prompt.expired"));
    }
    try {
      await onRefresh();
    } catch {
      // The submission outcome is known even if refreshing the conversation fails.
    } finally {
      setSending(false);
    }
  };

  const submitForward = async (target: ForwardPickerTarget, text: string) => {
    if (!forward) {
      return;
    }
    setForwarding(true);
    setForwardError(null);
    try {
      const result = await sendForward({
        source_thread_id: thread.id,
        event_ids: forward.eventIds,
        target:
          target.kind === "create"
            ? { installation_id: target.id, create: true }
            : { thread_id: target.id },
        mode: forward.mode,
        text,
      });
      setForward(null);
      selectedIdsRef.current = [];
      selectAnchorRef.current = null;
      setSelectedIds([]);
      setSelectAnchor(null);
      if (result.created) {
        await onForwardCreated?.(result);
      } else {
        await onRefresh();
      }
    } catch (caught) {
      setForwardError(
        caught instanceof Error ? caught.message : t("error.cannotForward"),
      );
    } finally {
      setForwarding(false);
    }
  };

  const send = async (draft: ComposerDraft, retryClientRequestId?: string) => {
    setSending(true);
    setSendError(null);
    const clientRequestId = retryClientRequestId ?? newClientRequestId();
    const optimistic = localOutbound(thread, draft, clientRequestId);
    setPending((current) => [
      ...current.filter(
        (item) =>
          item.client_request_id !== clientRequestId &&
          item.event.id !== optimistic.event.id,
      ),
      optimistic,
    ]);
    listRef.current?.scrollToEnd();
    try {
      if (thread.draft_installation_id && onCommitDraft) {
        await onCommitDraft(thread.draft_installation_id, draft, thread.id);
        setPending((current) =>
          current.filter((item) => item.client_request_id !== clientRequestId),
        );
      } else {
        const result: ReplyView = await sendReply({
          thread_id: thread.id,
          text: draft.text,
          reply_to_event_id: draft.reply_to?.event.id,
          attachments: draft.attachments,
          client_request_id: clientRequestId,
        });
        const applied = {
          ...result.item,
          client_request_id: result.client_request_id ?? clientRequestId,
          send_state: undefined,
        };
        onApplyOutbound?.(applied, clientRequestId);
        setPending((current) =>
          current.filter((item) => item.client_request_id !== clientRequestId),
        );
      }
      setQuote(null);
      await (onRefreshThread ?? onRefresh)();
    } catch (caught) {
      setSendError(sendFailureCopy(caught, t));
      setPending((current) =>
        current.map((item) =>
          item.client_request_id === clientRequestId
            ? { ...item, send_state: "failed" as const }
            : item,
        ),
      );
      throw caught instanceof Error ? caught : new Error(t("error.sendFailed"));
    } finally {
      setSending(false);
    }
  };

  const retryFailed = async (item: InboxViewItem) => {
    if (!item.client_request_id || item.send_state !== "failed") {
      return;
    }
    await send(
      {
        text: item.body_text ?? "",
        attachments: (item.attachments ?? []).flatMap((file) =>
          file.data_base64
            ? [
                {
                  filename: file.filename,
                  media_type: file.media_type,
                  data_base64: file.data_base64,
                },
              ]
            : [],
        ),
      },
      item.client_request_id,
    );
  };
  const resultSummary = workOperatorText(thread.work?.result_summary);
  const failureReason = workOperatorText(thread.work?.failure_reason)
    || thread.work?.failure_reason?.trim()
    || "";
  const awaitingPrompt = prompts.length > 0;
  const conversationClosed = !awaitingPrompt && !thread.can_send;
  const needsDeliveryRetry = deliveryNeedsYou(thread.work?.delivery);
  const startNeedsConfirmation = thread.work?.start_state === "pending" ||
    thread.work?.start_state === "uncertain";
  // While a prompt is up, skip generic next-step hints — but keep delivery failures.
  const workHint =
    awaitingPrompt && !needsDeliveryRetry && !startNeedsConfirmation
      ? null
      : startNeedsConfirmation || needsDeliveryRetry || !(resultSummary || failureReason)
        ? workNextStepCopy(thread)
        : null;
  const heading = threadTitle(thread);
  const agentTranscript = isAgentTranscript(thread);
  const revealEvent = (eventId: string) => {
    listRef.current?.scrollToEvent(eventId);
  };
  const runCard = (compact: boolean) => thread.work?.run_id ? (
    <ThreadRunCard
      key={`${thread.id}:${thread.work.run_id}`}
      work={thread.work}
      heading={heading}
      messages={merged}
      compact={compact}
      onRevealEvent={revealEvent}
    />
  ) : null;
  const showComposerDock =
    selectedIds.length > 0 ||
    Boolean(forward) ||
    Boolean(activityNote && prompts.length === 0) ||
    prompts.length > 0 ||
    canReply ||
    conversationClosed;
  const subLabel = thread.conversation_label || thread.label;
  const showSubLabel = Boolean(subLabel && subLabel !== heading);
  const canRun =
    Boolean(onRunWork) &&
    Boolean(thread.work) &&
    thread.work?.delivery?.status !== "uncertain" &&
    (thread.work?.status === "open" ||
      thread.work?.status === "failed" ||
      thread.work?.status === "skipped" ||
      (thread.work?.status === "done" && needsDeliveryRetry));
  const canReconcileDelivery = thread.work?.delivery?.status === "uncertain" &&
    Boolean(onReconcileDelivery);
  const canStop =
    Boolean(onDismissWork) &&
    Boolean(thread.work) &&
    (thread.work?.status === "running" || thread.work?.status === "waiting_human");
  const canDismiss =
    Boolean(onDismissWork) &&
    Boolean(thread.work) &&
    thread.work?.status === "open";
  const follows = thread.pull_follows ?? [];
  const canFollow = Boolean(onSetFollow) && follows.length > 0;
  const canAcknowledge = Boolean(onAcknowledgeWork)
    && Boolean(resultSummary)
    && workCanAcknowledge(thread.work, "done");
  const canAcknowledgeFailure = Boolean(onAcknowledgeWork)
    && Boolean(resultSummary || failureReason)
    && workCanAcknowledge(thread.work, "failed");
  const canBind = Boolean(onBindRecipe) && !thread.work?.recipe_id;
  const canForwardConversation = merged.some(canForwardItem);
  const tags = threadFaceTags(thread);
  const setPaneNode = (node: HTMLElement | null) => {
    if (paneRef) {
      paneRef.current = node;
    }
  };
  const onPaneKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (isTypingShortcutTarget(event.target)) {
      return;
    }
    const delta = inboxListNavDelta(event);
    if (!delta) {
      return;
    }
    event.preventDefault();
    if (delta === 1) {
      onSelectNext?.();
    } else {
      onSelectPrevious?.();
    }
  };

  return (
    <article
      ref={setPaneNode}
      className={`thread-pane${agentTranscript ? " is-agent" : ""}`}
      tabIndex={-1}
      onKeyDown={onPaneKeyDown}
    >
      <header className="thread-head">
        <div className="thread-head-main">
          <div className="thread-identity">
            <h1>
              <ThreadTitleField
                className="thread-title"
                value={heading}
                onSave={onRename}
              />
            </h1>
            <button
              type="button"
              className={`item-tool thread-pin${thread.pinned ? " is-on" : ""}`}
              aria-label={thread.pinned ? t("inbox.unpin") : t("inbox.pin")}
              title={thread.pinned ? t("inbox.unpin") : t("inbox.pin")}
              onClick={() => {
                void onPin(!thread.pinned);
              }}
            >
              <PinIcon filled={thread.pinned} />
            </button>
            {onHide ? (
              <button
                type="button"
                className="item-tool thread-hide"
                aria-label={thread.hidden ? t("inbox.show") : t("inbox.hide")}
                title={thread.hidden ? t("inbox.showTitle") : t("inbox.hideTitle")}
                onClick={() => {
                  void onHide(!thread.hidden);
                }}
              >
                {thread.hidden ? <ShowIcon /> : <HideIcon />}
              </button>
            ) : null}
            <div className="thread-nav">
              <button
                type="button"
                className={`item-tool${findOpen ? " is-on" : ""}`}
                aria-label={t("thread.find")}
                title={`${t("thread.find")} (⌘F)`}
                aria-keyshortcuts="Meta+F Control+F"
                aria-pressed={findOpen}
                onClick={() => setFindOpen((open) => !open)}
              >
                <SearchIcon />
              </button>
              {onAskAbout ? (
                <button
                  type="button"
                  className="item-tool"
                  aria-label={t("thread.askAbout")}
                  title={t("thread.askAbout")}
                  onClick={onAskAbout}
                >
                  <SparkleIcon />
                </button>
              ) : null}
              <span className="thread-nav-divider" aria-hidden="true" />
              <button
                type="button"
                className="item-tool"
                aria-label={t("inbox.previous")}
                title={`${t("inbox.previous")} (K)`}
                aria-keyshortcuts="K Alt+ArrowUp"
                disabled={!hasPrevious}
                onClick={() => onSelectPrevious?.()}
              >
                <span className="thread-nav-icon is-prev">
                  <ChevronIcon />
                </span>
              </button>
              <button
                type="button"
                className="item-tool"
                aria-label={t("inbox.next")}
                title={`${t("inbox.next")} (J)`}
                aria-keyshortcuts="J Alt+ArrowDown"
                disabled={!hasNext}
                onClick={() => onSelectNext?.()}
              >
                <span className="thread-nav-icon">
                  <ChevronIcon />
                </span>
              </button>
            </div>
          </div>
          <div className="thread-meta-row">
            <div className="thread-tags">
              <ThreadFaceTags tags={tags} />
              <p className="thread-sub">
                {threadLoadedCountCopy({
                  opening,
                  loaded: agentTranscript
                    ? threadDisplayRows(merged, true).filter((row) => row.kind === "item").length
                    : merged.length,
                  hasOlder,
                })}
                {showSubLabel ? ` · ${subLabel}` : ""}
                {loadingOlder ? (
                  <span className="thread-sync">
                    <span className="dot" />
                    {t("thread.loadingEarlier")}
                  </span>
                ) : null}
                {syncNote && (!loadingOlder || syncTone === "error") ? (
                  <span className={`thread-sync${syncTone === "error" ? " is-error" : ""}`}>
                    <span className="dot" />
                    {syncNote}
                  </span>
                ) : null}
              </p>
            </div>
            {canForwardConversation || canRun || canStop || canDismiss || canFollow || canAcknowledge || canAcknowledgeFailure || canBind || canReconcileDelivery ? (
              <div className="thread-actions">
                {canForwardConversation ? (
                  <button
                    type="button"
                    className="ghost thread-run"
                    title={t("thread.forwardConversationTitle")}
                    onClick={openForwardConversation}
                  >
                    {t("thread.forwardConversation")}
                  </button>
                ) : null}
                {canBind ? (
                  <button
                    type="button"
                    className="ghost thread-run"
                    title={t("thread.bindRecipeTitle")}
                    onClick={onBindRecipe}
                  >
                    {t("thread.bindRecipe")}
                  </button>
                ) : null}
                {canStop ? (
                  <button
                    type="button"
                    className="ghost thread-run"
                    title={t("thread.stopTitle")}
                    onClick={() => {
                      void onDismissWork?.();
                    }}
                  >
                    {t("thread.stop")}
                  </button>
                ) : null}
                {canDismiss ? (
                  <button
                    type="button"
                    className="ghost thread-run"
                    title={t(follows.length > 0 ? "thread.dismissScheduledTitle" : "thread.dismissTitle")}
                    onClick={() => {
                      void onDismissWork?.();
                    }}
                  >
                    {t("thread.dismiss")}
                  </button>
                ) : null}
                {follows.map((follow) => (
                  <button
                    key={follow.recipe_id}
                    type="button"
                    className="ghost thread-run"
                    title={t(follow.stopped
                      ? "thread.resumeFollowRuleTitle"
                      : follow.running
                        ? "thread.followRunningTitle"
                        : "thread.stopFollowRuleTitle", { name: follow.name })}
                    onClick={() => {
                      void onSetFollow?.(follow.recipe_id, !follow.stopped);
                    }}
                  >
                    {t(follow.stopped ? "thread.resumeFollowRule" : "thread.stopFollowRule", {
                      name: follow.name,
                    })}
                  </button>
                ))}
                {canAcknowledge ? (
                  <button
                    type="button"
                    className="ghost thread-run"
                    title={t("thread.acknowledgeResultTitle")}
                    onClick={() => {
                      void onAcknowledgeWork?.();
                    }}
                  >
                    {t("thread.acknowledgeResult")}
                  </button>
                ) : null}
                {canAcknowledgeFailure ? (
                  <button
                    type="button"
                    className="ghost thread-run"
                    title={t("thread.acknowledgeFailureTitle")}
                    onClick={() => {
                      void onAcknowledgeWork?.();
                    }}
                  >
                    {t("thread.acknowledgeFailure")}
                  </button>
                ) : null}
                {canRun ? (
                  <button
                    type="button"
                    className="primary thread-run"
                    title={
                      needsDeliveryRetry
                        ? t("thread.retryDeliveryTitle")
                        : t("thread.startRunTitle")
                    }
                    onClick={() => {
                      void onRunWork?.();
                    }}
                  >
                    {needsDeliveryRetry
                      ? t("thread.retryDelivery")
                      : t("thread.startRun")}
                  </button>
                ) : null}
                {canReconcileDelivery ? (
                  <>
                    <button
                      type="button"
                      className="ghost thread-run"
                      title={t("thread.confirmDeliverySent")}
                      onClick={() => {
                        if (!window.confirm(t("thread.confirmDeliverySentPrompt"))) return;
                        void onReconcileDelivery?.("sent");
                      }}
                    >
                      {t("thread.confirmDeliverySent")}
                    </button>
                    <button
                      type="button"
                      className="ghost thread-run"
                      title={t("thread.confirmDeliveryNotSent")}
                      onClick={() => {
                        if (!window.confirm(t("thread.confirmDeliveryNotSentPrompt"))) return;
                        void onReconcileDelivery?.("not_sent");
                      }}
                    >
                      {t("thread.confirmDeliveryNotSent")}
                    </button>
                  </>
                ) : null}
              </div>
            ) : null}
          </div>
          {workHint ? (
            <p className="work-hint">
              {workHint}
              {thread.work?.output_state === "unresolved"
                && thread.work.source_thread_id
                && thread.work.source_thread_id !== thread.id
                && onOpenSource ? (
                  <>
                    {" "}
                    <button
                      type="button"
                      className="ghost thread-run"
                      onClick={() => onOpenSource(thread.work?.source_thread_id ?? "")}
                    >
                      {t("work.openSource")}
                    </button>
                  </>
                ) : null}
            </p>
          ) : null}
          {thread.work?.output_state === "unresolved" && thread.work.run_id && !awaitingPrompt ? (
            <ReviewPreview key={thread.work.run_id} runId={thread.work.run_id} />
          ) : null}
          {/* When a prompt is up, fold the result into the dock — avoid two dense cards. */}
          {!conversationClosed ? runCard(awaitingPrompt) : null}
        </div>
        {findOpen ? (
          <ThreadFindBar
            key={thread.id}
            threadId={thread.id}
            anchorAt={() => {
              const id = listRef.current?.firstVisibleEventId();
              const item = id ? merged.find((entry) => entry.event.id === id) : undefined;
              const at = item ? Date.parse(item.event.occurred_at) : Number.NaN;
              return Number.isFinite(at) ? at : null;
            }}
            onLocate={async (hit) => {
              const ticket = ++findTicket.current;
              setFindMiss(false);
              if (listRef.current?.scrollToEvent(hit.id, { flash: false })) return;
              listRef.current?.holdScroll();
              const found = await onRevealFind?.(hit) ?? false;
              if (ticket !== findTicket.current) return;
              if (!found) setFindMiss(true);
            }}
            onState={setFindState}
            onClose={() => {
              findTicket.current += 1;
              setFindOpen(false);
              setFindMiss(false);
              setFindState({ query: "", eventId: null });
              paneRef?.current?.focus();
            }}
          />
        ) : null}
        <ThreadAttributes threadId={thread.id} />
      </header>
      {locateUnavailable || findMiss ? <p role="status" className="muted">{t("search.locateUnavailable")}</p> : null}
      <ThreadMessageList
        ref={listRef}
        threadId={thread.id}
        items={merged}
        channel={thread.channel}
        transcript={agentTranscript ? "agent" : "chat"}
        canReply={canReply}
        opening={opening}
        error={openError}
        hasOlder={hasOlder}
        loadingOlder={loadingOlder}
        onLoadOlder={onLoadOlder}
        onRetry={onRetry}
        onReply={quoteMessage}
        onForward={openForwardMessage}
        onRetrySend={(item) => {
          void retryFailed(item).catch(() => undefined);
        }}
        selectedIds={selectedIds}
        selecting={selectedIds.length > 0}
        onToggleSelect={toggleSelect}
        findQuery={findOpen ? findState.query : ""}
        findEventId={findOpen ? findState.eventId : null}
        focusEventId={findOpen ? findState.eventId : null}
      />
      {showComposerDock ? (
        <div className="composer-dock">
          {selectedIds.length > 0 && !forward ? (
            <div className="selection-bar" role="toolbar" aria-label={t("thread.selectedCount", { count: selectedIds.length })}>
              <span>{t("thread.selectedCount", { count: selectedIds.length })}</span>
              <div className="selection-bar-actions">
                <button type="button" className="ghost" onClick={copySelected}>
                  {t("thread.copySelected")}
                </button>
                <button
                  type="button"
                  className="primary"
                  disabled={selectedItems.length === 0}
                  onClick={() => openForwardItems(selectedItems, "messages")}
                >
                  {t("thread.forwardSelected")}
                </button>
                <button
                  type="button"
                  className="ghost"
                  onClick={() => {
                    selectedIdsRef.current = [];
                    selectAnchorRef.current = null;
                    setSelectedIds([]);
                    setSelectAnchor(null);
                  }}
                >
                  {t("thread.clearSelection")}
                </button>
              </div>
            </div>
          ) : null}
          {forward ? (
            <ForwardSheet
              mode={forward.mode}
              preview={forward.preview}
              files={forward.files}
              targets={pickerTargets}
              sending={forwarding}
              error={forwardError}
              onPreviewChange={(text) =>
                setForward((current) => (current ? { ...current, preview: text } : current))
              }
              onSend={submitForward}
              onCancel={() => {
                setForward(null);
                setForwardError(null);
              }}
            />
          ) : null}
          {activityNote && prompts.length === 0 ? (
            <p className="thread-activity">{activityNote}</p>
          ) : null}
          {promptNotice ? <p className="action-error" role="status">{promptNotice}</p> : null}
          {awaitingPrompt ? (
            <PromptHandoffDock>
              {resultSummary ? (
                <WorkContextStrip
                  key={`${thread.id}:context`}
                  text={resultSummary}
                />
              ) : null}
              <ThreadPromptPanel
                key={thread.id}
                prompts={prompts}
                submitting={sending}
                error={sendError}
                onAnswer={answerPrompt}
              />
            </PromptHandoffDock>
          ) : canReply ? (
            <>
            <Composer
              key={`${thread.id}:${composerSeed?.nonce ?? 0}`}
              initialText={composerSeed?.text}
              hint={t("composer.sendTo", { name: heading })}
              quote={quote}
              sending={sending}
              error={sendError}
              onCancelQuote={() => setQuote(null)}
              onSend={async (draft) => {
                await send(draft);
                setComposerSeed(null);
              }}
            />
            </>
          ) : conversationClosed && thread.work?.run_id && !forward ? (
            runCard(false)
          ) : conversationClosed && !forward && !activityNote ? (
            <p className="thread-activity">{t("composer.unavailable")}</p>
          ) : null}
        </div>
      ) : null}
    </article>
  );
});

function ackedOutbound(pending: InboxViewItem, messages: InboxViewItem[]): boolean {
  return messages.some((item) => {
    if (
      pending.client_request_id &&
      item.client_request_id === pending.client_request_id
    ) {
      return true;
    }
    if (item.event.id === pending.event.id) {
      return true;
    }
    if (messageRole(item) !== messageRole(pending)) {
      return false;
    }
    const pendingHasFiles = (pending.attachments?.length ?? 0) > 0;
    const itemHasFiles = (item.attachments?.length ?? 0) > 0;
    if (pendingHasFiles || itemHasFiles) {
      return sameOutboundAttachments(pending, item);
    }
    return sameUtterance(item, pending);
  });
}

function sameOutboundAttachments(
  left: InboxViewItem,
  right: InboxViewItem,
): boolean {
  const leftFiles = attachmentFingerprints(left);
  const rightFiles = attachmentFingerprints(right);
  if (leftFiles.length === 0 || leftFiles.length !== rightFiles.length) {
    return false;
  }
  for (let index = 0; index < leftFiles.length; index += 1) {
    if (leftFiles[index] !== rightFiles[index]) {
      return false;
    }
  }
  const leftText = (left.body_text ?? "").replace(/\s+/g, " ").trim();
  const rightText = (right.body_text ?? "").replace(/\s+/g, " ").trim();
  // Allow server-side quote prefix on the stored body.
  if (!leftText || !rightText) {
    return true;
  }
  return rightText === leftText || rightText.endsWith(leftText);
}

function attachmentFingerprints(item: InboxViewItem): string[] {
  return (item.attachments ?? [])
    .map((file) => {
      const bytes = file.data_base64?.length ?? 0;
      return `${file.media_type}\0${file.filename}\0${bytes}`;
    })
    .sort();
}

function localOutbound(
  thread: InboxThread,
  draft: ComposerDraft,
  clientRequestId: string,
): InboxViewItem {
  const now = new Date().toISOString();
  const orgId = latestMessage(thread)?.event.org_id ?? "local-owner";
  const localId = `local:${clientRequestId}`;
  return {
    decision: {
      event_id: localId,
      org_id: orgId,
      disposition: "current_work",
      layer: "L1_event",
      reason_codes: ["local"],
      score: 1,
      decided_at: now,
    },
    event: {
      id: localId,
      org_id: orgId,
      source: thread.source,
      external_id: `${thread.id.slice(thread.source.length + 1)}:out:local`,
      operation: "create",
      occurred_at: now,
      ingested_at: now,
    },
    body_text: draft.text,
    attachments: draft.attachments,
    channel: thread.channel,
    channel_label: thread.channel_label,
    kind: "user",
    direction: "outbound",
    can_send: thread.can_send,
    await_reply: thread.await_reply === true,
    send_state: "sending",
    client_request_id: clientRequestId,
  };
}

function sendFailureCopy(
  caught: unknown,
  t: (key: MessageKey, vars?: Record<string, string | number>) => string,
): string {
  if (isKernelTimeoutError(caught)) {
    return t("chrome.sendTimedOut", { origin: currentApiOrigin() });
  }
  if (isKernelNetworkError(caught)) {
    return t("chrome.cannotReach", { origin: currentApiOrigin() });
  }
  if (caught instanceof Error && caught.message.trim()) {
    return caught.message;
  }
  return t("error.sendFailed");
}

function ReviewPreview({ runId }: { runId: string }) {
  const { t } = useLocale();
  const [preview, setPreview] = useState<string>();
  const [busy, setBusy] = useState(false);
  return (
    <div className="work-hint">
      <button type="button" className="ghost" disabled={busy} onClick={async () => {
        setBusy(true);
        try {
          const detail = await fetchWorkRunDetail(runId);
          setPreview(detail.review_preview || t("work.reviewUnavailable"));
        } catch {
          setPreview(t("work.reviewUnavailable"));
        } finally {
          setBusy(false);
        }
      }}>{t("work.reviewPreview")}</button>
      {preview ? <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: "12rem", overflow: "auto" }}>{preview}</p> : null}
    </div>
  );
}
