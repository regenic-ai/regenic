import {
  forwardRef,
  memo,
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { openAttachmentFile } from "./attachment-actions";
import { formatMessageCopy, writeClipboard } from "./copy-message";
import { canForwardItem } from "./forward-preview";
import { formatChatTime } from "./format";
import {
  collectPreviewImages,
  previewImageId,
} from "./image-preview";
import { IdentityAvatar } from "./IdentityAvatar";
import { ImageLightbox } from "./ImageLightbox";
import { useLocale } from "./LocaleContext";
import { MessageBody } from "./MessageBody";
import { ThreadActivityGroup } from "./ThreadActivityGroup";
import {
  agentDisplayText,
  displayRowEventIds,
  threadDisplayRows,
} from "./agent-transcript";
import type { InboxViewItem } from "./types";
import {
  activityFactDetail,
  activityFactLabel,
  activitySourceFile,
  isQuestionCard,
  messageRole,
  messageSpeakerLabel,
  messageSpeakerMark,
  receiptCopy,
  sameSpeaker,
  threadPaneEmptyCopy,
  type MessageRole,
} from "./message-view";

import {
  computeWindow,
  endScrollTop,
  estimateMessageHeight,
  paddingYFromStyle,
  prefixOffsets,
  isStuckToEnd,
  shouldLoadOlder,
  shouldRearmLoadOlder,
  THREAD_OVERSCAN,
} from "./thread-window";

export interface ThreadMessageListHandle {
  scrollToEnd: () => void;
  scrollToEvent: (eventId: string, options?: { flash?: boolean }) => boolean;
  holdScroll: () => void;
  firstVisibleEventId: () => string | null;
}

export const ThreadMessageList = memo(
  forwardRef<ThreadMessageListHandle, {
    threadId: string;
    items: InboxViewItem[];
    channel: string;
    transcript?: "chat" | "agent";
    canReply: boolean;
    opening?: boolean;
    error?: string | null;
    hasOlder?: boolean;
    loadingOlder?: boolean;
    onLoadOlder?: () => void;
    onRetry?: () => void;
    onReply: (item: InboxViewItem) => void;
    onForward?: (item: InboxViewItem) => void;
    onRetrySend?: (item: InboxViewItem) => void;
    selectedIds?: string[];
    selecting?: boolean;
    onToggleSelect?: (id: string, range: boolean) => void;
    findQuery?: string;
    findEventId?: string | null;
    focusEventId?: string | null;
  }>(function ThreadMessageList({
    threadId,
    items,
    channel,
    transcript = "chat",
    canReply,
    opening = false,
    error = null,
    hasOlder = false,
    loadingOlder = false,
    onLoadOlder,
    onRetry,
    onReply,
    onForward,
    onRetrySend,
    selectedIds = [],
    selecting = false,
    onToggleSelect,
    findQuery = "",
    findEventId = null,
    focusEventId = null,
  }, ref) {
  const { t } = useLocale();
  const scrollRef = useRef<HTMLDivElement>(null);
  const sizesRef = useRef(new Map<string, number>());
  const offsetsRef = useRef<number[]>([0]);
  const stickRef = useRef(true);
  const pinRef = useRef<{ first: string; last: string; height: number } | null>(null);
  const expectPrependRef = useRef(false);
  const loadArmedRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const appliedFocusRef = useRef<string | null>(null);
  const onLoadOlderRef = useRef(onLoadOlder);
  onLoadOlderRef.current = onLoadOlder;
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const agent = transcript === "agent";
  const rows = useMemo(() => threadDisplayRows(items, agent), [agent, items]);
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const measureFrame = useRef<number | null>(null);
  const openingRef = useRef(opening);
  const [layout, setLayout] = useState({ start: 0, end: 0, total: 0 });
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [menu, setMenu] = useState<{
    x: number;
    y: number;
    item: InboxViewItem;
  } | null>(null);
  const previewImages = collectPreviewImages(items);
  const previewIndex = previewId
    ? previewImages.findIndex((image) => image.id === previewId)
    : -1;

  const syncLayout = useCallback((pin = false) => {
    const current = rowsRef.current;
    const sizes = current.map((row, index) => {
      const measured = sizesRef.current.get(row.id);
      if (measured !== undefined) {
        return measured;
      }
      if (row.kind === "activity") {
        return 40;
      }
      const item = row.item;
      const previous = index > 0 ? current[index - 1] : undefined;
      const previousItem = previous?.kind === "item" ? previous.item : undefined;
      const follow =
        previousItem !== undefined &&
        sameSpeaker(previousItem, item) &&
        messageRole(item) !== "system";
      return estimateMessageHeight(item, follow);
    });
    const offsets = prefixOffsets(sizes);
    offsetsRef.current = offsets;
    const total = offsets[current.length] ?? 0;
    const node = scrollRef.current;
    let scrollTop = node?.scrollTop ?? Math.max(0, total);
    if (pin && node) {
      const list = node.firstElementChild as HTMLElement | null;
      if (list) {
        list.style.height = `${total}px`;
      }
      const paddingY = paddingYFromStyle(getComputedStyle(node));
      scrollTop = endScrollTop(total, node.clientHeight, paddingY);
      node.scrollTop = scrollTop;
    }
    const viewport = node?.clientHeight ?? 0;
    const next = computeWindow({
      offsets,
      scrollTop,
      viewport,
      overscan: THREAD_OVERSCAN,
    });
    setLayout((prev) =>
      prev.start === next.start && prev.end === next.end && prev.total === total
        ? prev
        : { start: next.start, end: next.end, total },
    );
  }, []);

  const snapToCommittedEnd = useCallback(() => {
    const node = scrollRef.current;
    if (!node || !stickRef.current) {
      return;
    }
    node.scrollTop = Math.max(0, node.scrollHeight - node.clientHeight);
  }, []);

  const scrollToEnd = useCallback(() => {
    stickRef.current = true;
    syncLayout(true);
    snapToCommittedEnd();
  }, [snapToCommittedEnd, syncLayout]);

  const scrollToEvent = useCallback((eventId: string, options?: { flash?: boolean }) => {
    const index = rowsRef.current.findIndex((row) =>
      displayRowEventIds(row).includes(eventId),
    );
    const node = scrollRef.current;
    if (index < 0 || !node) {
      return false;
    }
    stickRef.current = false;
    node.scrollTop = Math.max(0, (offsetsRef.current[index] ?? 0) - 24);
    if (options?.flash !== false) {
      setHighlightedId(eventId);
      window.setTimeout(() => setHighlightedId((current) => current === eventId ? null : current), 1_800);
    }
    syncLayout(false);
    return true;
  }, [syncLayout]);

  const holdScroll = useCallback(() => {
    stickRef.current = false;
  }, []);

  const firstVisibleEventId = useCallback(() => {
    const node = scrollRef.current;
    const current = rowsRef.current;
    if (!node || !current.length) return null;
    const top = node.scrollTop;
    const offsets = offsetsRef.current;
    let index = 0;
    for (let cursor = 0; cursor < current.length; cursor += 1) {
      const end = offsets[cursor + 1] ?? offsets[cursor] ?? 0;
      index = cursor;
      if (end > top + 8) break;
    }
    const row = current[index];
    return row ? displayRowEventIds(row)[0] ?? null : null;
  }, []);

  useImperativeHandle(ref, () => ({ scrollToEnd, scrollToEvent, holdScroll, firstVisibleEventId }), [scrollToEnd, scrollToEvent, holdScroll, firstVisibleEventId]);

  useLayoutEffect(() => {
    sizesRef.current = new Map();
    stickRef.current = true;
    pinRef.current = null;
    expectPrependRef.current = false;
    loadArmedRef.current = true;
    lastScrollTopRef.current = 0;
    syncLayout(true);
    snapToCommittedEnd();
    setPreviewId(null);
  }, [threadId, snapToCommittedEnd, syncLayout]);

  useLayoutEffect(() => {
    if (loadingOlder) {
      expectPrependRef.current = true;
    }
  }, [loadingOlder]);

  useLayoutEffect(() => {
    const node = scrollRef.current;
    const first = items[0]?.event.id ?? "";
    const last = items[items.length - 1]?.event.id ?? "";
    const prev = pinRef.current;
    const prepended = Boolean(
      expectPrependRef.current &&
        node &&
        prev &&
        first &&
        first !== prev.first &&
        last === prev.last,
    );
    if (prepended) {
      stickRef.current = false;
      expectPrependRef.current = false;
    } else if (!loadingOlder) {
      expectPrependRef.current = false;
    }
    if (!focusEventId) appliedFocusRef.current = null;
    const focusIndex = focusEventId
      ? rows.findIndex((row) => displayRowEventIds(row).includes(focusEventId))
      : -1;
    const applyFocus = Boolean(node && focusEventId && focusIndex >= 0 && appliedFocusRef.current !== focusEventId);
    syncLayout(applyFocus ? false : stickRef.current);
    if (applyFocus && node) {
      appliedFocusRef.current = focusEventId;
      stickRef.current = false;
      node.scrollTop = Math.max(0, (offsetsRef.current[focusIndex] ?? 0) - 24);
      syncLayout(false);
    } else if (prepended && node && prev) {
      node.scrollTop += node.scrollHeight - prev.height;
      syncLayout(false);
    } else {
      snapToCommittedEnd();
    }
    pinRef.current = {
      first,
      last,
      height: node?.scrollHeight ?? 0,
    };
  }, [items, rows, focusEventId, loadingOlder, snapToCommittedEnd, syncLayout]);

  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (!node || items.length === 0) {
      return;
    }
    lastScrollTopRef.current = node.scrollTop;
    if (shouldRearmLoadOlder(node.scrollTop)) {
      loadArmedRef.current = true;
    }
    if (
      shouldLoadOlder({
        hasOlder,
        loadingOlder,
        opening,
        scrollTop: node.scrollTop,
        scrollHeight: node.scrollHeight,
        clientHeight: node.clientHeight,
        scrolledUp: false,
        armed: loadArmedRef.current,
      })
    ) {
      loadArmedRef.current = false;
      onLoadOlderRef.current?.();
    }
  }, [items, hasOlder, loadingOlder, opening]);

  useLayoutEffect(() => {
    return () => {
      if (measureFrame.current !== null) {
        window.cancelAnimationFrame(measureFrame.current);
        measureFrame.current = null;
      }
    };
  }, []);

  useLayoutEffect(() => {
    snapToCommittedEnd();
  }, [layout.total, threadId, snapToCommittedEnd]);

  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (!node || items.length === 0) {
      return;
    }
    let lastHeight = node.clientHeight;
    const observer = new ResizeObserver(() => {
      const nextHeight = node.clientHeight;
      if (nextHeight === lastHeight) {
        return;
      }
      lastHeight = nextHeight;
      syncLayout(stickRef.current);
      snapToCommittedEnd();
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [items.length > 0, threadId, snapToCommittedEnd, syncLayout]);

  useLayoutEffect(() => {
    const wasOpening = openingRef.current;
    openingRef.current = opening;
    if (!wasOpening || opening || items.length === 0) {
      return;
    }
    syncLayout(stickRef.current);
    snapToCommittedEnd();
  }, [opening, items.length, snapToCommittedEnd, syncLayout]);

  const onMeasure = useCallback(
    (id: string, height: number) => {
      const rounded = Math.round(height);
      if (rounded <= 0 || sizesRef.current.get(id) === rounded) {
        return;
      }
      sizesRef.current.set(id, rounded);
      if (measureFrame.current !== null) {
        return;
      }
      measureFrame.current = window.requestAnimationFrame(() => {
        measureFrame.current = null;
        syncLayout(stickRef.current);
        snapToCommittedEnd();
      });
    },
    [snapToCommittedEnd, syncLayout],
  );

  const openPreview = useCallback((id: string) => {
    setPreviewId(id);
  }, []);

  const closePreview = useCallback(() => {
    setPreviewId(null);
  }, []);

  useLayoutEffect(() => {
    if (previewId && previewIndex < 0) {
      setPreviewId(null);
    }
  }, [previewId, previewIndex]);

  if (items.length === 0 || rows.length === 0) {
    return (
      <div className="thread-scroll">
        <p className="muted">{threadPaneEmptyCopy(opening, error)}</p>
        {error && !opening && onRetry ? (
          <button type="button" className="thread-retry" onClick={onRetry}>
            Retry
          </button>
        ) : null}
      </div>
    );
  }

  const visible = rows.slice(layout.start, layout.end);

  return (
    <>
    <div
      className="thread-scroll"
      ref={scrollRef}
      onScroll={() => {
        const node = scrollRef.current;
        if (!node) {
          return;
        }
        stickRef.current = isStuckToEnd(node);
        const scrollTop = node.scrollTop;
        const scrolledUp = scrollTop < lastScrollTopRef.current;
        lastScrollTopRef.current = scrollTop;
        if (shouldRearmLoadOlder(scrollTop)) {
          loadArmedRef.current = true;
        }
        syncLayout();
        if (
          shouldLoadOlder({
            hasOlder,
            loadingOlder,
            opening,
            scrollTop,
            scrollHeight: node.scrollHeight,
            clientHeight: node.clientHeight,
            scrolledUp,
            armed: loadArmedRef.current,
          })
        ) {
          loadArmedRef.current = false;
          onLoadOlderRef.current?.();
        }
      }}
    >
      <ol className="thread-messages is-windowed" style={{ height: `${layout.total}px` }}>
        {visible.map((row, offset) => {
          const index = layout.start + offset;
          if (row.kind === "activity") {
            const ids = displayRowEventIds(row);
            const findCurrent =
              Boolean(findQuery.trim()) &&
              Boolean(findEventId && ids.includes(findEventId));
            return (
              <WindowItem
                key={row.id}
                id={row.id}
                top={offsetsRef.current[index] ?? 0}
                follow={false}
                highlighted={Boolean(highlightedId && ids.includes(highlightedId))}
                findCurrent={findCurrent}
                index={index}
                size={rows.length}
                onMeasure={onMeasure}
              >
                <ThreadActivityGroup items={row.items} findEventId={findEventId} />
              </WindowItem>
            );
          }
          const item = row.item;
          const previous = index > 0 ? rows[index - 1] : undefined;
          const previousItem = previous?.kind === "item" ? previous.item : undefined;
          const role = messageRole(item);
          const follow =
            previousItem !== undefined &&
            sameSpeaker(previousItem, item) &&
            role !== "system";
          const findCurrent = Boolean(findQuery.trim()) && item.event.id === findEventId;
          const shown = agent
            ? { ...item, body_text: agentDisplayText(item, true) }
            : item;
          const activityDetail = item.record_class === "activity" ? activityFactDetail(item) : undefined;
          const sourceFile = item.record_class === "activity" ? activitySourceFile(item) : undefined;
          return (
            <WindowItem
              key={row.id}
              id={row.id}
              top={offsetsRef.current[index] ?? 0}
              follow={follow}
              highlighted={item.event.id === highlightedId}
              findCurrent={findCurrent}
              index={index}
              size={rows.length}
              onMeasure={onMeasure}
            >
              {item.record_class === "activity" ? (
                <div className="chat-activity">
                  {activityDetail || sourceFile ? (
                    <details>
                      <summary>
                        {activityFactLabel(item)} · {formatChatTime(item.event.occurred_at)}
                      </summary>
                      {activityDetail ? (
                        <pre className="chat-activity-detail">{activityDetail}</pre>
                      ) : null}
                      {sourceFile ? (
                        <button
                          type="button"
                          className="chat-activity-file"
                          onClick={() => {
                            void openAttachmentFile(item.event.id, sourceFile);
                          }}
                        >
                          {t("thread.openSourceFile")}
                        </button>
                      ) : null}
                    </details>
                  ) : (
                    <span>
                      {activityFactLabel(item)} · {formatChatTime(item.event.occurred_at)}
                    </span>
                  )}
                </div>
              ) : isQuestionCard(item) ? (
                <div
                  className="chat-question"
                  onContextMenu={(event) =>
                    openMessageMenu(event, shown, setMenu)
                  }
                >
                  <div className="chat-meta">
                    <strong>{t("thread.question")}</strong>
                    <span>{formatChatTime(item.event.occurred_at)}</span>
                    <span className="chat-actions">
                      <ChatCopyButton item={shown} />
                    </span>
                  </div>
                  <MessageBody
                    text={shown.body_text ?? ""}
                    attachments={item.attachments}
                    findQuery={findQuery}
                    findCurrent={findCurrent}
                    eventId={item.event.id}
                    onOpenFile={(file) => openAttachmentFile(item.event.id, file)}
                    onPreviewImage={(fileIndex) =>
                      openPreview(previewImageId(item.event.id, fileIndex))
                    }
                  />
                </div>
              ) : role === "system" && item.thread_facet !== "ticket" ? (
                <div
                  className="chat-system"
                  onContextMenu={(event) =>
                    openMessageMenu(event, shown, setMenu)
                  }
                >
                  <details>
                    <summary>
                      {messageSpeakerLabel(item)} ·{" "}
                      {formatChatTime(item.event.occurred_at)}
                      <ChatCopyButton item={shown} />
                    </summary>
                    <MessageBody
                      text={shown.body_text ?? ""}
                      attachments={item.attachments}
                      findQuery={findQuery}
                      findCurrent={findCurrent}
                      eventId={item.event.id}
                      onOpenFile={(file) => openAttachmentFile(item.event.id, file)}
                      onPreviewImage={(fileIndex) =>
                        openPreview(previewImageId(item.event.id, fileIndex))
                      }
                    />
                  </details>
                </div>
              ) : role === "system" ? (
                <div
                  className="chat-ticket"
                  onContextMenu={(event) =>
                    openMessageMenu(event, shown, setMenu)
                  }
                >
                  <div className="chat-meta">
                    <strong>{messageSpeakerLabel(item)}</strong>
                    <span>{formatChatTime(item.event.occurred_at)}</span>
                    <span className="chat-actions">
                      <ChatCopyButton item={shown} />
                    </span>
                  </div>
                  <MessageBody
                    text={shown.body_text ?? ""}
                    attachments={item.attachments}
                    findQuery={findQuery}
                    findCurrent={findCurrent}
                    eventId={item.event.id}
                    onOpenFile={(file) => openAttachmentFile(item.event.id, file)}
                    onPreviewImage={(fileIndex) =>
                      openPreview(previewImageId(item.event.id, fileIndex))
                    }
                  />
                </div>
              ) : (
                <ChatRow
                  item={shown}
                  role={role}
                  follow={follow}
                  channel={channel}
                  transcript={transcript}
                  canReply={agent ? false : canReply}
                  selected={selectedIds.includes(item.event.id)}
                  selecting={agent ? false : selecting}
                  onReply={onReply}
                  onForward={agent ? undefined : onForward}
                  onRetrySend={onRetrySend}
                  onToggleSelect={agent ? undefined : onToggleSelect}
                  onMenu={(event) => openMessageMenu(event, shown, setMenu)}
                  onPreviewImage={openPreview}
                  findQuery={findQuery}
                  findCurrent={findCurrent}
                />
              )}
            </WindowItem>
          );
        })}
      </ol>
    </div>
      {menu &&
      (formatMessageCopy(menu.item) ||
        (onForward && canForwardItem(menu.item)) ||
        canReply) ? (
        <ChatContextMenu
          x={menu.x}
          y={menu.y}
          item={menu.item}
          canReply={canReply}
          canForward={Boolean(onForward && canForwardItem(menu.item))}
          onCopy={() => {
            void writeClipboard(formatMessageCopy(menu.item));
            setMenu(null);
          }}
          onForward={() => {
            onForward?.(menu.item);
            setMenu(null);
          }}
          onReply={() => {
            onReply(menu.item);
            setMenu(null);
          }}
          onClose={() => setMenu(null)}
        />
      ) : null}
      {previewIndex >= 0 ? (
        <ImageLightbox
          images={previewImages}
          index={previewIndex}
          onClose={closePreview}
          onIndex={(next) => setPreviewId(previewImages[next]?.id ?? null)}
        />
      ) : null}
    </>
  );
  }),
);

function WindowItem({
  id,
  top,
  follow,
  highlighted,
  findCurrent = false,
  index,
  size,
  onMeasure,
  children,
}: {
  id: string;
  top: number;
  follow: boolean;
  highlighted: boolean;
  findCurrent?: boolean;
  index: number;
  size: number;
  onMeasure: (id: string, height: number) => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLLIElement>(null);

  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) {
      return;
    }
    const notify = () => onMeasure(id, node.getBoundingClientRect().height);
    notify();
    const observer = new ResizeObserver(notify);
    observer.observe(node);
    return () => observer.disconnect();
  }, [id, onMeasure]);

  return (
    <li
      ref={ref}
      className={`thread-window-item${follow ? " is-follow" : ""}${highlighted ? " is-context-evidence" : ""}${findCurrent ? " is-find-current" : ""}`}
      style={{ top: `${top}px` }}
      aria-setsize={size}
      aria-posinset={index + 1}
    >
      {children}
    </li>
  );
}

const ChatRow = memo(function ChatRow({
  item,
  role,
  follow,
  channel,
  transcript = "chat",
  canReply,
  selected,
  selecting,
  onReply,
  onForward,
  onRetrySend,
  onToggleSelect,
  onMenu,
  onPreviewImage,
  findQuery,
  findCurrent,
}: {
  item: InboxViewItem;
  role: MessageRole;
  follow: boolean;
  channel: string;
  transcript?: "chat" | "agent";
  canReply: boolean;
  selected: boolean;
  selecting: boolean;
  onReply: (item: InboxViewItem) => void;
  onForward?: (item: InboxViewItem) => void;
  onRetrySend?: (item: InboxViewItem) => void;
  onToggleSelect?: (id: string, range: boolean) => void;
  onMenu: (event: { preventDefault(): void; clientX: number; clientY: number }) => void;
  onPreviewImage: (id: string) => void;
  findQuery: string;
  findCurrent: boolean;
}) {
  const { t } = useLocale();
  const receipt = receiptCopy(item);
  const canSelect = Boolean(onToggleSelect && canForwardItem(item));
  const forwardedFrom = item.forwarded_from;
  const forwardedTo = item.forwarded_to;
  const sendState = item.send_state;
  return (
    <div
      className={`chat-row chat-row-${role} chat-row-${item.direction}${
        follow ? " is-follow" : ""
      }${selected ? " is-selected" : ""}${selecting ? " is-selecting" : ""}${
        sendState === "sending" ? " is-sending" : ""
      }${sendState === "failed" ? " is-send-failed" : ""}${
        transcript === "agent" ? " is-transcript" : ""
      }`}
      onContextMenu={onMenu}
    >
      {transcript === "agent" ? null : <ChatAvatar item={item} />}
      <div className="chat-main">
        <div className="chat-meta">
          {canSelect ? (
            <button
              type="button"
              className={`chat-check${selected ? " is-on" : ""}`}
              aria-label={t("thread.selectMessage")}
              aria-checked={selected}
              role="checkbox"
              onMouseDown={(event) => {
                if (event.button !== 0) {
                  return;
                }
                event.preventDefault();
                event.stopPropagation();
                onToggleSelect?.(item.event.id, event.shiftKey);
              }}
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
              }}
            />
          ) : null}
          <strong>{messageSpeakerLabel(item)}</strong>
          <span>{formatChatTime(item.event.occurred_at)}</span>
          {receipt ? (
            <span
              className={`chat-receipt is-${
                sendState === "failed"
                  ? "failed"
                  : sendState === "sending"
                    ? "sending"
                    : (item.receipt?.state ?? "sent")
              }`}
            >
              {receipt}
            </span>
          ) : null}
          {sendState === "failed" && onRetrySend ? (
            <button
              type="button"
              className="chat-action"
              title={t("composer.retrySend")}
              onClick={() => onRetrySend(item)}
            >
              {t("composer.retrySend")}
            </button>
          ) : null}
          <span className="chat-actions">
            <ChatCopyButton item={item} />
            {onForward && canForwardItem(item) ? (
              <button
                type="button"
                className="chat-action"
                title={t("thread.forwardTitle")}
                onClick={() => onForward(item)}
              >
                {t("thread.forward")}
              </button>
            ) : null}
            {canReply ? (
              <button type="button" className="chat-action" onClick={() => onReply(item)}>
                {t("thread.reply")}
              </button>
            ) : null}
          </span>
        </div>
        {forwardedFrom ? (
          <p className="chat-forwarded">
            <span className="kind-tag">
              {forwardedFrom.channel_label
                ? t("thread.forwardedFrom", {
                    channel: forwardedFrom.channel_label,
                  })
                : t("thread.forwarded")}
            </span>
          </p>
        ) : null}
        {forwardedTo ? (
          <p className="chat-forwarded">
            <span className="kind-tag">
              {forwardedTo.channel_label
                ? t("thread.forwardedTo", { channel: forwardedTo.channel_label })
                : t("thread.forwarded")}
            </span>
          </p>
        ) : null}
        <MessageBody
          text={item.body_text ?? ""}
          attachments={item.attachments}
          findQuery={findQuery}
          findCurrent={findCurrent}
          eventId={item.event.id}
          onOpenFile={(file) => openAttachmentFile(item.event.id, file)}
          onPreviewImage={(fileIndex) =>
            onPreviewImage(previewImageId(item.event.id, fileIndex))
          }
        />
      </div>
    </div>
  );
});

function ChatCopyButton({ item }: { item: InboxViewItem }) {
  const { t } = useLocale();
  const [copied, setCopied] = useState(false);
  const text = formatMessageCopy(item);
  if (!text) {
    return null;
  }
  return (
    <button
      type="button"
      className="chat-action"
      title={t("thread.copyTitle")}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        void writeClipboard(text).then((ok) => {
          if (!ok) {
            return;
          }
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1500);
        });
      }}
    >
      {copied ? t("thread.copied") : t("thread.copy")}
    </button>
  );
}

function openMessageMenu(
  event: { preventDefault(): void; clientX: number; clientY: number },
  item: InboxViewItem,
  setMenu: (menu: { x: number; y: number; item: InboxViewItem }) => void,
): void {
  if (window.getSelection()?.toString().trim()) {
    return;
  }
  event.preventDefault();
  setMenu({ x: event.clientX, y: event.clientY, item });
}

function ChatContextMenu({
  x,
  y,
  item,
  canReply,
  canForward,
  onCopy,
  onForward,
  onReply,
  onClose,
}: {
  x: number;
  y: number;
  item: InboxViewItem;
  canReply: boolean;
  canForward: boolean;
  onCopy: () => void;
  onForward: () => void;
  onReply: () => void;
  onClose: () => void;
}) {
  const { t } = useLocale();
  const ref = useRef<HTMLDivElement>(null);
  const canCopy = Boolean(formatMessageCopy(item));
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) {
      return;
    }
    const box = node.getBoundingClientRect();
    const left = Math.min(x, Math.max(8, window.innerWidth - box.width - 8));
    const top = Math.min(y, Math.max(8, window.innerHeight - box.height - 8));
    node.style.left = `${left}px`;
    node.style.top = `${top}px`;
  }, [x, y]);
  useLayoutEffect(() => {
    const onPointer = (event: PointerEvent) => {
      if (!ref.current?.contains(event.target as Node)) {
        onClose();
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [onClose]);
  return (
    <div ref={ref} className="chat-menu" role="menu" style={{ left: x, top: y }}>
      {canCopy ? (
        <button type="button" role="menuitem" onClick={onCopy}>
          {t("thread.copy")}
        </button>
      ) : null}
      {canForward ? (
        <button type="button" role="menuitem" onClick={onForward}>
          {t("thread.forward")}
        </button>
      ) : null}
      {canReply ? (
        <button type="button" role="menuitem" onClick={onReply}>
          {t("thread.reply")}
        </button>
      ) : null}
    </div>
  );
}

function ChatAvatar({
  item,
}: {
  item: Pick<InboxViewItem, "kind" | "actor_label" | "direction">;
}) {
  const role = messageRole(item);
  const mark = messageSpeakerMark(item);
  const kind =
    role === "assistant"
      ? "bot"
      : role === "system"
        ? "system"
        : item.direction === "outbound"
          ? "self"
          : "contact";
  return (
    <IdentityAvatar
      className={`chat-avatar chat-avatar-${role}`}
      seed={item.actor_label?.trim() || mark}
      label={mark}
      kind={kind}
    />
  );
}
