import { createHash } from "node:crypto";
import { Inject, Injectable, OnModuleDestroy, forwardRef } from "@nestjs/common";
import { connectorOptionsPage, loadConnectorOptions } from "./personal-connector-options";
import {
  ChannelDriverError,
  ChannelDriverRegistry,
  DEFAULT_COPY_LOCALE,
  resolveCopy,
  type CopyLocale,
  arrangeMessage,
  collectLatestInbound,
  conversationDirectoryLabel,
  CONTENT_PARTS_MEDIA_TYPE,
  conversationId,
  inboxDigest,
  agentPromptTitle,
  isAgentProtocolUserText,
  isExecutorSysoutBody,
  headsByThread,
  isLocalOutboundId,
  isThreadStatusItem,
  parseConversationThread,
  takeRecentInboxItems,
  normalizeInboxLimit,
  normalizeInboxListView,
  threadIdOf,
  withSurfaceGeneration,
  type ArrangementDecision,
  type InboxDispositionCommand,
  type AuthorityStore,
  type BlobStore,
  type ConnectorInstallation,
  type ConversationPref,
  type ConversationThread,
  type EventRecord,
  type InboxItem,
  type InboxQuery,
  type InboxSummary,
  type IngestAttempt,
  type PromptAnswer,
  type MessageReceipt,
  type ThreadAttention,
  type ThreadAttentionQuery,
  type ThreadInboundCursor,
  type ThreadInboundScan,
  type ThreadPrompt,
  loadSyncProgress,
  aggregateSyncProgress,
  personalReadTierFromDetail,
  personalReadTierSpec,
  personalInboxReadTier,
  parseStoredContentParts,
  personalInboxReadTierSpec,
  storedPartText,
  shouldQueryInboxChannelOverlays,
  classifyKernelReachability,
  engineObservation,
  type EngineObservation,
  type KernelPressureView,
  type SyncStore,
  type SyncRun,
  type SyncReadinessView,
  withDeadline,
} from "@regenic/domain";
import { openEventAttachment } from "./attachment-file";
import {
  resolveInboxBodies,
  resolveInboxBody,
  type InboxBody,
} from "./inbox-body";
import { catalogMembersFromStreams } from "./connector-sync-members";
import { CatalogProbeCache } from "./catalog-probe-cache";
import { conversationAttributePanel, type ConversationAttributePanel } from "./conversation-attribute-view";
import { PersonalConnectorError } from "./personal-errors";
import { loadRememberedTaskStamps } from "./personal-task-stamp";
import { wrapDriverError } from "./personal-connector-poll";
import {
  connectorCatalog,
  catalogFromDrivers,
  loadInstallationAttempts,
  toInstallationView,
  type ConnectorCatalogItem,
  type EngineInstallationView,
} from "./personal-connector-view";
import { preferThread, pullStatus, type PullStatusView } from "./personal-pull-status";
import { noteInteractiveReadFinished } from "./personal-interactive-gate";
import { processMemoryView } from "./process-memory";
import { currentSyncReadiness } from "./sync-metrics-view";
import {
  PUSH_BACKPRESSURE_PREF_KEY,
  pushBackpressureIsActive,
} from "./personal-push-backpressure";
import { KernelRuntimeService } from "./kernel-runtime.service";
import {
  PersonalKernelStoppedError,
  PersonalRuntimeService,
} from "./personal-runtime.service";
import { PersonalEventsService } from "./personal-events.service";
import {
  PersonalExecutorService,
  type EngineExecutorView,
  type ExecutorKindCatalogItem,
} from "./personal-executor.service";
import { PersonalWorkService } from "./personal-work.service";
import {
  listPluginInventory,
  resolvePluginDirectory,
  type PluginInventoryItem,
} from "./channel-plugins";

import {
  CHANGED_INBOX_EVENT_CAP,
  collectChangedInboxThreadIds,
  headsLiveFetchLimit,
  headsNextBefore,
  parseSinceInboxDigest,
  partitionLiveInboxHeads,
  shouldFallbackChangedInboxHeads,
  shouldLoadChangedInboxHeads,
  shouldSplitInboxHeads,
  splitChangedInboxHeads,
  splitHeadExcludeIds,
  splitInboxHeadViews,
  trimInboxHead,
  type InboxHeadsPage,
  type InboxListQuery,
} from "./personal-inbox-heads";
import {
  loadInboxReceipts,
  receiptQueriesOf,
  type InboxResolvedRow,
} from "./personal-inbox-receipts";
import {
  byEventTime,
  messageSurfaceOf,
  threadOf,
} from "./personal-inbox-surface";
import {
  conversationLabelsFor,
  decorateInboxItem,
  loadForwardedToTraces,
  projectForwardedTo,
  type InboxViewItem,
} from "./personal-inbox-view";

export {
  CHANGED_INBOX_EVENT_CAP,
  CHANGED_INBOX_THREAD_CAP,
  collectChangedInboxThreadIds,
  headsLiveFetchLimit,
  headsNextBefore,
  parseSinceInboxDigest,
  partitionLiveInboxHeads,
  shouldFallbackChangedInboxHeads,
  shouldLoadChangedInboxHeads,
  shouldSplitInboxHeads,
  splitChangedInboxHeads,
  splitHeadExcludeIds,
  splitInboxHeadViews,
  trimInboxHead,
} from "./personal-inbox-heads";
export type {
  InboxHeadsCursor,
  InboxHeadsPage,
  InboxListQuery,
} from "./personal-inbox-heads";
export type { InboxViewItem } from "./personal-inbox-view";


export interface ConversationPrefView {
  thread_id: string;
  title: string | null;
  pinned: boolean;
  hidden: boolean;
  hidden_reason: "human" | "policy" | null;
  visibility_version: number;
  last_read_at: string | null;
  last_read_external_id: string | null;
  updated_at: string;
}

export interface ConversationPrefInput {
  thread_id?: string;
  title?: string | null;
  pinned?: boolean;
  hidden?: boolean;
  expected_visibility_version?: unknown;
  command_id?: unknown;
  issued_at?: unknown;
}

export interface ConversationAttentionInput {
  thread_id?: string;
  last_read_at?: string | null;
  last_read_external_id?: string | null;
}

export interface ConversationPromptInput {
  prompt_run_id?: string | null;
  thread_id?: string;
  prompt_id?: string;
  answers?: Array<{ id?: string; selected?: string[]; custom?: string }>;
}

const MAX_TITLE_LENGTH = 120;
const ATTENTION_CACHE_MAX = 500;
const RECEIPT_CACHE_MAX = 4_000;

function inboxDispositionCommand(
  orgId: string,
  eventId: string,
  action: InboxDispositionCommand["action"],
  commandId: unknown,
  issuedAt: unknown,
  disposition?: ArrangementDecision["disposition"],
): InboxDispositionCommand {
  if (
    typeof commandId !== "string" ||
    !commandId.trim() ||
    commandId !== commandId.trim() ||
    commandId.length > 128 ||
    typeof issuedAt !== "string" ||
    !Number.isFinite(Date.parse(issuedAt)) ||
    Date.parse(issuedAt) < Date.now() - 90 * 24 * 60 * 60 * 1000 ||
    Date.parse(issuedAt) > Date.now() + 5 * 60 * 1000
  ) {
    throw new PersonalConnectorError(
      "invalid_command",
      "A valid command_id and issued_at are required. Refresh the inbox and try again.",
      400,
    );
  }
  return {
    org_id: orgId,
    event_id: eventId,
    action,
    ...(disposition !== undefined ? { disposition } : {}),
    command_id: commandId,
    issued_at: issuedAt,
  };
}

function rememberBounded<T>(
  cache: Map<string, T>,
  key: string,
  value: T,
  max: number,
): void {
  if (cache.has(key)) {
    cache.delete(key);
  }
  cache.set(key, value);
  while (cache.size > max) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    cache.delete(oldest);
  }
}

function cachedAttention(
  cache: Map<string, ThreadAttention>,
  threads: readonly { source: string; target: string }[],
): Map<string, ThreadAttention> {
  const found = new Map<string, ThreadAttention>();
  for (const thread of threads) {
    const id = threadIdOf(thread);
    const value = cache.get(id);
    if (value) {
      rememberBounded(cache, id, value, ATTENTION_CACHE_MAX);
      found.set(id, value);
    }
  }
  return found;
}

function cachedReceipts(
  cache: Map<string, MessageReceipt>,
  rows: readonly { item: { event: { external_id: string } } }[],
): Map<string, MessageReceipt> {
  const found = new Map<string, MessageReceipt>();
  for (const row of rows) {
    const id = row.item.event.external_id;
    const value = cache.get(id);
    if (value) {
      rememberBounded(cache, id, value, RECEIPT_CACHE_MAX);
      found.set(id, value);
    }
  }
  return found;
}

export type { EngineInstallationView } from "./personal-connector-view";

export interface PersonalEngineView {
  kernel: "running" | "stopped";
  org_id: string;
  database_path: string | null;
  inbox_count: number;
  inbox_hidden_count: number;
  inbox_digest: string;
  memory: { rss_bytes: number; heap_used_bytes: number };
  pressure: KernelPressureView;
  pull: PullStatusView;
  installations: EngineInstallationView[];
  sync_runs: SyncRun[];
  sync_readiness: SyncReadinessView;
  observation: EngineObservation;
  catalog: ConnectorCatalogItem[];
  executor_installations: EngineExecutorView[];
  executor_catalog: ExecutorKindCatalogItem[];
  plugins: PluginInventoryItem[];
  plugin_dir: string | null;
  workspace?: { automations: "running" | "paused" };
}

export interface PersonalHeartbeatInstallationPulse {
  id: string;
  sync: import("@regenic/domain").SyncProgressView | null;
  last_attempt?: import("@regenic/domain").IngestAttempt | null;
  /** Newest persisted live-tail watermark for this installation. */
  watermark_updated_at?: string;
  /** Newest connector_sync_state touch, including an empty poll. */
  last_pull_at?: string;
}

export interface PersonalHeartbeatView {
  kernel: "running" | "stopped";
  org_id: string;
  inbox_count: number;
  inbox_hidden_count: number;
  inbox_digest: string;
  memory: { rss_bytes: number; heap_used_bytes: number };
  pressure: KernelPressureView;
  reachability: "live" | "degraded" | "offline";
  pull: Pick<
    PullStatusView,
    | "phase"
    | "catching_up_count"
    | "last_tick_at"
    | "last_accepted_count"
    | "streams"
  >;
  installations: PersonalHeartbeatInstallationPulse[];
  observation: EngineObservation;
}


/** Coalesce ingest-driven digest COUNT scans while sync pages land. */
export const INBOX_DIGEST_DEBOUNCE_MS = 250;

function isInboxDigestShutdown(error: unknown): boolean {
  return error instanceof Error
    && (error.name === "PersonalKernelStoppedError"
      || error.message.startsWith("Service is not available:"));
}

export function shouldSkipLiveChannelOverlays(query: InboxListQuery): boolean {
  return !shouldQueryInboxChannelOverlays(query);
}

export interface EngineQuery {
  /** When false, skip last_attempt on installations. Catalog probes are cached either way. */
  detailed?: boolean;
  locale?: CopyLocale;
}

export interface StoreView {
  events: number;
  conversations: number;
  work_items: number;
  blobs: number;
  context_artifacts: number;
  context_snapshots: number;
  context_snapshot_index: number;
  context_bundles: number;
  context_checkpoints: number;
  recipes: number;
  connectors: number;
  executors: number;
}

export interface StoreClearView {
  cleared: {
    events: number;
    conversations: number;
    work_items: number;
    blobs: number;
    context_artifacts: number;
    context_snapshots: number;
    context_snapshot_index: number;
    context_bundles: number;
    context_checkpoints: number;
  };
  kept: {
    recipes: number;
    connectors: number;
    executors: number;
  };
}

export interface ConversationDirectoryView {
  id: string;
  label: string;
  source: string;
  can_send: boolean;
  hidden: boolean;
  pinned: boolean;
  has_work: boolean;
  conversation_name?: string;
}

@Injectable()
export class PersonalInboxService implements OnModuleDestroy {
  private readonly catalogProbes = new CatalogProbeCache();
  private digestPublishTimer: ReturnType<typeof setTimeout> | undefined;
  private digestClosed = false;
  /** One inbox count at a time. Overlapping heartbeats share it. */
  private summaryFlight: Promise<InboxSummary> | undefined;
  /** Channel overlays filled off the inbox read. Keyed by thread id / outbound id. */
  private readonly attentionCache = new Map<string, ThreadAttention>();
  private readonly receiptCache = new Map<string, MessageReceipt>();
  private overlayRefresh: Promise<void> = Promise.resolve();

  constructor(
    @Inject(PersonalRuntimeService)
    private readonly runtime: PersonalRuntimeService,
    @Inject(ChannelDriverRegistry)
    private readonly drivers: ChannelDriverRegistry,
    @Inject(forwardRef(() => PersonalWorkService))
    private readonly work: PersonalWorkService,
    @Inject(forwardRef(() => PersonalExecutorService))
    private readonly executors: PersonalExecutorService,
    @Inject(PersonalEventsService)
    private readonly events: PersonalEventsService,
    @Inject(KernelRuntimeService)
    private readonly kernelRuntime: KernelRuntimeService,
  ) {}

  async conversationAttributes(
    threadId: string,
    locale: CopyLocale = DEFAULT_COPY_LOCALE,
  ): Promise<ConversationAttributePanel | null> {
    const trimmed = threadId.trim();
    let thread;
    try {
      thread = parseConversationThread(trimmed);
    } catch {
      throw new PersonalConnectorError(
        "invalid_thread",
        "thread_id must look like source:target",
        400,
      );
    }
    if (!this.runtime.isReady()) return null;
    const id = threadIdOf(thread);
    const detail = await this.runtime
      .requireHost()
      .get("authority")
      .readConversationAttributeDetail(this.runtime.orgId(), id);
    if (!detail) return null;
    const catalog = catalogFromDrivers(this.drivers, process.env, locale)
      .find((item) => item.source === thread.source);
    return conversationAttributePanel({
      threadId: id,
      source: thread.source,
      sourceLabel: catalog?.title || thread.source,
      observedAt: detail.observed_at,
      attributes: detail.attributes,
      fields: catalog?.conversation_fields ?? [],
    });
  }

  openAttachment(eventId: string, partIndex: number) {
    const host = this.runtime.requireHost();
    return openEventAttachment(
      host.get("authority"),
      host.get("blobs"),
      this.runtime.orgId(),
      eventId,
      partIndex,
    );
  }

  /** Ask the channel that owns this pointer to download it again. */
  async retryAttachment(
    eventId: string,
    partIndex: number,
  ): Promise<{ thread_id: string }> {
    if (!eventId.trim() || !Number.isInteger(partIndex) || partIndex < 0) {
      throw new PersonalConnectorError(
        "invalid_request",
        "Attachment address is invalid",
        400,
      );
    }
    const host = this.runtime.requireHost();
    const authority = host.get("authority");
    const blobs = host.get("blobs");
    const orgId = this.runtime.orgId();
    const event = await authority.getEvent(orgId, eventId);
    if (!event?.content_hash) {
      throw new PersonalConnectorError("not_found", "Attachment was not found", 404);
    }
    const threadId = conversationId(event.source, event.external_id, event.id);
    let thread: ConversationThread;
    try {
      thread = parseConversationThread(threadId);
    } catch {
      throw new PersonalConnectorError(
        "invalid_request",
        "This attachment cannot be downloaded again",
        409,
      );
    }
    const envelopeMeta = await authority.findBlob(event.content_hash);
    const envelope = await blobs.get(event.content_hash).catch(() => undefined);
    if (
      !envelopeMeta
      || !envelope
      || createHash("sha256").update(envelope).digest("hex") !== event.content_hash
      || envelopeMeta.media_type !== CONTENT_PARTS_MEDIA_TYPE
    ) {
      throw new PersonalConnectorError("not_found", "Attachment was not found", 404);
    }
    const parts = parseStoredContentParts(envelope);
    const part = parts?.[partIndex];
    if (!part || part.role !== "attachment" || !part.external_locator) {
      throw new PersonalConnectorError(
        "invalid_request",
        "This attachment cannot be downloaded again",
        409,
      );
    }
    if (part.content_hash) {
      throw new PersonalConnectorError(
        "invalid_request",
        "This attachment is already downloaded",
        409,
      );
    }
    const text = parts
      ?.map((item) => (item.role === "text" || item.role === "body" ? storedPartText(item) : undefined))
      .filter((item): item is string => Boolean(item))
      .join("\n");
    const installations = await authority.listInstallations(orgId);
    const accepted = this.drivers.retryAttachment(installations, thread, {
      thread_id: threadId,
      external_id: event.external_id,
      external_locator: part.external_locator,
      filename: part.source_filename || undefined,
      media_type: part.media_type,
      occurred_at: event.occurred_at,
      actor_id: event.actor_id,
      direction: event.direction_tags?.includes("outbound") ? "outbound" : "inbound",
      text: text || undefined,
    });
    if (!accepted) {
      throw new PersonalConnectorError(
        "invalid_request",
        "This attachment cannot be downloaded again",
        409,
      );
    }
    return { thread_id: threadId };
  }

  /**
   * Pointers become "syncing" only while a driver is downloading them,
   * and "available" while they are still queued. Threads no driver claims
   * are left unset.
   */
  private attachmentFetchQueues(
    items: readonly {
      event: Pick<EventRecord, "content_hash" | "source" | "external_id" | "id">;
    }[],
    installations: readonly ConnectorInstallation[],
  ): {
    queued: Map<string, ReadonlySet<string>>;
    pulling: Map<string, ReadonlySet<string>>;
  } | undefined {
    const threads = new Map<string, string[]>();
    for (const item of items) {
      const hash = item.event.content_hash;
      if (!hash) continue;
      const threadId = conversationId(
        item.event.source,
        item.event.external_id,
        item.event.id,
      );
      const hashes = threads.get(threadId);
      if (hashes) hashes.push(hash);
      else threads.set(threadId, [hash]);
    }
    if (threads.size === 0) return undefined;
    const threadIds = [...threads.keys()];
    const queued = this.drivers.queuedAttachmentLocators(installations, threadIds);
    if (queued.size === 0) return undefined;
    const pulling = this.drivers.pullingAttachmentLocators(installations, threadIds);
    const queuedByHash = new Map<string, ReadonlySet<string>>();
    const pullingByHash = new Map<string, ReadonlySet<string>>();
    for (const [threadId, hashes] of threads) {
      const locators = queued.get(threadId);
      if (!locators) continue;
      const active = pulling.get(threadId) ?? new Set<string>();
      for (const hash of hashes) {
        queuedByHash.set(hash, locators);
        pullingByHash.set(hash, active);
      }
    }
    return queuedByHash.size > 0
      ? { queued: queuedByHash, pulling: pullingByHash }
      : undefined;
  }

  startAfterListen(): void {
    this.catalogProbes.schedule(this.drivers);
  }

  async listCatalogFieldOptionsPage(
    connectorType: string,
    request: import("@regenic/domain").ConnectorFieldOptionsRequest,
    locale: CopyLocale = DEFAULT_COPY_LOCALE,
  ) {
    return connectorOptionsPage(this.drivers.get(connectorType), request, locale);
  }

  async listCatalogFieldOptions(
    connectorType: string,
    locale: CopyLocale = DEFAULT_COPY_LOCALE,
  ): Promise<
    Record<string, { value: string; label: string; kind?: string; title?: string }[]>
  > {
    const type = connectorType.trim();
    if (!type) {
      return {};
    }
    const driver = this.drivers.get(type);
    if (!driver?.listCatalogFieldOptions) {
      return {};
    }
    const tables = driver.locales?.() ?? [];
    const raw = await loadConnectorOptions(driver.listCatalogFieldOptions({ env: process.env }), type);
    const resolved: Record<
      string,
      { value: string; label: string; kind?: string; title?: string }[]
    > = {};
    for (const [key, options] of Object.entries(raw ?? {})) {
      resolved[key] = (options ?? []).map((option) => ({
        value: option.value,
        label:
          resolveCopy(tables, locale, option.label) ?? String(option.label),
        ...(option.kind ? { kind: option.kind } : {}),
        ...(option.title ? { title: option.title } : {}),
      }));
    }
    return resolved;
  }

  private async summarizeInboxCached(
    orgId: string,
    authority: Pick<AuthorityStore, "summarizeInbox">,
  ): Promise<{ count: number; hidden_count: number; digest: string }> {
    return this.loadInboxSummary(orgId, authority, false);
  }

  /**
   * Shown and hidden counts are an inbox projection. Reads share one scan.
   * `fresh` still joins a scan that is already running instead of starting another.
   */
  private loadInboxSummary(
    orgId: string,
    authority: Pick<AuthorityStore, "summarizeInbox">,
    fresh: boolean,
  ): Promise<InboxSummary> {
    if (!fresh) {
      const cached = this.kernelRuntime.inboxSummary.summary(orgId);
      if (cached) {
        return Promise.resolve(cached);
      }
    }
    if (!this.summaryFlight) {
      this.summaryFlight = authority
        .summarizeInbox(orgId)
        .then((summary) => {
          this.kernelRuntime.inboxSummary.publish({
            org_id: orgId,
            count: summary.count,
            hidden_count: summary.hidden_count,
            digest: summary.digest,
            updated_at: new Date().toISOString(),
          });
          return summary;
        })
        .finally(() => {
          this.summaryFlight = undefined;
        });
    }
    return this.summaryFlight;
  }

  onModuleDestroy(): void {
    this.digestClosed = true;
    this.clearDigestTimer();
  }

  /** Coalesce digest refreshes; keep serving the last snapshot until republish. */
  touchInboxDigest(options?: { immediate?: boolean }): void {
    if (this.digestClosed) return;
    if (options?.immediate) {
      this.clearDigestTimer();
      this.kernelRuntime.inboxSummary.clear(this.runtime.orgId());
      this.enqueueDigestPublish();
      return;
    }
    this.clearDigestTimer();
    this.digestPublishTimer = setTimeout(() => {
      this.digestPublishTimer = undefined;
      if (this.digestClosed) return;
      this.kernelRuntime.inboxSummary.clear(this.runtime.orgId());
      this.enqueueDigestPublish();
    }, INBOX_DIGEST_DEBOUNCE_MS);
    this.digestPublishTimer.unref();
  }

  async publishInboxDigest(): Promise<void> {
    this.clearDigestTimer();
    if (this.digestClosed || !this.runtime.isReady()) {
      return;
    }
    const host = this.runtime.requireHost();
    const orgId = this.runtime.orgId();
    const authority = host.get("authority");
    const [inbox, installations] = await Promise.all([
      this.loadInboxSummary(orgId, authority, true),
      authority.listInstallations(orgId),
    ]);
    if (this.digestClosed || !this.runtime.isReady()) {
      return;
    }
    this.events.inboxDigest(
      withSurfaceGeneration(
        inbox.digest,
        this.drivers.surfaceGeneration(installations, host),
      ),
    );
  }

  private clearDigestTimer(): void {
    if (!this.digestPublishTimer) return;
    clearTimeout(this.digestPublishTimer);
    this.digestPublishTimer = undefined;
  }

  /** Debounced refresh must not reject after the host has gone away. */
  private enqueueDigestPublish(): void {
    void this.publishInboxDigest().catch((error: unknown) => {
      if (this.digestClosed || isInboxDigestShutdown(error)) return;
      console.error("inbox digest publish failed", error);
    });
  }

  publishThreadUpdated(threadId: string): void {
    this.events.threadUpdated(threadId);
  }

  private scheduleChannelOverlays(input: {
    installations: ConnectorInstallation[];
    threads: ThreadAttentionQuery[];
    threadIds: string[];
    host: ReturnType<PersonalRuntimeService["requireHost"]>;
    authority: AuthorityStore;
    blobs: BlobStore;
    orgId: string;
    heads: boolean;
    thread?: ConversationThread;
    since?: string;
    resolved: InboxResolvedRow[];
  }): void {
    this.overlayRefresh = this.overlayRefresh
      .catch(() => undefined)
      .then(async () => {
        const [attention, receiptPage] = await Promise.all([
          this.drivers.readAttention(input.installations, input.threads, input.host),
          loadInboxReceipts({
            heads: input.heads,
            thread: input.thread,
            since: input.since,
            resolved: input.resolved,
            installations: input.installations,
            drivers: this.drivers,
            host: input.host,
            authority: input.authority,
            blobs: input.blobs,
            orgId: input.orgId,
          }),
        ]);
        for (const [threadId, value] of attention) {
          rememberBounded(
            this.attentionCache,
            threadId,
            value,
            ATTENTION_CACHE_MAX,
          );
        }
        for (const [externalId, receipt] of receiptPage.receipts) {
          rememberBounded(
            this.receiptCache,
            externalId,
            receipt,
            RECEIPT_CACHE_MAX,
          );
        }
        for (const threadId of input.threadIds) {
          this.publishThreadUpdated(threadId);
        }
      })
      .catch(() => undefined);
  }

  private async commitInboxDispositionTransition(
    authority: AuthorityStore,
    event: EventRecord,
    input: {
      expected: ArrangementDecision;
      decision: ArrangementDecision;
      command: InboxDispositionCommand;
    },
  ): Promise<ArrangementDecision> {
    const result = await authority.transitionDisposition(input);
    if (result.outcome === "conflict") {
      throw new PersonalConnectorError(
        "inbox_disposition_conflict",
        "Inbox disposition changed; refresh and retry.",
        409,
      );
    }
    if (result.outcome === "command_conflict") {
      throw new PersonalConnectorError(
        "command_conflict",
        "This command_id was already used for a different inbox action.",
        409,
      );
    }
    if (result.outcome === "applied") {
      this.publishThreadUpdated(conversationId(event.source, event.external_id, event.id));
      this.touchInboxDigest({ immediate: true });
    }
    return result.decision;
  }

  async triageInboxEvent(
    eventId: string,
    disposition: ArrangementDecision["disposition"],
    commandId: unknown,
    issuedAt: unknown,
  ): Promise<ArrangementDecision> {
    if (!['current_work', 'outside_current_work', 'pending'].includes(disposition)) {
      throw new PersonalConnectorError("invalid_config", "Invalid inbox disposition", 400);
    }
    const host = this.runtime.requireHost();
    const authority = host.get("authority");
    const orgId = this.runtime.orgId();
    const command = inboxDispositionCommand(orgId, eventId, "triage", commandId, issuedAt, disposition);
    const event = await authority.getEvent(orgId, eventId);
    const current = event ? await authority.getDisposition(event.id) : null;
    if (!event || !current) {
      throw new PersonalConnectorError("not_found", "Inbox event was not found", 404);
    }
    const decision: ArrangementDecision = {
      ...current,
      disposition,
      reason_codes: [...new Set([...current.reason_codes, "human_triage"])],
      decided_at: command.issued_at,
    };
    return this.commitInboxDispositionTransition(authority, event, {
      expected: current,
      decision,
      command,
    });
  }

  async resetInboxTriage(
    eventId: string,
    commandId: unknown,
    issuedAt: unknown,
  ): Promise<ArrangementDecision> {
    const host = this.runtime.requireHost();
    const authority = host.get("authority");
    const orgId = this.runtime.orgId();
    const command = inboxDispositionCommand(orgId, eventId, "reset", commandId, issuedAt);
    const event = await authority.getEvent(orgId, eventId);
    const current = event ? await authority.getDisposition(event.id) : null;
    if (!event || !current) {
      throw new PersonalConnectorError("not_found", "Inbox event was not found", 404);
    }
    const body = await resolveInboxBody(authority, host.get("blobs"), event.content_hash, "meta");
    const decision = arrangeMessage({
      event,
      type: body.surface?.type,
      kind: body.surface?.kind,
      text: body.body_text,
      weight_hints: event.weight_hints,
      now: command.issued_at,
    });
    return this.commitInboxDispositionTransition(authority, event, {
      expected: current,
      decision,
      command,
    });
  }

  async reapplyInboxDispatchPolicy(
    eventId: string,
    commandId: unknown,
    issuedAt: unknown,
  ): Promise<ArrangementDecision> {
    const host = this.runtime.requireHost();
    const authority = host.get("authority");
    const orgId = this.runtime.orgId();
    const command = inboxDispositionCommand(orgId, eventId, "reapply_policy", commandId, issuedAt);
    const event = await authority.getEvent(orgId, eventId);
    const current = event ? await authority.getDisposition(event.id) : null;
    if (!event || !current) {
      throw new PersonalConnectorError("not_found", "Inbox event was not found", 404);
    }
    const body = await resolveInboxBody(authority, host.get("blobs"), event.content_hash, "meta");
    const policy = await this.work.getPersonalDispatchPolicy();
    const arranged = arrangeMessage({
      event,
      type: body.surface?.type,
      kind: body.surface?.kind,
      text: body.body_text,
      weight_hints: event.weight_hints,
      dispatch_policy: policy,
      now: command.issued_at,
    });
    const decision: ArrangementDecision = {
      ...arranged,
      reason_codes: [...new Set([...arranged.reason_codes, "personal_dispatch_policy"])],
    };
    return this.commitInboxDispositionTransition(authority, event, {
      expected: current,
      decision,
      command,
    });
  }

  async listInbox(
    query: InboxListQuery & { split: true },
  ): Promise<InboxHeadsPage>;
  async listInbox(query?: InboxListQuery): Promise<InboxViewItem[]>;
  async listInbox(
    query: InboxListQuery = {},
  ): Promise<InboxViewItem[] | InboxHeadsPage> {
    this.kernelRuntime.noteInteractiveWaiter(1);
    try {
    const normalized = {
      ...query,
      limit: normalizeInboxLimit(query.limit),
    };
    if (shouldLoadChangedInboxHeads(normalized)) {
      return await this.loadChangedInboxHeads(normalized);
    }
    return await this.loadThreadInbox(normalized);
    } finally {
      this.kernelRuntime.noteInteractiveWaiter(-1);
      noteInteractiveReadFinished();
    }
  }

  async searchConversationDirectory(query: {
    q?: string;
    thread_id?: string;
    list?: "shown" | "hidden" | "all";
    limit?: number;
    uncapped?: boolean;
  }): Promise<ConversationDirectoryView[]> {
    const host = this.runtime.requireHost();
    const authority = host.get("authority");
    const orgId = this.runtime.orgId();
    const [rows, installations] = await Promise.all([
      authority.searchConversationDirectory(orgId, query),
      authority.listInstallations(orgId),
    ]);
    return rows.map((row) => {
      let thread: ConversationThread;
      try {
        thread = parseConversationThread(row.thread_id);
      } catch {
        thread = { source: row.source, target: row.thread_id };
      }
      const label = conversationDirectoryLabel(row);
      return {
        id: row.thread_id,
        label: label.label,
        source: row.source,
        can_send: this.drivers.canSend(installations, thread),
        hidden: row.hidden,
        pinned: row.pinned,
        has_work: row.has_current_work,
        ...(label.conversation_name ? { conversation_name: label.conversation_name } : {}),
      };
    });
  }

  async getInboxItem(
    eventId: string,
    locale: CopyLocale = DEFAULT_COPY_LOCALE,
  ): Promise<InboxViewItem | null> {
    const host = this.runtime.requireHost();
    const authority = host.get("authority");
    const blobs = host.get("blobs");
    const orgId = this.runtime.orgId();
    const event = await authority.getEvent(orgId, eventId);
    if (!event) {
      return null;
    }
    const decision = await authority.getDisposition(eventId);
    if (!decision) {
      return null;
    }
    const threadId = conversationId(event.source, event.external_id, event.id);
    const [installations, pref] = await Promise.all([
      authority.listInstallations(orgId),
      authority.getConversationPref(orgId, threadId),
    ]);
    const fetchQueues = this.attachmentFetchQueues([{ event }], installations);
    const body = event.content_hash
      ? (await resolveInboxBodies(
          authority,
          blobs,
          [event.content_hash],
          "preview",
          fetchQueues?.queued,
          fetchQueues?.pulling,
        )).get(event.content_hash) ?? {}
      : {};
    const item = { decision, event };
    const labels = await conversationLabelsFor(
      [{ item, body }],
      installations,
      this.drivers,
      authority,
    );
    const thread = threadOf(event);
    const siblings = await authority.listInbox(orgId, {
      siblings: true,
      thread_ids: [threadId],
    });
    const inboundByThread = await latestInboundByThread(
      [item],
      siblings,
      new Map([[event.id, body]]),
      authority,
      blobs,
    );
    const [prompts, attention, receipts, bound] = await Promise.all([
      this.drivers.listPromptsForThreads(installations, [thread], host),
      this.drivers.readAttention(
        installations,
        withInboundHint([thread], inboundByThread),
        host,
      ),
      this.drivers.readReceipts(
        installations,
        receiptQueriesOf([{ item, threadId, body }]),
        host,
      ),
      this.work.boundPromptThreads(),
    ]);
    let agentPrompts = new Map<string, ThreadPrompt[]>();
    const agentId = bound.get(threadId);
    if (agentId) {
      try {
        agentPrompts = await this.drivers.listPromptsForThreads(
          installations,
          [parseConversationThread(agentId)],
          host,
        );
      } catch {
        // Bound executor prompts stay optional. The source row still renders.
      }
    }
    const faces = await this.work.inboxFaces([threadId], agentPrompts);
    const view = decorateInboxItem(
      item,
      body,
      installations,
      this.drivers,
      pref,
      labels,
      prompts,
      attention,
      inboundByThread,
      new Set(),
      receipts,
      true,
      faces.get(threadId),
      locale,
    );
    const traces = await loadForwardedToTraces(
      siblings,
      event.content_hash ? new Map([[event.content_hash, body]]) : new Map(),
      authority,
      blobs,
      this.drivers,
      locale,
    );
    const forwardedTo = traces.get(view.event.id);
    return forwardedTo ? { ...view, forwarded_to: forwardedTo } : view;
  }

  async getHeartbeat(started = Date.now()): Promise<PersonalHeartbeatView> {
    this.kernelRuntime.noteInteractiveWaiter(1);
    try {
      const orgId = this.runtime.orgId();
      if (!this.runtime.isReady()) {
        return {
          kernel: "stopped",
          org_id: orgId,
          inbox_count: 0,
          inbox_hidden_count: 0,
          inbox_digest: withSurfaceGeneration(inboxDigest([]), ""),
          memory: processMemoryView(),
          pressure: this.kernelRuntime.pressureView(),
          reachability: "offline",
          pull: {
            phase: pullStatus.phase,
            catching_up_count: pullStatus.catching_up_count,
            last_tick_at: pullStatus.last_tick_at,
            last_accepted_count: pullStatus.last_accepted_count,
            streams: pullStatus.streams,
          },
          installations: [],
          observation: engineObservation(),
        };
      }
      const host = this.runtime.requireHost();
      const authority = host.get("authority");
      const [inbox, installations] = await Promise.all([
        this.summarizeInboxCached(orgId, authority),
        authority.listInstallations(orgId),
      ]);
      const pressure = this.kernelRuntime.pressureView();
      return {
        kernel: "running",
        org_id: orgId,
        inbox_count: inbox.count,
        inbox_hidden_count: inbox.hidden_count,
        inbox_digest: withSurfaceGeneration(
          inbox.digest,
          this.drivers.surfaceGeneration(installations, host),
        ),
        memory: processMemoryView(),
        pressure,
        reachability: classifyKernelReachability({
          health_ok: true,
          personal_ok: true,
          latency_ms: Date.now() - started,
          pressure_level: pressure.level,
        }),
        pull: {
          phase: pullStatus.phase,
          catching_up_count: pullStatus.catching_up_count,
          last_tick_at: pullStatus.last_tick_at,
          last_accepted_count: pullStatus.last_accepted_count,
          streams: pullStatus.streams,
        },
        installations: await Promise.all(installations.map(async (installation) => {
          const [watermarks, lastPullAt] = await Promise.all([
            authority.summarizePushWatermarks(installation.id),
            authority.latestSyncTouchAt(installation.id),
          ]);
          const pulse: PersonalHeartbeatInstallationPulse = {
            id: installation.id,
            sync: this.kernelRuntime.syncSnapshots.peekProgress(installation.id),
          };
          if (watermarks.last_updated_at) {
            pulse.watermark_updated_at = watermarks.last_updated_at;
          }
          if (lastPullAt) {
            pulse.last_pull_at = lastPullAt;
          }
          const attempt = this.kernelRuntime.peekInstallAttempt(installation.id);
          if (attempt) {
            pulse.last_attempt = attempt;
          }
          return pulse;
        })),
        observation: engineObservation(),
      };
    } finally {
      this.kernelRuntime.noteInteractiveWaiter(-1);
      noteInteractiveReadFinished();
    }
  }

  async getEngine(query: EngineQuery = {}): Promise<PersonalEngineView> {
    this.kernelRuntime.noteInteractiveWaiter(1);
    try {
    const tier = personalReadTierSpec(personalReadTierFromDetail(query.detailed));
    const options = this.runtime.getOptions();
    const orgId = this.runtime.orgId();
    const catalogReady = (
      installations: EngineInstallationView[],
    ) => {
      if (!tier.include_connector_catalog) {
        return [];
      }
      const extras = catalogFromDrivers(this.drivers, process.env, query.locale);
      if (this.runtime.isReady()) {
        const authority = this.runtime.requireHost().get("authority");
        const updatedAt = new Date().toISOString();
        for (const source of extras) {
          const schema = (source.conversation_fields ?? []).map((field) => ({
            key: field.key,
            type: field.type ?? "text",
            options: field.options?.map((option) => ({ value: option.value })),
          }));
          const schemaVersion = createHash("sha256")
            .update(JSON.stringify(schema))
            .digest("hex");
          source.conversation_fields = (source.conversation_fields ?? []).map((field) => ({
            ...field,
            catalog_version: schemaVersion,
          }));
          void authority.replaceConversationFieldCatalog(orgId, {
            source: source.source,
            schema_version: schemaVersion,
            updated_at: updatedAt,
            fields: (source.conversation_fields ?? []).map((field) => ({
              key: field.key,
              label: field.label,
              type: field.type ?? "text",
              ...(field.options ? { options: field.options } : {}),
            })),
          }).catch(() => {
            // Catalog persistence is a cache warm-up; Engine remains readable.
          });
        }
      }
      const probed = this.catalogProbes.peek();
      return connectorCatalog(installations, {
        env: process.env,
        locale: query.locale,
        drivers: this.drivers,
        services: probed.services,
        field_options: probed.field_options,
        extras,
      });
    };
    if (!this.runtime.isReady()) {
      const executorCatalog = tier.include_executor_catalog
        ? this.executors.kindCatalog([], [])
        : [];
      return {
        kernel: "stopped",
        org_id: orgId,
        database_path: options?.database ?? null,
        inbox_count: 0,
        inbox_hidden_count: 0,
        inbox_digest: withSurfaceGeneration(inboxDigest([]), ""),
        memory: processMemoryView(),
        pressure: this.kernelRuntime.pressureView(),
        pull: { ...pullStatus },
        installations: [],
        sync_runs: [],
        sync_readiness: currentSyncReadiness(null),
        catalog: (() => {
          this.catalogProbes.schedule(this.drivers);
          return catalogReady([]);
        })(),
        executor_installations: [],
        executor_catalog: executorCatalog,
        plugins: listPluginInventory(),
        plugin_dir: resolvePluginDirectory(),
        observation: engineObservation(),
      };
    }
    const host = this.runtime.requireHost();
    const authority = host.get("authority");
    const [
      inbox,
      installations,
      syncRuns,
      hiddenThreads,
      pushBackpressureUntil,
    ] = await Promise.all([
      this.summarizeInboxCached(orgId, authority),
      authority.listInstallations(orgId),
      authority.listSyncRuns({ org_id: orgId, limit: 50 }),
      tier.sync_progress === "live"
        ? authority.listHiddenExecutorThreadIds(orgId)
        : Promise.resolve([]),
      authority.getUiPref(orgId, PUSH_BACKPRESSURE_PREF_KEY),
    ]);
    const hiddenThreadIds = new Set(hiddenThreads);
    const views = await Promise.all(
      installations.map(async (installation) => {
        const store = authority as SyncStore & {
          latestAttempt(id: string): Promise<IngestAttempt | null>;
          listAttempts?(id: string, limit?: number): Promise<IngestAttempt[]>;
        };
        const driver = this.drivers.get(installation.connector_type);
        const [liveSync, attempts, pushWatermarks, syncTouchAt] = await Promise.all([
          tier.sync_progress === "live"
            ? loadSyncProgress(store, installation.id, { hiddenThreadIds })
            : Promise.resolve(null),
          tier.include_install_attempts
            ? loadInstallationAttempts(store, installation.id)
            : Promise.resolve({ latest: null, hardFailure: null }),
          driver
            ? authority.summarizePushWatermarks(installation.id)
            : Promise.resolve(null),
          store.latestSyncTouchAt(installation.id),
        ]);
        const sync = tier.sync_progress === "snapshot"
          ? this.kernelRuntime.syncSnapshots.peekProgress(installation.id)
          : liveSync;
        if (attempts.latest) {
          this.kernelRuntime.publishInstallAttempt(installation.id, attempts.latest);
        }
        return toInstallationView(
          installation,
          attempts.latest,
          this.drivers,
          query.locale,
          {
            sync,
            ...(pushWatermarks?.last_updated_at
              ? { lastPushAt: pushWatermarks.last_updated_at }
              : {}),
            syncTouchAt,
            hardFailure: attempts.hardFailure,
          },
        );
      }),
    );
    const [executorInstallations, connectorOptions] = tier.include_executor_catalog
      ? await Promise.all([
          this.executors.listViews(query.locale),
          this.executors.creatableConnectorOptions(query.locale),
        ])
      : [[], [] as Awaited<ReturnType<PersonalExecutorService["creatableConnectorOptions"]>>];
    const syncReadiness = currentSyncReadiness(
      aggregateSyncProgress(
        views
          .map((item) => item.sync)
          .filter((item): item is NonNullable<typeof item> => item != null),
      ),
    );
    if (
      !syncReadiness.throttle_reason &&
      pushBackpressureIsActive(pushBackpressureUntil)
    ) {
      syncReadiness.throttle_reason = "throttled";
    }
    return {
      kernel: "running",
      org_id: orgId,
      database_path: options?.database ?? null,
      inbox_count: inbox.count,
      inbox_hidden_count: inbox.hidden_count,
      inbox_digest: withSurfaceGeneration(
        inbox.digest,
        this.drivers.surfaceGeneration(installations, host),
      ),
      memory: processMemoryView(),
      pressure: this.kernelRuntime.pressureView(),
      pull: { ...pullStatus },
      installations: views,
      sync_runs: syncRuns,
      sync_readiness: syncReadiness,
      catalog: (() => {
        if (tier.include_connector_catalog) {
          this.catalogProbes.schedule(
            this.drivers,
            process.env,
            Date.now,
            installations,
          );
        }
        return catalogReady(views);
      })(),
      executor_installations: executorInstallations,
      executor_catalog: tier.include_executor_catalog
        ? this.executors.kindCatalog(
            executorInstallations,
            connectorOptions,
          )
        : [],
      plugins: listPluginInventory(),
      plugin_dir: resolvePluginDirectory(),
      observation: engineObservation(),
      workspace: {
        automations: (await this.runtime.workspaceAutomationsPaused())
          ? "paused"
          : "running",
      },
    };
    } finally {
      this.kernelRuntime.noteInteractiveWaiter(-1);
      noteInteractiveReadFinished();
    }
  }

  async getStore(): Promise<StoreView> {
    const host = this.runtime.requireHost();
    return host.get("authority").summarizeStore(this.runtime.orgId());
  }

  async clearStore(): Promise<StoreClearView> {
    return this.drivers.installationLifecycle.change(async () => {
      try {
        return await this.clearStoreAfterStopping();
      } catch (error) {
        throw wrapDriverError(error, "sync_failed");
      }
    });
  }

  private async clearStoreAfterStopping(): Promise<StoreClearView> {
    const host = this.runtime.requireHost();
    const authority = host.get("authority");
    const installations = await authority.listInstallations(this.runtime.orgId());
    const stopped = await Promise.allSettled(installations.map((installation) =>
      this.drivers.stopInstallation(installation, host, "clear")));
    const failure = stopped.find((result) => result.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
    for (const installation of installations) {
      if (installation.status === "disabled") continue;
      const disabled = await authority.setInstallationStatus({
        id: installation.id,
        org_id: installation.org_id,
        status: "disabled",
        updated_at: new Date(
          Math.max(Date.now(), Date.parse(installation.updated_at) + 1),
        ).toISOString(),
      });
      if (!disabled) {
        throw new Error(`Connector installation disappeared while clearing: ${installation.id}`);
      }
    }
    await authority.beginOperationalClear();
    try {
      const result = await authority.clearOperationalData(
        this.runtime.orgId(),
        new Date().toISOString(),
      );
      try {
        await host.get("blobs").clear();
      } catch (error) {
        console.error("blob store clear leftover files", error);
      }
      await this.drivers.clearOperationalState(installations, host);
      try {
        await host.get("context-lexical-index").clearOrganization(this.runtime.orgId());
      } catch (error) {
        if (
          !(error instanceof Error) ||
          !error.message.startsWith("Service is not available:")
        ) {
          console.error("lexical index clear leftover files", error);
        }
      }
      try {
        await this.runtime.clearEmbeddingProjection();
      } catch (error) {
        console.error("vector index clear leftover data", error);
      }
      this.kernelRuntime.inboxSummary.clear(this.runtime.orgId());
      this.kernelRuntime.clearInstallationSnapshots();
      this.touchInboxDigest({ immediate: true });
      return result;
    } finally {
      await authority.endOperationalClear();
    }
  }

  private async loadChangedInboxHeads(
    query: InboxListQuery,
  ): Promise<InboxHeadsPage> {
    const previous = parseSinceInboxDigest(query.since_digest ?? "");
    if (!previous?.latest_at) {
      return this.loadThreadInbox({
        ...query,
        changed: false,
        since_digest: undefined,
      }) as Promise<InboxHeadsPage>;
    }
    const host = this.runtime.requireHost();
    const authority = host.get("authority");
    const orgId = this.runtime.orgId();
    const events = await authority.listEvents(orgId, {
      since: previous.latest_at,
      since_id: previous.latest_id,
      limit: CHANGED_INBOX_EVENT_CAP,
    });
    const prefs = await authority.listConversationPrefs(orgId);
    const collected = collectChangedInboxThreadIds({
      events,
      prefs,
      prefSince: previous.pref_updated_at,
    });
    const countChanged =
      collected.ids.length === 0 && !collected.tooMany
        ? (await this.loadInboxSummary(orgId, authority, false)).count !==
          previous.count
        : false;
    if (shouldFallbackChangedInboxHeads({ ...collected, countChanged })) {
      return this.loadThreadInbox({
        ...query,
        changed: false,
        since_digest: undefined,
      }) as Promise<InboxHeadsPage>;
    }
    if (collected.ids.length === 0) {
      return {
        pinned: [],
        live: [],
        next_before: null,
        has_older: false,
        patch: true,
        gone: [],
      };
    }
    const workIds =
      normalizeInboxListView(query.list) === "hidden"
        ? []
        : [...(await this.work.activeSessionIds())];
    const loadIds = [...new Set([...collected.ids, ...workIds])];
    const views = (await this.loadThreadInbox({
      ...query,
      split: false,
      changed: false,
      since_digest: undefined,
      thread_id: undefined,
      thread_ids: loadIds,
      before: undefined,
      before_id: undefined,
      limit: undefined,
    })) as InboxViewItem[];
    const split = splitChangedInboxHeads({
      views,
      collectedIds: collected.ids,
      prefs,
      workIds,
      list: query.list,
    });
    return {
      ...split,
      next_before: headsNextBefore(split.live),
      has_older: false,
      patch: true,
    };
  }

  private async loadThreadInbox(
    query: InboxListQuery = {},
  ): Promise<InboxViewItem[] | InboxHeadsPage> {
    const host = this.runtime.requireHost();
    const authority = host.get("authority");
    const blobs = host.get("blobs");
    const orgId = this.runtime.orgId();
    if (query.thread_id) {
      preferThread(query.thread_id);
    }
    const thread = parseThreadQuery(query.thread_id);
    const wantSplitLive =
      shouldSplitInboxHeads(query) && !query.thread_ids?.length;
    const loadWorkIds =
      query.heads === true &&
      !query.thread_id &&
      !query.thread_ids?.length &&
      normalizeInboxListView(query.list) !== "hidden";
    const installationsP = authority.listInstallations(orgId);
    const prefsP = thread
      ? authority
          .getConversationPref(orgId, query.thread_id ?? "")
          .then((pref) => (pref ? [pref] : []))
      : authority.listConversationPrefs(orgId);
    const jobSessionsP = loadWorkIds
      ? this.work.activeSessionIds()
      : Promise.resolve(new Set<string>());
    const hiddenIdsP = this.work.hiddenThreadIds();
    const boundPromptsP = this.work.boundPromptThreads();
    let records: InboxItem[];
    let installations: ConnectorInstallation[];
    let prefs: ConversationPref[];
    let jobSessions: Set<string>;
    let liveFetchLimit = query.limit;
    let liveHasOlder: boolean | undefined;
    if (wantSplitLive) {
      [installations, prefs, jobSessions] = await Promise.all([
        installationsP,
        prefsP,
        jobSessionsP,
      ]);
      const exclude = splitHeadExcludeIds({
        prefs,
        workIds: [...jobSessions],
        list: query.list,
      });
      liveFetchLimit = headsLiveFetchLimit(
        query.limit,
        exclude.pinnedIds.length + exclude.workIds.length,
      );
      records = await authority.listInbox(
        orgId,
        inboxStoreQuery({ ...query, limit: liveFetchLimit ?? query.limit }, thread),
      );
    } else {
      [records, installations, prefs, jobSessions] = await Promise.all([
        authority.listInbox(orgId, inboxStoreQuery(query, thread)),
        installationsP,
        prefsP,
        jobSessionsP,
      ]);
    }
    const prefsByThread = new Map(
      prefs.map((pref) => [pref.thread_id, pref] as const),
    );
    const scanned = selectInboxRecords(records, {
      ...query,
      limit: liveFetchLimit ?? query.limit,
    });
    let liveSelected = scanned;
    let pinnedSelected: InboxItem[] = [];
    let workSelected: InboxItem[] = [];
    if (wantSplitLive) {
      const exclude = splitHeadExcludeIds({
        prefs,
        workIds: [...jobSessions],
        list: query.list,
      });
      const part = partitionLiveInboxHeads({
        items: scanned,
        pinnedIds: exclude.pinnedIds,
        workIds: exclude.workIds,
        limit: query.limit,
        fetchedCount: scanned.length,
        fetchLimit: liveFetchLimit,
      });
      liveSelected = part.live;
      pinnedSelected = part.pinned;
      workSelected = part.work;
      liveHasOlder = part.hasOlder;
      if (!query.before) {
        pinnedSelected = [
          ...pinnedSelected,
          ...(await pinnedInboxHeadExtras(
            pinnedSelected,
            prefs,
            query,
            orgId,
            authority,
          )),
        ];
        const have = new Set([
          ...pinnedSelected.map(inboxItemThreadId),
          ...workSelected.map(inboxItemThreadId),
        ]);
        const hiddenPrefIds = new Set(
          prefs.filter((pref) => pref.hidden).map((pref) => pref.thread_id),
        );
        const missing = [...jobSessions].filter(
          (id) => !have.has(id) && !hiddenPrefIds.has(id),
        );
        if (missing.length > 0) {
          const extras = await authority.listInbox(orgId, {
            siblings: true,
            thread_ids: missing,
          });
          workSelected = [...workSelected, ...headsByThread(extras)];
        }
      }
    } else {
      if (
        query.heads === true &&
        !query.thread_id &&
        !query.before &&
        query.limit
      ) {
        pinnedSelected = await pinnedInboxHeadExtras(
          liveSelected,
          prefs,
          query,
          orgId,
          authority,
        );
      }
      if (jobSessions.size > 0) {
        const have = new Set([
          ...liveSelected.map(inboxItemThreadId),
          ...pinnedSelected.map(inboxItemThreadId),
        ]);
        const hiddenPrefIds = new Set(
          prefs.filter((pref) => pref.hidden).map((pref) => pref.thread_id),
        );
        const missing = [...jobSessions].filter(
          (id) => !have.has(id) && !hiddenPrefIds.has(id),
        );
        if (missing.length > 0) {
          const extras = await authority.listInbox(orgId, {
            siblings: true,
            thread_ids: missing,
          });
          workSelected = headsByThread(extras);
        }
      }
    }
    let consumedLive = liveSelected;
    if (query.heads === true) {
      const hiddenIds = await hiddenIdsP;
      if (
        wantSplitLive &&
        typeof query.limit === "number" &&
        liveHasOlder === true
      ) {
        const exclude = splitHeadExcludeIds({
          prefs,
          workIds: [...jobSessions],
          list: query.list,
        });
        const walked = await walkLiveInboxHeads({
          authority,
          orgId,
          query,
          thread,
          live: consumedLive,
          hasOlder: true,
          fetchLimit: liveFetchLimit,
          pinnedIds: exclude.pinnedIds,
          workIds: exclude.workIds,
          hiddenIds,
        });
        consumedLive = walked.live;
        liveHasOlder = walked.hasOlder;
      }
      const visible = (item: InboxItem) =>
        !hiddenIds.has(inboxItemThreadId(item));
      liveSelected = consumedLive.filter(visible);
      pinnedSelected = pinnedSelected.filter(visible);
      workSelected = workSelected.filter(visible);
    }
    const selected = [...pinnedSelected, ...liveSelected, ...workSelected];
    const liveIds = liveSelected.map(inboxItemThreadId);
    const pinnedIds = pinnedSelected.map(inboxItemThreadId);
    const workIds = workSelected.map(inboxItemThreadId);
    const attachments = query.heads ? "meta" : "preview";
    const fetchQueues = attachments === "preview"
      ? this.attachmentFetchQueues(selected, installations)
      : undefined;
    const bodies = await resolveInboxBodies(
      authority,
      blobs,
      selected.map((item) => item.event.content_hash),
      attachments,
      fetchQueues?.queued,
      fetchQueues?.pulling,
    );
    const resolved = selected.map((item) => {
      const threadId = conversationId(
        item.event.source,
        item.event.external_id,
        item.event.id,
      );
      const raw = item.event.content_hash
        ? (bodies.get(item.event.content_hash) ?? {})
        : {};
      return {
        item,
        threadId,
        body: query.heads === true ? listFaceBody(raw) : raw,
      };
    });
    if (query.sweep) {
      const missing = resolved.flatMap((row) =>
        row.body.surface?.unit_kind?.trim() ? [] : [row.threadId],
      );
      const stamps = await loadRememberedTaskStamps(authority, blobs, orgId, missing);
      for (const row of resolved) {
        const stamp = stamps.get(row.threadId);
        const surface = row.body.surface;
        if (!stamp?.unit_kind || !surface || surface.unit_kind?.trim()) {
          continue;
        }
        row.body = {
          ...row.body,
          surface: {
            ...surface,
            unit_kind: stamp.unit_kind,
            ...(surface.type === "task" || stamp.type !== "task" ? {} : { type: "task" }),
            ...(surface.conversation_label || !stamp.conversation_label
              ? {}
              : { conversation_label: stamp.conversation_label }),
          },
        };
      }
    }
    const labels = await conversationLabelsFor(
      resolved,
      installations,
      this.drivers,
      authority,
    );
    const threads = [
      ...new Map(
        resolved.map(({ item }) => {
          const thread = threadOf(item.event);
          return [threadIdOf(thread), thread] as const;
        }),
      ).values(),
    ];
    const promptTitleIds = [
      ...new Set(
        resolved
          .filter(
            ({ item }) =>
              this.drivers.listTitle(installations, threadOf(item.event)) ===
              "prompt",
          )
          .map(({ threadId }) => threadId),
      ),
    ];
    const inboundFromPage = collectLatestInbound(inboundScansOf(resolved));
    const missingInbound = threads
      .map((thread) => threadIdOf(thread))
      .filter((id) => !inboundFromPage.has(id));
    const siblingIds =
      query.heads === true
        ? [...new Set([...promptTitleIds, ...missingInbound])]
        : [];
    const siblings =
      siblingIds.length > 0
        ? await authority.listInbox(orgId, {
            siblings: true,
            thread_ids: siblingIds,
          })
        : [];
    const inboundByThread =
      missingInbound.length > 0
        ? await latestInboundByThread(
            resolved.map((row) => row.item),
            siblings,
            new Map(
              resolved.map((row) => [row.item.event.id, row.body] as const),
            ),
            authority,
            blobs,
          )
        : inboundFromPage;
    const awaitingUser = awaitingUserThreads(resolved);
    const inboxTier = personalInboxReadTierSpec(personalInboxReadTier(query));
    const livePrompts = inboxTier.connector_prompts
      ? await this.drivers.listPromptsForThreads(installations, threads, host)
      : new Map<string, ThreadPrompt[]>();
    const attention = cachedAttention(this.attentionCache, threads);
    const receiptPage = {
      receipts: cachedReceipts(this.receiptCache, resolved),
      extras: [] as InboxResolvedRow[],
    };
    if (query.live === true) {
      const threadIds = threads.map((item) => threadIdOf(item));
      this.scheduleChannelOverlays({
        installations,
        threads: withInboundHint(threads, inboundByThread),
        threadIds,
        host,
        authority,
        blobs,
        orgId,
        heads: query.heads === true,
        thread,
        since: query.since,
        resolved,
      });
    }
    const promptPage = await promptLabelsFor(
      orgId,
      resolved,
      installations,
      this.drivers,
      authority,
      blobs,
      query.heads === true,
      siblings,
    );
    const prompts = promptPage.labels;
    const includeReceipts = query.heads !== true;
    const [hiddenIds, bound] = await Promise.all([hiddenIdsP, boundPromptsP]);
    const hidden = new Set([...hiddenIds, ...promptPage.hide]);
    const visibleThreadIds = new Set(
      [...resolved, ...receiptPage.extras].map((row) => row.threadId),
    );
    const agentThreads = [...new Set(
      [...bound].flatMap(([threadId, agentId]) =>
        visibleThreadIds.has(threadId) ? [agentId] : []),
    )].flatMap((id) => {
      try {
        return [parseConversationThread(id)];
      } catch {
        return [];
      }
    });
    const agentPrompts = inboxTier.agent_prompts && agentThreads.length > 0
      ? await this.drivers.listPromptsForThreads(installations, agentThreads, host)
      : new Map<string, ThreadPrompt[]>();
    const faces = await this.work.inboxFaces(
      [...resolved, ...receiptPage.extras].map((row) => row.threadId),
      agentPrompts,
    );
    const views = [...resolved, ...receiptPage.extras].flatMap(
      ({ item, threadId, body }) => {
        if (query.heads === true && hidden.has(threadId)) {
          return [];
        }
        const view = decorateInboxItem(
          item,
          body,
          installations,
          this.drivers,
          prefsByThread.get(threadId) ?? null,
          labels,
          livePrompts,
          attention,
          inboundByThread,
          awaitingUser,
          receiptPage.receipts,
          includeReceipts,
          faces.get(threadId),
          query.locale,
        );
        const prompt = prompts.get(threadId);
        const titled =
          view.list_title === "prompt" && prompt
            ? { ...view, conversation_label: prompt }
            : view;
        const sweep = query.sweep ? faces.get(threadId)?.sweep : undefined;
        const stamped = sweep
          ? {
              ...titled,
              sweep_active_recipe_ids: sweep.active_recipe_ids,
            }
          : titled;
        if (query.heads === true) {
          return trimInboxHead(stamped);
        }
        return stamped;
      },
    );
    const projected =
      query.heads === true
        ? views
        : projectForwardedTo(views, this.drivers, query.locale);
    if (shouldSplitInboxHeads(query)) {
      return splitInboxHeadViews(projected, {
        liveIds,
        pinnedIds,
        workIds,
        liveCount: liveSelected.length,
        limit: query.limit,
        hasOlder: liveHasOlder,
        consumed: consumedLive.map((item) => ({
          thread_id: inboxItemThreadId(item),
          event: {
            occurred_at: item.event.occurred_at,
            id: item.event.id,
          },
        })),
      });
    }
    return projected;
  }

  async updateConversationPrefs(
    input: ConversationPrefInput,
  ): Promise<ConversationPrefView> {
    const host = this.runtime.requireHost();
    const threadId = input.thread_id?.trim() ?? "";
    try {
      parseConversationThread(threadId);
    } catch (error) {
      const message =
        error instanceof ChannelDriverError
          ? error.message
          : "thread_id must look like source:target";
      throw new PersonalConnectorError("invalid_config", message, 400);
    }
    if (
      input.title === undefined &&
      input.pinned === undefined &&
      input.hidden === undefined
    ) {
      throw new PersonalConnectorError(
        "invalid_config",
        "title, pinned, or hidden is required",
        400,
      );
    }
    const updatedAt = new Date().toISOString();
    let pref: ConversationPref;
    if (input.hidden !== undefined) {
      const expectedVersion = input.expected_visibility_version;
      if (
        typeof expectedVersion !== "number" ||
        !Number.isSafeInteger(expectedVersion) ||
        expectedVersion < 0
      ) {
        throw new PersonalConnectorError(
          "invalid_visibility_version",
          "A valid visibility version is required. Refresh the conversation before changing visibility.",
          400,
        );
      }
      const commandId = input.command_id;
      if (
        typeof commandId !== "string" ||
        commandId.trim().length < 1 ||
        commandId !== commandId.trim() ||
        commandId.length > 128 ||
        typeof input.issued_at !== "string" ||
        !Number.isFinite(Date.parse(input.issued_at)) ||
        Date.parse(input.issued_at) < Date.now() - 90 * 24 * 60 * 60 * 1000 ||
        Date.parse(input.issued_at) > Date.now() + 5 * 60 * 1000
      ) {
        throw new PersonalConnectorError(
          "invalid_command",
          "A valid command_id and issued_at are required. Refresh the conversation and try again.",
          400,
        );
      }
      const result = await host.get("authority").setConversationVisibility({
        org_id: this.runtime.orgId(),
        thread_id: threadId,
        hidden: input.hidden,
        expected_version: expectedVersion,
        command_id: commandId,
        issued_at: input.issued_at,
        title: input.title !== undefined ? normalizeTitle(input.title) : undefined,
        pinned: input.pinned,
        updated_at: updatedAt,
      });
      if (result.outcome === "conflict") {
        throw new PersonalConnectorError(
          "visibility_conflict",
          "Conversation visibility changed since it was displayed. Refresh before changing it.",
          409,
        );
      }
      if (result.outcome === "command_conflict") {
        throw new PersonalConnectorError(
          "command_conflict",
          "This command_id was already used for a different conversation change.",
          409,
        );
      }
      pref = result.pref;
    } else {
      pref = await host.get("authority").putConversationPref({
        org_id: this.runtime.orgId(),
        thread_id: threadId,
        title: input.title !== undefined ? normalizeTitle(input.title) : undefined,
        pinned: input.pinned,
        updated_at: updatedAt,
      });
    }
    this.touchInboxDigest({ immediate: true });
    return toPrefView(pref);
  }

  private async latestInboundCursor(
    threadId: string,
  ): Promise<ThreadInboundCursor | undefined> {
    const host = this.runtime.requireHost();
    const authority = host.get("authority");
    const orgId = this.runtime.orgId();
    const siblings = await authority.listInbox(orgId, {
      siblings: true,
      thread_ids: [threadId],
    });
    if (siblings.length === 0) {
      return undefined;
    }
    const inbound = await latestInboundByThread(
      [],
      siblings,
      new Map(),
      authority,
      host.get("blobs"),
    );
    return inbound.get(threadId);
  }

  async ackConversationAttention(
    input: ConversationAttentionInput,
  ): Promise<ConversationPrefView> {
    const host = this.runtime.requireHost();
    const threadId = input.thread_id?.trim() ?? "";
    const thread = requireThreadId(threadId);
    let lastReadAt =
      input.last_read_at !== undefined
        ? normalizeStamp(input.last_read_at)
        : new Date().toISOString();
    let lastReadId =
      input.last_read_external_id !== undefined
        ? normalizeCursor(input.last_read_external_id)
        : null;
    if (!lastReadId) {
      const inbound = await this.latestInboundCursor(threadId);
      if (inbound) {
        lastReadId = inbound.external_id;
        if (input.last_read_at === undefined) {
          lastReadAt = inbound.occurred_at;
        }
      }
    }
    const pref = await this.work.ackDoneThread(threadId, {
      org_id: this.runtime.orgId(),
      thread_id: threadId,
      last_read_at: lastReadAt,
      last_read_external_id: lastReadId,
      updated_at: new Date().toISOString(),
    });
    const installations = await host
      .get("authority")
      .listInstallations(this.runtime.orgId());
    await this.drivers.ackAttention(
      installations,
      thread,
      {
        last_read_at: pref.last_read_at ?? undefined,
        last_read_external_id: pref.last_read_external_id ?? undefined,
      },
      host,
    );
    this.touchInboxDigest({ immediate: true });
    return toPrefView(pref);
  }

  async acknowledgeInboxEvent(eventId: string): Promise<ConversationPrefView> {
    const host = this.runtime.requireHost();
    const authority = host.get("authority");
    const orgId = this.runtime.orgId();
    const event = await authority.getEvent(orgId, eventId);
    const decision = event ? await authority.getDisposition(event.id) : null;
    if (!event || !decision) {
      throw new PersonalConnectorError("not_found", "Inbox event was not found", 404);
    }
    return this.ackConversationAttention({
      thread_id: conversationId(event.source, event.external_id, event.id),
      last_read_at: event.occurred_at,
      last_read_external_id: event.external_id,
    });
  }

  async setInboxEventHidden(
    eventId: string,
    hidden: boolean,
    expectedVisibilityVersion: unknown,
    commandId: unknown,
    issuedAt: unknown,
  ): Promise<ConversationPrefView> {
    const host = this.runtime.requireHost();
    const authority = host.get("authority");
    const orgId = this.runtime.orgId();
    const event = await authority.getEvent(orgId, eventId);
    const decision = event ? await authority.getDisposition(event.id) : null;
    if (!event || !decision) {
      throw new PersonalConnectorError("not_found", "Inbox event was not found", 404);
    }
    return this.updateConversationPrefs({
      thread_id: conversationId(event.source, event.external_id, event.id),
      hidden,
      expected_visibility_version: expectedVisibilityVersion,
      command_id: commandId,
      issued_at: issuedAt,
    });
  }

  async setInboxEventPinned(
    eventId: string,
    pinned: boolean,
  ): Promise<ConversationPrefView> {
    const host = this.runtime.requireHost();
    const authority = host.get("authority");
    const orgId = this.runtime.orgId();
    const event = await authority.getEvent(orgId, eventId);
    const decision = event ? await authority.getDisposition(event.id) : null;
    if (!event || !decision) {
      throw new PersonalConnectorError("not_found", "Inbox event was not found", 404);
    }
    return this.updateConversationPrefs({
      thread_id: conversationId(event.source, event.external_id, event.id),
      pinned,
    });
  }

  async answerConversationPrompt(
    input: ConversationPromptInput,
  ): Promise<{ accepted: true; thread_id: string; prompt_id: string }> {
    const host = this.runtime.requireHost();
    const threadId = input.thread_id?.trim() ?? "";
    const thread = requireThreadId(threadId);
    const promptId = input.prompt_id?.trim() ?? "";
    if (!promptId) {
      throw new PersonalConnectorError(
        "invalid_config",
        "prompt_id is required",
        400,
      );
    }
    const answer: PromptAnswer = {
      prompt_id: promptId,
      answers: (input.answers ?? []).flatMap((item) => {
        const id = item.id?.trim() ?? "";
        if (!id) {
          return [];
        }
        return [
          {
            id,
            selected: Array.isArray(item.selected)
              ? item.selected
                  .filter((label) => typeof label === "string" && label.trim())
                  .map((label) => label.trim())
              : [],
            ...(typeof item.custom === "string" && item.custom.trim()
              ? { custom: item.custom.trim() }
              : {}),
          },
        ];
      }),
    };
    const installations = await host
      .get("authority")
      .listInstallations(this.runtime.orgId());
    const authority = host.get("authority");
    const orgId = this.runtime.orgId();
    const workItem = await authority.getWorkItemByThread(orgId, threadId);
    const workRun = workItem
      ? await authority.getActiveWorkRun(orgId, workItem.id)
      : null;
    const requestedRunId = input.prompt_run_id;
    if (requestedRunId !== undefined && requestedRunId !== null &&
      (typeof requestedRunId !== "string" || !requestedRunId.trim())) {
      throw new PersonalConnectorError("invalid_config", "Invalid prompt run ID", 400);
    }
    if (typeof requestedRunId === "string" && requestedRunId !== workRun?.id) {
      throw new PersonalConnectorError("execution_observation_conflict", "The active run changed. Refresh the conversation.", 409);
    }
    let executionOwnsPrompt = workRun?.prompts?.some(
      (item) => item.prompt_id === promptId,
    ) ?? false;
    if (requestedRunId !== null && !executionOwnsPrompt && workRun?.agent_thread_id) {
      try {
        const agentPrompts = await this.drivers.listPrompts(
          installations,
          parseConversationThread(workRun.agent_thread_id),
          host,
        );
        executionOwnsPrompt = agentPrompts.some(
          (item) => item.prompt_id === promptId,
        );
      } catch {
        executionOwnsPrompt = false;
      }
    }
    const owners = await this.work.runsOwningPrompt(promptId);
    if (owners.length > 1) {
      throw new PersonalConnectorError(
        "execution_observation_conflict",
        "Multiple questions match. Refresh the conversation before answering.",
        409,
      );
    }
    try {
      const sourceOwnsPrompt = typeof requestedRunId !== "string" &&
        (await this.drivers.listPrompts(installations, thread, host))
          .some((item) => item.prompt_id === promptId);
      if (requestedRunId === undefined && sourceOwnsPrompt && executionOwnsPrompt) {
        throw new PersonalConnectorError("execution_observation_conflict", "Multiple questions match. Refresh the conversation before answering.", 409);
      }
      if (requestedRunId !== null && executionOwnsPrompt) {
        await this.work.afterPrompt(threadId, answer, workRun?.id);
        return {
          accepted: true,
          thread_id: threadId,
          prompt_id: promptId,
        };
      }
      if (!sourceOwnsPrompt) {
        throw new PersonalConnectorError(
          "not_found",
          "This conversation has no matching prompt",
          404,
        );
      }
      const result = await this.drivers.answerPrompt(
        installations,
        thread,
        answer,
        host,
      );
      if (result.accepted === false) {
        throw new PersonalConnectorError(
          "send_failed",
          "This conversation rejected the prompt answer",
          400,
        );
      }
      return {
        accepted: true,
        thread_id: threadId,
        prompt_id: promptId,
      };
    } catch (error) {
      if (error instanceof ChannelDriverError) {
        if (error.reason === "prompt_expired") {
          throw new PersonalConnectorError("prompt_expired", error.message, 410);
        }
        throw new PersonalConnectorError(
          error.code,
          error.message,
          error.code === "unsupported_channel" ? 501 : 400,
        );
      }
      throw error;
    }
  }
}

const LIST_FACE_MAX = 120;

function listFaceBody(body: InboxBody): InboxBody {
  return {
    media_type: body.media_type,
    surface: body.surface,
    body_text: listFaceText(body.body_text),
  };
}

function listFaceText(text: string | undefined): string | undefined {
  if (!text) {
    return undefined;
  }
  const line = text
    .split(/\r?\n/)
    .map((part) => part.trim())
    .find((part) => part.length > 0);
  if (!line) {
    return undefined;
  }
  return line.length > LIST_FACE_MAX
    ? `${line.slice(0, LIST_FACE_MAX - 1)}…`
    : line;
}


const PROMPT_USER_SCAN_LIMIT = 24;
const PROMPT_READ_LIMIT = 128;

async function promptLabelsFor(
  orgId: string,
  resolved: Array<{
    item: { event: EventRecord };
    threadId: string;
    body: InboxBody;
  }>,
  installations: ConnectorInstallation[],
  drivers: ChannelDriverRegistry,
  authority: AuthorityStore,
  blobs: BlobStore,
  heads: boolean,
  preloadedSiblings: InboxItem[] = [],
): Promise<{ labels: Map<string, string>; hide: Set<string> }> {
  const promptIds = [
    ...new Set(
      resolved
        .filter(
          ({ item }) =>
            drivers.listTitle(installations, threadOf(item.event)) === "prompt",
        )
        .map(({ threadId }) => threadId),
    ),
  ];
  if (promptIds.length === 0) {
    return { labels: new Map(), hide: new Set() };
  }
  if (!heads) {
    return { labels: firstUserLabelsFrom(resolved), hide: new Set() };
  }
  const have = new Set(
    preloadedSiblings.map((item) =>
      conversationId(item.event.source, item.event.external_id, item.event.id),
    ),
  );
  const missingIds = promptIds.filter((id) => !have.has(id));
  const extra =
    missingIds.length > 0
      ? await authority.listInbox(orgId, {
          siblings: true,
          thread_ids: missingIds,
        })
      : [];
  const siblings = [...preloadedSiblings, ...extra];
  const groups = new Map<string, InboxItem[]>();
  for (const item of siblings) {
    const id = conversationId(
      item.event.source,
      item.event.external_id,
      item.event.id,
    );
    const bucket = groups.get(id);
    if (bucket) {
      bucket.push(item);
    } else {
      groups.set(id, [item]);
    }
  }
  const labels = new Map<string, string>();
  const hide = new Set<string>();
  await Promise.all(
    promptIds.map(async (threadId) => {
      const face = await firstUserTextIn(
        (groups.get(threadId) ?? []).slice().sort(byEventTime),
        resolved,
        authority,
        blobs,
      );
      if (face.hide) {
        hide.add(threadId);
      }
      if (face.text) {
        labels.set(threadId, face.text);
      }
    }),
  );
  return { labels, hide };
}

function firstUserLabelsFrom(
  resolved: Array<{
    item: { event: EventRecord };
    threadId: string;
    body: InboxBody;
  }>,
): Map<string, string> {
  const best = new Map<string, { text: string; at: string; id: string }>();
  for (const row of resolved) {
    const surface = messageSurfaceOf(row.item.event, row.body);
    const raw = row.body.body_text;
    if (surface.kind !== "user" || isAgentProtocolUserText(raw)) {
      continue;
    }
    const text = agentPromptTitle(raw) ?? listFaceText(raw);
    if (!text) {
      continue;
    }
    const current = best.get(row.threadId);
    if (
      !current ||
      row.item.event.occurred_at < current.at ||
      (row.item.event.occurred_at === current.at &&
        row.item.event.id < current.id)
    ) {
      best.set(row.threadId, {
        text,
        at: row.item.event.occurred_at,
        id: row.item.event.id,
      });
    }
  }
  return new Map([...best].map(([id, value]) => [id, value.text]));
}

async function firstUserTextIn(
  items: InboxItem[],
  resolved: Array<{
    item: { event: EventRecord };
    body: InboxBody;
  }>,
  authority: AuthorityStore,
  blobs: BlobStore,
): Promise<{ text?: string; hide: boolean }> {
  const cached = new Map(
    resolved.map((row) => [row.item.event.id, row.body] as const),
  );
  const scanned: InboxItem[] = [];
  const missing: Array<string | undefined> = [];
  for (const item of items) {
    if (isThreadStatusItem(item) || item.event.operation === "tombstone") {
      continue;
    }
    if (scanned.length >= PROMPT_READ_LIMIT) {
      break;
    }
    scanned.push(item);
    if (!cached.has(item.event.id)) {
      missing.push(item.event.content_hash);
    }
  }
  const extras =
    missing.length > 0
      ? await resolveInboxBodies(authority, blobs, missing, "meta")
      : new Map<string, InboxBody>();
  let users = 0;
  for (const item of scanned) {
    const body =
      cached.get(item.event.id) ??
      (item.event.content_hash
        ? (extras.get(item.event.content_hash) ?? {})
        : {});
    const surface = messageSurfaceOf(item.event, body);
    if (surface.kind !== "user") {
      continue;
    }
    const raw = body.body_text ?? "";
    if (isAgentProtocolUserText(raw)) {
      continue;
    }
    users += 1;
    if (users > PROMPT_USER_SCAN_LIMIT) {
      break;
    }
    const hide = isExecutorSysoutBody(raw);
    const text = agentPromptTitle(raw) ?? listFaceText(raw);
    if (text || hide) {
      return { text, hide };
    }
  }
  return { hide: false };
}


function parseThreadQuery(
  threadId: string | undefined,
): ConversationThread | undefined {
  if (!threadId?.trim()) {
    return undefined;
  }
  try {
    return parseConversationThread(threadId);
  } catch {
    return undefined;
  }
}




async function pinnedInboxHeadExtras(
  selected: InboxItem[],
  prefs: ConversationPref[],
  query: InboxListQuery,
  orgId: string,
  authority: AuthorityStore,
): Promise<InboxItem[]> {
  const hidden = normalizeInboxListView(query.list) === "hidden";
  const have = new Set(selected.flatMap(inboxItemIdentities));
  const missing = prefs
    .filter(
      (pref) =>
        pref.pinned &&
        (hidden ? pref.hidden : !pref.hidden) &&
        !have.has(pref.thread_id),
    )
    .map((pref) => pref.thread_id);
  if (missing.length === 0) {
    return [];
  }
  const extras = await authority.listInbox(orgId, {
    heads: true,
    list: normalizeInboxListView(query.list),
    thread_ids: missing,
  });
  return extras.length === 0 ? [] : headsByThread(extras);
}

/** Extra indexed head pages read when hidden agent sessions eat a page. */
const INBOX_HEADS_WALK_CAP = 4;

function inboxItemThreadId(item: InboxItem): string {
  return conversationId(item.event.source, item.event.external_id, item.event.id);
}

function visibleHeadCount(
  items: readonly InboxItem[],
  hiddenIds: ReadonlySet<string>,
): number {
  let count = 0;
  for (const item of items) {
    if (!hiddenIds.has(inboxItemThreadId(item))) {
      count += 1;
    }
  }
  return count;
}

/**
 * Keep the indexed LIMIT scan. When a page is full of agent sessions, read the
 * next few pages in this request so the window can fill without a new plan.
 */
async function walkLiveInboxHeads(input: {
  authority: AuthorityStore;
  orgId: string;
  query: InboxListQuery;
  thread: ConversationThread | undefined;
  live: InboxItem[];
  hasOlder: boolean;
  fetchLimit: number | undefined;
  pinnedIds: readonly string[];
  workIds: readonly string[];
  hiddenIds: ReadonlySet<string>;
}): Promise<{ live: InboxItem[]; hasOlder: boolean }> {
  const limit = input.query.limit;
  if (typeof limit !== "number") {
    return { live: input.live, hasOlder: input.hasOlder };
  }
  const live = [...input.live];
  let hasOlder = input.hasOlder;
  for (let walks = 0; walks < INBOX_HEADS_WALK_CAP && hasOlder; walks += 1) {
    if (visibleHeadCount(live, input.hiddenIds) >= limit) {
      break;
    }
    const boundary = headsNextBefore(live);
    if (!boundary) {
      break;
    }
    const pageLimit = input.fetchLimit ?? limit;
    const nextQuery: InboxListQuery = {
      ...input.query,
      before: boundary.before,
      before_id: boundary.before_id,
      limit: pageLimit,
    };
    const nextRecords = await input.authority.listInbox(
      input.orgId,
      inboxStoreQuery(nextQuery, input.thread),
    );
    const nextScanned = selectInboxRecords(nextRecords, nextQuery);
    if (nextScanned.length === 0) {
      hasOlder = false;
      break;
    }
    const part = partitionLiveInboxHeads({
      items: nextScanned,
      pinnedIds: input.pinnedIds,
      workIds: input.workIds,
      limit,
      fetchedCount: nextScanned.length,
      fetchLimit: input.fetchLimit,
    });
    const seen = new Set(live.map((item) => inboxItemThreadId(item)));
    let added = 0;
    for (const item of part.live) {
      const id = inboxItemThreadId(item);
      if (!id || seen.has(id)) {
        continue;
      }
      seen.add(id);
      live.push(item);
      added += 1;
    }
    const nextBoundary = headsNextBefore(live);
    if (
      added === 0 ||
      !nextBoundary ||
      (nextBoundary.before === boundary.before &&
        nextBoundary.before_id === boundary.before_id)
    ) {
      break;
    }
    hasOlder = part.hasOlder;
  }
  return { live, hasOlder };
}

function inboxItemIdentities(item: InboxItem): string[] {
  const ids = [inboxItemThreadId(item)];
  const stored = item.event.thread_id?.trim();
  if (stored && !ids.includes(stored)) {
    ids.push(stored);
  }
  return ids;
}

export function selectInboxRecords<T extends { event: EventRecord }>(
  items: T[],
  query: InboxListQuery,
): T[] {
  let selected = items;
  if (query.thread_id) {
    selected = selected.filter(
      (item) =>
        conversationId(item.event.source, item.event.external_id, item.event.id) ===
        query.thread_id,
    );
  }
  if (query.since) {
    selected = selected.filter((item) =>
      isAfterCursor(item.event, query.since ?? "", query.since_id ?? ""),
    );
  }
  if (query.heads) {
    selected = headsByThread(selected);
  }
  return takeRecentInboxItems(selected, query);
}

export function isAfterCursor(
  event: { id: string; ingested_at: string },
  since: string,
  sinceId: string,
): boolean {
  if (event.ingested_at > since) {
    return true;
  }
  return event.ingested_at === since && event.id > sinceId;
}

export function inboxStoreQuery(
  query: InboxListQuery,
  thread?: ConversationThread,
): InboxQuery {
  if (query.heads) {
    const threadIds = query.thread_ids?.length
      ? query.thread_ids
      : thread
        ? [`${thread.source}:${thread.target}`]
        : undefined;
    return {
      heads: true,
      ...(query.sweep ? { sweep: true } : {}),
      ...(query.source ? { source: query.source } : {}),
      list: normalizeInboxListView(query.list),
      before: threadIds ? undefined : query.before,
      before_id: threadIds ? undefined : query.before_id,
      limit: threadIds ? undefined : query.limit,
      ...(threadIds ? { thread_ids: threadIds } : {}),
    };
  }
  if (query.thread_id && thread) {
    return {
      thread_ids: [query.thread_id],
      since: query.since,
      since_id: query.since_id,
      before: query.before,
      before_id: query.before_id,
      limit: query.limit,
      siblings: true,
      ...(query.history ? { history: true } : {}),
    };
  }
  return {
    source: thread?.source,
    target: thread?.target,
    since: query.since,
    since_id: query.since_id,
    before: query.before,
    before_id: query.before_id,
    limit: query.limit,
    siblings: !query.disposition,
    disposition: query.disposition,
    list: normalizeInboxListView(query.list),
  };
}

export function inboxFingerprint(
  items: Array<{ event: { id: string; ingested_at: string } }>,
): string {
  return inboxDigest(items);
}

function normalizeTitle(value: string | null): string | null {
  const title = (value ?? "").replace(/\s+/g, " ").trim();
  if (title.length === 0) {
    return null;
  }
  return title.length > MAX_TITLE_LENGTH
    ? title.slice(0, MAX_TITLE_LENGTH)
    : title;
}

function toPrefView(pref: ConversationPref): ConversationPrefView {
  return {
    thread_id: pref.thread_id,
    title: pref.title,
    pinned: pref.pinned,
    hidden: pref.hidden === true,
    hidden_reason: pref.hidden_reason ?? null,
    visibility_version: pref.visibility_version ?? 0,
    last_read_at: pref.last_read_at,
    last_read_external_id: pref.last_read_external_id,
    updated_at: pref.updated_at,
  };
}

function requireThreadId(threadId: string): ConversationThread {
  try {
    return parseConversationThread(threadId);
  } catch (error) {
    const message =
      error instanceof ChannelDriverError
        ? error.message
        : "thread_id must look like source:target";
    throw new PersonalConnectorError("invalid_config", message, 400);
  }
}

function normalizeStamp(value: string | null): string | null {
  const stamp = (value ?? "").trim();
  if (!stamp) {
    return null;
  }
  const at = Date.parse(stamp);
  return Number.isFinite(at) ? new Date(at).toISOString() : stamp;
}

function normalizeCursor(value: string | null): string | null {
  const cursor = (value ?? "").replace(/\s+/g, " ").trim();
  return cursor.length > 0 ? cursor : null;
}

const INBOUND_SCAN_LIMIT = 32;

function awaitingUserThreads(
  resolved: Array<{
    item: { event: EventRecord };
    threadId: string;
    body: InboxBody;
  }>,
): Set<string> {
  const ids = new Set<string>();
  for (const row of resolved) {
    if (messageSurfaceOf(row.item.event, row.body).activity === "awaiting_user") {
      ids.add(row.threadId);
    }
  }
  return ids;
}

function inboundScansOf(
  resolved: Array<{
    item: { event: EventRecord };
    threadId: string;
    body: InboxBody;
  }>,
): ThreadInboundScan[] {
  return resolved.map(({ item, threadId, body }) => {
    const surface = messageSurfaceOf(item.event, body);
    return {
      thread_id: threadId,
      external_id: item.event.external_id,
      occurred_at: item.event.occurred_at,
      operation: item.event.operation,
      direction: surface.direction,
      activity: surface.activity,
    };
  });
}


function withInboundHint(
  threads: ConversationThread[],
  inboundByThread: ReadonlyMap<string, ThreadInboundCursor>,
): ThreadAttentionQuery[] {
  return threads.map((thread) => {
    const latest_inbound = inboundByThread.get(threadIdOf(thread));
    return latest_inbound ? { ...thread, latest_inbound } : thread;
  });
}

async function latestInboundByThread(
  page: Array<{ event: EventRecord }>,
  siblings: InboxItem[],
  cachedBodies: ReadonlyMap<string, InboxBody>,
  authority: AuthorityStore,
  blobs: BlobStore,
): Promise<Map<string, ThreadInboundCursor>> {
  const cached = collectLatestInbound(
    page.flatMap((item) => {
      const body = cachedBodies.get(item.event.id);
      if (!body) {
        return [];
      }
      const surface = messageSurfaceOf(item.event, body);
      return [
        {
          thread_id: conversationId(
            item.event.source,
            item.event.external_id,
            item.event.id,
          ),
          external_id: item.event.external_id,
          occurred_at: item.event.occurred_at,
          operation: item.event.operation,
          direction: surface.direction,
          activity: surface.activity,
        } satisfies ThreadInboundScan,
      ];
    }),
  );
  const missing = new Set<string>();
  const byThread = new Map<string, InboxItem[]>();
  for (const item of siblings) {
    const threadId = conversationId(
      item.event.source,
      item.event.external_id,
      item.event.id,
    );
    if (cached.has(threadId)) {
      continue;
    }
    missing.add(threadId);
    const bucket = byThread.get(threadId);
    if (bucket) {
      bucket.push(item);
    } else {
      byThread.set(threadId, [item]);
    }
  }
  if (missing.size === 0) {
    return cached;
  }
  const candidates: InboxItem[] = [];
  for (const threadId of missing) {
    const bucket = (byThread.get(threadId) ?? [])
      .slice()
      .sort(byEventTime)
      .reverse();
    let taken = 0;
    for (const item of bucket) {
      if (item.event.operation === "tombstone") {
        continue;
      }
      if (
        isLocalOutboundId(item.event.external_id) &&
        !cachedBodies.has(item.event.id)
      ) {
        continue;
      }
      candidates.push(item);
      taken += 1;
      if (taken >= INBOUND_SCAN_LIMIT) {
        break;
      }
    }
  }
  const needed = candidates.filter(
    (item) => item.event.content_hash && !cachedBodies.has(item.event.id),
  );
  const extras =
    needed.length > 0
      ? await resolveInboxBodies(
          authority,
          blobs,
          needed.map((item) => item.event.content_hash),
          "meta",
        )
      : new Map<string, InboxBody>();
  const fromSiblings = collectLatestInbound(
    candidates.map((item) => {
      const body =
        cachedBodies.get(item.event.id) ??
        (item.event.content_hash
          ? (extras.get(item.event.content_hash) ?? {})
          : {});
      const surface = messageSurfaceOf(item.event, body);
      return {
        thread_id: conversationId(
          item.event.source,
          item.event.external_id,
          item.event.id,
        ),
        external_id: item.event.external_id,
        occurred_at: item.event.occurred_at,
        operation: item.event.operation,
        direction: surface.direction,
        activity: surface.activity,
      };
    }),
  );
  return new Map([...fromSiblings, ...cached]);
}


export { PersonalKernelStoppedError };
