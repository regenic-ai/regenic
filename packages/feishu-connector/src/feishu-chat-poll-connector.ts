import { createHash } from "node:crypto";
import {
  INGEST_SCHEMA_VERSION,
  channelRecord,
  type ConnectorCursor,
  type ConnectorPollOptions,
  type ContentPart,
  type IngestBatch,
  type ConnectorTimingSample,
  type PollResult,
  type SyncPollHint,
} from "@regenic/connector-contract";
import {
  larkSlotForPoll,
  larkSlotWaitSnapshot,
  larkSubprocessSnapshot,
  runInLarkSlot,
  runWithHostAbort,
  type FeishuChatMode,
  type FeishuHistoryItem,
  type FeishuImClient,
  type FeishuListInput,
  type FeishuSortType,
} from "./feishu-cli-client";
import { rememberFeishuInbound } from "./feishu-attention";
import {
  loadFeishuMediaJobs,
  markFeishuMediaPulling,
  preserveFeishuPullingMarks,
  retainRequeuedMediaJobs,
  saveFeishuMediaJobs,
} from "./feishu-media-job-store";
import {
  FEISHU_SOURCE,
  collectFeishuUserIds,
  extractFeishuMedia,
  extractFeishuText,
  feishuConversationAttributes,
  feishuConversationKind,
  feishuCreateTimeMs,
  feishuCreateTimeToIso,
  feishuCreateTimeToStartSeconds,
  feishuMentionNames,
  isFeishuSelfSender,
  filenameForMedia,
  senderKind,
  sniffMediaType,
  type FeishuMediaRef,
} from "./feishu-message";

export const MAX_FEISHU_ATTACHMENT_BYTES = 8 * 1024 * 1024;
export const MAX_FEISHU_MEDIA_JOBS = 40;
export const MAX_FEISHU_MEDIA_ATTEMPTS = 5;
/** How many files one pass downloads. Only these show as syncing. */
export const MAX_FEISHU_MEDIA_JOBS_PER_POLL = 3;
export const FEISHU_MEDIA_PULLING_TTL_MS = 90_000;
/** How many end_time pages one scroll may follow to pass the boundary row. */
/** One older page. A second request only steps past the anchor row itself. */
const ANCHORED_HISTORY_HOPS = 2;

export interface FeishuMediaJob {
  message_id: string;
  key: string;
  kind: "image" | "file";
  filename?: string;
  media_type?: string;
  attempts: number;
  retry_after?: number;
  occurred_at: string;
  actor_id: string;
  actor_label?: string;
  sender_kind: "user" | "assistant";
  direction: "inbound" | "outbound";
  text?: string;
  type?: string;
  thread_id?: string;
  parent_external_id?: string;
  refs: FeishuMediaRef[];
  /** Set when a person asks to download again. Kept across a poll that started earlier. */
  requeued_at?: number;
  /** Set while this job's bytes are the ones being downloaded. */
  pulling_at?: number;
}

export interface FeishuCursorState {
  page_token?: string;
  start_time?: string;
  sort?: "asc" | "desc";
  head_time?: string;
  recent_seeded?: boolean;
  history_token?: string;
  /** Oldest create_time ms already consumed. Set when a page token stops moving. */
  history_before?: string;
  /** Last column bag published for this chat, as stable JSON. */
  columns?: string;
  /** Observed time of that bag. Reused when a later poll has no new message. */
  column_at?: string;
  /** @deprecated Migrated into durable store; never re-encoded into cursors. */
  media_jobs?: FeishuMediaJob[];
}

export interface FeishuChatPollConnectorOptions {
  connector_id: string;
  org_id: string;
  chat_id: string;
  chat_name?: string;
  chat_mode?: FeishuChatMode;
  page_size?: number;
  now?: () => string;
  self_user_id?: string;
}

function attachFeishuTiming(result: PollResult): PollResult {
  const timing: ConnectorTimingSample[] = [
    ...larkSlotWaitSnapshot().map((row) => timingSample("slot_wait", row)),
    ...larkSubprocessSnapshot().map((row) => timingSample("subprocess", row)),
  ];
  return timing.length > 0 ? { ...result, timing } : result;
}

function timingSample(
  series: ConnectorTimingSample["series"],
  row: { slot: string; count: number; sum_ms: number; max_ms: number; last_ms: number },
): ConnectorTimingSample {
  return {
    series,
    lane: row.slot,
    count: row.count,
    sum_ms: row.sum_ms,
    max_ms: row.max_ms,
    last_ms: row.last_ms,
  };
}

export class FeishuChatPollConnector {
  readonly source = FEISHU_SOURCE;
  private readonly pageSize: number;
  private readonly now: () => string;
  private chatName: string | undefined;
  private chatMode: FeishuChatMode | undefined;
  private mediaPollStarted = 0;

  constructor(
    private readonly client: FeishuImClient,
    private readonly options: FeishuChatPollConnectorOptions,
  ) {
    this.pageSize = options.page_size ?? 50;
    this.chatName = options.chat_name;
    this.chatMode = options.chat_mode;
    if (!Number.isInteger(this.pageSize) || this.pageSize < 1 || this.pageSize > 50) {
      throw new Error("Feishu page_size must be an integer from 1 through 50");
    }
    this.now = options.now ?? (() => new Date().toISOString());
  }

  describeChat(): {
    chat_id: string;
    name?: string;
    chat_mode?: FeishuChatMode;
  } {
    return {
      chat_id: this.options.chat_id,
      ...(this.chatName ? { name: this.chatName } : {}),
      ...(this.chatMode ? { chat_mode: this.chatMode } : {}),
    };
  }

  rememberChat(input: { name?: string; chat_mode?: FeishuChatMode }): void {
    if (input.name?.trim()) {
      this.chatName = input.name.trim();
    }
    if (input.chat_mode) {
      this.chatMode = input.chat_mode;
    }
  }

  /**
   * One chat read per minute.
   * A page with a new enough message stamps that message.
   * A page with no such message publishes the bag only when it differs from the cursor.
   */
  private async refreshConversationColumns(
    state: FeishuCursorState,
    records: IngestBatch["records"],
  ): Promise<PollResult["conversation_updates"]> {
    if (typeof this.client.getChat !== "function") {
      return undefined;
    }
    let chat;
    try {
      chat = await this.client.getChat(this.options.chat_id, { maxAgeMs: 60_000 });
    } catch {
      return undefined;
    }
    const attributes = feishuConversationAttributes(chat);
    if (!attributes) {
      return undefined;
    }
    const bag = stableAttributeBag(attributes);
    if (records.length > 0) {
      let index = 0;
      for (let cursor = 1; cursor < records.length; cursor += 1) {
        const candidate = records[cursor];
        const current = records[index];
        if (candidate && current && candidate.occurred_at >= current.occurred_at) {
          index = cursor;
        }
      }
      const newest = records[index];
      if (!newest) {
        return undefined;
      }
      records[index] = stampConversationAttributes(newest, attributes);
      const landed = !state.column_at || newest.occurred_at >= state.column_at;
      if (!landed) {
        return undefined;
      }
      state.column_at = newest.occurred_at;
      state.columns = bag;
      return undefined;
    }
    if (bag === state.columns) {
      return undefined;
    }
    const observed_at = state.column_at ?? this.now();
    state.columns = bag;
    state.column_at = observed_at;
    return [{
      thread_id: `${FEISHU_SOURCE}:${this.options.chat_id}`,
      attributes,
      observed_at,
    }];
  }

  private async selfUserId(): Promise<string | undefined> {
    const configured = this.options.self_user_id?.trim();
    if (configured) {
      return configured;
    }
    try {
      const id = await this.client.selfUserId?.();
      return id?.trim() || undefined;
    } catch {
      return undefined;
    }
  }

  async poll(
    cursor: ConnectorCursor | null,
    options?: ConnectorPollOptions,
  ): Promise<PollResult> {
    const run = () =>
      runInLarkSlot(larkSlotForPoll(options), () =>
        this.pollInSlot(cursor, options),
      );
    const result = options?.signal ? await runWithHostAbort(options.signal, run) : await run();
    return attachFeishuTiming(result);
  }

  private async pollInSlot(
    cursor: ConnectorCursor | null,
    options?: ConnectorPollOptions,
  ): Promise<PollResult> {
    this.mediaPollStarted = Date.now();
    const state = decodeFeishuCursor(cursor);
    const mediaJobs = this.hydrateMediaJobs(state);
    const mediaOnly = options?.media === true;
    const wantMedia = options?.media !== false;
    const nowMs = this.clockMs();
    if (mediaOnly) {
      return this.pollMediaOnly(state, mediaJobs, cursor, nowMs, options);
    }
    const anchor = feishuHistoryAnchor(options);
    const historyBound = anchor ? null : feishuStoredHistoryBound(state);
    const interactiveTip =
      !anchor && options?.latest === true && options?.older !== true;
    // A seeded watermark continues forward. Only a cursor with no live
    // position takes the newest page, so a downtime gap is not skipped.
    const newestPage = interactiveTip && !feishuLatestContinues(state);
    const request = anchor
      ? {
          chat_id: this.options.chat_id,
          page_size: this.pageSize,
          end_time: anchor.endTime,
          sort_type: "ByCreateTimeDesc" as const,
        }
      : historyBound
        ? {
            chat_id: this.options.chat_id,
            page_size: this.pageSize,
            end_time: historyBound.endTime,
            sort_type: "ByCreateTimeDesc" as const,
          }
      : newestPage
        ? {
            chat_id: this.options.chat_id,
            page_size: this.pageSize,
            sort_type: "ByCreateTimeDesc" as const,
          }
        : planFeishuHistoryRequest(
            this.options.chat_id,
            this.pageSize,
            state,
            { older: options?.older === true },
          );
    if (!request && !(wantMedia && hasDueMediaJobs(mediaJobs, nowMs))) {
      this.persistMediaJobs(mediaJobs);
      const conversationUpdates = await this.refreshConversationColumns(state, []);
      const nextCursor = encodeFeishuCursor(state);
      return {
        batch: {
          schema_version: INGEST_SCHEMA_VERSION,
          connector_id: this.options.connector_id,
          org_id: this.options.org_id,
          delivery_id: this.deliveryId(cursor?.value, nextCursor),
          received_at: this.now(),
          next_cursor: nextCursor,
          records: [],
        },
        next_cursor: nextCursor,
        has_more: false,
        media_pending: mediaJobs.length > 0,
        poll_hint: feishuPollHint(state),
        ...(conversationUpdates ? { conversation_updates: conversationUpdates } : {}),
      };
    }
    const page = anchor
      ? await this.walkAnchoredHistory(anchor, 8_000)
      : historyBound
        ? await this.walkAnchoredHistory(historyBound)
      : request
        ? await this.client.listMessages(
            interactiveTip ? { ...request, timeout_ms: 8_000 } : request,
          )
        : { items: [], has_more: false };
    // Name lookup can outlive the interactive poll budget and discard the page.
    const names = await this.resolveNames(page.items, {
      network: !interactiveTip && !anchor,
    });
    const selfId = await this.selfUserId();
    const records: IngestBatch["records"] = [];
    for (const item of page.items) {
      records.push(...this.toRecord(item, names, selfId));
    }
    for (const item of page.items) {
      if (item.deleted || !item.message_id || isFeishuSelfSender(item.sender?.id, selfId)) {
        continue;
      }
      rememberFeishuInbound(this.options.chat_id, item.message_id, item.create_time);
    }
    const jobs = this.enqueueFromItems(mediaJobs, page.items, names, selfId);
    const drained = wantMedia
      ? await this.drainMediaJobs(jobs, nowMs, mediaFloorMs(options?.before))
      : { records: [], jobs };
    records.push(...drained.records);
    const conversationUpdates = await this.refreshConversationColumns(state, records);
    this.persistMediaJobs(drained.jobs, wantMedia);
    const sort = request?.sort_type ?? "ByCreateTimeAsc";
    // History moves only when this call continued a desc page token.
    // A newest-page refresh must not replace that token with its own.
    // An anchored scroll does not write that token at all.
    const continuation =
      !anchor &&
      !historyBound &&
      sort === "ByCreateTimeDesc" &&
      Boolean(request?.page_token);
    const nextState = carryColumnCursor(
      anchor
        ? feishuCursorAfterAnchor(state, page.has_more)
        : historyBound
          ? nextHistoryBoundState(state, page)
          : retainHistoryBefore(state, nextFeishuCursor(state, page, sort, { continuation })),
      state,
    );
    const nextCursor = encodeFeishuCursor(nextState);
    const batch: IngestBatch = {
      schema_version: INGEST_SCHEMA_VERSION,
      connector_id: this.options.connector_id,
      org_id: this.options.org_id,
      delivery_id: this.deliveryId(cursor?.value, nextCursor, anchor?.before),
      received_at: this.now(),
      next_cursor: nextCursor,
      records,
    };
    return {
      batch,
      next_cursor: nextCursor,
      has_more: anchor || historyBound
        ? page.has_more
        : Boolean(request) &&
          feishuHistoryHasMore(state, page, sort, nextState, { continuation }),
      media_pending: drained.jobs.length > 0,
      ...(conversationUpdates ? { conversation_updates: conversationUpdates } : {}),
      poll_hint: anchor || historyBound
        ? {
            live_seeded: state.recent_seeded === true,
            history_pending: page.has_more,
          }
        : feishuPollHint(nextState),
    };
  }

  /** One scroll: messages strictly before the anchor. The stored walk stays put. */
  private async walkAnchoredHistory(
    anchor: FeishuHistoryAnchor,
    timeoutMs?: number,
  ): Promise<{ items: FeishuHistoryItem[]; has_more: boolean }> {
    const kept: FeishuHistoryItem[] = [];
    let token: string | undefined;
    let hasMore = false;
    for (let hop = 0; hop < ANCHORED_HISTORY_HOPS; hop += 1) {
      const page = await this.client.listMessages({
        chat_id: this.options.chat_id,
        page_size: this.pageSize,
        end_time: anchor.endTime,
        sort_type: "ByCreateTimeDesc",
        ...(timeoutMs ? { timeout_ms: timeoutMs } : {}),
        ...(token ? { page_token: token } : {}),
      });
      for (const item of page.items) {
        if (
          feishuItemBeforeAnchor(
            item,
            anchor.anchorMs,
            anchor.externalId,
            this.options.chat_id,
          )
        ) {
          kept.push(item);
        }
      }
      hasMore = page.has_more === true && Boolean(page.page_token);
      if (kept.length > 0 || !hasMore) {
        return { items: kept, has_more: hasMore };
      }
      token = page.page_token;
    }
    return { items: kept, has_more: true };
  }

  /** Drain queued attachment downloads without touching the text watermark. */
  private async pollMediaOnly(
    state: FeishuCursorState,
    mediaJobs: FeishuMediaJob[],
    cursor: ConnectorCursor | null,
    nowMs: number,
    options?: ConnectorPollOptions,
  ): Promise<PollResult> {
    if (!hasDueMediaJobs(mediaJobs, nowMs)) {
      this.persistMediaJobs(mediaJobs);
      const nextCursor = encodeFeishuCursor(state);
      return {
        batch: {
          schema_version: INGEST_SCHEMA_VERSION,
          connector_id: this.options.connector_id,
          org_id: this.options.org_id,
          delivery_id: this.deliveryId(cursor?.value, nextCursor),
          received_at: this.now(),
          next_cursor: nextCursor,
          records: [],
        },
        next_cursor: nextCursor,
        has_more: false,
        media_pending: mediaJobs.length > 0,
        poll_hint: feishuPollHint(state),
      };
    }
    const drained = await this.drainMediaJobs(
      mediaJobs,
      nowMs,
      mediaFloorMs(options?.before),
    );
    this.persistMediaJobs(drained.jobs, true);
    const nextCursor = encodeFeishuCursor(state);
    return {
      batch: {
        schema_version: INGEST_SCHEMA_VERSION,
        connector_id: this.options.connector_id,
        org_id: this.options.org_id,
        delivery_id: this.deliveryId(cursor?.value, nextCursor),
        received_at: this.now(),
        next_cursor: nextCursor,
        records: drained.records,
      },
      next_cursor: nextCursor,
      has_more: false,
      media_pending: drained.jobs.length > 0,
      poll_hint: feishuPollHint(state),
    };
  }

  private hydrateMediaJobs(state: FeishuCursorState): FeishuMediaJob[] {
    const stored = loadFeishuMediaJobs(
      this.options.connector_id,
      this.options.chat_id,
    );
    const legacy = state.media_jobs ?? [];
    delete state.media_jobs;
    if (legacy.length === 0) {
      return stored;
    }
    const byId = new Map(stored.map((job) => [job.message_id, job] as const));
    for (const job of legacy) {
      if (!byId.has(job.message_id)) {
        byId.set(job.message_id, job);
      }
    }
    return [...byId.values()];
  }

  private persistMediaJobs(jobs: FeishuMediaJob[], releasePulling = false): void {
    const extras = retainRequeuedMediaJobs(
      this.options.connector_id,
      this.options.chat_id,
      jobs,
      this.mediaPollStarted,
    );
    const merged = releasePulling
      ? jobs.map(clearPulling)
      : preserveFeishuPullingMarks(
          this.options.connector_id,
          this.options.chat_id,
          jobs,
        );
    saveFeishuMediaJobs(
      this.options.connector_id,
      this.options.chat_id,
      [...merged.map(clearRequeued), ...extras],
    );
  }

  private async resolveNames(
    items: FeishuHistoryItem[],
    options?: { network?: boolean },
  ): Promise<Map<string, string>> {
    const names = new Map<string, string>();
    for (const item of items) {
      for (const [id, name] of feishuMentionNames(item.mentions)) {
        names.set(id, name);
      }
    }
    if (options?.network === false || !this.client.resolveUserNames) {
      return names;
    }
    const ids = [
      ...new Set(
        items.flatMap((item) =>
          collectFeishuUserIds({
            sender_id: item.sender?.id,
            content: item.body?.content,
            mentions: item.mentions,
          }),
        ),
      ),
    ].filter((id) => !names.has(id));
    if (ids.length === 0) {
      return names;
    }
    const lookedUp = await this.client.resolveUserNames(ids);
    for (const [id, name] of lookedUp) {
      if (!names.has(id)) {
        names.set(id, name);
      }
    }
    return names;
  }

  private toRecord(
    item: FeishuHistoryItem,
    names: ReadonlyMap<string, string>,
    selfId?: string,
  ): IngestBatch["records"] {
    const snapshot = this.mediaSnapshot(item, names, selfId);
    if (!snapshot) {
      return [];
    }
    return [this.recordFromSnapshot(snapshot, pointerAttachments(snapshot.refs))];
  }

  private mediaSnapshot(
    item: FeishuHistoryItem,
    names: ReadonlyMap<string, string>,
    selfId?: string,
  ): Omit<FeishuMediaJob, "key" | "kind" | "filename" | "media_type" | "attempts" | "retry_after"> | undefined {
    if (item.deleted) {
      return undefined;
    }
    const kind = senderKind(item.sender?.sender_type);
    const actorId = item.sender?.id;
    const text = extractFeishuText(
      item.msg_type,
      item.body?.content,
      names,
      item.mentions,
    );
    const media = extractFeishuMedia(item.msg_type, item.body?.content);
    if (!kind || !actorId || (!text && media.length === 0)) {
      return undefined;
    }
    const chatId = this.options.chat_id;
    const rootId = emptyToUndefined(item.root_id);
    const parentId = emptyToUndefined(item.parent_id);
    const isThreadReply = Boolean(
      (rootId && rootId !== item.message_id) ||
        (parentId && parentId !== item.message_id),
    );
    return {
      message_id: item.message_id,
      occurred_at: feishuCreateTimeToIso(item.create_time, this.now()),
      actor_id: actorId,
      actor_label: this.actorLabel(item, kind, names),
      sender_kind: kind,
      direction: isFeishuSelfSender(actorId, selfId) ? "outbound" : "inbound",
      text,
      type: isThreadReply ? "thread_reply" : "message",
      parent_external_id:
        isThreadReply && (parentId || rootId)
          ? `${chatId}:${parentId ?? rootId}`
          : undefined,
      refs: media,
    };
  }

  private recordFromSnapshot(
    snapshot: Pick<
      FeishuMediaJob,
      | "message_id"
      | "occurred_at"
      | "actor_id"
      | "actor_label"
      | "sender_kind"
      | "direction"
      | "text"
      | "type"
      | "thread_id"
      | "parent_external_id"
    >,
    attachments: ContentPart[],
    operation: "create" | "revise" = "create",
  ): IngestBatch["records"][number] {
    return {
      ...channelRecord({
        channel: this.source,
        kind: snapshot.sender_kind,
        direction: snapshot.direction,
        external_id: `${this.options.chat_id}:${snapshot.message_id}`,
        occurred_at: snapshot.occurred_at,
        actor_id: snapshot.actor_id,
        actor_label: snapshot.actor_label,
        scope_id: this.options.chat_id,
        scope_name: this.chatName,
        conversation_kind: feishuConversationKind(this.chatMode),
        type: snapshot.type,
        parent_external_id: snapshot.parent_external_id,
        text: snapshot.text,
        content: attachments,
      }),
      operation,
    };
  }

  private async drainMediaJobs(
    jobs: FeishuMediaJob[],
    nowMs: number,
    floorMs?: number,
  ): Promise<{ records: IngestBatch["records"]; jobs: FeishuMediaJob[] }> {
    if (typeof this.client.downloadResource !== "function") {
      return { records: [], jobs };
    }
    const due = selectFeishuMediaPull(jobs, nowMs, floorMs);
    if (due.length === 0) {
      return { records: [], jobs };
    }
    markFeishuMediaPulling(
      this.options.connector_id,
      this.options.chat_id,
      new Set(due.map(mediaJobKey)),
      nowMs,
    );
    const downloaded = new Map<string, ContentPart>();
    const dueKeys = new Set(due.map(mediaJobKey));
    const nextJobs = jobs.filter((job) => !dueKeys.has(mediaJobKey(job)));
    for (const job of due) {
      const part = await this.downloadMediaJob(job);
      if (part) {
        downloaded.set(mediaJobKey(job), part);
        continue;
      }
      const attempts = job.attempts + 1;
      if (attempts >= MAX_FEISHU_MEDIA_ATTEMPTS) {
        continue;
      }
      nextJobs.push({
        ...job,
        attempts,
        retry_after: nowMs + mediaRetryBackoffMs(attempts),
      });
    }
    const records = this.recordsFromDownloads(downloaded, [...due, ...nextJobs]);
    return { records, jobs: nextJobs };
  }

  private async downloadMediaJob(job: FeishuMediaJob): Promise<ContentPart | undefined> {
    if (typeof this.client.downloadResource !== "function") {
      return undefined;
    }
    try {
      const file = await this.client.downloadResource({
        message_id: job.message_id,
        file_key: job.key,
        type: job.kind,
      });
      if (
        file.bytes.byteLength === 0 ||
        file.bytes.byteLength > MAX_FEISHU_ATTACHMENT_BYTES ||
        looksLikeJsonFile(file.bytes)
      ) {
        return undefined;
      }
      const filename =
        file.filename ??
        job.filename ??
        (job.kind === "image" ? "image.png" : "attachment");
      const mediaType = sniffMediaType(
        file.bytes,
        file.media_type ||
          job.media_type ||
          (job.kind === "image" ? "image/png" : "application/octet-stream"),
      );
      return {
        role: "attachment",
        media_type: mediaType,
        source_filename: filenameForMedia(filename, mediaType),
        external_locator: feishuMediaLocator(job.kind, job.key),
        bytes: file.bytes,
      };
    } catch {
      return undefined;
    }
  }

  private recordsFromDownloads(
    downloaded: Map<string, ContentPart>,
    jobs: FeishuMediaJob[],
  ): IngestBatch["records"] {
    if (downloaded.size === 0) {
      return [];
    }
    const byMessage = new Map<string, FeishuMediaJob>();
    for (const job of jobs) {
      if (!byMessage.has(job.message_id)) {
        byMessage.set(job.message_id, job);
      }
    }
    const records: IngestBatch["records"] = [];
    for (const job of byMessage.values()) {
      const attachments = job.refs.map((ref) => {
        const hit = downloaded.get(mediaJobKey({ message_id: job.message_id, key: ref.key }));
        return hit ?? pointerAttachment(ref);
      });
      if (!attachments.some((part) => part.bytes && part.bytes.byteLength > 0)) {
        continue;
      }
      records.push(this.recordFromSnapshot(job, attachments, "revise"));
    }
    return records;
  }

  private clockMs(): number {
    const parsed = Date.parse(this.now());
    return Number.isFinite(parsed) ? parsed : Date.now();
  }

  private enqueueFromItems(
    current: FeishuMediaJob[] | undefined,
    items: FeishuHistoryItem[],
    names: ReadonlyMap<string, string>,
    selfId?: string,
  ): FeishuMediaJob[] {
    const jobs = [...(current ?? [])];
    const seen = new Set(jobs.map(mediaJobKey));
    for (const item of items) {
      const snapshot = this.mediaSnapshot(item, names, selfId);
      if (!snapshot || snapshot.refs.length === 0) {
        continue;
      }
      for (const ref of snapshot.refs) {
        const key = mediaJobKey({ message_id: snapshot.message_id, key: ref.key });
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        jobs.push({
          ...snapshot,
          key: ref.key,
          kind: ref.kind,
          filename: ref.filename,
          media_type: ref.media_type,
          attempts: 0,
        });
      }
    }
    const pinned = jobs.filter((job) => job.requeued_at || job.pulling_at);
    const rest = jobs.filter((job) => !job.requeued_at && !job.pulling_at);
    rest.sort((left, right) => Date.parse(left.occurred_at) - Date.parse(right.occurred_at));
    const room = Math.max(0, MAX_FEISHU_MEDIA_JOBS - pinned.length);
    return [...rest.slice(-room), ...pinned].slice(-MAX_FEISHU_MEDIA_JOBS);
  }

  private actorLabel(
    item: FeishuHistoryItem,
    kind: "user" | "assistant",
    names: ReadonlyMap<string, string>,
  ): string | undefined {
    const actorId = item.sender?.id;
    const named =
      emptyToUndefined(item.sender?.name) ??
      (actorId ? names.get(actorId) : undefined);
    if (named) {
      return named;
    }
    if (kind === "assistant" && this.chatMode === "p2p") {
      return this.chatName;
    }
    return undefined;
  }

  private deliveryId(
    cursor: string | undefined,
    nextCursor: string | undefined,
    anchor?: string,
  ): string {
    const pageIdentity = [
      this.options.chat_id,
      cursor ?? "initial",
      nextCursor ?? "complete",
      ...(anchor ? [anchor] : []),
    ].join("\u0000");
    const hash = createHash("sha256").update(pageIdentity).digest("hex");
    return `feishu-history:${this.options.chat_id}:${hash}`;
  }
}

export function decodeFeishuCursor(cursor: ConnectorCursor | null): FeishuCursorState {
  if (!cursor?.value) {
    return {};
  }
  try {
    const parsed = JSON.parse(cursor.value) as unknown;
    if (isObject(parsed)) {
      const sort = parsed.sort === "desc" || parsed.sort === "asc" ? parsed.sort : undefined;
      const pageToken = stringValue(parsed.page_token);
      const historyToken =
        stringValue(parsed.history_token) ??
        (sort === "desc" ? pageToken : undefined);
      return {
        page_token: sort === "desc" ? undefined : pageToken,
        start_time:
          stringValue(parsed.start_time) ??
          (sort === "desc" && parsed.recent_seeded === true
            ? stringValue(parsed.head_time)
            : undefined),
        sort: sort === "desc" ? undefined : sort,
        head_time: stringValue(parsed.head_time),
        recent_seeded: parsed.recent_seeded === true,
        history_token: historyToken,
        history_before: stringValue(parsed.history_before),
        columns: stringValue(parsed.columns),
        column_at: stringValue(parsed.column_at),
        media_jobs: decodeMediaJobs(parsed.media_jobs),
      };
    }
  } catch {
    return { page_token: cursor.value };
  }
  return {};
}

export function encodeFeishuCursor(state: FeishuCursorState): string | undefined {
  if (
    !state.page_token &&
    !state.start_time &&
    state.sort !== "desc" &&
    !state.recent_seeded &&
    !state.head_time &&
    !state.history_token &&
    !state.history_before &&
    !state.columns &&
    !state.column_at
  ) {
    return undefined;
  }
  return JSON.stringify({
    ...(state.page_token ? { page_token: state.page_token } : {}),
    ...(state.start_time ? { start_time: state.start_time } : {}),
    ...(state.sort === "desc" ? { sort: "desc" } : {}),
    ...(state.head_time &&
    (state.sort === "desc" || state.head_time !== state.start_time)
      ? { head_time: state.head_time }
      : {}),
    ...(state.recent_seeded ? { recent_seeded: true } : {}),
    ...(state.history_token ? { history_token: state.history_token } : {}),
    ...(state.history_before ? { history_before: state.history_before } : {}),
    ...(state.columns ? { columns: state.columns } : {}),
    ...(state.column_at ? { column_at: state.column_at } : {}),
  });
}

function carryColumnCursor(
  next: FeishuCursorState,
  source: FeishuCursorState,
): FeishuCursorState {
  if (!source.columns && !source.column_at) {
    return next;
  }
  return {
    ...next,
    ...(source.columns ? { columns: source.columns } : {}),
    ...(source.column_at ? { column_at: source.column_at } : {}),
  };
}

function stableAttributeBag(attributes: Record<string, string>): string {
  return JSON.stringify(
    Object.fromEntries(
      Object.keys(attributes).sort().map((key) => [key, attributes[key]]),
    ),
  );
}

export function needsRecentSeed(state: FeishuCursorState): boolean {
  return !state.recent_seeded && state.sort !== "desc";
}

/** Latest poll pages forward from a seeded watermark instead of jumping to the tip. */
export function feishuLatestContinues(state: FeishuCursorState): boolean {
  return state.recent_seeded === true && Boolean(state.start_time || state.page_token);
}

export interface FeishuHistoryAnchor {
  before: string;
  anchorMs: number;
  endTime: string;
  externalId?: string;
}

/** Background walk whose page token stopped moving. The bound stays inside the connector cursor. */
export function feishuStoredHistoryBound(
  state: FeishuCursorState,
): FeishuHistoryAnchor | null {
  if (deferredHistoryToken(state)) {
    return null;
  }
  const before = state.history_before?.trim() ?? "";
  const anchorMs = Number(before);
  if (!before || !Number.isFinite(anchorMs) || anchorMs <= 0) {
    return null;
  }
  return {
    before,
    anchorMs,
    endTime: String(Math.floor(anchorMs / 1000)),
  };
}

function nextHistoryBoundState(
  state: FeishuCursorState,
  page: { items: FeishuHistoryItem[]; has_more: boolean },
): FeishuCursorState {
  if (!page.has_more) {
    return feishuCursorAfterAnchor(state, false);
  }
  const oldest = oldestCreateMs(page.items);
  const bound = Number(state.history_before);
  const nextBefore =
    oldest ??
    (Number.isFinite(bound) && bound > 1000 ? bound - 1000 : undefined);
  return {
    ...(state.page_token && state.sort !== "desc" ? { page_token: state.page_token } : {}),
    ...(state.start_time ? { start_time: state.start_time } : {}),
    ...(state.head_time && state.head_time !== state.start_time
      ? { head_time: state.head_time }
      : {}),
    ...(state.recent_seeded ? { recent_seeded: true } : {}),
    ...(state.sort === "asc" ? { sort: "asc" as const } : {}),
    ...(nextBefore !== undefined && nextBefore > 0
      ? { history_before: String(nextBefore) }
      : {}),
  };
}

function retainHistoryBefore(
  current: FeishuCursorState,
  next: FeishuCursorState,
): FeishuCursorState {
  if (!current.history_before || next.history_before) {
    return next;
  }
  if (deferredHistoryToken(next) || (!deferredHistoryToken(current) && current.history_before)) {
    return { ...next, history_before: current.history_before };
  }
  return next;
}

export function feishuHistoryAnchor(
  options?: { older?: boolean; before?: string; before_external_id?: string },
): FeishuHistoryAnchor | null {
  if (options?.older !== true) {
    return null;
  }
  const before = options.before?.trim();
  if (!before) {
    return null;
  }
  const anchorMs = Date.parse(before);
  const endTime = Number.isFinite(anchorMs) ? String(Math.floor(anchorMs / 1000)) : "";
  if (!endTime || anchorMs <= 0) {
    return null;
  }
  const externalId = options.before_external_id?.trim();
  return {
    before,
    anchorMs,
    endTime,
    ...(externalId ? { externalId } : {}),
  };
}

export function feishuItemBeforeAnchor(
  item: FeishuHistoryItem,
  anchorMs: number,
  boundaryExternalId: string | undefined,
  chatId: string,
): boolean {
  if (
    item.message_id &&
    boundaryExternalId &&
    `${chatId}:${item.message_id}` === boundaryExternalId
  ) {
    return false;
  }
  const ms = feishuCreateTimeMs(item.create_time);
  if (ms === undefined) {
    return false;
  }
  return ms < anchorMs;
}

/**
 * Anchored scroll does not advance the background page token.
 * The chat has no older messages when this page says so.
 */
export function feishuCursorAfterAnchor(
  state: FeishuCursorState,
  hasMore: boolean,
): FeishuCursorState {
  if (hasMore) {
    return state;
  }
  return {
    ...(state.page_token && state.sort !== "desc" ? { page_token: state.page_token } : {}),
    ...(state.start_time ? { start_time: state.start_time } : {}),
    ...(state.head_time && state.head_time !== state.start_time
      ? { head_time: state.head_time }
      : {}),
    ...(state.recent_seeded ? { recent_seeded: true } : {}),
    ...(state.sort === "asc" ? { sort: "asc" as const } : {}),
  };
}

export function planFeishuHistoryRequest(
  chatId: string,
  pageSize: number,
  state: FeishuCursorState,
  options: { older?: boolean } = {},
): FeishuListInput | null {
  if (needsRecentSeed(state)) {
    return {
      chat_id: chatId,
      page_size: pageSize,
      sort_type: "ByCreateTimeDesc",
    };
  }
  const historyToken = deferredHistoryToken(state);
  if (options.older === true) {
    const bound = feishuStoredHistoryBound(state);
    if (bound) {
      return {
        chat_id: chatId,
        page_size: pageSize,
        end_time: bound.endTime,
        sort_type: "ByCreateTimeDesc",
      };
    }
    if (!historyToken) {
      return null;
    }
    return {
      chat_id: chatId,
      page_size: pageSize,
      page_token: historyToken,
      sort_type: "ByCreateTimeDesc",
    };
  }
  if (state.sort === "desc") {
    return {
      chat_id: chatId,
      page_size: pageSize,
      page_token: state.page_token,
      sort_type: "ByCreateTimeDesc",
    };
  }
  // An ascending page_token belongs to this live walk. Reusing it as
  // descending history is rejected: sort_type cannot change mid-token.
  if (state.recent_seeded && !state.page_token) {
    const liveStart = laterTime(state.head_time, state.start_time);
    return {
      chat_id: chatId,
      page_size: pageSize,
      page_token: undefined,
      start_time: liveStart,
      sort_type: "ByCreateTimeAsc",
    };
  }
  return {
    chat_id: chatId,
    page_size: pageSize,
    page_token: state.page_token,
    start_time: state.start_time,
    sort_type: "ByCreateTimeAsc",
  };
}

export function deferredHistoryToken(state: FeishuCursorState): string | undefined {
  if (state.history_token) {
    return state.history_token;
  }
  // page_token is only a history cursor when this state is still a desc walk.
  // An asc token must stay on ByCreateTimeAsc.
  if (state.sort === "desc") {
    return state.page_token;
  }
  return undefined;
}

export function feishuHistoryHasMore(
  current: FeishuCursorState,
  page: { has_more: boolean },
  sort: FeishuSortType = "ByCreateTimeAsc",
  nextState?: FeishuCursorState,
  options: { continuation?: boolean } = {},
): boolean {
  // Source has_more on a newest descending page means older messages exist.
  // That fact is history_pending. This value is only "another page of this call".
  if (sort === "ByCreateTimeDesc" && !options.continuation) {
    return false;
  }
  return page.has_more;
}

export function nextFeishuCursor(
  current: FeishuCursorState,
  page: { items: FeishuHistoryItem[]; has_more: boolean; page_token?: string },
  sort: FeishuSortType = "ByCreateTimeAsc",
  options: { continuation?: boolean } = {},
): FeishuCursorState {
  const newest = newestStartTime(page.items);
  const head = laterTime(current.head_time, newest);
  if (needsRecentSeed(current) && sort === "ByCreateTimeDesc") {
    // The previous page_token belonged to another sort. Only the token from
    // this descending page can be sent back as ByCreateTimeDesc.
    if (page.has_more && page.page_token) {
      return {
        ...(head ? { start_time: head, head_time: head } : {}),
        history_token: page.page_token,
        recent_seeded: true,
      };
    }
    return head ? { start_time: head, recent_seeded: true } : { recent_seeded: true };
  }
  if (sort === "ByCreateTimeDesc") {
    const live = current.start_time ?? current.head_time ?? head;
    const existing = deferredHistoryToken(current);
    const oldest = oldestCreateMs(page.items);
    // A newest-page refresh includes a shallow page_token. Writing that
    // token restarts scroll-up at the latest page. Continue only when this
    // request already carried the history token. has_more false here means
    // the chat fits in the newest page, so the walk is finished.
    // A token that comes back unchanged is stuck; the next walk uses time.
    const repeated =
      options.continuation === true &&
      Boolean(existing) &&
      page.has_more &&
      page.page_token === existing;
    const unstick = repeated && oldest !== undefined;
    const history = unstick
      ? undefined
      : options.continuation
        ? page.has_more && page.page_token
          ? page.page_token
          : undefined
        : page.has_more
          ? existing
          : undefined;
    if (history || unstick) {
      return {
        ...(live ? { start_time: live } : {}),
        ...(current.head_time || head
          ? { head_time: laterTime(current.head_time, head) }
          : {}),
        ...(history ? { history_token: history } : {}),
        ...(unstick && oldest !== undefined
          ? { history_before: String(oldest) }
          : {}),
        recent_seeded: true,
      };
    }
    return live
      ? { start_time: live, recent_seeded: true }
      : { recent_seeded: true };
  }
  const lastStart = lastStartTime(page.items) ?? current.start_time;
  const history = deferredHistoryToken(current);
  if (page.has_more && page.page_token) {
    return {
      page_token: page.page_token,
      ...(lastStart ? { start_time: lastStart } : {}),
      recent_seeded: true,
      ...(head && head !== lastStart ? { head_time: head } : {}),
      ...(history ? { history_token: history } : {}),
    };
  }
  const liveStart = laterTime(lastStart, current.head_time);
  return {
    ...(liveStart ? { start_time: liveStart } : {}),
    recent_seeded: true,
    ...(history ? { history_token: history } : {}),
  };
}

export function feishuPollHint(state: FeishuCursorState): SyncPollHint {
  return {
    live_seeded: state.recent_seeded === true,
    history_pending: Boolean(deferredHistoryToken(state)),
  };
}

export function feishuMediaLocator(kind: "image" | "file", key: string): string {
  return `feishu:${kind}:${key}`;
}

export function mediaRetryBackoffMs(attempts: number): number {
  return Math.min(60_000, 1000 * 4 ** Math.max(0, attempts - 1));
}


function lastStartTime(items: FeishuHistoryItem[]): string | undefined {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const start = feishuCreateTimeToStartSeconds(items[index]?.create_time);
    if (start) {
      return start;
    }
  }
  return undefined;
}

function oldestCreateMs(items: FeishuHistoryItem[]): number | undefined {
  let oldest: number | undefined;
  for (const item of items) {
    const ms = feishuCreateTimeMs(item.create_time);
    if (ms === undefined) {
      continue;
    }
    if (oldest === undefined || ms < oldest) {
      oldest = ms;
    }
  }
  return oldest;
}

function newestStartTime(items: FeishuHistoryItem[]): string | undefined {
  let newest: string | undefined;
  for (const item of items) {
    newest = laterTime(newest, feishuCreateTimeToStartSeconds(item.create_time));
  }
  return newest;
}

export function laterTime(left?: string, right?: string): string | undefined {
  if (!left) {
    return right;
  }
  if (!right) {
    return left;
  }
  return Number(left) >= Number(right) ? left : right;
}

function emptyToUndefined(value: string | undefined): string | undefined {
  return value && value.trim().length > 0 ? value : undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

export function pointerAttachments(refs: readonly FeishuMediaRef[]): ContentPart[] {
  return refs.map((ref) => pointerAttachment(ref));
}

export function pointerAttachment(ref: FeishuMediaRef): ContentPart {
  return {
    role: "attachment",
    media_type:
      ref.media_type ??
      (ref.kind === "image" ? "image/png" : "application/octet-stream"),
    source_filename: ref.filename ?? (ref.kind === "image" ? "image.png" : "attachment"),
    external_locator: feishuMediaLocator(ref.kind, ref.key),
  };
}

function decodeMediaJobs(value: unknown): FeishuMediaJob[] | undefined {
  if (!Array.isArray(value) || value.length === 0) {
    return undefined;
  }
  const jobs = value.flatMap((item) => {
    if (!isObject(item)) {
      return [];
    }
    const messageId = stringValue(item.message_id);
    const key = stringValue(item.key);
    const kind = item.kind === "image" || item.kind === "file" ? item.kind : undefined;
    const actorId = stringValue(item.actor_id);
    const occurredAt = stringValue(item.occurred_at);
    const senderKind =
      item.sender_kind === "user" || item.sender_kind === "assistant"
        ? item.sender_kind
        : undefined;
    const direction =
      item.direction === "inbound" || item.direction === "outbound"
        ? item.direction
        : undefined;
    const refs = decodeMediaRefs(item.refs);
    if (!messageId || !key || !kind || !actorId || !occurredAt || !senderKind || !direction) {
      return [];
    }
    return [
      {
        message_id: messageId,
        key,
        kind,
        filename: stringValue(item.filename),
        media_type: stringValue(item.media_type),
        attempts: Number.isInteger(item.attempts) ? Number(item.attempts) : 0,
        retry_after:
          typeof item.retry_after === "number" && Number.isFinite(item.retry_after)
            ? item.retry_after
            : undefined,
        occurred_at: occurredAt,
        actor_id: actorId,
        actor_label: stringValue(item.actor_label),
        sender_kind: senderKind,
        direction,
        text: typeof item.text === "string" ? item.text : undefined,
        type: stringValue(item.type),
        thread_id: stringValue(item.thread_id),
        parent_external_id: stringValue(item.parent_external_id),
        refs: refs.length > 0 ? refs : [{ kind, key, filename: stringValue(item.filename) }],
      } satisfies FeishuMediaJob,
    ];
  });
  return jobs.length > 0 ? jobs : undefined;
}

function decodeMediaRefs(value: unknown): FeishuMediaRef[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((item) => {
    if (!isObject(item)) {
      return [];
    }
    const key = stringValue(item.key);
    const kind = item.kind === "image" || item.kind === "file" ? item.kind : undefined;
    if (!key || !kind) {
      return [];
    }
    return [
      {
        kind,
        key,
        filename: stringValue(item.filename),
        media_type: stringValue(item.media_type),
      },
    ];
  });
}

function hasDueMediaJobs(jobs: FeishuMediaJob[] | undefined, nowMs: number): boolean {
  return Boolean(jobs?.some((job) => isDueMediaJob(job, nowMs)));
}

function isDueMediaJob(job: FeishuMediaJob, nowMs: number): boolean {
  return job.attempts < MAX_FEISHU_MEDIA_ATTEMPTS && (job.retry_after ?? 0) <= nowMs;
}

function mediaFloorMs(before: string | undefined): number | undefined {
  if (!before) return undefined;
  const parsed = Date.parse(before);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * A person asking again goes first, and alone, so one click does not wake the backlog.
 * Otherwise the newest due jobs at or after the open window. Background passes no floor.
 */
export function selectFeishuMediaPull(
  jobs: readonly FeishuMediaJob[],
  nowMs: number,
  floorMs?: number,
): FeishuMediaJob[] {
  const due = jobs.filter((job) => isDueMediaJob(job, nowMs));
  const promoted = due
    .filter((job) => job.requeued_at)
    .sort((left, right) => (right.requeued_at ?? 0) - (left.requeued_at ?? 0));
  if (promoted.length > 0) {
    return promoted.slice(0, MAX_FEISHU_MEDIA_JOBS_PER_POLL);
  }
  const inWindow = floorMs === undefined
    ? due
    : due.filter((job) => {
        const at = Date.parse(job.occurred_at);
        return Number.isFinite(at) && at >= floorMs;
      });
  return inWindow
    .sort((left, right) => Date.parse(right.occurred_at) - Date.parse(left.occurred_at))
    .slice(0, MAX_FEISHU_MEDIA_JOBS_PER_POLL);
}

function stampConversationAttributes(
  record: IngestBatch["records"][number],
  attributes: Record<string, string>,
): IngestBatch["records"][number] {
  const parts = record.content;
  if (!parts) {
    return record;
  }
  let stamped = false;
  const content = parts.map((part) => {
    if (stamped || part.role !== "metadata" || typeof part.text !== "string") {
      return part;
    }
    try {
      const surface = JSON.parse(part.text) as Record<string, unknown>;
      if (!surface || typeof surface !== "object" || Array.isArray(surface)) {
        return part;
      }
      stamped = true;
      return {
        ...part,
        text: JSON.stringify({ ...surface, conversation_attributes: attributes }),
      };
    } catch {
      return part;
    }
  });
  return stamped ? { ...record, content } : record;
}

function clearRequeued(job: FeishuMediaJob): FeishuMediaJob {
  if (!job.requeued_at) return job;
  const next = { ...job };
  delete next.requeued_at;
  return next;
}

function clearPulling(job: FeishuMediaJob): FeishuMediaJob {
  if (!job.pulling_at) return job;
  const next = { ...job };
  delete next.pulling_at;
  return next;
}

function mediaJobKey(job: { message_id: string; key: string }): string {
  return `${job.message_id}:${job.key}`;
}

function looksLikeJsonFile(bytes: Uint8Array): boolean {
  let index = 0;
  while (
    index < bytes.length &&
    (bytes[index] === 0x09 ||
      bytes[index] === 0x0a ||
      bytes[index] === 0x0d ||
      bytes[index] === 0x20)
  ) {
    index += 1;
  }
  if (index >= bytes.length || (bytes[index] !== 0x7b && bytes[index] !== 0x5b)) {
    return false;
  }
  try {
    JSON.parse(Buffer.from(bytes).toString("utf8"));
    return true;
  } catch {
    return false;
  }
}
