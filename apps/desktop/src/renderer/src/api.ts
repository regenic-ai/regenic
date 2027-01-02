import type { PluginApplyOperation } from "../../shared/plugin-apply";
import { PluginApplyConnectionError } from "../../shared/plugin-apply";
import { t } from "../../shared/i18n";
import type {
  AgentContextRead,
  ConversationPrefView,
  CreatedConversation,
  DataDirectoryAction,
  DataDirectoryPlan,
  EngineExecutorView,
  EngineInstallationView,
  ExecutorCatalogEntry,
  ExecutorKind,
  ForwardMode,
  ForwardView,
  InboxViewItem,
  KernelSettingsView,
  Locale,
  MessageDisposition,
  MessageReceipt,
  PersonalDispatchPolicy,
  PersonalSyncSettings,
  PersonalSyncSettingsView,
  PersonalEngineView,
  PersonalContextBundle,
  PersonalContextDiff,
  PersonalContextSnapshotIndexEntry,
  PersonalExpandedSearchResult,
  PersonalSearchAnswer,
  PersonalSearchBoundary,
  PersonalSearchWindow,
  PersonalSearchSource,
  SemanticIndexStatus,
  PersonalContextView,
  PersonalHeartbeatView,
  PluginInventoryItem,
  PromptAnswerItem,
  RecipeLastRun,
  RecipeView,
  ReplyAttachmentInput,
  ReplyView,
  StoreClearView,
  StoreView,
  SyncRunMode,
  SyncRunView,
  ThreadPrompt,
  UiPrefsView,
  ConnectorImportView,
  CancellationJobView,
  WorkIdentityDiagnosticView,
  WorkRunDetail,
} from "./types";
import {
  flowConfigFromFields,
  recipeFromFlowRecord,
  type FlowWireRecord,
} from "./flow-wire.ts";
import { activeLocale } from "../../shared/i18n.ts";
import { throwKernelError } from "./kernel-request.ts";
import { normalizeListTitle } from "./types";

let currentOrigin = window.regenic?.apiOrigin ?? "http://127.0.0.1:4370";

type ApiOriginListener = (origin: string) => void;
const apiOriginListeners = new Set<ApiOriginListener>();

if (window.regenic?.onApiOriginChanged) {
  window.regenic.onApiOriginChanged((origin) => {
    currentOrigin = origin;
    for (const listener of apiOriginListeners) {
      listener(origin);
    }
  });
}

function origin(): string {
  return currentOrigin;
}

const KERNEL_FETCH_MS = 120_000;
/** Hard ceiling so inbox fetches cannot pin a localhost connection forever. */
const INBOX_FETCH_MS = 30_000;
/** Engine snapshot is local + cached probes. Do not wait on catalog listing. */
const ENGINE_FETCH_MS = 8_000;
const HEARTBEAT_FETCH_MS = 3_000;
/** Settings reads share the interactive reader. Do not wait out a stuck call. */
const SETTINGS_FETCH_MS = 3_000;

export type InboxFetchInit = {
  signal?: AbortSignal;
  /** Overrides the default inbox ceiling when set. */
  timeoutMs?: number;
};

export function isInboxAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "AbortError" || error.name === "TimeoutError")
  );
}

function inboxRequestSignal(init?: InboxFetchInit): AbortSignal {
  const timeoutMs = init?.timeoutMs ?? INBOX_FETCH_MS;
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!init?.signal) {
    return timeout;
  }
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([init.signal, timeout]);
  }
  return init.signal.aborted ? init.signal : timeout;
}

export function isKernelTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  if (
    error.name === "AbortError" ||
    error.name === "TimeoutError" ||
    error.name === "KernelTimeoutError"
  ) {
    return true;
  }
  return /still handling this send|timed out/i.test(error.message);
}

export function isKernelNetworkError(error: unknown): boolean {
  if (isKernelTimeoutError(error)) {
    return false;
  }
  if (!(error instanceof Error)) {
    return false;
  }
  const message = error.message.toLowerCase();
  return (
    message.includes("failed to fetch")
    || message.includes("network request failed")
    || message.includes("load failed")
    || message.includes("networkerror")
    || message.includes("cannot reach the kernel")
  );
}

class PluginMaintenanceError extends Error {
  constructor() {
    super(t("plugins.applyMaintenance"));
    this.name = "PluginMaintenanceError";
  }
}

async function kernelFetch(path: string, init?: RequestInit): Promise<Response> {
  try {
    const response = await fetch(`${origin()}${path}`, {
      ...init,
      signal: init?.signal ?? AbortSignal.timeout(KERNEL_FETCH_MS),
    });
    if (response.status === 503) {
      let code = "";
      try {
        const payload = await response.clone().json() as { error?: { code?: string } };
        code = payload?.error?.code ?? "";
      } catch {
        code = "";
      }
      if (code === "plugin_maintenance") throw new PluginMaintenanceError();
    }
    return response;
  } catch (error) {
    if (error instanceof PluginMaintenanceError) throw error;
    if (isKernelTimeoutError(error)) {
      const wrapped = new Error(`The kernel is still handling this send at ${origin()}`);
      wrapped.name = "KernelTimeoutError";
      throw wrapped;
    }
    if (isKernelNetworkError(error) || error instanceof TypeError) {
      throw new Error(`Cannot reach the kernel at ${origin()}`);
    }
    throw error;
  }
}

export function currentApiOrigin(): string {
  return currentOrigin;
}

export function subscribeApiOriginChanged(
  listener: ApiOriginListener,
): () => void {
  apiOriginListeners.add(listener);
  return () => {
    apiOriginListeners.delete(listener);
  };
}

const emptyDataDirectory: KernelSettingsView["dataDirectory"] = {
  path: "",
  database: "",
  blobRoot: "",
  source: "default",
  envOverride: false,
  productRoot: "",
  splitLayout: false,
  canChange: false,
  remoteWarning: false,
};

function withKernelLocale(settings: KernelSettingsView): KernelSettingsView {
  return {
    ...settings,
    locale: settings.locale === "zh" ? "zh" : "en",
    dataDirectory: settings.dataDirectory ?? emptyDataDirectory,
    ...(settings.sourceRetention
      ? { sourceRetention: settings.sourceRetention }
      : {}),
  };
}

export async function resolveSourceRetention(input: {
  action: "keep" | "discard";
}): Promise<KernelSettingsView> {
  if (!window.regenic?.resolveSourceRetention) {
    throw new Error("Desktop settings are not available");
  }
  const settings = await window.regenic.resolveSourceRetention(input);
  currentOrigin = settings.activeOrigin;
  return withKernelLocale(settings);
}

export async function fetchKernelSettings(): Promise<KernelSettingsView> {
  if (!window.regenic?.getKernelSettings) {
    return {
      mode: "local",
      customOrigin: currentOrigin,
      activeOrigin: currentOrigin,
      locale: "en",
      dataDirectory: emptyDataDirectory,
    };
  }
  const settings = await window.regenic.getKernelSettings();
  currentOrigin = settings.activeOrigin;
  return withKernelLocale(settings);
}

export async function applyKernelSettings(input: {
  mode: "local" | "custom";
  origin?: string;
  personalApiKey?: string;
}): Promise<KernelSettingsView> {
  if (!window.regenic?.setKernelSettings) {
    throw new Error("Desktop settings are not available");
  }
  const settings = await window.regenic.setKernelSettings(input);
  currentOrigin = settings.activeOrigin;
  return withKernelLocale(settings);
}

export async function pickDirectory(): Promise<string | null> {
  if (!window.regenic?.pickDirectory) {
    return null;
  }
  const picked = await window.regenic.pickDirectory();
  return typeof picked === "string" && picked.trim() ? picked : null;
}

export async function pickDataDirectory(): Promise<DataDirectoryPlan | null> {
  if (!window.regenic?.pickDataDirectory) {
    throw new Error("Desktop settings are not available");
  }
  return window.regenic.pickDataDirectory();
}

export async function applyDataDirectory(input: {
  path: string;
  action: DataDirectoryAction;
}): Promise<KernelSettingsView> {
  if (!window.regenic?.setDataDirectory) {
    throw new Error("Desktop settings are not available");
  }
  const settings = await window.regenic.setDataDirectory(input);
  currentOrigin = settings.activeOrigin;
  return withKernelLocale(settings);
}

export async function saveLocale(locale: Locale): Promise<Locale> {
  if (!window.regenic?.setLocale) {
    return locale;
  }
  const next = await window.regenic.setLocale(locale);
  return next === "zh" ? "zh" : "en";
}

export type InboxHeadsPage = {
  pinned: InboxViewItem[];
  live: InboxViewItem[];
  active_work?: InboxViewItem[];
  next_before: { before: string; before_id: string } | null;
  has_older: boolean;
  patch?: boolean;
  gone?: string[];
};

export async function fetchInbox(
  query: {
    since?: string;
    since_id?: string;
    before?: string;
    before_id?: string;
    heads?: boolean;
    sweep?: boolean;
    source?: string;
    live?: boolean;
    thread_id?: string;
    limit?: number;
    list?: "shown" | "hidden";
  } = {},
  init?: InboxFetchInit,
): Promise<InboxViewItem[]> {
  const response = await fetchInboxResponse(query, init);
  const items = (await response.json()) as InboxViewItem[];
  if (!Array.isArray(items)) {
    throw new Error("inbox");
  }
  return items.map(normalizeInboxItem);
}

export async function fetchInboxHeads(
  query: {
    before?: string;
    before_id?: string;
    limit?: number;
    list?: "shown" | "hidden";
    changed?: boolean;
    since_digest?: string;
    live?: boolean;
  } = {},
  init?: InboxFetchInit,
): Promise<InboxHeadsPage> {
  const response = await fetchInboxResponse(
    {
      ...query,
      heads: true,
      split: true,
    },
    init,
  );
  const page = (await response.json()) as Partial<InboxHeadsPage>;
  if (!page || !Array.isArray(page.live)) {
    throw new Error("inbox heads");
  }
  const next = page.next_before;
  return {
    pinned: (page.pinned ?? []).map(normalizeInboxItem),
    live: page.live.map(normalizeInboxItem),
    active_work: Array.isArray(page.active_work)
      ? page.active_work.map(normalizeInboxItem)
      : page.patch === true
        ? undefined
        : [],
    next_before:
      next?.before && next.before_id
        ? { before: next.before, before_id: next.before_id }
        : null,
    has_older: page.has_older === true,
    patch: page.patch === true,
    gone: Array.isArray(page.gone) ? page.gone.filter((id) => id.length > 0) : [],
  };
}

export interface ConversationDirectoryItem {
  id: string;
  label: string;
  source: string;
  can_send: boolean;
  hidden: boolean;
  pinned: boolean;
  has_work: boolean;
  conversation_name?: string;
}

export const CONVERSATION_DIRECTORY_PAGE = 40;

export function capConversationDirectory<T>(rows: readonly T[]): { rows: T[]; capped: boolean } {
  return {
    rows: rows.slice(0, CONVERSATION_DIRECTORY_PAGE),
    capped: rows.length > CONVERSATION_DIRECTORY_PAGE,
  };
}

export async function fetchConversationDirectory(
  query: {
    q?: string;
    thread_id?: string;
    list?: "shown" | "hidden" | "all";
    limit?: number;
  } = {},
  init?: InboxFetchInit,
): Promise<ConversationDirectoryItem[]> {
  const params = new URLSearchParams();
  if (query.q?.trim()) {
    params.set("q", query.q.trim());
  }
  if (query.thread_id?.trim()) {
    params.set("thread_id", query.thread_id.trim());
  }
  if (query.list) {
    params.set("list", query.list);
  }
  if (query.limit) {
    params.set("limit", String(query.limit));
  }
  params.set("locale", activeLocale());
  const response = await fetch(`${origin()}/v1/me/inbox/directory?${params.toString()}`, {
    signal: inboxRequestSignal(init),
  });
  if (!response.ok) {
    throw new Error(`inbox ${response.status}`);
  }
  const body = (await response.json()) as ConversationDirectoryItem[];
  if (!Array.isArray(body)) {
    throw new Error("inbox directory");
  }
  return body.map((item) => ({
    id: item.id,
    label: item.label,
    source: item.source,
    can_send: item.can_send === true,
    hidden: item.hidden === true,
    pinned: item.pinned === true,
    has_work: item.has_work === true,
    ...(item.conversation_name ? { conversation_name: item.conversation_name } : {}),
  }));
}

async function fetchInboxResponse(
  query: {
    since?: string;
    since_id?: string;
    before?: string;
    before_id?: string;
    heads?: boolean;
    sweep?: boolean;
    source?: string;
    live?: boolean;
    split?: boolean;
    changed?: boolean;
    since_digest?: string;
    thread_id?: string;
    limit?: number;
    list?: "shown" | "hidden";
  },
  init?: InboxFetchInit,
): Promise<Response> {
  const params = new URLSearchParams();
  if (query.since) {
    params.set("since", query.since);
  }
  if (query.since_id) {
    params.set("since_id", query.since_id);
  }
  if (query.before) {
    params.set("before", query.before);
  }
  if (query.before_id) {
    params.set("before_id", query.before_id);
  }
  if (query.heads) {
    params.set("heads", "1");
  }
  if (query.sweep) {
    params.set("sweep", "1");
  }
  if (query.source) {
    params.set("source", query.source);
  }
  if (query.live) {
    params.set("live", "1");
  }
  if (query.split) {
    params.set("split", "1");
  }
  if (query.changed) {
    params.set("changed", "1");
  }
  if (query.since_digest) {
    params.set("since_digest", query.since_digest);
  }
  if (query.thread_id) {
    params.set("thread_id", query.thread_id);
  }
  if (query.limit) {
    params.set("limit", String(query.limit));
  }
  if (query.list === "hidden") {
    params.set("list", "hidden");
  }
  params.set("locale", activeLocale());
  const encoded = params.toString();
  const suffix = encoded ? `?${encoded}` : "";
  const response = await fetch(`${origin()}/v1/me/inbox${suffix}`, {
    signal: inboxRequestSignal(init),
  });
  if (!response.ok) {
    throw new Error(`inbox ${response.status}`);
  }
  return response;
}

function normalizeInboxItem(item: InboxViewItem): InboxViewItem {
  return {
    ...item,
    channel: item.channel ?? item.event.source,
    channel_label: item.channel_label ?? item.event.source.toUpperCase(),
    kind: item.kind ?? "assistant",
    direction: item.direction ?? "inbound",
    can_send: item.can_send === true,
    await_reply: item.await_reply === true,
    hold_while_working: item.hold_while_working === true,
    list_title: normalizeListTitle(item.list_title),
    thread_id: item.thread_id,
    title: item.title ?? null,
    pinned: item.pinned === true,
    hidden: item.hidden === true,
    conversation_label: item.conversation_label ?? null,
    conversation_kind: item.conversation_kind ?? null,
    unit_kind: item.unit_kind ?? null,
    unit_kind_label: item.unit_kind_label ?? null,
    actor_label: item.actor_label ?? null,
    pref_updated_at: item.pref_updated_at ?? null,
    activity: item.activity,
    native_type: item.native_type,
    purpose: item.purpose,
    prompts: normalizePrompts(item.prompts),
    unread: item.unread === true,
    unread_count:
      typeof item.unread_count === "number" && item.unread_count > 0
        ? item.unread_count
        : item.unread === true
          ? 1
          : 0,
    can_receipt: item.can_receipt === true,
    receipt: normalizeReceipt(item.receipt),
    record_class: item.record_class,
    thread_facet: item.thread_facet,
    attention: item.attention,
    work: item.work,
  };
}

function normalizeReceipt(value: InboxViewItem["receipt"]): MessageReceipt | undefined {
  if (!value || (value.state !== "sent" && value.state !== "read")) {
    return undefined;
  }
  return {
    state: value.state,
    ...(typeof value.read_at === "string" && value.read_at.trim()
      ? { read_at: value.read_at.trim() }
      : {}),
    ...(typeof value.read_count === "number" && value.read_count > 0
      ? { read_count: value.read_count }
      : {}),
  };
}

function normalizePrompts(value: InboxViewItem["prompts"]): ThreadPrompt[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter(
    (item): item is ThreadPrompt =>
      Boolean(item) &&
      typeof item.prompt_id === "string" &&
      item.prompt_id.trim().length > 0 &&
      Array.isArray(item.questions),
  );
}

export async function fetchEngine(
  query: { detailed?: boolean } = {},
): Promise<PersonalEngineView> {
  const params = new URLSearchParams();
  if (query.detailed === false) {
    params.set("detail", "0");
  }
  params.set("locale", activeLocale());
  const suffix = `?${params.toString()}`;
  const response = await kernelFetch(`/v1/me/engine${suffix}`, {
    signal: AbortSignal.timeout(ENGINE_FETCH_MS),
  });
  if (!response.ok) {
    throw new Error(`engine ${response.status}`);
  }
  const engine = (await response.json()) as PersonalEngineView;
  return {
    ...engine,
    inbox_digest: engine.inbox_digest,
    pull: {
      interval_ms: engine.pull?.interval_ms ?? 0,
      last_tick_at: engine.pull?.last_tick_at ?? null,
      last_error: engine.pull?.last_error ?? null,
      last_error_hint: engine.pull?.last_error_hint ?? null,
      network: engine.pull?.network ?? {
        kind: "ok",
        proxy: null,
        hint: null,
      },
      phase: engine.pull?.phase === "pulling" ? "pulling" : "idle",
      catching_up_count: engine.pull?.catching_up_count ?? 0,
      last_accepted_count: engine.pull?.last_accepted_count ?? 0,
      last_pages: engine.pull?.last_pages ?? 0,
      streams: Array.isArray(engine.pull?.streams) ? engine.pull.streams : [],
    },
    installations: (engine.installations ?? []).map((item) => ({
      ...item,
      syncable: item.syncable === true,
      can_reply: item.can_reply === true,
      can_create: item.can_create === true,
      create_with_task: item.create_with_task === true,
      can_pair: item.can_pair === true,
      channel: item.channel,
      channel_label: item.channel_label,
    })),
    sync_runs: Array.isArray(engine.sync_runs) ? engine.sync_runs : [],
    sync_readiness: engine.sync_readiness ?? undefined,
    catalog: (engine.catalog ?? []).map((item) => ({
      ...item,
      prerequisites: item.prerequisites ?? [],
      setup_steps: catalogSetupSteps(item.setup_steps),
      import_files: catalogImportFiles(item.import_files),
      setup_ready: item.setup_ready ?? false,
      singleton: item.singleton === true,
      docs: catalogDocs(item.docs),
    })),
    executor_installations: (engine.executor_installations ?? []).map((item) => ({
      ...item,
      kind: item.kind === "http" ? "http" : "local_connector",
      status: item.status === "disabled" ? "disabled" : "enabled",
    })),
    executor_catalog: (engine.executor_catalog ?? []).map((item) => ({
      ...item,
      kind: item.kind === "http" ? "http" : "local_connector",
      fields: item.fields ?? [],
      setup_ready: item.setup_ready !== false,
      docs: catalogDocs(item.docs),
    })),
    plugins: catalogPlugins(engine.plugins),
    plugin_dir: typeof engine.plugin_dir === "string" ? engine.plugin_dir : null,
  };
}

export interface ManagedPluginEntry {
  name?: string;
  names?: Record<string, string>;
  description?: string;
  summaries?: Record<string, string>;
  purpose?: "chat" | "tasks" | "board" | "tools";
  version: string;
  enabled: boolean;
  kind: string;
  source: { type: "directory" | "npm" | "env" | "builtin"; path?: string; mode?: "link" | "copy"; registry?: string };
  installed_at: string;
  data_version: number;
  rollback?: "safe" | "backup_required" | "blocked";
  pending?: { action: "update" | "uninstall"; to?: string; restart: string };
  status?: string;
  uninstalled?: boolean;
  aliases?: string[];
  release_integrity?: string | null;
  deps_integrity?: string | null;
  runtime: {
    status: string;
    error: string | null;
    connector_types: string[];
    executors: string[];
  } | null;
}

export interface ManagedPluginState {
  available: boolean;
  error?: string;
  deployment?: "local" | "server";
  plugins: Record<string, ManagedPluginEntry>;
  plugin_dir: string | null;
  restart_required: string[];
  core_id?: string;
  boot_id?: string;
  desired_revision?: string;
  applied_revision?: string;
  apply_capability?: { mode: "automatic" | "manual" | "unavailable"; controller?: string | null; reason?: string | null };
  active_operation?: PluginApplyOperation | null;
  latest_operation?: PluginApplyOperation | null;
  pending_changes?: Array<{ id: string; from: unknown; to: unknown }>;
}

export interface CatalogPlugin {
  id: string;
  name: string;
  names?: Record<string, string>;
  description: string;
  summaries?: Record<string, string>;
  capabilities?: Record<string, string[]>;
  data_use?: Record<string, string>;
  publisher: string;
  official: boolean;
  kind: string;
  purpose: "chat" | "tasks" | "board" | "tools";
  connection_mode: "none" | "any" | "all";
  primary_connector_type: string | null;
  categories: string[];
  keywords: string[];
  icon_url?: string | null;
  version: string;
  legacy_ids?: string[];
  local_only?: boolean;
  install_blocked?: string | null;
  source: { type: "official" | "directory" | "npm"; label: string; path?: string };
  releases: Array<{
    version: string;
    published_at: string | null;
    compatible: boolean;
    note: string | null;
    changelog?: string | null;
    summaries?: Record<string, string>;
    restart?: string | null;
    data_version?: number | null;
    rollback?: "safe" | "backup_required" | "blocked";
    channel?: "stable" | "beta";
    permissions?: string[];
    plugin_dependencies?: string[];
  }>;
  changes: Array<{ commit: string; date: string; subject: string }>;
  behind: number;
  homepage: string | null;
}

export interface PluginCatalog {
  plugins: CatalogPlugin[];
  sources: Array<{ type: string; label: string; path?: string; error?: string; freshness?: "live" | "cached" | "seed" | "mixed" }>;
  freshness?: "live" | "cached" | "seed" | "mixed";
  stale_ids?: string[];
  /** The list was painted from local data while one npm round is still running. */
  refreshing?: boolean;
  /** Epoch milliseconds when the kernel will ask the registry again. */
  recheck_at?: number;
}

export interface PluginInstallResult {
  id: string;
  version: string;
  restart_required: boolean;
  notes: string[];
}

async function pluginRequest<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await kernelFetch(path, body === undefined
    ? { signal }
    : {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal,
      });
  if (!response.ok) {
    const payload = await response.json().catch(() => null) as { error?: { message?: string } } | null;
    throw new Error(payload?.error?.message || `plugins ${response.status}`);
  }
  return response.json().catch(() => undefined) as Promise<T>;
}

export async function fetchPluginState(signal?: AbortSignal): Promise<ManagedPluginState> {
  const body = await pluginRequest<Partial<ManagedPluginState>>("/v1/me/plugins/state", undefined, signal);
  return {
    available: body.available === true,
    error: typeof body.error === "string" ? body.error : undefined,
    deployment: body.deployment === "server" ? "server" : body.deployment === "local" ? "local" : undefined,
    plugins: body.plugins && typeof body.plugins === "object" ? body.plugins : {},
    plugin_dir: typeof body.plugin_dir === "string" ? body.plugin_dir : null,
    restart_required: Array.isArray(body.restart_required) ? body.restart_required : [],
    core_id: body.core_id, boot_id: body.boot_id,
    desired_revision: body.desired_revision, applied_revision: body.applied_revision,
    apply_capability: body.apply_capability, active_operation: body.active_operation,
    latest_operation: body.latest_operation, pending_changes: body.pending_changes,
  };
}

export function exportPluginManifest(): Promise<unknown> {
  return pluginRequest("/v1/me/plugins/manifest");
}

export async function fetchPluginCatalog(refresh = false, wait = false): Promise<PluginCatalog> {
  const params = new URLSearchParams();
  if (refresh) params.set("refresh", "1");
  if (wait) params.set("wait", "1");
  const query = params.toString();
  const body = await pluginRequest<Partial<PluginCatalog>>(
    `/v1/me/plugins/catalog${query ? `?${query}` : ""}`,
  );
  return {
    plugins: Array.isArray(body.plugins) ? body.plugins : [],
    sources: Array.isArray(body.sources) ? body.sources : [],
    freshness: body.freshness,
    stale_ids: Array.isArray(body.stale_ids) ? body.stale_ids.filter((id) => typeof id === "string") : [],
    refreshing: body.refreshing === true,
    ...(typeof body.recheck_at === "number" ? { recheck_at: body.recheck_at } : {}),
  };
}

export function rollbackPlugin(id: string, confirmed = false): Promise<unknown> {
  return pluginRequest(`/v1/admin/plugins/${encodeURIComponent(id)}/rollback`, { confirmed });
}

export function installPlugin(id: string, version?: string): Promise<PluginInstallResult> {
  return pluginRequest("/v1/admin/plugins/install", { id, version });
}

export function reloadPlugins(): Promise<unknown> {
  return pluginRequest("/v1/me/plugins/reload", {});
}

export function installPluginDirectory(path: string): Promise<unknown> {
  return pluginRequest("/v1/admin/plugins/install-directory", { path, mode: "link" });
}

export function setPluginEnabled(id: string, enabled: boolean): Promise<unknown> {
  return pluginRequest(`/v1/admin/plugins/${encodeURIComponent(id)}/enabled`, { enabled });
}

export function uninstallPlugin(id: string, purgeData: boolean): Promise<unknown> {
  return pluginRequest(`/v1/admin/plugins/${encodeURIComponent(id)}/uninstall`, { purge_data: purgeData });
}

export function cancelPluginChange(id: string): Promise<unknown> {
  return pluginRequest(`/v1/admin/plugins/${encodeURIComponent(id)}/cancel`, {});
}

export function checkPluginUpdates(): Promise<PluginCatalog> {
  return pluginRequest("/v1/admin/plugins/check-updates", {});
}

export function disableAllPlugins(): Promise<unknown> {
  return pluginRequest("/v1/admin/plugins/disable-all", {});
}

export function addPluginSource(path: string): Promise<PluginCatalog> {
  return pluginRequest("/v1/admin/plugins/sources", { path });
}

export function removePluginSource(path: string): Promise<PluginCatalog> {
  return pluginRequest("/v1/admin/plugins/sources/remove", { path });
}

export async function restartKernel(): Promise<void> {
  if (!window.regenic?.restartKernel) {
    throw new Error("restart unavailable");
  }
  await window.regenic.restartKernel();
}

export async function openLocalPath(target: string): Promise<void> {
  await window.regenic?.openPath?.(target);
}

/** Start or stop app plugins after install, enable, disable, or uninstall. */
export async function syncAppPlugins(): Promise<void> {
  await window.regenic?.syncExtensions?.().catch(() => undefined);
}

export async function openSetupTerminal(script: string): Promise<void> {
  if (!window.regenic?.openTerminal) {
    throw new Error("terminal unavailable");
  }
  await window.regenic.openTerminal(script);
}

export async function fetchHeartbeat(): Promise<PersonalHeartbeatView> {
  const response = await kernelFetch("/v1/me/heartbeat", {
    signal: AbortSignal.timeout(HEARTBEAT_FETCH_MS),
  });
  if (!response.ok) {
    throw new Error(`heartbeat ${response.status}`);
  }
  const heartbeat = (await response.json()) as PersonalHeartbeatView;
  const reachability = heartbeat.reachability;
  return {
    ...heartbeat,
    reachability:
      reachability === "degraded" || reachability === "offline"
        ? reachability
        : "live",
    pull: {
      phase: heartbeat.pull?.phase === "pulling" ? "pulling" : "idle",
      catching_up_count: heartbeat.pull?.catching_up_count ?? 0,
      last_tick_at: heartbeat.pull?.last_tick_at ?? null,
      last_accepted_count: heartbeat.pull?.last_accepted_count ?? 0,
      streams: Array.isArray(heartbeat.pull?.streams) ? heartbeat.pull.streams : [],
    },
  };
}

export async function fetchCatalogFieldOptions(
  connectorType: string,
): Promise<Record<string, { value: string; label: string; kind?: string; title?: string }[]>> {
  const type = connectorType.trim();
  if (!type) {
    return {};
  }
  const params = new URLSearchParams({
    connector_type: type,
    locale: activeLocale(),
  });
  const response = await kernelFetch(
      `/v1/me/engine/catalog-options?${params.toString()}`,
      { signal: AbortSignal.timeout(ENGINE_FETCH_MS + 2_000) },
    );
  if (!response.ok) {
    throw new Error(`Catalog options request failed (${response.status})`);
  }
  const body = (await response.json()) as {
      field_options?: Record<
        string,
        { value: string; label: string; kind?: string; title?: string }[]
      >;
    };
  if (!body.field_options || typeof body.field_options !== "object") {
    throw new Error("Invalid catalog options response");
  }
  return body.field_options;
}

export async function fetchCatalogOptionsPage(
  connectorType: string,
  input: {
    field: string;
    query?: string;
    cursor?: string;
    values?: Record<string, unknown>;
  },
  signal?: AbortSignal,
): Promise<{ options: import("./types").ConnectorFieldOption[]; next_cursor?: string }> {
  const response = await kernelFetch("/v1/me/engine/catalog-options", {
    method: "POST",
    headers: { "content-type": "application/json", "accept-language": activeLocale() },
    body: JSON.stringify({ connector_type: connectorType, ...input, limit: 50 }),
    signal: signal ?? AbortSignal.timeout(ENGINE_FETCH_MS + 2_000),
  });
  const body = await response.json();
  if (!response.ok) throwKernelError(body, `catalog options ${response.status}`);
  if (!Array.isArray(body.options)) throw new Error("Invalid catalog options response");
  return body;
}

export interface ConnectionObservation {
  authorization: "authenticated" | "unauthenticated" | "unknown";
  /** Earliest permitted Agent start (ISO timestamp). No effect on message delivery. */
  agent_retry_at?: string;
  quotas?: Array<{
    kind: string;
    /** Only explicit Agent start windows constrain admission. */
    scope?: "agent_start";
    /** Exact display amount in the reported unit. No implicit conversion to requests. */
    remaining_decimal?: string;
    remaining_percent?: number | null;
    remaining?: number | null;
    limit?: number | null;
    unit?: string;
    unlimited: boolean;
    reset_at?: string;
  }>;
}

export async function fetchConnectionObservation(id: string): Promise<ConnectionObservation | null> {
  const response = await kernelFetch(`/v1/me/connectors/${encodeURIComponent(id)}/observation`, {
    signal: AbortSignal.timeout(ENGINE_FETCH_MS),
  });
  if (!response.ok) throw new Error(`observation ${response.status}`);
  return (await response.json()).observation;
}

export async function fetchConnectorCredentials(
  id: string,
): Promise<Record<string, boolean>> {
  const response = await kernelFetch(`/v1/me/connectors/${encodeURIComponent(id)}/credentials`);
  const body = await response.json();
  if (!response.ok) throwKernelError(body, `credentials ${response.status}`);
  if (!body || typeof body !== "object" || Object.values(body).some((value) => typeof value !== "boolean")) {
    throw new Error("Invalid credential status response");
  }
  return body;
}

function catalogPlugins(
  plugins: PersonalEngineView["plugins"],
): PluginInventoryItem[] {
  if (!Array.isArray(plugins)) {
    return [];
  }
  return plugins.flatMap((item) => {
    const id = typeof item.id === "string" ? item.id.trim() : "";
    const spec = typeof item.spec === "string" ? item.spec.trim() : "";
    if (!id && !spec) {
      return [];
    }
    return [
      {
        id: id || spec,
        spec: spec || id,
        package_name:
          typeof item.package_name === "string" ? item.package_name : null,
        version: typeof item.version === "string" ? item.version : null,
        display_name:
          typeof item.display_name === "string" ? item.display_name : null,
        origin: item.origin === "extra" ? "extra" : "first_party",
        install_source:
          item.install_source === "market" || item.install_source === "local"
            ? item.install_source
            : "built_in",
        previous_version:
          typeof item.previous_version === "string" ? item.previous_version : null,
        pending_version:
          typeof item.pending_version === "string" ? item.pending_version : null,
        pending_operation:
          item.pending_operation === "update" || item.pending_operation === "rollback"
            ? item.pending_operation
            : null,
        trust: item.trust === "unsigned" ? "unsigned" : "core",
        status:
          item.status === "uninstall_pending" ||
          item.status === "update_pending" ||
          item.status === "skipped" ||
          item.status === "failed"
            ? item.status
            : "loaded",
        path: typeof item.path === "string" ? item.path : null,
        drivers: stringList(item.drivers),
        executors: stringList(item.executors),
        error: typeof item.error === "string" ? item.error : null,
      },
    ];
  });
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((entry) =>
    typeof entry === "string" && entry.trim() ? [entry.trim()] : [],
  );
}

function catalogImportFiles(
  files: PersonalEngineView["catalog"][number]["import_files"] | undefined,
): PersonalEngineView["catalog"][number]["import_files"] | undefined {
  const accept = typeof files?.accept === "string" ? files.accept.trim() : "";
  if (!accept || !files) {
    return undefined;
  }
  const title = typeof files.title === "string" ? files.title.trim() : "";
  const description =
    typeof files.description === "string" ? files.description.trim() : "";
  const maxBytes = files.max_bytes;
  return {
    accept,
    ...(typeof maxBytes === "number" && maxBytes > 0 ? { max_bytes: maxBytes } : {}),
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
  };
}

function catalogSetupSteps(
  steps: PersonalEngineView["catalog"][number]["setup_steps"] | undefined,
): PersonalEngineView["catalog"][number]["setup_steps"] {
  if (!Array.isArray(steps)) {
    return [];
  }
  return steps.flatMap((step) => {
    const title = typeof step.title === "string" ? step.title.trim() : "";
    if (!title) {
      return [];
    }
    const href = typeof step.href === "string" ? step.href.trim() : "";
    const command = typeof step.command === "string" ? step.command.trim() : "";
    const body = typeof step.body === "string" ? step.body.trim() : "";
    return [
      {
        title,
        ...(body ? { body } : {}),
        ...(command ? { command } : {}),
        ...(href.startsWith("http://") || href.startsWith("https://")
          ? { href }
          : {}),
        ...(step.visible_when ? { visible_when: step.visible_when } : {}),
        ...(typeof step.when_service === "string" && step.when_service.trim()
          ? { when_service: step.when_service.trim() }
          : {}),
        ...(step.when_phase === "missing"
          || step.when_phase === "signed_out"
          || step.when_phase === "ready"
          || step.when_phase === "outdated"
          ? { when_phase: step.when_phase }
          : {}),
      },
    ];
  });
}

function catalogDocs(
  docs: PersonalEngineView["catalog"][number]["docs"] | undefined,
): PersonalEngineView["catalog"][number]["docs"] {
  if (!Array.isArray(docs)) {
    return [];
  }
  return docs.flatMap((item) => {
    const id = typeof item.id === "string" ? item.id.trim() : "";
    const title = typeof item.title === "string" ? item.title.trim() : "";
    const href = typeof item.href === "string" ? item.href.trim() : "";
    const hrefZh = typeof item.href_zh === "string" ? item.href_zh.trim() : "";
    return id && href
      ? [{ id, title: title || id, href, href_zh: hrefZh || href }]
      : [];
  });
}

export async function syncConnector(
  id: string,
  options: {
    mode?: SyncRunMode;
    max_pages?: number;
    stream_keys?: string[];
    archive_from?: string;
    archive_to?: string;
  } = {},
): Promise<SyncRunView> {
  const response = await fetch(`${origin()}/v1/me/connectors/${id}/sync`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(options),
  });
  const body = (await response.json()) as
    | SyncRunView
    | { error?: { code?: string; message?: string } };
  if (!response.ok) {
    throwKernelError(
      "error" in body ? body : {},
      `sync ${response.status}`,
    );
  }
  return body as SyncRunView;
}

export async function listSyncRuns(
  installationId?: string,
): Promise<SyncRunView[]> {
  const query = installationId
    ? `?installation_id=${encodeURIComponent(installationId)}`
    : "";
  const response = await fetch(`${origin()}/v1/me/sync-runs${query}`);
  const body = (await response.json()) as
    | SyncRunView[]
    | { error?: { message?: string } };
  if (!response.ok || !Array.isArray(body)) {
    throw new Error(
      !Array.isArray(body) && body.error?.message
        ? body.error.message
        : `sync-runs ${response.status}`,
    );
  }
  return body;
}

export async function commandSyncRun(
  id: string,
  command: "pause" | "resume" | "cancel",
): Promise<SyncRunView> {
  const response = await fetch(
    `${origin()}/v1/me/sync-runs/${encodeURIComponent(id)}/${command}`,
    { method: "POST" },
  );
  const body = (await response.json()) as
    | SyncRunView
    | { error?: { message?: string } };
  if (!response.ok) {
    throw new Error(
      "error" in body && body.error?.message
        ? body.error.message
        : `sync-run ${response.status}`,
    );
  }
  return body as SyncRunView;
}

export async function deleteSyncRun(id: string): Promise<void> {
  const response = await fetch(
    `${origin()}/v1/me/sync-runs/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
  const body = (await response.json()) as
    | { deleted?: boolean }
    | { error?: { message?: string } };
  if (!response.ok || !("deleted" in body) || body.deleted !== true) {
    throw new Error(
      "error" in body && body.error?.message
        ? body.error.message
        : `sync-run ${response.status}`,
    );
  }
}

export async function retryConnectorQuarantines(
  installationId: string,
): Promise<SyncRunView> {
  const response = await fetch(
    `${origin()}/v1/me/connectors/${encodeURIComponent(installationId)}/quarantines/retry`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    },
  );
  const body = (await response.json()) as
    | SyncRunView
    | { error?: { message?: string } };
  if (!response.ok) {
    throw new Error(
      "error" in body && body.error?.message
        ? body.error.message
        : `quarantine retry ${response.status}`,
    );
  }
  return body as SyncRunView;
}

export async function installConnector(
  connectorType: string,
  config: Record<string, unknown>,
): Promise<EngineInstallationView> {
  const response = await fetch(`${origin()}/v1/me/connectors`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ connector_type: connectorType, config }),
  });
  const body = (await response.json()) as
    | EngineInstallationView
    | { error?: { code?: string; message?: string } };
  if (!response.ok) {
    throwKernelError(
      "error" in body ? body : {},
      `install ${response.status}`,
    );
  }
  return body as EngineInstallationView;
}

export async function fetchConnectorPairingCode(id: string): Promise<string> {
  const response = await fetch(
    `${origin()}/v1/me/connectors/${id}/pairing-code`,
  );
  const body = (await response.json()) as
    | { pairing_code?: string }
    | { error?: { code?: string; message?: string } };
  if (!response.ok || !("pairing_code" in body) || !body.pairing_code?.trim()) {
    throwKernelError(
      "error" in body ? body : {},
      `pairing-code ${response.status}`,
    );
  }
  return body.pairing_code.trim();
}

export async function updateConnectorConfig(
  id: string,
  config: Record<string, unknown>,
): Promise<EngineInstallationView> {
  const response = await fetch(`${origin()}/v1/me/connectors/${id}/config`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ config }),
  });
  const body = (await response.json()) as
    | EngineInstallationView
    | { error?: { code?: string; message?: string } };
  if (!response.ok) {
    throwKernelError(
      "error" in body ? body : {},
      `update ${response.status}`,
    );
  }
  return body as EngineInstallationView;
}

export async function uninstallConnector(id: string): Promise<void> {
  const response = await fetch(`${origin()}/v1/me/connectors/${id}`, {
    method: "DELETE",
  });
  if (!response.ok) {
    const body = (await response.json()) as {
      error?: { code?: string; message?: string };
    };
    throwKernelError(body, `uninstall ${response.status}`);
  }
}

export async function importConnectorFile(
  connectorType: string,
  content: string,
  fileName: string,
): Promise<ConnectorImportView> {
  const response = await fetch(`${origin()}/v1/me/imports`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      connector_type: connectorType,
      content,
      file_name: fileName,
    }),
  });
  const body = (await response.json()) as
    | ConnectorImportView
    | { error?: { message?: string } };
  if (!response.ok) {
    throw new Error(
      "error" in body && body.error?.message
        ? body.error.message
        : `import ${response.status}`,
    );
  }
  return body as ConnectorImportView;
}

export async function createConversation(input: {
  installation_id?: string;
  text?: string;
  client_request_id?: string;
} = {}): Promise<CreatedConversation> {
  const response = await kernelFetch(
    `/v1/me/conversations?locale=${encodeURIComponent(activeLocale())}`,
    {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  const body = (await response.json()) as
    | CreatedConversation
    | { error?: { message?: string } };
  if (!response.ok) {
    throw new Error(
      "error" in body && body.error?.message
        ? body.error.message
        : `conversation ${response.status}`,
    );
  }
  return body as CreatedConversation;
}

export async function focusConversation(input: {
  thread_id: string;
  hydrate?: boolean;
  live?: boolean;
  pull_older?: boolean;
  before?: string;
  before_id?: string;
  before_external_id?: string;
  media?: boolean;
  present?: boolean;
}): Promise<{ accepted: true; thread_id: string; history_pending?: boolean }> {
  const response = await fetch(`${origin()}/v1/me/conversations/focus`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
    signal: input.pull_older ? AbortSignal.timeout(25_000) : undefined,
  });
  const body = (await response.json()) as
    | { accepted: true; thread_id: string; history_pending?: boolean }
    | { error?: { message?: string } };
  if (!response.ok) {
    throw new Error(
      "error" in body && body.error?.message
        ? body.error.message
        : `conversation focus ${response.status}`,
    );
  }
  return body as { accepted: true; thread_id: string; history_pending?: boolean };
}

export async function updateConversationPrefs(input: {
  thread_id: string;
  title?: string | null;
  pinned?: boolean;
  hidden?: boolean;
  expected_visibility_version?: number;
  command_id?: string;
  issued_at?: string;
}): Promise<ConversationPrefView> {
  const response = await fetch(`${origin()}/v1/me/conversations/prefs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  const body = (await response.json()) as
    | ConversationPrefView
    | { error?: { message?: string } };
  if (!response.ok) {
    throw new Error(
      "error" in body && body.error?.message
        ? body.error.message
        : `conversation prefs ${response.status}`,
    );
  }
  return body as ConversationPrefView;
}

export async function ackConversationAttention(input: {
  thread_id: string;
  last_read_at?: string | null;
  last_read_external_id?: string | null;
}): Promise<ConversationPrefView> {
  const response = await fetch(`${origin()}/v1/me/conversations/attention`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  const body = (await response.json()) as
    | ConversationPrefView
    | { error?: { message?: string } };
  if (!response.ok) {
    throw new Error(
      "error" in body && body.error?.message
        ? body.error.message
        : `conversation attention ${response.status}`,
    );
  }
  return body as ConversationPrefView;
}

export class ConversationPromptError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export async function answerConversationPrompt(input: {
  prompt_run_id?: string | null;
  thread_id: string;
  prompt_id: string;
  answers: PromptAnswerItem[];
}): Promise<{ accepted: true; thread_id: string; prompt_id: string }> {
  const response = await fetch(`${origin()}/v1/me/conversations/prompts`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  const body = (await response.json()) as
    | { accepted: true; thread_id: string; prompt_id: string }
    | { error?: { message?: string } };
  if (!response.ok) {
    throw new ConversationPromptError(
      response.status,
      "error" in body && body.error?.message
        ? body.error.message
        : `conversation prompt ${response.status}`,
    );
  }
  return body as { accepted: true; thread_id: string; prompt_id: string };
}

export async function sendReply(input: {
  thread_id: string;
  text?: string;
  reply_to_event_id?: string;
  attachments?: ReplyAttachmentInput[];
  client_request_id?: string;
}): Promise<ReplyView> {
  const response = await kernelFetch("/v1/me/replies", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  const raw = await response.text();
  let body: ReplyView | { error?: { message?: string }; message?: string } = {};
  try {
    body = raw ? (JSON.parse(raw) as typeof body) : {};
  } catch {
    body = {};
  }
  if (!response.ok) {
    throw new Error(replyErrorMessage(response.status, body));
  }
  return body as ReplyView;
}

export async function sendForward(input: {
  source_thread_id: string;
  event_ids?: string[];
  target: { thread_id: string } | { installation_id: string; create: true };
  mode: ForwardMode;
  attribution?: boolean;
  text?: string;
}): Promise<ForwardView> {
  const response = await kernelFetch("/v1/me/forwards", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  const raw = await response.text();
  let body: ForwardView | { error?: { message?: string }; message?: string } = {};
  try {
    body = raw ? (JSON.parse(raw) as typeof body) : {};
  } catch {
    body = {};
  }
  if (!response.ok) {
    throw new Error(
      "error" in body && body.error?.message
        ? body.error.message
        : typeof body.message === "string" && body.message.length > 0
          ? body.message
          : `forward ${response.status}`,
    );
  }
  return body as ForwardView;
}

function replyErrorMessage(
  status: number,
  body: { error?: { message?: string }; message?: string },
): string {
  if (body.error?.message) {
    return body.error.message;
  }
  if (typeof body.message === "string" && body.message.length > 0) {
    return body.message;
  }
  if (status === 413) {
    return "This reply is too large. Use a smaller image or fewer attachments.";
  }
  return `reply ${status}`;
}

export async function setRecipeFollow(
  id: string,
  threadId: string,
  stopped: boolean,
): Promise<void> {
  const response = await fetch(`${origin()}/v1/me/flows/${encodeURIComponent(id)}/follow`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ thread_id: threadId, stopped }),
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: { message?: string } };
    throw new Error(body.error?.message ?? `follow ${response.status}`);
  }
}

export async function fetchRecipes(): Promise<RecipeView[]> {
  const response = await fetch(`${origin()}/v1/me/flows`, {
    signal: AbortSignal.timeout(KERNEL_FETCH_MS),
  });
  if (!response.ok) {
    throw new Error(`flows ${response.status}`);
  }
  const items = (await response.json()) as FlowWireRecord[];
  return Array.isArray(items) ? items.map(recipeFromFlowRecord) : [];
}

export interface ThreadAttributeField {
  key: string;
  label: string;
  type: "text" | "number" | "date" | "datetime" | "enum";
  value: string;
  display: string;
  known_option: boolean;
}

export interface ThreadAttributePanel {
  thread_id: string;
  source: string;
  source_label: string;
  observed_at: string | null;
  fields: ThreadAttributeField[];
}

export async function fetchThreadAttributes(
  threadId: string,
  signal?: AbortSignal,
): Promise<ThreadAttributePanel | null> {
  const params = new URLSearchParams({ locale: activeLocale() });
  const response = await fetch(
    `${origin()}/v1/me/threads/${encodeURIComponent(threadId)}/attributes?${params.toString()}`,
    { signal },
  );
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new Error(`thread attributes ${response.status}`);
  }
  return response.json() as Promise<ThreadAttributePanel>;
}

export async function previewConversationAttributeMatch(input: {
  match: RecipeView["match"];
  trigger_kind: RecipeView["trigger"]["kind"];
}): Promise<{
  count: number;
  sample_ids: string[];
  thread_ids: string[];
  thread_ids_complete: boolean;
}> {
  const response = await fetch(`${origin()}/v1/me/flows/preview`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: { message?: string } };
    throw new Error(body.error?.message ?? `flow preview ${response.status}`);
  }
  return response.json() as Promise<{
    count: number;
    sample_ids: string[];
    thread_ids: string[];
    thread_ids_complete: boolean;
  }>;
}

export async function fetchRecipeActivity(id: string): Promise<{
  recent_runs: NonNullable<RecipeView["recent_runs"]>;
  stopped_thread_ids: string[];
}> {
  const response = await fetch(
    `${origin()}/v1/me/flows/${encodeURIComponent(id)}/activity`,
  );
  if (!response.ok) {
    throw new Error(`flow activity ${response.status}`);
  }
  const body = (await response.json()) as {
    recent_runs?: RecipeView["recent_runs"];
    stopped_thread_ids?: string[];
  };
  return {
    recent_runs: Array.isArray(body.recent_runs) ? body.recent_runs : [],
    stopped_thread_ids: Array.isArray(body.stopped_thread_ids) ? body.stopped_thread_ids : [],
  };
}

export async function installExecutor(
  kind: ExecutorKind,
  config: Record<string, string>,
): Promise<EngineExecutorView> {
  const { name, ...rest } = config;
  const response = await fetch(`${origin()}/v1/me/executors`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind, name, config: rest }),
  });
  const body = (await response.json()) as
    | EngineExecutorView
    | { error?: { message?: string } };
  if (!response.ok) {
    throw new Error(
      "error" in body && body.error?.message
        ? body.error.message
        : `executor install ${response.status}`,
    );
  }
  return body as EngineExecutorView;
}

export async function updateExecutorConfig(
  id: string,
  config: Record<string, string>,
): Promise<EngineExecutorView> {
  const { name, ...rest } = config;
  const response = await fetch(`${origin()}/v1/me/executors/${id}/config`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, config: rest }),
  });
  const body = (await response.json()) as
    | EngineExecutorView
    | { error?: { message?: string } };
  if (!response.ok) {
    throw new Error(
      "error" in body && body.error?.message
        ? body.error.message
        : `executor update ${response.status}`,
    );
  }
  return body as EngineExecutorView;
}

export async function setExecutorStatus(
  id: string,
  status: "enabled" | "disabled",
): Promise<EngineExecutorView> {
  const response = await fetch(
    `${origin()}/v1/me/executors/${id}/${status === "enabled" ? "enable" : "disable"}`,
    { method: "POST" },
  );
  const body = (await response.json()) as
    | EngineExecutorView
    | { error?: { message?: string } };
  if (!response.ok) {
    throw new Error(
      "error" in body && body.error?.message
        ? body.error.message
        : `executor status ${response.status}`,
    );
  }
  return body as EngineExecutorView;
}

export async function uninstallExecutor(id: string): Promise<void> {
  const response = await fetch(`${origin()}/v1/me/executors/${id}`, {
    method: "DELETE",
  });
  if (!response.ok) {
    const body = (await response.json()) as { error?: { message?: string } };
    throw new Error(body.error?.message ?? `executor uninstall ${response.status}`);
  }
}

export async function fetchExecutors(): Promise<ExecutorCatalogEntry[]> {
  const response = await fetch(
    `${origin()}/v1/me/executors?locale=${encodeURIComponent(activeLocale())}`,
  );
  if (!response.ok) {
    throw new Error(`executors ${response.status}`);
  }
  const items = (await response.json()) as ExecutorCatalogEntry[];
  return Array.isArray(items) ? items : [];
}

export async function saveRecipe(
  input: {
    name: string;
    match: RecipeView["match"];
    trigger: RecipeView["trigger"];
    executor_type: string;
    executor_config?: Record<string, string>;
    can_write_back: boolean;
    write_back_thread_id?: string | null;
    hide_on_success: boolean;
    include_context: boolean;
    unattended?: boolean;
    max_concurrent?: number | null;
    enabled: boolean;
    queue?: "keep" | "clear";
  },
  id?: string,
): Promise<RecipeView> {
  const response = await fetch(
    id ? `${origin()}/v1/me/flows/${id}` : `${origin()}/v1/me/flows`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal: AbortSignal.timeout(KERNEL_FETCH_MS),
      body: JSON.stringify({
        name: input.name,
        config: flowConfigFromFields(input),
        ...(input.queue ? { queue: input.queue } : {}),
      }),
    },
  );
  const body = (await response.json()) as FlowWireRecord | { error?: { message?: string } };
  if (!response.ok) {
    throw new Error(
      "error" in body && body.error?.message
        ? body.error.message
        : `flow ${response.status}`,
    );
  }
  return recipeFromFlowRecord(body as FlowWireRecord);
}

export async function deleteRecipe(id: string): Promise<void> {
  const response = await fetch(`${origin()}/v1/me/flows/${id}`, {
    method: "DELETE",
    signal: AbortSignal.timeout(KERNEL_FETCH_MS),
  });
  if (!response.ok) {
    const body = (await response.json()) as { error?: { message?: string } };
    throw new Error(body.error?.message ?? `recipe ${response.status}`);
  }
}

export async function tryRecipe(
  id: string,
  input?: { thread_id?: string; write_back?: boolean },
): Promise<{ thread_id: string }> {
  const response = await fetch(`${origin()}/v1/me/flows/${id}/try`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input ?? {}),
  });
  const body = (await response.json()) as
    | { thread_id?: string; error?: { message?: string } }
    | { error?: { message?: string } };
  if (!response.ok) {
    throwKernelError(
      "error" in body ? body : {},
      `recipe try ${response.status}`,
    );
  }
  const thread_id =
    "thread_id" in body && typeof body.thread_id === "string"
      ? body.thread_id
      : input?.thread_id ?? "";
  if (!thread_id) {
    throw new Error("recipe try returned no chat");
  }
  return { thread_id };
}

export async function runWorkItem(id: string, expectedVersion: number): Promise<void> {
  const commandId = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `work-start-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const response = await fetch(`${origin()}/v1/me/work-items/${id}/run`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      expected_version: expectedVersion,
      command_id: commandId,
      issued_at: new Date().toISOString(),
    }),
  });
  if (!response.ok) {
    const body = (await response.json()) as { error?: { code?: string; message?: string } };
    throwKernelError(body, `work run ${response.status}`);
  }
}

export async function fetchCancellationJobs(): Promise<CancellationJobView[]> {
  const response = await fetch(`${origin()}/v1/me/cancellation-jobs`);
  const body = (await response.json()) as
    | CancellationJobView[]
    | { error?: { message?: string } };
  if (!response.ok || !Array.isArray(body)) {
    throw new Error(
      !Array.isArray(body) && body.error?.message
        ? body.error.message
        : `cancellation jobs ${response.status}`,
    );
  }
  return body;
}

export async function fetchWorkIdentityDiagnostics(): Promise<WorkIdentityDiagnosticView[]> {
  const response = await fetch(`${origin()}/v1/me/work-identity-diagnostics`);
  const body = (await response.json()) as
    | WorkIdentityDiagnosticView[]
    | { error?: { message?: string } };
  if (!response.ok || !Array.isArray(body)) {
    throw new Error(
      !Array.isArray(body) && body.error?.message
        ? body.error.message
        : `work identity diagnostics ${response.status}`,
    );
  }
  return body;
}

export async function retryCancellationJob(
  job: Pick<CancellationJobView, "id" | "attempts">,
): Promise<CancellationJobView> {
  const commandId = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `cancellation-retry-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const response = await fetch(
    `${origin()}/v1/me/cancellation-jobs/${encodeURIComponent(job.id)}/retry`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        expected_attempts: job.attempts,
        command_id: commandId,
        issued_at: new Date().toISOString(),
      }),
    },
  );
  const body = (await response.json()) as
    | CancellationJobView
    | { error?: { message?: string } };
  if (!response.ok || !("id" in body)) {
    throw new Error(
      "error" in body && body.error?.message
        ? body.error.message
        : `cancellation job retry ${response.status}`,
    );
  }
  return body;
}

export async function retryWorkDelivery(
  id: string,
  expectedVersion: number,
  delivery: { id: string; version: number; status: string; write_back: string; attempts: number },
): Promise<void> {
  const commandId = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `delivery-retry-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const response = await fetch(`${origin()}/v1/me/work-items/${id}/retry-delivery`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      expected_version: expectedVersion,
      delivery,
      command_id: commandId,
      issued_at: new Date().toISOString(),
    }),
  });
  if (!response.ok) {
    const body = (await response.json()) as { error?: { message?: string } };
    throw new Error(body.error?.message ?? `delivery retry ${response.status}`);
  }
}

export async function reconcileWorkDelivery(
  id: string,
  resolution: "sent" | "not_sent",
  expectedVersion: number,
  delivery: { id: string; version: number; status: string; write_back: string; attempts: number },
): Promise<void> {
  const commandId = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `delivery-reconcile-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const response = await fetch(`${origin()}/v1/me/work-items/${id}/reconcile-delivery`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      resolution,
      expected_version: expectedVersion,
      delivery,
      command_id: commandId,
      issued_at: new Date().toISOString(),
    }),
  });
  if (!response.ok) {
    const body = (await response.json()) as { error?: { message?: string } };
    throw new Error(body.error?.message ?? `delivery reconciliation ${response.status}`);
  }
}

export async function fetchWorkRunReads(runId: string): Promise<AgentContextRead[]> {
  const response = await fetch(`${origin()}/v1/me/work-runs/${encodeURIComponent(runId)}/reads`);
  if (!response.ok) {
    throw new Error(`work run reads ${response.status}`);
  }
  return ((await response.json()) as { reads?: AgentContextRead[] }).reads ?? [];
}

export async function fetchWorkItemRuns(workItemId: string): Promise<RecipeLastRun[]> {
  const response = await fetch(`${origin()}/v1/me/work-items/${encodeURIComponent(workItemId)}/runs`);
  if (!response.ok) {
    throw new Error(`work item runs ${response.status}`);
  }
  return ((await response.json()) as { runs?: RecipeLastRun[] }).runs ?? [];
}

export async function fetchWorkRunDetail(runId: string): Promise<WorkRunDetail> {
  const response = await fetch(`${origin()}/v1/me/work-runs/${encodeURIComponent(runId)}`);
  if (!response.ok) {
    throw new Error(`work run ${response.status}`);
  }
  return (await response.json()) as WorkRunDetail;
}

export async function dismissWorkItem(
  id: string,
  expectedVersion: number,
  commandId: string,
  issuedAt: string,
  runId?: string,
): Promise<void> {
  const response = await fetch(`${origin()}/v1/me/work-items/${id}/dismiss`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      expected_version: expectedVersion,
      command_id: commandId,
      issued_at: issuedAt,
      ...(runId ? { run_id: runId } : {}),
    }),
  });
  if (!response.ok) {
    const body = (await response.json()) as { error?: { message?: string } };
    throw new Error(body.error?.message ?? `work dismiss ${response.status}`);
  }
}

export async function acknowledgeWorkResult(
  id: string,
  runId: string,
  expectedVersion: number,
  expectedRunVersion: number,
  commandId: string,
  issuedAt: string,
): Promise<void> {
  const response = await fetch(`${origin()}/v1/me/work-items/${encodeURIComponent(id)}/acknowledge`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      run_id: runId,
      expected_version: expectedVersion,
      expected_run_version: expectedRunVersion,
      command_id: commandId,
      issued_at: issuedAt,
    }),
  });
  if (!response.ok) {
    const body = (await response.json()) as { error?: { message?: string } };
    throw new Error(body.error?.message ?? `work result acknowledgment ${response.status}`);
  }
}

export async function fetchStore(): Promise<StoreView> {
  const response = await fetch(`${origin()}/v1/me/store`);
  if (!response.ok) {
    throw new Error(`store ${response.status}`);
  }
  const body = (await response.json()) as StoreView;
  return {
    events: Number(body.events) || 0,
    conversations: Number(body.conversations) || 0,
    work_items: Number(body.work_items) || 0,
    blobs: Number(body.blobs) || 0,
    context_artifacts: Number(body.context_artifacts) || 0,
    context_snapshots: Number(body.context_snapshots) || 0,
    context_snapshot_index: Number(body.context_snapshot_index) || 0,
    context_bundles: Number(body.context_bundles) || 0,
    context_checkpoints: Number(body.context_checkpoints) || 0,
    recipes: Number(body.recipes) || 0,
    connectors: Number(body.connectors) || 0,
    executors: Number(body.executors) || 0,
  };
}

export async function clearStore(): Promise<StoreClearView> {
  const response = await fetch(`${origin()}/v1/me/store/clear`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  const body = (await response.json()) as
    | StoreClearView
    | { error?: { message?: string } };
  if (!response.ok) {
    throw new Error(
      "error" in body && body.error?.message
        ? body.error.message
        : `store clear ${response.status}`,
    );
  }
  return body as StoreClearView;
}

const DESKTOP_CONTEXT_CONSUMER = "desktop-context-pilot";
const DESKTOP_CONTEXT_PURPOSE = "display context for the open personal conversation";

export async function searchPersonalContext(
  input: {
    query: string;
    kind?: "all" | "messages" | "files";
    sort?: "relevance" | "newest" | "oldest";
    app_class?: "app" | "agent" | "all";
    limit?: number;
    filters?: {
      sources?: string[];
      thread_ids?: string[];
      occurred_after?: string;
      occurred_before?: string;
      app_class?: "app" | "agent" | "all";
    };
    context?: { before?: number; after?: number; reply_depth?: number; max_messages?: number };
    cursor?: string;
    hits_only?: boolean;
  },
  signal?: AbortSignal,
): Promise<PersonalExpandedSearchResult> {
  const response = await kernelFetch(`/v1/me/context/search/expand?locale=${activeLocale()}`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(input), signal,
  });
  if (!response.ok) throwKernelError(await response.json(), `context search ${response.status}`);
  const decodeStarted = performance.now();
  const body = (await response.json()) as PersonalExpandedSearchResult;
  body.client_decode_ms = Math.round(performance.now() - decodeStarted);
  return body;
}

export async function fetchSearchWindow(
  input: {
    thread_id: string;
    read_epoch: string;
    direction: "before" | "after";
    boundary: PersonalSearchBoundary;
    until?: PersonalSearchBoundary;
    limit?: number;
  },
  signal?: AbortSignal,
): Promise<PersonalSearchWindow> {
  const response = await kernelFetch(`/v1/me/context/search/window?locale=${activeLocale()}`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(input), signal,
  });
  if (!response.ok) throwKernelError(await response.json(), `search window ${response.status}`);
  return response.json() as Promise<PersonalSearchWindow>;
}

export async function startSearchAnswer(
  input: {
    query: string;
    conversations: Array<{ thread_id: string; event_ids: string[] }>;
    executor_type?: string;
    filters?: {
      occurred_after: string;
      occurred_before: string;
      sources?: string[];
      thread_ids?: string[];
      app_class?: "app" | "agent" | "all";
    };
    intent?: "lookup" | "aggregate" | "list";
  },
  signal?: AbortSignal,
): Promise<PersonalSearchAnswer> {
  const response = await kernelFetch(`/v1/me/context/search/answers?locale=${activeLocale()}`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(input), signal,
  });
  if (!response.ok) throwKernelError(await response.json(), `search answer ${response.status}`);
  return response.json() as Promise<PersonalSearchAnswer>;
}

export async function fetchSearchAnswer(answerId: string, signal?: AbortSignal): Promise<PersonalSearchAnswer> {
  const response = await kernelFetch(`/v1/me/context/search/answers/${encodeURIComponent(answerId)}`, { signal });
  if (!response.ok) throwKernelError(await response.json(), `search answer ${response.status}`);
  return response.json() as Promise<PersonalSearchAnswer>;
}

export async function cancelSearchAnswer(answerId: string): Promise<PersonalSearchAnswer> {
  const response = await kernelFetch(`/v1/me/context/search/answers/${encodeURIComponent(answerId)}/cancel`, {
    method: "POST", headers: { "content-type": "application/json" }, body: "{}",
  });
  if (!response.ok) throwKernelError(await response.json(), `search answer cancel ${response.status}`);
  return response.json() as Promise<PersonalSearchAnswer>;
}

export interface SearchQuestion {
  id: string;
  query: string;
  thread_id?: string;
  status: string;
  run_id?: string;
  run_status?: string;
  executor_type?: string;
  agent_thread_id?: string;
}

export async function startSearchQuestion(input: {
  query: string;
  thread_id?: string;
  executor_type?: string;
}): Promise<SearchQuestion> {
  const response = await kernelFetch("/v1/me/context/search/questions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!response.ok) throwKernelError(await response.json(), `search question ${response.status}`);
  return response.json() as Promise<SearchQuestion>;
}

export async function fetchSearchQuestion(id: string, signal?: AbortSignal): Promise<SearchQuestion> {
  const response = await kernelFetch(`/v1/me/context/search/questions/${encodeURIComponent(id)}`, { signal });
  if (!response.ok) throwKernelError(await response.json(), `search question ${response.status}`);
  return response.json() as Promise<SearchQuestion>;
}

export async function fetchSemanticIndexStatus(signal?: AbortSignal): Promise<SemanticIndexStatus> {
  const response = await kernelFetch("/v1/me/context/embedding/status", { signal });
  if (!response.ok) throwKernelError(await response.json(), `embedding status ${response.status}`);
  return response.json() as Promise<SemanticIndexStatus>;
}

export async function fetchSearchSource(
  input: { event_id: string; content_hash: string; part_index?: number },
  signal: AbortSignal,
): Promise<PersonalSearchSource> {
  const response = await kernelFetch(`/v1/me/context/search/source?locale=${activeLocale()}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input),
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
  });
  if (!response.ok) throwKernelError(await response.json(), `search source ${response.status}`);
  return response.json() as Promise<PersonalSearchSource>;
}

export async function indexSemanticOnce(signal?: AbortSignal): Promise<{ processed: number; failed: number; superseded: number; processing_ms: number }> {
  const response = await kernelFetch("/v1/me/context/embedding/index", {
    method: "POST", headers: { "content-type": "application/json" }, body: "{}",
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(120_000)]) : undefined,
  });
  if (!response.ok) throwKernelError(await response.json(), `embedding index ${response.status}`);
  return response.json() as Promise<{ processed: number; failed: number; superseded: number; processing_ms: number }>;
}

export async function retrySemanticJobs(generation: string, signal: AbortSignal): Promise<{ retried: number }> {
  const response = await kernelFetch("/v1/me/context/embedding/retry", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ generation, limit: 10 }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
  });
  if (!response.ok) throwKernelError(await response.json(), `embedding retry ${response.status}`);
  return response.json() as Promise<{ retried: number }>;
}

export async function assemblePersonalContext(
  threadId: string,
  signal?: AbortSignal,
): Promise<PersonalContextView> {
  const response = await kernelFetch("/v1/me/context/assemble", {
    method: "POST",
    headers: { "content-type": "application/json" },
    signal,
    body: JSON.stringify({
      consumer_id: DESKTOP_CONTEXT_CONSUMER,
      purpose: DESKTOP_CONTEXT_PURPOSE,
      allowed_uses: ["display"],
      filters: { thread_ids: [threadId] },
      temporal: { mode: "current" },
      budget: {
        profile: "desktop-thread-preview-v1",
        max_tokens: 2_000,
        max_items: 20,
        max_raw_evidence: 20,
      },
      requested_kinds: ["event"],
    }),
  });
  if (!response.ok) {
    throw new Error(`context assemble ${response.status}`);
  }
  return response.json() as Promise<PersonalContextView>;
}

export async function replayPersonalContext(
  snapshotId: string,
  signal?: AbortSignal,
): Promise<PersonalContextBundle> {
  const response = await kernelFetch("/v1/me/context/replay", {
    method: "POST",
    headers: { "content-type": "application/json" },
    signal,
    body: JSON.stringify({
      snapshot_id: snapshotId,
      consumer_id: DESKTOP_CONTEXT_CONSUMER,
      purpose: DESKTOP_CONTEXT_PURPOSE,
      allowed_uses: ["display"],
    }),
  });
  if (!response.ok) {
    throw new Error(`context replay ${response.status}`);
  }
  return response.json() as Promise<PersonalContextBundle>;
}

export async function diffPersonalContext(
  fromSnapshotId: string,
  toSnapshotId: string,
  signal?: AbortSignal,
): Promise<PersonalContextDiff> {
  const response = await kernelFetch("/v1/me/context/diff", {
    method: "POST",
    headers: { "content-type": "application/json" },
    signal,
    body: JSON.stringify({
      from_snapshot_id: fromSnapshotId,
      to_snapshot_id: toSnapshotId,
      consumer_id: DESKTOP_CONTEXT_CONSUMER,
      purpose: DESKTOP_CONTEXT_PURPOSE,
      allowed_uses: ["display"],
    }),
  });
  if (!response.ok) {
    throw new Error(`context diff ${response.status}`);
  }
  return response.json() as Promise<PersonalContextDiff>;
}

export async function fetchPersonalContextHistory(
  threadId: string,
  options?: {
    before?: Pick<PersonalContextSnapshotIndexEntry, "created_at" | "snapshot_id">;
    signal?: AbortSignal;
  },
): Promise<PersonalContextSnapshotIndexEntry[]> {
  const query = new URLSearchParams({ thread_id: threadId, limit: "20" });
  if (options?.before) {
    query.set("before_created_at", options.before.created_at);
    query.set("before_snapshot_id", options.before.snapshot_id);
  }
  const response = await kernelFetch(`/v1/me/context/snapshots?${query}`, {
    signal: options?.signal,
  });
  if (!response.ok) {
    throw new Error(`context history ${response.status}`);
  }
  const entries = await response.json() as PersonalContextSnapshotIndexEntry[];
  if (!Array.isArray(entries)) {
    throw new Error("context history");
  }
  return entries;
}

export async function fetchDispatchPolicy(): Promise<PersonalDispatchPolicy> {
  const response = await fetch(`${origin()}/v1/me/dispatch-policy`, {
    signal: AbortSignal.timeout(SETTINGS_FETCH_MS),
  });
  if (!response.ok) {
    throw new Error(`dispatch policy ${response.status}`);
  }
  return response.json() as Promise<PersonalDispatchPolicy>;
}

export async function fetchSyncSettings(): Promise<PersonalSyncSettingsView> {
  const response = await fetch(`${origin()}/v1/me/sync-settings`, {
    signal: AbortSignal.timeout(SETTINGS_FETCH_MS),
  });
  if (!response.ok) throw new Error(`sync settings ${response.status}`);
  return response.json() as Promise<PersonalSyncSettingsView>;
}

export async function saveSyncSettings(
  settings: PersonalSyncSettings | null,
): Promise<PersonalSyncSettingsView> {
  const response = await fetch(`${origin()}/v1/me/sync-settings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ settings }),
  });
  if (!response.ok) throw new Error(`sync settings ${response.status}`);
  return response.json() as Promise<PersonalSyncSettingsView>;
}

export async function saveDispatchPolicy(
  policy: PersonalDispatchPolicy,
): Promise<PersonalDispatchPolicy> {
  const response = await fetch(`${origin()}/v1/me/dispatch-policy`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ policy }),
  });
  if (!response.ok) {
    throw new Error(`dispatch policy ${response.status}`);
  }
  return response.json() as Promise<PersonalDispatchPolicy>;
}

export async function fetchPendingInbox(): Promise<InboxViewItem[]> {
  const params = new URLSearchParams({ disposition: "pending", locale: activeLocale() });
  const response = await fetch(`${origin()}/v1/me/inbox?${params.toString()}`);
  if (!response.ok) {
    throw new Error(`pending inbox ${response.status}`);
  }
  const items = (await response.json()) as InboxViewItem[];
  if (!Array.isArray(items)) {
    throw new Error("pending inbox");
  }
  return items.map(normalizeInboxItem);
}

export async function retryInboxAttachment(
  eventId: string,
  partIndex: number,
): Promise<void> {
  const response = await fetch(
    `${origin()}/v1/me/events/${encodeURIComponent(eventId)}/files/${partIndex}/retry`,
    { method: "POST" },
  );
  if (!response.ok) {
    throw new Error(`attachment retry ${response.status}`);
  }
}

export async function triagePendingInbox(
  eventId: string,
  disposition: MessageDisposition,
  signal?: AbortSignal,
): Promise<void> {
  const commandId = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `inbox-triage-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const response = await fetch(`${origin()}/v1/me/inbox/${encodeURIComponent(eventId)}/triage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      disposition,
      command_id: commandId,
      issued_at: new Date().toISOString(),
    }),
    signal,
  });
  if (!response.ok) {
    const body = (await response.json()) as { error?: { message?: string } };
    throw new Error(body.error?.message ?? `inbox triage ${response.status}`);
  }
}

export async function fetchUiPrefs(): Promise<UiPrefsView> {
  const response = await fetch(`${origin()}/v1/me/prefs`);
  if (!response.ok) {
    throw new Error(`prefs ${response.status}`);
  }
  const body = (await response.json()) as UiPrefsView;
  return {
    inbox_sort: body.inbox_sort === "attention" ? "attention" : "normal",
    inbox_list: normalizeInboxListView(
      body.inbox_list ??
        (body as { inbox_membership?: string }).inbox_membership,
    ),
  };
}

function normalizeInboxListView(value: unknown): UiPrefsView["inbox_list"] {
  return value === "hidden" || value === "done" ? "hidden" : "shown";
}

export async function saveUiPrefs(input: Partial<UiPrefsView>): Promise<UiPrefsView> {
  const response = await fetch(`${origin()}/v1/me/prefs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  const body = (await response.json()) as UiPrefsView | { error?: { message?: string } };
  if (!response.ok) {
    throw new Error(
      "error" in body && body.error?.message
        ? body.error.message
        : `prefs ${response.status}`,
    );
  }
  return {
    inbox_sort:
      "inbox_sort" in body && body.inbox_sort === "attention" ? "attention" : "normal",
    inbox_list: normalizeInboxListView(
      "inbox_list" in body
        ? body.inbox_list
        : (body as { inbox_membership?: string }).inbox_membership,
    ),
  };
}

export async function releaseConnectorStream(
  id: string,
  streamKey: string,
): Promise<void> {
  const response = await fetch(
    `${origin()}/v1/me/connectors/${encodeURIComponent(id)}/streams/release`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ stream_key: streamKey }),
    },
  );
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as
      | { error?: { message?: string } }
      | null;
    throw new Error(body?.error?.message ?? `release stream ${response.status}`);
  }
}

export async function setConnectorStatus(
  id: string,
  status: "enabled" | "disabled",
): Promise<EngineInstallationView> {
  const response = await fetch(`${origin()}/v1/me/connectors/${id}/${status}`, {
    method: "POST",
  });
  const body = (await response.json()) as
    | EngineInstallationView
    | { error?: { message?: string } };
  if (!response.ok) {
    throw new Error(
      "error" in body && body.error?.message
        ? body.error.message
        : `status ${response.status}`,
    );
  }
  return body as EngineInstallationView;
}

export async function applyPluginChanges(revision: string, key: string): Promise<PluginApplyOperation> {
  try {
    const response = await kernelFetch("/v1/admin/plugins/apply", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ expected_revision: revision, idempotency_key: key }),
      signal: AbortSignal.timeout(10_000),
    });
    if ([502, 504].includes(response.status)) throw new PluginApplyConnectionError("Core disconnected during submission.");
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      throw new Error(payload?.error?.message || `plugins ${response.status}`);
    }
    return await response.json().catch(() => {
      throw new PluginApplyConnectionError("Core disconnected during submission.");
    });
  } catch (error) {
    if (isKernelNetworkError(error) || isKernelTimeoutError(error)) {
      throw new PluginApplyConnectionError("Core disconnected during submission.");
    }
    throw error;
  }
}
export async function readPluginApplication(id: string, signal?: AbortSignal): Promise<{ operation: PluginApplyOperation; coreId: string; bootId: string }> {
  const read = async (path: string) => {
    let response: Response;
    const timeout = AbortSignal.timeout(5_000);
    try { response = await kernelFetch(path, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout }); }
    catch { throw new PluginApplyConnectionError("Core is reconnecting."); }
    if (response.status === 503 || response.status === 502 || response.status === 504) throw new PluginApplyConnectionError("Core is starting.");
    if (!response.ok) throw new Error(`Could not read plugin operation (${response.status}). Check the core connection and key.`);
    try { return await response.json(); }
    catch { throw new PluginApplyConnectionError("Core disconnected while reading application progress."); }
  };
  const operation = await read(`/v1/admin/plugins/operations/${encodeURIComponent(id)}`);
  const state = await read("/v1/me/plugins/state");
  return { operation, coreId: state.core_id, bootId: state.boot_id };
}

export interface InferenceOption {
  kind: "agent" | "api";
  id: string;
  label: string;
  billing: "included" | "paid";
}

export interface InferencePreview {
  decision: { account_id?: string; reason: "pinned" | "ranked" | "pin_unavailable" | "no_eligible_account" | "invalid_pool" };
  rows: Array<{
    id: string;
    access: "allowed" | "denied" | "unknown";
    billing: "included" | "paid";
    requests: number | "unlimited" | null;
    tokens?: number | null;
    availability: "available" | "blocked" | "unknown";
    budget?: "available" | "blocked" | "unknown";
    estimate?: {
      unit: string; cost: number | null; remaining: number | null;
      basis: "request" | "token" | "manual" | "unknown"; observed_budget: boolean;
    };
  }>;
}

export async function fetchInferenceOptions(): Promise<InferenceOption[]> {
  const response = await kernelFetch("/v1/me/executors/inference-options");
  if (!response.ok) throw new Error("Inference options unavailable");
  return response.json();
}

export async function previewInference(input: {
  ids: string[]; pin?: string; model: string; requests: number; tokens: number;
  allow_paid: boolean; allow_unknown: boolean; cost?: number; budget?: number; reserved?: number;
}): Promise<InferencePreview> {
  const response = await kernelFetch("/v1/me/executors/inference-preview", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input),
    signal: AbortSignal.timeout(16_000),
  });
  if (!response.ok) throw new Error("Inference preview unavailable");
  return response.json();
}

export interface PoolAgent {
  installation_id: string;
  executor_id: string;
  label: string;
  source: string;
}

export interface PoolMember {
  executor_id: string;
  max_active: number;
  draining: boolean;
}

export interface PoolDirectory {
  agents: PoolAgent[];
  unpinned: Omit<PoolAgent, "executor_id">[];
  pools: {
    id: string; target: string; source: string; source_target: string;
    members: (PoolMember & {
      installation_id: string; active: number; starting: number; failures: number; retry_at?: number; recovery_pending?: boolean; observation_pending?: boolean; observation_guard?: string;
      blocking_runs?: Array<{ run_id: string; work_item_id: string; run_version: number; start_state: "pending" | "uncertain" | "submitted" | "running"; can_resolve: boolean; can_recover: boolean }>;
      status: "ready" | "busy" | "probe" | "draining" | "configuration" | "credentials" | "unavailable" | "cooldown" | "exhausted" | "rate_limited";
      observation?: ConnectionObservation;
    })[];
  }[];
}

export async function fetchAgentPools(): Promise<PoolDirectory> {
  const response = await kernelFetch("/v1/me/agent-pools");
  if (!response.ok) throw new Error(t("pool.loadError"));
  return response.json();
}

export interface AgentPoolPreview {
  selected_executor_id: string | null;
  members: PoolDirectory["pools"][number]["members"];
}

export async function previewAgentPool(id: string, interactive: boolean): Promise<AgentPoolPreview> {
  const mode = interactive ? "interactive" : "unattended";
  const response = await kernelFetch(`/v1/me/agent-pools/${encodeURIComponent(id)}/preview?mode=${mode}`);
  if (!response.ok) throw new Error(t("pool.loadError"));
  return response.json();
}

export async function updateAgentPool(id: string, change: PoolMember[] | { reset: string }) {
  const reset = "reset" in change;
  const suffix = reset ? "/members/" + encodeURIComponent(change.reset) + "/reset" : "";
  const response = await kernelFetch("/v1/me/agent-pools/" + encodeURIComponent(id) + suffix, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(reset ? {} : { members: change }),
  });
  if (!response.ok) throw new Error(t("pool.saveError"));
}

export async function resolveAgentPoolStart(id: string, executor: string, run: string, version: number) {
  const path = `/v1/me/agent-pools/${encodeURIComponent(id)}/members/${encodeURIComponent(executor)}/starts/${encodeURIComponent(run)}/resolve`;
  const response = await kernelFetch(path, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ expected_run_version: version, confirmed_not_started: true, confirmed_account_ready: true }) });
  if (!response.ok) throw new Error(t("pool.resolveError"));
}

export async function resolveAgentObservation(id: string, executor: string, guard: string) {
  const path = `/v1/me/agent-pools/${encodeURIComponent(id)}/members/${encodeURIComponent(executor)}/observation/resolve`;
  const response = await kernelFetch(path, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ expected_guard: guard, confirmed_observers_stopped: true, confirmed_account_ready: true }) });
  if (!response.ok) throw new Error(t("pool.observationResolveError"));
}

export async function recoverAgentPoolStart(id: string, executor: string, run: string, version: number) {
  const path = `/v1/me/agent-pools/${encodeURIComponent(id)}/members/${encodeURIComponent(executor)}/starts/${encodeURIComponent(run)}/recover`;
  const response = await kernelFetch(path, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ expected_run_version: version, confirmed_owners_stopped: true }) });
  if (!response.ok) throw new Error(t("pool.pendingRecoverError"));
}

/** Logical targets belong to the rule picker only. Never advertise them as installed executors. */
export async function fetchRuleExecutors(): Promise<ExecutorCatalogEntry[]> {
  const [executors, directory] = await Promise.all([fetchExecutors(), fetchAgentPools().catch(() => undefined)]);
  const pools = directory?.pools.map(pool => ({
    executor_type: pool.target, label: t("pool.option", { id: pool.id }),
    description: t("pool.rule"), fields: [],
  })) ?? [];
  const uniqueSources = [...new Set(directory?.pools.map(pool => pool.source).filter(Boolean) ?? [])];
  const sources = uniqueSources.filter(source => directory!.pools.filter(pool => pool.source === source).length === 1 &&
    Boolean(directory!.pools.find(pool => pool.source === source)?.source_target))
    .map(source => ({ executor_type: directory!.pools.find(pool => pool.source === source)!.source_target, label: t("pool.sourceOption", { source }),
      description: t("pool.rule"), fields: [], agent: true }));
  return [...sources, ...executors, ...pools];
}
