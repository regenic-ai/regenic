import { bindOpenAIAccount, readOpenAIAccount, removeOpenAIAccount } from "./cloud-account-binding";
import { observeOpenAIModel, observeOpenAIProject } from "@regenic/model-provider";
import { previewOperation } from "@regenic/domain";
import { accountRoutingPreview } from "./account-routing-preview";
import { Inject, Injectable, OnApplicationBootstrap, OnModuleDestroy } from "@nestjs/common";
import { connectorTrafficAllowed } from "@regenic/plugin-manager";
import {
  backfillInstallationPlugins,
  bindInstallationPluginBackfill,
  installationSyncAllowed,
} from "./plugin-installation-owner";
import {
  ChannelDriverRegistry,
  DueWorkClaimLimiter,
  type CopyLocale,
  isBlobReservationConflict,
  isReadinessGap,
  isSyncSoftMiss,
  READINESS_GAP_PARK_MS,
  asConnectorHost,
  SyncPlaneGate,
  type SyncPlane,
  bindConnectorPush,
  bindConnectorPushPressure,
  bindConnectorWatermark,
  bindConnectorWatermarkNote,
  stopAllConnectorLivePushes,
  type ChannelDriver,
  type ConnectorInstallation,
  type JsonValue,
  type ConnectorPollRunResult,
  type ConnectorRuntimeStore,
  type ConnectorStream,
  type ConversationThread,
  type IngestQuarantine,
  type PushIngestAck,
  type SyncRun,
  type WebhookRequest,
  historySyncClaimLanes,
  shouldRunHistoryTick,
  steadySyncClaimLanes,
  FINISHED_EXECUTOR_POLL_IDLE_MS,
  withDeadline,
} from "@regenic/domain";
import {
  nextPickedChatNames,
  type EngineInstallationView,
} from "./personal-connector-view";
import { PersonalConnectorError, storeBusyError } from "./personal-errors";
import { PersonalExecutorService } from "./personal-executor.service";
import { PersonalInboxService } from "./personal-inbox.service";
import { KernelRuntimeService } from "./kernel-runtime.service";
import {
  applyPullOutcome,
  preferredThreadId,
  publishPullStreams,
  pullStatus,
  resetPullStatus,
  type PullStreamStatus,
} from "./personal-pull-status";
import { shouldKeepCatchingUp } from "./personal-stream-pace";
import {
  backgroundSyncReleased,
  markBackgroundListen,
} from "./personal-interactive-gate";
import { PersonalRuntimeService } from "./personal-runtime.service";
import { PersonalApiKeyService } from "./personal-api-key.service";
import { createConnectorState, type ConnectorState } from "./personal-connector-state";
import { mountKnownCatalogStreams } from "./catalog-stream-mount";
import {
  INGEST_TOKEN_HEADER,
  ingestTokenFor,
  ingestTokenInstallationId,
  ingestTokenMatches,
} from "./personal-ingest-token";
import type {
  ConnectorInstallInput,
  ConnectorWebhookView,
  CreatedConversationView,
  StartSyncRunInput,
} from "./personal-connector-types";
import { summarizeRuns, wrapDriverError } from "./personal-connector-poll";
import {
  bootstrapPullIntervalMs,
  catalogPullIntervalMs,
  pullIntervalMs,
  pushReconcileIntervalMs,
  streamPaceKey,
} from "./personal-connector-rhythm";
import * as connectorSyncRun from "./personal-connector-sync-run";
import * as connectorWebhook from "./personal-connector-webhook";
import * as connectorPush from "./personal-connector-push";
import * as connectorEgress from "./personal-connector-egress";
import * as connectorLive from "./personal-connector-live";
import { delay } from "./personal-connector-live";
import * as connectorConversation from "./personal-connector-conversation";
import * as connectorInstall from "./personal-connector-install";
import {
  catchUp,
  runCatalogTick,
  runDueWorkPlane,
} from "./personal-connector-due-work";
import {
  defaultSyncSettings,
  SYNC_SETTINGS_PREF_KEY,
  SYNC_SETTINGS_RANGES,
  validateSyncSettings,
  type PersonalSyncSettings,
} from "./personal-sync-settings";

export { PersonalConnectorError } from "./personal-errors";
export { wrapDriverError } from "./personal-connector-poll";
export type {
  ConnectorInstallInput,
  ConnectorWebhookView,
  CreatedConversationView,
  StartSyncRunInput,
} from "./personal-connector-types";

const START_PULL_DELAY_MS = 1_000;
const RELEASED_STREAMS_PREF = "connector.released-streams";

type ReleasedStream = {
  installationId: string;
  streamKey: string;
  threadId: string | null;
};

@Injectable()
export class PersonalConnectorService implements OnModuleDestroy, OnApplicationBootstrap {
  private readonly state: ConnectorState;
  private readonly planeGate = new SyncPlaneGate();
  private readonly streamIdleUntil = new Map<string, number>();
  private readonly streamSeeded = new Set<string>();
  private readonly streamErrors = new Map<string, string>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private bootstrapTimer: ReturnType<typeof setInterval> | undefined;
  private catalogTimer: ReturnType<typeof setInterval> | undefined;
  private pushReconcileTimer: ReturnType<typeof setInterval> | undefined;
  private startTimer: ReturnType<typeof setTimeout> | undefined;
  private bootstrapStartTimer: ReturnType<typeof setTimeout> | undefined;
  private catalogStartTimer: ReturnType<typeof setTimeout> | undefined;
  private pushReconcileStartTimer: ReturnType<typeof setTimeout> | undefined;
  private steadyTicking = false;
  private bootstrapTicking = false;
  private catalogTicking = false;
  private pushReconcileTicking = false;
  private backgroundStarted = false;
  private maintenanceHold = false;
  private syncSettingsAccess: Promise<void> = Promise.resolve();
  private readonly releasedStreams = new Map<string, ReleasedStream>();
  private releasedLoaded = false;

  constructor(
    @Inject(PersonalRuntimeService)
    private readonly runtime: PersonalRuntimeService,
    @Inject(PersonalInboxService)
    private readonly inbox: PersonalInboxService,
    @Inject(ChannelDriverRegistry)
    private readonly drivers: ChannelDriverRegistry,
    @Inject(KernelRuntimeService)
    private readonly kernelRuntime: KernelRuntimeService,
    @Inject(PersonalApiKeyService)
    private readonly personalApiKey: PersonalApiKeyService,
    @Inject(PersonalExecutorService)
    private readonly executors?: PersonalExecutorService,
  ) {
    this.state = createConnectorState({
      runtime, inbox, drivers, kernelRuntime,
      maintenanceHeld: () => this.maintenanceHold,
      liveRuntimeOwned: () =>
        this.backgroundStarted && !this.maintenanceHold,
      exclusiveStream: (installationId, streamKey, work, options) =>
        this.exclusiveStream(installationId, streamKey, work, options),
      publishStreams: () => this.publishStreams(),
      rememberStreamMeta: (key, stream) => this.rememberStreamMeta(key, stream),
      rememberStreamPace: (input) => this.rememberStreamPace(input),
      requireInstallation: (store, installationId) => this.requireInstallation(store, installationId),
      installSecrets: () => this.installSecrets(),
      catchUp: (installationId) => catchUp(this.state, installationId),
      refreshSyncSettings: async () => { await this.getSyncSettings(); },
      streamIsReleased: (installationId, streamKey) =>
        this.streamIsReleased(installationId, streamKey),
      reinforceReleasedStreams: (installationId) =>
        this.reinforceReleasedStreams(installationId),
      resumeReleasedStream: (installationId, threadId) =>
        this.resumeReleasedStream(installationId, threadId),
    });
    drivers.installationLifecycle.setHost(() => asConnectorHost(runtime.requireHost()));
    bindConnectorPush((installation, batch) =>
      connectorPush.ingestPush(this.connectorState(), installation.id, batch, {}));
    bindConnectorWatermark(async (installation, streamKey) => {
      if (!runtime.isReady()) {
        return undefined;
      }
      const rows = await runtime.requireHost().get("authority").listPushWatermarks(
        installation.id,
        { stream_keys: [streamKey], limit: 1 },
      );
      return rows[0]?.watermark;
    });
    bindConnectorWatermarkNote(async (installationId, streamKey, watermark) => {
      if (!runtime.isReady()) {
        return;
      }
      const value = watermark.trim();
      if (!value) {
        return;
      }
      await runtime.requireHost().get("authority").recordPushWatermark({
        installation_id: installationId,
        stream_key: streamKey,
        watermark: value,
        updated_at: new Date().toISOString(),
      });
    });
    bindConnectorPushPressure(() => kernelRuntime.pressureView().level);
    runtime.beforeDispose(async () => {
      this.maintenanceHold = true;
      this.stopBackground();
      stopAllConnectorLivePushes();
      this.state.focusSlot?.abort.abort();
      drivers.installationLifecycle.close();
      if (!runtime.isReady()) return;
      await withDeadline((async () => {
        const host = runtime.requireHost();
        const installations = await host.get("authority").listInstallations(runtime.orgId());
        const results = await Promise.allSettled(installations.map((installation) =>
          drivers.stopInstallation(installation, host, "shutdown")));
        const errors = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
        if (errors.length) throw new AggregateError(errors, "Connector shutdown failed");
      })(), 11_000, "connector shutdown");
    });
  }

  private connectorState(): ConnectorState {
    return this.state;
  }

  async onApplicationBootstrap(): Promise<void> {
    bindInstallationPluginBackfill(async (owners) => {
      if (!this.runtime.isReady()) {
        return;
      }
      const store = this.runtime.requireHost().get("authority");
      await backfillInstallationPlugins(
        store,
        this.runtime.orgId(),
        owners,
        new Date().toISOString(),
      );
    });
    if (this.runtime.isReady()) {
      await this.getSyncSettings();
      await this.ensureReleasedLoaded();
    }
  }

  getSyncSettings() {
    return this.accessSyncSettings(() => this.readSyncSettings());
  }

  private async readSyncSettings() {
    const value = await this.runtime.requireHost().get("authority").getUiPref(
      this.runtime.orgId(), SYNC_SETTINGS_PREF_KEY,
    );
    let settings: PersonalSyncSettings | undefined;
    if (value && value !== "null") {
      try {
        settings = validateSyncSettings(JSON.parse(value));
      } catch {
        throw new PersonalConnectorError("invalid_config", "Stored sync settings are invalid", 409);
      }
    }
    this.applySyncSettings(settings);
    return {
      settings: settings ?? defaultSyncSettings(),
      defaults: defaultSyncSettings(),
      ranges: SYNC_SETTINGS_RANGES,
      customized: settings !== undefined,
    };
  }

  putSyncSettings(input: unknown) {
    return this.accessSyncSettings(() => this.writeSyncSettings(input));
  }

  private async writeSyncSettings(input: unknown) {
    const settings = input === null ? undefined : validateSyncSettings(input);
    await this.runtime.requireHost().get("authority").putUiPref(
      this.runtime.orgId(), SYNC_SETTINGS_PREF_KEY,
      JSON.stringify(settings ?? null), new Date().toISOString(),
    );
    this.applySyncSettings(settings);
    return {
      settings: settings ?? defaultSyncSettings(),
      defaults: defaultSyncSettings(),
      ranges: SYNC_SETTINGS_RANGES,
      customized: settings !== undefined,
    };
  }

  private accessSyncSettings<T>(work: () => Promise<T>): Promise<T> {
    const operation = this.syncSettingsAccess.then(work);
    this.syncSettingsAccess = operation.then(() => undefined, () => undefined);
    return operation;
  }

  private applySyncSettings(settings: PersonalSyncSettings | undefined): void {
    if (JSON.stringify(this.state.syncSettings) === JSON.stringify(settings)) return;
    this.state.syncSettings = settings;
    this.state.quota.configure(settings
      ? { tokens: settings.quota_tokens, window_ms: settings.quota_window_ms }
      : undefined);
    const next = settings ?? defaultSyncSettings();
    this.state.dueWorkLimiters.steady = new DueWorkClaimLimiter(1, 128, next.steady_claim_limit);
    this.state.dueWorkLimiters.bootstrap = new DueWorkClaimLimiter(1, 128, next.bootstrap_claim_limit);
  }

  async getAccountRoutingPreview() {
    const orgId = this.runtime.orgId();
    const installations = await this.runtime.requireHost().get("authority").listInstallations(orgId);
    return accountRoutingPreview(orgId, installations, async (installation) => {
      const fields = await connectorInstall.credentialStatus(this.connectorState(), installation.id).catch(() => ({}));
      const values = Object.values(fields);
      let observation: import("@regenic/connector-contract").AccountQuotaObservation | undefined;
      try {
        observation = await this.drivers.get(installation.connector_type)?.observeAccountQuota?.(installation);
      } catch {
        // A provider outage does not break the account inventory.
      }
      const quotas = (Array.isArray(observation?.quotas) ? observation.quotas : []).slice(0, 20).flatMap((quota) => {
        if (!quota || typeof quota.kind !== "string" || !/^[a-zA-Z0-9_.-]{1,80}$/.test(quota.kind) || typeof quota.unlimited !== "boolean") return [];
        if (quota.remaining_percent !== null && (typeof quota.remaining_percent !== "number" || !Number.isFinite(quota.remaining_percent) || quota.remaining_percent < 0 || quota.remaining_percent > 100)) return [];
        return [{ kind: quota.kind, remaining_percent: quota.remaining_percent, unlimited: quota.unlimited,
          ...(quota.reset_at && !Number.isNaN(Date.parse(quota.reset_at)) ? { reset_at: new Date(quota.reset_at).toISOString() } : {}) }];
      });
      return {
        provider_authorization: observation?.authorization === "authenticated" || observation?.authorization === "unauthenticated" ? observation.authorization : "unknown",
        provider_quotas: quotas,
        credential_status: values.length === 0 ? "unknown" : values.every(Boolean) ? "configured" : "missing",
        // Credential presence does not establish model authorization or billing scope.
        authorized: false, billing: "included", priority: 0,
        requirements: new Map(), snapshots: new Map(),
      };
    });
  }

  async bindOpenAIAccount(id: string, project: string, apiKey: string, adminKey?: string) {
    return this.changeInstallation(() => bindOpenAIAccount(this.runtime.requireHost().get("authority"), this.runtime.orgId(), id, project, apiKey, adminKey));
  }

  async removeOpenAIAccount(id: string) {
    await this.changeInstallation(() => removeOpenAIAccount(this.runtime.requireHost().get("authority"), this.runtime.orgId(), id));
    return { removed: true };
  }

  async previewAccountOperation(pluginId: string, operation: string, allowPaid = false) {
    const orgId = this.runtime.orgId();
    const installations = await this.runtime.requireHost().get("authority").listInstallations(orgId);
    const candidates = await Promise.all(installations.filter((row) => row.org_id === orgId && row.plugin_id === pluginId).map(async (row) => {
      const binding = await readOpenAIAccount(this.runtime.requireHost().get("authority"), orgId, row.id);
      const observation = binding ? await observeOpenAIModel({ ...binding, model: operation }) : undefined;
      const projectObservation = binding?.admin_key ? await observeOpenAIProject({ admin_key: binding.admin_key, project_id: binding.project_id, model: operation }) : undefined;
      let evidence: import("@regenic/connector-contract").OperationPreviewEvidence | undefined;
      try { evidence = await this.drivers.get(row.connector_type)?.observeOperation?.(row, operation); } catch { /* unavailable evidence */ }
      const requirements = new Map<string, number>();
      const snapshots = new Map<string, { remaining: number | null; reserved: number }>();
      let valid = Array.isArray(evidence?.requirements) && evidence.requirements.length > 0 && evidence.requirements.length <= 32;
      for (const bucket of valid ? evidence!.requirements : []) {
        if (!bucket || typeof bucket.key !== "string" || !bucket.key.trim() || requirements.has(bucket.key)) { valid = false; break; }
        requirements.set(bucket.key, bucket.demand);
        snapshots.set(bucket.key, { remaining: bucket.remaining, reserved: bucket.reserved });
      }
      return {
        org_id: orgId, account_id: row.id, enabled: row.status === "enabled" && !row.plugin_mark,
        priority: 0, billing: evidence?.billing === "included" ? "included" as const : "paid" as const,
        permission: valid && evidence?.permission === "allowed" ? "allowed" as const : "unknown" as const,
        requirements, snapshots, budget: evidence?.budget,
        observation: observation ? { installation_id: row.id, ...observation, ...(projectObservation ? { project: projectObservation } : {}) } : undefined,
      };
    }));
    return { operation, decision: previewOperation({ org_id: orgId, allow_paid: allowPaid }, candidates),
      openai_observations: candidates.flatMap((candidate) => candidate.observation ? [candidate.observation] : []) };

  }

  private async startLivePushes(): Promise<void> {
    if (
      !this.backgroundStarted ||
      this.maintenanceHold ||
      !this.runtime.isReady()
    ) {
      return;
    }
    const installations = await this.runtime.requireHost().get("authority")
      .listInstallations(this.runtime.orgId());
    for (const installation of installations) {
      if (
        !installationSyncAllowed(installation) ||
        !connectorTrafficAllowed(installation) ||
        this.drivers.isRetired(installation.connector_type)
      ) {
        try {
          await connectorPush.ensureConnectorLivePush(this.connectorState(), installation.id);
        } catch {
          // Stopping one tail must not skip the others.
        }
        continue;
      }
      try {
        await mountKnownCatalogStreams(this.connectorState(), installation);
        await connectorPush.ensureConnectorLivePush(this.connectorState(), installation.id);
      } catch {
        // One install's upstream must not stop the others from pushing.
      }
    }
  }

  startAfterListen(): void {
    if (this.backgroundStarted) {
      return;
    }
    this.backgroundStarted = true;
    markBackgroundListen();
    void this.ensureReleasedLoaded();
    void this.startLivePushes();
    const pullMs = pullIntervalMs();
    resetPullStatus();
    pullStatus.interval_ms = pullMs;
    if (pullMs > 0) {
      this.startTimer = setTimeout(() => {
        this.startTimer = undefined;
        void this.tick();
      }, START_PULL_DELAY_MS);
      this.timer = setInterval(() => {
        void this.tick();
      }, pullMs);
    }
    const bootstrapMs = bootstrapPullIntervalMs();
    if (bootstrapMs > 0) {
      this.bootstrapStartTimer = setTimeout(() => {
        this.bootstrapStartTimer = undefined;
        void this.bootstrapTick();
      }, START_PULL_DELAY_MS);
      this.bootstrapTimer = setInterval(() => {
        void this.bootstrapTick();
      }, bootstrapMs);
    }
    const catalogMs = catalogPullIntervalMs();
    if (catalogMs > 0) {
      this.catalogStartTimer = setTimeout(() => {
        this.catalogStartTimer = undefined;
        void this.catalogTick();
      }, START_PULL_DELAY_MS + catalogMs);
      this.catalogTimer = setInterval(() => {
        void this.catalogTick();
      }, catalogMs);
    }
    const pushReconcileMs = pushReconcileIntervalMs();
    if (pushReconcileMs > 0) {
      this.pushReconcileStartTimer = setTimeout(() => {
        this.pushReconcileStartTimer = undefined;
        void this.pushReconcileTick();
      }, START_PULL_DELAY_MS + pushReconcileMs);
      this.pushReconcileTimer = setInterval(() => {
        void this.pushReconcileTick();
      }, pushReconcileMs);
    }
  }

  /** Drop poll timers so this process can become a follower, then a leader again. */
  stopBackground(): void {
    stopAllConnectorLivePushes();
    if (this.startTimer) {
      clearTimeout(this.startTimer);
      this.startTimer = undefined;
    }
    if (this.bootstrapStartTimer) {
      clearTimeout(this.bootstrapStartTimer);
      this.bootstrapStartTimer = undefined;
    }
    if (this.catalogStartTimer) {
      clearTimeout(this.catalogStartTimer);
      this.catalogStartTimer = undefined;
    }
    if (this.pushReconcileStartTimer) {
      clearTimeout(this.pushReconcileStartTimer);
      this.pushReconcileStartTimer = undefined;
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (this.bootstrapTimer) {
      clearInterval(this.bootstrapTimer);
      this.bootstrapTimer = undefined;
    }
    if (this.catalogTimer) {
      clearInterval(this.catalogTimer);
      this.catalogTimer = undefined;
    }
    if (this.pushReconcileTimer) {
      clearInterval(this.pushReconcileTimer);
      this.pushReconcileTimer = undefined;
    }
    this.backgroundStarted = false;
  }

  async onModuleDestroy(): Promise<void> {
    this.stopBackground();
  }

  async pauseForMaintenance(timeoutMs = 10_000): Promise<void> {
    this.maintenanceHold = true;
    stopAllConnectorLivePushes();
    try {
      await this.waitForQuiet(timeoutMs);
      this.resetLivePullState();
    } catch (error) {
      this.maintenanceHold = false;
      throw error;
    }
  }

  async pauseForStoreClear(): Promise<void> {
    this.maintenanceHold = true;
    this.state.focusSlot?.abort.abort();
    try {
      await this.drivers.installationLifecycle.change(async () => {
        const host = this.runtime.requireHost();
        const installations = await host.get("authority").listInstallations(this.runtime.orgId());
        const results = await Promise.allSettled(installations.map((installation) =>
          this.drivers.stopInstallation(installation, host, "clear")));
        const failure = results.find((result) => result.status === "rejected");
        if (failure?.status === "rejected") throw failure.reason;
      });
      await this.waitForQuiet();
      this.resetLivePullState();
    } catch (error) {
      this.maintenanceHold = false;
      throw wrapDriverError(error, "sync_failed");
    }
  }

  resumeAfterMaintenance(): void {
    this.maintenanceHold = false;
    if (this.backgroundStarted) {
      void this.startLivePushes();
    }
  }

  async startSyncRun(
    installationId: string,
    input: StartSyncRunInput = {},
  ): Promise<SyncRun> {
    return connectorSyncRun.startSyncRun(this.connectorState(), installationId, input);
  }

  async listSyncRuns(
    installationId?: string,
    limit?: number,
  ): Promise<SyncRun[]> {
    return connectorSyncRun.listSyncRuns(this.connectorState(), installationId, limit);
  }

  async getSyncRun(runId: string): Promise<SyncRun> {
    return connectorSyncRun.getSyncRun(this.connectorState(), runId);
  }

  async commandSyncRun(
    runId: string,
    command: "pause" | "resume" | "cancel",
  ): Promise<SyncRun> {
    return connectorSyncRun.commandSyncRun(this.connectorState(), runId, command);
  }

  async deleteSyncRun(runId: string): Promise<{ deleted: true }> {
    return connectorSyncRun.deleteSyncRun(this.connectorState(), runId);
  }

  async listQuarantines(
    installationId: string,
  ): Promise<IngestQuarantine[]> {
    return connectorSyncRun.listQuarantines(this.connectorState(), installationId);
  }

  async retryQuarantines(
    installationId: string,
    quarantineId?: string,
  ): Promise<SyncRun> {
    return connectorSyncRun.retryQuarantines(this.connectorState(), installationId, quarantineId);
  }

  async ingestWebhook(
    installationId: string,
    request: WebhookRequest,
  ): Promise<ConnectorWebhookView> {
    return connectorWebhook.ingestWebhook(this.connectorState(), installationId, request);
  }

  async ingestPush(
    installationId: string,
    body: unknown,
    auth: connectorPush.IngestAuth,
  ): Promise<PushIngestAck> {
    return connectorPush.ingestPush(this.connectorState(), installationId, body, auth);
  }

  async connectorLimits(
    installationId: string,
    auth: connectorPush.IngestAuth,
  ): Promise<connectorPush.ConnectorLimitsView> {
    return connectorPush.readLimits(this.connectorState(), installationId, auth);
  }

  async adjustConnectorLimits(
    installationId: string,
    body: unknown,
    auth: connectorPush.IngestAuth,
  ): Promise<connectorPush.ConnectorLimitsView> {
    return connectorPush.adjustLimits(this.connectorState(), installationId, body, auth);
  }

  async listPushWatermarks(
    installationId: string,
    auth: connectorPush.IngestAuth,
    query?: { stream_keys?: string[]; after?: string; limit?: number },
  ) {
    return connectorPush.listWatermarks(this.connectorState(), installationId, auth, query);
  }

  async summarizePushWatermarks(
    installationId: string,
    auth: connectorPush.IngestAuth,
  ) {
    return connectorPush.summarizeWatermarks(this.connectorState(), installationId, auth);
  }

  async reconcilePush(installationId: string) {
    return connectorPush.reconcilePush(this.connectorState(), installationId);
  }

  async ingestStats(
    installationId: string,
    auth: connectorPush.IngestAuth,
  ) {
    return connectorPush.ingestStats(this.connectorState(), installationId, auth);
  }

  /** Requires the personal key; an ingest token cannot mint another. */
  async issueIngestToken(
    installationId: string,
    personalKey: string | null,
  ): Promise<{ installation_id: string; token: string; header: string }> {
    const key = personalKey?.trim();
    if (!key) {
      throw new PersonalConnectorError(
        "not_configured",
        "Ingest tokens require a personal API key",
        409,
      );
    }
    const store = this.runtime.requireHost().get("authority");
    const installation = await this.requireInstallation(store, installationId);
    return {
      installation_id: installation.id,
      token: ingestTokenFor(key, installation.id),
      header: INGEST_TOKEN_HEADER,
    };
  }

  async allowsIngestTokenRequest(
    path: string,
    token: string,
    personalKey: string | null,
  ): Promise<boolean> {
    const installationId = ingestTokenInstallationId(path);
    if (!installationId || !ingestTokenMatches(personalKey, installationId, token)) {
      return false;
    }
    try {
      const installation = await this.runtime.requireHost().get("authority")
        .findInstallation(installationId);
      return installation?.org_id === this.runtime.orgId();
    } catch {
      return false;
    }
  }

  async listEgressQueue(
    installationId: string,
    input: { apiKey?: string; origin?: string } = {},
  ): Promise<{ commands: ReturnType<NonNullable<ChannelDriver["listEgressQueue"]>> }> {
    return connectorEgress.listEgressQueue(this.connectorState(), installationId, input);
  }

  async ackEgressQueue(
    installationId: string,
    commandId: string,
    input: { apiKey?: string; origin?: string } = {},
  ): Promise<{ acknowledged: boolean }> {
    return connectorEgress.ackEgressQueue(this.connectorState(), installationId, commandId, input);
  }

  async followThread(
    installationId: string,
    thread: ConversationThread,
  ): Promise<void> {
    return connectorLive.followThread(this.connectorState(), installationId, thread);
  }

  async hydrateOpenedThread(threadId: string): Promise<void> {
    return connectorLive.hydrateOpenedThread(this.connectorState(), threadId);
  }

  async kickInteractiveLive(threadId: string): Promise<void> {
    return connectorLive.kickInteractiveLive(this.connectorState(), threadId);
  }

  noteInteractiveFocus(threadId: string): void {
    return connectorLive.noteInteractiveFocus(this.connectorState(), threadId);
  }

  async drainMediaForThread(threadId: string, before?: string): Promise<void> {
    return connectorLive.drainMediaForThread(this.connectorState(), threadId, before);
  }

  async pullOlderForThread(
    threadId: string,
    anchor?: { before?: string; before_external_id?: string },
  ): Promise<{ history_pending: boolean }> {
    return connectorLive.pullOlderForThread(this.connectorState(), threadId, anchor);
  }

  async createConversation(
    input: {
      installation_id?: string;
      source?: string;
      text?: string;
      cwd?: string;
      client_request_id?: string;
      locale?: CopyLocale;
    } = {},
  ): Promise<CreatedConversationView> {
    return connectorConversation.createConversation(this.connectorState(), input);
  }

  async openCreatedThread(input: {
    installation_id?: string;
    source?: string;
    text?: string;
    cwd?: string;
  }): Promise<{
    thread: ConversationThread;
    installation: ConnectorInstallation;
    driver: ChannelDriver;
    create_with_task: boolean;
  }> {
    return connectorConversation.openCreatedThread(this.connectorState(), input);
  }

  async install(input: ConnectorInstallInput): Promise<EngineInstallationView> {
    const view = await this.changeInstallation(() =>
      connectorInstall.install(this.connectorState(), input, {
        deferActivation: true,
      }));
    try {
      await this.connectDeclaredInstallation(view.id);
      await this.executors?.ensureDeclaredExecutor(view.id);
      void this.connectorState().catchUp(view.id);
    } catch (error) {
      await connectorInstall.uninstall(this.connectorState(), view.id).catch(() => undefined);
      await this.executors?.removeConnectorExecutors(view.id).catch(() => undefined);
      throw wrapDriverError(error, "invalid_config");
    }
    return view;
  }

  async updateConfig(
    installationId: string,
    config: Record<string, unknown>,
  ): Promise<EngineInstallationView> {
    const view = await this.changeInstallation(() =>
      connectorInstall.updateConfig(
        this.connectorState(),
        installationId,
        config,
        (installation) => this.connectInstallation(installation),
      ));
    await this.executors?.ensureDeclaredExecutor(view.id);
    return view;
  }

  private async connectDeclaredInstallation(installationId: string): Promise<void> {
    const host = this.runtime.requireHost();
    const store = host.get("authority");
    const installation = await store.findInstallation(installationId);
    if (!installation || installation.org_id !== this.runtime.orgId()) return;
    const patch = await this.connectInstallation(installation);
    if (!patch || Object.keys(patch).length === 0) return;
    await store.updateInstallationConfig({
      id: installation.id,
      org_id: installation.org_id,
      config: { ...installation.config, ...patch },
      updated_at: new Date(
        Math.max(Date.now(), Date.parse(installation.updated_at) + 1),
      ).toISOString(),
    });
  }

  private async connectInstallation(
    installation: ConnectorInstallation,
  ): Promise<Record<string, JsonValue> | void> {
    const host = this.runtime.requireHost();
    const driver = this.drivers.get(installation.connector_type);
    if (!driver?.connectInstallation) return;
    const key = this.personalApiKey.expectedKey();
    const base = (
      process.env.REGENIC_PUBLIC_URL?.trim() ||
      `http://127.0.0.1:${process.env.REGENIC_DESKTOP_API_PORT?.trim() || "4370"}`
    ).replace(/\/$/, "");
    return driver.connectInstallation(
      installation,
      asConnectorHost(host),
      process.env,
      {
        ...(key
          ? {
              ingest: {
                url: `${base}/v1/me/connectors/${encodeURIComponent(installation.id)}/ingest`,
                header: INGEST_TOKEN_HEADER,
                token: ingestTokenFor(key, installation.id),
              } as const,
            }
          : {}),
      },
    );
  }

  async uninstall(installationId: string): Promise<{ id: string; removed: true }> {
    const removed = await this.changeInstallation(async () => {
      await removeOpenAIAccount(this.runtime.requireHost().get("authority"), this.runtime.orgId(), installationId);
      return connectorInstall.uninstall(this.connectorState(), installationId);
    });
    await this.executors?.removeConnectorExecutors(installationId).catch((error: unknown) => {
      console.error("connector executor cleanup failed", {
        installation_id: installationId,
        error,
      });
    });
    return removed;
  }

  async setStatus(
    installationId: string,
    status: "enabled" | "disabled",
  ): Promise<EngineInstallationView> {
    if (status === "enabled") {
      const host = this.runtime.requireHost();
      const store = host.get("authority");
      const current = await this.requireInstallation(store, installationId);
      const previousConfig = { ...current.config };
      let patched = false;
      try {
        const candidate = { ...current, status: "enabled" as const };
        const patch = await this.connectInstallation(candidate);
        if (patch && Object.keys(patch).length > 0) {
          const saved = await store.updateInstallationConfig({
            id: current.id,
            org_id: current.org_id,
            config: { ...previousConfig, ...patch },
            updated_at: new Date(
              Math.max(Date.now(), Date.parse(current.updated_at) + 1),
            ).toISOString(),
          });
          if (!saved) {
            throw new PersonalConnectorError(
              "not_found",
              "Connector installation not found",
              404,
            );
          }
          patched = true;
        }
        const view = await this.changeInstallation(() =>
          connectorInstall.setStatus(this.connectorState(), installationId, status));
        await this.executors?.setConnectorExecutorsStatus(installationId, status);
        await this.executors?.ensureDeclaredExecutor(installationId);
        return view;
      } catch (error) {
        if (patched) {
          const latest = await store.findInstallation(current.id);
          if (
            latest
            && latest.org_id === current.org_id
            && latest.status !== "enabled"
          ) {
            await store.updateInstallationConfig({
              id: current.id,
              org_id: current.org_id,
              config: previousConfig,
              updated_at: new Date(
                Math.max(Date.now(), Date.parse(latest.updated_at) + 1),
              ).toISOString(),
            }).catch(() => undefined);
          }
        }
        throw wrapDriverError(error, "invalid_config");
      }
    }
    const view = await this.changeInstallation(() =>
      connectorInstall.setStatus(this.connectorState(), installationId, status));
    await this.executors?.setConnectorExecutorsStatus(installationId, status);
    return view;
  }

  private changeInstallation<T>(work: () => Promise<T>): Promise<T> {
    return this.drivers.installationLifecycle.change(async () => {
      if (this.maintenanceHold) throw storeBusyError();
      try {
        this.drivers.installationLifecycle.setHost(asConnectorHost(this.runtime.requireHost()));
        return await work();
      } catch (error) {
        throw wrapDriverError(error, "sync_failed");
      }
    });
  }

  async credentialStatus(installationId: string): Promise<Record<string, boolean>> {
    return connectorInstall.credentialStatus(this.connectorState(), installationId);
  }

  async revealPairingCode(
    installationId: string,
  ): Promise<{ pairing_code: string }> {
    try {
      return await connectorInstall.revealPairingCode(this.connectorState(), installationId);
    } catch (error) {
      throw wrapDriverError(error, "sync_failed");
    }
  }

  private async waitForQuiet(timeoutMs = 10_000): Promise<void> {
    const started = Date.now();
    while (
      this.steadyTicking ||
      this.bootstrapTicking ||
      this.catalogTicking ||
      this.pushReconcileTicking ||
      this.planeGate.size > 0 ||
      this.state.focusSlot != null
    ) {
      if (Date.now() - started > timeoutMs) {
        throw storeBusyError();
      }
      await delay(50);
    }
  }

  private resetLivePullState(): void {
    const interval = pullStatus.interval_ms;
    if (this.state.focusSlot) {
      this.state.focusSlot.abort.abort();
      this.state.focusSlot = null;
    }
    this.streamIdleUntil.clear();
    this.state.streamCatchingUp.clear();
    this.streamSeeded.clear();
    this.state.streamMeta.clear();
    this.streamErrors.clear();
    this.state.streamPulling.clear();
    this.state.streamPullingHistory.clear();
    this.state.streamPullingMedia.clear();
    this.state.hydrateCooldown.clear();
    this.state.liveKickCooldown.clear();
    resetPullStatus();
    pullStatus.interval_ms = interval;
  }

  private async tick(): Promise<void> {
    if (
      this.maintenanceHold ||
      this.steadyTicking ||
      this.bootstrapTicking ||
      this.catalogTicking ||
      this.pushReconcileTicking ||
      !this.runtime.isReady()
    ) {
      return;
    }
    if (
      !backgroundSyncReleased() ||
      this.kernelRuntime.shouldDeferBackgroundSync()
    ) {
      return;
    }
    this.steadyTicking = true;
    if (this.maintenanceHold) {
      this.steadyTicking = false;
      return;
    }
    try {
      const store = this.runtime.requireHost().get("authority");
      const now = new Date();
      await store.releaseFinishedExecutorPolls({
        now: now.toISOString(),
        parked_before: new Date(
          now.getTime() + 30 * 24 * 60 * 60 * 1000,
        ).toISOString(),
        next_due_at: new Date(
          now.getTime() + FINISHED_EXECUTOR_POLL_IDLE_MS,
        ).toISOString(),
      });
      await runDueWorkPlane(this.connectorState(), store, {
        plane: "steady",
        lanes: [...steadySyncClaimLanes()],
        allowHistory: false,
      });
      pullStatus.last_tick_at = new Date().toISOString();
    } catch (error) {
      await applyPullOutcome([error]);
    } finally {
      this.steadyTicking = false;
    }
  }

  private async bootstrapTick(): Promise<void> {
    if (
      this.maintenanceHold ||
      this.bootstrapTicking ||
      this.steadyTicking ||
      this.catalogTicking ||
      this.pushReconcileTicking ||
      !this.runtime.isReady()
    ) {
      return;
    }
    if (
      !shouldRunHistoryTick({
        backgroundReleased: backgroundSyncReleased(),
        deferHistory: this.kernelRuntime.shouldDeferHistorySync(),
        throttleHistory: this.kernelRuntime.pressureView().throttle_history,
      })
    ) {
      return;
    }
    this.bootstrapTicking = true;
    try {
      const store = this.runtime.requireHost().get("authority");
      await runDueWorkPlane(this.connectorState(), store, {
        plane: "bootstrap",
        lanes: [...historySyncClaimLanes()],
        allowHistory: true,
      });
    } catch (error) {
      await applyPullOutcome([error]);
    } finally {
      this.bootstrapTicking = false;
    }
  }

  /** Directory census only — never shares a tick with live/history/media. */
  private async catalogTick(): Promise<void> {
    if (
      this.maintenanceHold ||
      this.catalogTicking ||
      this.steadyTicking ||
      this.bootstrapTicking ||
      this.pushReconcileTicking ||
      !this.runtime.isReady()
    ) {
      return;
    }
    if (
      !backgroundSyncReleased() ||
      this.kernelRuntime.shouldDeferHistorySync()
    ) {
      return;
    }
    this.catalogTicking = true;
    try {
      await this.startLivePushes();
      await runCatalogTick(this.connectorState());
    } catch (error) {
      await applyPullOutcome([error]);
    } finally {
      this.catalogTicking = false;
    }
  }

  /** Low-frequency push gap recovery; never shares a tick with live/history/media. */
  private async pushReconcileTick(): Promise<void> {
    if (
      this.maintenanceHold ||
      this.pushReconcileTicking ||
      this.steadyTicking ||
      this.bootstrapTicking ||
      this.catalogTicking ||
      !this.runtime.isReady()
    ) {
      return;
    }
    if (!backgroundSyncReleased()) {
      return;
    }
    this.pushReconcileTicking = true;
    try {
      await connectorPush.runPushReconcileTick(this.connectorState());
    } catch (error) {
      await applyPullOutcome([error]);
    } finally {
      this.pushReconcileTicking = false;
    }
  }

  async allowsBrowserLiveRequest(path: string, apiKey: string): Promise<boolean> {
    try {
      const host = this.runtime.requireHost();
      const store = host.get("authority");
      if (path === "/v1/me/engine") {
        const installations = await store.listInstallations(this.runtime.orgId());
        for (const installation of installations) {
          if (!connectorTrafficAllowed(installation)) {
            continue;
          }
          const driver = this.drivers.get(installation.connector_type);
          if (
            !driver?.authorizeLiveAccess ||
            !driver.capabilities(installation).browser_live
          ) {
            continue;
          }
          try {
            await driver.authorizeLiveAccess(installation, {
              apiKey,
              origin: "extension",
              env: process.env,
              secrets: asConnectorHost(host).secrets,
            });
            return true;
          } catch {
            continue;
          }
        }
        return false;
      }
      const match = /^\/v1\/me\/connectors\/([^/]+)\/(webhook|egress(?:\/[^/]+\/ack)?)$/.exec(path);
      if (!match) {
        return false;
      }
      const installation = await store.findInstallation(decodeURIComponent(match[1]));
      if (
        !installation ||
        installation.org_id !== this.runtime.orgId() ||
        !connectorTrafficAllowed(installation)
      ) {
        return false;
      }
      const driver = this.drivers.get(installation.connector_type);
      if (
        !driver?.authorizeLiveAccess ||
        !driver.capabilities(installation).browser_live
      ) {
        return false;
      }
      await driver.authorizeLiveAccess(installation, {
        apiKey,
        origin: "extension",
        env: process.env,
        secrets: asConnectorHost(host).secrets,
      });
      return true;
    } catch {
      return false;
    }
  }

  async releaseStream(
    installationId: string,
    streamKey: string,
  ): Promise<{ released: boolean }> {
    const trimmed = streamKey.trim();
    if (!trimmed) {
      throw new PersonalConnectorError("invalid_config", "Stream key is required", 400);
    }
    const host = this.runtime.requireHost();
    const store = host.get("authority");
    await this.requireInstallation(store, installationId);
    await this.ensureReleasedLoaded();
    const connectorHost = asConnectorHost(host);
    const registry = connectorHost.get("connectors");
    const raw = trimmed.startsWith(`${installationId}:`)
      ? trimmed.slice(installationId.length + 1)
      : trimmed;
    const mounted = registry.getStream(installationId, raw);
    const catalog = await store.getSyncCatalog(installationId);
    const member = catalog.members.find((item) => item.stream_key === raw);
    const threadId = mounted?.thread_id ?? member?.thread_id ?? null;
    this.releasedStreams.set(this.releasedKey(installationId, raw), {
      installationId,
      streamKey: raw,
      threadId,
    });
    await this.persistReleased();
    const removed = registry.unregister(installationId, raw);
    connectorHost.get("egress").unregister(installationId, raw);
    await this.reinforceReleasedStreams(installationId);
    return { released: removed };
  }

  private releasedKey(installationId: string, streamKey: string): string {
    return `${installationId}\0${streamKey}`;
  }

  private streamIsReleased(installationId: string, streamKey: string): boolean {
    const prefix = `${installationId}:`;
    const raw = streamKey.startsWith(prefix)
      ? streamKey.slice(prefix.length)
      : streamKey;
    return this.releasedStreams.has(this.releasedKey(installationId, raw));
  }

  private paceIsReleased(paceKey: string): boolean {
    for (const item of this.releasedStreams.values()) {
      if (
        paceKey === item.streamKey ||
        paceKey === `${item.installationId}:${item.streamKey}`
      ) {
        return true;
      }
    }
    return false;
  }

  private async ensureReleasedLoaded(): Promise<void> {
    if (this.releasedLoaded || !this.runtime.isReady?.()) {
      return;
    }
    this.releasedLoaded = true;
    const raw = await this.runtime.requireHost().get("authority").getUiPref(
      this.runtime.orgId(),
      RELEASED_STREAMS_PREF,
    );
    if (!raw) {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!Array.isArray(parsed)) {
      return;
    }
    for (const item of parsed) {
      if (!item || typeof item !== "object") {
        continue;
      }
      const installationId = "installationId" in item ? item.installationId : null;
      const streamKey = "streamKey" in item ? item.streamKey : null;
      const threadId = "threadId" in item ? item.threadId : null;
      if (typeof installationId !== "string" || typeof streamKey !== "string" || !installationId || !streamKey) {
        continue;
      }
      this.releasedStreams.set(this.releasedKey(installationId, streamKey), {
        installationId,
        streamKey,
        threadId: typeof threadId === "string" && threadId ? threadId : null,
      });
    }
  }

  private async persistReleased(): Promise<void> {
    if (!this.runtime.isReady()) {
      return;
    }
    await this.runtime.requireHost().get("authority").putUiPref(
      this.runtime.orgId(),
      RELEASED_STREAMS_PREF,
      JSON.stringify([...this.releasedStreams.values()]),
      new Date().toISOString(),
    );
  }

  private async reinforceReleasedStreams(installationId: string): Promise<void> {
    await this.ensureReleasedLoaded();
    const held = [...this.releasedStreams.values()].filter(
      (item) => item.installationId === installationId,
    );
    if (held.length === 0 || !this.runtime.isReady()) {
      return;
    }
    const host = this.runtime.requireHost();
    const connectorHost = asConnectorHost(host);
    const registry = connectorHost.get("connectors");
    const egress = connectorHost.get("egress");
    const store = host.get("authority");
    const now = new Date().toISOString();
    for (const item of held) {
      registry.unregister(installationId, item.streamKey);
      egress.unregister(installationId, item.streamKey);
      this.streamErrors.delete(`${installationId}:${item.streamKey}`);
      await store.releaseSyncStream({
        installation_id: installationId,
        stream_key: item.streamKey,
        now,
      });
    }
    this.pruneStreamPace(installationId, registry.listStreams(installationId));
    this.publishStreams();
  }

  private async resumeReleasedStream(
    installationId: string,
    threadId: string,
  ): Promise<void> {
    await this.ensureReleasedLoaded();
    const id = threadId.trim();
    if (!id) {
      return;
    }
    let changed = false;
    for (const [key, item] of this.releasedStreams) {
      if (item.installationId === installationId && item.threadId === id) {
        this.releasedStreams.delete(key);
        changed = true;
      }
    }
    if (changed) {
      await this.persistReleased();
    }
  }

  private installSecrets() {
    return asConnectorHost(this.runtime.requireHost()).secrets;
  }

  private async requireInstallation(
    store: ConnectorRuntimeStore,
    installationId: string,
  ): Promise<ConnectorInstallation> {
    const installation = await store.findInstallation(installationId);
    if (!installation || installation.org_id !== this.runtime.orgId()) {
      throw new PersonalConnectorError(
        "not_found",
        "Connector installation not found",
        404,
      );
    }
    return installation;
  }

  private pruneStreamPace(
    installationId: string,
    streams: ConnectorStream[],
  ): void {
    const live = new Set(
      streams.map((stream) => streamPaceKey(installationId, stream.stream_key)),
    );
    const prefix = `${installationId}:`;
    for (const key of [
      ...this.streamIdleUntil.keys(),
      ...this.state.streamCatchingUp,
      ...this.streamSeeded,
      ...this.state.streamMeta.keys(),
      ...this.streamErrors.keys(),
      ...this.state.streamPulling,
      ...this.state.streamPullingHistory,
      ...this.state.streamPullingMedia,
    ]) {
      if (key.startsWith(prefix) && !live.has(key)) {
        this.streamIdleUntil.delete(key);
        this.state.streamCatchingUp.delete(key);
        this.streamSeeded.delete(key);
        this.state.streamMeta.delete(key);
        this.streamErrors.delete(key);
        this.state.streamPulling.delete(key);
        this.state.streamPullingHistory.delete(key);
        this.state.streamPullingMedia.delete(key);
      }
    }
  }

  private rememberStreamMeta(key: string, stream: ConnectorStream): void {
    this.state.streamMeta.set(key, {
      thread_id: stream.thread_id ?? null,
      label: stream.label ?? null,
    });
  }

  private publishStreams(): void {
    const preferred = preferredThreadId();
    const keys = new Set([
      ...this.state.streamCatchingUp,
      ...this.state.streamPulling,
      ...this.streamErrors.keys(),
    ]);
    if (preferred) {
      for (const [key, meta] of this.state.streamMeta) {
        if (meta.thread_id === preferred) {
          keys.add(key);
        }
      }
    }
    const streams: PullStreamStatus[] = [...keys].map((key) => {
      const meta = this.state.streamMeta.get(key);
      const error = this.streamErrors.get(key) ?? null;
      const phase = this.state.streamPulling.has(key)
        ? "pulling"
        : error
          ? "error"
          : this.state.streamCatchingUp.has(key)
            ? "catching_up"
            : "idle";
      return {
        stream_key: key,
        thread_id: meta?.thread_id ?? null,
        label: this.streamDisplayLabel(meta?.thread_id ?? null, meta?.label ?? null),
        phase,
        work: this.state.streamPulling.has(key)
          ? this.state.streamPullingHistory.has(key)
            ? "history"
            : this.state.streamPullingMedia.has(key)
              ? "media"
              : "live"
          : null,
        last_error: error,
      };
    });
    publishPullStreams(streams);
  }

  private streamDisplayLabel(
    threadId: string | null,
    label: string | null,
  ): string | null {
    if (label && !opaqueChatLabel(label, threadId)) {
      return label;
    }
    return null;
  }

  private rememberStreamPace(input: {
    key: string;
    pages: ConnectorPollRunResult[];
    pagesBudget: number;
    idleMs?: number;
    error?: unknown;
  }): void {
    if (this.paceIsReleased(input.key)) {
      this.streamErrors.delete(input.key);
      this.state.streamCatchingUp.delete(input.key);
      this.state.streamPulling.delete(input.key);
      this.state.streamPullingHistory.delete(input.key);
      this.state.streamPullingMedia.delete(input.key);
      return;
    }
    if (input.error && isReadinessGap(input.error)) {
      this.streamErrors.delete(input.key);
      this.state.streamCatchingUp.delete(input.key);
      this.state.streamPulling.delete(input.key);
      this.state.streamPullingHistory.delete(input.key);
      this.state.streamPullingMedia.delete(input.key);
      this.streamIdleUntil.set(input.key, Date.now() + READINESS_GAP_PARK_MS);
      return;
    }
    const softMiss = input.error != null && isSyncSoftMiss(input.error);
    const blobContention = isBlobReservationConflict(input.error);
    if (input.error && !softMiss) {
      this.streamErrors.set(input.key, errorMessage(input.error));
    } else {
      // Success or poll contention: never sticky-alert a soft miss.
      this.streamErrors.delete(input.key);
    }
    if (input.pages.length === 0 && !input.error) {
      return;
    }
    this.streamSeeded.add(input.key);
    // A shared message body stays in catch-up and retries in about a second.
    // Deadline misses still back off instead of leaving a sticky chip.
    if (softMiss && !blobContention && input.pages.length === 0) {
      // Empty deadline: back off instead of sticky catch-up + error banner.
      this.state.streamCatchingUp.delete(input.key);
      if (input.idleMs !== undefined) {
        this.streamIdleUntil.set(input.key, Date.now() + input.idleMs);
      } else {
        this.streamIdleUntil.delete(input.key);
      }
      return;
    }
    const summary = summarizeRuns(input.pages);
    if (
      shouldKeepCatchingUp({
        pages: input.pages,
        pagesBudget: input.pagesBudget,
        acceptedCount: summary.accepted_count,
        quarantinedCount: summary.quarantined_count,
        error: softMiss && !blobContention ? undefined : input.error,
      })
    ) {
      this.state.streamCatchingUp.add(input.key);
      this.streamIdleUntil.delete(input.key);
      return;
    }
    this.state.streamCatchingUp.delete(input.key);
    if (input.idleMs !== undefined) {
      this.streamIdleUntil.set(input.key, Date.now() + input.idleMs);
      return;
    }
    this.streamIdleUntil.delete(input.key);
  }

  private isThreadStreamBusy(threadId: string): boolean {
    for (const [key, meta] of this.state.streamMeta) {
      if (meta.thread_id !== threadId) {
        continue;
      }
      const split = key.indexOf(":");
      const installationId = split < 0 ? "" : key.slice(0, split);
      const streamKey = split < 0 ? key : key.slice(split + 1);
      if (this.state.streamPulling.has(key) || this.planeGate.busy(installationId, streamKey)) {
        return true;
      }
    }
    return false;
  }

  private exclusiveStream<T>(
    installationId: string,
    streamKey: string,
    work: () => Promise<T>,
    options?: { skipIfBusy?: boolean; plane?: SyncPlane },
  ): Promise<T | undefined> {
    const guarded = async () => {
      if (!this.drivers.list().some((driver) => driver.stopInstallation)) return work();
      const store = this.runtime.requireHost().get("authority");
      const installation = await this.requireInstallation(store, installationId);
      return this.drivers.runInstallation(installation, work);
    };
    return this.planeGate.run(
      options?.plane ?? "open",
      installationId,
      streamKey,
      guarded,
      { skipIfBusy: options?.skipIfBusy },
    );
  }

  private async reconcileCatchingUp(
    store: ConnectorRuntimeStore,
    installationId: string,
    streams: readonly ConnectorStream[],
  ): Promise<void> {
    const states = await store.listSyncPhaseHeads(installationId);
    const byKey = new Map(
      states.map((state) => [state.stream_key, state] as const),
    );
    const mounted = new Set(streams.map((stream) => stream.stream_key));
    const prefix = `${installationId}:`;
    for (const key of [...this.state.streamCatchingUp]) {
      if (!key.startsWith(prefix)) {
        continue;
      }
      if (this.state.streamPulling.has(key) || this.state.streamPullingHistory.has(key)) {
        continue;
      }
      const streamKey = key.slice(prefix.length);
      if (!mounted.has(streamKey)) {
        this.state.streamCatchingUp.delete(key);
        continue;
      }
      const state = byKey.get(streamKey);
      if (!state || state.phase === "unseeded" || state.phase === "history") {
        continue;
      }
      // Coverage already moved this stream to live/steady; drop the sticky
      // "还剩 N" chip instead of waiting for another empty tip poll.
      this.state.streamCatchingUp.delete(key);
    }
  }

  private async persistPickedChatNames(
    store: ConnectorRuntimeStore,
    installation: ConnectorInstallation,
    streams: ConnectorStream[],
  ): Promise<void> {
    const field = this.drivers
      .get(installation.connector_type)
      ?.installCatalog?.({ env: process.env })
      ?.fields?.find((item) => item.option_labels_key);
    const names = nextPickedChatNames(installation.config, streams, field);
    if (!names || !field?.option_labels_key) {
      return;
    }
    await store.updateInstallationConfig({
      id: installation.id,
      org_id: installation.org_id,
      config: {
        ...installation.config,
        [field.option_labels_key]: names,
      },
      updated_at: new Date().toISOString(),
    });
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Connector pull failed";
}

function opaqueChatLabel(label: string, threadId: string | null): boolean {
  const trimmed = label.trim();
  if (/^oc_[0-9a-f]+$/i.test(trimmed)) {
    return true;
  }
  const key = threadId?.includes(":")
    ? threadId.slice(threadId.lastIndexOf(":") + 1)
    : threadId;
  return Boolean(key && trimmed === key);
}
