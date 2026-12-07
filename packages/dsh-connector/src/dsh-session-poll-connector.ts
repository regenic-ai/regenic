import { createHash } from "node:crypto";
import {
  INGEST_SCHEMA_VERSION,
  channelRecord,
  runUsage,
  type ConnectorCursor,
  type IngestBatch,
  type IngestRecord,
  type MessageDirection,
  type MessageKind,
  type MessageTurn,
  type PollResult,
  type RunUsage,
  type SyncPollHint,
  type ThreadActivity,
} from "@regenic/connector-contract";
import { DshApiError, type DshHistoryEvent, type DshHistoryPage } from "./dsh-cli-client";
import type { DshSessionLiveHub } from "./dsh-session-live";

export const DSH_SOURCE = "dsh";
export const DSH_MAX_HISTORY_PAGES = 100;

export interface DshSurfaceEvent {
  type: "user/message" | "assistant/message";
  kind: MessageKind;
  direction: MessageDirection;
  seq: number;
  time: number;
  actor_id: string;
  activity?: ThreadActivity;
  turn?: MessageTurn;
  usage?: RunUsage;
  data: { content: Array<{ type: "text"; text: string }> };
}

export interface DshHistoryQuery {
  maxMessages?: number;
  beforeSeq?: number;
}

export interface DshSessionPollConnectorOptions {
  connector_id: string;
  org_id: string;
  session_id: string;
  page_size?: number;
  max_history_pages?: number;
  now?: () => string;
  live?: DshSessionLiveHub;
}

export interface DshSessionHistoryClient {
  sessionHistory(input: {
    sessionId: string;
    maxMessages?: number;
    beforeSeq?: number;
  }): Promise<DshHistoryPage>;
  sessionTokenUsage?(sessionId: string): Promise<RunUsage | undefined>;
}

export class DshSessionPollConnector {
  readonly source = DSH_SOURCE;
  lastSurfacePage: { events: DshSurfaceEvent[]; hasMore: boolean } = {
    events: [],
    hasMore: false,
  };
  private readonly pageSize: number;
  private readonly maxHistoryPages: number;
  private readonly now: () => string;
  /** Last session totals successfully read. The cursor carries the same baseline. */
  private usageBaseline: RunUsage | undefined;

  constructor(
    private readonly client: DshSessionHistoryClient,
    private readonly options: DshSessionPollConnectorOptions,
  ) {
    this.pageSize = options.page_size ?? 20;
    if (!Number.isInteger(this.pageSize) || this.pageSize < 1 || this.pageSize > 100) {
      throw new Error("DSH page_size must be an integer from 1 through 100");
    }
    this.maxHistoryPages = options.max_history_pages ?? DSH_MAX_HISTORY_PAGES;
    if (!Number.isInteger(this.maxHistoryPages) || this.maxHistoryPages < 1) {
      throw new Error("DSH max_history_pages must be a positive integer");
    }
    this.now = options.now ?? (() => new Date().toISOString());
  }

  async historyPage(query: DshHistoryQuery = {}): Promise<{
    events: DshSurfaceEvent[];
    hasMore: boolean;
  }> {
    const maxMessages = query.maxMessages ?? this.pageSize;
    assertPageLimit("maxMessages", maxMessages);
    if (query.beforeSeq !== undefined) {
      assertSeq("beforeSeq", query.beforeSeq);
    }
    const page = await this.client.sessionHistory({
      sessionId: this.options.session_id,
      maxMessages,
      beforeSeq: query.beforeSeq,
    });
    return {
      events: toSurfaceEvents(page.events),
      hasMore: page.hasMore,
    };
  }

  async poll(cursor: ConnectorCursor | null): Promise<PollResult> {
    const live = await this.pollLive(cursor);
    if (live) {
      return live;
    }
    const parsed = readCursor(cursor);
    this.rememberBaseline(parsed.baseline);
    const collected = await this.collectHistoryAfter(parsed.afterSeq, parsed.resumeBefore);
    if (!collected.reached) {
      const nextCursor = decorateCursor(
        formatResumeCursor(parsed.afterSeq, collected.resumeBefore),
        this.usageBaseline,
      );
      this.lastSurfacePage = { events: [], hasMore: true };
      return {
        ...this.toPollResult(cursor?.value, nextCursor, []),
        has_more: true,
        poll_hint: dshPollHint(nextCursor, true),
      };
    }
    const surface = toSurfaceEvents(collected.events).filter((event) => event.seq > parsed.afterSeq);
    const window = surface.slice(0, this.pageSize);
    const attached = await this.attachTokenUsage(window, this.usageBaseline);
    this.rememberBaseline(attached.baseline);
    const holdFromSeq = attached.holdFromSeq;
    const emit = holdFromSeq === undefined
      ? window
      : window.filter((event) => event.seq < holdFromSeq);
    // Prefer surface progress; if everything was invisible, still advance past
    // the raw history we walked so tip polls do not restart from seq -1.
    // A usage read that failed keeps the ended turn for the next poll.
    const collectedSeqs = collected.events
      .map((event) => event.seq)
      .filter((seq) => Number.isInteger(seq));
    const maxCollected =
      collectedSeqs.length > 0 ? Math.max(...collectedSeqs) : undefined;
    const rawNext = holdFromSeq !== undefined && emit.length === 0
      ? parsed.bare
      : emit.length > 0
        ? String(emit[emit.length - 1].seq)
        : maxCollected !== undefined
          ? String(maxCollected)
          : parsed.afterSeq >= 0
            ? String(parsed.afterSeq)
            : "-1";
    const nextCursor = decorateCursor(rawNext, this.usageBaseline);
    const moreHistory = surface.length > window.length || holdFromSeq !== undefined;
    this.lastSurfacePage = { events: emit, hasMore: moreHistory };
    return {
      ...this.toPollResult(cursor?.value, nextCursor, emit),
      ...(holdFromSeq !== undefined && emit.length === 0 ? { has_more: true } : {}),
      poll_hint: dshPollHint(nextCursor, moreHistory),
    };
  }

  private async collectHistoryAfter(
    afterSeq: number,
    resumeBefore: number | undefined,
  ): Promise<
    | { reached: true; events: DshHistoryEvent[] }
    | { reached: false; resumeBefore: number }
  > {
    const collected: DshHistoryEvent[] = [];
    let beforeSeq = resumeBefore;
    // One source page. The resume cursor carries the rest; Regenic asks again.
    const pageBudget = Math.min(1, this.maxHistoryPages);
    for (let hop = 0; hop < pageBudget; hop += 1) {
      const page = await this.client.sessionHistory({
        sessionId: this.options.session_id,
        maxMessages: this.pageSize,
        beforeSeq,
      });
      collected.push(...page.events);
      const seqs = page.events
        .map((event) => event.seq)
        .filter((seq) => Number.isInteger(seq));
      const minSeq = seqs.length > 0 ? Math.min(...seqs) : undefined;
      if (page.events.length === 0 || page.hasMore !== true) {
        return { reached: true, events: dedupeHistoryEvents(collected) };
      }
      if (minSeq !== undefined && minSeq <= afterSeq + 1) {
        return { reached: true, events: dedupeHistoryEvents(collected) };
      }
      if (minSeq === undefined) {
        throw new DshApiError("DSH history page has no valid seq", "internal");
      }
      if (beforeSeq !== undefined && minSeq >= beforeSeq) {
        throw new DshApiError("DSH history page did not move beforeSeq", "internal");
      }
      beforeSeq = minSeq;
    }
    if (beforeSeq === undefined) {
      throw new DshApiError("DSH history page has no valid seq", "internal");
    }
    return { reached: false, resumeBefore: beforeSeq };
  }

  private async pollLive(cursor: ConnectorCursor | null): Promise<PollResult | undefined> {
    const live = this.options.live;
    if (!live) return undefined;
    const buffered = live.peek(this.options.session_id);
    if (buffered.length === 0) return undefined;
    const parsed = readCursor(cursor);
    this.rememberBaseline(parsed.baseline);
    const surface = toSurfaceEvents(buffered).filter((event) => event.seq > parsed.afterSeq);
    if (surface.length === 0) {
      live.consume(this.options.session_id, new Set(buffered.map((event) => event.seq)));
      return undefined;
    }
    const attached = await this.attachTokenUsage(surface, this.usageBaseline);
    this.rememberBaseline(attached.baseline);
    const holdFromSeq = attached.holdFromSeq;
    const emit = holdFromSeq === undefined
      ? surface
      : surface.filter((event) => event.seq < holdFromSeq);
    const consumed = buffered.filter((event) =>
      holdFromSeq === undefined || event.seq < holdFromSeq);
    live.consume(this.options.session_id, new Set(consumed.map((event) => event.seq)));
    if (emit.length === 0) return undefined;
    this.lastSurfacePage = { events: emit, hasMore: false };
    const keepCursor = decorateCursor(cursor?.value, this.usageBaseline);
    return {
      ...this.toPollResult(keepCursor, keepCursor, emit, true),
      poll_hint: dshPollHint(keepCursor, false),
    };
  }

  private toPollResult(
    cursor: string | undefined,
    nextCursor: string | undefined,
    window: DshSurfaceEvent[],
    live = false,
  ): PollResult {
    const batch: IngestBatch = {
      schema_version: INGEST_SCHEMA_VERSION,
      connector_id: this.options.connector_id,
      org_id: this.options.org_id,
      delivery_id: live
        ? this.liveDeliveryId(window)
        : this.deliveryId(cursor, nextCursor),
      received_at: this.now(),
      next_cursor: nextCursor,
      records: window.map((event) => this.toRecord(event)),
    };
    return { batch, next_cursor: nextCursor };
  }

  private rememberBaseline(baseline: RunUsage | undefined): void {
    if (baseline) this.usageBaseline = baseline;
  }

  /**
   * Session projections are cumulative. The first successful read only stores
   * that total. A later ended turn gets the increase, and only the newest one
   * in this page. A failed read leaves that turn uncommitted when a baseline
   * already exists, so the next poll can still attach the increase.
   */
  private async attachTokenUsage(
    events: DshSurfaceEvent[],
    baseline: RunUsage | undefined,
  ): Promise<{ baseline?: RunUsage; holdFromSeq?: number }> {
    const ended = events.filter((event) => event.turn?.state === "ended" && !event.usage);
    if (ended.length === 0 || !this.client.sessionTokenUsage) return { baseline };
    let totals: RunUsage | undefined;
    try {
      totals = await this.client.sessionTokenUsage(this.options.session_id);
    } catch {
      if (!baseline) return { baseline };
      return { baseline, holdFromSeq: ended[ended.length - 1].seq };
    }
    if (!totals) return { baseline };
    const absolute = absoluteUsage(totals);
    if (baseline) {
      const delta = usageSince(baseline, absolute);
      if (delta) ended[ended.length - 1].usage = delta;
    }
    return { baseline: absolute };
  }

  private toRecord(event: DshSurfaceEvent): IngestRecord {
    return channelRecord({
      channel: this.source,
      kind: event.kind,
      direction: event.direction,
      external_id: `${this.options.session_id}:${event.seq}`,
      occurred_at: new Date(event.time).toISOString(),
      actor_id: event.actor_id,
      activity: event.activity,
      turn: event.turn,
      ...(event.usage ? { usage: event.usage } : {}),
      scope_id: this.options.session_id,
      type:
        event.activity === "working" || event.turn
          ? "thread_status"
          : "message",
      text: event.data.content.map((part) => part.text).join(""),
    });
  }

  private deliveryId(
    cursor: string | undefined,
    nextCursor: string | undefined,
  ): string {
    const pageIdentity = [
      this.options.session_id,
      cursor ?? "initial",
      nextCursor ?? "complete",
    ].join("\u0000");
    const hash = createHash("sha256").update(pageIdentity).digest("hex");
    return `dsh-history:${this.options.session_id}:${hash}`;
  }

  private liveDeliveryId(window: DshSurfaceEvent[]): string {
    const identity = window.map((event) => String(event.seq)).join(",");
    const hash = createHash("sha256").update(identity).digest("hex").slice(0, 16);
    return `dsh-live:${this.options.session_id}:${hash}`;
  }
}

function toSurfaceEvents(events: DshHistoryEvent[]): DshSurfaceEvent[] {
  const surface = events
    .flatMap((event) => toSurfaceEvent(event))
    .sort((left, right) => left.seq - right.seq);
  return appendWorkingMarker(events, surface);
}

function dedupeHistoryEvents(events: DshHistoryEvent[]): DshHistoryEvent[] {
  const seen = new Set<number>();
  const unique: DshHistoryEvent[] = [];
  for (const event of events) {
    if (!Number.isInteger(event.seq) || seen.has(event.seq)) {
      continue;
    }
    seen.add(event.seq);
    unique.push(event);
  }
  return unique;
}

function assertPageLimit(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1 || value > 100) {
    throw new DshApiError(`${name} must be an integer from 1 through 100`, "bad-request");
  }
}

function assertSeq(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new DshApiError(`${name} must be a non-negative integer`, "bad-request");
  }
}

export function toSurfaceEvent(event: DshHistoryEvent): DshSurfaceEvent[] {
  const classified = classifyDshHistoryEvent(event);
  if (!classified) {
    return [];
  }
  if (!Number.isInteger(event.seq) || event.seq < 0 || !Number.isFinite(event.time)) {
    throw new DshApiError(`DSH event seq or time is invalid: ${event.seq}`);
  }
  return [
    {
      type: classified.type,
      kind: classified.kind,
      direction: classified.direction,
      seq: event.seq,
      time: event.time,
      actor_id: classified.actor_id,
      activity: classified.activity,
      turn: classified.turn,
      ...(classified.usage ? { usage: classified.usage } : {}),
      data: { content: [{ type: "text", text: classified.text }] },
    },
  ];
}

/**
 * Mirror DeepSeek Harness conversation nodes:
 * `user/message` + source.kind=user → You;
 * other `user/message` sources (plugin inject) → Runtime;
 * `assistant/message` with a text block → DSH Agent.
 * `tool/call` `ask_user_question` → DSH Agent (the confirmation prompt).
 * Reasoning / other tool-call-only assistant steps are not a visible reply.
 */
export function classifyDshHistoryEvent(event: DshHistoryEvent): {
  type: "user/message" | "assistant/message";
  kind: MessageKind;
  direction: MessageDirection;
  actor_id: string;
  text: string;
  activity?: ThreadActivity;
  turn?: MessageTurn;
  usage?: RunUsage;
} | undefined {
  if (event.type === "user/message") {
    const text = extractTextBlocks(userMessageFromData(event.data));
    if (!text) {
      return undefined;
    }
    const sourceKind = sourceKindFrom(event.data);
    if (sourceKind && sourceKind !== "user") {
      return {
        type: "user/message",
        kind: "system",
        direction: "inbound",
        actor_id: sourceKind,
        text,
      };
    }
    return {
      type: "user/message",
      kind: "user",
      direction: "outbound",
      actor_id: sourceKind || "user",
      text,
    };
  }
  if (event.type === "assistant/message") {
    const text = extractTextBlocks(assistantMessageFromData(event.data));
    if (!text) {
      return undefined;
    }
    return {
      type: "assistant/message",
      kind: "assistant",
      direction: "inbound",
      actor_id: "assistant",
      text,
    };
  }
  if (event.type === "turn/start") {
    return {
      type: "assistant/message",
      kind: "system",
      direction: "inbound",
      actor_id: "assistant",
      text: "Still working.",
      activity: "working",
      turn: { state: "open" },
    };
  }
  if (event.type === "turn/end") {
    const reason = turnEndReasonKind(event.data);
    const usage = usageFromTurnEnd(event.data);
    return {
      type: "assistant/message",
      kind: "system",
      direction: "inbound",
      actor_id: "assistant",
      text: "",
      turn: {
        state: "ended",
        ok: reason === "completed" || reason === "max-tokens",
        ...(reason ? { reason } : {}),
      },
      ...(usage ? { usage } : {}),
    };
  }
  if (event.type === "tool/call") {
    const text = askUserQuestionText(event.data);
    if (!text) {
      return undefined;
    }
    return {
      type: "assistant/message",
      kind: "assistant",
      direction: "inbound",
      actor_id: "assistant",
      activity: "awaiting_user",
      text,
    };
  }
  return undefined;
}

function appendWorkingMarker(
  raw: DshHistoryEvent[],
  surface: DshSurfaceEvent[],
): DshSurfaceEvent[] {
  if (raw.length === 0) {
    return surface;
  }
  const latest = raw.reduce((left, right) => (left.seq > right.seq ? left : right));
  const latestVisible = surface[surface.length - 1];
  const boundary = lastTurnBoundary(raw);
  if (boundary?.type === "turn/end") {
    return surface;
  }
  if (boundary?.type === "turn/start") {
    if (!latestVisible) {
      return surface;
    }
    if (
      (latestVisible.activity === "working" || latestVisible.turn?.state === "open") &&
      latestVisible.seq >= latest.seq
    ) {
      return surface;
    }
    return [...surface, workingMarker(latest)];
  }
  if (!latestVisible) {
    return surface;
  }
  if (latestVisible.seq >= latest.seq) {
    return surface;
  }
  if (latestVisible.kind === "assistant" || latestVisible.activity === "awaiting_user") {
    return surface;
  }
  return [...surface, workingMarker(latest)];
}

function lastTurnBoundary(raw: DshHistoryEvent[]): DshHistoryEvent | undefined {
  let found: DshHistoryEvent | undefined;
  for (const event of raw) {
    if (event.type !== "turn/start" && event.type !== "turn/end") {
      continue;
    }
    if (!found || event.seq > found.seq) {
      found = event;
    }
  }
  return found;
}

function workingMarker(latest: DshHistoryEvent): DshSurfaceEvent {
  return {
    type: "assistant/message",
    kind: "system",
    direction: "inbound",
    seq: latest.seq,
    time: latest.time,
    actor_id: "assistant",
    activity: "working",
    turn: { state: "open" },
    data: { content: [{ type: "text", text: "Still working." }] },
  };
}

function usageFromTurnEnd(data: unknown): RunUsage | undefined {
  if (!isObject(data)) return undefined;
  return runUsage(data.usage) ?? (isObject(data.turn) ? runUsage(data.turn.usage) : undefined);
}

const USAGE_KEYS = [
  "uncached_input_tokens",
  "cache_read_tokens",
  "cache_write_tokens",
  "output_tokens",
] as const;
const USAGE_TAIL = /\+(\d{1,10}),(\d{1,10}),(\d{1,10}),(\d{1,10})$/;

function absoluteUsage(usage: RunUsage): RunUsage {
  return {
    uncached_input_tokens: usage.uncached_input_tokens ?? 0,
    cache_read_tokens: usage.cache_read_tokens ?? 0,
    cache_write_tokens: usage.cache_write_tokens ?? 0,
    output_tokens: usage.output_tokens ?? 0,
  };
}

/** Increase since the last session total. A reset reports the new total. */
function usageSince(baseline: RunUsage, next: RunUsage): RunUsage | undefined {
  const delta: RunUsage = {};
  for (const key of USAGE_KEYS) {
    const after = next[key] ?? 0;
    const before = baseline[key] ?? 0;
    const diff = after - before;
    if (diff > 0) delta[key] = diff;
    else if (diff < 0) delta[key] = after;
  }
  return runUsage(delta);
}

function encodeUsage(usage: RunUsage): string {
  return USAGE_KEYS.map((key) => String(usage[key] ?? 0)).join(",");
}

function decorateCursor(cursor: string | undefined, baseline: RunUsage | undefined): string | undefined {
  if (!cursor) return cursor;
  const bare = cursor.replace(USAGE_TAIL, "");
  if (!baseline) return bare;
  return `${bare}+${encodeUsage(baseline)}`;
}

function turnEndReasonKind(data: unknown): string | undefined {
  if (!isObject(data)) {
    return undefined;
  }
  if (isObject(data.reason) && typeof data.reason.kind === "string") {
    return data.reason.kind;
  }
  return typeof data.kind === "string" ? data.kind : undefined;
}

function readCursor(cursor: ConnectorCursor | null): {
  afterSeq: number;
  resumeBefore?: number;
  baseline?: RunUsage;
  bare?: string;
} {
  if (!cursor?.value) {
    return { afterSeq: -1 };
  }
  const tail = USAGE_TAIL.exec(cursor.value);
  const bare = tail ? cursor.value.slice(0, tail.index) : cursor.value;
  const baseline = tail ? usageFromCursor(tail) : undefined;
  const exact = /^(-1|\d+)$/.exec(bare);
  if (exact) {
    return { afterSeq: Number(exact[1]), baseline, bare };
  }
  const resume = /^(-1|\d+):(\d+)$/.exec(bare);
  if (resume) {
    return { afterSeq: Number(resume[1]), resumeBefore: Number(resume[2]), baseline, bare };
  }
  throw new DshApiError(`DSH cursor is invalid: ${cursor.value}`);
}

function usageFromCursor(match: RegExpExecArray): RunUsage {
  const numbers = [1, 2, 3, 4].map((index) => Number(match[index]));
  if (numbers.some((value) => !Number.isInteger(value) || value < 0 || value > 1_000_000_000)) {
    throw new DshApiError("DSH cursor usage is invalid", "internal");
  }
  return {
    uncached_input_tokens: numbers[0],
    cache_read_tokens: numbers[1],
    cache_write_tokens: numbers[2],
    output_tokens: numbers[3],
  };
}

function formatResumeCursor(afterSeq: number, resumeBefore: number): string {
  return `${afterSeq}:${resumeBefore}`;
}

export function dshPollHint(
  nextCursor: string | undefined,
  hasMore: boolean,
): SyncPollHint {
  const bare = nextCursor?.replace(USAGE_TAIL, "");
  if (!bare) {
    return { live_seeded: false, history_pending: false };
  }
  if (/^(-1|\d+):(\d+)$/.test(bare)) {
    return { live_seeded: false, history_pending: true };
  }
  return {
    live_seeded: true,
    history_pending: hasMore,
  };
}

function userMessageFromData(data: unknown): unknown {
  return data;
}

function assistantMessageFromData(data: unknown): unknown {
  return isObject(data) ? data.message : undefined;
}

function askUserQuestionText(data: unknown): string | undefined {
  if (!isObject(data) || data.name !== "ask_user_question") {
    return undefined;
  }
  let parsed: unknown = data.arguments;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return undefined;
    }
  }
  if (!isObject(parsed) || !Array.isArray(parsed.questions)) {
    return undefined;
  }
  const blocks = parsed.questions.flatMap((question) => formatAskUserQuestion(question));
  return blocks.length > 0 ? blocks.join("\n\n") : undefined;
}

function formatAskUserQuestion(question: unknown): string[] {
  if (!isObject(question)) {
    return [];
  }
  const prompt =
    (typeof question.question === "string" ? question.question.trim() : "")
    || (typeof question.header === "string" ? question.header.trim() : "");
  if (!prompt) {
    return [];
  }
  const options = Array.isArray(question.options) ? question.options : [];
  const lines = options.flatMap((option) => {
    if (!isObject(option) || typeof option.label !== "string" || option.label.trim().length === 0) {
      return [];
    }
    const description =
      typeof option.description === "string" && option.description.trim().length > 0
        ? ` — ${option.description.trim()}`
        : "";
    return [`- ${option.label.trim()}${description}`];
  });
  return [lines.length > 0 ? `${prompt}\n${lines.join("\n")}` : prompt];
}

function extractTextBlocks(message: unknown): string | undefined {
  if (!isObject(message) || !Array.isArray(message.content)) {
    return undefined;
  }
  const text = message.content
    .flatMap((block) =>
      isObject(block) && block.type === "text" && typeof block.text === "string"
        ? [block.text]
        : [],
    )
    .join("");
  return text.trim().length > 0 ? text : undefined;
}

function sourceKindFrom(data: unknown): string | undefined {
  if (
    isObject(data) &&
    isObject(data.source) &&
    typeof data.source.kind === "string" &&
    data.source.kind.trim().length > 0
  ) {
    return data.source.kind.trim();
  }
  return undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
