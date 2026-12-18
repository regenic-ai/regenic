import type { ContentPart, IngestRecord, JsonValue } from "./ingest";

export const SURFACE_MEDIA_TYPE = "application/vnd.regenic.surface+json";

export type ThreadFacet = "chat" | "agent" | "ticket";

export interface ForwardedFrom {
  thread_id: string;
  event_ids: string[];
  source: string;
  channel_label?: string;
}

export type ForwardedTo = ForwardedFrom;

export function normalizeUnitKind(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const id = value.trim();
  return id.length > 0 ? id : undefined;
}

export type ChannelId = string;
export type MessageKind = "user" | "assistant" | "system";
export type MessageDirection = "inbound" | "outbound";
export type ThreadActivity = "awaiting_user" | "working";

export interface MessageTurn {
  /** A native boundary. Absent when `index` only names the line. */
  state?: "open" | "ended";
  ok?: boolean;
  reason?: string;
  /** Host turn number. It identifies the line and does not by itself open or close the turn. */
  index?: number;
  /** This open marker was synthesized. It is not a native turn/start. */
  synthetic?: true;
}

/** Token counts an executor reports for one run. Absent fields were not reported. */
export interface RunUsage {
  uncached_input_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  output_tokens?: number;
}

const ATTRIBUTE_KEY = /^[a-z][a-z0-9_]{0,31}$/;
export const CONVERSATION_ATTRIBUTE_LIMIT = 8;
/** Most stable values one `enum` field may declare. */
export const CONVERSATION_FIELD_OPTION_LIMIT = 50;
const ATTRIBUTE_LIMIT = CONVERSATION_ATTRIBUTE_LIMIT;
const ATTRIBUTE_VALUE_LIMIT = 200;
export const CONVERSATION_ATTRIBUTE_VALUE_LIMIT = ATTRIBUTE_VALUE_LIMIT;

export function isConversationAttributeKey(value: unknown): value is string {
  return typeof value === "string" && ATTRIBUTE_KEY.test(value);
}

/** A small string bag a connector may attach to a conversation. Empty input clears it. */
export function conversationAttributes(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const attributes: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (Object.keys(attributes).length >= ATTRIBUTE_LIMIT) break;
    if (!ATTRIBUTE_KEY.test(key) || typeof raw !== "string") continue;
    const text = raw.trim().slice(0, ATTRIBUTE_VALUE_LIMIT);
    if (!text) continue;
    attributes[key] = text;
  }
  return Object.keys(attributes).length > 0 ? attributes : undefined;
}

/** `{}` clears the bag. A bag whose keys are all invalid is ignored. */
function storedConversationAttributes(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const attributes = conversationAttributes(value);
  if (attributes) return attributes;
  return Object.keys(value).length === 0 ? {} : undefined;
}

export function runUsage(value: unknown): RunUsage | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  const usage: RunUsage = {};
  const uncached = tokenCount(raw.uncached_input_tokens);
  const cacheRead = tokenCount(raw.cache_read_tokens);
  const cacheWrite = tokenCount(raw.cache_write_tokens);
  const output = tokenCount(raw.output_tokens);
  if (uncached !== undefined) usage.uncached_input_tokens = uncached;
  if (cacheRead !== undefined) usage.cache_read_tokens = cacheRead;
  if (cacheWrite !== undefined) usage.cache_write_tokens = cacheWrite;
  if (output !== undefined) usage.output_tokens = output;
  return Object.keys(usage).length > 0 ? usage : undefined;
}

function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 1_000_000_000
    ? value
    : undefined;
}

export const MESSAGE_PURPOSES = [
  "message",
  "status",
  "tool",
  "question",
  "unknown",
] as const;

export type MessagePurpose = (typeof MESSAGE_PURPOSES)[number];

export interface MessageSurface {
  channel: ChannelId;
  kind: MessageKind;
  direction: MessageDirection;
  conversation_label?: string;
  conversation_kind?: string;
  unit_kind?: string;
  actor_label?: string;
  activity?: ThreadActivity;
  thread_facet?: ThreadFacet;
  type?: string;
  turn?: MessageTurn;
  /** Prompt id copied from the source event. Absent when that event had none. */
  request_id?: string;
  /**
   * Question ids the host put on this interaction.
   * Absent when the host did not give one. Position is not an id.
   */
  question_ids?: string[];
  /**
   * Source event type. Kept when Regenic does not interpret that type.
   * Absent on records minted by the connector, such as a synthetic heartbeat.
   */
  native_type?: string;
  /**
   * How a consumer may treat this record. `unknown` is explicit.
   * It is not proof that the record is a chat message or a final output.
   */
  purpose?: MessagePurpose;
  /** Present, including `{}`, when this record replaces the conversation's string bag. */
  conversation_attributes?: Record<string, string>;
  forwarded_from?: ForwardedFrom;
  forwarded_to?: ForwardedTo;
}

export function channelRecord(input: {
  channel: ChannelId;
  kind: MessageKind;
  direction: MessageDirection;
  external_id: string;
  occurred_at: string;
  actor_id: string;
  actor_label?: string;
  activity?: ThreadActivity;
  turn?: MessageTurn;
  request_id?: string;
  question_ids?: string[];
  native_type?: string;
  purpose?: MessagePurpose;
  attrs?: Record<string, JsonValue>;
  conversation_attributes?: Record<string, string>;
  scope_id: string;
  scope_name?: string;
  conversation_kind?: string;
  unit_kind?: string;
  thread_facet?: ThreadFacet;
  type?: string;
  parent_external_id?: string;
  thread_id?: string;
  text?: string;
  media_type?: string;
  content?: ContentPart[];
  forwarded_from?: ForwardedFrom;
  forwarded_to?: ForwardedTo;
}): IngestRecord {
  const unitKind = normalizeUnitKind(input.unit_kind);
  const attributes = input.conversation_attributes !== undefined
    ? storedConversationAttributes(input.conversation_attributes)
    : undefined;
  const requestId = readRequestId(input.request_id);
  const questionIds = readQuestionIds(input.question_ids);
  const nativeType = readNativeType(input.native_type);
  const purpose = readPurpose(input.purpose);
  const surface: MessageSurface = {
    channel: input.channel,
    kind: input.kind,
    direction: input.direction,
    ...(input.scope_name ? { conversation_label: input.scope_name } : {}),
    ...(input.conversation_kind
      ? { conversation_kind: input.conversation_kind }
      : {}),
    ...(unitKind ? { unit_kind: unitKind } : {}),
    ...(input.actor_label ? { actor_label: input.actor_label } : {}),
    ...(input.activity ? { activity: input.activity } : {}),
    ...(input.turn ? { turn: input.turn } : {}),
    ...(requestId ? { request_id: requestId } : {}),
    ...(questionIds ? { question_ids: questionIds } : {}),
    ...(nativeType ? { native_type: nativeType } : {}),
    ...(purpose ? { purpose } : {}),
    ...(attributes !== undefined ? { conversation_attributes: attributes } : {}),
    ...(input.thread_facet ? { thread_facet: input.thread_facet } : {}),
    ...(input.type ? { type: input.type } : {}),
    ...(input.forwarded_from ? { forwarded_from: input.forwarded_from } : {}),
    ...(input.forwarded_to ? { forwarded_to: input.forwarded_to } : {}),
  };
  const body = input.content ?? [];
  const hasBody = body.some((part) => part.role === "body");
  const prefixed: ContentPart[] =
    hasBody || input.text === undefined
      ? body
      : [
          {
            role: "body" as const,
            media_type: input.media_type ?? "text/plain",
            text: input.text,
          },
          ...body,
        ];
  const content: ContentPart[] = [
    ...prefixed,
    {
      role: "metadata" as const,
      media_type: SURFACE_MEDIA_TYPE,
      text: JSON.stringify(surface),
    },
  ];
  return {
    operation: "create",
    source: input.channel,
    external_id: input.external_id,
    occurred_at: input.occurred_at,
    actor: {
      id: input.actor_id,
      ...(input.actor_label ? { display_name: input.actor_label } : {}),
    },
    scope: {
      id: input.scope_id,
      name: input.scope_name,
    },
    type: input.type ?? "message",
    ...(input.attrs && Object.keys(input.attrs).length > 0 ? { attrs: input.attrs } : {}),
    thread: input.thread_id ? { id: input.thread_id } : undefined,
    parent_external_id: input.parent_external_id,
    content,
    direction_tags: [input.direction],
  };
}

export function conversationId(
  source: string,
  externalId: string,
  fallbackId = externalId,
): string {
  const cut = externalId.indexOf(":out:");
  if (cut >= 0) {
    const target = externalId.slice(0, cut).trim();
    return `${source}:${target || fallbackId}`;
  }
  const colon = externalId.lastIndexOf(":");
  if (colon > 0) {
    return `${source}:${externalId.slice(0, colon)}`;
  }
  return `${source}:${externalId || fallbackId}`;
}

export function readForwardedFrom(value: unknown): ForwardedFrom | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const raw = value as ForwardedFrom;
  const threadId = typeof raw.thread_id === "string" ? raw.thread_id.trim() : "";
  const source = typeof raw.source === "string" ? raw.source.trim() : "";
  if (!threadId || !source || !Array.isArray(raw.event_ids)) {
    return undefined;
  }
  const eventIds = raw.event_ids
    .map((id) => (typeof id === "string" ? id.trim() : ""))
    .filter((id) => id.length > 0);
  if (eventIds.length === 0) {
    return undefined;
  }
  return { thread_id: threadId, event_ids: eventIds, source };
}

export const readForwardedTo = readForwardedFrom;

export function surfaceFromParts(
  parts: Array<{
    role?: string;
    media_type?: string;
    text?: string;
    bytes_base64?: string;
  }>,
): MessageSurface | undefined {
  for (const part of parts) {
    if (part.role !== "metadata" || part.media_type !== SURFACE_MEDIA_TYPE) {
      continue;
    }
    const raw =
      typeof part.text === "string"
        ? part.text
        : part.bytes_base64
          ? Buffer.from(part.bytes_base64, "base64").toString("utf8")
          : "";
    const parsed = parseSurface(raw);
    if (parsed) {
      return parsed;
    }
  }
  return undefined;
}

function parseSurface(raw: string): MessageSurface | undefined {
  try {
    const value = JSON.parse(raw) as MessageSurface;
    if (
      typeof value.channel === "string" &&
      value.channel.trim().length > 0 &&
      isKind(value.kind) &&
      isDirection(value.direction)
    ) {
      return readSurface(value);
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function readSurface(value: MessageSurface): MessageSurface {
  const conversationLabel = optionalLabel(value.conversation_label);
  const conversationKind = optionalLabel(value.conversation_kind);
  const unitKind = optionalLabel(value.unit_kind);
  const actorLabel = optionalLabel(value.actor_label);
  const activity = isActivity(value.activity) ? value.activity : undefined;
  const turn = readTurn(value.turn);
  const requestId = readRequestId(value.request_id);
  const questionIds = readQuestionIds(value.question_ids);
  const nativeType = readNativeType(value.native_type);
  const purpose = readPurpose(value.purpose);
  const attributes = Object.prototype.hasOwnProperty.call(value, "conversation_attributes")
    ? storedConversationAttributes(value.conversation_attributes)
    : undefined;
  const forwardedFrom = readForwardedFrom(value.forwarded_from);
  const forwardedTo = readForwardedTo(value.forwarded_to);
  return {
    channel: value.channel.trim(),
    kind: value.kind,
    direction: value.direction,
    ...(conversationLabel ? { conversation_label: conversationLabel } : {}),
    ...(conversationKind ? { conversation_kind: conversationKind } : {}),
    ...(unitKind ? { unit_kind: unitKind } : {}),
    ...(actorLabel ? { actor_label: actorLabel } : {}),
    ...(activity ? { activity } : {}),
    ...(requestId ? { request_id: requestId } : {}),
    ...(questionIds ? { question_ids: questionIds } : {}),
    ...(nativeType ? { native_type: nativeType } : {}),
    ...(purpose ? { purpose } : {}),
    ...(value.thread_facet ? { thread_facet: value.thread_facet } : {}),
    ...(typeof value.type === "string" && value.type.trim()
      ? { type: value.type.trim() }
      : {}),
    ...(turn ? { turn } : {}),
    ...(attributes !== undefined ? { conversation_attributes: attributes } : {}),
    ...(forwardedFrom ? { forwarded_from: forwardedFrom } : {}),
    ...(forwardedTo ? { forwarded_to: forwardedTo } : {}),
  };
}

function readNativeType(value: unknown): string | undefined {
  return typeof value === "string" && /^[\x21-\x7e]{1,128}$/.test(value) ? value : undefined;
}

function readPurpose(value: unknown): MessagePurpose | undefined {
  return MESSAGE_PURPOSES.some((purpose) => purpose === value)
    ? (value as MessagePurpose)
    : undefined;
}

function optionalLabel(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;
}

function isKind(value: unknown): value is MessageKind {
  return value === "user" || value === "assistant" || value === "system";
}

function isDirection(value: unknown): value is MessageDirection {
  return value === "inbound" || value === "outbound";
}

function isActivity(value: unknown): value is ThreadActivity {
  return value === "awaiting_user" || value === "working";
}

const REQUEST_ID = /^[\x21-\x7e]{1,128}$/;

function readRequestId(value: unknown): string | undefined {
  return typeof value === "string" && REQUEST_ID.test(value) ? value : undefined;
}

function readQuestionIds(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const ids: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !REQUEST_ID.test(item) || ids.includes(item)) continue;
    ids.push(item);
    if (ids.length >= 20) break;
  }
  return ids.length > 0 ? ids : undefined;
}

function readTurnIndex(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 1_000_000_000
    ? value
    : undefined;
}

function readTurn(value: unknown): MessageTurn | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const turn = value as MessageTurn;
  const index = readTurnIndex(turn.index);
  if (turn.state === "open") {
    return {
      state: "open",
      ...(index !== undefined ? { index } : {}),
      ...(turn.synthetic === true ? { synthetic: true } : {}),
    };
  }
  if (turn.state === "ended") {
    return {
      state: "ended",
      ok: turn.ok !== false,
      ...(typeof turn.reason === "string" && turn.reason.trim()
        ? { reason: turn.reason.trim() }
        : {}),
      ...(index !== undefined ? { index } : {}),
    };
  }
  if (index !== undefined) {
    return { index };
  }
  return undefined;
}
