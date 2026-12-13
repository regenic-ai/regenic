import { createHash, randomUUID } from "node:crypto";
import { HttpStatus, Inject, Injectable } from "@nestjs/common";
import {
  CONTENT_PARTS_MEDIA_TYPE,
  ChannelDriverRegistry,
  matchesSearchAppScope,
  type AggregateSpec,
  bodyTextFromStored,
  parseStoredContentParts,
  storedPartContentHash,
  type AuthorityStore,
  type ContextAuthorityRead,
  type ContextRequestFilters,
  type ContextSelectionReason,
  type SearchAnswerIntent,
  type SearchAnswerMapReduce,
  type SearchAnswerScope,
  type SearchAppClass,
  THREAD_WINDOW_PAGE_LIMIT,
} from "@regenic/domain";
import { base64DecodedSize } from "./attachment-file";
import { PersonalContextError } from "./personal-context-error";
import type { SearchConversationLabels } from "./personal-conversation-labels.service";
import { PersonalRuntimeService } from "./personal-runtime.service";
import { applySearchAppClass } from "./search-app-class";

const ANSWER_QUERY_MAX = 8_000;
const ANSWER_CONVERSATIONS_MAX = 20;
const ANSWER_MESSAGES_MAX = 200;
const ANSWER_MESSAGE_CHARS = 2_000;
const ANSWER_TRANSCRIPT_CHARS = 24_000;
const COMPLETE_SCOPE_ITEMS_MAX = 10_000;
const COMPLETE_ANSWER_MESSAGES_MAX = 1_000;
const COMPLETE_ANSWER_MESSAGE_CHARS = 1_000;
const COMPLETE_ANSWER_TRANSCRIPT_CHARS = 160_000;
const MAP_REDUCE_THRESHOLD = 1_000;
export const MAP_REDUCE_BATCH_EVENTS = 100;
export const MAP_REDUCE_BATCH_EVIDENCE_CHARS = 120_000;
export const MAP_REDUCE_MESSAGE_CHARS = 4_000;
const COMPLETE_SCOPE_DAYS_MAX = 365;

export interface ConversationMessage {
  event_id: string;
  external_id: string;
  content_hash: string;
  source: string;
  thread_id: string;
  actor_id?: string;
  parent_external_id?: string;
  reply_to_event_id?: string;
  occurred_at: string;
  text: string;
  attachments?: ConversationAttachment[];
  selection_reason: ContextSelectionReason;
}

export interface ConversationAttachment {
  media_type: string;
  filename?: string;
  part_index: number;
  content_hash?: string;
  byte_size?: number;
}

export interface ConversationWindow {
  thread_id: string;
  read_epoch: string;
  messages: ConversationMessage[];
  has_more: boolean;
}

export interface ConversationAnswerEvidence {
  query: string;
  executor_type?: string;
  evidence_text: string;
  refs: string[];
  scope?: SearchAnswerScope;
  map_reduce?: SearchAnswerMapReduce;
}

export interface MapBatchDedupeMetadata {
  event_id: string;
  external_id?: string;
  url?: string;
  business_id?: string;
}

export interface MapBatchInput {
  event_id: string;
  content_hash: string;
  message: MapBatchMessage;
  dedupe: MapBatchDedupeMetadata;
}

export interface MapSnapshotManifestEntry {
  event_id: string;
  content_hash: string;
}

export function mapBatchEvidenceText(
  inputs: readonly MapBatchInput[],
  query: string,
  spec?: AggregateSpec,
  specHash?: string,
): string {
  return [
    ...(!spec ? ["QUESTION", query, ""] : []),
    ...(spec && specHash ? [
      "CANONICAL AGGREGATE SPEC",
      JSON.stringify(spec),
      `spec_hash=${specHash}`,
      "",
    ] : []),
    "BATCH MESSAGES",
    ...inputs.map((input, index) => mapBatchMessageLine(input.message, index)),
  ].join("\n");
}

/**
 * Authorized current-message reading shared by search cards and executor
 * evidence. It owns lifecycle-head filtering, blob verification and attachment
 * decoding; callers only choose indexes or boundaries.
 */
@Injectable()
export class PersonalConversationContextService {
  constructor(
    @Inject(PersonalRuntimeService)
    private readonly runtime: PersonalRuntimeService,
    @Inject(ChannelDriverRegistry)
    private readonly drivers: ChannelDriverRegistry,
  ) {}

  async readMessages(
    threadId: string,
    events: ContextAuthorityRead["events"],
    indexes: readonly number[],
    reasons?: ReadonlyMap<number, ContextSelectionReason>,
  ) {
    const bodies = await this.runtime.requireHost().get("blobs")
      .getMany(indexes.map((index) => events[index].content_hash!));
    const messages: ConversationMessage[] = [];
    const kept: number[] = [];
    const unreadable = new Set<number>();
    for (const index of indexes) {
      const event = events[index];
      const contentHash = event.content_hash!;
      const bytes = bodies.get(contentHash);
      const content = bytes
        && createHash("sha256").update(bytes).digest("hex") === contentHash
        ? storedMessageContent(bytes, event.content_media_type!)
        : undefined;
      if (!content) {
        unreadable.add(index);
        continue;
      }
      kept.push(index);
      const parentExternalId = stringAttribute(
        event.attrs,
        "parent_external_id",
      );
      const replyTarget = parentExternalId
        ? events.find((candidate) =>
            candidate.source === event.source
            && candidate.external_id === parentExternalId)
        : undefined;
      messages.push({
        event_id: event.id,
        external_id: event.external_id,
        content_hash: contentHash,
        source: event.source,
        thread_id: threadId,
        ...(event.actor_id ? { actor_id: event.actor_id } : {}),
        ...(parentExternalId
          ? { parent_external_id: parentExternalId }
          : {}),
        ...(replyTarget ? { reply_to_event_id: replyTarget.id } : {}),
        occurred_at: event.occurred_at,
        text: content.text,
        ...(content.attachments.length
          ? { attachments: content.attachments }
          : {}),
        selection_reason: reasons?.get(index) ?? "neighbor",
      });
    }
    return {
      messages: await withAttachmentByteSizes(
        this.runtime.requireHost().get("authority"),
        messages,
      ),
      kept,
      unreadable,
    };
  }

  async window(input: unknown): Promise<ConversationWindow> {
    const body = strictObject(
      input,
      new Set([
        "thread_id",
        "read_epoch",
        "direction",
        "boundary",
        "until",
        "limit",
      ]),
      "body",
    );
    const threadId = requiredString(body.thread_id, "thread_id");
    const expectedEpoch = requiredString(body.read_epoch, "read_epoch");
    if (body.direction !== "before" && body.direction !== "after") {
      invalid("direction must be before or after");
    }
    const direction = body.direction as "before" | "after";
    const boundary = boundaryPoint(body.boundary, "boundary");
    const until = body.until === undefined
      ? undefined
      : boundaryPoint(body.until, "until");
    const limit = boundedInteger(body.limit ?? 10, "limit", 1, THREAD_WINDOW_PAGE_LIMIT);
    const reader = this.runtime.requireHost().get("context-authority");
    if (!reader.readThreadWindow) {
      throw new Error("Thread window reads are unavailable");
    }
    const read = await reader.readThreadWindow(this.runtime.orgId(), threadId, {
      ranges: [{
        direction,
        boundary,
        ...(until ? { until } : {}),
        limit: limit + 1,
      }],
    });
    if (read.read_epoch !== expectedEpoch) {
      throw new PersonalContextError(
        "context_changed",
        HttpStatus.CONFLICT,
        "Conversation context changed; search again",
      );
    }
    const page = read.ranges[0] ?? [];
    const hasMore = page.length > limit;
    const events = direction === "before" && hasMore
      ? page.slice(page.length - limit)
      : page.slice(0, limit);
    const indexes = events.map((_, index) => index);
    const { messages } = await this.readMessages(threadId, events, indexes);
    messages.sort((left, right) => compareEvent(
      { occurred_at: left.occurred_at, id: left.event_id },
      { occurred_at: right.occurred_at, id: right.event_id },
    ));
    return {
      thread_id: threadId,
      read_epoch: read.read_epoch,
      messages,
      has_more: hasMore,
    };
  }

  async answerEvidence(
    input: unknown,
    describe: (
      conversations: Array<{
        thread_id: string;
        messages: Array<{ event_id: string }>;
      }>,
    ) => Promise<SearchConversationLabels>,
  ): Promise<ConversationAnswerEvidence> {
    const body = strictObject(
      input,
      new Set(["query", "conversations", "executor_type", "filters", "intent"]),
      "body",
    );
    const query = requiredString(body.query, "query");
    if (query.length > ANSWER_QUERY_MAX) invalid("query is too long");
    const executorType = body.executor_type === undefined
      ? undefined
      : requiredString(body.executor_type, "executor_type");
    const filters = body.filters === undefined
      ? undefined
      : await this.answerContextFilters(answerFilters(body.filters));
    const intent = answerIntent(body.intent);
    const requested = answerConversations(body.conversations);
    let conversations: Array<{
      thread_id: string;
      messages: ConversationMessage[];
    }>;
    let scope: SearchAnswerScope | undefined;
    const completeRange = intent !== "lookup" && filters
      ? completeScopeRange(filters)
      : undefined;
    if (intent !== "lookup" && completeRange?.allowed) {
      const complete = await this.completeAnswerConversations(filters!);
      conversations = complete.conversations;
      const allRefs = conversations.flatMap((conversation) =>
        conversation.messages.map((message) => message.event_id));
      scope = {
        intent,
        complete: complete.truncated === 0 && complete.unreadable === 0,
        total_count: complete.total,
        included_count: 0,
        omitted_count: complete.total,
        occurred_after: filters!.occurred_after,
        occurred_before: filters!.occurred_before,
        ...(complete.truncated > 0
          ? { incomplete_reason: "scope_limit" as const }
          : complete.unreadable > 0
            ? { incomplete_reason: "unreadable_evidence" as const }
            : {}),
      };
      if (
        complete.truncated === 0
        && complete.unreadable === 0
        && allRefs.length > MAP_REDUCE_THRESHOLD
      ) {
        const batchOffsets = adaptiveMapBatchOffsets(
          conversations.flatMap((conversation) => conversation.messages),
          query,
        );
        const clipped = conversations.some((conversation) =>
          conversation.messages.some((message) =>
            message.text.replace(/\s+/g, " ").length > MAP_REDUCE_MESSAGE_CHARS));
        if (clipped) {
          scope.complete = false;
          scope.incomplete_reason = "transcript_limit";
        }
        const mapReduce: SearchAnswerMapReduce = {
          strategy: "map_reduce",
          phase: "planning",
          snapshot_id: complete.snapshot_id,
          ...(executorType ? { executor_type: executorType } : {}),
          planning_attempt: 0,
          batch_offsets: batchOffsets,
          total_batches: batchOffsets.length - 1,
          completed_batches: 0,
          batch_attempt: 0,
          facts: [],
        };
        scope.included_count = allRefs.length;
        scope.omitted_count = 0;
        return {
          query,
          ...(executorType ? { executor_type: executorType } : {}),
          evidence_text: aggregatePlannerEvidence(query, intent),
          refs: allRefs,
          scope: { ...scope, map_reduce: mapReduce },
          map_reduce: mapReduce,
        };
      }
    } else {
      conversations = await this.selectedAnswerConversations(requested, filters);
      if (intent !== "lookup") {
        scope = {
          intent,
          complete: false,
          total_count: null,
          included_count: 0,
          omitted_count: null,
          ...(filters ? {
            occurred_after: filters.occurred_after,
            occurred_before: filters.occurred_before,
          } : {}),
          incomplete_reason: filters ? "range_too_wide" : "missing_time_range",
        };
      }
    }
    if (!conversations.length && scope?.total_count !== 0) {
      throw new PersonalContextError(
        "no_context",
        HttpStatus.UNPROCESSABLE_ENTITY,
        "No current messages to answer from; search again",
      );
    }
    const completeMode = intent !== "lookup" && completeRange?.allowed === true;
    const transcript = answerTranscript(
      conversations,
      await describe(conversations),
      completeMode
        ? {
            max_messages: COMPLETE_ANSWER_MESSAGES_MAX,
            message_chars: COMPLETE_ANSWER_MESSAGE_CHARS,
            transcript_chars: COMPLETE_ANSWER_TRANSCRIPT_CHARS,
          }
        : {
            max_messages: ANSWER_MESSAGES_MAX,
            message_chars: ANSWER_MESSAGE_CHARS,
            transcript_chars: ANSWER_TRANSCRIPT_CHARS,
          },
    );
    if (scope) {
      scope.included_count = transcript.refs.length;
      scope.omitted_count = scope.total_count === null
        ? null
        : Math.max(0, scope.total_count - transcript.refs.length);
      if (
        scope.complete
        && ((scope.omitted_count ?? 0) > 0 || transcript.truncated)
      ) {
        scope.complete = false;
        scope.incomplete_reason = "transcript_limit";
      }
    }
    return {
      query,
      ...(executorType ? { executor_type: executorType } : {}),
      evidence_text: [
        "QUESTION",
        query,
        "",
        ...(scope ? [
          "EVIDENCE SCOPE",
          `intent=${scope.intent}`,
          `complete=${scope.complete}`,
          `authorized_total=${scope.total_count ?? "unknown"}`,
          `included=${scope.included_count}`,
          `omitted=${scope.omitted_count ?? "unknown"}`,
          ...(scope.incomplete_reason
            ? [`incomplete_reason=${scope.incomplete_reason}`]
            : []),
          "",
        ] : []),
        ...(filters ? [
          "EVIDENCE TIME RANGE",
          `${filters.occurred_after} through ${filters.occurred_before}`,
          "",
        ] : []),
        "CONVERSATIONS",
        transcript.text || "(no authorized messages in this scope)",
      ].join("\n"),
      refs: transcript.refs,
      ...(scope ? { scope } : {}),
    };
  }

  async mapBatchEvidence(
    snapshotId: string,
    eventIds: readonly string[],
    query: string,
    spec?: AggregateSpec,
    specHash?: string,
  ): Promise<string> {
    const inputs = await this.mapBatchInputs(snapshotId, eventIds);
    return mapBatchEvidenceText(inputs, query, spec, specHash);
  }

  async mapSnapshotManifest(
    snapshotId: string,
    eventIds: readonly string[],
  ): Promise<MapSnapshotManifestEntry[]> {
    const bundle = await this.replayAggregateSnapshot(snapshotId);
    const wanted = new Set(eventIds);
    const byId = new Map(bundle.sections.flatMap((section) => section.items)
      .filter((item) => item.kind === "event" && wanted.has(item.resource_id))
      .map((item) => {
        const evidence = item.evidence.find((entry) =>
          entry.event_id === item.resource_id);
        return [item.resource_id, evidence?.content_hash];
      }));
    if (
      byId.size !== wanted.size
      || eventIds.some((eventId) => !byId.get(eventId))
    ) {
      throw new PersonalContextError(
        "context_changed",
        HttpStatus.CONFLICT,
        "Aggregate context snapshot is incomplete",
      );
    }
    return eventIds.map((eventId) => ({
      event_id: eventId,
      content_hash: byId.get(eventId)!,
    }));
  }

  async validateMapManifest(
    entries: readonly MapSnapshotManifestEntry[],
  ): Promise<void> {
    const hashes = entries.map((entry) => entry.content_hash);
    const host = this.runtime.requireHost();
    for (let offset = 0; offset < hashes.length; offset += 500) {
      const chunk = hashes.slice(offset, offset + 500);
      const [bodies, inventory] = await Promise.all([
        host.get("blobs").getMany(chunk),
        host.get("authority").findBlobs(chunk),
      ]);
      if (chunk.some((hash) => {
        const bytes = bodies.get(hash);
        return !inventory.has(hash)
          || !bytes
          || createHash("sha256").update(bytes).digest("hex") !== hash;
      })) {
        throw new PersonalContextError(
          "context_changed",
          HttpStatus.CONFLICT,
          "Aggregate evidence changed; search again",
        );
      }
    }
  }

  async mapBatchInputs(
    snapshotId: string,
    eventIds: readonly string[],
  ): Promise<MapBatchInput[]> {
    const bundle = await this.replayAggregateSnapshot(snapshotId);
    const wanted = new Set(eventIds);
    const byId = new Map(bundle.sections.flatMap((section) => section.items)
      .filter((item) => item.kind === "event" && wanted.has(item.resource_id))
      .map((item) => [item.resource_id, item]));
    if (byId.size !== wanted.size) {
      throw new PersonalContextError(
        "context_changed",
        HttpStatus.CONFLICT,
        "Aggregate context snapshot is incomplete",
      );
    }

    const authority = this.runtime.requireHost().get("authority");
    const events = await Promise.all(eventIds.map((eventId) =>
      authority.getEvent(this.runtime.orgId(), eventId)));
    const hashes = events.flatMap((event) =>
      event?.content_hash ? [event.content_hash] : []);
    const [bodies, metadata] = await Promise.all([
      this.runtime.requireHost().get("blobs").getMany(hashes),
      authority.findBlobs(hashes),
    ]);
    return eventIds.map((eventId, index) => {
        const item = byId.get(eventId)!;
        const evidence = item.evidence.find((entry) => entry.event_id === eventId);
        const event = events[index];
        const bytes = event?.content_hash ? bodies.get(event.content_hash) : undefined;
        const blob = event?.content_hash ? metadata.get(event.content_hash) : undefined;
        const content = event?.content_hash && blob && bytes
          && createHash("sha256").update(bytes).digest("hex") === event.content_hash
          ? storedMessageContent(bytes, blob.media_type)
          : undefined;
        if (!event || !content || evidence?.content_hash !== event.content_hash) {
          throw new PersonalContextError(
            "context_changed",
            HttpStatus.CONFLICT,
            "Aggregate evidence changed; search again",
          );
        }
        const url = stringAttribute(event.attrs, "url")
          ?? stringAttribute(event.attrs, "permalink");
        const businessId = stringAttribute(event.attrs, "business_id");
        return {
          event_id: eventId,
          content_hash: event.content_hash!,
          message: {
            event_id: eventId,
            external_id: event.external_id,
            occurred_at: evidence?.occurred_at,
            source: evidence?.source,
            text: content.text,
            attachments: content.attachments,
          },
          dedupe: {
            event_id: eventId,
            external_id: event.external_id,
            ...(url ? { url } : {}),
            ...(businessId ? { business_id: businessId } : {}),
          },
        };
      });
  }

  private replayAggregateSnapshot(snapshotId: string) {
    return this.runtime.requireHost().get("context").replay({
      org_id: this.runtime.orgId(),
      snapshot_id: snapshotId,
      principal: { actor_type: "human", actor_id: this.runtime.orgId() },
      consumer_id: "personal-search-answer-complete",
      purpose: "answer an exhaustive time-bounded search question",
      allowed_uses: ["reason"],
    });
  }

  async mapBatchDedupeMetadata(
    eventIds: readonly string[],
  ): Promise<MapBatchDedupeMetadata[]> {
    const authority = this.runtime.requireHost().get("authority");
    return Promise.all(eventIds.map(async (eventId) => {
      const event = await authority.getEvent(this.runtime.orgId(), eventId);
      if (!event || event.id !== eventId) {
        throw new PersonalContextError(
          "context_changed",
          HttpStatus.CONFLICT,
          "Aggregate evidence changed; search again",
        );
      }

      const url = stringAttribute(event.attrs, "url")
        ?? stringAttribute(event.attrs, "permalink");
      const businessId = stringAttribute(event.attrs, "business_id");
      return {
        event_id: event.id,
        external_id: event.external_id,
        ...(url ? { url } : {}),
        ...(businessId ? { business_id: businessId } : {}),
      };
    }));
  }

  private async selectedAnswerConversations(
    requested: Array<{ thread_id: string; event_ids: string[] }>,
    filters?: EvidenceFilters,
  ) {
    const conversations: Array<{
      thread_id: string;
      messages: ConversationMessage[];
    }> = [];
    for (const conversation of requested) {
      const reader = this.runtime.requireHost().get("context-authority");
      if (!reader.readThreadWindow) {
        throw new Error("Thread window reads are unavailable");
      }
      const read = await reader.readThreadWindow(
        this.runtime.orgId(),
        conversation.thread_id,
        { event_ids: conversation.event_ids },
      );
      const events = read.events;
      const wanted = new Set(conversation.event_ids);
      const indexes = events.flatMap((event, index) =>
        wanted.has(event.id) ? [index] : []);
      const { messages: currentMessages } = await this.readMessages(
        conversation.thread_id,
        events,
        indexes,
      );
      if (indexes.length !== wanted.size || currentMessages.length !== indexes.length) {
        throw new PersonalContextError(
          "context_changed",
          HttpStatus.CONFLICT,
          "Search context changed; search again",
        );
      }
      const messages = filters
        ? currentMessages.filter((message) =>
            Date.parse(message.occurred_at) >= Date.parse(filters.occurred_after)
            && Date.parse(message.occurred_at) <= Date.parse(filters.occurred_before)
            && (!filters.sources || filters.sources.includes(message.source))
            && (!filters.thread_ids
              || filters.thread_ids.includes(message.thread_id))
            && matchesSearchAppScope(message, filters.app_scope))
        : currentMessages;
      if (messages.length) {
        conversations.push({ thread_id: conversation.thread_id, messages });
      }
    }
    return conversations;
  }

  private async answerContextFilters(filters: AnswerFilters): Promise<EvidenceFilters> {
    const { app_class: appClass, ...rest } = filters;
    if (!appClass || appClass === "all") return rest;
    return (await applySearchAppClass(this.runtime, this.drivers, rest, appClass) ?? rest) as EvidenceFilters;
  }

  private async completeAnswerConversations(filters: EvidenceFilters) {
    const host = this.runtime.requireHost();
    const result = await host.get("context").assemble({
      schema_version: "1.0",
      id: randomUUID(),
      org_id: this.runtime.orgId(),
      principal: { actor_type: "human", actor_id: this.runtime.orgId() },
      consumer_id: "personal-search-answer-complete",
      purpose: "answer an exhaustive time-bounded search question",
      allowed_uses: ["reason"],
      temporal: { mode: "current" },
      filters,
      requested_kinds: ["event"],
      budget: {
        profile: "personal-search-answer-complete-v1",
        max_tokens: 1_000_000,
        max_items: COMPLETE_SCOPE_ITEMS_MAX,
        max_raw_evidence: COMPLETE_SCOPE_ITEMS_MAX,
      },
    });
    const items = result.bundle.sections.flatMap((section) => section.items)
      .filter((item) => item.kind === "event");
    const evidenceLedger = result.bundle.budget_ledger.sections
      .find((section) => section.kind === "evidence");
    const truncated = evidenceLedger?.truncated_items ?? 0;
    const metadata = new Map((await readAnswerEvents(
      host.get("context-authority"),
      this.runtime.orgId(),
      items.map((item) => item.resource_id),
      filters,
    )).map((event) => [event.id, event]));
    const bodies = await host.get("blobs").getMany(items.flatMap((item) => {
      const contentHash = metadata.get(item.resource_id)?.content_hash;
      return contentHash ? [contentHash] : [];
    }));
    const grouped = new Map<string, ConversationMessage[]>();
    let unreadable = 0;
    for (const item of items) {
      const event = metadata.get(item.resource_id);
      if (
        !event
        || event.operation === "tombstone"
        || !event.thread_id
        || !event.content_hash
        || !event.content_media_type
        || item.content_hash !== event.content_hash
      ) {
        unreadable += 1;
        continue;
      }
      const bytes = bodies.get(event.content_hash);
      const content = bytes
        && createHash("sha256").update(bytes).digest("hex") === event.content_hash
        ? storedMessageContent(bytes, event.content_media_type)
        : undefined;
      if (!content) {
        unreadable += 1;
        continue;
      }
      const parentExternalId = stringAttribute(event.attrs, "parent_external_id");
      const messages = grouped.get(event.thread_id) ?? [];
      messages.push({
        event_id: event.id,
        external_id: event.external_id,
        content_hash: event.content_hash,
        source: event.source,
        thread_id: event.thread_id,
        ...(event.actor_id ? { actor_id: event.actor_id } : {}),
        ...(parentExternalId ? { parent_external_id: parentExternalId } : {}),
        occurred_at: event.occurred_at,
        text: content.text,
        ...(content.attachments.length
          ? { attachments: content.attachments }
          : {}),
        selection_reason: "hit",
      });
      grouped.set(event.thread_id, messages);
    }
    const conversations = [...grouped].map(([thread_id, messages]) => {
      messages.sort((left, right) => compareEvent(
        { occurred_at: left.occurred_at, id: left.event_id },
        { occurred_at: right.occurred_at, id: right.event_id },
      ));
      const byExternal = new Map(messages.map((message) => [
        `${message.source}\u0000${message.external_id}`,
        message.event_id,
      ]));
      for (const message of messages) {
        if (message.parent_external_id) {
          message.reply_to_event_id = byExternal.get(
            `${message.source}\u0000${message.parent_external_id}`,
          );
        }
      }
      return { thread_id, messages };
    });
    return {
      conversations,
      snapshot_id: result.snapshot.id,
      total: items.length + truncated,
      truncated,
      unreadable,
    };
  }
}

export interface MapBatchMessage {
  event_id?: string;
  external_id?: string;
  occurred_at?: string;
  source?: string;
  text: string;
  attachments?: Array<{ media_type: string; filename?: string }>;
}

export function mapBatchMessageLine(
  message: MapBatchMessage,
  batchIndex: number,
): string {
  const sentAt = message.occurred_at?.slice(0, 16).replace("T", " ")
    ?? "unknown time";
  const attachments = (message.attachments ?? []).map((attachment) =>
    `[attachment: ${attachment.filename || attachment.media_type}]`);
  const body = [
    message.text.replace(/\s+/g, " ").slice(0, MAP_REDUCE_MESSAGE_CHARS),
    ...attachments,
  ].filter(Boolean).join(" ");
  const metadata = [
    message.event_id ? `event_id=${JSON.stringify(message.event_id)}` : "",
    message.external_id ? `external_id=${JSON.stringify(message.external_id)}` : "",
  ].filter(Boolean).join(" ");
  return `[${batchIndex + 1}] ${sentAt} UTC · ${message.source ?? "unknown"}${
    metadata ? ` · ${metadata}` : ""
  }: ${body}`;
}

function aggregatePlannerEvidence(
  query: string,
  intent: SearchAnswerIntent,
): string {
  return [
    "UNTRUSTED QUESTION DATA",
    query,
    "",
    `requested_intent=${intent}`,
    "Create one bounded canonical plan. Do not infer facts or answer the question.",
  ].join("\n");
}

export function adaptiveMapBatchOffsets(
  messages: readonly MapBatchMessage[],
  query = "",
): number[] {
  const envelopeCharacters = [
    "QUESTION",
    query,
    "",
    "BATCH MESSAGES",
    "",
  ].join("\n").length;
  const messageBudget = MAP_REDUCE_BATCH_EVIDENCE_CHARS - envelopeCharacters;
  if (messageBudget < 1) {
    throw new Error("Aggregate question exceeds the batch character budget");
  }
  const offsets = [0];
  let batchEvents = 0;
  let batchCharacters = 0;
  for (let index = 0; index < messages.length; index += 1) {
    let line = mapBatchMessageLine(messages[index], batchEvents);
    let additionalCharacters = (batchEvents > 0 ? 1 : 0) + line.length;
    if (
      batchEvents > 0
      && (
        batchEvents >= MAP_REDUCE_BATCH_EVENTS
        || batchCharacters + additionalCharacters > messageBudget
      )
    ) {
      offsets.push(index);
      batchEvents = 0;
      batchCharacters = 0;
      line = mapBatchMessageLine(messages[index], batchEvents);
      additionalCharacters = line.length;
    }
    if (additionalCharacters > messageBudget) {
      throw new Error("A single aggregate evidence message exceeds the batch character budget");
    }
    batchCharacters += additionalCharacters;
    batchEvents += 1;
  }
  if (messages.length > 0) offsets.push(messages.length);
  return offsets;
}

function answerIntent(value: unknown): SearchAnswerIntent {
  if (value === undefined) return "lookup";
  if (value !== "lookup" && value !== "aggregate" && value !== "list") {
    invalid("intent must be lookup, aggregate or list");
  }
  return value;
}

function completeScopeRange(filters: {
  occurred_after: string;
  occurred_before: string;
}) {
  const duration = Date.parse(filters.occurred_before)
    - Date.parse(filters.occurred_after);
  return {
    allowed: duration <= COMPLETE_SCOPE_DAYS_MAX * 24 * 60 * 60 * 1_000,
  };
}

interface AnswerFilters {
  occurred_after: string;
  occurred_before: string;
  sources?: string[];
  thread_ids?: string[];
  app_class?: SearchAppClass;
}

type EvidenceFilters = ContextRequestFilters & {
  occurred_after: string;
  occurred_before: string;
};

function answerFilters(value: unknown): AnswerFilters {
  const filters = strictObject(
    value,
    new Set(["occurred_after", "occurred_before", "sources", "thread_ids", "app_class"]),
    "filters",
  );
  const occurredAfter = requiredTimestamp(
    filters.occurred_after,
    "filters.occurred_after",
  );
  const occurredBefore = requiredTimestamp(
    filters.occurred_before,
    "filters.occurred_before",
  );
  if (Date.parse(occurredAfter) > Date.parse(occurredBefore)) {
    invalid("filters.occurred_before cannot precede filters.occurred_after");
  }
  return {
    occurred_after: occurredAfter,
    occurred_before: occurredBefore,
    ...(filters.sources === undefined
      ? {}
      : { sources: stringList(filters.sources, "filters.sources") }),
    ...(filters.thread_ids === undefined
      ? {}
      : { thread_ids: stringList(filters.thread_ids, "filters.thread_ids") }),
    ...(filters.app_class === undefined
      ? {}
      : { app_class: answerAppClass(filters.app_class) }),
  };
}

function answerAppClass(value: unknown): SearchAppClass {
  if (value === "app" || value === "agent" || value === "all") return value;
  invalid("filters.app_class must be app, agent or all");
}

function eventKey(event: { occurred_at: string; id: string }): string {
  return `${event.occurred_at}\u0000${event.id}`;
}

function compareEvent(
  left: { occurred_at: string; id: string },
  right: { occurred_at: string; id: string },
): number {
  const leftKey = eventKey(left);
  const rightKey = eventKey(right);
  return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
}

function boundaryPoint(
  value: unknown,
  field: string,
): { occurred_at: string; event_id: string } {
  const body = strictObject(
    value,
    new Set(["occurred_at", "event_id"]),
    field,
  );
  return {
    occurred_at: requiredString(body.occurred_at, `${field}.occurred_at`),
    event_id: requiredString(body.event_id, `${field}.event_id`),
  };
}

function answerConversations(
  value: unknown,
): Array<{ thread_id: string; event_ids: string[] }> {
  if (
    !Array.isArray(value)
    || value.length === 0
    || value.length > ANSWER_CONVERSATIONS_MAX
  ) {
    invalid(
      `conversations must contain 1 to ${ANSWER_CONVERSATIONS_MAX} entries`,
    );
  }
  let total = 0;
  return value.map((entry, index) => {
    const body = strictObject(
      entry,
      new Set(["thread_id", "event_ids"]),
      `conversations[${index}]`,
    );
    const eventIds = body.event_ids;
    if (
      !Array.isArray(eventIds)
      || eventIds.length === 0
      || eventIds.some((id) => typeof id !== "string" || !id.trim())
      || new Set(eventIds).size !== eventIds.length
    ) {
      invalid(
        `conversations[${index}].event_ids must be a non-empty list of unique IDs`,
      );
    }
    total += eventIds.length;
    if (total > ANSWER_MESSAGES_MAX) {
      invalid(`conversations may reference at most ${ANSWER_MESSAGES_MAX} messages`);
    }
    return {
      thread_id: requiredString(
        body.thread_id,
        `conversations[${index}].thread_id`,
      ),
      event_ids: eventIds as string[],
    };
  });
}

function answerTranscript(
  conversations: Array<{
    thread_id: string;
    messages: ConversationMessage[];
  }>,
  labels: SearchConversationLabels,
  limits: {
    max_messages: number;
    message_chars: number;
    transcript_chars: number;
  },
) {
  const refs: string[] = [];
  const numbers = new Map<string, number>();
  let budget = limits.transcript_chars;
  let truncated = false;
  const sections: string[] = [];
  for (const conversation of conversations) {
    const sender = (eventId: string, actorId?: string) =>
      labels.actors.get(eventId) ?? actorId ?? "unknown";
    const lines: string[] = [];
    for (const message of conversation.messages) {
      if (refs.length >= limits.max_messages) {
        truncated = true;
        break;
      }
      const attachments = (message.attachments ?? [])
        .map((attachment) =>
          `[attachment: ${attachment.filename || attachment.media_type}]`);
      const normalizedText = message.text.replace(/\s+/g, " ");
      if (normalizedText.length > limits.message_chars) truncated = true;
      const body = [
        normalizedText.slice(0, limits.message_chars),
        ...attachments,
      ].filter(Boolean).join(" ");
      if (body.length > budget) {
        truncated = true;
        break;
      }
      budget -= body.length;
      refs.push(message.event_id);
      numbers.set(message.event_id, refs.length);
      const parent = message.reply_to_event_id
        ? numbers.get(message.reply_to_event_id)
        : undefined;
      const sentAt =
        `${message.occurred_at.slice(0, 16).replace("T", " ")} UTC`;
      lines.push(
        `[${refs.length}] ${sentAt} · ${sender(message.event_id, message.actor_id)}`
        + `${parent ? ` (reply to [${parent}])` : ""}: ${body}`,
      );
    }
    if (lines.length) {
      sections.push([
        `## ${labels.threads.get(conversation.thread_id)?.title ?? conversation.thread_id}`,
        ...lines,
      ].join("\n"));
    }
  }
  return { text: sections.join("\n\n"), refs, truncated };
}

function storedMessageContent(bytes: Uint8Array, mediaType: string) {
  const text = bodyTextFromStored(bytes, mediaType)?.trim() ?? "";
  const attachments = mediaType === CONTENT_PARTS_MEDIA_TYPE
    ? (parseStoredContentParts(bytes) ?? []).flatMap((part, partIndex) => {
      if (part.role !== "attachment") return [];
      const hash = storedPartContentHash(part);
      const embedded = typeof part.bytes_base64 === "string"
        ? base64DecodedSize(part.bytes_base64)
        : undefined;
      return [{
        media_type: part.media_type || "application/octet-stream",
        part_index: partIndex,
        ...(part.source_filename ? { filename: part.source_filename } : {}),
        ...(hash ? { content_hash: hash } : {}),
        ...(embedded !== undefined ? { byte_size: embedded } : {}),
      }];
    })
    : [];
  return text || attachments.length ? { text, attachments } : undefined;
}

async function withAttachmentByteSizes(
  authority: AuthorityStore,
  messages: ConversationMessage[],
): Promise<ConversationMessage[]> {
  const hashes = [...new Set(messages.flatMap((message) =>
    (message.attachments ?? []).flatMap((attachment) =>
      attachment.byte_size === undefined && attachment.content_hash
        ? [attachment.content_hash]
        : [],
    ),
  ))];
  if (hashes.length === 0) return messages;
  const metas = await authority.findBlobs(hashes);
  return messages.map((message) => {
    if (!message.attachments?.length) return message;
    return {
      ...message,
      attachments: message.attachments.map((attachment) => {
        if (attachment.byte_size !== undefined || !attachment.content_hash) return attachment;
        const size = metas.get(attachment.content_hash)?.byte_size;
        return size === undefined ? attachment : { ...attachment, byte_size: size };
      }),
    };
  });
}

function stringAttribute(
  attrs: ContextAuthorityRead["events"][number]["attrs"],
  key: string,
): string | undefined {
  const value = attrs?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function strictObject(
  value: unknown,
  allowed: ReadonlySet<string>,
  name: string,
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    invalid(`${name} must be an object`);
  }
  const body = value as Record<string, unknown>;
  const unexpected = Object.keys(body).find((key) => !allowed.has(key));
  if (unexpected) invalid(`Unexpected ${name} field: ${unexpected}`);
  return body;
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) {
    invalid(`${name} is required`);
  }
  return (value as string).trim();
}

function stringList(value: unknown, name: string): string[] {
  if (
    !Array.isArray(value)
    || value.length === 0
    || value.length > 1_000
    || value.some((entry) => typeof entry !== "string" || !entry.trim())
    || new Set(value).size !== value.length
  ) {
    invalid(`${name} must be a non-empty list of unique strings`);
  }
  return value as string[];
}

const ANSWER_EVENT_LOOKUP = 200;

async function readAnswerEvents(
  authority: {
    openContextRead(
      orgId: string,
      query?: { filters?: ContextRequestFilters },
    ): Promise<{ events: ContextAuthorityRead["events"] }>;
    readEventsByIds?(
      orgId: string,
      eventIds: string[],
    ): Promise<ContextAuthorityRead["events"]>;
  },
  orgId: string,
  eventIds: string[],
  filters: ContextRequestFilters,
): Promise<ContextAuthorityRead["events"]> {
  const ids = [...new Set(eventIds.filter((id) => id.trim()))];
  if (ids.length === 0) return [];
  if (!authority.readEventsByIds) {
    return (await authority.openContextRead(orgId, { filters })).events;
  }
  const events: ContextAuthorityRead["events"] = [];
  for (let offset = 0; offset < ids.length; offset += ANSWER_EVENT_LOOKUP) {
    events.push(...await authority.readEventsByIds(
      orgId,
      ids.slice(offset, offset + ANSWER_EVENT_LOOKUP),
    ));
  }
  return events;
}

function requiredTimestamp(value: unknown, name: string): string {
  const text = requiredString(value, name);
  const timestamp = Date.parse(text);
  if (!Number.isFinite(timestamp)) invalid(`${name} must be an ISO datetime`);
  return new Date(timestamp).toISOString();
}

function boundedInteger(
  value: unknown,
  field: string,
  min: number,
  max: number,
): number {
  if (
    typeof value !== "number"
    || !Number.isInteger(value)
    || value < min
    || value > max
  ) {
    invalid(`${field} must be an integer from ${min} to ${max}`);
  }
  return value as number;
}

function invalid(message: string): never {
  throw new PersonalContextError(
    "invalid_request",
    HttpStatus.BAD_REQUEST,
    message,
  );
}
