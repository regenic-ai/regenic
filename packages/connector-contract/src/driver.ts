import type { Plugin, PluginHandle } from "@regenic/plugin-host";
import type { TaskExecutor, WorkMcpServer } from "./executor";
import type {
  AttentionAck,
  MessageReceipt,
  PromptAnswer,
  ThreadAttention,
  ThreadInboundCursor,
  ThreadPrompt,
} from "./attention";
import type { CopyRef, LocaleHref, PluginLocaleTable } from "./copy";
import type {
  DeliveryReceipt,
  EgressRegistry,
  RegisteredEgress,
} from "./egress";
import type {
  ChannelConnector,
  ConnectorInstallation,
  IngestBatch,
  JsonValue,
  NewConnectorInstallation,
  ConnectorSourceMode,
} from "./ingest";
import type { KeychainSecretRef } from "./credentials";
import type { ConnectorLivePushHost } from "./live-push";
import type { SyncCatalogMember, SyncDirectoryMember, SyncSource } from "./sync";
import type {
  PushIngestAck,
  PushIngestBatch,
  PushReconcileContext,
  PushReconcileReport,
} from "./push";

export interface UnitKindEntry {
  id: string;
  label: CopyRef;
}

/** How an extension compares this key's values. Values are always strings. */
export type ConversationFieldType = "text" | "number" | "date" | "datetime" | "enum";

/** One stable value of an `enum` field. The record carries `value`; people see `label`. */
export interface ConversationFieldOption {
  value: string;
  label: CopyRef;
}

/** Display name for one key this source puts in `conversation_attributes`. */
export interface ConversationFieldEntry {
  key: string;
  label: CopyRef;
  /**
   * Omitted means `text`. `number` values are plain decimals such as `-3` or `1234.5`, with no
   * separators or unit. `date` values are `YYYY-MM-DD`. `datetime` values are UTC ISO 8601 ending
   * in `Z`. `enum` needs `options`.
   */
  type?: ConversationFieldType;
  options?: ConversationFieldOption[];
}

export interface SubjectCatalog {
  kinds: UnitKindEntry[];
  conversation_fields?: ConversationFieldEntry[];
}

export interface ConnectorSecrets {
  read(
    connectorType: string,
    installationId: string,
    field: string,
  ): Promise<string | undefined>;
  write(ref: KeychainSecretRef, secret: string): void;
}

export interface ConnectorStreamBinding {
  stream_key?: string;
  thread_id?: string;
  label?: string;
  pace?: ConnectorStream["pace"];
}

export type RegisteredConnector = Pick<ChannelConnector, "source"> & {
  poll: NonNullable<ChannelConnector["poll"]>;
  source_mode?: ChannelConnector["source_mode"];
  quota?: ChannelConnector["quota"];
  limits?: ChannelConnector["limits"];
};

export interface ConnectorRegistry {
  register(
    installationId: string,
    connector: RegisteredConnector,
    binding?: ConnectorStreamBinding,
  ): () => void;
  get(
    installationId: string,
    streamKey?: string,
  ): RegisteredConnector | undefined;
  getStream(
    installationId: string,
    streamKey?: string,
  ): ConnectorStream | undefined;
  listStreams(installationId: string): ConnectorStream[];
  unregister(installationId: string, streamKey: string): boolean;
}

export interface ConnectorHost {
  get(name: "connectors"): ConnectorRegistry;
  get(name: "egress"): EgressRegistry;
  plugin<C>(plugin: Plugin<C>, config?: C): Promise<PluginHandle>;
  now(): string;
  secrets: ConnectorSecrets;
  /**
   * Submit one batch of new records. Core dedupes and acks. Drivers must not
   * write Events themselves.
   */
  push?(
    installation: Pick<ConnectorInstallation, "id" | "org_id">,
    batch: PushIngestBatch,
  ): Promise<PushIngestAck>;
  /** Last watermark this installation acked for one stream. Opaque to core. */
  ackedWatermark?(
    installation: Pick<ConnectorInstallation, "id">,
    streamKey: string,
  ): Promise<string | undefined>;
  /** Current core pressure so connector-owned tails yield before UI stalls. */
  pushPressure?(): "ok" | "elevated" | "critical";
  /** Host-owned live tail registry; avoids one registry per plugin dependency tree. */
  livePush?: ConnectorLivePushHost;
}

export interface ConversationThread {
  source: string;
  target: string;
}

/** Kernel-owned threads this install should keep live. Drivers may add a cheap peek. */
export interface ResolveStreamsOptions {
  threads?: ConversationThread[];
  /**
   * Directory members from SyncEngine. Drivers may use labels without another
   * census so live ticks stay cheap.
   */
  catalog?: readonly SyncCatalogMember[];
  /** First seed or an explicit sync. Not the paced live tick. */
  discover?: boolean;
}

/** Store-derived inbound cursor. Connectors may use it as an opaque hint. */
export interface ThreadAttentionQuery extends ConversationThread {
  latest_inbound?: ThreadInboundCursor;
}

/** Outbound ids are opaque. Connectors recognize their own message ids. */
export interface ThreadReceiptQuery extends ConversationThread {
  outbound: Array<{ external_id: string; occurred_at: string }>;
}

export type ListTitleMode = "conversation" | "face" | "prompt";
export interface ChannelCapabilities {
  sync: boolean;
  reply: boolean;
  create: boolean;
  /**
   * This enabled installation allows direct tasks through a registered
   * TaskExecutor with the same catalog.source as this driver. Independent of
   * channel create/createThread; declare only when execution is enabled.
   */
  execute?: boolean;
  /**
   * After an outbound, treat silence as waiting for the other side.
   * Session/agent channels set this. Chat channels leave it unset.
   */
  await_reply?: boolean;
  /**
   * How the desktop titles a conversation in lists.
   * Chat channels set `conversation` (group / DM / channel name).
   * Session/agent channels set `prompt` (first user message).
   * Omit it to keep the visible-message face.
   * This does not decide search. Search uses `agent_sessions`.
   */
  list_title?: ListTitleMode;
  /**
   * Sessions on this installation are agent or executor conversations.
   * Search keeps them apart from ordinary channel apps. A chat channel may
   * still set `list_title: "prompt"` and remain an ordinary app.
   */
  agent_sessions?: boolean;
  /**
   * Opening a conversation should pull a recent page through this driver.
   * Chat history sources set this. Session journals leave it unset.
   */
  hydrate_on_open?: boolean;
  /**
   * This install can list and answer live thread prompts.
   * Session agents that pause for a human set this.
   */
  prompts?: boolean;
  /**
   * This install can report and ack whether I have seen inbound.
   * Absence still uses the local last_read cursor.
   */
  attention?: boolean;
  /**
   * This install can report whether the peer has read my outbound.
   * Session agents omit it. Chat channels set it only when a real API exists.
   */
  receipts?: boolean;
  /**
   * Creating a conversation requires the first user task.
   * Desktop keeps a local draft; `createThread` receives `text` and starts the run.
   * The kernel seeds that outbound and does not await the first poll.
   * Omit it (DSH): `createThread` opens an empty session; the first text is a normal send.
   */
  create_with_task?: boolean;
  /**
   * `createThread` attaches `mcp_servers` to the new agent, so it can call
   * tools such as the work context MCP. Omit when the agent cannot.
   */
  create_mcp?: boolean;
  /**
   * Outbound follow-ups during `activity: working` are held by this connector
   * until the current run ends. Desktop may count them as waiting.
   * Omit it (DSH): send is accepted immediately (the peer queues).
   */
  hold_while_working?: boolean;
  /**
   * Engine may reveal a pairing / install secret for this install.
   * Requires `readPairingCode`.
   */
  pairing_code?: boolean;
  /**
   * Browser / extension Origin may authorize with a live key.
   * Requires `authorizeLiveAccess`.
   */
  browser_live?: boolean;
}

/** Readiness of one local helper. Connectors report the phase; the host does not infer it from copy. */
export type LocalServicePhase = "missing" | "signed_out" | "ready" | "outdated";

export interface ConnectorCatalogServiceState {
  ready: boolean;
  hint?: CopyRef;
  phase?: LocalServicePhase;
  required_version?: string;
  found_version?: string;
}

export interface ConnectorCatalogFieldOption {
  value: string;
  label: CopyRef;
  kind?: string;
  title?: string;
}

export interface ConnectorCatalogProbe {
  services?: Record<string, ConnectorCatalogServiceState>;
  field_options?: Record<string, ConnectorCatalogFieldOption[]>;
}

export interface ConnectorFieldOptionsRequest {
  field: string;
  query?: string;
  cursor?: string;
  limit?: number;
  values?: Record<string, string | number | boolean | string[]>;
}

export interface ConnectorFieldOptionsPage {
  options: ConnectorCatalogFieldOption[];
  next_cursor?: string;
}

/** Drivers declare their own install card. The host does not keep a parallel catalog. */
export interface DriverCatalogFieldWhen {
  field: string;
  value?: string;
  values?: string[];
}

export interface DriverInstallConfirm {
  when: DriverCatalogFieldWhen;
  warning: CopyRef;
  ack: CopyRef;
}

export interface DriverCatalogField {
  key: string;
  label: CopyRef;
  required?: boolean;
  placeholder?: CopyRef;
  description?: CopyRef;
  group?: CopyRef;
  advanced?: boolean;
  /** Omitted for legacy string/CSV fields. */
  type?: "string" | "number" | "boolean" | "string_array";
  widget?: "text" | "password" | "directory" | "select" | "multi_select" | "number" | "switch";
  default?: string | number | boolean | string[];
  min?: number;
  max?: number;
  multiple?: boolean;
  secret?: boolean;
  options?: ConnectorCatalogFieldOption[];
  /** Accept values outside suggested static options. */
  allow_custom?: boolean;
  /** Load options through listCatalogFieldOptions rather than from the catalog. */
  dynamic_options?: boolean;
  /** Non-secret field keys supplied to the backend option loader. */
  options_depends_on?: string[];
  /** Restrict this field's options to the CSV values of another field. */
  filter_options_by?: string;
  /** Persist resolved option titles under this config key. */
  option_labels_key?: string;
  visible_when?: DriverCatalogFieldWhen;
}

export interface DriverCatalogPrerequisite {
  kind: "env" | "local_service";
  key: string;
  label: CopyRef;
  required?: boolean;
  hint?: CopyRef;
  visible_when?: DriverCatalogFieldWhen;
}

export interface DriverCatalogSetupStep {
  title: CopyRef;
  body?: CopyRef;
  command?: string;
  href?: LocaleHref;
  visible_when?: DriverCatalogFieldWhen;
  /** Local-service prerequisite this step follows. */
  when_service?: string;
  /** Show only while that service is in this phase. */
  when_phase?: LocalServicePhase;
}

/** Optional file import the Engine card can offer without a per-channel API. */
export interface DriverImportFiles {
  accept: string;
  max_bytes?: number;
  title?: CopyRef;
  description?: CopyRef;
}

export interface ConnectorImportInput {
  content: string;
  file_name?: string;
  org_id: string;
  local_principal_id: string;
  received_at: string;
  existing_external_ids?: readonly string[];
}

export interface ConnectorImportParseResult {
  file_hash: string;
  batches: IngestBatch[];
  errors: Array<{ line?: number; code?: string; message: string }>;
}

export interface DriverInstallCatalog {
  title: CopyRef;
  description: CopyRef;
  credential_hint: CopyRef;
  /**
   * Human label for `driver.source`. Inbox and Engine read this.
   * Omit it to use CHANNELS, then title, then SOURCE.
   */
  channel_label?: CopyRef;
  singleton?: boolean;
  /** Omitted when isolation is unknown. Independent of installation cardinality. */
  identity?: { mode: "none" | "shared" | "isolated" };
  /** Version 2 uses typed field values and core validation. Omit for legacy catalogs. */
  form_version?: 2;
  fields?: DriverCatalogField[];
  /**
   * After install or config save, pin one local executor to this installation
   * when it can execute tasks. The desktop does not ask for a second install.
   */
  bind_executor?: boolean;
  /**
   * Replaces the sync controls while an enabled installation is not syncing.
   * Connectors that omit it keep the normal sync controls.
   */
  sync_unavailable_hint?: CopyRef;
  prerequisites?: DriverCatalogPrerequisite[];
  /**
   * Numbered setup the Engine dialog renders above the form.
   * The desktop does not hard-code steps per connector type.
   */
  setup_steps?: DriverCatalogSetupStep[];
  /**
   * Optional second confirmation before install/save when `when` matches form values.
   */
  install_confirm?: DriverInstallConfirm;
  /**
   * File picker on the Engine card. The desktop does not hard-code importers.
   */
  import_files?: DriverImportFiles;
  instance_label?: CopyRef;
  instance_detail_key?: string;
}
export interface DriverInstallPresentation {
  label: CopyRef;
  detail: CopyRef | null;
}

export interface ConnectorStreamPace {
  idle_ms?: number;
  catch_up_pages?: number;
}

export interface ConnectorStream {
  stream_key: string;
  connector: Pick<ChannelConnector, "source"> & {
    poll: NonNullable<ChannelConnector["poll"]>;
    source_mode?: ChannelConnector["source_mode"];
    quota?: ChannelConnector["quota"];
    limits?: ChannelConnector["limits"];
  };
  pace?: ConnectorStreamPace;
  thread_id?: string;
  label?: string;
}

export class ChannelDriverError extends Error {
  constructor(
    readonly code:
      | "invalid_config"
      | "missing_credentials"
      | "sync_failed"
      | "send_failed"
      | "unsupported_channel"
      | "no_sender"
      | "throttled",
    message: string,
    readonly reason?: string,
  ) {
    super(message);
    this.name = "ChannelDriverError";
  }
}

/** Only for a whole send rejected before any message was accepted or queued. */
export class SendNotAcceptedError extends ChannelDriverError {
  constructor(code: ChannelDriverError["code"], message: string, reason?: string) {
    super(code, message, reason);
    this.name = "SendNotAcceptedError";
  }
}

/** Identity, install, match, and declared capabilities. Every driver implements this. */
export interface ChannelDriverCore {
  readonly connector_type: string;
  readonly source: string;
  /**
   * Every thread of `source` is an agent or executor session.
   * Ordinary search keeps excluding that source after uninstall, while this
   * driver is still registered. Omit it when installs share `source`.
   */
  readonly agent_source?: boolean;
  /**
   * Declared upstream acquisition mode for history/catalog work. Omit when
   * polling is available. New-message delivery always uses push ingest.
   */
  readonly source_mode?: ConnectorSourceMode;
  /** Contract version. Omit for 1.0. Newer values are skipped at load. */
  readonly connector_protocol?: string;
  install(input: {
    id: string;
    org_id: string;
    config: Record<string, unknown>;
    now: string;
    secrets?: ConnectorSecrets;
  }): NewConnectorInstallation | Promise<NewConnectorInstallation>;
  matchesThread(
    installation: ConnectorInstallation,
    thread: ConversationThread,
  ): boolean;
  ownsThread(
    installation: ConnectorInstallation,
    thread: ConversationThread,
  ): boolean;
  capabilities(installation: ConnectorInstallation): ChannelCapabilities;
  /**
   * Thread ids this install owns, as a prefix of `source:target`.
   * Set it when several installs share `source` and only some are agent apps.
   * Omit it when every thread of `source` belongs to this driver.
   */
  threadIdPrefix?(installation: ConnectorInstallation): string;
}

/** Mount and poll streams. Required while poll/hybrid is the live source mode. */
export interface ChannelSourcePort {
  resolveStreams(
    installation: ConnectorInstallation,
    host: ConnectorHost,
    env: NodeJS.ProcessEnv,
    options?: ResolveStreamsOptions,
  ): Promise<ConnectorStream[]>;
  resolveThreadStream(
    installation: ConnectorInstallation,
    thread: ConversationThread,
    host: ConnectorHost,
    env: NodeJS.ProcessEnv,
  ): Promise<ConnectorStream>;
  /**
   * Optional directory source for the kernel SyncEngine.
   * Live ticks must not census; the engine pages this separately.
   */
  bindSyncSource?(
    installation: ConnectorInstallation,
    host: ConnectorHost,
    env: NodeJS.ProcessEnv,
  ): Promise<SyncSource>;
}

/** Optional send / create. Absent means the kernel returns 501. */
export interface EgressQueueItem {
  id: string;
  thread_id: string;
  chat_id: string;
  text: string;
  send_now: boolean;
  delay_ms: number;
  created_at: string;
  expires_at: string;
}

export interface ChannelSinkPort {
  createThread(
    installation: ConnectorInstallation,
    host: ConnectorHost,
    env: NodeJS.ProcessEnv,
    options?: {
      cwd?: string;
      text?: string;
      /** Only drivers that declare `create_mcp` read this. */
      mcp_servers?: Record<string, WorkMcpServer>;
    },
  ): Promise<ConversationThread>;
  bindEgress(
    installation: ConnectorInstallation,
    thread: ConversationThread,
    host: ConnectorHost,
    env: NodeJS.ProcessEnv,
  ): Promise<RegisteredEgress>;
  outboundId(thread: ConversationThread, receipt: DeliveryReceipt): string;
  /**
   * Optional drain for adapters that cannot write the channel in-process
   * (a local browser extension). The kernel exposes this as a generic
   * connector egress queue, not a per-channel API.
   */
  listEgressQueue?(installation: ConnectorInstallation): EgressQueueItem[];
  ackEgressQueue?(
    installation: ConnectorInstallation,
    id: string,
  ): { acknowledged: boolean };
}

export type WebhookConnector = Pick<
  ChannelConnector,
  "source" | "source_mode" | "quota" | "limits" | "verifyWebhook" | "handleWebhook"
>;

export type ConnectorStopReason =
  | "disable"
  | "delete"
  | "reconfigure"
  | "clear"
  | "shutdown";

/** A stored attachment pointer the person asked to download again. */
export interface AttachmentRetry {
  thread_id: string;
  external_id: string;
  external_locator: string;
  filename?: string;
  media_type?: string;
  occurred_at: string;
  actor_id?: string;
  direction?: "inbound" | "outbound";
  text?: string;
}

export interface ConnectorStopContext {
  reason: ConnectorStopReason;
  signal: AbortSignal;
}

export interface ConnectorConnectionContext {
  ingest?: {
    url: string;
    header: "x-regenic-ingest-token";
    token: string;
  };
}

/** Provider-normalized limits for one model. Unknown access never grants eligibility. */
export interface InferenceCapacity {
  /** Optional observed budget and rate, both in the same provider unit. */
  meter?: {
    unit: string;
    remaining: number | null;
    rate: number | null;
    per: "token" | "request";
  };
  access: "allowed" | "denied" | "unknown";
  requests: number | "unlimited" | null;
  tokens?: number | null;
}

/** Read-only provider data for the identity used by an installation. */
export interface ConnectionObservation {
  authorization: "authenticated" | "unauthenticated" | "unknown";
  quotas?: Array<{
    kind: string;
    remaining_percent?: number | null;
    /** Raw counts retain their provider-defined unit and are not converted into percentages. */
    remaining?: number | null;
    limit?: number | null;
    unit?: string;
    unlimited: boolean;
    reset_at?: string;
  }>;
}

export interface ChannelDriver
  extends ChannelDriverCore, ChannelSourcePort, Partial<ChannelSinkPort> {
  /**
   * Normalize an authenticated push before core validates and ingests it.
   * Out-of-process multi-install drivers use this to enforce their namespace
   * instead of trusting the remote process to apply the advertised prefix.
   */
  transformPushBatch?(
    installation: ConnectorInstallation,
    batch: unknown,
  ): unknown;
  /**
   * With stopInstallation, once before the first asynchronous runtime call of
   * each activation, including re-enable. Catalog/probe/install metadata never
   * activates an installation. Synchronous queue reads do not start resources;
   * waitThread falls back to polling until this hook completes.
   */
  startInstallation?(
    installation: ConnectorInstallation,
    host: ConnectorHost,
  ): Promise<void>;
  /**
   * Hang previously discovered streams back into memory.
   * Reads no directory and takes no sync-plane lock. The live tail
   * then sees those streams without anyone opening a conversation.
   */
  mountCatalogStreams?(
    installation: ConnectorInstallation,
    host: ConnectorHost,
    env: NodeJS.ProcessEnv,
    members: readonly SyncDirectoryMember[],
  ): Promise<void>;
  /**
   * Complete an out-of-process connector handshake after the installation is
   * durable. Returned values are merged into the non-secret installation config.
   */
  connectInstallation?(
    installation: ConnectorInstallation,
    host: ConnectorHost,
    env: NodeJS.ProcessEnv,
    context: ConnectorConnectionContext,
  ): Promise<Record<string, JsonValue> | void>;
  /** Build a task executor owned by this installation. */
  bindExecutor?(
    installation: ConnectorInstallation,
    host: ConnectorHost,
    env: NodeJS.ProcessEnv,
  ): Promise<TaskExecutor>;
  /**
   * Awaitably stop local collection and owned processes, not remote logout or
   * credential deletion. Must be idempotent and reject if stopping fails.
   * The host fences new calls before draining admitted calls and invoking this
   * hook. Honor signal to bound cleanup; a failed stop remains fenced and can
   * be retried. startInstallation opens a new activation after a successful stop.
   */
  stopInstallation?(
    installation: ConnectorInstallation,
    host: ConnectorHost,
    context: ConnectorStopContext,
  ): Promise<void>;
  /**
   * Bind the install-level webhook translator. Required when
   * `source_mode` is webhook or hybrid. The kernel ingest path calls
   * this; drivers must not write Events themselves.
   */
  bindWebhook?(
    installation: ConnectorInstallation,
    host: ConnectorHost,
    env: NodeJS.ProcessEnv,
  ): Promise<WebhookConnector>;
  /**
   * Plugin-owned locale tables. English is the source. Host chrome
   * stays in the desktop catalog.
   */
  locales?(): readonly PluginLocaleTable[];
  /**
   * Low-frequency, per-installation gap check: compare
   * `context.listWatermarks()` with the channel and re-push what is missing.
   * The kernel never substitutes a latest-message poll.
   */
  reconcilePush?(
    installation: ConnectorInstallation,
    host: ConnectorHost,
    context: PushReconcileContext,
  ): Promise<PushReconcileReport | void>;
  /**
   * Pure local comparison key for an independently bound account. Return null for
   * shared/legacy rows. Never include a secret or depend on token rotation.
   * Only the connector verifies the signed-in principal at runtime.
   */
  accountBinding?(installation: NewConnectorInstallation): string | null;
  /**
   * Install card. Absent means this driver does not appear in Engine.
   */
  installCatalog?(input?: { env?: NodeJS.ProcessEnv }): DriverInstallCatalog;
  /**
   * Translate a user-picked file into ingest batches. Optional.
   * Declared together with `installCatalog().import_files`. The kernel
   * writes Events; the driver does not.
   */
  parseImport?(input: ConnectorImportInput): ConnectorImportParseResult | Promise<ConnectorImportParseResult>;
  /**
   * Subscribe to absentee notify for one sysout thread. The driver must not
   * write Events; the kernel follow/polls that stream, then reaps. Omit when
   * the channel has no wait fd (history poll stays the catch-up).
   */
  waitThread?(
    installation: ConnectorInstallation,
    thread: ConversationThread,
    host: ConnectorHost,
    env: NodeJS.ProcessEnv,
    onNotify: () => void,
  ): (() => void) | undefined;
  /** Optional aliases for write-back. Kernel matches these exactly. */
  writeBackLabels?(label: string): string[];
  /**
   * Optional work-unit vocabulary. Recipes equality-match `unit_kind`.
   * Chat channels omit this. The kernel does not interpret the ids.
   */
  subjectCatalog?(): SubjectCatalog;
  presentInstall?(
    installation: ConnectorInstallation,
    input?: { env?: NodeJS.ProcessEnv },
  ): DriverInstallPresentation;
  /**
   * Local service / env readiness for Engine prerequisites.
   * Must not enumerate source resources (chat lists, agents).
   * Those belong on `listCatalogFieldOptions`.
   */
  probeCatalog?(input: {
    env: NodeJS.ProcessEnv;
    /** Saved installations for this connector, so probes can use configured targets. */
    installations?: readonly ConnectorInstallation[];
  }): Promise<ConnectorCatalogProbe>;
  /**
   * Form dropdowns. The kernel calls this when the user opens install/edit,
   * never on `GET /v1/me/engine`.
   */
  listCatalogFieldOptions?(input: {
    env: NodeJS.ProcessEnv;
  }): Promise<NonNullable<ConnectorCatalogProbe["field_options"]>>;
  listCatalogFieldOptionsPage?(input: ConnectorFieldOptionsRequest & {
    env: NodeJS.ProcessEnv;
  }): Promise<ConnectorFieldOptionsPage>;
  /** Only needed for credentials held in a connector-owned legacy store. */
  catalogCredentialStatus?(installation: ConnectorInstallation): Promise<Record<string, boolean>>;
  /** Provider account status and quota, without credentials or user identifiers. */
  observeConnection?(installation: ConnectorInstallation): Promise<ConnectionObservation>;
  /** Billing path covered by the inference estimate. No automatic paid overage. */
  inferenceBilling?: "included" | "paid";
  /** Optional read-only estimate for a new inference, independent of connection status. */
  inferenceCapacity?(installation: ConnectorInstallation, model: string): Promise<InferenceCapacity>;
  clearCatalogCredential?(installation: ConnectorInstallation, field: string): Promise<void>;
  resolveConversationLabels?(
    installation: ConnectorInstallation,
    threads: ConversationThread[],
    env: NodeJS.ProcessEnv,
  ): Promise<Map<string, string>>;
  listPrompts?(
    installation: ConnectorInstallation,
    thread: ConversationThread,
    host: ConnectorHost,
    env: NodeJS.ProcessEnv,
  ): Promise<ThreadPrompt[]>;
  /** Returns undefined until the connector has a complete snapshot. */
  promptSnapshot?(installation: ConnectorInstallation, thread: ConversationThread): readonly ThreadPrompt[] | { questions_empty: true } | undefined;
  answerPrompt?(
    installation: ConnectorInstallation,
    thread: ConversationThread,
    answer: PromptAnswer,
    host: ConnectorHost,
    env: NodeJS.ProcessEnv,
  ): Promise<{ accepted: boolean }>;
  readAttention?(
    installation: ConnectorInstallation,
    threads: ThreadAttentionQuery[],
    host: ConnectorHost,
    env: NodeJS.ProcessEnv,
  ): Promise<Map<string, ThreadAttention>>;
  ackAttention?(
    installation: ConnectorInstallation,
    thread: ConversationThread,
    ack: AttentionAck,
    host: ConnectorHost,
    env: NodeJS.ProcessEnv,
  ): Promise<void>;
  readReceipts?(
    installation: ConnectorInstallation,
    threads: ThreadReceiptQuery[],
    host: ConnectorHost,
    env: NodeJS.ProcessEnv,
  ): Promise<Map<string, MessageReceipt>>;
  surfaceGeneration?(
    installation: ConnectorInstallation,
    host: ConnectorHost,
  ): string;
  /**
   * Optional pairing / install secret for Engine reveal.
   * Declared with `capabilities.pairing_code`.
   */
  readPairingCode?(
    installation: ConnectorInstallation,
    secrets?: ConnectorSecrets,
  ): Promise<string | undefined>;
  /**
   * Authorize a browser / extension live request for this install.
   * Declared with `capabilities.browser_live`. Throws `ChannelDriverError`
   * when the presented key / origin is not allowed.
   */
  authorizeLiveAccess?(
    installation: ConnectorInstallation,
    input: {
      apiKey?: string;
      origin?: string;
      env: NodeJS.ProcessEnv;
      secrets?: ConnectorSecrets;
    },
  ): Promise<void>;
  /**
   * Locators still waiting in this install's attachment queue, keyed by thread id.
   * Return a thread only when this driver owns it. An empty set means nothing
   * is queued. Must not download bytes or contact the source.
   */
  queuedAttachmentLocators?(
    installation: ConnectorInstallation,
    threadIds: readonly string[],
  ): ReadonlyMap<string, ReadonlySet<string>>;
  /**
   * Subset of the queue whose bytes are being downloaded now.
   * Omit a thread when nothing is in flight. Must not download bytes.
   */
  pullingAttachmentLocators?(
    installation: ConnectorInstallation,
    threadIds: readonly string[],
  ): ReadonlyMap<string, ReadonlySet<string>>;
  /**
   * Put one stored pointer back on the attachment queue.
   * Return false when this driver does not own the locator.
   * Must not download bytes; the kernel drains the queue afterwards.
   */
  retryAttachment?(
    installation: ConnectorInstallation,
    input: AttachmentRetry,
  ): boolean;
  /**
   * Clear connector-owned operational caches after Core data is cleared.
   * The hook cannot access Authority, Ingest, or Blob services.
   */
  onStoreClear?(
    installations: readonly ConnectorInstallation[],
    host: ConnectorHost,
  ): void | Promise<void>;
}

export function requireConnectorStream(
  registry: ConnectorRegistry,
  installationId: string,
  streamKey?: string,
): ConnectorStream {
  const stream = registry.getStream(installationId, streamKey);
  if (!stream) {
    throw new ChannelDriverError("sync_failed", "Connector failed to mount");
  }
  return stream;
}

export function parseConversationThread(threadId: string): ConversationThread {
  const colon = threadId.indexOf(":");
  if (colon <= 0 || colon === threadId.length - 1) {
    throw new ChannelDriverError(
      "invalid_config",
      "thread_id must look like source:target",
    );
  }
  return {
    source: threadId.slice(0, colon),
    target: threadId.slice(colon + 1),
  };
}
