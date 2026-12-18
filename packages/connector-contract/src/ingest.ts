import type { SyncPollHint } from "./sync";

export const INGEST_SCHEMA_VERSION = "1.0" as const;

export type JsonPrimitive = boolean | number | string | null;
export type JsonValue =
  | JsonPrimitive
  | JsonValue[]
  | { [key: string]: JsonValue };

export interface ExternalPrincipalRef {
  id: string;
  display_name?: string;
}

export interface ExternalScopeRef {
  id: string;
  name?: string;
}

export interface ExternalThreadRef {
  id: string;
}

export interface WeightHints {
  urgency?: number;
  importance?: number;
  evidence_class?: "metric" | "demo" | "user_verbatim" | "decision_record" | "opinion";
  role_tier?: number;
}

export type ContentPartRole =
  | "body"
  | "attachment"
  | "transcript"
  | "metadata";

interface ContentPartBase {
  role: ContentPartRole;
  media_type: string;
  source_filename?: string;
}

export type ContentPart = ContentPartBase &
  (
    | { bytes: Uint8Array; text?: never; external_locator?: string }
    | { bytes?: never; text: string; external_locator?: never }
    | { bytes?: never; text?: never; external_locator: string }
  );

export type IngestOperation = "create" | "revise" | "tombstone";

export interface IngestRecord {
  operation: IngestOperation;
  source: string;
  external_id: string;
  revision_id?: string;
  occurred_at: string;
  actor: ExternalPrincipalRef;
  scope: ExternalScopeRef;
  type: string;
  thread?: ExternalThreadRef;
  parent_external_id?: string;
  content?: ContentPart[];
  direction_tags?: string[];
  weight_hints?: WeightHints;
  attrs?: Record<string, JsonValue>;
}

export interface IngestBatch {
  schema_version: typeof INGEST_SCHEMA_VERSION;
  connector_id: string;
  org_id: string;
  delivery_id: string;
  records: IngestRecord[];
  next_cursor?: string;
  received_at: string;
}

export type IngestRecordStatus =
  | "accepted"
  | "duplicate"
  | "quarantined"
  | "retryable_failure";

export type IngestErrorCode =
  | "invalid_envelope"
  | "invalid_record"
  | "connector_mismatch"
  | "authority_boundary_mismatch"
  | "principal_unresolved"
  | "scope_unresolved"
  | "content_unavailable"
  | "source_identity_conflict"
  | "concurrent_source_update"
  | "internal_error"
  | "unsupported_record_type";

export interface IngestRecordResult {
  external_id: string;
  status: IngestRecordStatus;
  event_id?: string;
  error_code?: IngestErrorCode;
}

export interface IngestBatchResult {
  connector_id: string;
  delivery_id: string;
  records: IngestRecordResult[];
}

export interface ConnectorCapabilities {
  webhook: boolean;
  poll: boolean;
  backfill: boolean;
  member_sync: boolean;
  edits: boolean;
  tombstones: boolean;
  attachments: boolean;
}

export interface WebhookRequest {
  headers: Readonly<Record<string, string | string[] | undefined>>;
  body: Uint8Array;
  received_at: string;
}

export interface VerifiedWebhook {
  body: Uint8Array;
  verified_at: string;
}

export interface ConnectorCursor {
  value: string;
}

export interface ConnectorPollOptions {
  /** One older/history page instead of the live/recent page. */
  older?: boolean;
  /** One latest page for the thread the user just opened. Serializable across hosts. */
  latest?: boolean;
  /**
   * In-process cancellation. Hosts build this from their deadline.
   * It is not part of the JSON envelope.
   */
  signal?: AbortSignal;
  /**
   * Download attachments.
   * - `false`: text/history only; enqueue media jobs but do not download.
   * - `true`: media lane only; drain queued downloads without fetching text.
   * - omitted: text page and drain (legacy connectors / tests).
   */
  media?: boolean;
  /**
   * Oldest record already on screen, as occurred_at.
   * With `older`, the connector asks for the page before this instant.
   * Core forwards the string and does not interpret it.
   */
  before?: string;
  /** Source external id of that record. Connectors drop the boundary row. */
  before_external_id?: string;
  /**
   * Last watermark core acked for this stream. Opaque.
   * History polls include it when one exists so the connector can start or
   * bound the older walk. The history cursor still resumes that walk.
   */
  push_watermark?: string;
  /** Records per page from the effective `ConnectorLimits.page_size`. Advisory. */
  page_size?: number;
}

/** Cumulative wait inside one connector. Core stores it by source and does not interpret `lane`. */
export interface ConnectorTimingSample {
  series: "slot_wait" | "subprocess";
  lane?: string;
  count: number;
  sum_ms: number;
  max_ms: number;
  last_ms: number;
}

export interface PollResult {
  batch: IngestBatch;
  next_cursor?: string;
  has_more?: boolean;
  /** Remaining attachment jobs after this page. Opaque to the kernel. */
  media_pending?: boolean;
  /** Optional lifecycle hint so core scheduling stays wire-agnostic. Required for poll connectors. */
  poll_hint?: SyncPollHint;
  /**
   * Latest cumulative timing for this connector process.
   * A later poll replaces the previous snapshot for the same source.
   */
  timing?: ConnectorTimingSample[];
  /**
   * Column bags for a page that has no records.
   * The kernel stores them before committing the cursor.
   * A page that already stamps the bag onto a record omits this.
   */
  conversation_updates?: Array<{
    thread_id: string;
    attributes: Record<string, string>;
    observed_at: string;
  }>;
}

export interface BackfillRange {
  from: string;
  to: string;
}

export interface MembershipBatch {
  scope: ExternalScopeRef;
  members: ExternalPrincipalRef[];
}

export type ConnectorSourceMode = "poll" | "webhook" | "hybrid";

export const INGEST_RECORD_TYPES = [
  "message",
  "thread_reply",
  "task",
  "thread_status",
  "activity",
  "prompt",
] as const;

export type IngestRecordType = (typeof INGEST_RECORD_TYPES)[number];

export function isIngestRecordType(value: unknown): value is IngestRecordType {
  return (
    value === "message" ||
    value === "thread_reply" ||
    value === "task" ||
    value === "thread_status" ||
    value === "activity" ||
    value === "prompt"
  );
}

export interface ConnectorQuotaHint {
  tokens: number;
  window_ms: number;
}

/**
 * Upstream limits only the connector knows. Connector live tails and Core
 * history/media pulls stay inside them. Every field is optional; a runtime
 * adjustment replaces the declared value for that installation.
 */
export interface ConnectorLimits {
  /** Concurrent core-driven pulls per installation. */
  max_concurrency?: number;
  /** Install-level token bucket. Takes precedence over `quota`. */
  rate?: ConnectorQuotaHint;
  /** Records per pulled page. Forwarded as `ConnectorPollOptions.page_size`. */
  page_size?: number;
}

export interface ChannelConnector {
  readonly source: string;
  /**
   * Declared upstream read mode. Omit when polling is available.
   * Undeclared methods must not exist; the kernel never infers them.
   */
  readonly source_mode?: ConnectorSourceMode;
  /**
   * Optional install-level token bucket. The kernel applies one default
   * from env; a connector may declare a tighter budget. Not per-source.
   */
  readonly quota?: ConnectorQuotaHint;
  readonly limits?: ConnectorLimits;

  poll?(
    cursor: ConnectorCursor | null,
    options?: ConnectorPollOptions,
  ): Promise<PollResult>;
  capabilities?(): ConnectorCapabilities;
  verifyWebhook?(request: WebhookRequest): Promise<VerifiedWebhook>;
  handleWebhook?(webhook: VerifiedWebhook): Promise<IngestBatch>;
  backfill?(range: BackfillRange): AsyncIterable<IngestBatch>;
  syncMembers?(scope: ExternalScopeRef): Promise<MembershipBatch>;
}

export type ConnectorInstallationStatus =
  | "enabled"
  | "disabled"
  | "needs_attention";

/** An installation whose connector type has no loaded plugin. Data stays; sync does not run. */
export const PLUGIN_MISSING_MARK = "插件缺失";

export interface ConnectorInstallation {
  id: string;
  org_id: string;
  connector_type: string;
  status: ConnectorInstallationStatus;
  config: Record<string, JsonValue>;
  credentials_ref?: string;
  /** Package that registered connector_type when this installation was created or backfilled. */
  plugin_id?: string;
  /** Set when no loaded plugin owns connector_type. Status stays enabled, disabled, or needs_attention. */
  plugin_mark?: typeof PLUGIN_MISSING_MARK;
  created_at: string;
  updated_at: string;
}

export interface NewConnectorInstallation {
  id: string;
  org_id: string;
  connector_type: string;
  status: ConnectorInstallationStatus;
  config: Record<string, JsonValue>;
  credentials_ref?: string;
  plugin_id?: string;
  created_at: string;
}
