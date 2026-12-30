import {
  DEFAULT_COPY_LOCALE,
  resolveCopy,
  resolveInstallCatalog,
  resolveInstallPresentation,
  resolveSubjectKinds,
  readSubjectCatalog,
  resolveCopyText,
  sourceLabelFromCatalog,
  type ChannelDriver,
  type ConnectorInstallation,
  type ConnectorInstallationStatus,
  type CopyLocale,
  type CopyRef,
  type DriverInstallCatalog,
  type IngestAttempt,
  matchesCatalogFieldWhen,
  type SyncProgressView,
} from "@regenic/domain";
import { installationSyncAllowed } from "./plugin-installation-owner";
import {
  CONNECTOR_INSTALL_DOCS,
  type CatalogDocRef,
} from "./install-docs";

export type { CatalogDocRef };

export type ConnectorFieldWhen = import("@regenic/domain").DriverCatalogFieldWhen;

export interface ConnectorInstallConfirm {
  when: ConnectorFieldWhen;
  warning: string;
  ack: string;
}

export interface ConnectorField {
  key: string;
  label: string;
  required: boolean;
  placeholder?: string;
  description?: string;
  group?: string;
  advanced?: boolean;
  type?: "string" | "number" | "boolean" | "string_array";
  widget?: "text" | "password" | "directory" | "select" | "multi_select" | "number" | "switch";
  default?: string | number | boolean | string[];
  min?: number;
  max?: number;
  multiple?: boolean;
  secret?: boolean;
  options?: { value: string; label: string; kind?: string; title?: string }[];
  allow_custom?: boolean;
  dynamic_options?: boolean;
  options_depends_on?: string[];
  filter_options_by?: string;
  option_labels_key?: string;
  visible_when?: ConnectorFieldWhen;
}

export interface ConnectorPrerequisite {
  kind: "env" | "local_service";
  key: string;
  label: string;
  required: boolean;
  hint?: string;
  ready: boolean;
  /** Local helper readiness, including an unexpected listener on the configured port. */
  phase?: "missing" | "signed_out" | "ready" | "outdated" | "wrong_target";
  required_version?: string;
  found_version?: string;
  visible_when?: ConnectorFieldWhen;
}

export interface ConnectorSetupStep {
  title: string;
  body?: string;
  command?: string;
  href?: string;
  visible_when?: ConnectorFieldWhen;
  when_service?: string;
  when_phase?: "missing" | "signed_out" | "ready" | "outdated";
}

export interface ConnectorImportFiles {
  accept: string;
  max_bytes?: number;
  title?: string;
  description?: string;
}

export interface ConnectorCatalogItem {
  connector_type: string;
  source: string;
  title: string;
  description: string;
  credential_hint: string;
  sync_unavailable_hint?: string;
  installed: boolean;
  instance_count: number;
  setup_ready: boolean;
  singleton: boolean;
  account_support: NonNullable<DriverInstallCatalog["account_support"]>;
  identity_scope: NonNullable<DriverInstallCatalog["identity_scope"]>;
  form_version?: 2;
  fields: ConnectorField[];
  prerequisites: ConnectorPrerequisite[];
  setup_steps: ConnectorSetupStep[];
  install_confirm?: ConnectorInstallConfirm;
  import_files?: ConnectorImportFiles;
  unit_kinds: Array<{ id: string; label: string }>;
  conversation_fields?: Array<{
    key: string;
    label: string;
    type?: "number" | "date" | "datetime" | "enum";
    options?: Array<{ value: string; label: string }>;
    catalog_version?: string;
  }>;
  docs: CatalogDocRef[];
}

export interface CatalogServiceState {
  ready: boolean;
  hint?: CopyRef;
  phase?: "missing" | "signed_out" | "ready" | "outdated";
  required_version?: string;
  found_version?: string;
}

export interface CatalogReadiness {
  env?: NodeJS.ProcessEnv;
  locale?: CopyLocale;
  drivers?: { list(): ChannelDriver[]; get?(type: string): ChannelDriver | undefined };
  services?: Record<string, boolean | CatalogServiceState>;
  field_options?: Record<
    string,
    Record<string, { value: string; label: CopyRef; kind?: string; title?: string }[]>
  >;
  extras?: CatalogDefinition[];
}

interface CatalogDefinition {
  connector_type: string;
  source: string;
  title: string;
  description: string;
  credential_hint: string;
  sync_unavailable_hint?: string;
  singleton?: boolean;
  account_support?: DriverInstallCatalog["account_support"];
  identity_scope?: DriverInstallCatalog["identity_scope"];
  form_version?: 2;
  fields: ConnectorField[];
  prerequisites: Omit<ConnectorPrerequisite, "ready">[];
  setup_steps: ConnectorSetupStep[];
  install_confirm?: ConnectorInstallConfirm;
  import_files?: ConnectorImportFiles;
  unit_kinds: Array<{ id: string; label: string }>;
  conversation_fields?: ConnectorCatalogItem["conversation_fields"];
  docs: CatalogDocRef[];
}

export function catalogFromDrivers(
  drivers: { list(): ChannelDriver[] },
  env: NodeJS.ProcessEnv = process.env,
  locale: CopyLocale = DEFAULT_COPY_LOCALE,
): CatalogDefinition[] {
  return drivers.list().flatMap((driver) => {
    const catalog = driver.installCatalog?.({ env });
    return catalog ? [catalogDefinitionFromDriver(driver, catalog, locale)] : [];
  });
}

function catalogDefinitionFromDriver(
  driver: Pick<
    ChannelDriver,
    "connector_type" | "source" | "subjectCatalog" | "parseImport" | "locales"
  >,
  catalog: DriverInstallCatalog,
  locale: CopyLocale,
): CatalogDefinition {
  const tables = driver.locales?.() ?? [];
  const resolved = resolveInstallCatalog(catalog, tables, locale);
  const importFiles =
    typeof driver.parseImport === "function" ? resolved.import_files : undefined;
  const conversationFields = (readSubjectCatalog(driver.subjectCatalog?.()).conversation_fields ?? [])
    .map((field) => ({
      key: field.key,
      label: resolveCopyText(tables, locale, field.label) || field.key,
      ...(field.type && field.type !== "text" ? { type: field.type } : {}),
      ...(field.type === "enum" && field.options
        ? {
            options: field.options.map((option) => ({
              value: option.value,
              label: resolveCopyText(tables, locale, option.label) || option.value,
            })),
          }
        : {}),
    }));
  return {
    connector_type: driver.connector_type,
    source: driver.source,
    title: resolved.title,
    description: resolved.description,
    credential_hint: resolved.credential_hint,
    sync_unavailable_hint: resolved.sync_unavailable_hint,
    singleton: resolved.singleton,
    account_support: resolved.account_support,
    identity_scope: resolved.identity_scope,
    form_version: resolved.form_version,
    unit_kinds: resolveSubjectKinds(driver.subjectCatalog?.(), tables, locale),
    ...(conversationFields.length > 0 ? { conversation_fields: conversationFields } : {}),
    fields: (resolved.fields ?? []).map((field) => ({
      key: field.key,
      label: field.label,
      required: field.required === true,
      placeholder: field.placeholder,
      description: field.description,
      group: field.group,
      advanced: field.advanced,
      type: field.type,
      widget: field.widget,
      default: field.default,
      min: field.min,
      max: field.max,
      multiple: field.multiple,
      secret: field.secret === true,
      options: field.options,
      allow_custom: field.allow_custom,
      dynamic_options: field.dynamic_options,
      options_depends_on: field.options_depends_on,
      filter_options_by: field.filter_options_by,
      option_labels_key: field.option_labels_key,
      visible_when: field.visible_when,
    })),
    prerequisites: (resolved.prerequisites ?? []).map((prerequisite) => ({
      kind: prerequisite.kind,
      key: prerequisite.key,
      label: prerequisite.label,
      required: prerequisite.required === true,
      hint: prerequisite.hint,
      visible_when: prerequisite.visible_when,
    })),
    setup_steps: catalogSetupSteps(resolved.setup_steps),
    ...(resolved.install_confirm
      ? { install_confirm: resolved.install_confirm }
      : {}),
    ...(importFiles ? { import_files: importFiles } : {}),
    docs: CONNECTOR_INSTALL_DOCS,
  };
}

function catalogSetupSteps(
  steps: Array<{
    title: string;
    body?: string;
    command?: string;
    href?: string;
    visible_when?: ConnectorFieldWhen;
    when_service?: string;
    when_phase?: "missing" | "signed_out" | "ready" | "outdated";
  }> | undefined,
): ConnectorSetupStep[] {
  return (steps ?? []).flatMap((step) => {
    const title = String(step.title ?? "").replace(/\s+/g, " ").trim();
    if (!title) {
      return [];
    }
    const body = step.body?.replace(/\s+/g, " ").trim();
    const command = step.command?.trim();
    const href = safeHttpHref(step.href);
    return [
      {
        title,
        ...(body ? { body } : {}),
        ...(command ? { command } : {}),
        ...(href ? { href } : {}),
        ...(step.visible_when ? { visible_when: step.visible_when } : {}),
        ...(step.when_service?.trim() ? { when_service: step.when_service.trim() } : {}),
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

function safeHttpHref(value: string | undefined): string | undefined {
  const href = value?.trim();
  if (!href) {
    return undefined;
  }
  try {
    const url = new URL(href);
    if (url.protocol === "http:" || url.protocol === "https:") {
      return href;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function connectorAllowsMultiple(
  connectorType: string,
  extras: CatalogDefinition[] = [],
): boolean {
  const item = extras.find((entry) => entry.connector_type === connectorType);
  return item?.singleton !== true;
}

export function connectorCatalog(
  installations: EngineInstallationView[],
  readiness: CatalogReadiness = {},
): ConnectorCatalogItem[] {
  const env = readiness.env ?? process.env;
  const locale = readiness.locale ?? DEFAULT_COPY_LOCALE;
  return (readiness.extras ?? []).map((item) => {
    const definition = item;
    const tables =
      readiness.drivers
        ?.list()
        .find((driver) => driver.connector_type === item.connector_type)
        ?.locales?.() ?? [];
    const instanceCount = installations.filter(
      (installation) => installation.connector_type === item.connector_type,
    ).length;
    const defaults = defaultFieldValues(definition.fields);
    const prerequisites = definition.prerequisites.map((prerequisite) => {
      const service = serviceState(readiness.services, prerequisite.key);
      const hint = resolveCopy(tables, locale, service?.hint) ?? service?.hint ?? prerequisite.hint;
      const ready = prerequisiteReady(prerequisite, env, service);
      const phase = servicePhase(service, ready);
      const requiredVersion = service?.required_version?.trim();
      const foundVersion = service?.found_version?.trim();
      return {
        ...prerequisite,
        ready: phase === "outdated" ? false : ready,
        ...(phase ? { phase } : {}),
        ...(requiredVersion ? { required_version: requiredVersion } : {}),
        ...(foundVersion ? { found_version: foundVersion } : {}),
        hint: typeof hint === "string" ? hint : prerequisite.hint,
      };
    });
    const requiredVisible = prerequisites.filter(
      (prerequisite) =>
        prerequisite.required &&
        matchesWhen(prerequisite.visible_when, defaults),
    );
    return {
      ...definition,
      fields: definition.fields.map((field) => ({
        ...field,
        options: (
          readiness.field_options?.[item.connector_type]?.[field.key] ??
          field.options
        )?.map((option) => ({
          value: option.value,
          label: resolveCopy(tables, locale, option.label) ?? String(option.label),
          ...("kind" in option && option.kind ? { kind: option.kind } : {}),
          ...("title" in option && option.title ? { title: option.title } : {}),
        })),
      })),
      installed: instanceCount > 0,
      instance_count: instanceCount,
      setup_ready: requiredVisible.every((prerequisite) => prerequisite.ready),
      singleton: Boolean(definition.singleton),
      account_support: definition.account_support ?? "unknown",
      identity_scope: definition.identity_scope ?? "unknown",
      prerequisites,
      setup_steps: definition.setup_steps ?? [],
    };
  });
}

export interface EngineInstallationView {
  id: string;
  connector_type: string;
  status: ConnectorInstallationStatus;
  plugin_id?: string;
  plugin_mark?: ConnectorInstallation["plugin_mark"];
  label: string;
  detail: string | null;
  settings: Record<string, string | number | boolean | string[]>;
  syncable: boolean;
  can_reply: boolean;
  can_create: boolean;
  create_with_task: boolean;
  can_pair: boolean;
  channel: string;
  channel_label: string;
  source_mode: "poll" | "webhook" | "hybrid";
  last_push_at?: string;
  /** Newest successful check: sync-state touch, push watermark, or a succeeded attempt. */
  last_checked_at?: string;
  last_attempt: IngestAttempt | null;
  /**
   * Newest hard failure still inside the retained attempt window.
   * Soft misses are not included. Null when that window has none.
   */
  last_hard_failure: IngestAttempt | null;
  pairing_code?: string;
  sync?: SyncProgressView;
}

/** Latest moment we know a check succeeded. Failed attempts do not move this clock. */
export function installationCheckedAt(input: {
  syncTouchAt?: string | null;
  lastPushAt?: string | null;
  attempt?: { status: string; started_at: string; finished_at?: string } | null;
}): string | undefined {
  const stamps: string[] = [];
  if (input.syncTouchAt) {
    stamps.push(input.syncTouchAt);
  }
  if (input.lastPushAt) {
    stamps.push(input.lastPushAt);
  }
  if (input.attempt?.status === "succeeded") {
    stamps.push(input.attempt.finished_at ?? input.attempt.started_at);
  }
  let best: string | undefined;
  let bestMs = Number.NEGATIVE_INFINITY;
  for (const stamp of stamps) {
    const ms = Date.parse(stamp);
    if (!Number.isFinite(ms) || ms < bestMs) {
      continue;
    }
    bestMs = ms;
    best = stamp;
  }
  return best;
}

/**
 * How many recent attempts the installation card may read.
 * Matches ingest-attempt retention. This is not a second fault log.
 */
export const RECENT_ATTEMPT_WINDOW = 64;

/**
 * Same codes as domain `isSyncSoftMiss` and the desktop soft-sync tone.
 * A later success may clear these. They are not a durable fault.
 */
const SOFT_ATTEMPT_CODES = new Set([
  "blob_reservation_conflict",
  "deadline_exceeded",
  "lease_unavailable",
]);

export function isSoftAttemptFailure(errorCode: string | null | undefined): boolean {
  const code = errorCode?.trim();
  return Boolean(code && SOFT_ATTEMPT_CODES.has(code));
}

/** Newest hard failure in a newest-first attempt list. */
export function latestHardFailure(
  attempts: readonly IngestAttempt[],
): IngestAttempt | null {
  return attempts.find(
    (item) => item.status === "failed" && !isSoftAttemptFailure(item.error_code),
  ) ?? null;
}

export async function loadInstallationAttempts(
  store: {
    latestAttempt(id: string): Promise<IngestAttempt | null>;
    listAttempts?(id: string, limit?: number): Promise<IngestAttempt[]>;
  },
  installationId: string,
): Promise<{ latest: IngestAttempt | null; hardFailure: IngestAttempt | null }> {
  const attempts = store.listAttempts
    ? await store.listAttempts(installationId, RECENT_ATTEMPT_WINDOW)
    : compactAttempt(await store.latestAttempt(installationId));
  return {
    latest: attempts[0] ?? null,
    hardFailure: latestHardFailure(attempts),
  };
}

function compactAttempt(attempt: IngestAttempt | null): IngestAttempt[] {
  return attempt ? [attempt] : [];
}

export function toInstallationView(
  installation: ConnectorInstallation,
  lastAttempt: IngestAttempt | null,
  drivers: { get(connectorType: string): ChannelDriver | undefined },
  locale: CopyLocale = DEFAULT_COPY_LOCALE,
  extras?: {
    sync?: SyncProgressView | null;
    lastPushAt?: string;
    syncTouchAt?: string | null;
    hardFailure?: IngestAttempt | null;
  },
): EngineInstallationView {
  const driver = drivers.get(installation.connector_type);
  const { label, detail } = connectorPresentation(
    installation,
    driver,
    process.env,
    locale,
  );
  const capabilities = driver?.capabilities(installation) ?? {
    sync: false,
    reply: false,
    create: false,
  };
  const enabled = installation.status === "enabled";
  const channel = driver?.source ?? installation.connector_type;
  const lastCheckedAt = installationCheckedAt({
    syncTouchAt: extras?.syncTouchAt,
    lastPushAt: extras?.lastPushAt,
    attempt: lastAttempt,
  });
  const hardFailure = extras?.hardFailure !== undefined
    ? extras.hardFailure
    : lastAttempt &&
        lastAttempt.status === "failed" &&
        !isSoftAttemptFailure(lastAttempt.error_code)
      ? lastAttempt
      : null;
  return {
    id: installation.id,
    connector_type: installation.connector_type,
    status: installation.status,
    ...(installation.plugin_id ? { plugin_id: installation.plugin_id } : {}),
    ...(installation.plugin_mark ? { plugin_mark: installation.plugin_mark } : {}),
    label,
    detail,
    settings: installationSettings(
      installation.config,
      driver?.installCatalog?.({ env: process.env }),
    ),
    syncable: enabled && capabilities.sync && installationSyncAllowed(installation),
    can_reply: enabled && capabilities.reply,
    can_create: enabled && capabilities.create,
    create_with_task: enabled && capabilities.create === true && capabilities.create_with_task === true,
    can_pair: enabled && capabilities.pairing_code === true,
    channel,
    channel_label: sourceLabelFromCatalog(
      channel,
      driver?.installCatalog?.(),
      driver?.locales?.() ?? [],
      locale,
    ),
    source_mode: driver?.source_mode ?? "poll",
    ...(extras?.lastPushAt ? { last_push_at: extras.lastPushAt } : {}),
    ...(lastCheckedAt ? { last_checked_at: lastCheckedAt } : {}),
    last_attempt: lastAttempt,
    last_hard_failure: hardFailure,
    ...(extras?.sync ? { sync: extras.sync } : {}),
  };
}

function connectorPresentation(
  installation: ConnectorInstallation,
  driver?: ChannelDriver,
  env: NodeJS.ProcessEnv = process.env,
  locale: CopyLocale = DEFAULT_COPY_LOCALE,
): {
  label: string;
  detail: string | null;
} {
  const tables = driver?.locales?.() ?? [];
  const presented = driver?.presentInstall?.(installation, { env });
  if (presented) {
    return resolveInstallPresentation(presented, tables, locale);
  }
  const extra = driver?.installCatalog?.({ env });
  if (extra?.instance_label) {
    return {
      label: resolveInstallPresentation(
        {
          label: extra.instance_label,
          detail: extra.instance_detail_key
            ? { literal: configString(installation.config, extra.instance_detail_key) ?? "" }
            : null,
        },
        tables,
        locale,
      ).label,
      detail: extra.instance_detail_key
        ? (configString(installation.config, extra.instance_detail_key) ?? null)
        : null,
    };
  }
  return { label: installation.id, detail: null };
}

export function nextPickedChatNames(
  config: Record<string, unknown>,
  streams: Array<{ thread_id?: string | null; label?: string | null }>,
  field?: { key: string; option_labels_key?: string },
): string[] | null {
  const idKey = field?.key;
  const labelKey = field?.option_labels_key;
  if (!idKey || !labelKey) {
    return null;
  }
  const ids = configStringList(config, idKey);
  if (ids.length === 0) {
    return null;
  }
  const existing = configStringList(config, labelKey);
  if (existing.length === ids.length) {
    return null;
  }
  const byTarget = new Map<string, string>();
  for (const stream of streams) {
    const threadId = stream.thread_id?.trim();
    const label = stream.label?.replace(/\s+/g, " ").trim();
    if (!threadId || !label) {
      continue;
    }
    const target = threadId.includes(":")
      ? threadId.slice(threadId.indexOf(":") + 1)
      : threadId;
    if (!target || label === target) {
      continue;
    }
    byTarget.set(target, label);
  }
  const names = ids.map((id) => byTarget.get(id) ?? "");
  return names.every((name) => name.length > 0) ? names : null;
}

export function configStringList(
  config: Record<string, unknown>,
  name: string,
): string[] {
  const value = config[name];
  if (Array.isArray(value)) {
    return value.flatMap((entry) =>
      typeof entry === "string" && entry.trim().length > 0 ? [entry.trim()] : [],
    );
  }
  if (typeof value === "string") {
    return value
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  }
  return [];
}

const SECRET_SETTING_KEYS = new Set([
  "api_key",
  "token",
  "access_token",
  "secret",
  "password",
]);

export function installationSettings(
  config: Record<string, unknown>,
  catalog?: DriverInstallCatalog,
): Record<string, string | number | boolean | string[]> {
  const settings: Record<string, string | number | boolean | string[]> = {};
  const fields = new Map((catalog?.fields ?? []).map((field) => [field.key, field]));
  for (const [key, value] of Object.entries(config)) {
    const field = fields.get(key);
    if (field?.secret || field?.widget === "password" || SECRET_SETTING_KEYS.has(key) || key.endsWith("_token") || key.endsWith("_secret")) {
      continue;
    }
    if (typeof value === "string") {
      settings[key] = value;
    } else if ((typeof value === "number" && Number.isFinite(value)) || typeof value === "boolean") {
      if (field?.type === "number" || field?.type === "boolean") settings[key] = value;
    } else if (
      Array.isArray(value) &&
      value.every((entry) => typeof entry === "string")
    ) {
      settings[key] = catalog?.form_version === 2
        ? value
        : value.join(",");
    }
  }
  return settings;
}

export function configString(
  config: Record<string, unknown>,
  name: string,
): string | undefined {
  const value = config[name];
  return typeof value === "string" && value.trim().length > 0
    ? value
    : undefined;
}

export function matchesWhen(
  when: ConnectorFieldWhen | undefined,
  values: Record<string, unknown>,
): boolean {
  return matchesCatalogFieldWhen(when, values);
}

function defaultFieldValues(fields: ConnectorField[]): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const field of fields) {
    if (field.default !== undefined) {
      values[field.key] = field.default;
    }
  }
  return values;
}

function serviceState(
  services: CatalogReadiness["services"],
  key: string,
): CatalogServiceState | undefined {
  const value = services?.[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value === "boolean") {
    return { ready: value };
  }
  return value;
}

function prerequisiteReady(
  prerequisite: Omit<ConnectorPrerequisite, "ready">,
  env: NodeJS.ProcessEnv,
  service: CatalogServiceState | undefined,
): boolean {
  if (prerequisite.kind === "env") {
    const value = env[prerequisite.key];
    return typeof value === "string" && value.trim().length > 0;
  }
  return service?.ready === true;
}

function servicePhase(
  service: CatalogServiceState | undefined,
  ready: boolean,
): ConnectorPrerequisite["phase"] | undefined {
  if (
    service?.phase === "missing" ||
    service?.phase === "signed_out" ||
    service?.phase === "ready" ||
    service?.phase === "outdated"
  ) {
    return service.phase;
  }
  const key = copyKey(service?.hint);
  if (key === "probe.wrongTarget") return "wrong_target";
  if (
    key === "probe.notInstalled" ||
    key === "probe.cliMissing" ||
    key === "probe.cliVersion"
  ) return "missing";
  if (
    key === "probe.notSignedIn" ||
    key === "probe.webUnauthorized" ||
    key === "probe.clusterUnauthorized"
  ) return "signed_out";
  if (ready) return "ready";
  return undefined;
}

function copyKey(hint: CopyRef | undefined): string | undefined {
  if (typeof hint === "string") return hint;
  if (hint && "key" in hint) return hint.key;
  return undefined;
}
