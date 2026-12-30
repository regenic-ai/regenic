import {
  ChannelDriverError,
  SendNotAcceptedError,
  parseConversationThread,
  type AttachmentRetry,
  type ChannelCapabilities,
  type ChannelDriver,
  type ChannelSinkPort,
  type ChannelSourcePort,
  type ConnectorCatalogProbe,
  type ConnectorCatalogServiceState,
  type ConnectorStream,
  type ConversationThread,
  type DriverInstallCatalog,
  type DriverInstallPresentation,
  type EgressQueueItem,
  type ListTitleMode,
  type ResolveStreamsOptions,
  type ThreadAttentionQuery,
  type ThreadReceiptQuery,
  type WebhookConnector,
} from "@regenic/connector-contract";
export {
  ChannelDriverError,
  SendNotAcceptedError,
  parseConversationThread,
};
export type {
  AttachmentRetry,
  ChannelCapabilities,
  ChannelDriver,
  ChannelDriverCore,
  ChannelSinkPort,
  ChannelSourcePort,
  ConnectorCatalogFieldOption,
  ConnectorFieldOptionsRequest,
  ConnectorFieldOptionsPage,
  ConnectorCatalogProbe,
  ConnectorCatalogServiceState,
  ConnectorImportInput,
  ConnectorImportParseResult,
  ConnectorStream,
  ConnectorStreamPace,
  ConnectorStopContext,
  ConnectorStopReason,
  ConversationThread,
  DriverCatalogField,
  DriverCatalogFieldWhen,
  DriverCatalogPrerequisite,
  DriverCatalogSetupStep,
  DriverImportFiles,
  DriverInstallCatalog,
  DriverInstallConfirm,
  DriverInstallPresentation,
  EgressQueueItem,
  ListTitleMode,
  ResolveStreamsOptions,
  ThreadAttentionQuery,
  ThreadReceiptQuery,
  WebhookConnector,
} from "@regenic/connector-contract";

import type { Host } from "@regenic/plugin-host";
import { asConnectorHost, scopeDriverArguments, type ConnectorHost } from "./connector-host";
import {
  DEFAULT_COPY_LOCALE,
  resolveCopyText,
  type CopyLocale,
  type CopyRef,
  type LocaleHref,
  type PluginLocaleTable,
} from "./copy";
import type { DeliveryReceipt, RegisteredEgress } from "./egress";
import { CHANNELS, channelLabel } from "./message-contract";
import type {
  ChannelConnector,
  ConnectorInstallation,
  ConnectorSourceMode,
  IngestBatch,
  NewConnectorInstallation,
} from "./ingestion";
import type { SyncCatalogMember, SyncSource } from "./sync-contracts";
import type {
  AttentionAck,
  MessageReceipt,
  PromptAnswer,
  ThreadAttention,
  ThreadInboundCursor,
  ThreadPrompt,
} from "./thread-surface";
import {
  searchAgentScope,
  type SearchAgentScope,
  type SearchAppInstallation,
} from "./search-app-scope";
import {
  formatSurfaceGeneration,
  normalizePromptAnswers,
  threadIdOf,
} from "./thread-surface";
import {
  labelForUnitKind,
  readSubjectCatalog,
  type SubjectCatalog,
} from "./unit-kind";
import {
  DEFAULT_CATALOG_OPTIONS_TIMEOUT_MS,
  DEFAULT_CATALOG_PROBE_TIMEOUT_MS,
  withDeadline,
} from "./deadline";
import { ConnectorInstallationLifecycle } from "./connector-installation-lifecycle";
import type { ConnectorStopReason } from "@regenic/connector-contract";


export function normalizeListTitle(value: unknown): ListTitleMode {
  if (value === "conversation" || value === "prompt") {
    return value;
  }
  return "face";
}


export function sourceLabelFromCatalog(
  source: string | undefined,
  catalog?: Pick<DriverInstallCatalog, "channel_label" | "title"> | null,
  tables: readonly PluginLocaleTable[] = [],
  locale: CopyLocale = DEFAULT_COPY_LOCALE,
): string {
  const declared = resolveCopyText(tables, locale, catalog?.channel_label)
    .replace(/\s+/g, " ")
    .trim();
  if (declared) {
    return declared;
  }
  if (source && CHANNELS[source]) {
    return CHANNELS[source].label;
  }
  const title = resolveCopyText(tables, locale, catalog?.title)
    .replace(/\s+/g, " ")
    .trim();
  if (title) {
    return title;
  }
  return channelLabel(source);
}


export function driverCanReply(
  driver: ChannelDriver,
  installation: ConnectorInstallation,
): boolean {
  return Boolean(
    driver.capabilities(installation).reply &&
      driver.bindEgress &&
      driver.outboundId,
  );
}

export function requireReplyPorts(driver: ChannelDriver): {
  bindEgress: NonNullable<ChannelDriver["bindEgress"]>;
  outboundId: NonNullable<ChannelDriver["outboundId"]>;
} {
  return {
    bindEgress: requireBindEgress(driver),
    outboundId: requireOutboundId(driver),
  };
}

export function requireCreateThread(
  driver: ChannelDriver,
): NonNullable<ChannelDriver["createThread"]> {
  if (!driver.createThread) {
    throw new ChannelDriverError(
      "unsupported_channel",
      "Creating a conversation is not available",
    );
  }
  return driver.createThread.bind(driver);
}

export function requireBindEgress(
  driver: ChannelDriver,
): NonNullable<ChannelDriver["bindEgress"]> {
  if (!driver.bindEgress) {
    throw new ChannelDriverError(
      "unsupported_channel",
      "Sending back to this conversation is not available",
    );
  }
  return driver.bindEgress.bind(driver);
}

export function requireOutboundId(
  driver: ChannelDriver,
): NonNullable<ChannelDriver["outboundId"]> {
  if (!driver.outboundId) {
    throw new ChannelDriverError(
      "unsupported_channel",
      "Sending back to this conversation is not available",
    );
  }
  return driver.outboundId.bind(driver);
}

export function requireWebhookPorts(driver: ChannelDriver): {
  bindWebhook: NonNullable<ChannelDriver["bindWebhook"]>;
} {
  if (!driver.bindWebhook) {
    throw new ChannelDriverError(
      "unsupported_channel",
      "Webhook ingest is not available",
    );
  }
  return { bindWebhook: driver.bindWebhook.bind(driver) };
}

/** Keep private identity keys out of catalogs, executor configs and observations. */
export function accountBinding(
  driver: ChannelDriver,
  row: NewConnectorInstallation,
): string | null {
  if (!driver.accountBinding) return null;
  const key = driver.accountBinding(row);
  if (key !== null && (typeof key !== "string" || !key.trim())) {
    throw new ChannelDriverError("invalid_config", "Invalid account binding");
  }
  return key;
}

export class ChannelDriverRegistry {
  private readonly drivers = new Map<string, ChannelDriver>();
  private readonly retired = new Set<string>();
  readonly installationLifecycle = new ConnectorInstallationLifecycle();

  register(driver: ChannelDriver): this {
    if (this.drivers.has(driver.connector_type) || this.retired.has(driver.connector_type)) {
      return this;
    }
    this.drivers.set(
      driver.connector_type,
      bindInstallationScope(this.installationLifecycle.guard(driver)),
    );
    return this;
  }

  get(connectorType: string): ChannelDriver | undefined {
    return this.retired.has(connectorType) ? undefined : this.drivers.get(connectorType);
  }

  list(): ChannelDriver[] {
    return [...this.drivers.entries()]
      .filter(([connectorType]) => !this.retired.has(connectorType))
      .map(([, driver]) => driver);
  }

  retire(connectorType: string): void {
    this.retired.add(connectorType);
  }

  runInstallation<T>(installation: ConnectorInstallation, work: () => Promise<T>): Promise<T> {
    return this.get(installation.connector_type)?.stopInstallation
      ? this.installationLifecycle.runInstallation(installation, work)
      : work();
  }

  async startInstallation(
    installation: ConnectorInstallation,
    host: Host | ConnectorHost,
    options: { restart?: boolean } = {},
  ): Promise<void> {
    const driver = this.get(installation.connector_type);
    if (!driver?.startInstallation) {
      return;
    }
    await this.installationLifecycle.ensureStarted(
      driver,
      installation,
      asConnectorHost(host),
      options.restart === true,
    );
  }

  async stopInstallation(
    installation: ConnectorInstallation,
    host: Host | ConnectorHost,
    reason: ConnectorStopReason,
    timeoutMs?: number,
  ): Promise<void> {
    try {
      await this.installationLifecycle.stop(
        this.get(installation.connector_type), installation,
        asConnectorHost(host), reason, timeoutMs,
      );
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "deadline_exceeded") throw error;
      throw new ChannelDriverError(
        "sync_failed",
        error instanceof Error ? error.message : "Connector stop failed",
        "lifecycle_failed",
      );
    }
  }

  sourceLabel(
    source: string | undefined,
    env: NodeJS.ProcessEnv = process.env,
    locale: CopyLocale = DEFAULT_COPY_LOCALE,
  ): string {
    if (!source) {
      return channelLabel(source);
    }
    const driver = this.list().find((item) => item.source === source);
    return sourceLabelFromCatalog(
      source,
      driver?.installCatalog?.({ env }),
      driver?.locales?.() ?? [],
      locale,
    );
  }

  /** What each loaded source calls itself and its conversation fields. */
  sourceCatalogs(
    env: NodeJS.ProcessEnv = process.env,
    locale: CopyLocale = DEFAULT_COPY_LOCALE,
  ): Array<{
    source: string;
    label: string;
    conversation_fields: Array<{
      key: string;
      label: string;
      type?: "number" | "date" | "datetime" | "enum";
      options?: Array<{ value: string; label: string }>;
    }>;
  }> {
    const seen = new Set<string>();
    return this.list().flatMap((driver) => {
      if (!driver.source || seen.has(driver.source)) {
        return [];
      }
      seen.add(driver.source);
      const tables = driver.locales?.() ?? [];
      const text = (ref: CopyRef, fallback: string) =>
        resolveCopyText(tables, locale, ref).replace(/\s+/g, " ").trim() || fallback;
      const fields = readSubjectCatalog(driver.subjectCatalog?.()).conversation_fields ?? [];
      return [{
        source: driver.source,
        label: sourceLabelFromCatalog(driver.source, driver.installCatalog?.({ env }), tables, locale),
        conversation_fields: fields.map((field) => ({
          key: field.key,
          label: text(field.label, field.key),
          ...(field.type === "number" || field.type === "date" || field.type === "datetime" ? { type: field.type } : {}),
          ...(field.type === "enum" && field.options?.length
            ? {
                type: "enum" as const,
                options: field.options.map((option) => ({ value: option.value, label: text(option.label, option.value) })),
              }
            : {}),
        })),
      }];
    });
  }

  unitKindLabel(
    source: string | undefined,
    unitKind: string | undefined,
    locale: CopyLocale = DEFAULT_COPY_LOCALE,
  ): string | undefined {
    return labelForUnitKind(
      this.list().map((driver) => ({
        source: driver.source,
        kinds: readSubjectCatalog(driver.subjectCatalog?.()).kinds.map((kind) => ({
          id: kind.id,
          label: resolveCopyText(driver.locales?.() ?? [], locale, kind.label) || kind.id,
        })),
      })),
      source,
      unitKind,
    );
  }

  installCatalogs(
    env: NodeJS.ProcessEnv = process.env,
  ): Array<DriverInstallCatalog & { connector_type: string }> {
    return this.list().flatMap((driver) => {
      const catalog = driver.installCatalog?.({ env });
      return catalog
        ? [{ connector_type: driver.connector_type, ...catalog }]
        : [];
    });
  }

  async probeCatalog(
    env: NodeJS.ProcessEnv = process.env,
    installations: readonly ConnectorInstallation[] = [],
  ): Promise<{
    services: Record<string, ConnectorCatalogServiceState>;
    field_options: Record<
      string,
      Record<string, { value: string; label: CopyRef }[]>
    >;
  }> {
    const services: Record<string, ConnectorCatalogServiceState> = {};
    const field_options: Record<
      string,
      Record<string, { value: string; label: CopyRef }[]>
    > = {};
    await Promise.all(
      this.list().map(async (driver) => {
        if (!driver.probeCatalog) {
          return;
        }
        try {
          const probe = await withDeadline(
            driver.probeCatalog({
              env,
              installations: installations.filter(
                (installation) =>
                  installation.connector_type === driver.connector_type,
              ),
            }),
            DEFAULT_CATALOG_PROBE_TIMEOUT_MS,
            `probeCatalog ${driver.connector_type}`,
          );
          Object.assign(services, probe.services ?? {});
          if (probe.field_options) {
            field_options[driver.connector_type] = probe.field_options;
          }
        } catch {
          // A probe failure leaves that source unready. It must not block others.
        }
      }),
    );
    return { services, field_options };
  }

  async listCatalogFieldOptions(
    connectorType: string,
    env: NodeJS.ProcessEnv = process.env,
  ): Promise<NonNullable<ConnectorCatalogProbe["field_options"]>> {
    const driver = this.get(connectorType);
    if (!driver?.listCatalogFieldOptions) {
      return {};
    }
    try {
      return await withDeadline(
        driver.listCatalogFieldOptions({ env }),
        DEFAULT_CATALOG_OPTIONS_TIMEOUT_MS,
        `catalog options ${connectorType}`,
      );
    } catch {
      return {};
    }
  }

  has(connectorType: string): boolean {
    return !this.retired.has(connectorType) && this.drivers.has(connectorType);
  }

  /** A retired type stays out of the registry until the process starts again. */
  isRetired(connectorType: string): boolean {
    return this.retired.has(connectorType);
  }

  /** Locators still queued, keyed by thread id. Threads no driver owns are absent. */
  queuedAttachmentLocators(
    installations: readonly ConnectorInstallation[],
    threadIds: readonly string[],
  ): Map<string, ReadonlySet<string>> {
    const found = new Map<string, Set<string>>();
    for (const installation of installations) {
      if (installation.status !== "enabled") continue;
      const driver = this.get(installation.connector_type);
      if (!driver?.queuedAttachmentLocators) continue;
      let part: ReadonlyMap<string, ReadonlySet<string>> | undefined;
      try {
        part = driver.queuedAttachmentLocators(installation, threadIds);
      } catch (error) {
        console.error("attachment queue lookup failed", driver.connector_type, error);
        continue;
      }
      if (!part) continue;
      for (const [threadId, locators] of part) {
        const set = found.get(threadId) ?? new Set<string>();
        for (const locator of locators) set.add(locator);
        found.set(threadId, set);
      }
    }
    return found;
  }

  /** Locators whose bytes are being downloaded now, keyed by thread id. */
  pullingAttachmentLocators(
    installations: readonly ConnectorInstallation[],
    threadIds: readonly string[],
  ): Map<string, ReadonlySet<string>> {
    const found = new Map<string, Set<string>>();
    for (const installation of installations) {
      if (installation.status !== "enabled") continue;
      const driver = this.get(installation.connector_type);
      if (!driver?.pullingAttachmentLocators) continue;
      let part: ReadonlyMap<string, ReadonlySet<string>> | undefined;
      try {
        part = driver.pullingAttachmentLocators(installation, threadIds);
      } catch (error) {
        console.error("attachment pull lookup failed", driver.connector_type, error);
        continue;
      }
      if (!part) continue;
      for (const [threadId, locators] of part) {
        const set = found.get(threadId) ?? new Set<string>();
        for (const locator of locators) set.add(locator);
        found.set(threadId, set);
      }
    }
    return found;
  }

  /** Asks the driver that owns the thread to queue the pointer again. */
  retryAttachment(
    installations: readonly ConnectorInstallation[],
    thread: ConversationThread,
    input: AttachmentRetry,
  ): boolean {
    const found = this.findForThread([...installations], thread);
    if (!found?.driver.retryAttachment) return false;
    return found.driver.retryAttachment(found.installation, input) === true;
  }

  findForThread(
    installations: ConnectorInstallation[],
    thread: ConversationThread,
  ): { installation: ConnectorInstallation; driver: ChannelDriver } | undefined {
    const matches = installations.flatMap((installation) => {
      const driver = this.get(installation.connector_type);
      if (
        !driver ||
        installation.status !== "enabled" ||
        !driver.matchesThread(installation, thread)
      ) {
        return [];
      }
      return [{ installation, driver }];
    });
    // Bound accounts must explicitly own the target. A broad legacy matcher
    // cannot break a tie between independent owners.
    const bound = matches.filter(({ driver, installation }) =>
      accountBinding(driver, installation) !== null,
    );
    if (bound.length) {
      const owners = matches.filter(({ driver, installation }) => driver.ownsThread(installation, thread));
      return owners.length === 1 && bound.includes(owners[0]) ? owners[0] : undefined;
    }
    return matches.find(({ driver, installation }) =>
      driver.ownsThread(installation, thread),
    ) ?? matches[0];
  }

  private readThreadCapability<T>(
    installations: ConnectorInstallation[],
    thread: ConversationThread,
    fallback: T,
    read: (driver: ChannelDriver, installation: ConnectorInstallation) => T,
  ): T {
    try {
      const found = this.findForThread(installations, thread);
      return found ? read(found.driver, found.installation) : fallback;
    } catch (error) {
      console.error("channel capability lookup failed", {
        source: thread.source,
      }, error);
      return fallback;
    }
  }

  canSend(
    installations: ConnectorInstallation[],
    thread: ConversationThread,
  ): boolean {
    return this.readThreadCapability(
      installations,
      thread,
      false,
      driverCanReply,
    );
  }

  awaitReply(
    installations: ConnectorInstallation[],
    thread: ConversationThread,
  ): boolean {
    return this.readThreadCapability(
      installations,
      thread,
      false,
      (driver, installation) =>
        driver.capabilities(installation).await_reply === true,
    );
  }

  holdWhileWorking(
    installations: ConnectorInstallation[],
    thread: ConversationThread,
  ): boolean {
    return this.readThreadCapability(
      installations,
      thread,
      false,
      (driver, installation) =>
        driver.capabilities(installation).hold_while_working === true,
    );
  }

  listTitle(
    installations: ConnectorInstallation[],
    thread: ConversationThread,
  ): ListTitleMode {
    return this.readThreadCapability(
      installations,
      thread,
      "face",
      (driver, installation) =>
        normalizeListTitle(driver.capabilities(installation).list_title),
    );
  }

  /**
   * Agent/executor sessions to keep out of an ordinary-app search.
   * Whole-source agent drivers stay excluded with no installation left.
   * A shared source contributes only that install's thread prefix.
   * Classification ignores enabled/disabled. `list_title` is not used.
   * A missing driver, a thrown `capabilities()`, or an empty prefix does not
   * classify that install; callers keep a scope recorded earlier.
   */
  agentSearchScope(installations: readonly ConnectorInstallation[]): SearchAgentScope {
    return this.searchClassification(installations).agent;
  }

  /**
   * Agent scope, plus prefixes of installs positively classified as ordinary.
   * Those ordinary prefixes can be released. An unclassified install is in
   * neither list, so a previous agent record stays.
   */
  searchClassification(installations: readonly ConnectorInstallation[]): {
    agent: SearchAgentScope;
    ordinary_thread_prefixes: string[];
  } {
    const described: SearchAppInstallation[] = [];
    const ordinary: string[] = [];
    for (const driver of this.list()) {
      if (driver.agent_source && !driver.threadIdPrefix && driver.source.trim()) {
        described.push({ source: driver.source, agent: true });
      }
    }
    for (const installation of installations) {
      const driver = this.get(installation.connector_type);
      if (!driver || (driver.agent_source && !driver.threadIdPrefix)) continue;
      let agent = false;
      try {
        agent = driver.capabilities({ ...installation, status: "enabled" }).agent_sessions === true;
      } catch {
        continue;
      }
      const prefix = threadPrefixOf(driver, installation);
      if (agent) {
        if (driver.threadIdPrefix) {
          if (!prefix) continue;
          described.push({ source: driver.source, agent: true, thread_prefix: prefix });
        } else {
          described.push({ source: driver.source, agent: true });
        }
        continue;
      }
      if (prefix) ordinary.push(prefix);
    }
    return {
      agent: searchAgentScope(described),
      ordinary_thread_prefixes: [...new Set(ordinary)].sort(),
    };
  }

  async resolveConversationLabels(
    installations: ConnectorInstallation[],
    threads: ConversationThread[],
    env: NodeJS.ProcessEnv = process.env,
  ): Promise<Map<string, string>> {
    const labels = new Map<string, string>();
    const groups = new Map<
      string,
      {
        installation: ConnectorInstallation;
        driver: ChannelDriver;
        threads: ConversationThread[];
      }
    >();
    for (const thread of threads) {
      try {
        const found = this.findForThread(installations, thread);
        if (!found?.driver.resolveConversationLabels) {
          continue;
        }
        const group = groups.get(found.installation.id);
        if (group) {
          group.threads.push(thread);
        } else {
          groups.set(found.installation.id, {
            installation: found.installation,
            driver: found.driver,
            threads: [thread],
          });
        }
      } catch (error) {
        console.error("channel conversation label lookup failed", {
          source: thread.source,
        }, error);
      }
    }
    await Promise.all(
      [...groups.values()].map(async (group) => {
        try {
          const part = await group.driver.resolveConversationLabels?.(
            group.installation,
            group.threads,
            env,
          );
          if (!part) {
            return;
          }
          for (const [id, name] of part) {
            const trimmed = name.replace(/\s+/g, " ").trim();
            if (trimmed) {
              labels.set(id, trimmed);
            }
          }
        } catch (error) {
          console.error("channel conversation label lookup failed", {
            source: group.threads[0]?.source,
            installation_id: group.installation.id,
          }, error);
        }
      }),
    );
    return labels;
  }

  findCreatable(
    installations: ConnectorInstallation[],
    source?: string,
  ): { installation: ConnectorInstallation; driver: ChannelDriver } | undefined {
    const wanted = source?.trim();
    for (const installation of installations) {
      if (installation.status !== "enabled") {
        continue;
      }
      const driver = this.get(installation.connector_type);
      if (!driver?.capabilities(installation).create) {
        continue;
      }
      if (wanted && driver.source !== wanted) {
        continue;
      }
      // Source-only requests cannot choose an independently bound account.
      if (accountBinding(driver, installation) !== null) continue;
      return { installation, driver };
    }
    return undefined;
  }

  canCreate(installations: ConnectorInstallation[]): boolean {
    return installations.some(row =>
      row.status === "enabled" && this.get(row.connector_type)?.capabilities(row).create,
    );
  }

  hydrateOnOpen(
    installations: ConnectorInstallation[],
    thread: ConversationThread,
  ): boolean {
    return this.readThreadCapability(
      installations,
      thread,
      false,
      (driver, installation) =>
        driver.capabilities(installation).hydrate_on_open === true,
    );
  }

  canPrompt(
    installations: ConnectorInstallation[],
    thread: ConversationThread,
  ): boolean {
    return this.readThreadCapability(
      installations,
      thread,
      false,
      (driver, installation) =>
        driver.capabilities(installation).prompts === true,
    );
  }

  canAttention(
    installations: ConnectorInstallation[],
    thread: ConversationThread,
  ): boolean {
    return this.readThreadCapability(
      installations,
      thread,
      false,
      (driver, installation) =>
        driver.capabilities(installation).attention === true,
    );
  }

  canReceipt(
    installations: ConnectorInstallation[],
    thread: ConversationThread,
  ): boolean {
    return this.readThreadCapability(
      installations,
      thread,
      false,
      (driver, installation) =>
        driver.capabilities(installation).receipts === true,
    );
  }

  async listPrompts(
    installations: ConnectorInstallation[],
    thread: ConversationThread,
    host: Host | ConnectorHost,
    env: NodeJS.ProcessEnv = process.env,
  ): Promise<ThreadPrompt[]> {
    try {
      const found = this.findForThread(installations, thread);
      if (
        !found?.driver.listPrompts ||
        !found.driver.capabilities(found.installation).prompts
      ) {
        return [];
      }
      return await found.driver.listPrompts(
        found.installation,
        thread,
        asConnectorHost(host),
        env,
      );
    } catch (error) {
      console.error("channel prompt lookup failed", {
        source: thread.source,
      }, error);
      return [];
    }
  }

  async listPromptsForThreads(
    installations: ConnectorInstallation[],
    threads: ConversationThread[],
    host: Host | ConnectorHost,
    env: NodeJS.ProcessEnv = process.env,
  ): Promise<Map<string, ThreadPrompt[]>> {
    const prompts = new Map<string, ThreadPrompt[]>();
    await Promise.all(
      uniqueThreads(threads).map(async (thread) => {
        const listed = await this.listPrompts(installations, thread, host, env);
        if (listed.length > 0) {
          prompts.set(threadIdOf(thread), listed);
        }
      }),
    );
    return prompts;
  }

  async answerPrompt(
    installations: ConnectorInstallation[],
    thread: ConversationThread,
    answer: PromptAnswer,
    host: Host | ConnectorHost,
    env: NodeJS.ProcessEnv = process.env,
  ): Promise<{ accepted: boolean }> {
    const found = this.findForThread(installations, thread);
    if (
      !found?.driver.answerPrompt ||
      !found.driver.capabilities(found.installation).prompts
    ) {
      throw new ChannelDriverError(
        "unsupported_channel",
        "This conversation cannot answer a live prompt",
      );
    }
    const drivers = asConnectorHost(host);
    const listed = found.driver.listPrompts
      ? await found.driver
          .listPrompts(found.installation, thread, drivers, env)
          .catch(() => [] as ThreadPrompt[])
      : [];
    const prompt = listed.find((item) => item.prompt_id === answer.prompt_id);
    return found.driver.answerPrompt(
      found.installation,
      thread,
      {
        ...answer,
        answers: normalizePromptAnswers(prompt?.questions ?? [], answer.answers),
      },
      drivers,
      env,
    );
  }

  async readAttention(
    installations: ConnectorInstallation[],
    threads: ThreadAttentionQuery[],
    host: Host | ConnectorHost,
    env: NodeJS.ProcessEnv = process.env,
  ): Promise<Map<string, ThreadAttention>> {
    const attention = new Map<string, ThreadAttention>();
    const groups = new Map<
      string,
      {
        installation: ConnectorInstallation;
        driver: ChannelDriver;
        threads: ThreadAttentionQuery[];
      }
    >();
    for (const thread of uniqueThreads(threads)) {
      try {
        const found = this.findForThread(installations, thread);
        if (
          !found?.driver.readAttention ||
          !found.driver.capabilities(found.installation).attention
        ) {
          continue;
        }
        const group = groups.get(found.installation.id);
        if (group) {
          group.threads.push(thread);
        } else {
          groups.set(found.installation.id, {
            installation: found.installation,
            driver: found.driver,
            threads: [thread],
          });
        }
      } catch (error) {
        console.error("channel source attention read failed", {
          source: thread.source,
        }, error);
      }
    }
    await Promise.all(
      [...groups.values()].map(async (group) => {
        try {
          const part = await group.driver.readAttention?.(
            group.installation,
            group.threads,
            asConnectorHost(host),
            env,
          );
          if (!part) {
            return;
          }
          for (const [id, value] of part) {
            attention.set(id, value);
          }
        } catch (error) {
          console.error("channel source attention read failed", {
            source: group.threads[0]?.source,
            installation_id: group.installation.id,
          }, error);
        }
      }),
    );
    return attention;
  }

  async ackAttention(
    installations: ConnectorInstallation[],
    thread: ConversationThread,
    ack: AttentionAck,
    host: Host | ConnectorHost,
    env: NodeJS.ProcessEnv = process.env,
  ): Promise<void> {
    try {
      const found = this.findForThread(installations, thread);
      if (
        !found?.driver.ackAttention ||
        !found.driver.capabilities(found.installation).attention
      ) {
        return;
      }
      await found.driver.ackAttention(
        found.installation,
        thread,
        ack,
        asConnectorHost(host),
        env,
      );
    } catch (error) {
      console.error("channel source attention acknowledgment failed", {
        source: thread.source,
      }, error);
    }
  }

  async readReceipts(
    installations: ConnectorInstallation[],
    threads: ThreadReceiptQuery[],
    host: Host | ConnectorHost,
    env: NodeJS.ProcessEnv = process.env,
  ): Promise<Map<string, MessageReceipt>> {
    const receipts = new Map<string, MessageReceipt>();
    const groups = new Map<
      string,
      {
        installation: ConnectorInstallation;
        driver: ChannelDriver;
        threads: ThreadReceiptQuery[];
      }
    >();
    for (const thread of threads) {
      if (thread.outbound.length === 0) {
        continue;
      }
      try {
        const found = this.findForThread(installations, thread);
        if (
          !found?.driver.readReceipts ||
          !found.driver.capabilities(found.installation).receipts
        ) {
          continue;
        }
        const group = groups.get(found.installation.id);
        if (group) {
          group.threads.push(thread);
        } else {
          groups.set(found.installation.id, {
            installation: found.installation,
            driver: found.driver,
            threads: [thread],
          });
        }
      } catch (error) {
        console.error("channel source receipt read failed", {
          source: thread.source,
        }, error);
      }
    }
    await Promise.all(
      [...groups.values()].map(async (group) => {
        try {
          const part = await group.driver.readReceipts?.(
            group.installation,
            group.threads,
            asConnectorHost(host),
            env,
          );
          if (!part) {
            return;
          }
          for (const [id, value] of part) {
            receipts.set(id, value);
          }
        } catch (error) {
          console.error("channel source receipt read failed", {
            source: group.threads[0]?.source,
            installation_id: group.installation.id,
          }, error);
        }
      }),
    );
    return receipts;
  }

  surfaceGeneration(
    installations: ConnectorInstallation[],
    host: Host | ConnectorHost,
  ): string {
    const drivers = asConnectorHost(host);
    return formatSurfaceGeneration(
      this.list().flatMap((driver) =>
        installations
          .filter(
            (installation) =>
              installation.connector_type === driver.connector_type &&
              installation.status === "enabled",
          )
          .map((installation) =>
            driver.surfaceGeneration?.(installation, drivers),
          ),
      ),
    );
  }

  async clearOperationalState(
    installations: ConnectorInstallation[],
    host: Host | ConnectorHost,
  ): Promise<void> {
    const drivers = asConnectorHost(host);
    await Promise.all(
      this.list().map(async (driver) => {
        if (!driver.onStoreClear) {
          return;
        }
        const owned = installations.filter(
          (installation) =>
            installation.connector_type === driver.connector_type,
        );
        try {
          await driver.onStoreClear(owned, drivers);
        } catch (error) {
          console.error("connector operational cache cleanup failed", driver.connector_type, error);
        }
      }),
    );
  }
}

function threadPrefixOf(
  driver: { threadIdPrefix?(installation: ConnectorInstallation): string },
  installation: ConnectorInstallation,
): string {
  if (!driver.threadIdPrefix) return "";
  try {
    return driver.threadIdPrefix(installation).trim();
  } catch {
    return "";
  }
}

function bindInstallationScope(driver: ChannelDriver): ChannelDriver {
  return new Proxy(driver, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (typeof key !== "string" || typeof value !== "function") {
        return value;
      }
      return (...args: unknown[]) =>
        Reflect.apply(value, target, scopeDriverArguments(target, key, args));
    },
  });
}

function uniqueThreads<T extends ConversationThread>(threads: T[]): T[] {
  const seen = new Map<string, T>();
  for (const thread of threads) {
    const id = threadIdOf(thread);
    const current = seen.get(id);
    if (!current || hasInboundHint(thread)) {
      seen.set(id, thread);
    }
  }
  return [...seen.values()];
}

function hasInboundHint(thread: ConversationThread): boolean {
  return Boolean(
    (thread as ThreadAttentionQuery).latest_inbound?.external_id?.trim(),
  );
}

const STREAM_KEY_KINDS = ["chat:", "session:", "channel:", "agent:"] as const;

/** Recover a thread from a catalog stream_key without listing every stream. */
export function conversationThreadFromStreamKey(
  source: string,
  streamKey: string,
  threadId?: string | null,
): ConversationThread | null {
  if (threadId?.trim()) {
    try {
      return parseConversationThread(threadId);
    } catch {
      // Fall through to the stream_key shape used by catalog members.
    }
  }
  const key = streamKey.trim();
  if (!key || !source.trim()) {
    return null;
  }
  const prefix = `${source}:`;
  for (const kind of STREAM_KEY_KINDS) {
    if (key.startsWith(kind)) {
      const target = key.slice(kind.length);
      return target ? { source, target } : null;
    }
  }
  if (key.startsWith(prefix)) {
    const target = key.slice(prefix.length);
    return target ? { source, target } : null;
  }
  return null;
}

/**
 * Thread a due-work row should poll. Catalog prefixes win. Push installs may
 * use the native conversation id as `stream_key`, with no `chat:` prefix.
 */
export function threadForSyncStream(input: {
  source: string;
  streamKey: string;
  threadId?: string | null;
  allowOpaqueTarget?: boolean;
}): ConversationThread | null {
  const parsed = conversationThreadFromStreamKey(
    input.source,
    input.streamKey,
    input.threadId,
  );
  if (parsed || !input.allowOpaqueTarget) {
    return parsed;
  }
  const source = input.source.trim();
  const target = input.streamKey.trim();
  if (!source || !target) {
    return null;
  }
  return { source, target };
}

/** Candidate stream_keys for a thread_id without loading the catalog. */
export function streamKeysForThreadId(threadId: string): string[] {
  const trimmed = threadId.trim();
  if (!trimmed) {
    return [];
  }
  try {
    const thread = parseConversationThread(trimmed);
    return [
      `chat:${thread.target}`,
      `session:${thread.target}`,
      `channel:${thread.target}`,
      `agent:${thread.target}`,
      `${thread.source}:${thread.target}`,
      trimmed,
    ];
  } catch {
    return [trimmed];
  }
}

export function streamKeysForThreadIds(threadIds: readonly string[]): string[] {
  const keys = new Set<string>();
  for (const id of threadIds) {
    for (const key of streamKeysForThreadId(id)) {
      keys.add(key);
    }
  }
  return [...keys];
}
