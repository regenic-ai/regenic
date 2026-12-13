import { createHash, randomUUID } from "node:crypto";
import { HttpStatus, Inject, Injectable, Optional } from "@nestjs/common";
import {
  ModelTimeoutError,
  ModelUnavailableError,
  ModelUpstreamError,
  EmbeddingError,
  PROPOSAL_SCHEMA_VERSION,
  DECISION_SCHEMA_VERSION,
  REVIEW_SCHEMA_VERSION,
  HANDOFF_SCHEMA_VERSION,
  STANDARD_SCHEMA_VERSION,
  STANDARD_VERSION_SCHEMA_VERSION,
  STANDARD_GAP_SCHEMA_VERSION,
  AGENT_RUN_SCHEMA_VERSION,
  STANDARD_DRIFT_DETECTOR_VERSION,
  diffContextBundles,
  hashCanonicalContext,
  hashStandardVersionBody,
  validateIterationGate,
  validateStandardScope,
  validateTrialConfig,
  validateUpgradeEvidence,
  detectStandardDrift,
  detectStandardHealth,
  type ContextBundle,
  type ContextBundleDiff,
  type ContextArtifact,
  type ContextReplayRequest,
  type ContextRequest,
  type ContextSearchAfter,
  type ContextSnapshot,
  type ProposalRecord,
  type DecisionRecord,
  type ReviewRecord,
  type HandoffDirection,
  type HandoffReason,
  type HandoffRecord,
  type HandoffStatus,
  type JsonValue,
  type IterationGate,
  type StandardLayer,
  type StandardRecord,
  type StandardScope,
  type StandardVersionRecord,
  type StandardVersionStatus,
  type TrialConfig,
  type UpgradeEvidence,
  type StandardGapRecord,
  type StandardGapStatus,
  type AgentRunOutput,
  type AgentRunRecord,
  type AgentRunStatus,
  ChannelDriverRegistry,
  type SearchAppClass,
  type ContextAuthorityRead,
  type ContextVectorIndex,
  CONTENT_PARTS_MEDIA_TYPE,
  canonicalContextJson,
  parseStoredContentParts,
  storedPartContentHash,
  storedPartBytes,
  observeSearch,
  searchInProgress,
  searchObservationActive,
  timeSearchStage,
  THREAD_WINDOW_PAGE_LIMIT,
  THREAD_WINDOW_PROBE_CAP,
} from "@regenic/domain";
import {
  ContextEngineError,
  ContextSearcher,
  contextSearchRequest,
  ContextQuestionAnswerer,
  ContextQuestionError,
  type ContextAnswerResult,
  type ContextSearchResult,
} from "@regenic/context-engine";
import { PersonalRuntimeService } from "./personal-runtime.service";
import { openEventAttachment } from "./attachment-file";
import { PersonalContextError } from "./personal-context-error";
import { PersonalConversationContextService } from "./personal-conversation-context.service";
import {
  loadThreadNeighborhood,
  readLatestThreadMessage,
  ThreadWindowConflict,
} from "./personal-thread-window";
import { PersonalContextProjectionService } from "./personal-context-projection.service";
import {
  applySearchAppClass,
  isFilterRecord,
  requireSearchAppClass,
  splitSearchAppClass,
  stripAppScope,
} from "./search-app-class";
export { PersonalContextError } from "./personal-context-error";

const FORBIDDEN_PERSONAL_KEYS = new Set(["id", "org_id", "principal", "schema_version"]);
const ASK_KEYS = new Set([
  "question",
  "consumer_id",
  "purpose",
  "anchors",
  "filters",
  "temporal",
  "budget",
  "requested_kinds",
]);
const DIFF_KEYS = new Set([
  "from_snapshot_id",
  "to_snapshot_id",
  "consumer_id",
  "purpose",
  "allowed_uses",
]);
const DESKTOP_CONTEXT_CONSUMER = "desktop-context-pilot";
const DESKTOP_CONTEXT_PURPOSE = "display context for the open personal conversation";
const SEARCH_CONTINUATION_HITS = 100;
const SEARCH_CONTINUATION_TTL_MS = 10 * 60 * 1000;
const SEARCH_CONTINUATION_MAX_SESSIONS = 32;
const SEARCH_CURSOR_MAX_LENGTH = 512;

interface SearchPageContinuation {
  has_more: boolean;
  next_cursor?: string;
  /** True only when the engine proved that no further matching hit exists. */
  exhausted: boolean;
  /** Present when a ranked search stopped at its stable candidate boundary. */
  result_limit?: number;
  search_session?: string;
}

interface SearchWindowSegment {
  first: ContextSearchAfter;
  last: ContextSearchAfter;
}

interface SearchConversationWindowState {
  read_epoch: string;
  segments: SearchWindowSegment[];
}

interface SearchContinuationBase {
  fingerprint: string;
  expires_at: number;
  conversation_windows: Map<string, SearchConversationWindowState>;
}

interface RankedSearchContinuation extends SearchContinuationBase {
  kind: "ranked";
  result: ContextSearchResult;
}

interface ChronologicalSearchContinuation extends SearchContinuationBase {
  kind: "chronological";
  after: ContextSearchAfter;
  next_offset: number;
}

type SearchContinuation = RankedSearchContinuation | ChronologicalSearchContinuation;

@Injectable()
export class PersonalContextService {
  private readonly searchContinuations = new Map<string, SearchContinuation>();

  constructor(
    @Inject(PersonalRuntimeService)
    private readonly runtime: PersonalRuntimeService,
    @Inject(PersonalConversationContextService)
    private readonly conversations: PersonalConversationContextService,
    @Inject(ChannelDriverRegistry)
    private readonly drivers: ChannelDriverRegistry,
    @Optional()
    @Inject(PersonalContextProjectionService)
    private readonly projections?: PersonalContextProjectionService,
  ) {}

  /** Warm the default ordinary-app vector index after listen, before anyone searches. */
  startAfterListen(): void {
    void this.warmSearchIndex();
  }

  private async warmSearchIndex(): Promise<void> {
    try {
      const host = this.runtime.getHost();
      if (!host) return;
      const status = host.get("context-vector-status") as { status?: string } | undefined;
      if (status?.status !== "ready") return;
      const generations = host.get("context-vector-generations") as {
        activeGeneration(orgId: string): Promise<{ id: string } | undefined>;
      };
      const index = host.get("context-vector-index") as ContextVectorIndex;
      if (!index.prepareRanked) return;
      const authority = host.get("authority") as {
        databasePath?: () => string;
        openContextMutationStamp?: () => Promise<string>;
      };
      const authorityPath = authority.databasePath?.();
      const generation = await generations.activeGeneration(this.runtime.orgId());
      if (!authorityPath || !generation || !authority.openContextMutationStamp) return;
      const filters = await applySearchAppClass(this.runtime, this.drivers, undefined, "app");
      const stamp = await authority.openContextMutationStamp();
      const ranked = {
        org_id: this.runtime.orgId(),
        authority_path: authorityPath,
        stamp,
        ...(filters ? { filters } : {}),
      };
      await index.prepareRanked({ ...ranked, generation: generation.id });
      const lexical = host.get("context-lexical-index") as {
        prepareRanked?(input: typeof ranked): Promise<void>;
      };
      if (lexical.prepareRanked) {
        try {
          await lexical.prepareRanked(ranked);
        } catch (error) {
          console.error("lexical index warm failed", error instanceof Error ? error.message : error);
        }
      }
    } catch (error) {
      console.error("vector index warm failed", error instanceof Error ? error.message : error);
    }
  }

  openAttachment(
    eventId: string,
    partIndex: number,
    options?: { lockedThread?: string; beforeRead?: () => Promise<void> },
  ) {
    const host = this.runtime.requireHost();
    return openEventAttachment(
      host.get("authority"),
      host.get("blobs"),
      this.runtime.orgId(),
      eventId,
      partIndex,
      options,
    );
  }

  async assemble(input: unknown) {
    const request = this.contextRequest(input);
    return this.runContext(() => this.runtime.requireHost().get("context").assemble(request));
  }

  async search(input: unknown, searchAfter?: ContextSearchAfter) {
    try {
      if (searchObservationActive()) return await this.searchObserved(input, searchAfter);
      const { value, timing } = await observeSearch(() => this.searchObserved(input, searchAfter));
      return { ...value, timing };
    } finally {
      this.resumeProjection();
    }
  }

  private async searchObserved(input: unknown, searchAfter?: ContextSearchAfter) {
    return this.runContext(async () => {
      const { appClass, body } = splitSearchAppClass(input);
      const request = contextSearchRequest(await timeSearchStage("read", () => this.filtersForSearch(body, appClass)), {
        id: randomUUID(), org_id: this.runtime.orgId(), principal: this.principal(),
      }, searchAfter);
      return new ContextSearcher(this.runtime.requireHost().get("context")).search(request);
    });
  }

  async searchExpanded<Presented extends object>(
    input: unknown,
    present?: (
      result: Awaited<ReturnType<PersonalContextService["searchExpandedObserved"]>>,
    ) => Promise<Presented>,
  ) {
    const run = async () => {
      const result = await this.searchExpandedObserved(input);
      if (!present || result.conversations.length === 0) return result;
      return timeSearchStage("labels", () => present(result));
    };
    try {
      if (searchObservationActive()) return await run();
      const { value, timing } = await observeSearch(run);
      return { ...value, timing };
    } finally {
      this.resumeProjection();
    }
  }

  /** Indexing follows the result. A search still inside this call keeps the index connection. */
  private resumeProjection(): void {
    if (searchInProgress()) return;
    this.projections?.noteSearchFinished();
  }

  private async startRankedSearchContinuation(
    input: Parameters<PersonalContextService["search"]>[0],
    fingerprint: string,
    pageSize: number,
  ): Promise<ContextSearchResult & SearchPageContinuation> {
    this.pruneSearchContinuations();
    const result = await this.search(input);
    if (result.items.length <= pageSize) {
      return {
        ...result,
        has_more: false,
        exhausted: !result.truncated,
        ...(result.truncated ? { result_limit: SEARCH_CONTINUATION_HITS } : {}),
      };
    }
    const id = randomUUID();
    this.searchContinuations.set(id, {
      kind: "ranked",
      fingerprint,
      expires_at: Date.now() + SEARCH_CONTINUATION_TTL_MS,
      conversation_windows: new Map(),
      result,
    });
    this.pruneSearchContinuations();
    return this.rankedSearchContinuationPage(id, 0, pageSize);
  }

  private async startChronologicalSearchContinuation(
    input: Parameters<PersonalContextService["search"]>[0],
    fingerprint: string,
    pageSize: number,
  ): Promise<ContextSearchResult & SearchPageContinuation> {
    this.pruneSearchContinuations();
    const result = await this.search(input);
    if (result.items.length <= pageSize) {
      return { ...result, has_more: false, exhausted: true };
    }
    const items = result.items.slice(0, pageSize);
    const last = items.at(-1)!;
    const id = randomUUID();
    this.searchContinuations.set(id, {
      kind: "chronological",
      fingerprint,
      expires_at: Date.now() + SEARCH_CONTINUATION_TTL_MS,
      conversation_windows: new Map(),
      after: { occurred_at: last.occurred_at, event_id: last.event_id },
      next_offset: pageSize,
    });
    this.pruneSearchContinuations();
    return {
      ...result,
      items,
      has_more: true,
      exhausted: false,
      search_session: id,
      next_cursor: encodeSearchCursor(id, pageSize),
    };
  }

  private async continueSearch(
    cursor: string,
    fingerprint: string,
    pageSize: number,
    chronologicalInput: Parameters<PersonalContextService["search"]>[0],
  ): Promise<ContextSearchResult & SearchPageContinuation> {
    this.pruneSearchContinuations();
    const decoded = decodeSearchCursor(cursor);
    const continuation = this.searchContinuations.get(decoded.id);
    if (!continuation || continuation.expires_at <= Date.now()) {
      throw contextChanged();
    }
    if (continuation.fingerprint !== fingerprint) {
      throw new PersonalContextError(
        "invalid_request",
        HttpStatus.BAD_REQUEST,
        "Search cursor does not match this query",
      );
    }
    if (decoded.offset < 1) {
      throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "Invalid search cursor");
    }
    continuation.expires_at = Date.now() + SEARCH_CONTINUATION_TTL_MS;
    this.searchContinuations.delete(decoded.id);
    this.searchContinuations.set(decoded.id, continuation);
    if (continuation.kind === "ranked") {
      if (decoded.offset >= continuation.result.items.length) {
        throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "Invalid search cursor");
      }
      return this.rankedSearchContinuationPage(decoded.id, decoded.offset, pageSize);
    }
    if (decoded.offset !== continuation.next_offset) {
      throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "Invalid search cursor");
    }
    const result = await this.search(chronologicalInput, continuation.after);
    const pageItems = result.items.slice(0, pageSize).map((item, index) => ({
      ...item,
      rank: decoded.offset + index + 1,
    }));
    const hasMore = result.items.length > pageSize;
    if (!hasMore) {
      continuation.next_offset = -1;
      return {
        ...result,
        items: pageItems,
        has_more: false,
        exhausted: true,
        search_session: decoded.id,
      };
    }
    const last = pageItems.at(-1)!;
    const nextOffset = decoded.offset + pageItems.length;
    continuation.after = { occurred_at: last.occurred_at, event_id: last.event_id };
    continuation.next_offset = nextOffset;
    return {
      ...result,
      items: pageItems,
      has_more: true,
      exhausted: false,
      search_session: decoded.id,
      next_cursor: encodeSearchCursor(decoded.id, nextOffset),
    };
  }

  private rankedSearchContinuationPage(
    id: string,
    offset: number,
    pageSize: number,
  ): ContextSearchResult & SearchPageContinuation {
    const continuation = this.searchContinuations.get(id);
    if (!continuation || continuation.kind !== "ranked") throw contextChanged();
    const end = Math.min(offset + pageSize, continuation.result.items.length);
    const hasMore = end < continuation.result.items.length;
    return {
      ...continuation.result,
      items: continuation.result.items.slice(offset, end),
      has_more: hasMore,
      exhausted: !hasMore && !continuation.result.truncated,
      ...(!hasMore && continuation.result.truncated
        ? { result_limit: SEARCH_CONTINUATION_HITS }
        : {}),
      search_session: id,
      ...(hasMore ? { next_cursor: encodeSearchCursor(id, end) } : {}),
    };
  }

  private pruneSearchContinuations(): void {
    const now = Date.now();
    for (const [id, continuation] of this.searchContinuations) {
      if (continuation.expires_at <= now) this.searchContinuations.delete(id);
    }
    while (this.searchContinuations.size > SEARCH_CONTINUATION_MAX_SESSIONS) {
      const oldest = this.searchContinuations.keys().next().value as string | undefined;
      if (!oldest) break;
      this.searchContinuations.delete(oldest);
    }
  }

  private async makeConversationGapsAuthoritative(
    sessionId: string | undefined,
    conversations: Array<{
      thread_id: string;
      read_epoch: string;
      messages: Array<{ occurred_at: string; event_id: string }>;
      continuation: {
        gaps: Array<{ after: ContextSearchAfter; before: ContextSearchAfter }>;
        gaps_authoritative?: boolean;
      };
    }>,
  ): Promise<void> {
    if (!sessionId) {
      for (const conversation of conversations) {
        conversation.continuation.gaps_authoritative = true;
      }
      return;
    }
    const continuation = this.searchContinuations.get(sessionId);
    if (!continuation) throw contextChanged();
    const reader = this.runtime.requireHost().get("context-authority");
    if (!reader.readThreadWindow) throw new Error("Thread window reads are unavailable");
    for (const conversation of conversations) {
      const previous = continuation.conversation_windows.get(conversation.thread_id);
      if (previous && previous.read_epoch !== conversation.read_epoch) throw contextChanged();
      const segments = mergeSearchWindowSegments([
        ...(previous?.segments ?? []),
        ...searchWindowSegments(conversation.messages, conversation.continuation.gaps),
      ]);
      const probes = segments.slice(0, -1).map((segment, index) => ({
        kind: "between" as const,
        boundary: segment.last,
        until: segments[index + 1].first,
      }));
      const occupied: boolean[] = [];
      for (let offset = 0; offset < probes.length; offset += THREAD_WINDOW_PROBE_CAP) {
        const read = await reader.readThreadWindow(
          this.runtime.orgId(),
          conversation.thread_id,
          { probes: probes.slice(offset, offset + THREAD_WINDOW_PROBE_CAP) },
        );
        if (read.read_epoch !== conversation.read_epoch) throw contextChanged();
        occupied.push(...read.probes);
      }
      const joined: SearchWindowSegment[] = [];
      const gaps: Array<{ after: ContextSearchAfter; before: ContextSearchAfter }> = [];
      for (const [index, segment] of segments.entries()) {
        const prior = joined.at(-1);
        if (!prior) {
          joined.push(segment);
          continue;
        }
        const hasGap = occupied[index - 1] ?? false;
        if (hasGap) {
          gaps.push({ after: prior.last, before: segment.first });
          joined.push(segment);
        } else {
          prior.last = segment.last;
        }
      }
      continuation.conversation_windows.set(conversation.thread_id, {
        read_epoch: conversation.read_epoch,
        segments: joined,
      });
      conversation.continuation.gaps = gaps;
      conversation.continuation.gaps_authoritative = true;
    }
  }

  private async searchExpandedObserved(input: unknown) {
    const body = strictBody(input, new Set([
      "query", "kind", "sort", "limit", "filters", "context", "app_class", "cursor", "hits_only",
    ]));
    const appClass = requireSearchAppClass(body.app_class);
    const hitsOnly = optionalBoolean(body.hits_only, "hits_only") === true;
    const context = body.context === undefined
      ? {}
      : strictNestedBody(body.context, new Set([
        "before", "after", "reply_depth", "max_messages",
      ]), "context");
    const before = boundedInteger(context.before ?? 4, "context.before", 0, 12);
    const after = boundedInteger(context.after ?? 4, "context.after", 0, 12);
    const replyDepth = boundedInteger(context.reply_depth ?? 8, "context.reply_depth", 0, 8);
    const maxMessages = boundedInteger(context.max_messages ?? 40, "context.max_messages", 1, 100);
    const requestedLimit = body.limit ?? 20;
    const limit = boundedInteger(requestedLimit, "limit", 1, hitsOnly ? 100 : 20);
    if (!hitsOnly && limit > maxMessages) {
      throw new PersonalContextError(
        "invalid_request",
        HttpStatus.BAD_REQUEST,
        "limit cannot exceed context.max_messages",
      );
    }
    const requestedFilters = stripAppScope(body.filters);
    const cursor = optionalString(body.cursor);
    if (cursor && cursor.length > SEARCH_CURSOR_MAX_LENGTH) {
      throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "Invalid search cursor");
    }
    const fingerprint = searchContinuationFingerprint({
      query: body.query,
      kind: body.kind,
      sort: body.sort,
      filters: requestedFilters,
      app_class: appClass,
      ...(hitsOnly
        ? { hits_only: true }
        : { context: { before, after, reply_depth: replyDepth, max_messages: maxMessages } }),
    });
    const chronological = body.sort === "newest" || body.sort === "oldest";
    const chronologicalInput = {
      query: body.query,
      ...(body.kind === undefined ? {} : { kind: body.kind }),
      sort: body.sort,
      limit: Math.min(limit + 1, 100),
      app_class: appClass,
      ...(requestedFilters === undefined ? {} : { filters: requestedFilters }),
    };
    const search = cursor
      ? await this.continueSearch(cursor, fingerprint, limit, chronologicalInput)
      : chronological
        ? await this.startChronologicalSearchContinuation(chronologicalInput, fingerprint, limit)
        : await this.startRankedSearchContinuation({
          query: body.query,
          ...(body.kind === undefined ? {} : { kind: body.kind }),
          ...(body.sort === undefined ? {} : { sort: body.sort }),
          limit: SEARCH_CONTINUATION_HITS,
          app_class: appClass,
          ...(requestedFilters === undefined ? {} : { filters: requestedFilters }),
        }, fingerprint, limit);
    const messageHits = search.items.filter((hit) => !hit.matches ||
      hit.matches.some((match) => match.kind !== "file"));
    if (hitsOnly || !messageHits.length) {
      return { ...search, conversations: [], expansion: expansionSummary(0, hitsOnly ? 0 : maxMessages) };
    }

    return timeSearchStage("expand", () => this.runContext(async () => {
      const authority = this.runtime.requireHost().get("authority");
      const seedsByThread = new Map<string, Array<{
        event_id: string;
        content_hash: string;
        rank: number;
        occurred_at: string;
        source: string;
        external_id: string;
        parent_external_id?: string;
      }>>();
      for (const hit of messageHits) {
        const event = await authority.getEvent(this.runtime.orgId(), hit.event_id);
        if (!event?.thread_id || event.content_hash !== hit.content_hash) {
          throw contextChanged();
        }
        const seeds = seedsByThread.get(event.thread_id) ?? [];
        const parent = stringAttribute(event.attrs, "parent_external_id");
        seeds.push({
          event_id: hit.event_id,
          content_hash: hit.content_hash,
          rank: hit.rank,
          occurred_at: event.occurred_at,
          source: event.source,
          external_id: event.external_id,
          ...(parent ? { parent_external_id: parent } : {}),
        });
        seedsByThread.set(event.thread_id, seeds);
      }

      const threadEntries = [...seedsByThread.entries()];
      const remainingForNeighbors = maxMessages - messageHits.length;
      const baseExtra = Math.floor(remainingForNeighbors / threadEntries.length);
      let extraRemainder = remainingForNeighbors % threadEntries.length;
      const conversations = [];
      let returnedMessages = 0;

      for (const [threadId, seeds] of threadEntries) {
        const maxThreadMessages = seeds.length + baseExtra + (extraRemainder-- > 0 ? 1 : 0);
        const neighborhood = await loadThreadNeighborhood(
          this.runtime.requireHost().get("context-authority"),
          this.runtime.orgId(),
          threadId,
          seeds,
          { before, after, replyDepth, maxMessages: maxThreadMessages },
        ).catch((error: unknown) => {
          if (error instanceof ThreadWindowConflict) throw contextChanged();
          throw error;
        });
        const decoded = await this.conversations.readMessages(
          threadId,
          neighborhood.events,
          neighborhood.indexes,
          neighborhood.reasons,
        );
        const seedIds = new Set(seeds.map((seed) => seed.event_id));
        if ([...decoded.unreadable].some((index) => seedIds.has(neighborhood.events[index].id))) {
          throw contextChanged();
        }
        const { messages, kept } = decoded;
        returnedMessages += messages.length;
        const first = kept[0];
        const last = kept.at(-1);
        conversations.push({
          thread_id: threadId,
          read_epoch: neighborhood.read_epoch,
          anchor_event_ids: seeds.sort((left, right) => left.rank - right.rank)
            .map((seed) => seed.event_id),
          messages,
          continuation: {
            before: first !== undefined && neighborhood.hasBefore
              ? contextBoundary(neighborhood.events[first])
              : null,
            after: last !== undefined && neighborhood.hasAfter
              ? contextBoundary(neighborhood.events[last])
              : null,
            gaps: neighborhood.gaps,
          },
          truncated: neighborhood.truncated
            || neighborhood.hasBefore
            || neighborhood.hasAfter
            || neighborhood.gaps.length > 0,
        });
      }

      await this.makeConversationGapsAuthoritative(search.search_session, conversations);
      return {
        ...search,
        conversations,
        expansion: expansionSummary(returnedMessages, maxMessages),
      };
    }));
  }

  /**
   * Messages around one event in one thread, reply chain included. Used by
   * agents reading the chat a work item came from. Anchors on the latest
   * message when the event is gone or not given.
   */
  async readTaskConversation(input: {
    thread_id: string;
    event_id?: string;
    before?: number;
    after?: number;
  }) {
    const before = boundedInteger(input.before ?? 20, "before", 0, THREAD_WINDOW_PAGE_LIMIT);
    const after = boundedInteger(input.after ?? 10, "after", 0, THREAD_WINDOW_PAGE_LIMIT);
    return this.runContext(async () => {
      const threadId = input.thread_id;
      const authority = this.runtime.requireHost().get("authority");
      const reader = this.runtime.requireHost().get("context-authority");
      const orgId = this.runtime.orgId();
      const requested = input.event_id
        ? await authority.getEvent(orgId, input.event_id)
        : null;
      const latest = requested?.thread_id === threadId
        ? null
        : await readLatestThreadMessage(reader, orgId, threadId);
      const anchorEvent = requested?.thread_id === threadId
        ? requested
        : latest?.ranges[0]?.[0];
      if (!anchorEvent) {
        return {
          thread_id: threadId,
          read_epoch: latest?.read_epoch ?? "thread:0",
          anchor_event_id: null,
          messages: [],
          continuation: { before: null, after: null, gaps: [] },
        };
      }
      const parent = stringAttribute(anchorEvent.attrs, "parent_external_id");
      const neighborhood = await loadThreadNeighborhood(reader, orgId, threadId, [{
        event_id: anchorEvent.id,
        occurred_at: anchorEvent.occurred_at,
        content_hash: anchorEvent.content_hash,
        source: anchorEvent.source,
        external_id: anchorEvent.external_id,
        ...(parent ? { parent_external_id: parent } : {}),
      }], {
        before, after, replyDepth: 8, maxMessages: before + after + 9,
      }).catch((error: unknown) => {
        if (error instanceof ThreadWindowConflict) throw contextChanged();
        throw error;
      });
      const { messages, kept } = await this.conversations.readMessages(
        threadId,
        neighborhood.events,
        neighborhood.indexes,
        neighborhood.reasons,
      );
      const first = kept[0];
      const last = kept.at(-1);
      return {
        thread_id: threadId,
        read_epoch: neighborhood.read_epoch,
        anchor_event_id: anchorEvent.id,
        messages,
        continuation: {
          before: first !== undefined && neighborhood.hasBefore
            ? contextBoundary(neighborhood.events[first])
            : null,
          after: last !== undefined && neighborhood.hasAfter
            ? contextBoundary(neighborhood.events[last])
            : null,
          gaps: neighborhood.gaps,
        },
      };
    });
  }

  async searchWindow(input: unknown) {
    return this.runContext(() => this.conversations.window(input));
  }

  async semanticStatus() {
    return this.runContext(() => this.runtime.semanticStatus());
  }

  async searchSource(input: unknown) {
    const body = strictBody(input, new Set(["event_id", "content_hash", "part_index"]));
    const eventId = requiredString(body.event_id, "event_id");
    const contentHash = requiredString(body.content_hash, "content_hash");
    if (!/^[a-f0-9]{64}$/.test(contentHash)) {
      throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "Invalid content_hash");
    }
    const partIndex = body.part_index === undefined ? undefined
      : boundedInteger(body.part_index, "part_index", -1, 1_000_000);
    return this.runContext(async () => {
      const result = await this.runtime.requireHost().get("context").assemble({
        schema_version: "1.0", id: randomUUID(), org_id: this.runtime.orgId(), principal: this.principal(),
        consumer_id: "personal-search-source", purpose: "display the current authorized search source",
        allowed_uses: ["display"], temporal: { mode: "current" },
        ...(partIndex === undefined ? {} : { search_kind: "all" as const }),
        anchors: [{ kind: "event", id: eventId }], requested_kinds: ["event"],
        budget: { profile: "personal-search-source-v1", max_tokens: 65_536, max_items: 1, max_raw_evidence: 1 },
      });
      const item = result.bundle.sections.flatMap((section) => section.items).find((entry) =>
        entry.kind === "event" && entry.resource_id === eventId && entry.content_hash === contentHash &&
        entry.evidence.some((reference) => reference.event_id === eventId && reference.content_hash === contentHash));
      if (!item || typeof item.text !== "string") {
        throw new PersonalContextError("not_found", HttpStatus.NOT_FOUND, "Search source is no longer available; search again");
      }
      let attachment;
      if (partIndex !== undefined) {
        const host = this.runtime.requireHost();
        const metadata = await host.get("authority").findBlob(contentHash);
        const bytes = await host.get("blobs").get(contentHash);
        if (!metadata || !bytes || createHash("sha256").update(bytes).digest("hex") !== contentHash) throw contextChanged();
        const part = metadata.media_type === CONTENT_PARTS_MEDIA_TYPE
          ? parseStoredContentParts(bytes)?.[partIndex] : undefined;
        if (partIndex === -1 && metadata.media_type !== CONTENT_PARTS_MEDIA_TYPE) {
          attachment = { part_index: -1, content_hash: contentHash, media_type: metadata.media_type };
        } else if (part?.role === "attachment") {
          const embedded = storedPartBytes(part) ??
            (typeof part.text === "string" ? Buffer.from(part.text, "utf8") : undefined);
          attachment = {
            part_index: partIndex, media_type: part.media_type ?? "application/octet-stream",
            ...(part.source_filename ? { filename: part.source_filename } : {}),
            ...(storedPartContentHash(part) || embedded ? {
              content_hash: storedPartContentHash(part) ?? createHash("sha256").update(embedded!).digest("hex"),
            } : {}),
          };
        } else {
          throw new PersonalContextError("not_found", HttpStatus.NOT_FOUND, "Search attachment is no longer available");
        }
      }
      return {
        event_id: eventId, content_hash: contentHash, text: item.text, snapshot_id: result.snapshot.id,
        ...(attachment ? { attachment } : {}),
      };
    });
  }

  async indexSemantic(input: unknown) {
    strictBody(input, new Set());
    const status = await this.semanticStatus();
    if (!status.configured || status.vector_status !== "ready") {
      throw new PersonalContextError("retrieval_unavailable", HttpStatus.SERVICE_UNAVAILABLE,
        "Semantic indexing is not configured or the vector store is unavailable");
    }

    return this.runContext(() => this.runtime.indexSemanticOnce());
  }

  async retrySemantic(input: unknown) {
    const body = strictBody(input, new Set(["generation", "limit"]));
    const generation = requiredString(body.generation, "generation");
    const limit = body.limit ?? 10;
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 20) {
      throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "Retry limit must be an integer from 1 to 20");
    }
    const status = await this.semanticStatus();
    if (!status.configured || !status.healthy || status.vector_status !== "ready") {
      throw new PersonalContextError("retrieval_unavailable", HttpStatus.SERVICE_UNAVAILABLE,
        "Repair the embedding provider and vector store before retrying jobs");
    }
    if (!status.generations.some((entry) => entry.id === generation)) {
      throw new PersonalContextError("not_found", HttpStatus.NOT_FOUND, "Embedding generation was not found");
    }
    return this.runContext(() => this.runtime.retrySemantic(generation, limit));
  }

  async getSnapshot(snapshotId: string): Promise<ContextSnapshot> {
    const id = requiredString(snapshotId, "snapshot_id");
    const snapshot = await this.runtime
      .requireHost()
      .get("context-artifacts")
      .getSnapshot(this.runtime.orgId(), id);
    if (!snapshot) {
      throw new PersonalContextError("not_found", HttpStatus.NOT_FOUND, "Context snapshot was not found");
    }
    return snapshot;
  }

  async listSnapshots(
    threadId?: string,
    limit?: string,
    beforeCreatedAt?: string,
    beforeSnapshotId?: string,
  ) {
    if ((beforeCreatedAt === undefined) !== (beforeSnapshotId === undefined)) {
      throw new PersonalContextError(
        "invalid_request",
        HttpStatus.BAD_REQUEST,
        "before_created_at and before_snapshot_id must be provided together",
      );
    }
    return this.runtime.requireHost().get("context-artifacts").listSnapshotIndex({
      org_id: this.runtime.orgId(),
      thread_id: requiredString(threadId, "thread_id"),
      principal: this.principal(),
      consumer_id: DESKTOP_CONTEXT_CONSUMER,
      purpose: DESKTOP_CONTEXT_PURPOSE,
      limit: querySafeInteger(limit, "limit", 20, 1, 100),
      ...(beforeCreatedAt === undefined ? {} : {
        before_created_at: requiredTimestamp(beforeCreatedAt, "before_created_at"),
        before_snapshot_id: requiredString(beforeSnapshotId, "before_snapshot_id"),
      }),
    });
  }

  async diff(input: unknown): Promise<ContextBundleDiff> {
    const body = strictBody(input, DIFF_KEYS);
    const grant = {
      consumer_id: body.consumer_id,
      purpose: body.purpose,
      allowed_uses: body.allowed_uses,
    };
    const from = await this.replay({
      ...grant,
      snapshot_id: requiredString(body.from_snapshot_id, "from_snapshot_id"),
    });
    const to = await this.replay({
      ...grant,
      snapshot_id: requiredString(body.to_snapshot_id, "to_snapshot_id"),
    });
    return diffContextBundles(from, to);
  }

  async listArtifacts(): Promise<ContextArtifact[]> {
    return this.runtime.requireHost().get("context-artifacts").listArtifacts({
      org_id: this.runtime.orgId(),
    });
  }

  async createProposal(input: unknown): Promise<ProposalRecord> {
    const body = strictBody(input, new Set([
      "client_request_id", "kind", "title", "summary", "rights_level", "boundary",
      "context_snapshot_id", "standard_bindings", "single_uncertainty", "evidence",
    ]));
    const kind = proposalKind(body.kind);
    const snapshotId = requiredString(body.context_snapshot_id, "context_snapshot_id");
    if (!await this.runtime.requireHost().get("context-artifacts").getSnapshot(this.runtime.orgId(), snapshotId)) {
      throw new PersonalContextError("not_found", HttpStatus.NOT_FOUND, "Context snapshot was not found");
    }
    const clientRequestId = requiredString(body.client_request_id, "client_request_id");
    const proposalId = `proposal:${hashCanonicalContext([this.runtime.orgId(), clientRequestId])}`;
    const existingProposal = await this.runtime.requireHost().get("proposals").getProposal(this.runtime.orgId(), proposalId);
    const singleUncertainty = optionalString(body.single_uncertainty);
    if (["new_standard", "revise_standard"].includes(kind) && !singleUncertainty) {
      throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "Standard Proposal requires single_uncertainty");
    }
    if (kind === "decision" && singleUncertainty) {
      throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "Decision Proposal cannot set single_uncertainty");
    }
    const evidence = proposalEvidence(body.evidence);
    for (const item of evidence) {
      if (!item.uri_or_ref.startsWith("event:")) continue;
      const eventId = item.uri_or_ref.slice("event:".length);
      if (!eventId || !await this.runtime.requireHost().get("authority").getEvent(this.runtime.orgId(), eventId)) {
        throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "Proposal evidence Event was not found");
      }
    }
    const bindings = standardBindings(body.standard_bindings);
    for (const binding of bindings) {
      const standard = await this.runtime.requireHost().get("standards").getStandard(this.runtime.orgId(), binding.standard_id);
      const version = await this.runtime.requireHost().get("standards").getStandardVersion(this.runtime.orgId(), binding.version_id);
      if (!standard || !version || version.standard_id !== standard.id
        || (!existingProposal && !["trial", "active"].includes(version.status))) {
        throw new PersonalContextError("invalid_request", HttpStatus.CONFLICT, "Proposal binding must pin a published StandardVersion");
      }
    }
    const now = new Date().toISOString();
    return this.runtime.requireHost().get("proposals").putProposal({
      schema_version: PROPOSAL_SCHEMA_VERSION,
      id: proposalId,
      org_id: this.runtime.orgId(),
      kind,
      title: requiredString(body.title, "title"),
      summary: requiredString(body.summary, "summary"),
      status: "draft",
      author: { actor_type: "human", actor_id: this.runtime.orgId() },
      rights_level: optionalRightsLevel(body.rights_level),
      boundary: requiredString(body.boundary, "boundary"),
      context_snapshot_id: snapshotId,
      standard_bindings: bindings,
      ...(singleUncertainty ? { single_uncertainty: singleUncertainty } : {}),
      evidence,
      created_at: now,
      updated_at: now,
    });
  }

  async listProposals() {
    return this.runtime.requireHost().get("proposals").listProposals({ org_id: this.runtime.orgId(), limit: 100 });
  }

  async getProposal(proposalId: string) {
    const proposal = await this.runtime.requireHost().get("proposals").getProposal(this.runtime.orgId(), requiredString(proposalId, "proposal_id"));
    if (!proposal) throw new PersonalContextError("not_found", HttpStatus.NOT_FOUND, "Proposal was not found");
    return proposal;
  }

  async transitionProposal(
    proposalId: string,
    status: "submitted" | "in_review" | "rejected" | "withdrawn",
  ) {
    try {
      const proposal = await this.runtime.requireHost().get("proposals").transitionProposal({
        org_id: this.runtime.orgId(), proposal_id: requiredString(proposalId, "proposal_id"),
        status, updated_at: new Date().toISOString(),
      });
      if (!proposal) throw new PersonalContextError("not_found", HttpStatus.NOT_FOUND, "Proposal was not found");
      return proposal;
    } catch (error) {
      if (error instanceof PersonalContextError) throw error;
      throw new PersonalContextError("invalid_request", HttpStatus.CONFLICT, error instanceof Error ? error.message : "Invalid Proposal transition");
    }
  }

  async commitProposalDecision(proposalId: string, input: unknown) {
    const body = strictBody(input, new Set(["summary", "rationale", "co_decider_ids"]));
    const proposals = this.runtime.requireHost().get("proposals");
    const proposal = await proposals.getProposal(this.runtime.orgId(), requiredString(proposalId, "proposal_id"));
    if (!proposal) throw new PersonalContextError("not_found", HttpStatus.NOT_FOUND, "Proposal was not found");
    const summary = requiredString(body.summary, "summary");
    const rationale = requiredString(body.rationale, "rationale");
    const requestedCoDeciders = coDeciders(body.co_decider_ids);
    if (proposal.status === "accepted" && proposal.outcome_ref?.outcome_kind === "decision" && proposal.outcome_ref.ref_id) {
      const existing = await this.runtime.requireHost().get("decisions").getDecision(this.runtime.orgId(), proposal.outcome_ref.ref_id);
      if (existing && existing.summary === summary && existing.rationale === rationale
        && hashCanonicalContext(existing.co_deciders) === hashCanonicalContext(requestedCoDeciders)) {
        await this.projectStandardUsageBestEffort({
          org_id: this.runtime.orgId(), source_kind: "decision", source_id: existing.id,
        });
        return { proposal, decision: existing };
      }
      throw new PersonalContextError("invalid_request", HttpStatus.CONFLICT, "Cannot replace committed Decision");
    }
    if (proposal.kind !== "decision" || proposal.status !== "in_review" || !proposal.context_snapshot_id) {
      throw new PersonalContextError("invalid_request", HttpStatus.CONFLICT, "Decision commit requires an in-review decision Proposal");
    }
    const committedAt = new Date().toISOString();
    const decision: DecisionRecord = {
      schema_version: DECISION_SCHEMA_VERSION,
      id: `decision:${hashCanonicalContext([this.runtime.orgId(), proposal.id])}`,
      org_id: this.runtime.orgId(),
      proposal_id: proposal.id,
      summary,
      rationale,
      decided_by: { actor_type: "human", actor_id: this.runtime.orgId() },
      co_deciders: requestedCoDeciders,
      rights_level: proposal.rights_level,
      context_snapshot_id: proposal.context_snapshot_id,
      standard_bindings: proposal.standard_bindings,
      status: "committed",
      committed_at: committedAt,
    };
    let committed: { proposal: ProposalRecord; decision: DecisionRecord };
    try {
      committed = await this.runtime.requireHost().get("decisions").commitProposalDecision({
        org_id: this.runtime.orgId(), proposal_id: proposal.id, decision,
      });
    } catch (error) {
      throw new PersonalContextError("invalid_request", HttpStatus.CONFLICT, error instanceof Error ? error.message : "Invalid Decision commit");
    }
    await this.projectStandardUsageBestEffort({
      org_id: this.runtime.orgId(), source_kind: "decision", source_id: committed.decision.id,
    });
    return committed;
  }

  async listDecisions() {
    return this.runtime.requireHost().get("decisions").listDecisions({ org_id: this.runtime.orgId(), limit: 100 });
  }

  async getDecision(decisionId: string) {
    const decision = await this.runtime.requireHost().get("decisions").getDecision(this.runtime.orgId(), requiredString(decisionId, "decision_id"));
    if (!decision) throw new PersonalContextError("not_found", HttpStatus.NOT_FOUND, "Decision was not found");
    return decision;
  }

  async projectDecisionUsage(decisionId: string) {
    const decision = await this.getDecision(decisionId);
    return this.runtime.requireHost().get("standard-usage").projectStandardUsage({
      org_id: this.runtime.orgId(), source_kind: "decision", source_id: decision.id,
    });
  }

  async createDecisionReview(decisionId: string, input: unknown): Promise<ReviewRecord> {
    const body = strictBody(input, new Set([
      "client_request_id", "result", "severity", "evidence", "recommended_action",
    ]));
    const decision = await this.getDecision(decisionId);
    const clientRequestId = requiredString(body.client_request_id, "client_request_id");
    const evidence = proposalEvidence(body.evidence);
    for (const item of evidence) {
      if (!item.uri_or_ref.startsWith("event:")) continue;
      const eventId = item.uri_or_ref.slice("event:".length);
      if (!eventId || !await this.runtime.requireHost().get("authority").getEvent(this.runtime.orgId(), eventId)) {
        throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "Review evidence Event was not found");
      }
    }
    const reviews = this.runtime.requireHost().get("reviews");
    const id = `review:${hashCanonicalContext([this.runtime.orgId(), decision.id, clientRequestId])}`;
    const existing = await reviews.getReview(this.runtime.orgId(), id);
    const review: ReviewRecord = {
      schema_version: REVIEW_SCHEMA_VERSION,
      id,
      org_id: this.runtime.orgId(),
      subject_kind: "decision",
      subject_id: decision.id,
      result: reviewResult(body.result),
      severity: reviewSeverity(body.severity),
      evidence,
      context_snapshot_id: decision.context_snapshot_id,
      recommended_action: reviewRecommendedAction(body.recommended_action),
      author: { actor_type: "human", actor_id: this.runtime.orgId() },
      created_at: existing?.created_at ?? new Date().toISOString(),
    };
    try {
      return await reviews.putReview(review);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Invalid Review";
      const status = message.includes("Cannot replace") ? HttpStatus.CONFLICT : HttpStatus.BAD_REQUEST;
      throw new PersonalContextError("invalid_request", status, message);
    }
  }

  async listDecisionReviews(decisionId: string) {
    const decision = await this.getDecision(decisionId);
    return this.runtime.requireHost().get("reviews").listReviews({
      org_id: this.runtime.orgId(), subject_id: decision.id, limit: 100,
    });
  }

  async createAgentRunReview(runId: string, input: unknown): Promise<ReviewRecord> {
    const body = strictBody(input, new Set([
      "client_request_id", "result", "severity", "evidence", "recommended_action",
    ]));
    const run = await this.getAgentRun(runId);
    if (["queued", "running"].includes(run.status)) {
      throw new PersonalContextError("invalid_request", HttpStatus.CONFLICT, "AgentRun must be terminal before Review");
    }
    const snapshot = await this.runtime.requireHost().get("context-artifacts").getSnapshot(this.runtime.orgId(), run.context_snapshot_id);
    if (!snapshot) throw new PersonalContextError("not_found", HttpStatus.NOT_FOUND, "AgentRun ContextSnapshot was not found");
    const pinnedEventIds = new Set(snapshot.selected
      .filter((reference) => reference.kind === "event")
      .map((reference) => reference.resource_id));
    const evidence = proposalEvidence(body.evidence);
    let hasPinnedNonOtherEvent = false;
    for (const item of evidence) {
      if (!item.uri_or_ref.startsWith("event:")) continue;
      const eventId = item.uri_or_ref.slice("event:".length);
      if (!eventId || !await this.runtime.requireHost().get("authority").getEvent(this.runtime.orgId(), eventId)) {
        throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "Review evidence Event was not found");
      }
      if (!pinnedEventIds.has(eventId)) {
        throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "Review evidence Event is outside the AgentRun snapshot");
      }
      if (item.kind !== "other") hasPinnedNonOtherEvent = true;
    }
    if (!hasPinnedNonOtherEvent) {
      throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "AgentRun Review requires non-other Event evidence from its snapshot");
    }
    evidence.unshift({ kind: "document", uri_or_ref: `agent-run:${run.id}` });
    const clientRequestId = requiredString(body.client_request_id, "client_request_id");
    const reviews = this.runtime.requireHost().get("reviews");
    const id = `review:${hashCanonicalContext([this.runtime.orgId(), run.id, clientRequestId])}`;
    const existing = await reviews.getReview(this.runtime.orgId(), id);
    const review: ReviewRecord = {
      schema_version: REVIEW_SCHEMA_VERSION,
      id,
      org_id: this.runtime.orgId(),
      subject_kind: "agent_run",
      subject_id: run.id,
      result: reviewResult(body.result),
      severity: reviewSeverity(body.severity),
      evidence,
      context_snapshot_id: run.context_snapshot_id,
      recommended_action: reviewRecommendedAction(body.recommended_action),
      author: { actor_type: "human", actor_id: this.runtime.orgId() },
      created_at: existing?.created_at ?? new Date().toISOString(),
    };
    try {
      return await reviews.putReview(review);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Invalid Review";
      const status = message.includes("Cannot replace") ? HttpStatus.CONFLICT : HttpStatus.BAD_REQUEST;
      throw new PersonalContextError("invalid_request", status, message);
    }
  }

  async listAgentRunReviews(runId: string) {
    const run = await this.getAgentRun(runId);
    return this.runtime.requireHost().get("reviews").listReviews({
      org_id: this.runtime.orgId(), subject_id: run.id, limit: 100,
    });
  }

  async scanStandardDrift(input: unknown) {
    const body = strictBody(input, new Set(["minimum_failures"]));
    const minimumFailures = optionalSafeInteger(body.minimum_failures, "minimum_failures", 2, 2, 20);
    const runs = await this.runtime.requireHost().get("agent-runs").listAgentRuns({
      org_id: this.runtime.orgId(), status: "failed", newest_first: true, limit: 100,
    });
    const reviews = this.runtime.requireHost().get("reviews");
    const detected: ReviewRecord[] = [];
    for (const candidate of detectStandardDrift(runs, minimumFailures)) {
      const version = await this.runtime.requireHost().get("standards").getStandardVersion(this.runtime.orgId(), candidate.version_id);
      if (!version || version.standard_id !== candidate.standard_id || !["trial", "active"].includes(version.status)) continue;
      const id = `review:${hashCanonicalContext([
        this.runtime.orgId(), STANDARD_DRIFT_DETECTOR_VERSION, minimumFailures, candidate.version_id,
      ])}`;
      const existing = await reviews.getReview(this.runtime.orgId(), id);
      if (existing) {
        detected.push(existing);
        continue;
      }
      try {
        detected.push(await reviews.putReview({
        schema_version: REVIEW_SCHEMA_VERSION,
        id,
        org_id: this.runtime.orgId(),
        subject_kind: "standard_version",
        subject_id: candidate.version_id,
        result: "falsified",
        severity: "bad_news",
        evidence: candidate.run_ids.map((runId) => ({
          kind: "document" as const, uri_or_ref: `agent-run:${runId}`,
        })),
        context_snapshot_id: candidate.context_snapshot_id,
        recommended_action: "revise_standard",
        author: { actor_type: "system", actor_id: STANDARD_DRIFT_DETECTOR_VERSION },
          created_at: candidate.detected_at,
        }));
      } catch (error) {
        if (error instanceof Error && error.message.includes("Cannot replace immutable Review")) {
          throw new PersonalContextError("invalid_request", HttpStatus.CONFLICT, error.message);
        }
        throw error;
      }
    }
    return detected;
  }

  async getReview(reviewId: string) {
    const review = await this.runtime.requireHost().get("reviews").getReview(this.runtime.orgId(), requiredString(reviewId, "review_id"));
    if (!review) throw new PersonalContextError("not_found", HttpStatus.NOT_FOUND, "Review was not found");
    return review;
  }

  async createStandardGapFromReview(reviewId: string, input: unknown): Promise<StandardGapRecord> {
    const body = strictBody(input, new Set(["summary", "proposed_uncertainty"]));
    const review = await this.getReview(reviewId);
    if (review.result !== "falsified" || !["open_gap", "revise_standard"].includes(review.recommended_action)) {
      throw new PersonalContextError("invalid_request", HttpStatus.CONFLICT, "Review does not recommend a StandardGap");
    }
    return this.putStandardGap({
      source_kind: "review",
      source_ref: review.id,
      summary: requiredString(body.summary, "summary"),
      proposed_uncertainty: requiredString(body.proposed_uncertainty, "proposed_uncertainty"),
    });
  }

  async createManualStandardGap(input: unknown): Promise<StandardGapRecord> {
    const body = strictBody(input, new Set(["client_request_id", "summary", "proposed_uncertainty"]));
    return this.putStandardGap({
      source_kind: "manual",
      source_ref: requiredString(body.client_request_id, "client_request_id"),
      summary: requiredString(body.summary, "summary"),
      proposed_uncertainty: requiredString(body.proposed_uncertainty, "proposed_uncertainty"),
    });
  }

  async listStandardGaps(status?: string) {
    return this.runtime.requireHost().get("standard-gaps").listStandardGaps({
      org_id: this.runtime.orgId(),
      ...(status ? { status: standardGapStatus(status) } : {}),
      limit: 100,
    });
  }

  async getStandardGap(gapId: string) {
    const gap = await this.runtime.requireHost().get("standard-gaps").getStandardGap(this.runtime.orgId(), requiredString(gapId, "gap_id"));
    if (!gap) throw new PersonalContextError("not_found", HttpStatus.NOT_FOUND, "StandardGap was not found");
    return gap;
  }

  async convertStandardGap(gapId: string, input: unknown) {
    const body = strictBody(input, new Set([
      "kind", "title", "summary", "rights_level", "boundary", "context_snapshot_id",
      "standard_id", "version_id", "evidence",
    ]));
    const gap = await this.getStandardGap(gapId);
    const kind = requiredString(body.kind, "kind");
    if (!["new_standard", "revise_standard"].includes(kind)) {
      throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "StandardGap can convert only to a Standard Proposal");
    }
    const snapshotId = requiredString(body.context_snapshot_id, "context_snapshot_id");
    const sourceReview = gap.source_kind === "review" ? await this.getReview(gap.source_ref) : null;
    if (sourceReview && sourceReview.context_snapshot_id !== snapshotId) {
      throw new PersonalContextError("invalid_request", HttpStatus.CONFLICT, "Review-sourced StandardGap must preserve the Review snapshot");
    }
    if (!await this.runtime.requireHost().get("context-artifacts").getSnapshot(this.runtime.orgId(), snapshotId)) {
      throw new PersonalContextError("not_found", HttpStatus.NOT_FOUND, "Context snapshot was not found");
    }
    const evidence = proposalEvidence(body.evidence);
    for (const item of evidence) {
      if (!item.uri_or_ref.startsWith("event:")) continue;
      if (!await this.runtime.requireHost().get("authority").getEvent(this.runtime.orgId(), item.uri_or_ref.slice("event:".length))) {
        throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "Proposal evidence Event was not found");
      }
    }
    evidence.unshift({ kind: "document", uri_or_ref: `standard-gap:${gap.id}` });
    let bindings: ProposalRecord["standard_bindings"] = [];
    if (kind === "revise_standard") {
      const standardId = requiredString(body.standard_id, "standard_id");
      const versionId = requiredString(body.version_id, "version_id");
      const standard = await this.runtime.requireHost().get("standards").getStandard(this.runtime.orgId(), standardId);
      const version = await this.runtime.requireHost().get("standards").getStandardVersion(this.runtime.orgId(), versionId);
      if (!standard || !version || version.standard_id !== standard.id) {
        throw new PersonalContextError("invalid_request", HttpStatus.CONFLICT, "Revision StandardVersion was not found");
      }
      if (sourceReview?.subject_kind === "agent_run") {
        const sourceRun = await this.getAgentRun(sourceReview.subject_id);
        if (!sourceRun.standard_bindings.some((binding) =>
          binding.standard_id === standard.id && binding.version_id === version.id
        )) {
          throw new PersonalContextError("invalid_request", HttpStatus.CONFLICT, "Revision target is outside the reviewed AgentRun bindings");
        }
      }
      if (sourceReview?.subject_kind === "decision") {
        const sourceDecision = await this.getDecision(sourceReview.subject_id);
        if (!sourceDecision.standard_bindings.some((binding) =>
          binding.standard_id === standard.id && binding.version_id === version.id
        )) {
          throw new PersonalContextError("invalid_request", HttpStatus.CONFLICT, "Revision target is outside the reviewed Decision bindings");
        }
      }
      if (sourceReview?.subject_kind === "standard_version" && sourceReview.subject_id !== version.id) {
        throw new PersonalContextError("invalid_request", HttpStatus.CONFLICT, "Revision target is outside the reviewed StandardVersion");
      }
      if (gap.status === "open"
        && (standard.current_version_id !== version.id || ["draft", "deprecated"].includes(version.status))) {
        throw new PersonalContextError("invalid_request", HttpStatus.CONFLICT, "Revision must pin the current published StandardVersion");
      }
      bindings = [{ standard_id: standard.id, version_id: version.id }];
    } else if (body.standard_id !== undefined || body.version_id !== undefined) {
      throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "New Standard Proposal cannot set a target version");
    }
    const now = new Date().toISOString();
    const proposal: ProposalRecord = {
      schema_version: PROPOSAL_SCHEMA_VERSION,
      id: `proposal:${hashCanonicalContext([this.runtime.orgId(), gap.id])}`,
      org_id: this.runtime.orgId(),
      kind: kind as "new_standard" | "revise_standard",
      title: requiredString(body.title, "title"),
      summary: requiredString(body.summary, "summary"),
      status: "draft",
      author: { actor_type: "human", actor_id: this.runtime.orgId() },
      rights_level: optionalRightsLevel(body.rights_level),
      boundary: requiredString(body.boundary, "boundary"),
      context_snapshot_id: snapshotId,
      standard_bindings: bindings,
      single_uncertainty: gap.proposed_uncertainty,
      evidence,
      gap_id: gap.id,
      created_at: now,
      updated_at: now,
    };
    try {
      return await this.runtime.requireHost().get("standard-gaps").convertStandardGap({
        org_id: this.runtime.orgId(), gap_id: gap.id, proposal,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Invalid StandardGap conversion";
      throw new PersonalContextError("invalid_request", HttpStatus.CONFLICT, message);
    }
  }

  async dismissStandardGap(gapId: string) {
    try {
      const gap = await this.runtime.requireHost().get("standard-gaps").dismissStandardGap({
        org_id: this.runtime.orgId(), gap_id: requiredString(gapId, "gap_id"),
        dismissed_at: new Date().toISOString(),
      });
      if (!gap) throw new PersonalContextError("not_found", HttpStatus.NOT_FOUND, "StandardGap was not found");
      return gap;
    } catch (error) {
      if (error instanceof PersonalContextError) throw error;
      throw new PersonalContextError("invalid_request", HttpStatus.CONFLICT, error instanceof Error ? error.message : "Invalid StandardGap dismissal");
    }
  }

  private async putStandardGap(input: {
    source_kind: "review" | "manual";
    source_ref: string;
    summary: string;
    proposed_uncertainty: string;
  }): Promise<StandardGapRecord> {
    const now = new Date().toISOString();
    try {
      return await this.runtime.requireHost().get("standard-gaps").putStandardGap({
        schema_version: STANDARD_GAP_SCHEMA_VERSION,
        id: `standard-gap:${hashCanonicalContext([this.runtime.orgId(), input.source_kind, input.source_ref])}`,
        org_id: this.runtime.orgId(),
        summary: input.summary,
        source_kind: input.source_kind,
        source_ref: input.source_ref,
        proposed_uncertainty: input.proposed_uncertainty,
        status: "open",
        created_by: { actor_type: "human", actor_id: this.runtime.orgId() },
        created_at: now,
        updated_at: now,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Invalid StandardGap";
      const status = message.includes("Cannot replace") ? HttpStatus.CONFLICT : HttpStatus.BAD_REQUEST;
      throw new PersonalContextError("invalid_request", status, message);
    }
  }

  async createHandoff(input: unknown): Promise<HandoffRecord> {
    const body = strictBody(input, new Set([
      "client_request_id", "direction", "agent_id", "reason", "proposal_id",
      "decision_id", "context_snapshot_id", "standard_bindings", "payload",
    ]));
    const direction = handoffDirection(body.direction);
    const agentId = requiredString(body.agent_id, "agent_id");
    const snapshotId = requiredString(body.context_snapshot_id, "context_snapshot_id");
    if (!await this.runtime.requireHost().get("context-artifacts").getSnapshot(this.runtime.orgId(), snapshotId)) {
      throw new PersonalContextError("not_found", HttpStatus.NOT_FOUND, "Context snapshot was not found");
    }
    const proposalId = optionalString(body.proposal_id);
    const proposal = proposalId
      ? await this.runtime.requireHost().get("proposals").getProposal(this.runtime.orgId(), proposalId)
      : null;
    if (proposalId && !proposal) {
      throw new PersonalContextError("not_found", HttpStatus.NOT_FOUND, "Proposal was not found");
    }
    const decisionId = optionalString(body.decision_id);
    const decision = decisionId
      ? await this.runtime.requireHost().get("decisions").getDecision(this.runtime.orgId(), decisionId)
      : null;
    if (decisionId && !decision) {
      throw new PersonalContextError("not_found", HttpStatus.NOT_FOUND, "Decision was not found");
    }
    if (proposal && decision && decision.proposal_id !== proposal.id) {
      throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "Handoff Proposal and Decision do not refer to the same outcome");
    }
    const clientRequestId = requiredString(body.client_request_id, "client_request_id");
    const handoffs = this.runtime.requireHost().get("handoffs");
    const id = `handoff:${hashCanonicalContext([this.runtime.orgId(), clientRequestId])}`;
    const existing = await handoffs.getHandoff(this.runtime.orgId(), id);
    const human = { actor_type: "human" as const, actor_id: this.runtime.orgId() };
    const agent = { actor_type: "agent" as const, actor_id: agentId };
    const handoff: HandoffRecord = {
      schema_version: HANDOFF_SCHEMA_VERSION,
      id,
      org_id: this.runtime.orgId(),
      direction,
      from: direction === "human_to_agent" ? human : agent,
      to: direction === "human_to_agent" ? agent : human,
      reason: handoffReason(body.reason),
      ...(proposalId ? { proposal_id: proposalId } : {}),
      ...(decisionId ? { decision_id: decisionId } : {}),
      context_snapshot_id: snapshotId,
      standard_bindings: standardBindings(body.standard_bindings),
      payload: handoffPayload(body.payload),
      status: "open",
      created_at: existing?.created_at ?? new Date().toISOString(),
    };
    try {
      return await handoffs.putHandoff(handoff);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Invalid Handoff";
      const status = message.includes("Cannot replace") ? HttpStatus.CONFLICT : HttpStatus.BAD_REQUEST;
      throw new PersonalContextError("invalid_request", status, message);
    }
  }

  async listHandoffs(status?: string, direction?: string) {
    return this.runtime.requireHost().get("handoffs").listHandoffs({
      org_id: this.runtime.orgId(),
      ...(status ? { status: handoffStatus(status) } : {}),
      ...(direction ? { direction: handoffDirection(direction) } : {}),
      limit: 100,
    });
  }

  async getHandoff(handoffId: string) {
    const handoff = await this.runtime.requireHost().get("handoffs").getHandoff(this.runtime.orgId(), requiredString(handoffId, "handoff_id"));
    if (!handoff) throw new PersonalContextError("not_found", HttpStatus.NOT_FOUND, "Handoff was not found");
    return handoff;
  }

  async transitionHandoff(handoffId: string, status: Exclude<HandoffStatus, "open">) {
    try {
      const handoff = await this.runtime.requireHost().get("handoffs").transitionHandoff({
        org_id: this.runtime.orgId(), handoff_id: requiredString(handoffId, "handoff_id"),
        status, transitioned_at: new Date().toISOString(),
      });
      if (!handoff) throw new PersonalContextError("not_found", HttpStatus.NOT_FOUND, "Handoff was not found");
      return handoff;
    } catch (error) {
      if (error instanceof PersonalContextError) throw error;
      throw new PersonalContextError("invalid_request", HttpStatus.CONFLICT, error instanceof Error ? error.message : "Invalid Handoff transition");
    }
  }

  async createAgentRun(input: unknown): Promise<AgentRunRecord> {
    const body = strictBody(input, new Set([
      "client_request_id", "agent_id", "intent", "context_snapshot_id", "standard_bindings", "input",
    ]));
    const snapshotId = requiredString(body.context_snapshot_id, "context_snapshot_id");
    if (!await this.runtime.requireHost().get("context-artifacts").getSnapshot(this.runtime.orgId(), snapshotId)) {
      throw new PersonalContextError("not_found", HttpStatus.NOT_FOUND, "Context snapshot was not found");
    }
    const bindings = standardBindings(body.standard_bindings);
    if (bindings.length === 0) {
      throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "AgentRun requires at least one StandardVersion binding");
    }
    const runs = this.runtime.requireHost().get("agent-runs");
    const id = `agent-run:${hashCanonicalContext([this.runtime.orgId(), requiredString(body.client_request_id, "client_request_id")])}`;
    const existing = await runs.getAgentRun(this.runtime.orgId(), id);
    for (const binding of bindings) {
      const standard = await this.runtime.requireHost().get("standards").getStandard(this.runtime.orgId(), binding.standard_id);
      const version = await this.runtime.requireHost().get("standards").getStandardVersion(this.runtime.orgId(), binding.version_id);
      if (!standard || !version || version.standard_id !== standard.id
        || (!existing && !["trial", "active"].includes(version.status))) {
        throw new PersonalContextError("invalid_request", HttpStatus.CONFLICT, "AgentRun binding must pin a published StandardVersion");
      }
    }
    const run: AgentRunRecord = {
      schema_version: AGENT_RUN_SCHEMA_VERSION,
      id,
      org_id: this.runtime.orgId(),
      agent: { actor_type: "agent", actor_id: requiredString(body.agent_id, "agent_id") },
      on_behalf_of: { actor_type: "human", actor_id: this.runtime.orgId() },
      intent: requiredString(body.intent, "intent"),
      status: "queued",
      context_snapshot_id: snapshotId,
      standard_bindings: bindings,
      input: jsonObject(body.input, "input"),
      created_at: existing?.created_at ?? new Date().toISOString(),
    };
    let persisted: AgentRunRecord;
    try {
      persisted = await runs.putAgentRun(run);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Invalid AgentRun";
      const status = message.includes("Cannot replace") ? HttpStatus.CONFLICT : HttpStatus.BAD_REQUEST;
      throw new PersonalContextError("invalid_request", status, message);
    }
    await this.projectStandardUsageBestEffort({
      org_id: this.runtime.orgId(), source_kind: "agent_run", source_id: persisted.id,
    });
    return persisted;
  }

  async listAgentRuns(status?: string) {
    return this.runtime.requireHost().get("agent-runs").listAgentRuns({
      org_id: this.runtime.orgId(),
      ...(status ? { status: agentRunStatus(status) } : {}),
      limit: 100,
    });
  }

  async getAgentRun(runId: string) {
    const run = await this.runtime.requireHost().get("agent-runs").getAgentRun(this.runtime.orgId(), requiredString(runId, "run_id"));
    if (!run) throw new PersonalContextError("not_found", HttpStatus.NOT_FOUND, "AgentRun was not found");
    return run;
  }

  async projectAgentRunUsage(runId: string) {
    const run = await this.getAgentRun(runId);
    return this.runtime.requireHost().get("standard-usage").projectStandardUsage({
      org_id: this.runtime.orgId(), source_kind: "agent_run", source_id: run.id,
    });
  }

  async startAgentRun(runId: string) {
    return this.mutateAgentRun(() => this.runtime.requireHost().get("agent-runs").startAgentRun({
      org_id: this.runtime.orgId(), run_id: requiredString(runId, "run_id"),
      started_at: new Date().toISOString(),
    }));
  }

  async settleAgentRun(runId: string, input: unknown) {
    const body = strictBody(input, new Set(["status", "output"]));
    const status = requiredString(body.status, "status");
    if (!['succeeded', 'failed'].includes(status)) {
      throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "AgentRun settlement status must be succeeded or failed");
    }
    return this.mutateAgentRun(() => this.runtime.requireHost().get("agent-runs").settleAgentRun({
      org_id: this.runtime.orgId(), run_id: requiredString(runId, "run_id"),
      status: status as "succeeded" | "failed", output: agentRunOutput(body.output),
      finished_at: new Date().toISOString(),
    }));
  }

  async handoffAgentRun(runId: string, input: unknown) {
    const body = strictBody(input, new Set(["reason", "payload"]));
    const run = await this.getAgentRun(runId);
    if (!run.on_behalf_of) {
      throw new PersonalContextError("invalid_request", HttpStatus.CONFLICT, "AgentRun has no human principal for Handoff");
    }
    const at = new Date().toISOString();
    const reason = handoffReason(body.reason);
    if (!["standard_uncovered", "evidence_conflict", "permission_denied", "acceptance_failed", "escalation_boundary"].includes(reason)) {
      throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "AgentRun Handoff requires an Agent-to-Human reason");
    }
    const handoff: HandoffRecord = {
      schema_version: HANDOFF_SCHEMA_VERSION,
      id: `handoff:${hashCanonicalContext([this.runtime.orgId(), run.id])}`,
      org_id: this.runtime.orgId(),
      direction: "agent_to_human",
      from: run.agent,
      to: run.on_behalf_of,
      reason,
      agent_run_id: run.id,
      context_snapshot_id: run.context_snapshot_id,
      standard_bindings: run.standard_bindings,
      payload: handoffPayload(body.payload),
      status: "open",
      created_at: at,
    };
    try {
      return await this.runtime.requireHost().get("agent-runs").handoffAgentRun({
        org_id: this.runtime.orgId(), run_id: run.id, handoff, handed_off_at: at,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Invalid AgentRun Handoff";
      const status = message.includes("Cannot replace") ? HttpStatus.CONFLICT : HttpStatus.BAD_REQUEST;
      throw new PersonalContextError("invalid_request", status, message);
    }
  }

  async cancelAgentRun(runId: string) {
    return this.mutateAgentRun(() => this.runtime.requireHost().get("agent-runs").cancelAgentRun({
      org_id: this.runtime.orgId(), run_id: requiredString(runId, "run_id"),
      cancelled_at: new Date().toISOString(),
    }));
  }

  private async mutateAgentRun(run: () => Promise<AgentRunRecord | null>): Promise<AgentRunRecord> {
    try {
      const result = await run();
      if (!result) throw new PersonalContextError("not_found", HttpStatus.NOT_FOUND, "AgentRun was not found");
      return result;
    } catch (error) {
      if (error instanceof PersonalContextError) throw error;
      throw new PersonalContextError("invalid_request", HttpStatus.CONFLICT, error instanceof Error ? error.message : "Invalid AgentRun transition");
    }
  }

  private async projectStandardUsageBestEffort(input: {
    org_id: string;
    source_kind: "decision" | "agent_run";
    source_id: string;
  }): Promise<void> {
    try {
      await this.runtime.requireHost().get("standard-usage").projectStandardUsage(input);
    } catch {
      // The source is authority; explicit repair can rebuild this derived ledger.
    }
  }

  async commitProposalStandardVersion(proposalId: string, input: unknown) {
    const body = strictBody(input, new Set([
      "slug", "title", "layer", "scope", "target_standard_id", "supersedes_version_id",
      "version", "condition", "action", "acceptance", "boundary", "revision_trigger",
      "gate", "trial",
    ]));
    const proposal = await this.getProposal(proposalId);
    if (!["new_standard", "revise_standard"].includes(proposal.kind)
      || !["in_review", "accepted"].includes(proposal.status) || !proposal.single_uncertainty) {
      throw new PersonalContextError("invalid_request", HttpStatus.CONFLICT, "StandardVersion commit requires an in-review Standard Proposal");
    }
    const now = new Date().toISOString();
    let standard: StandardRecord | undefined;
    let standardId: string;
    let supersedesVersionId: string | undefined;
    if (proposal.kind === "new_standard") {
      if (body.target_standard_id !== undefined || body.supersedes_version_id !== undefined) {
        throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "New Standard cannot set target or superseded version");
      }
      const slug = requiredString(body.slug, "slug");
      standardId = `standard:${hashCanonicalContext([this.runtime.orgId(), slug])}`;
      standard = {
        schema_version: STANDARD_SCHEMA_VERSION,
        id: standardId,
        org_id: this.runtime.orgId(),
        slug,
        title: requiredString(body.title, "title"),
        layer: standardLayer(body.layer),
        scope: standardScope(body.scope, this.runtime.orgId()),
        created_at: now,
        created_by: proposal.author,
        citation_count: 0,
      };
    } else {
      if (body.slug !== undefined || body.title !== undefined || body.layer !== undefined || body.scope !== undefined) {
        throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "Revised StandardVersion cannot replace Standard identity");
      }
      standardId = requiredString(body.target_standard_id, "target_standard_id");
      if (!await this.runtime.requireHost().get("standards").getStandard(this.runtime.orgId(), standardId)) {
        throw new PersonalContextError("not_found", HttpStatus.NOT_FOUND, "Standard was not found");
      }
      supersedesVersionId = requiredString(body.supersedes_version_id, "supersedes_version_id");
      if (!proposal.standard_bindings.some((binding) =>
        binding.standard_id === standardId && binding.version_id === supersedesVersionId
      )) {
        throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "Revision Proposal must pin the superseded StandardVersion");
      }
    }
    const gate = iterationGate(body.gate);
    if (gate.single_uncertainty !== proposal.single_uncertainty) {
      throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "IterationGate must preserve the Proposal uncertainty");
    }
    const versionBody = {
      condition: requiredString(body.condition, "condition"),
      action: requiredString(body.action, "action"),
      acceptance: requiredString(body.acceptance, "acceptance"),
      boundary: requiredString(body.boundary, "boundary"),
      revision_trigger: requiredString(body.revision_trigger, "revision_trigger"),
    };
    const version: StandardVersionRecord = {
      schema_version: STANDARD_VERSION_SCHEMA_VERSION,
      id: `standard-version:${hashCanonicalContext([this.runtime.orgId(), proposal.id])}`,
      org_id: this.runtime.orgId(),
      standard_id: standardId,
      proposal_id: proposal.id,
      version: requiredString(body.version, "version"),
      status: "draft",
      ...versionBody,
      gate,
      ...(body.trial === undefined ? {} : { trial: trialConfig(body.trial, this.runtime.orgId()) }),
      ...(supersedesVersionId ? { supersedes_version_id: supersedesVersionId } : {}),
      body_hash: hashStandardVersionBody(versionBody),
      created_at: now,
    };
    try {
      return await this.runtime.requireHost().get("standards").commitProposalStandardVersion({
        org_id: this.runtime.orgId(), proposal_id: proposal.id, ...(standard ? { standard } : {}), version,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Invalid StandardVersion commit";
      const status = /Cannot replace|UNIQUE|duplicate|in-review/.test(message) ? HttpStatus.CONFLICT : HttpStatus.BAD_REQUEST;
      throw new PersonalContextError("invalid_request", status, message);
    }
  }

  async listStandards() {
    return this.runtime.requireHost().get("standards").listStandards({ org_id: this.runtime.orgId(), limit: 100 });
  }

  async listStandardHealthCandidates(
    observedAt?: string,
    staleAfterDays?: string,
    afterCreatedAt?: string,
    afterId?: string,
    limit?: string,
  ) {
    const observed = observedAt === undefined
      ? new Date().toISOString()
      : requiredTimestamp(observedAt, "observed_at");
    const staleDays = querySafeInteger(staleAfterDays, "stale_after_days", 90, 1, 3_650);
    const pageLimit = querySafeInteger(limit, "limit", 100, 1, 100);
    if (!!afterCreatedAt !== !!afterId) {
      throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "Standard health cursor requires after_created_at and after_id");
    }
    const cursorCreatedAt = afterCreatedAt === undefined
      ? undefined
      : requiredTimestamp(afterCreatedAt, "after_created_at");
    const standards = await this.runtime.requireHost().get("standards").listStandards({
      org_id: this.runtime.orgId(), limit: pageLimit + 1,
      ...(cursorCreatedAt ? { after_created_at: cursorCreatedAt, after_id: requiredString(afterId, "after_id") } : {}),
    });
    const page = standards.slice(0, pageLimit);
    const observations = [];
    for (const standard of page) {
      if (!standard.current_version_id) continue;
      const version = await this.runtime.requireHost().get("standards").getStandardVersion(
        this.runtime.orgId(), standard.current_version_id,
      );
      if (!version) throw new Error("Standard current version was not found");
      const totalUsageCount = await this.runtime.requireHost().get("standard-usage").countStandardUsage({
        org_id: this.runtime.orgId(), standard_id: standard.id,
      });
      const currentVersionUsageCount = await this.runtime.requireHost().get("standard-usage").countStandardUsage({
        org_id: this.runtime.orgId(), standard_id: standard.id, version_id: version.id,
      });
      const [latestUsage] = await this.runtime.requireHost().get("standard-usage").listStandardUsage({
        org_id: this.runtime.orgId(), standard_id: standard.id, version_id: version.id,
        newest_first: true, limit: 1,
      });
      observations.push({
        standard,
        current_version: version,
        total_usage_count: totalUsageCount,
        current_version_usage_count: currentVersionUsageCount,
        ...(latestUsage ? { latest_usage: latestUsage } : {}),
      });
    }
    const next = standards.length > pageLimit ? page.at(-1) : undefined;
    return {
      candidates: detectStandardHealth(observations, {
        observed_at: observed,
        stale_after_days: staleDays,
      }),
      next_after: next ? { created_at: next.created_at, id: next.id } : null,
    };
  }

  async getStandard(standardId: string) {
    const standard = await this.runtime.requireHost().get("standards").getStandard(this.runtime.orgId(), requiredString(standardId, "standard_id"));
    if (!standard) throw new PersonalContextError("not_found", HttpStatus.NOT_FOUND, "Standard was not found");
    return standard;
  }

  async listStandardVersions(standardId: string) {
    const standard = await this.getStandard(standardId);
    return this.runtime.requireHost().get("standards").listStandardVersions({
      org_id: this.runtime.orgId(), standard_id: standard.id, limit: 100,
    });
  }

  async listStandardUsage(standardId: string, versionId?: string, sourceKind?: string) {
    const standard = await this.getStandard(standardId);
    if (versionId) {
      const version = await this.getStandardVersion(versionId);
      if (version.standard_id !== standard.id) {
        throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "StandardVersion does not belong to Standard");
      }
    }
    return this.runtime.requireHost().get("standard-usage").listStandardUsage({
      org_id: this.runtime.orgId(),
      standard_id: standard.id,
      ...(versionId ? { version_id: versionId } : {}),
      ...(sourceKind ? { source_kind: standardUsageSourceKind(sourceKind) } : {}),
      limit: 100,
    });
  }

  async getStandardVersion(versionId: string) {
    const version = await this.runtime.requireHost().get("standards").getStandardVersion(this.runtime.orgId(), requiredString(versionId, "version_id"));
    if (!version) throw new PersonalContextError("not_found", HttpStatus.NOT_FOUND, "StandardVersion was not found");
    return version;
  }

  async transitionStandardVersion(versionId: string, status: Exclude<StandardVersionStatus, "draft">, input: unknown) {
    const allowed = status === "trial" ? new Set<string>()
      : status === "active" ? new Set(["upgrade_evidence"])
        : new Set(["deprecation_evidence", "superseded_by_version_id"]);
    const body = strictBody(input, allowed);
    const upgradeEvidence = body.upgrade_evidence === undefined ? undefined : upgradeEvidenceInput(body.upgrade_evidence);
    const deprecationEvidence = body.deprecation_evidence === undefined ? undefined : proposalEvidence(body.deprecation_evidence);
    if (deprecationEvidence) {
      for (const item of deprecationEvidence) {
        if (!item.uri_or_ref.startsWith("event:")) continue;
        if (!await this.runtime.requireHost().get("authority").getEvent(this.runtime.orgId(), item.uri_or_ref.slice("event:".length))) {
          throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "Deprecation evidence Event was not found");
        }
      }
    }
    try {
      const version = await this.runtime.requireHost().get("standards").transitionStandardVersion({
        org_id: this.runtime.orgId(), version_id: requiredString(versionId, "version_id"),
        status, actor: { actor_type: "human", actor_id: this.runtime.orgId() },
        transitioned_at: new Date().toISOString(),
        ...(upgradeEvidence ? { upgrade_evidence: upgradeEvidence } : {}),
        ...(deprecationEvidence ? { deprecation_evidence: deprecationEvidence } : {}),
        ...(body.superseded_by_version_id === undefined ? {} : {
          superseded_by_version_id: requiredString(body.superseded_by_version_id, "superseded_by_version_id"),
        }),
      });
      if (!version) throw new PersonalContextError("not_found", HttpStatus.NOT_FOUND, "StandardVersion was not found");
      return version;
    } catch (error) {
      if (error instanceof PersonalContextError) throw error;
      throw new PersonalContextError("invalid_request", HttpStatus.CONFLICT, error instanceof Error ? error.message : "Invalid StandardVersion transition");
    }
  }

  async decideArtifact(artifactId: string, input: unknown) {
    const body = strictBody(input, new Set(["status"]));
    const status = requiredString(body.status, "status");
    if (!["accepted", "rejected", "needs_clarify"].includes(status)) {
      throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "Invalid artifact status");
    }
    return this.runtime.requireHost().get("context-artifacts").decideArtifact({
      org_id: this.runtime.orgId(),
      artifact_id: requiredString(artifactId, "artifact_id"),
      status: status as "accepted" | "rejected" | "needs_clarify",
      decided_at: new Date().toISOString(),
    });
  }

  async supersedeArtifact(artifactId: string, input: unknown) {
    const body = strictBody(input, new Set(["replacement_id"]));
    return this.runtime.requireHost().get("context-artifacts").supersedeArtifact({
      org_id: this.runtime.orgId(),
      artifact_id: requiredString(artifactId, "artifact_id"),
      replacement_id: requiredString(body.replacement_id, "replacement_id"),
      decided_at: new Date().toISOString(),
    });
  }

  async replay(input: unknown): Promise<ContextBundle> {
    const body = personalBody(input);
    const request = {
      ...body,
      org_id: this.runtime.orgId(),
      principal: this.principal(),
    } as unknown as ContextReplayRequest;
    return this.runContext(() => this.runtime.requireHost().get("context").replay(request));
  }

  async ask(input: unknown): Promise<ContextAnswerResult> {
    const body = strictBody(input, ASK_KEYS);
    const question = requiredString(body.question, "question");
    const request = this.contextRequest({
      consumer_id: body.consumer_id ?? "personal-context-ask",
      purpose: body.purpose ?? "answer an authorized context question",
      allowed_uses: ["display", "reason"],
      query: question,
      anchors: body.anchors,
      filters: body.filters,
      temporal: body.temporal ?? { mode: "current" },
      budget: body.budget ?? {
        profile: "personal-ask-v1",
        max_tokens: 4_000,
        max_items: 20,
        max_raw_evidence: 20,
      },
      requested_kinds: body.requested_kinds ?? ["event"],
    });
    try {
      const host = this.runtime.requireHost();
      return await this.runContext(() => new ContextQuestionAnswerer(
        host.get("context"),
        host.get("model"),
      ).ask(request, question));
    } catch (error) {
      if (error instanceof PersonalContextError) {
        throw error;
      }
      if (error instanceof ContextQuestionError) {
        const status = error.code === "invalid_question"
          ? HttpStatus.BAD_REQUEST
          : error.code === "no_context"
            ? HttpStatus.UNPROCESSABLE_ENTITY
            : HttpStatus.BAD_GATEWAY;
        throw new PersonalContextError(
          error.code === "invalid_question" ? "invalid_request" : error.code,
          status,
          error.message,
        );
      }
      throw modelError(error);
    }
  }

  private contextRequest(input: unknown): ContextRequest {
    const body = personalBody(input);
    return {
      ...body,
      schema_version: "1.0",
      id: randomUUID(),
      org_id: this.runtime.orgId(),
      principal: this.principal(),
    } as unknown as ContextRequest;
  }

  private principal() {
    return { actor_type: "human" as const, actor_id: this.runtime.orgId() };
  }

  private async filtersForSearch(body: unknown, appClass: SearchAppClass): Promise<unknown> {
    if (!body || typeof body !== "object" || Array.isArray(body)) return body;
    const record = { ...(body as Record<string, unknown>) };
    const hasFilters = Object.prototype.hasOwnProperty.call(record, "filters");
    const requested = hasFilters ? stripAppScope(record.filters) : undefined;
    // An explicit empty object is invalid. Replacing it with the server scope
    // would turn a rejected request into a successful search.
    if (!isFilterRecord(requested) || (requested !== undefined && Object.keys(requested).length === 0)) {
      return { ...record, filters: requested };
    }
    const filters = await applySearchAppClass(
      this.runtime,
      this.drivers,
      requested,
      appClass,
    );
    if (filters === undefined) {
      delete record.filters;
      return record;
    }
    return { ...record, filters };
  }

  private async runContext<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof EmbeddingError && (error.code === "invalid_input" || error.code === "input_too_large")) {
        throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "Query exceeds embedding input limits or is invalid");
      }
      if (error instanceof Error && "code" in error && typeof error.code === "string" &&
        ["SQLITE_BUSY", "SQLITE_LOCKED", "SQLITE_IOERR", "SQLITE_CORRUPT", "SQLITE_NOTADB",
          "SQLITE_CANTOPEN", "ECONNREFUSED", "ECONNRESET", "EPIPE", "ETIMEDOUT"].includes(error.code)) {
        console.warn("context source unavailable", error.code);
        throw new PersonalContextError("retrieval_unavailable", HttpStatus.SERVICE_UNAVAILABLE,
          "Context source is unavailable; retry the request");
      }
      if (!(error instanceof ContextEngineError)) {
        throw error;
      }
      if (error.code === "source_boundary" || error.code === "invalid_candidate") {
        console.warn("context retrieval unavailable", error.code, error.message);
        throw new PersonalContextError("retrieval_unavailable", HttpStatus.SERVICE_UNAVAILABLE,
          "Context retrieval changed or is unavailable; retry the request");
      }
      const status = error.code === "not_found"
        ? HttpStatus.NOT_FOUND
        : error.code === "replay_forbidden"
          ? HttpStatus.FORBIDDEN
          : HttpStatus.BAD_REQUEST;
      throw new PersonalContextError(
        error.code === "not_found" || error.code === "replay_forbidden"
          ? error.code
          : "invalid_request",
        status,
        error.message,
      );
    }
  }
}

function personalBody(input: unknown): Record<string, unknown> {
  const body = asRecord(input);
  for (const key of FORBIDDEN_PERSONAL_KEYS) {
    if (Object.prototype.hasOwnProperty.call(body, key)) {
      throw new PersonalContextError(
        "invalid_request",
        HttpStatus.BAD_REQUEST,
        `${key} is controlled by the personal authority boundary`,
      );
    }
  }
  return body;
}

function strictBody(input: unknown, allowed: ReadonlySet<string>): Record<string, unknown> {
  const body = personalBody(input);
  const unexpected = Object.keys(body).find((key) => !allowed.has(key));
  if (unexpected) {
    throw new PersonalContextError(
      "invalid_request",
      HttpStatus.BAD_REQUEST,
      `Unexpected field: ${unexpected}`,
    );
  }
  return body;
}

function boundedInteger(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new PersonalContextError(
      "invalid_request",
      HttpStatus.BAD_REQUEST,
      `${field} must be an integer from ${min} to ${max}`,
    );
  }
  return value;
}

function searchWindowSegments(
  messages: Array<{ occurred_at: string; event_id: string }>,
  gaps: Array<{ after: ContextSearchAfter; before: ContextSearchAfter }>,
): SearchWindowSegment[] {
  const gapBefore = new Set(gaps.map((gap) => gap.before.event_id));
  const segments: SearchWindowSegment[] = [];
  for (const message of messages) {
    const boundary = { occurred_at: message.occurred_at, event_id: message.event_id };
    const current = segments.at(-1);
    if (!current || gapBefore.has(message.event_id)) {
      segments.push({ first: boundary, last: boundary });
    } else {
      current.last = boundary;
    }
  }
  return segments;
}

function mergeSearchWindowSegments(segments: SearchWindowSegment[]): SearchWindowSegment[] {
  const key = (boundary: ContextSearchAfter) => `${boundary.occurred_at}\u0000${boundary.event_id}`;
  const sorted = segments
    .map((segment) => ({ first: { ...segment.first }, last: { ...segment.last } }))
    .sort((left, right) => key(left.first).localeCompare(key(right.first)));
  const merged: SearchWindowSegment[] = [];
  for (const segment of sorted) {
    const previous = merged.at(-1);
    if (!previous || key(segment.first) > key(previous.last)) {
      merged.push(segment);
    } else if (key(segment.last) > key(previous.last)) {
      previous.last = segment.last;
    }
  }
  return merged;
}

function contextBoundary(event: ContextAuthorityRead["events"][number]) {
  return { occurred_at: event.occurred_at, event_id: event.id };
}

function stringAttribute(
  attrs: ContextAuthorityRead["events"][number]["attrs"],
  key: string,
): string | undefined {
  const value = attrs?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function expansionSummary(returnedMessages: number, maxMessages: number) {
  return {
    returned_messages: returnedMessages,
    max_messages: maxMessages,
    message_content: "complete_or_explicitly_omitted" as const,
    local_read_scope: "bounded" as const,
    source_sync: "unknown" as const,
  };
}

function contextChanged(): PersonalContextError {
  return new PersonalContextError(
    "context_changed",
    HttpStatus.CONFLICT,
    "Search results changed while expanding context; search again",
  );
}

function searchContinuationFingerprint(value: unknown): string {
  return createHash("sha256").update(canonicalContextJson(value)).digest("hex");
}

function encodeSearchCursor(id: string, offset: number): string {
  return Buffer.from(JSON.stringify({ v: 1, id, offset }), "utf8").toString("base64url");
}

function decodeSearchCursor(cursor: string): { id: string; offset: number } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as {
      v?: unknown;
      id?: unknown;
      offset?: unknown;
    };
    if (
      parsed.v !== 1
      || typeof parsed.id !== "string"
      || !parsed.id
      || !Number.isSafeInteger(parsed.offset)
    ) {
      throw new Error("invalid");
    }
    return { id: parsed.id, offset: parsed.offset as number };
  } catch {
    throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "Invalid search cursor");
  }
}

function modelError(error: unknown): PersonalContextError {
  if (error instanceof ModelUnavailableError) {
    return new PersonalContextError(
      "model_unavailable",
      HttpStatus.SERVICE_UNAVAILABLE,
      error.message,
    );
  }
  if (error instanceof ModelTimeoutError) {
    return new PersonalContextError("model_timeout", HttpStatus.GATEWAY_TIMEOUT, error.message);
  }
  if (error instanceof ModelUpstreamError) {
    return new PersonalContextError("model_upstream", HttpStatus.BAD_GATEWAY, error.message);
  }
  return new PersonalContextError(
    "model_upstream",
    HttpStatus.BAD_GATEWAY,
    "Model provider request failed",
  );
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new PersonalContextError(
      "invalid_request",
      HttpStatus.BAD_REQUEST,
      `${name} is required`,
    );
  }
  return value.trim();
}


function requiredTimestamp(value: unknown, name: string): string {
  const timestamp = requiredString(value, name);
  if (!/T.*(?:Z|[+-]\d{2}:\d{2})$/.test(timestamp) || Number.isNaN(Date.parse(timestamp))) {
    throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, `${name} must be a timestamp with timezone`);
  }
  return timestamp;
}

function querySafeInteger(
  value: string | undefined,
  name: string,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, `${name} must be an integer from ${minimum} to ${maximum}`);
  }
  return parsed;
}

function proposalKind(value: unknown): "decision" | "new_standard" | "revise_standard" {
  const kind = value === undefined ? "decision" : requiredString(value, "kind");
  if (!["decision", "new_standard", "revise_standard"].includes(kind)) {
    throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "Invalid Proposal kind");
  }
  return kind as "decision" | "new_standard" | "revise_standard";
}

function optionalRightsLevel(value: unknown): ProposalRecord["rights_level"] {
  const level = value === undefined ? "coach" : requiredString(value, "rights_level");
  if (!["direct", "coach", "negotiate", "authorize", "delegate"].includes(level)) {
    throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "Invalid rights_level");
  }
  return level as ProposalRecord["rights_level"];
}

function optionalString(value: unknown): string | undefined {
  return value === undefined ? undefined : requiredString(value, "value");
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (value === true || value === false) return value;
  throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, `${field} must be a boolean`);
}

function standardBindings(value: unknown): ProposalRecord["standard_bindings"] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "standard_bindings must be an array");
  const bindings = value.map((entry) => {
    const binding = asRecord(entry);
    if (Object.keys(binding).some((key) => !["standard_id", "version_id"].includes(key))) {
      throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "Invalid standard binding field");
    }
    return {
      standard_id: requiredString(binding.standard_id, "standard_id"),
      version_id: requiredString(binding.version_id, "version_id"),
    };
  });
  if (new Set(bindings.map(({ standard_id, version_id }) => `${standard_id}\u0000${version_id}`)).size !== bindings.length) {
    throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "standard_bindings must not contain duplicates");
  }
  return bindings;
}

function standardLayer(value: unknown): StandardLayer {
  const layer = requiredString(value, "layer");
  if (!["stable_core", "adjacent", "frontier"].includes(layer)) {
    throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "Invalid Standard layer");
  }
  return layer as StandardLayer;
}

function standardGapStatus(value: unknown): StandardGapStatus {
  const status = requiredString(value, "status");
  if (!["open", "converted", "dismissed"].includes(status)) {
    throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "Invalid StandardGap status");
  }
  return status as StandardGapStatus;
}

function standardUsageSourceKind(value: unknown): "decision" | "agent_run" {
  const kind = requiredString(value, "source_kind");
  if (!["decision", "agent_run"].includes(kind)) {
    throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "Invalid StandardUsage source_kind");
  }
  return kind as "decision" | "agent_run";
}

function agentRunStatus(value: unknown): AgentRunStatus {
  const status = requiredString(value, "status");
  if (!["queued", "running", "succeeded", "failed", "handed_off", "cancelled"].includes(status)) {
    throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "Invalid AgentRun status");
  }
  return status as AgentRunStatus;
}

function agentRunOutput(value: unknown): AgentRunOutput {
  const output = strictNestedBody(value, new Set([
    "summary", "artifacts", "applied_standard_version_ids", "context_snapshot_id",
    "acceptance_check", "exceptions", "confidence",
  ]), "output");
  if (!Array.isArray(output.artifacts)) {
    throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "output.artifacts must be an array");
  }
  const confidence = output.confidence;
  if (confidence !== undefined && (typeof confidence !== "number"
    || !Number.isFinite(confidence) || confidence < 0 || confidence > 1)) {
    throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "output.confidence must be between 0 and 1");
  }
  const acceptanceCheck = requiredString(output.acceptance_check, "acceptance_check");
  if (!["pass", "fail", "not_applicable"].includes(acceptanceCheck)) {
    throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "Invalid AgentRun acceptance_check");
  }
  return {
    summary: requiredString(output.summary, "output.summary"),
    artifacts: output.artifacts.map((artifact) => jsonObject(artifact, "output artifact")),
    applied_standard_version_ids: stringArray(output.applied_standard_version_ids, "applied_standard_version_ids"),
    context_snapshot_id: requiredString(output.context_snapshot_id, "output.context_snapshot_id"),
    acceptance_check: acceptanceCheck as AgentRunOutput["acceptance_check"],
    exceptions: stringArray(output.exceptions, "exceptions"),
    ...(confidence === undefined ? {} : { confidence }),
  };
}

function jsonObject(value: unknown, name: string): Record<string, JsonValue> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, `${name} must be an object`);
  }
  return value as Record<string, JsonValue>;
}

function standardScope(value: unknown, orgId: string): StandardScope {
  const scope = strictNestedBody(value, new Set(["team_ids", "roles", "decision_kinds"]), "scope");
  return standardDomainInput(() => validateStandardScope({
    org_id: orgId,
    team_ids: scope.team_ids === undefined ? [] : stringArray(scope.team_ids, "team_ids"),
    roles: scope.roles === undefined ? [] : stringArray(scope.roles, "roles"),
    decision_kinds: scope.decision_kinds === undefined ? [] : stringArray(scope.decision_kinds, "decision_kinds"),
  }, orgId));
}

function iterationGate(value: unknown): IterationGate {
  const gate = strictNestedBody(value, new Set([
    "single_uncertainty", "target_user_tier", "consensus_hypothesis", "value_metric",
    "cost_budget", "validation_window", "stop_condition", "stable_core_preserved",
    "compat_and_rollback", "upgrade_evidence", "learning_output",
  ]), "gate");
  return standardDomainInput(() => validateIterationGate({
    single_uncertainty: requiredString(gate.single_uncertainty, "single_uncertainty"),
    target_user_tier: requiredString(gate.target_user_tier, "target_user_tier") as IterationGate["target_user_tier"],
    consensus_hypothesis: requiredString(gate.consensus_hypothesis, "consensus_hypothesis"),
    value_metric: requiredString(gate.value_metric, "value_metric"),
    cost_budget: requiredString(gate.cost_budget, "cost_budget"),
    validation_window: requiredString(gate.validation_window, "validation_window"),
    stop_condition: requiredString(gate.stop_condition, "stop_condition"),
    stable_core_preserved: requiredBoolean(gate.stable_core_preserved, "stable_core_preserved"),
    compat_and_rollback: requiredString(gate.compat_and_rollback, "compat_and_rollback"),
    ...(gate.upgrade_evidence === undefined ? {} : { upgrade_evidence: upgradeEvidenceInput(gate.upgrade_evidence) }),
    learning_output: requiredString(gate.learning_output, "learning_output") as IterationGate["learning_output"],
  }));
}

function trialConfig(value: unknown, orgId: string): TrialConfig {
  const trial = strictNestedBody(value, new Set([
    "audience", "starts_at", "ends_at", "success_metric", "stop_condition",
  ]), "trial");
  const audienceBody = strictNestedBody(trial.audience, new Set([
    "team_ids", "roles", "decision_kinds",
  ]), "trial.audience");
  return standardDomainInput(() => validateTrialConfig({
    audience: validateStandardScope({
      org_id: orgId,
      team_ids: audienceBody.team_ids === undefined ? [] : stringArray(audienceBody.team_ids, "team_ids"),
      roles: audienceBody.roles === undefined ? [] : stringArray(audienceBody.roles, "roles"),
      decision_kinds: audienceBody.decision_kinds === undefined ? [] : stringArray(audienceBody.decision_kinds, "decision_kinds"),
    }),
    starts_at: requiredString(trial.starts_at, "starts_at"),
    ...(trial.ends_at === undefined ? {} : { ends_at: requiredString(trial.ends_at, "ends_at") }),
    success_metric: requiredString(trial.success_metric, "success_metric"),
    stop_condition: requiredString(trial.stop_condition, "stop_condition"),
  }));
}

function upgradeEvidenceInput(value: unknown): UpgradeEvidence {
  const evidence = strictNestedBody(value, new Set([
    "core_value_revalidated", "delivery_standardized", "unit_economics_or_roi_ok",
    "next_tier_behavioral_evidence", "rollback_safe", "waiver_reason",
  ]), "upgrade_evidence");
  return standardDomainInput(() => validateUpgradeEvidence({
    core_value_revalidated: requiredBoolean(evidence.core_value_revalidated, "core_value_revalidated"),
    delivery_standardized: requiredBoolean(evidence.delivery_standardized, "delivery_standardized"),
    unit_economics_or_roi_ok: requiredBoolean(evidence.unit_economics_or_roi_ok, "unit_economics_or_roi_ok"),
    next_tier_behavioral_evidence: requiredBoolean(evidence.next_tier_behavioral_evidence, "next_tier_behavioral_evidence"),
    rollback_safe: requiredBoolean(evidence.rollback_safe, "rollback_safe"),
    ...(evidence.waiver_reason === undefined ? {} : { waiver_reason: requiredString(evidence.waiver_reason, "waiver_reason") }),
  }));
}

function strictNestedBody(value: unknown, allowed: ReadonlySet<string>, name: string): Record<string, unknown> {
  const body = asRecord(value);
  const unexpected = Object.keys(body).find((key) => !allowed.has(key));
  if (unexpected) {
    throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, `Unexpected ${name} field: ${unexpected}`);
  }
  return body;
}

function standardDomainInput<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof PersonalContextError) throw error;
    throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, error instanceof Error ? error.message : "Invalid Standard input");
  }
}

function requiredBoolean(value: unknown, name: string): boolean {
  if (typeof value !== "boolean") {
    throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, `${name} must be boolean`);
  }
  return value;
}

function optionalSafeInteger(
  value: unknown,
  name: string,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || (value as number) < minimum || (value as number) > maximum) {
    throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, `${name} must be an integer from ${minimum} to ${maximum}`);
  }
  return value as number;
}

function proposalEvidence(value: unknown): ProposalRecord["evidence"] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "evidence must be a non-empty array");
  }
  return value.map((entry) => {
    const evidence = asRecord(entry);
    if (Object.keys(evidence).some((key) => !["kind", "uri_or_ref", "note", "claim_ids"].includes(key))) {
      throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "Invalid evidence field");
    }
    const kind = requiredString(evidence.kind, "evidence kind");
    if (!["data", "demo", "user_quote", "document", "other"].includes(kind)) {
      throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "Invalid evidence kind");
    }
    const note = optionalString(evidence.note);
    const claimIds = evidence.claim_ids === undefined
      ? undefined
      : stringArray(evidence.claim_ids, "claim_ids");
    return {
      kind: kind as ProposalRecord["evidence"][number]["kind"],
      uri_or_ref: requiredString(evidence.uri_or_ref, "uri_or_ref"),
      ...(note ? { note } : {}),
      ...(claimIds ? { claim_ids: claimIds } : {}),
    };
  });
}

function coDeciders(value: unknown): DecisionRecord["co_deciders"] {
  if (value === undefined) return [];
  return [...new Set(stringArray(value, "co_decider_ids"))]
    .map((actorId) => ({ actor_type: "human" as const, actor_id: actorId }));
}

function reviewResult(value: unknown): ReviewRecord["result"] {
  const result = requiredString(value, "result");
  if (!["validated", "falsified", "inconclusive"].includes(result)) {
    throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "Invalid Review result");
  }
  return result as ReviewRecord["result"];
}

function reviewSeverity(value: unknown): ReviewRecord["severity"] {
  const severity = value === undefined ? "normal" : requiredString(value, "severity");
  if (!["normal", "bad_news"].includes(severity)) {
    throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "Invalid Review severity");
  }
  return severity as ReviewRecord["severity"];
}

function reviewRecommendedAction(value: unknown): ReviewRecord["recommended_action"] {
  const action = value === undefined ? "none" : requiredString(value, "recommended_action");
  if (!["solidify", "revise_standard", "open_gap", "none"].includes(action)) {
    throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "Invalid Review recommended_action");
  }
  return action as ReviewRecord["recommended_action"];
}

function handoffDirection(value: unknown): HandoffDirection {
  const direction = requiredString(value, "direction");
  if (!["agent_to_human", "human_to_agent"].includes(direction)) {
    throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "Invalid Handoff direction");
  }
  return direction as HandoffDirection;
}

function handoffReason(value: unknown): HandoffReason {
  const reason = requiredString(value, "reason");
  if (![
    "standard_uncovered", "evidence_conflict", "permission_denied", "acceptance_failed",
    "escalation_boundary", "approve_proposal", "revise_standard", "enrich_context",
    "set_boundary", "retry_with_binding",
  ].includes(reason)) {
    throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "Invalid Handoff reason");
  }
  return reason as HandoffReason;
}

function handoffStatus(value: unknown): HandoffStatus {
  const status = requiredString(value, "status");
  if (!["open", "acked", "resolved", "cancelled"].includes(status)) {
    throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "Invalid Handoff status");
  }
  return status as HandoffStatus;
}

function handoffPayload(value: unknown): Record<string, JsonValue> {
  const payload = asRecord(value);
  if (Object.keys(payload).length === 0) {
    throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, "Handoff payload must not be empty");
  }
  return payload as Record<string, JsonValue>;
}

function stringArray(value: unknown, name: string): string[] {
  if (!Array.isArray(value)) throw new PersonalContextError("invalid_request", HttpStatus.BAD_REQUEST, `${name} must be an array`);
  return value.map((entry) => requiredString(entry, name));
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new PersonalContextError(
      "invalid_request",
      HttpStatus.BAD_REQUEST,
      "Request body must be an object",
    );
  }
  return value as Record<string, unknown>;
}
