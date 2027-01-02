import { randomUUID } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import {
  accountBinding,
  ChannelDriverRegistry,
  asConnectorHost,
  DEFAULT_COPY_LOCALE,
  resolveExecutorCatalog,
  projectExecutorCapabilities,
  type CopyLocale,
  type PublicExecutorCapabilities,
  EXECUTOR_DEFAULTS_SEEDED_PREF,
  LocalExecutorPluginRegistry,
  createHttpTaskExecutor,
  createLocalConnectorExecutor,
  executorLocaleTables,
  httpExecutorCatalog,
  createSessionTaskExecutor,
  defaultLocalExecutorInstallation,
  executorConfigText,
  isExecutorKind,
  isExecutorInstallStatus,
  normalizeExecutorInstallConfig,
  resolveCopyText,
  unpinnedExecutorSource,
  type ConnectorInstallation,
  type ExecutorCatalogEntry,
  type ExecutorInstallation,
  type TaskExecutor,
  type ExecutorInstallStatus,
  type ExecutorKind,
  type JsonValue,
} from "@regenic/domain";
import { PersonalWorkChannel } from "./personal-work-channel";
import { EXECUTOR_INSTALL_DOCS, type CatalogDocRef } from "./install-docs";
import { PersonalConnectorError } from "./personal-errors";
import { toInstallationView } from "./personal-connector-view";
import { PersonalRuntimeService } from "./personal-runtime.service";
import {
  WORKSPACE_ROOT_PREF,
  configuredWorkspaceRoot,
  worktreeIsolationReady,
} from "./personal-worktree";

export interface ExecutorInput {
  kind?: string;
  name?: string;
  config?: Record<string, unknown>;
}

export interface EngineExecutorView {
  id: string;
  kind: ExecutorKind;
  name: string;
  status: ExecutorInstallStatus;
  label: string;
  detail: string | null;
  /** The agent can look up chat context itself; otherwise the chat is sent with the task. */
  context_self_serve?: boolean;
  connector_id?: string;
  /** The connector installation that runs this agent's work, pinned or picked automatically. */
  runs_on?: string;
  capabilities: PublicExecutorCapabilities;
  base_url?: string;
  auth_env?: string;
}

export interface ExecutorKindField {
  key: string;
  label: string;
  required: boolean;
  placeholder?: string;
  hint?: string;
  options?: Array<{ value: string; label: string }>;
}

export interface ExecutorKindCatalogItem {
  kind: ExecutorKind;
  title: string;
  description: string;
  credential_hint: string;
  installed: boolean;
  instance_count: number;
  setup_ready: boolean;
  fields: ExecutorKindField[];
  docs: CatalogDocRef[];
}

@Injectable()
export class PersonalExecutorService {
  private mounting: Promise<void> | null = null;
  private mountedStamp = "";

  constructor(
    @Inject(PersonalRuntimeService)
    private readonly runtime: PersonalRuntimeService,
    @Inject(ChannelDriverRegistry)
    private readonly drivers: ChannelDriverRegistry,
    @Inject(LocalExecutorPluginRegistry)
    private readonly localPlugins: LocalExecutorPluginRegistry,
  ) {}

  async ensureMounted(): Promise<void> {
    for (;;) {
      if (!this.runtime.isReady()) {
        return;
      }
      const inflight = this.mounting;
      if (inflight) {
        await inflight.catch(() => undefined);
        continue;
      }
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      this.mounting = gate;
      let stamp = "";
      let done = false;
      try {
        stamp = await this.mountStamp();
        if (!this.runtime.isReady() || stamp === this.mountedStamp) {
          done = true;
        } else {
          const applied = await this.remount();
          if (!applied) {
            done = true;
          } else {
            const latest = await this.mountStamp();
            if (latest === stamp) {
              this.mountedStamp = stamp;
              done = true;
            }
          }
        }
      } finally {
        this.mounting = null;
        release();
      }
      if (done) {
        return;
      }
    }
  }

  async listCatalog(locale: CopyLocale = DEFAULT_COPY_LOCALE): Promise<ExecutorCatalogEntry[]> {
    if (!this.runtime.isReady()) {
      return [];
    }
    await this.ensureMounted();
    if (!this.runtime.isReady()) {
      return [];
    }
    const host = this.runtime.requireHost();
    const orgId = this.runtime.orgId();
    const authority = host.get("authority");
    const [rows, installations, isolationReady] = await Promise.all([
      authority.listExecutorInstallations(orgId),
      authority.listInstallations(orgId),
      this.isolationReady(authority, orgId),
    ]);
    const entries: ExecutorCatalogEntry[] = [];
    for (const row of rows) {
      if (row.status !== "enabled") {
        continue;
      }
      const projected = this.catalogExecutor(row, installations);
      const live = host.get("executors").get(row.id);
      const executor = live ?? projected;
      if (!executor) {
        continue;
      }
      const entry = resolveExecutorCatalog(
        executor.catalog(),
        executor.locales?.() ?? [],
        locale,
      );
      const installDescription = projected
        ? literalCatalogDescription(projected)
        : undefined;
      entries.push({
        ...entry,
        ...(installDescription ? { description: installDescription } : {}),
        capabilities: this.projectedCapabilities(row, installations, executor, isolationReady),
      });
    }
    return entries;
  }

  async listViews(
    locale: CopyLocale = DEFAULT_COPY_LOCALE,
  ): Promise<EngineExecutorView[]> {
    await this.ensureMounted();
    const orgId = this.runtime.orgId();
    const host = this.runtime.requireHost();
    const [rows, connectors, isolationReady] = await Promise.all([
      host.get("authority").listExecutorInstallations(orgId),
      host.get("authority").listInstallations(orgId),
      this.isolationReady(host.get("authority"), orgId),
    ]);
    const views = rows
      .filter((row) => this.installationVisible(row, connectors))
      .map((row) => this.toView(row, connectors, locale, isolationReady));
    const executors = host.get("executors");
    const channel = new PersonalWorkChannel(this.runtime, this.drivers);
    await Promise.all(views.map(async (view) => {
      const executor = view.kind === "local_connector" ? executors.get(view.id) : undefined;
      view.context_self_serve = executor?.contextSelfServe
        ? await executor.contextSelfServe(channel.contextFor(executor)).catch(() => false)
        : false;
    }));
    return views;
  }

  kindCatalog(
    installations: EngineExecutorView[],
    connectorOptions: Array<{ value: string; label: string }>,
  ): ExecutorKindCatalogItem[] {
    return [
      {
        kind: "local_connector",
        title: "Local connector",
        description:
          "Bind a local connector that can create sessions or execute tasks.",
        credential_hint: "Uses the connector's credentials",
        installed: installations.some((item) => item.kind === "local_connector"),
        instance_count: installations.filter((item) => item.kind === "local_connector")
          .length,
        setup_ready: connectorOptions.length > 0,
        fields: [
          {
            key: "name",
            label: "Name",
            required: false,
            placeholder: "Local agent",
          },
          {
            key: "installation_id",
            label: "Connector",
            required: true,
            options: connectorOptions,
          },
        ],
        docs: EXECUTOR_INSTALL_DOCS,
      },
      {
        kind: "http",
        title: "HTTP API",
        description:
          "Call an external executor. POST /v1/runs, GET /v1/runs/:id, POST /v1/runs/:id/input, POST /v1/runs/:id/resume.",
        credential_hint: "Bearer token from an environment variable",
        installed: installations.some((item) => item.kind === "http"),
        instance_count: installations.filter((item) => item.kind === "http").length,
        setup_ready: true,
        fields: [
          {
            key: "name",
            label: "Name",
            required: false,
            placeholder: "Remote agent",
          },
          {
            key: "base_url",
            label: "Base URL",
            required: true,
            placeholder: "https://agent.example/executor",
          },
          {
            key: "auth_env",
            label: "Token environment variable",
            required: false,
            hint: "Name of the env var that holds the Bearer token. The form does not accept the token.",
            placeholder: "REGENIC_EXECUTOR_TOKEN",
          },
        ],
        docs: EXECUTOR_INSTALL_DOCS,
      },
    ];
  }

  /** Offer a fixed executor only for Agent installations currently covered by a floating alias. */
  async unpinnedAgents(catalog: ExecutorCatalogEntry[]) {
    const store = this.runtime.requireHost().get("authority");
    const org = this.runtime.orgId();
    const [rows, installations] = await Promise.all([
      store.listExecutorInstallations(org), store.listInstallations(org),
    ]);
    const covered = this.unpinnedCoveredInstallationIds(rows, installations);
    return installations.flatMap(row => {
      if (!covered.has(row.id) || catalog.some(e => e.installation_id === row.id)) return [];
      const binding = this.localBinding(row);
      if (!binding || !connectorIsAgent(binding.driver.capabilities(row))) return [];
      return [{ installation_id: row.id, source: binding.driver.source, label: this.agentName(row, installations) }];
    });
  }

  async creatableConnectorOptions(
    locale: CopyLocale = DEFAULT_COPY_LOCALE,
  ): Promise<Array<{ value: string; label: string }>> {
    if (!this.runtime.isReady()) {
      return [];
    }
    const installations = await this.runtime
      .requireHost()
      .get("authority")
      .listInstallations(this.runtime.orgId());
    return installations.flatMap((installation) => {
      if (installation.status !== "enabled" || !this.localBinding(installation)) {
        return [];
      }
      const view = toInstallationView(installation, null, this.drivers, locale);
      return [{ value: installation.id, label: view.label }];
    });
  }

  async ensureDeclaredExecutor(installationId: string): Promise<void> {
    if (!this.runtime.isReady()) {
      return;
    }
    const installation = await this.runtime
      .requireHost()
      .get("authority")
      .findInstallation(installationId);
    if (!installation || installation.org_id !== this.runtime.orgId()) {
      return;
    }
    const driver = this.drivers.get(installation.connector_type);
    const catalog = driver?.installCatalog?.({ env: process.env });
    if (!driver || !catalog?.bind_executor) {
      return;
    }
    const capabilities = driver.capabilities(installation);
    if (
      capabilities.execute !== true ||
      !this.localBinding(installation)
    ) {
      if (installation.status === "enabled" && capabilities.execute !== true) {
        await this.removeConnectorExecutors(installationId);
      }
      return;
    }
    if (installation.status !== "enabled") {
      return;
    }
    const rows = await this.runtime
      .requireHost()
      .get("authority")
      .listExecutorInstallations(this.runtime.orgId());
    const pinned = rows.some(
      (row) =>
        row.kind === "local_connector" &&
        executorConfigText(row.config, "installation_id") === installationId,
    );
    if (pinned) {
      await this.ensureMounted();
      return;
    }
    const installations = await this.runtime
      .requireHost()
      .get("authority")
      .listInstallations(this.runtime.orgId());
    const name = this.agentName(installation, installations);
    await this.install({
      kind: "local_connector",
      name,
      config: { installation_id: installationId },
    });
  }

  async setConnectorExecutorsStatus(
    installationId: string,
    status: "enabled" | "disabled",
  ): Promise<void> {
    const authority = this.runtime.requireHost().get("authority");
    const rows = await authority.listExecutorInstallations(this.runtime.orgId());
    for (const row of rows) {
      if (
        row.kind === "local_connector" &&
        executorConfigText(row.config, "installation_id") === installationId &&
        row.status !== status
      ) {
        await authority.putExecutorInstallation({
          ...row,
          status,
          updated_at: new Date().toISOString(),
        });
      }
    }
    await this.ensureMounted();
  }

  async removeConnectorExecutors(installationId: string): Promise<void> {
    const authority = this.runtime.requireHost().get("authority");
    const rows = await authority.listExecutorInstallations(this.runtime.orgId());
    for (const row of rows) {
      if (
        row.kind === "local_connector" &&
        executorConfigText(row.config, "installation_id") === installationId
      ) {
        await authority.deleteExecutorInstallation(this.runtime.orgId(), row.id);
      }
    }
    await this.ensureMounted();
  }

  async install(input: ExecutorInput): Promise<EngineExecutorView> {
    const kind = input.kind?.trim();
    if (!isExecutorKind(kind)) {
      throw new PersonalConnectorError(
        "invalid_config",
        "kind must be local_connector or http",
        400,
      );
    }
    const now = new Date().toISOString();
    const config = await this.validatedConfig(kind, input.config, {
      requirePin: true,
    });
    const installation: ExecutorInstallation = {
      id: randomUUID(),
      org_id: this.runtime.orgId(),
      kind,
      name: this.resolveName(kind, input.name, config),
      status: "enabled",
      config,
      created_at: now,
      updated_at: now,
    };
    await this.runtime
      .requireHost()
      .get("authority")
      .putExecutorInstallation(installation);
    await this.ensureMounted();
    return this.viewOf(installation);
  }

  async update(id: string, input: ExecutorInput): Promise<EngineExecutorView> {
    const existing = await this.requireInstallation(id);
    const now = new Date().toISOString();
    const config =
      input.config !== undefined
        ? await this.validatedConfig(existing.kind, input.config, {
            requirePin: Boolean(executorConfigText(existing.config, "installation_id")),
          })
        : existing.config;
    if (existing.kind === "local_connector") {
      const before = executorConfigText(existing.config, "installation_id");
      const after = executorConfigText(config, "installation_id");
      if (before && before !== after) {
        const store = this.runtime.requireHost().get("authority");
        for (const id of [before, after]) {
          if (!id) continue;
          const row = await store.findInstallation(id);
          const driver = row && this.drivers.get(row.connector_type);
          if (!row || row.org_id !== this.runtime.orgId() || !driver || accountBinding(driver, row) !== null) {
            throw new PersonalConnectorError("invalid_config", "Changing accounts requires a new executor", 400);
          }
        }
      }
    }
    const updated: ExecutorInstallation = {
      ...existing,
      name: this.resolveName(
        existing.kind,
        input.name ?? existing.name,
        config,
      ),
      config,
      updated_at: now,
    };
    await this.runtime
      .requireHost()
      .get("authority")
      .putExecutorInstallation(updated);
    await this.ensureMounted();
    return this.viewOf(updated);
  }

  async setStatus(
    id: string,
    status: ExecutorInstallStatus,
  ): Promise<EngineExecutorView> {
    if (!isExecutorInstallStatus(status)) {
      throw new PersonalConnectorError("invalid_config", "Invalid status", 400);
    }
    const existing = await this.requireInstallation(id);
    const updated: ExecutorInstallation = {
      ...existing,
      status,
      updated_at: new Date().toISOString(),
    };
    await this.runtime
      .requireHost()
      .get("authority")
      .putExecutorInstallation(updated);
    await this.ensureMounted();
    return this.viewOf(updated);
  }

  async uninstall(id: string): Promise<void> {
    const existing = await this.requireInstallation(id);
    const removed = await this.runtime
      .requireHost()
      .get("authority")
      .deleteExecutorInstallation(existing.org_id, existing.id);
    if (!removed) {
      throw new PersonalConnectorError("not_found", "Executor not found", 404);
    }
    await this.ensureMounted();
  }

  private async remount(): Promise<boolean> {
    if (!this.runtime.isReady()) {
      return false;
    }
    try {
      const host = this.runtime.requireHost();
      const orgId = this.runtime.orgId();
      const authority = host.get("authority");
      await this.ensureDefaults(orgId);
      if (!this.runtime.isReady()) {
        return false;
      }
      await this.ensureAgentExecutors(orgId);
      if (!this.runtime.isReady()) {
        return false;
      }
      const rows = await authority.listExecutorInstallations(orgId);
      const registry = host.get("executors");
      const mounted = [];
      for (const row of rows) {
        if (row.status !== "enabled") {
          continue;
        }
        const executor = await this.createRuntime(row);
        if (executor) mounted.push(executor);
      }
      registry.clear();
      for (const executor of mounted) {
        registry.register(executor);
      }
      return true;
    } catch (error) {
      if (!this.runtime.isReady() || isClosedStore(error)) {
        return false;
      }
      throw error;
    }
  }

  private async ensureDefaults(orgId: string): Promise<void> {
    const authority = this.runtime.requireHost().get("authority");
    const seeded = await authority.getUiPref(orgId, EXECUTOR_DEFAULTS_SEEDED_PREF);
    if (seeded) {
      return;
    }
    const existing = await authority.listExecutorInstallations(orgId);
    const now = new Date().toISOString();
    if (existing.length === 0) {
      await authority.putExecutorInstallation(
        defaultLocalExecutorInstallation(orgId, now),
      );
    }
    await authority.putUiPref(orgId, EXECUTOR_DEFAULTS_SEEDED_PREF, "1", now);
  }

  /**
   * Any Agent can be an executor. A plain connector cannot.
   * The unbound default already runs the first creatable connector of its
   * source, so that connector does not get a second agent.
   * Agents are not managed on their own. One whose connector is gone is
   * removed, and a pinned one's name follows its app, so adding another
   * account updates the names already stored.
   */
  private async ensureAgentExecutors(orgId: string): Promise<void> {
    const authority = this.runtime.requireHost().get("authority");
    const [installations, rows] = await Promise.all([
      authority.listInstallations(orgId),
      authority.listExecutorInstallations(orgId),
    ]);
    for (const row of [...rows]) {
      const pin = row.kind === "local_connector"
        ? executorConfigText(row.config, "installation_id")
        : "";
      if (!pin) {
        continue;
      }
      const installation = installations.find((item) => item.id === pin);
      if (!installation) {
        await authority.deleteExecutorInstallation(orgId, row.id);
        rows.splice(rows.indexOf(row), 1);
        continue;
      }
      const name = this.agentName(installation, installations);
      if (row.name !== name) {
        const renamed = { ...row, name, updated_at: new Date().toISOString() };
        await authority.putExecutorInstallation(renamed);
        rows[rows.indexOf(row)] = renamed;
      }
    }
    const covered = this.unpinnedCoveredInstallationIds(rows, installations);
    for (const installation of installations) {
      if (installation.status !== "enabled" || installation.org_id !== orgId) {
        continue;
      }
      const driver = this.drivers.get(installation.connector_type);
      if (!driver || !connectorIsAgent(driver.capabilities(installation))) {
        continue;
      }
      const pinned = rows.some(
        (row) =>
          row.kind === "local_connector" &&
          executorConfigText(row.config, "installation_id") === installation.id,
      );
      if (pinned || covered.has(installation.id)) {
        continue;
      }
      const now = new Date().toISOString();
      const created: ExecutorInstallation = {
        id: randomUUID(),
        org_id: orgId,
        kind: "local_connector",
        name: this.agentName(installation, installations),
        status: "enabled",
        config: { installation_id: installation.id },
        created_at: now,
        updated_at: now,
      };
      await authority.putExecutorInstallation(created);
      if (!rows.some((row) => row.id === created.id)) {
        rows.push(created);
      }
    }
  }

  /** The app's title, plus the account label when the app has several accounts. */
  private agentName(
    installation: ConnectorInstallation,
    installations: ConnectorInstallation[],
  ): string {
    const label = toInstallationView(
      installation,
      null,
      this.drivers,
      DEFAULT_COPY_LOCALE,
    ).label;
    const driver = this.drivers.get(installation.connector_type);
    const catalog = driver?.installCatalog?.({ env: process.env });
    const title = catalog
      ? resolveCopyText(driver?.locales?.() ?? [], DEFAULT_COPY_LOCALE, catalog.title).trim()
      : "";
    if (!title) {
      return label || "Agent";
    }
    const siblings = installations.filter(
      (item) => item.connector_type === installation.connector_type,
    ).length;
    return siblings > 1 && label ? `${title} · ${label}` : title;
  }

  /**
   * The seeded DSH row stays so an existing `dsh` recipe can run again once a
   * connector exists. Until then it is not an Agent and must not be listed.
   */
  private installationVisible(
    row: ExecutorInstallation,
    installations: ConnectorInstallation[],
  ): boolean {
    if (row.kind !== "local_connector") {
      return true;
    }
    if (executorConfigText(row.config, "installation_id")) {
      return true;
    }
    return Boolean(this.unpinnedBinding(row, installations));
  }

  /**
   * An unpinned row runs its own source's plugin on that source's first
   * creatable connector. It never borrows another Agent's plugin: picking
   * "DSH" must not start Cursor because Cursor happened to load first.
   */
  private unpinnedBinding(
    row: ExecutorInstallation,
    installations: ConnectorInstallation[],
  ): { source: string; plugin: TaskExecutor; installationId: string } | undefined {
    const source = unpinnedExecutorSource(row);
    const plugin = source ? this.localPlugins.forSource(source) : undefined;
    if (!source || !plugin) {
      return undefined;
    }
    const creatable = this.drivers.findCreatable(installations, source);
    return creatable
      ? { source, plugin, installationId: creatable.installation.id }
      : undefined;
  }

  private unpinnedExecutor(
    row: ExecutorInstallation,
    installations: ConnectorInstallation[],
  ): TaskExecutor | undefined {
    const binding = this.unpinnedBinding(row, installations);
    if (!binding) {
      return undefined;
    }
    return createLocalConnectorExecutor({
      executor_type: row.id,
      label: row.name,
      source: binding.source,
      agent: binding.plugin.catalog().agent === true,
      plugin: binding.plugin,
    });
  }

  private async unpinnedRuntime(row: ExecutorInstallation) {
    const installations = await this.runtime
      .requireHost()
      .get("authority")
      .listInstallations(row.org_id);
    return this.unpinnedExecutor(row, installations);
  }

  /** Connectors an enabled unpinned row already runs, so they get no second Agent. */
  private unpinnedCoveredInstallationIds(
    rows: ExecutorInstallation[],
    installations: ConnectorInstallation[],
  ): Set<string> {
    const covered = new Set<string>();
    for (const row of rows) {
      if (row.status !== "enabled") continue;
      const binding = this.unpinnedBinding(row, installations);
      if (binding) covered.add(binding.installationId);
    }
    return covered;
  }

  private async mountStamp(): Promise<string> {
    if (!this.runtime.isReady()) {
      return "";
    }
    const authority = this.runtime.requireHost().get("authority");
    const orgId = this.runtime.orgId();
    const [rows, installations] = await Promise.all([
      authority.listExecutorInstallations(orgId),
      authority.listInstallations(orgId),
    ]);
    const executors = rows
      .map((row) =>
        [
          row.id,
          row.kind,
          row.name,
          row.status,
          row.updated_at,
          JSON.stringify(row.config),
        ].join("\t"),
      )
      .sort()
      .join("\n");
    const connectors = installations
      .map((item) =>
        [
          item.id,
          item.connector_type,
          item.status,
          item.updated_at,
          JSON.stringify(item.config),
        ].join("\t"),
      )
      .sort()
      .join("\n");
    return `${executors}\n--\n${connectors}`;
  }

  private async isolationReady(
    authority: { getUiPref(orgId: string, key: string): Promise<string | null | undefined> },
    orgId: string,
  ): Promise<boolean> {
    const pref = await authority.getUiPref(orgId, WORKSPACE_ROOT_PREF);
    return worktreeIsolationReady(configuredWorkspaceRoot(process.env, pref));
  }

  private projectedCapabilities(
    row: ExecutorInstallation,
    connectors: ConnectorInstallation[],
    executor: TaskExecutor | undefined,
    isolationReady: boolean,
  ): PublicExecutorCapabilities {
    if (!executor) {
      return {
        interactive: false,
        steer: false,
        cancel: false,
        prompts: false,
        continue: false,
        mcp: false,
        client_tools: false,
        worktree: false,
      };
    }
    const pin = executorConfigText(row.config, "installation_id");
    const runsOn = pin || this.unpinnedBinding(row, connectors)?.installationId;
    const selected = runsOn
      ? connectors.find((item) => item.id === runsOn)
      : undefined;
    const declaredPrompts = executor.capabilities().prompts === true;
    const prompts = declaredPrompts && (
      !selected
      || this.localBinding(selected)?.plugin?.catalog().attach !== "absentee"
      || this.drivers.get(selected.connector_type)?.capabilities(selected).prompts === true
    );
    return {
      ...projectExecutorCapabilities(executor, { prompts }),
      worktree: isolationReady && row.kind === "local_connector",
    };
  }

  private catalogExecutor(
    row: ExecutorInstallation,
    installations: ConnectorInstallation[],
  ) {
    if (row.kind === "http") {
      const timeout = row.config.timeout_ms;
      return createHttpTaskExecutor({
        executor_type: row.id,
        label: row.name,
        base_url: executorConfigText(row.config, "base_url"),
        auth_env: executorConfigText(row.config, "auth_env") || undefined,
        timeout_ms:
          typeof timeout === "number" && timeout > 0 ? timeout : undefined,
      });
    }
    const pin = executorConfigText(row.config, "installation_id");
    if (!pin) {
      return this.unpinnedExecutor(row, installations);
    }
    const connector = installations.find((item) => item.id === pin);
    const binding = connector ? this.localBinding(connector) : undefined;
    if (!connector || !binding) {
      return undefined;
    }
    const driver = binding.driver;
    const source = driver.source;
    const boundAgent = connectorIsAgent(driver.capabilities(connector));
    const plugin =
      (driver.bindExecutor
        ? declaredHttpPlugin(row, connector)
        : undefined) ??
      binding.plugin ??
      (boundAgent
        ? createSessionTaskExecutor({
            source,
            executor_type: row.id,
            label: row.name,
            prompts: driver.capabilities(connector).prompts === true,
          })
        : undefined) ??
      createSessionTaskExecutor({ source });
    return createLocalConnectorExecutor({
      executor_type: row.id,
      label: row.name,
      source: boundAgent ? source : (plugin.catalog().source ?? source),
      installation_id: pin,
      agent: boundAgent || binding.plugin?.catalog().agent === true,
      plugin,
    });
  }

  private async createRuntime(row: ExecutorInstallation) {
    if (row.kind === "http") {
      const timeout = row.config.timeout_ms;
      return createHttpTaskExecutor({
        executor_type: row.id,
        label: row.name,
        base_url: executorConfigText(row.config, "base_url"),
        auth_env: executorConfigText(row.config, "auth_env") || undefined,
        timeout_ms:
          typeof timeout === "number" && timeout > 0 ? timeout : undefined,
      });
    }
    const pin = executorConfigText(row.config, "installation_id");
    if (!pin) {
      return this.unpinnedRuntime(row);
    }
    const connector = await this.runtime
      .requireHost()
      .get("authority")
      .findInstallation(pin);
    const binding = connector ? this.localBinding(connector) : undefined;
    if (pin && !binding) return undefined;
    const driver = binding?.driver;
    const source = driver?.source;
    const connectorCapabilities = connector && driver
      ? driver.capabilities(connector)
      : undefined;
    const boundAgent = connectorCapabilities
      ? connectorIsAgent(connectorCapabilities)
      : false;
    const plugin =
      (connector && driver?.bindExecutor
        ? await driver.bindExecutor(
            connector,
            asConnectorHost(this.runtime.requireHost()),
            process.env,
          )
        : undefined) ??
      binding?.plugin ??
      (boundAgent
        ? createSessionTaskExecutor({
            source,
            executor_type: row.id,
            label: row.name,
            prompts: connectorCapabilities?.prompts === true,
          })
        : undefined) ??
      createSessionTaskExecutor({ source });
    const executor = createLocalConnectorExecutor({
      executor_type: row.id,
      label: row.name,
      source: boundAgent ? source : (plugin.catalog().source ?? source),
      installation_id: pin || undefined,
      agent: boundAgent || binding?.plugin?.catalog().agent === true,
      plugin,
    });
    return connector && driver
      ? this.drivers.installationLifecycle.guardExecutor(driver, connector, executor)
      : executor;
  }

  private async validatedConfig(
    kind: ExecutorKind,
    config: Record<string, unknown> | undefined,
    options: { requirePin: boolean },
  ): Promise<Record<string, JsonValue>> {
    try {
      const normalized = normalizeExecutorInstallConfig(kind, config);
      if (kind === "local_connector") {
        const pin = executorConfigText(normalized, "installation_id");
        if (options.requirePin && !pin) {
          throw new PersonalConnectorError(
            "invalid_config",
            "Select a local connector that can create sessions or execute tasks",
            400,
          );
        }
        if (pin) {
          await this.assertBindableConnector(pin);
        }
      }
      return normalized;
    } catch (error) {
      if (error instanceof PersonalConnectorError) {
        throw error;
      }
      throw new PersonalConnectorError(
        "invalid_config",
        error instanceof Error ? error.message : "Invalid executor config",
        400,
      );
    }
  }

  private async assertBindableConnector(installationId: string): Promise<void> {
    const installation = await this.runtime
      .requireHost()
      .get("authority")
      .findInstallation(installationId);
    if (!installation || installation.org_id !== this.runtime.orgId()) {
      throw new PersonalConnectorError(
        "invalid_config",
        "Connector installation not found",
        400,
      );
    }
    if (installation.status !== "enabled" || !this.localBinding(installation)) {
      throw new PersonalConnectorError(
        "invalid_config",
        "That connector cannot create sessions or execute tasks",
        400,
      );
    }
  }

  private localBinding(installation: ConnectorInstallation) {
    if (installation.org_id !== this.runtime.orgId()) return undefined;
    const driver = this.drivers.get(installation.connector_type);
    if (!driver) return undefined;
    const capabilities = driver.capabilities(installation);
    const plugin = this.localPlugins.forSource(driver.source);
    if (capabilities.create) return { driver, plugin };
    if (
      installation.status !== "enabled" ||
      capabilities.execute !== true ||
      (!driver.bindExecutor &&
        (!plugin ||
          plugin.catalog().source !== driver.source ||
          !plugin.capabilities().start))
    ) {
      return undefined;
    }
    return { driver, plugin };
  }

  private resolveName(
    kind: ExecutorKind,
    name: string | undefined,
    config: Record<string, JsonValue>,
  ): string {
    const trimmed = name?.trim() ?? "";
    if (trimmed) {
      return trimmed;
    }
    if (kind === "http") {
      return hostOf(executorConfigText(config, "base_url")) || "HTTP API";
    }
    return "Local connector";
  }

  private async requireInstallation(id: string): Promise<ExecutorInstallation> {
    const found = await this.runtime
      .requireHost()
      .get("authority")
      .getExecutorInstallation(this.runtime.orgId(), id);
    if (!found) {
      throw new PersonalConnectorError("not_found", "Executor not found", 404);
    }
    return found;
  }

  private async viewOf(
    row: ExecutorInstallation,
  ): Promise<EngineExecutorView> {
    const authority = this.runtime.requireHost().get("authority");
    const connectors = await authority.listInstallations(this.runtime.orgId());
    return this.toView(
      row,
      connectors,
      DEFAULT_COPY_LOCALE,
      await this.isolationReady(authority, this.runtime.orgId()),
    );
  }

  private toView(
    row: ExecutorInstallation,
    connectors: ConnectorInstallation[],
    locale: CopyLocale = DEFAULT_COPY_LOCALE,
    isolationReady = false,
  ): EngineExecutorView {
    const pin = executorConfigText(row.config, "installation_id");
    const connector = pin
      ? connectors.find((item) => item.id === pin)
      : undefined;
    let detail: string | null = null;
    if (row.kind === "http") {
      detail = hostOf(executorConfigText(row.config, "base_url"));
    } else if (connector) {
      detail = toInstallationView(connector, null, this.drivers, locale).label;
    } else if (!pin) {
      detail = "Auto · first creatable connector";
    } else {
      detail = "Connector missing";
    }
    const executor = this.runtime.requireHost().get("executors").get(row.id);
    const runsOn = connector?.id ?? (pin ? undefined : this.unpinnedBinding(row, connectors)?.installationId);
    return {
      id: row.id,
      kind: row.kind,
      name: row.name,
      status: row.status,
      label: row.name,
      detail,
      connector_id: pin || undefined,
      capabilities: this.projectedCapabilities(row, connectors, executor, isolationReady),
      runs_on: runsOn,
      base_url:
        row.kind === "http"
          ? executorConfigText(row.config, "base_url") || undefined
          : undefined,
      auth_env:
        row.kind === "http"
          ? executorConfigText(row.config, "auth_env") || undefined
          : undefined,
    };
  }
}

function declaredHttpPlugin(
  row: ExecutorInstallation,
  connector: ConnectorInstallation,
) {
  const description = manifestDescription(connector);
  const catalog = httpExecutorCatalog({
    executor_type: row.id,
    label: row.name,
    ...(description ? { description } : {}),
  });
  const unavailable = (): never => {
    throw new Error("Catalog projection cannot run a task");
  };
  return {
    executor_type: row.id,
    capabilities: () => ({ start: true, resume: true, status: true, prompts: true }),
    locales: () => executorLocaleTables,
    catalog: () => catalog,
    start: unavailable,
    resume: unavailable,
    status: unavailable,
  };
}

/** Install records store their catalog sentence as a literal, not a copy key. */
function literalCatalogDescription(executor: TaskExecutor): string | undefined {
  const description = executor.catalog().description;
  if (!description || typeof description !== "object" || !("literal" in description)) {
    return undefined;
  }
  const text = description.literal.replace(/\s+/g, " ").trim();
  return text || undefined;
}

function manifestDescription(installation: ConnectorInstallation): string | undefined {
  const manifest = installation.config.manifest;
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    return undefined;
  }
  const description = manifest.description;
  return typeof description === "string" && description.trim()
    ? description.trim()
    : undefined;
}

function isClosedStore(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /database connection is not open/i.test(message);
}

function connectorIsAgent(capabilities: {
  create_with_task?: boolean;
  prompts?: boolean;
  execute?: boolean;
}): boolean {
  return capabilities.create_with_task === true ||
    capabilities.prompts === true ||
    capabilities.execute === true;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}
