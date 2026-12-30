import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  LIST_MIN,
  SIDEBAR_DEFAULT,
  SIDEBAR_WIDTH_KEY,
  THREAD_MIN,
  readColumnWidth,
  writeColumnWidth,
} from "./ColumnResize";
import {
  liveReceiptFocusRequest,
  mediaDrainFocusRequest,
  openThreadFocusRequest,
  pullOlderFocusRequest,
} from "../../shared/conversation-focus.ts";
import {
  ackConversationAttention,
  createConversation,
  currentApiOrigin,
  fetchInbox,
  fetchInboxHeads,
  fetchUiPrefs,
  focusConversation,
  dismissWorkItem,
  setRecipeFollow,
  acknowledgeWorkResult,
  isInboxAbortError,
  isKernelTimeoutError,
  runWorkItem,
  retryWorkDelivery,
  reconcileWorkDelivery,
  saveUiPrefs,
  updateConversationPrefs,
} from "./api";
import { fetchRuntimePulse } from "./runtime-pulse-fetch.ts";
import {
  type KernelReachability,
} from "../../shared/connection-state.ts";
import { NAV_SHORTCUTS, Sidebar } from "./console-chrome";
import { bannerAlerts, bannerFingerprint, readHiddenBanners } from "./connector-alerts";
import { connectorAnomalies } from "./connector-anomalies";
import { createRefreshJoin, engineRevision } from "./console-refresh";
import { PluginsPage, type PluginFocus } from "./PluginsPage";
import { engineChip, releaseOtherLivePulls } from "./format";
import { buildShellStatus } from "./shell-status";
import {
  evictThreadCache,
  groupInboxThreads,
  heldFaceForSelection,
  threadOpenedById,
  holdOpenedThread,
  keepSelectedThreadId,
  latestInboundOf,
  markInboxThreadRead,
  messagesForAttentionAck,
  orderThreadMessages,
  sortInboxThreads,
  type InboxThread,
} from "./inbox";
import {
  applyOpenedAt,
  createConversationTargets,
  draftFromForward,
  localDraftConversation,
  localDraftOutbound,
  mergeDraftThreads,
} from "./inbox-drafts";
import type { ComposerDraft } from "./Composer";
import { extensionNavLabel, type ExtensionPageNav } from "../../shared/extension-nav.ts";
import { t as translate } from "../../shared/i18n.ts";
import { isMessageKey } from "../../shared/messages.ts";
import { workStartErrorCopy } from "./recipe-draft";
import { useLocale } from "./LocaleContext";
import { InboxWorkspace } from "./InboxWorkspace";
import { connectPersonalEvents } from "./personal-events";
import { clearStoredQuestions } from "./SearchAsk";
import { SearchPage, type SearchAskRequest } from "./SearchPage";
import {
  acknowledgmentRecovery,
  isStaleWorkAcknowledgment,
  threadTitle,
} from "./message-view";
import { recipeConversationOptions } from "./recipe-conversations";
import { RecipesPage } from "./RecipesPage";
import { SettingsPage } from "./SettingsPage";
import { StatusPage } from "./StatusPage";
import {
  InboxListStore,
  isActivePrefWrite,
  type InboxListFact,
  type InboxListSnapshot,
} from "./inbox-list-store.ts";

import {
  decideInboxSync,
  headsPageCacheEntry,
  inboxHeadsFact,
  inboxHeadsRequest,
  inboxListCacheEntry,
  inboxListRestoreFact,
  nextInboxSyncClocks,
  rememberInboxListHeads,
  type InboxListHeadsCache,
} from "./inbox-list-sync.ts";
import {
  hasOlderPage,
  shouldPaintLocalOlder,
  scrollOlderHasMore,
  inboxCursor,
  mergeInboxDelta,
  inboxPageAroundEvent,
  mergeOlderInbox,
  olderInboxCursor,
  mergeRecentInbox,
  patchInboxWork,
  shouldFetchInboxDelta,
  unfinishedOpenAction,
  attachmentDrainBefore,
  threadHasPendingImagePreviews,
  threadNeedsAttachmentDrain,
  LIST_HEADS_PAGE_SIZE,
  THREAD_OPEN_PAGE_SIZE,
  THREAD_PAGE_SIZE,
  type InboxReuse,
} from "./thread-window";
import type { HostStats } from "../../shared/host-watch.ts";
import type {
  CreatedConversation,
  ForwardView,
  InboxSortMode,
  InboxListView,
  InboxViewItem,
  NavId,
  PersonalEngineView,
  RecipeSeed,
} from "./types";

function newClientCommandId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `visibility-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

const POLL_MS = 2000;
const IDLE_POLL_MS = 8000;
const SSE_FALLBACK_POLL_MS = 60_000;
const HOST_POLL_MS = 5000;
const OPEN_RETRY_MS = 350;
const OPEN_RETRIES = 5;
const OPEN_FETCH_MS = 5_000;
const LIVE_FETCH_MS = 12_000;
/** Skip live receipt fetches when the user leaves before this dwell. */
const RECEIPT_DWELL_MS = 400;
const RECEIPT_REFRESH_MS = 15_000;
const SIDEBAR_COLLAPSED_KEY = "regenic.sidebar.collapsed";

export function ConsoleApp() {
  const { t, locale } = useLocale();
  const [nav, setNav] = useState<NavId>("inbox");
  const [pluginFocus, setPluginFocus] = useState<(PluginFocus & { at: number }) | null>(null);
  const [extensions, setExtensions] = useState<Array<{
    id: string;
    name: string;
    status: "starting" | "ready" | "unavailable";
    reason?: string;
    pages: ExtensionPageNav[];
  }>>([]);
  const [extensionPage, setExtensionPage] = useState<{
    extensionId: string;
    pageId: string;
    query?: string;
  } | null>(null);
  const [extensionNotice, setExtensionNotice] = useState<string | null>(null);
  const extensionRestarting = useRef(false);
  const extensionSlot = useRef<HTMLDivElement>(null);
  const [askSeed, setAskSeed] = useState<SearchAskRequest | null>(null);
  const [searchOpened, setSearchOpened] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(
    () => localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === "1",
  );
  const [sidebarWidth, setSidebarWidth] = useState(() =>
    readColumnWidth(SIDEBAR_WIDTH_KEY, SIDEBAR_DEFAULT),
  );
  const [resizingSidebar, setResizingSidebar] = useState(false);
  const shellRef = useRef<HTMLDivElement>(null);
  const [inbox, setInbox] = useState<InboxViewItem[]>([]);
  const [messagesByThread, setMessagesByThread] = useState<
    Record<string, InboxViewItem[]>
  >({});
  const [engine, setEngine] = useState<PersonalEngineView | null>(null);
  const engineRef = useRef<PersonalEngineView | null>(null);
  const [drafts, setDrafts] = useState<CreatedConversation[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [locatedEvent, setLocatedEvent] = useState<{ thread_id: string; event_id: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    void window.regenic.listExtensions().then((items) => {
      if (active) setExtensions(items);
    });
    const stopList = window.regenic.onExtensionsChanged(setExtensions);
    const stopOpen = window.regenic.onExtensionOpen((payload) => {
      setExtensionPage(null);
      if (payload.thread_id) {
        setNav("inbox");
        setSelectedId(payload.thread_id);
        if (payload.event_id) {
          setLocatedEvent({ thread_id: payload.thread_id, event_id: payload.event_id });
        }
        return;
      }
      if (payload.recipe_id) setNav("recipes");
    });
    const stopFailed = window.regenic.onExtensionOpenFailed(() => {
      setExtensionNotice(t("extension.openMissing"));
    });
    return () => {
      active = false;
      stopList();
      stopOpen();
      stopFailed();
    };
  }, [t]);
  const publishExtensionBounds = useCallback(() => {
    const rect = extensionSlot.current?.getBoundingClientRect();
    if (!rect || rect.width < 1 || rect.height < 1) return;
    window.regenic.setExtensionBounds({
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
    });
  }, []);
  const viewedExtension = extensionPage
    ? extensions.find((item) => item.id === extensionPage.extensionId)
    : undefined;
  const viewedReady = Boolean(
    extensionPage
    && viewedExtension?.status === "ready"
    && viewedExtension.pages.some((page) => page.id === extensionPage.pageId),
  );
  useEffect(() => {
    if (!extensionPage || !viewedReady) {
      window.regenic.hideExtension();
      return;
    }
    let cancelled = false;
    void window.regenic.showExtension(extensionPage.extensionId, extensionPage.pageId, extensionPage.query).then(() => {
      if (!cancelled) publishExtensionBounds();
    });
    return () => {
      cancelled = true;
      window.regenic.hideExtension();
    };
  }, [extensionPage, viewedReady, publishExtensionBounds]);
  useEffect(() => {
    if (!extensionPage) return;
    const extension = extensions.find((item) => item.id === extensionPage.extensionId);
    if (!extension) return;
    const hasPage = extension.pages.some((page) => page.id === extensionPage.pageId);
    if (!hasPage || extension.status === "unavailable") {
      extensionRestarting.current = false;
      const reason = extension.reason && isMessageKey(extension.reason) ? t(extension.reason) : t("extension.unavailable");
      setExtensionNotice(reason);
      return;
    }
    if (extension.status === "starting") {
      extensionRestarting.current = true;
      setExtensionNotice(t("extension.starting"));
      return;
    }
    if (extensionRestarting.current) {
      extensionRestarting.current = false;
      setExtensionNotice(null);
    }
  }, [extensions, extensionPage, t]);
  useEffect(() => {
    if (!extensionPage) return;
    const frame = window.requestAnimationFrame(publishExtensionBounds);
    window.addEventListener("resize", publishExtensionBounds);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("resize", publishExtensionBounds);
    };
  }, [extensionPage, extensionNotice, publishExtensionBounds, sidebarCollapsed, sidebarWidth]);
  const [reachability, setReachability] = useState<KernelReachability>("live");
  const [creating, setCreating] = useState(false);
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [seedingId, setSeedingId] = useState<string | null>(null);
  const [threadError, setThreadError] = useState<Record<string, string>>({});
  const [loadingOlderId, setLoadingOlderId] = useState<string | null>(null);
  const [hasOlderByThread, setHasOlderByThread] = useState<Record<string, boolean>>(
    {},
  );
  const [hasOlderHeads, setHasOlderHeads] = useState(false);
  const [loadingOlderHeads, setLoadingOlderHeads] = useState(false);
  const [listPending, setListPending] = useState(false);
  const [otherListItems, setOtherListItems] = useState<InboxViewItem[]>([]);
  const [host, setHost] = useState<HostStats | null>(null);
  const [sortMode, setSortMode] = useState<InboxSortMode>("normal");
  const [listView, setListView] = useState<InboxListView>("shown");
  const sortModeChosen = useRef(false);
  const listViewChosen = useRef(false);
  const [recipeSeed, setRecipeSeed] = useState<RecipeSeed | null>(null);
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const inboxRef = useRef(inbox);
  inboxRef.current = inbox;
  const messagesRef = useRef(messagesByThread);
  messagesRef.current = messagesByThread;
  const groupedRef = useRef<InboxThread[]>([]);
  const navRef = useRef(nav);
  navRef.current = nav;
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;
  const refreshJoin = useRef(createRefreshJoin());
  const workspaceEpoch = useRef(0);
  const inboxDigestRef = useRef<string | null>(null);
  const openedAtRef = useRef<Record<string, string>>({});
  const reuseHintRef = useRef<InboxReuse | undefined>(undefined);
  const groupedInboxRef = useRef<InboxViewItem[] | null>(null);
  const loadedThreadsRef = useRef(new Set<string>());
  const openInFlightSeq = useRef<Record<string, number>>({});
  const openTimeoutAttempts = useRef<Record<string, number>>({});
  const olderBusyRef = useRef(new Set<string>());
  const hasOlderRef = useRef(hasOlderByThread);
  hasOlderRef.current = hasOlderByThread;
  const hasOlderHeadsRef = useRef(hasOlderHeads);
  hasOlderHeadsRef.current = hasOlderHeads;
  const headsBusyRef = useRef(false);
  const listStoreRef = useRef(new InboxListStore());
  const threadLoadSeq = useRef<Record<string, number>>({});
  const lastReceiptAt = useRef<Record<string, number>>({});
  const lastFullRef = useRef(0);
  const delayRef = useRef(POLL_MS);
  const sseConnectedRef = useRef(false);
  const ackStampRef = useRef<Record<string, string>>({});
  const focusAbortRef = useRef(new AbortController());
  const receiptDwellTimer = useRef(0);
  const listViewRef = useRef(listView);
  listViewRef.current = listView;

  const replaceFocusAbort = () => {
    focusAbortRef.current.abort();
    focusAbortRef.current = new AbortController();
    if (receiptDwellTimer.current) {
      window.clearTimeout(receiptDwellTimer.current);
      receiptDwellTimer.current = 0;
    }
    return focusAbortRef.current.signal;
  };

  const focusSignal = () => focusAbortRef.current.signal;
  const lastFetchedListRef = useRef<InboxListView>("shown");
  const prefWritesRef = useRef(new Map<string, Promise<void>>());
  const selectedThreadRef = useRef<InboxThread | null>(null);
  const listHeadsCacheRef = useRef<InboxListHeadsCache>({});
  const otherListLoading = useRef(false);
  const listSwitchRef = useRef(false);

  const commitHeads = async (fact: InboxListFact) => {
    publishHeads(await listStoreRef.current.enqueue(fact));
  };

  const publishHeads = (snap: InboxListSnapshot, remember = true) => {
    if (remember && snap.listView) {
      listHeadsCacheRef.current = rememberInboxListHeads(
        listHeadsCacheRef.current,
        snap.listView,
        inboxListCacheEntry(snap),
      );
    }
    reuseHintRef.current = snap.reuse;
    inboxRef.current = snap.items;
    setHasOlderHeads(snap.hasOlder);
    if (remember) {
      setListPending(false);
    }
    if (snap.reuse.same) {
      return;
    }
    setInbox(snap.items);
    const synced = groupInboxThreads(snap.items, groupedRef.current, snap.reuse);
    groupedRef.current = synced;
    groupedInboxRef.current = snap.items;
    const nextDrafts = draftsRef.current.filter(
      (draft) => !synced.some((thread) => thread.id === draft.thread_id),
    );
    setDrafts((current) =>
      nextDrafts.length === current.length ? current : nextDrafts,
    );
    setSelectedId((current) =>
      keepSelectedThreadId(
        current,
        mergeDraftThreads(synced, nextDrafts)[0]?.id ?? null,
      ),
    );
  };

  const applyListView = (next: InboxListView) => {
    if (listViewRef.current === next) {
      return false;
    }
    setOtherListItems(inboxRef.current);
    listViewRef.current = next;
    const cached = listHeadsCacheRef.current[next];
    if (cached) {
      lastFetchedListRef.current = next;
    } else {
      inboxDigestRef.current = null;
    }
    listStoreRef.current.bumpList();
    listSwitchRef.current = true;
    publishHeads(
      listStoreRef.current.reduce(inboxListRestoreFact(next, cached)),
      Boolean(cached),
    );
    setListPending(!cached);
    setListView(next);
    return true;
  };

  const mediaDrainInflight = useRef(new Set<string>());
  const scheduleMediaDrainIfNeeded = (
    threadId: string,
    items: InboxViewItem[] | undefined,
  ) => {
    if (!items || !threadNeedsAttachmentDrain(items)) {
      return;
    }
    if (mediaDrainInflight.current.has(threadId)) return;
    mediaDrainInflight.current.add(threadId);
    const before = attachmentDrainBefore(items);
    void focusConversation(mediaDrainFocusRequest(threadId, before))
      .catch(() => undefined)
      .finally(() => {
        mediaDrainInflight.current.delete(threadId);
      });
  };

  const ensureThread = async (threadId: string, mode: "open" | "poll") => {
    const seq = (threadLoadSeq.current[threadId] ?? 0) + 1;
    threadLoadSeq.current[threadId] = seq;
    const current = messagesRef.current[threadId] ?? [];
    const loaded = loadedThreadsRef.current.has(threadId);
    const cursor = inboxCursor(current);
    const signal = focusSignal();
    const coldOpen = mode === "open" && !loaded;
    if (coldOpen) {
      openInFlightSeq.current[threadId] = seq;
    }
    const refreshOpenedThread = () => {
      void focusConversation(openThreadFocusRequest(threadId, coldOpen)).catch(
        () => undefined,
      );
    };
    let settleOpen = true;
    if (coldOpen) {
      setOpeningId(threadId);
      setSeedingId(threadId);
      setThreadError((prev) => {
        if (!prev[threadId]) {
          return prev;
        }
        const next = { ...prev };
        delete next[threadId];
        return next;
      });
      // Local-first: paint an empty opened thread immediately so the pane /
      // composer are not gated on hydrate or a second round-trip.
      if (messagesRef.current[threadId] === undefined) {
        setMessagesByThread((prev) =>
          prev[threadId] !== undefined
            ? prev
            : rememberThreadMessages(prev, threadId, []),
        );
      }
    }
    const finishOpen = () => {
      if (mode === "open" && threadLoadSeq.current[threadId] === seq) {
        setOpeningId((currentId) => (currentId === threadId ? null : currentId));
      }
    };
    const finishSeed = () => {
      if (threadLoadSeq.current[threadId] === seq) {
        setSeedingId((currentId) => (currentId === threadId ? null : currentId));
      }
    };
    try {
      if (
        cursor &&
        shouldFetchInboxDelta({
          loaded,
          loadedCount: current.length,
          hasCursor: true,
        }) &&
        !threadHasPendingImagePreviews(current)
      ) {
        const delta = await fetchInbox(
          {
            thread_id: threadId,
            since: cursor.since,
            since_id: cursor.since_id,
          },
          { signal, timeoutMs: OPEN_FETCH_MS },
        );
        if (threadLoadSeq.current[threadId] !== seq) {
          return undefined;
        }
        if (delta.length === 0) {
          finishOpen();
          finishSeed();
          const heads = inboxRef.current.filter((item) => item.thread_id === threadId);
          const patched = patchInboxWork(current, heads);
          if (patched !== current) {
            setMessagesByThread((prev) =>
              rememberThreadMessages(prev, threadId, patched),
            );
          }
          if (loaded) {
            maybeRefreshOpenedReceipts(threadId);
          }
          scheduleMediaDrainIfNeeded(threadId, patched);
          refreshOpenedThread();
          return patched;
        }
        const next = orderThreadMessages(
          mergeInboxDelta(messagesRef.current[threadId] ?? current, delta),
        );
        setMessagesByThread((prev) =>
          rememberThreadMessages(prev, threadId, next),
        );
        finishOpen();
        finishSeed();
        if (loaded) {
          maybeRefreshOpenedReceipts(threadId);
        }
        scheduleMediaDrainIfNeeded(threadId, next);
        refreshOpenedThread();
        return next;
      }
      if (olderBusyRef.current.has(threadId)) {
        finishOpen();
        finishSeed();
        refreshOpenedThread();
        return current;
      }
      let items = await fetchInbox(
        {
          thread_id: threadId,
          limit: THREAD_OPEN_PAGE_SIZE,
        },
        { signal, timeoutMs: OPEN_FETCH_MS },
      );
      if (threadLoadSeq.current[threadId] !== seq) {
        return undefined;
      }
      loadedThreadsRef.current.add(threadId);
      const merged = orderThreadMessages(
        mergeRecentInbox(messagesRef.current[threadId] ?? current, items),
      );
      const keptOlder = merged.length > items.length;
      setHasOlderByThread((prev) => ({
        ...prev,
        [threadId]: keptOlder
          ? prev[threadId] === true
          : hasOlderPage(items.length, THREAD_OPEN_PAGE_SIZE),
      }));
      setMessagesByThread((prev) =>
        rememberThreadMessages(prev, threadId, merged),
      );
      // The stored page is on screen. Connector refresh stays off this read.
      finishOpen();
      refreshOpenedThread();
      if (coldOpen) {
        scheduleReceiptRefresh(threadId);
      } else if (loaded) {
        maybeRefreshOpenedReceipts(threadId);
      }
      // Hydrate may still be filling an empty thread; wait off the opening latch.
      if (coldOpen && items.length === 0) {
        void seedOpenedInbox(
          threadId,
          () => threadLoadSeq.current[threadId] === seq,
          signal,
        )
          .then((seeded) => {
            if (
              seeded.length === 0 ||
              threadLoadSeq.current[threadId] !== seq ||
              signal.aborted
            ) {
              return;
            }
            setMessagesByThread((prev) =>
              rememberThreadMessages(
                prev,
                threadId,
                orderThreadMessages(
                  mergeRecentInbox(prev[threadId] ?? [], seeded),
                ),
              ),
            );
            scheduleMediaDrainIfNeeded(
              threadId,
              orderThreadMessages(
                mergeRecentInbox(messagesRef.current[threadId] ?? [], seeded),
              ),
            );
            setHasOlderByThread((prev) => ({
              ...prev,
              [threadId]: hasOlderPage(seeded.length, THREAD_OPEN_PAGE_SIZE),
            }));
          })
          .finally(finishSeed);
      } else {
        finishSeed();
      }
      scheduleMediaDrainIfNeeded(threadId, merged);
      delete openTimeoutAttempts.current[threadId];
      return merged;
    } catch (caught) {
      const superseded = threadLoadSeq.current[threadId] !== seq;
      const action = unfinishedOpenAction({
        aborted: isInboxAbortError(caught),
        superseded,
        stillSelected: selectedIdRef.current === threadId,
        focusAborted: signal.aborted,
        loaded: loadedThreadsRef.current.has(threadId),
        attempt: openTimeoutAttempts.current[threadId] ?? 0,
      });
      if (action === "retry") {
        settleOpen = false;
        openTimeoutAttempts.current[threadId] =
          (openTimeoutAttempts.current[threadId] ?? 0) + 1;
        window.setTimeout(() => {
          if (
            selectedIdRef.current !== threadId ||
            threadLoadSeq.current[threadId] !== seq ||
            loadedThreadsRef.current.has(threadId)
          ) {
            if (openInFlightSeq.current[threadId] === seq) {
              delete openInFlightSeq.current[threadId];
            }
            return;
          }
          void ensureThread(threadId, "open");
        }, OPEN_RETRY_MS);
        return undefined;
      }
      if (action === "ignore") {
        if (!superseded && !loadedThreadsRef.current.has(threadId)) {
          delete openTimeoutAttempts.current[threadId];
          setMessagesByThread((prev) => {
            const cached = prev[threadId];
            if (!cached || cached.length > 0) {
              return prev;
            }
            const next = { ...prev };
            delete next[threadId];
            return next;
          });
        }
        finishOpen();
        finishSeed();
        return undefined;
      }
      delete openTimeoutAttempts.current[threadId];
      if (!loadedThreadsRef.current.has(threadId)) {
        const message = isInboxAbortError(caught)
          ? t("thread.openFailed")
          : caught instanceof Error
            ? caught.message
            : t("thread.openFailed");
        setThreadError((prev) => ({ ...prev, [threadId]: message }));
      }
      finishOpen();
      finishSeed();
      return current;
    } finally {
      if (settleOpen && openInFlightSeq.current[threadId] === seq) {
        delete openInFlightSeq.current[threadId];
      }
    }
  };

  const refreshOpenedReceipts = async (threadId: string) => {
    lastReceiptAt.current[threadId] = Date.now();
    const epoch = workspaceEpoch.current;
    const signal = focusSignal();
    try {
      await focusConversation(liveReceiptFocusRequest(threadId));
      const items = await fetchInbox(
        {
          thread_id: threadId,
          limit: THREAD_OPEN_PAGE_SIZE,
          live: true,
        },
        { signal, timeoutMs: LIVE_FETCH_MS },
      );
      if (workspaceEpoch.current !== epoch) {
        return;
      }
      if (selectedIdRef.current !== threadId) {
        return;
      }
      if (!loadedThreadsRef.current.has(threadId)) {
        return;
      }
      setMessagesByThread((prev) =>
        rememberThreadMessages(
          prev,
          threadId,
          orderThreadMessages(mergeInboxDelta(prev[threadId] ?? [], items)),
        ),
      );
    } catch (caught) {
      if (isInboxAbortError(caught)) {
        // live=1 is the receipt overlay. If it is aborted, still read SQLite
        // so the interactive kick's new messages are not dropped with it.
        try {
          const items = await fetchInbox(
            {
              thread_id: threadId,
              limit: THREAD_OPEN_PAGE_SIZE,
            },
            { signal, timeoutMs: OPEN_FETCH_MS },
          );
          if (
            workspaceEpoch.current !== epoch ||
            selectedIdRef.current !== threadId ||
            !loadedThreadsRef.current.has(threadId)
          ) {
            return;
          }
          setMessagesByThread((prev) =>
            rememberThreadMessages(
              prev,
              threadId,
              orderThreadMessages(mergeInboxDelta(prev[threadId] ?? [], items)),
            ),
          );
        } catch {
          // The thread is already on screen from the local open.
        }
        return;
      }
      // Receipts stay optional; the thread is already on screen.
    }
  };

  const scheduleReceiptRefresh = (threadId: string) => {
    if (receiptDwellTimer.current) {
      window.clearTimeout(receiptDwellTimer.current);
    }
    receiptDwellTimer.current = window.setTimeout(() => {
      receiptDwellTimer.current = 0;
      if (selectedIdRef.current !== threadId) {
        return;
      }
      void refreshOpenedReceipts(threadId);
    }, RECEIPT_DWELL_MS);
  };

  const maybeRefreshOpenedReceipts = (threadId: string) => {
    const last = lastReceiptAt.current[threadId] ?? 0;
    if (Date.now() - last < RECEIPT_REFRESH_MS) {
      return;
    }
    void refreshOpenedReceipts(threadId);
  };

  const loadOlder = async (threadId: string) => {
    if (olderBusyRef.current.has(threadId) || hasOlderRef.current[threadId] === false) {
      return;
    }
    const current = messagesRef.current[threadId] ?? [];
    const cursor = olderInboxCursor(current);
    if (!cursor) {
      return;
    }
    olderBusyRef.current.add(threadId);
    setLoadingOlderId(threadId);
    const epoch = workspaceEpoch.current;
    const signal = focusSignal();
    const stillOpen = () =>
      workspaceEpoch.current === epoch && selectedIdRef.current === threadId;
    const readOlder = (before: { before: string; before_id: string }) =>
      fetchInbox(
        {
          thread_id: threadId,
          before: before.before,
          before_id: before.before_id,
          limit: THREAD_PAGE_SIZE,
        },
        { signal, timeoutMs: OPEN_FETCH_MS },
      );
    const paintOlder = (page: InboxViewItem[]) => {
      if (page.length === 0) {
        return;
      }
      setMessagesByThread((prev) =>
        rememberThreadMessages(
          prev,
          threadId,
          mergeOlderInbox(prev[threadId] ?? current, page),
        ),
      );
    };
    try {
      const page = await readOlder(cursor);
      if (!stillOpen()) {
        return;
      }
      paintOlder(page);
      if (hasOlderPage(page.length)) {
        setHasOlderByThread((prev) => ({ ...prev, [threadId]: true }));
        return;
      }
      const shown = page.length > 0 ? mergeOlderInbox(current, page) : current;
      const floor = olderInboxCursor(shown) ?? cursor;
      if (shouldPaintLocalOlder(page.length)) {
        setHasOlderByThread((prev) => ({ ...prev, [threadId]: true }));
      }
      let historyPending = true;
      try {
        const focused = await focusConversation(
          pullOlderFocusRequest(
            threadId,
            floor.before,
            floor.before_id,
            floor.before_external_id,
          ),
        );
        historyPending = focused.history_pending === true;
      } catch (caught) {
        if (isInboxAbortError(caught)) {
          return;
        }
        return;
      }
      if (!stillOpen()) {
        return;
      }
      const more = await readOlder(floor);
      if (!stillOpen()) {
        return;
      }
      paintOlder(more);
      setHasOlderByThread((prev) => ({
        ...prev,
        [threadId]: scrollOlderHasMore({
          pageLength: more.length,
          sourceSettled: true,
          historyPending,
        }),
      }));
    } catch (caught) {
      if (isInboxAbortError(caught)) {
        return;
      }
    } finally {
      olderBusyRef.current.delete(threadId);
      setLoadingOlderId((currentId) => (currentId === threadId ? null : currentId));
    }
  };

  const revealFind = async (threadId: string, hit: { id: string; occurredAt: string }) => {
    const loaded = messagesRef.current[threadId] ?? [];
    if (loaded.some((item) => item.event.id === hit.id)) return true;
    const cursor = inboxPageAroundEvent(hit.occurredAt);
    let page: InboxViewItem[];
    try {
      page = await fetchInbox({
        thread_id: threadId,
        before: cursor.before,
        before_id: cursor.before_id,
        limit: THREAD_PAGE_SIZE,
      });
    } catch (caught) {
      if (isInboxAbortError(caught)) return false;
      return false;
    }
    if (!page.some((item) => item.event.id === hit.id)) return false;
    setMessagesByThread((prev) => rememberThreadMessages(
      prev,
      threadId,
      mergeOlderInbox(prev[threadId] ?? loaded, page),
    ));
    if (page.length >= THREAD_PAGE_SIZE) {
      setHasOlderByThread((prev) => ({ ...prev, [threadId]: true }));
    }
    return true;
  };

  const loadOlderHeads = async () => {
    if (headsBusyRef.current || hasOlderHeadsRef.current === false) {
      return;
    }
    const cursor = listStoreRef.current.cursor;
    if (!cursor) {
      setHasOlderHeads(false);
      return;
    }
    headsBusyRef.current = true;
    setLoadingOlderHeads(true);
    const epoch = workspaceEpoch.current;
    const token = listStoreRef.current.token;
    const requested = listViewRef.current;
    try {
      const page = await fetchInboxHeads({
        list: requested,
        before: cursor.before,
        before_id: cursor.before_id,
        limit: LIST_HEADS_PAGE_SIZE,
      });
      if (
        workspaceEpoch.current !== epoch ||
        listViewRef.current !== requested ||
        !listStoreRef.current.acceptsPage(token)
      ) {
        return;
      }
      await commitHeads({
        kind: "olderLoaded",
        items: page.live,
        nextBefore: page.next_before,
        hasOlder: page.has_older,
      });
    } finally {
      headsBusyRef.current = false;
      setLoadingOlderHeads(false);
    }
  };

  const rememberThreadMessages = (
    prev: Record<string, InboxViewItem[]>,
    threadId: string,
    items: InboxViewItem[],
  ) => {
    const next = evictThreadCache(
      { ...prev, [threadId]: items },
      [threadId, selectedIdRef.current, ...loadedThreadsRef.current],
    );
    for (const id of [...loadedThreadsRef.current]) {
      if (!next[id]) {
        loadedThreadsRef.current.delete(id);
      }
    }
    setHasOlderByThread((prev) => {
      let changed = false;
      const pruned = { ...prev };
      for (const id of Object.keys(pruned)) {
        if (!next[id]) {
          delete pruned[id];
          changed = true;
        }
      }
      return changed ? pruned : prev;
    });
    return next;
  };

  const refresh = useCallback(async () => {
    await refreshJoin.current.run(async () => {
      try {
        do {
          refreshJoin.current.beginPass();
          const epoch = workspaceEpoch.current;
          const originAtStart = currentApiOrigin();
          const page = navRef.current;
          const pulse = await fetchRuntimePulse({
            detailed: false,
            catalog: page === "plugins",
            current: engineRef.current,
          });
          if (
            workspaceEpoch.current !== epoch ||
            currentApiOrigin() !== originAtStart
          ) {
            continue;
          }
          const nextEngine = pulse.engine;
          const digest = nextEngine.inbox_digest ?? "";
          const requested = listViewRef.current;
          const decision = decideInboxSync({
            requestedList: requested,
            lastFetchedList: lastFetchedListRef.current,
            digest,
            previousDigest: inboxDigestRef.current,
            storeSize: listStoreRef.current.size,
            now: Date.now(),
            lastFullAt: lastFullRef.current,
          });
          if (decision.mode !== "skip") {
            const token = listStoreRef.current.token;
            const page = await fetchInboxHeads(
              inboxHeadsRequest({
                decision,
                list: requested,
                pageSize: LIST_HEADS_PAGE_SIZE,
                previousDigest: inboxDigestRef.current,
              }),
            );
            if (workspaceEpoch.current !== epoch) {
              continue;
            }
            if (listViewRef.current !== requested) {
              listHeadsCacheRef.current = rememberInboxListHeads(
                listHeadsCacheRef.current,
                requested,
                headsPageCacheEntry(page),
                false,
              );
              const cached = listHeadsCacheRef.current[requested];
              if (cached) {
                setOtherListItems(cached.items);
              }
              continue;
            }
            if (!listStoreRef.current.acceptsList(token)) {
              listHeadsCacheRef.current = rememberInboxListHeads(
                listHeadsCacheRef.current,
                requested,
                headsPageCacheEntry(page),
                false,
              );
              continue;
            }
            const fact = inboxHeadsFact({
              decision,
              page,
              list: requested,
              pageSize: LIST_HEADS_PAGE_SIZE,
            });
            await commitHeads(fact);
            if (
              workspaceEpoch.current !== epoch ||
              listViewRef.current !== requested ||
              !listStoreRef.current.acceptsList(token)
            ) {
              continue;
            }
            const clocks = nextInboxSyncClocks(
              {
                digest: inboxDigestRef.current,
                lastFullAt: lastFullRef.current,
                lastFetchedList: lastFetchedListRef.current,
              },
              {
                fact,
                digest,
                list: requested,
                now: Date.now(),
              },
            );
            inboxDigestRef.current = clocks.digest;
            lastFullRef.current = clocks.lastFullAt;
            lastFetchedListRef.current = clocks.lastFetchedList;
          }
          const openId = selectedIdRef.current;
          if (openId) {
            const openMessages = messagesRef.current[openId] ?? [];
            const openBusy =
              openInFlightSeq.current[openId] != null &&
              !loadedThreadsRef.current.has(openId);
            const skipOpenPoll =
              sseConnectedRef.current &&
              loadedThreadsRef.current.has(openId) &&
              !threadHasPendingImagePreviews(openMessages) &&
              !threadNeedsAttachmentDrain(openMessages);
            if (openBusy) {
              // A cold open is already reading this thread. Starting another
              // would bump the generation and discard the page in flight.
            } else if (!skipOpenPoll) {
              const knownOpen =
                loadedThreadsRef.current.has(openId) || openMessages.length > 0;
              const loaded = await ensureThread(
                openId,
                knownOpen ? "poll" : "open",
              );
              if (workspaceEpoch.current !== epoch) {
                continue;
              }
              if (loadedThreadsRef.current.has(openId)) {
                maybeRefreshOpenedReceipts(openId);
              }
              await ackOpenThread(openId, loaded);
            } else {
              await ackOpenThread(openId, messagesRef.current[openId]);
            }
          }
          if (workspaceEpoch.current !== epoch) {
            continue;
          }
          const openNeedsMedia = Boolean(
            openId && threadNeedsAttachmentDrain(messagesRef.current[openId] ?? []),
          );
          delayRef.current = openNeedsMedia
            ? POLL_MS
            : sseConnectedRef.current
              ? SSE_FALLBACK_POLL_MS
              : decision.mode === "skip"
                ? IDLE_POLL_MS
                : POLL_MS;
          if (
            workspaceEpoch.current !== epoch ||
            currentApiOrigin() !== originAtStart
          ) {
            continue;
          }
          setEngine((current) => {
            const sameScope = current != null
              && current.org_id === nextEngine.org_id
              && current.database_path === nextEngine.database_path;
            const merged =
              sameScope && current.catalog?.length && !nextEngine.catalog?.length
                ? { ...nextEngine, catalog: current.catalog }
                : nextEngine;
            const next = engineRevision(current, false) === engineRevision(merged, false)
              ? current
              : merged;
            engineRef.current = next;
            return next;
          });
          setReachability(pulse.reachability);
          setError(
            pulse.reachability === "offline"
              ? translate("chrome.cannotReach", { origin: currentApiOrigin() })
              : null,
          );
        } while (refreshJoin.current.passRequested());
      } catch (caught) {
        if (isKernelTimeoutError(caught)) {
          setReachability("degraded");
          setError(null);
        } else {
          setReachability("offline");
          setError(translate("chrome.cannotReach", { origin: currentApiOrigin() }));
        }
      }
    });
  }, []);

  const localeReady = useRef(false);
  useEffect(() => {
    if (!localeReady.current) {
      localeReady.current = true;
      return;
    }
    inboxDigestRef.current = null;
    lastFullRef.current = 0;
    listStoreRef.current.bumpList();
    loadedThreadsRef.current.clear();
    messagesRef.current = {};
    setMessagesByThread({});
    groupedRef.current = [];
    groupedInboxRef.current = null;
    reuseHintRef.current = undefined;
    const openId = selectedIdRef.current;
    if (openId) {
      threadLoadSeq.current[openId] = (threadLoadSeq.current[openId] ?? 0) + 1;
    }
    void refresh();
  }, [locale, refresh]);

  const resetWorkspace = useCallback(async () => {
    clearStoredQuestions();
    workspaceEpoch.current += 1;
    engineRef.current = null;
    setEngine(null);
    const openIds = new Set(
      [
        ...Object.keys(threadLoadSeq.current),
        ...loadedThreadsRef.current,
        ...Object.keys(messagesRef.current),
        selectedIdRef.current,
      ].filter((id): id is string => Boolean(id)),
    );
    for (const id of openIds) {
      threadLoadSeq.current[id] = (threadLoadSeq.current[id] ?? 0) + 1;
    }
    listStoreRef.current.reduce({ kind: "reset" });
    inboxRef.current = [];
    messagesRef.current = {};
    draftsRef.current = [];
    selectedIdRef.current = null;
    selectedThreadRef.current = null;
    loadedThreadsRef.current.clear();
    openInFlightSeq.current = {};
    openTimeoutAttempts.current = {};
    olderBusyRef.current.clear();
    headsBusyRef.current = false;
    replaceFocusAbort();
    inboxDigestRef.current = null;
    groupedRef.current = [];
    groupedInboxRef.current = null;
    openedAtRef.current = {};
    ackStampRef.current = {};
    lastFullRef.current = 0;
    lastReceiptAt.current = {};
    reuseHintRef.current = undefined;
    listHeadsCacheRef.current = {};
    setInbox([]);
    setMessagesByThread({});
    setDrafts([]);
    setSelectedId(null);
    setLocatedEvent(null);
    setOpeningId(null);
    setSeedingId(null);
    setRecipeSeed(null);
    setHasOlderByThread({});
    setHasOlderHeads(false);
    setLoadingOlderHeads(false);
    setListPending(true);
    setOtherListItems([]);
    setThreadError({});
    refreshJoin.current.requestAgain();
    await refresh();
  }, [refresh]);

  useEffect(() => {
    let cancelled = false;
    let timer = 0;
    const tick = async () => {
      await refresh();
      if (!cancelled) {
        timer = window.setTimeout(() => {
          void tick();
        }, delayRef.current);
      }
    };
    void tick();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [refresh]);

  useEffect(() => {
    const disconnect = connectPersonalEvents({
      onConnected: () => {
        sseConnectedRef.current = true;
      },
      onDisconnected: () => {
        sseConnectedRef.current = false;
      },
      onInboxDigest: (digest) => {
        if (digest && digest !== inboxDigestRef.current) {
          refreshJoin.current.requestAgain();
          void refresh();
          const openId = selectedIdRef.current;
          if (openId && loadedThreadsRef.current.has(openId)) {
            void ensureThread(openId, "poll");
          }
        }
      },
      onThreadUpdated: (threadId) => {
        if (threadId !== selectedIdRef.current) {
          return;
        }
        if (
          !loadedThreadsRef.current.has(threadId) ||
          openInFlightSeq.current[threadId] != null
        ) {
          return;
        }
        void ensureThread(threadId, "poll");
      },
    });
    return disconnect;
  }, [refresh]);

  useEffect(() => {
    let cancelled = false;
    void fetchUiPrefs()
      .then((prefs) => {
        if (cancelled) {
          return;
        }
        if (!sortModeChosen.current) {
          setSortMode(prefs.inbox_sort);
        }
        if (!listViewChosen.current) {
          applyListView(prefs.inbox_list);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const listReady = useRef(false);
  useEffect(() => {
    const switched = listSwitchRef.current;
    listSwitchRef.current = false;
    if (!switched) {
      inboxDigestRef.current = null;
      if (listReady.current) {
        listStoreRef.current.bumpList();
      }
    }
    listReady.current = true;
    void refresh();
  }, [listView, refresh]);

  useEffect(() => {
    if (nav === "plugins") {
      void refresh();
    }
  }, [nav, refresh]);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      if (typeof window.regenic?.getHostStats !== "function") {
        return;
      }
      try {
        const next = await window.regenic.getHostStats();
        if (!cancelled) {
          setHost(next);
        }
      } catch {
        if (!cancelled) {
          setHost(null);
        }
      }
    };
    void load();
    const timer = window.setInterval(() => {
      void load();
    }, HOST_POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    window.regenic?.reportOpenConversation?.({
      threadId: selectedId,
      nav,
    });
  }, [selectedId, nav]);

  useEffect(() => {
    const report = () => {
      window.regenic?.reportPageVisibility?.(document.visibilityState);
    };
    report();
    document.addEventListener("visibilitychange", report);
    return () => {
      document.removeEventListener("visibilitychange", report);
    };
  }, []);

  useEffect(() => {
    replaceFocusAbort();
    if (!selectedId) {
      setOpeningId(null);
      setSeedingId(null);
      return;
    }
    delete openTimeoutAttempts.current[selectedId];
    const threadId = selectedId;
    setEngine((current) => {
      const pull = releaseOtherLivePulls(current?.pull, threadId);
      if (!current || pull === current.pull) {
        return current;
      }
      const next = { ...current, pull: pull ?? current.pull };
      engineRef.current = next;
      return next;
    });
    void ensureThread(threadId, "open").then((loaded) =>
      ackOpenThread(threadId, loaded),
    );
    // Preference on the server expires after two minutes. Keep the open
    // thread on the interactive lane and pull its latest page while it
    // stays selected, including when the list stream is already connected.
    const timer = window.setInterval(() => {
      if (selectedIdRef.current !== threadId) {
        return;
      }
      void focusConversation(liveReceiptFocusRequest(threadId)).catch(
        () => undefined,
      );
      if (
        loadedThreadsRef.current.has(threadId) &&
        openInFlightSeq.current[threadId] == null
      ) {
        void ensureThread(threadId, "poll");
      }
    }, RECEIPT_REFRESH_MS);
    return () => {
      window.clearInterval(timer);
    };
  }, [selectedId]);

  const ackOpenThread = async (
    threadId: string,
    loaded?: InboxViewItem[],
  ) => {
    const items = messagesForAttentionAck(
      loaded,
      messagesRef.current[threadId] ?? [],
      inboxRef.current.filter((item) => item.thread_id === threadId),
    );
    const latest = latestInboundOf(items);
    const stamp = `${latest?.event.external_id ?? "open"}@${
      latest?.event.occurred_at ?? "now"
    }`;
    if (ackStampRef.current[threadId] === stamp) {
      return;
    }
    ackStampRef.current[threadId] = stamp;
    try {
      await ackConversationAttention({
        thread_id: threadId,
        last_read_at: latest?.event.occurred_at ?? new Date().toISOString(),
        last_read_external_id: latest?.event.external_id ?? null,
      });
      await commitHeads({
        kind: "headPatched",
        items: markInboxThreadRead(listStoreRef.current.items, threadId),
      });
      setMessagesByThread((current) => {
        const opened = current[threadId];
        if (!opened) {
          return current;
        }
        const next = markInboxThreadRead(opened, threadId);
        return next === opened ? current : { ...current, [threadId]: next };
      });
    } catch {
      delete ackStampRef.current[threadId];
    }
  };

  const catalogThreads = useMemo(() => {
    const grouped =
      groupedInboxRef.current === inbox
        ? groupedRef.current
        : groupInboxThreads(inbox, groupedRef.current, reuseHintRef.current);
    groupedRef.current = grouped;
    groupedInboxRef.current = inbox;
    return sortInboxThreads(
      applyOpenedAt(mergeDraftThreads(grouped, drafts), openedAtRef.current),
      sortMode,
    );
  }, [inbox, drafts, sortMode]);
  const listThreads = useMemo(
    () =>
      catalogThreads.filter((thread) =>
        listView === "hidden" ? thread.hidden : !thread.hidden,
      ),
    [catalogThreads, listView],
  );
  const otherThreads = useMemo(
    () => groupInboxThreads(otherListItems),
    [otherListItems],
  );
  const selected = useMemo(() => {
    if (!selectedId) {
      selectedThreadRef.current = null;
      return null;
    }
    const page = messagesByThread[selectedId];
    const thread = threadOpenedById(
      selectedId,
      catalogThreads,
      page,
      selectedThreadRef.current,
    );
    if (!thread) {
      return null;
    }
    const opened = holdOpenedThread(
      selectedThreadRef.current,
      thread,
      messagesByThread[thread.id],
    );
    selectedThreadRef.current = opened;
    return opened;
  }, [catalogThreads, selectedId, messagesByThread]);
  const anomalies = connectorAnomalies(engine);
  const alerts = bannerAlerts(anomalies);
  const chip = engineChip(engine, reachability, alerts.length > 0);
  const bannerScope = JSON.stringify(["hidden-banners", currentApiOrigin(), engine?.org_id]);
  const [hiddenByScope, setHiddenByScope] = useState<Record<string, string[]>>({});
  const storedHidden = useMemo(() => readHiddenBanners(bannerScope), [bannerScope]);
  const hidden = hiddenByScope[bannerScope] ?? storedHidden;
  const visibleAlerts = alerts.filter((entry) => !hidden.includes(bannerFingerprint(entry)));
  const alert = visibleAlerts[0];
  const saveHidden = (ids: string[]) => {
    setHiddenByScope((current) => ({ ...current, [bannerScope]: ids }));
    try {
      localStorage.setItem(bannerScope, JSON.stringify(ids));
    } catch { /* Still hide for the current window. */ }
  };
  const restoreInstallation = (id: string) => {
    const keys = alerts.filter((entry) => entry.installationId === id).map(bannerFingerprint);
    if (hidden.some((key) => keys.includes(key))) saveHidden(hidden.filter((key) => !keys.includes(key)));
  };
  const reviewConnection = (installationId?: string | null) => {
    if (installationId) restoreInstallation(installationId);
    const installation = installationId
      ? engine?.installations.find((item) => item.id === installationId)
      : undefined;
    setExtensionPage(null);
    setPluginFocus(installation
      ? {
          connectorType: installation.connector_type,
          installationId: installation.id,
          at: Date.now(),
        }
      : { tab: "mine", at: Date.now() });
    setNav("plugins");
  };
  const shellStatus = buildShellStatus(
    engine,
    host,
    chip,
    alerts,
    t,
    catalogThreads.flatMap((thread) =>
      thread.title ? [{ id: thread.id, title: thread.title }] : [],
    ),
  );
  const workCount =
    engine?.inbox_count ?? (listView === "shown" ? listThreads.length : 0);
  const toggleSidebar = useCallback(() => {
    setSidebarCollapsed((value) => {
      localStorage.setItem(SIDEBAR_COLLAPSED_KEY, value ? "0" : "1");
      return !value;
    });
  }, []);
  useEffect(() => {
    if (nav === "search") setSearchOpened(true);
  }, [nav]);
  const openSearch = useCallback(() => {
    setExtensionPage(null);
    setSearchOpened(true);
    setNav("search");
    window.requestAnimationFrame(() => {
      document.getElementById("context-query")?.focus({ preventScroll: true });
    });
  }, []);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      const key = event.key.toLowerCase();
      if (key === "k") {
        event.preventDefault();
        openSearch();
        return;
      }
      if (key === "\\") {
        event.preventDefault();
        toggleSidebar();
        return;
      }
      const target = NAV_SHORTCUTS[key];
      if (target) {
        event.preventDefault();
        setExtensionPage(null);
        setNav(target);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [openSearch, toggleSidebar]);
  const createTargets = createConversationTargets(engine);

  const startConversation = async (installationId: string) => {
    if (creating || createTargets.length === 0) {
      return;
    }
    if (listViewRef.current !== "shown") {
      applyListView("shown");
      void saveUiPrefs({ inbox_list: "shown" }).catch(() => undefined);
    }
    const target = createTargets.find((item) => item.id === installationId);
    if (!target) {
      return;
    }
    if (target.create_with_task) {
      const created = localDraftConversation(target);
      openedAtRef.current[created.thread_id] = created.opened_at ?? new Date().toISOString();
      setDrafts((current) => [created, ...current]);
      setSelectedId(created.thread_id);
      setError(null);
      return created;
    }
    setCreating(true);
    try {
      const created = {
        ...(await createConversation({ installation_id: installationId })),
        opened_at: new Date().toISOString(),
      };
      openedAtRef.current[created.thread_id] = created.opened_at;
      setDrafts((current) => [
        created,
        ...current.filter((item) => item.thread_id !== created.thread_id),
      ]);
      setSelectedId(created.thread_id);
      setError(null);
      return created;
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : t("error.cannotSend"),
      );
      return undefined;
    } finally {
      setCreating(false);
    }
  };

  const commitDraft = async (installationId: string, draft: ComposerDraft, draftId: string) => {
    const created = {
      ...(await createConversation({
        installation_id: installationId,
        text: draft.text,
        client_request_id: draftId,
      })),
      opened_at: new Date().toISOString(),
    };
    openedAtRef.current[created.thread_id] = created.opened_at;
    setMessagesByThread((current) => ({
      ...current,
      [created.thread_id]: [
        localDraftOutbound(created, draft.text),
        ...(current[created.thread_id] ?? []),
      ],
    }));
    setDrafts((current) => [
      created,
      ...current.filter(
        (item) => item.thread_id !== draftId && item.thread_id !== created.thread_id,
      ),
    ]);
    setSelectedId(created.thread_id);
    setError(null);
    return created;
  };

  const applyOutbound = (
    threadId: string,
    item: InboxViewItem,
    clientRequestId?: string,
  ) => {
    setMessagesByThread((current) => {
      const existing = current[threadId] ?? [];
      const withoutDupes = existing.filter((row) => {
        if (row.event.id === item.event.id) {
          return false;
        }
        if (
          clientRequestId &&
          (row.client_request_id === clientRequestId ||
            row.event.id === `local:${clientRequestId}`)
        ) {
          return false;
        }
        return true;
      });
      return rememberThreadMessages(
        current,
        threadId,
        orderThreadMessages([
          ...withoutDupes,
          {
            ...item,
            client_request_id: clientRequestId ?? item.client_request_id,
          },
        ]),
      );
    });
  };

  const refreshThread = async (threadId: string) => {
    await ensureThread(threadId, "poll");
  };

  const openForwardedConversation = async (result: ForwardView) => {
    const created = draftFromForward(result);
    openedAtRef.current[created.thread_id] = created.opened_at ?? new Date().toISOString();
    setMessagesByThread((current) => ({
      ...current,
      [created.thread_id]: [
        result.item,
        ...(current[created.thread_id] ?? []).filter(
          (item) => item.event.id !== result.item.event.id,
        ),
      ],
    }));
    setDrafts((current) => [
      created,
      ...current.filter((item) => item.thread_id !== created.thread_id),
    ]);
    selectedIdRef.current = created.thread_id;
    setSelectedId(created.thread_id);
    setError(null);
    await refresh();
  };

  const persistPrefs = useCallback(async (
    thread: InboxThread,
    patch: { title?: string | null; pinned?: boolean; hidden?: boolean },
  ) => {
    const visibilityCommand = patch.hidden === undefined
      ? {}
      : {
          command_id: newClientCommandId(),
          issued_at: new Date().toISOString(),
        };
    const write = async () => {
      const currentItem = listStoreRef.current.items.find(
        (item) => item.thread_id === thread.id,
      );
      const previous = listStoreRef.current.prefOverlay(thread.id);
      const base = currentItem ?? thread;
      const optimistic = {
        title: patch.title !== undefined ? patch.title : (base.title ?? null),
        pinned: patch.pinned !== undefined ? patch.pinned : Boolean(base.pinned),
        hidden: patch.hidden !== undefined ? patch.hidden : Boolean(base.hidden),
        visibility_version: patch.hidden !== undefined
          ? (base.visibility_version ?? 0) + 1 : (base.visibility_version ?? 0),
        updated_at: new Date().toISOString(),
      };
      await commitHeads({
        kind: "prefPatched",
        threadId: thread.id,
        pref: optimistic,
      });
      try {
        const saved = await updateConversationPrefs({
          thread_id: thread.id,
          ...patch,
          ...(patch.hidden !== undefined
            ? { expected_visibility_version: base.visibility_version ?? 0 }
            : {}),
          ...visibilityCommand,
        });
        if (
          isActivePrefWrite(
            listStoreRef.current.prefOverlay(thread.id),
            optimistic.updated_at,
          )
        ) {
          await commitHeads({
            kind: "prefPatched",
            threadId: thread.id,
            pref: {
              title: saved.title,
              pinned: saved.pinned,
              hidden: saved.hidden,
              visibility_version: saved.visibility_version,
              updated_at: saved.updated_at,
            },
          });
        }
        setError(null);
      } catch (caught) {
        if (
          isActivePrefWrite(
            listStoreRef.current.prefOverlay(thread.id),
            optimistic.updated_at,
          )
        ) {
          await commitHeads({
            kind: "prefReverted",
            threadId: thread.id,
            previous,
          });
        }
        setError(
          caught instanceof Error ? caught.message : "Cannot update conversation",
        );
        throw caught;
      }
    };
    const run = (prefWritesRef.current.get(thread.id) ?? Promise.resolve())
      .catch(() => undefined)
      .then(write);
    prefWritesRef.current.set(
      thread.id,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }, []);
  const renameThread = useCallback(
    (thread: InboxThread, title: string | null) => persistPrefs(thread, { title }),
    [persistPrefs],
  );
  const pinThread = useCallback(
    (thread: InboxThread, pinned: boolean) => persistPrefs(thread, { pinned }),
    [persistPrefs],
  );
  const hideThread = useCallback(
    (thread: InboxThread, hidden: boolean) => persistPrefs(thread, { hidden }),
    [persistPrefs],
  );
  const changeSortMode = useCallback((mode: InboxSortMode) => {
    sortModeChosen.current = true;
    setSortMode(mode);
    void saveUiPrefs({ inbox_sort: mode }).catch(() => undefined);
  }, []);
  const changeListView = useCallback((next: InboxListView) => {
    listViewChosen.current = true;
    applyListView(next);
    void saveUiPrefs({ inbox_list: next }).catch(() => undefined);
  }, []);
  const ensureOtherListHeads = useCallback(async () => {
    const other: InboxListView =
      listViewRef.current === "hidden" ? "shown" : "hidden";
    const cached = listHeadsCacheRef.current[other];
    if (cached) {
      setOtherListItems(cached.items);
      return;
    }
    if (otherListLoading.current) {
      return;
    }
    otherListLoading.current = true;
    try {
      const page = await fetchInboxHeads({
        list: other,
        limit: LIST_HEADS_PAGE_SIZE,
        live: true,
      });
      if (listViewRef.current === other) {
        return;
      }
      const entry = headsPageCacheEntry(page);
      listHeadsCacheRef.current = rememberInboxListHeads(
        listHeadsCacheRef.current,
        other,
        entry,
      );
      setOtherListItems(entry.items);
    } catch {
      // Search still matches the already-loaded tab.
    } finally {
      otherListLoading.current = false;
    }
  }, []);
  const runSelectedWork = useCallback(
    async (thread: InboxThread) => {
      if (!thread.work?.id) {
        return;
      }
      try {
        if (thread.work.status === "done" && thread.work.delivery) {
          await retryWorkDelivery(thread.work.id, thread.work.version, thread.work.delivery);
        } else {
          await runWorkItem(thread.work.id, thread.work.version);
        }
        await refresh();
        setError(null);
      } catch (caught) {
        setError(workStartErrorCopy(caught, t, t("error.cannotStartWork")));
      }
    },
    [refresh, t],
  );
  const dismissSelectedWork = useCallback(
    async (thread: InboxThread) => {
      if (!thread.work?.id) {
        return;
      }
      try {
        await dismissWorkItem(
          thread.work.id,
          thread.work.version,
          newClientCommandId(),
          new Date().toISOString(),
        );
        await refresh();
        setError(null);
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : translate("error.cannotDismissWork"));
      }
    },
    [refresh],
  );
  const setSelectedFollow = useCallback(
    async (thread: InboxThread, recipeId: string, stopped: boolean) => {
      if (!recipeId) {
        return;
      }
      try {
        await setRecipeFollow(recipeId, thread.id, stopped);
        await refresh();
        setError(null);
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : translate("error.cannotStopFollow"));
      }
    },
    [refresh],
  );
  const acknowledgeSelectedWork = useCallback(
    async (thread: InboxThread) => {
      const work = thread.work;
      if (!work?.id || !work.run_id) return;
      const submit = (current: NonNullable<InboxThread["work"]>) =>
        acknowledgeWorkResult(
          current.id,
          current.run_id ?? work.run_id!,
          current.version,
          current.run_version ?? 0,
          newClientCommandId(),
          new Date().toISOString(),
        );
      try {
        await submit(work);
        await refresh();
        setError(null);
      } catch (caught) {
        if (!isStaleWorkAcknowledgment(caught)) {
          setError(t("error.cannotAcknowledgeWork"));
          return;
        }
        await refresh();
        const fresh = groupedRef.current.find((item) => item.id === thread.id)?.work;
        if (acknowledgmentRecovery(fresh, work.run_id) !== "retry" || !fresh) {
          setError(null);
          return;
        }
        try {
          await submit(fresh);
          await refresh();
          setError(null);
        } catch {
          setError(t("error.cannotAcknowledgeWork"));
        }
      }
    },
    [refresh, t],
  );
  const reconcileSelectedDelivery = useCallback(
    async (thread: InboxThread, resolution: "sent" | "not_sent") => {
      if (!thread.work?.id || !thread.work.delivery) return;
      try {
        await reconcileWorkDelivery(
          thread.work.id,
          resolution,
          thread.work.version,
          thread.work.delivery,
        );
        await refresh();
        setError(null);
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : translate("error.cannotStartWork"));
      }
    },
    [refresh],
  );
  const bindSelectedRecipe = useCallback((thread: InboxThread) => {
    setRecipeSeed({
      thread_id: thread.id,
      source: thread.source || thread.channel,
      title: threadTitle(thread),
    });
    setNav("recipes");
  }, []);
  const consumeRecipeSeed = useCallback(() => {
    setRecipeSeed(null);
  }, []);
  const recipeSources = useMemo(() => {
    const catalogsBySource = new Map(
      (engine?.catalog ?? []).map((item) => [
        item.source ?? item.connector_type,
        item,
      ]),
    );
    return [
      ...new Map(
        (engine?.installations ?? []).map((item) => [
          item.channel ?? item.connector_type,
          item.channel_label ?? item.label,
        ]),
      ).entries(),
    ].map(([id, label]) => ({
      id,
      label,
      unit_kinds: catalogsBySource.get(id)?.unit_kinds ?? [],
      conversation_fields: catalogsBySource.get(id)?.conversation_fields ?? [],
    }));
  }, [engine]);

  return (
    <div
      ref={shellRef}
      className={`shell${sidebarCollapsed ? " sidebar-collapsed" : ""}${resizingSidebar ? " is-resizing" : ""}`}
      style={sidebarCollapsed ? undefined : { ["--sidebar-w" as string]: `${sidebarWidth}px` }}
    >
      <Sidebar
        nav={nav}
        collapsed={sidebarCollapsed}
        width={sidebarWidth}
        workCount={workCount}
        status={shellStatus}
        embeddedPageActive={Boolean(extensionPage)}
        onNav={(next) => {
          setExtensionPage(null);
          if (next === "plugins") {
            setPluginFocus(null);
          }
          setNav(next);
        }}
        onReviewConnections={() => reviewConnection(shellStatus.alerts[0]?.installationId)}
        extensions={extensions.flatMap((extension) =>
          extension.pages.flatMap((page) => {
            const label = extensionNavLabel(page.label, page.labels, locale);
            if (!label) return [];
            const suffix = extension.status === "ready"
              ? ""
              : ` · ${extension.status === "starting" ? t("extension.starting") : t("extension.unavailable")}`;
            return [{
              key: `${extension.id}:${page.id}`,
              label: `${label}${suffix}`,
              active: extensionPage?.extensionId === extension.id && extensionPage.pageId === page.id,
              onClick: () => {
                setExtensionNotice(null);
                setExtensionPage({ extensionId: extension.id, pageId: page.id });
              },
            }];
          }),
        )}
        onSearch={openSearch}
        onToggle={toggleSidebar}
        onWidth={(width) => {
          setSidebarWidth(width);
          writeColumnWidth(SIDEBAR_WIDTH_KEY, width);
        }}
        onResizeDrag={setResizingSidebar}
        resizeMax={() =>
          (shellRef.current?.clientWidth ?? window.innerWidth) - LIST_MIN - THREAD_MIN
        }
      />
      <div className="workspace">
        <div className="workspace-drag" aria-hidden="true" />
        {alert ? (
          <div className="connector-alert" role="alert">
            <div className="connector-alert-body">
              <strong>{t("chrome.connectorAlertTitle", { name: alert.name })}</strong>
              <span className="connector-alert-message">
                {alert.message}
                {alert.hint ? ` — ${alert.hint}` : ""}
                {visibleAlerts.length > 1
                  ? ` · ${t("chrome.connectorAlertMore", { count: visibleAlerts.length - 1 })}`
                  : ""}
              </span>
            </div>
            <button type="button" className="ghost" onClick={() => reviewConnection(alert.installationId)}>
              {t("chrome.connectorAlertAction")}
            </button>
            <button type="button" className="ghost" onClick={() =>
              saveHidden([...hidden, bannerFingerprint(alert)].slice(-128))
            }>{t("extension.dismiss")}</button>
          </div>
        ) : null}
        {extensionNotice ? (
          <div className="connector-alert" role="alert">
            <span className="connector-alert-message">{extensionNotice}</span>
            <button type="button" className="ghost" onClick={() => setExtensionNotice(null)}>
              {t("extension.dismiss")}
            </button>
          </div>
        ) : null}
        {extensionPage ? <div ref={extensionSlot} className="extension-slot" /> : null}
        {!extensionPage && nav === "inbox" ? (
          <InboxWorkspace
            threads={listThreads}
            locateEventId={locatedEvent?.thread_id === selected?.id ? locatedEvent?.event_id : undefined}
            selected={selected}
            error={error}
            pull={engine?.pull}
            openingId={
              selected &&
              (openingId === selected.id || seedingId === selected.id)
                ? selected.id
                : null
            }
            openError={selected ? threadError[selected.id] ?? null : null}
            hasOlder={selected ? hasOlderByThread[selected.id] === true : false}
            loadingOlder={loadingOlderId === selectedId}
            onLoadOlder={() => {
              if (selectedId) {
                void loadOlder(selectedId);
              }
            }}
            hasOlderHeads={hasOlderHeads}
            loadingOlderHeads={loadingOlderHeads}
            onLoadOlderHeads={() => {
              void loadOlderHeads();
            }}
            createTargets={createTargets}
            creating={creating}
            onCreate={startConversation}
            onCommitDraft={commitDraft}
            onSelect={(id, face) => {
              setLocatedEvent(null);
              const outside = heldFaceForSelection(catalogThreads, face);
              if (outside) {
                selectedThreadRef.current = outside;
              }
              const unloaded = !loadedThreadsRef.current.has(id);
              if (unloaded && (messagesRef.current[id]?.length ?? 0) === 0) {
                setOpeningId(id);
              }
              if (id === selectedIdRef.current && unloaded) {
                delete openTimeoutAttempts.current[id];
                replaceFocusAbort();
                void ensureThread(id, "open").then((loaded) =>
                  ackOpenThread(id, loaded),
                );
              }
              setSelectedId(id);
            }}
            onRefresh={refresh}
            onApplyOutbound={applyOutbound}
            onRefreshThread={refreshThread}
            onRename={renameThread}
            onPin={pinThread}
            onHide={hideThread}
            sortMode={sortMode}
            onSortMode={changeSortMode}
            listView={listView}
            onListView={changeListView}
            listPending={listPending}
            shownCount={engine?.inbox_count ?? catalogThreads.filter((thread) => !thread.hidden).length}
            hiddenCount={
              engine?.inbox_hidden_count ??
              catalogThreads.filter((thread) => thread.hidden).length
            }
            otherThreads={otherThreads}
            onNeedSearchCatalog={() => {
              void ensureOtherListHeads();
            }}
            onRunWork={runSelectedWork}
            onReconcileDelivery={reconcileSelectedDelivery}
            onDismissWork={dismissSelectedWork}
            onSetFollow={setSelectedFollow}
            onAcknowledgeWork={acknowledgeSelectedWork}
            onBindRecipe={bindSelectedRecipe}
            onForwardCreated={openForwardedConversation}
            onAskAbout={(thread) => {
              setAskSeed({
                threadId: thread.id,
                title: threadTitle(thread),
                nonce: Date.now(),
              });
              setNav("search");
            }}
            onRevealFind={(hit) => selectedId ? revealFind(selectedId, hit) : Promise.resolve(false)}
            onOpenConnections={() => {
              setExtensionPage(null);
              setPluginFocus({ tab: "mine", at: Date.now() });
              setNav("plugins");
            }}
          />
        ) : null}
        {!extensionPage && nav === "recipes" ? (
          <RecipesPage
            sources={recipeSources}
            conversations={recipeConversationOptions(listThreads)}
            seed={recipeSeed}
            onSeedConsumed={consumeRecipeSeed}
            onBound={() => setNav("inbox")}
            onGoEngine={() => {
              setPluginFocus(null);
              setNav("plugins");
            }}
            onOpenThread={(threadId) => {
              setSelectedId(threadId);
              setNav("inbox");
            }}
            onOpenExtension={(page) => {
              setExtensionNotice(null);
              setExtensionPage(page);
            }}
          />
        ) : null}
        {searchOpened || nav === "search" ? (
          <div className="search-page-host" hidden={Boolean(extensionPage) || nav !== "search"}>
            <SearchPage
              active={!extensionPage && nav === "search"}
              onSettings={() => setNav("settings")}
              ask={askSeed}
              onAskConsumed={() => setAskSeed(null)}
              onOpenConversation={(item) => {
                const thread = groupInboxThreads([item])[0];
                if (!thread) { setError(t("search.noConversation")); return; }
                selectedThreadRef.current = thread;
                setMessagesByThread((previous) => rememberThreadMessages(previous, thread.id,
                  mergeRecentInbox(previous[thread.id] ?? [], [item])));
                setSelectedId(thread.id);
                setLocatedEvent({ thread_id: thread.id, event_id: item.event.id });
                setNav("inbox");
              }}
            />
          </div>
        ) : null}
        {!extensionPage && nav === "status" ? (
          <StatusPage
            onRestoreAlerts={hidden.length ? () => saveHidden([]) : undefined}
            status={shellStatus}
            onOpenConnections={() => reviewConnection(shellStatus.alerts[0]?.installationId)}
          />
        ) : null}
        {!extensionPage && nav === "plugins" ? (
          <PluginsPage
            alerts={alerts}
            onConfigureInstallation={restoreInstallation}
            engine={engine}
            focus={pluginFocus}
            onChanged={refresh}
            onOpenInbox={() => setNav("inbox")}
            onOpenExtension={(page) => {
              setExtensionNotice(null);
              setExtensionPage(page);
            }}
          />
        ) : null}
        {!extensionPage && nav === "settings" ? (
          <SettingsPage
            onChanged={refresh}
            onStoreCleared={resetWorkspace}
            onKernelChanged={resetWorkspace}
          />
        ) : null}
      </div>
    </div>
  );
}

async function seedOpenedInbox(
  threadId: string,
  stillCurrent: () => boolean,
  signal?: AbortSignal,
): Promise<InboxViewItem[]> {
  try {
    return await waitForOpenedInbox(threadId, stillCurrent, signal);
  } catch (caught) {
    if (isInboxAbortError(caught)) {
      return [];
    }
    throw caught;
  }
}

async function waitForOpenedInbox(
  threadId: string,
  stillCurrent: () => boolean,
  signal?: AbortSignal,
): Promise<InboxViewItem[]> {
  for (let attempt = 0; attempt < OPEN_RETRIES; attempt += 1) {
    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        window.clearTimeout(timer);
        reject(new DOMException("Aborted", "AbortError"));
      };
      const timer = window.setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, OPEN_RETRY_MS);
      if (!signal) {
        return;
      }
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort);
    });
    if (!stillCurrent()) {
      return [];
    }
    const items = await fetchInbox(
      {
        thread_id: threadId,
        limit: THREAD_OPEN_PAGE_SIZE,
      },
      { signal, timeoutMs: OPEN_FETCH_MS },
    );
    if (items.length > 0) {
      return items;
    }
  }
  return [];
}
