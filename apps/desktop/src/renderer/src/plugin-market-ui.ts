export type AppPurpose = "chat" | "tasks" | "board" | "tools";
export type ConnectionMode = "none" | "any" | "all";

export type PrimaryAction =
  | "add"
  | "adding"
  | "setup"
  | "open"
  | "accounts"
  | "fix"
  | "restart"
  | "restart_remote"
  | "incompatible"
  | "blocked"
  | "local_only"
  | "machine_only"
  | "starting"
  | "unavailable";

/**
 * Each reload takes a new ticket. A settled npm response paints only for the
 * reload that is still current, so that reload has to schedule its own wait.
 */
export class CatalogLoad {
  private epoch = 0;

  begin(): number {
    this.epoch += 1;
    return this.epoch;
  }

  /** Drop a wait that would paint after this page goes away. */
  retire(): void {
    this.epoch += 1;
  }

  isCurrent(epoch: number): boolean {
    return epoch === this.epoch;
  }
}

/** A catalog still coming from npm needs this reload to join that round. */
export function catalogReloadWaits(refreshing: boolean | undefined): boolean {
  return refreshing === true;
}

/** Pause before another read when the kernel round is still pending or the last read failed. */
export const CATALOG_RECHECK_RETRY_MS = 15_000;

/**
 * How long the open page waits before rereading the catalog.
 * The kernel chooses the time; this page does not start its own registry check.
 * A past time is zero so the first read can run immediately. No time means the round already started.
 */
export function catalogRecheckDelay(recheckAt: number | null | undefined, now: number): number | null {
  if (typeof recheckAt !== "number" || !Number.isFinite(recheckAt)) return null;
  return Math.max(0, recheckAt - now);
}

/** Follow-up wait. A time still in the future is that remainder; a time already passed waits out the retry pause. */
export function nextCatalogRecheckWait(
  recheckAt: number | null | undefined,
  now: number,
  retryMs = CATALOG_RECHECK_RETRY_MS,
): number | null {
  const delay = catalogRecheckDelay(recheckAt, now);
  if (delay === null) return null;
  return delay > 0 ? delay : retryMs;
}

/** Package name, extension id, and previous names are one plugin. A missing alias list is not a different plugin. */
export function sameMarketPlugin(
  left: { id: string; aliases?: readonly string[] | null },
  right: { id: string; aliases?: readonly string[] | null },
): boolean {
  const keys = new Set(marketIdentityKeys(left));
  return marketIdentityKeys(right).some((key) => keys.has(key));
}

function marketIdentityKeys(input: { id: string; aliases?: readonly string[] | null }): string[] {
  return [...new Set([input.id, ...(input.aliases ?? [])].map((item) => item.trim()).filter(Boolean))];
}

/** Copy that belongs to the installed package when the market row did not attach. */
export function installedMarketDescription(
  entry: { summaries?: Record<string, string>; description?: string } | null | undefined,
  locale: string,
): string {
  return localizedAppText(entry?.summaries, locale, entry?.description ?? "");
}

/** Whole-list fallback, one stale app, or no list at all. A refresh still in flight is not a failure. */
export function marketListNotice(
  freshness?: string,
  officialError = false,
  refreshing = false,
): "stale" | "partial" | "unavailable" | null {
  if (refreshing) return null;
  if (freshness === "mixed") return "partial";
  if (freshness === "cached" || freshness === "seed") return "stale";
  if (officialError) return "unavailable";
  return null;
}

export function staleMarketNames(
  plugins: Array<{ id: string; name: string }>,
  staleIds: readonly string[],
  separator: string,
): string {
  const names = new Map(plugins.map((plugin) => [plugin.id, plugin.name]));
  return staleIds.map((id) => names.get(id) || id).join(separator);
}

export function appPurpose(input: {
  purpose?: AppPurpose;
}): AppPurpose {
  return input.purpose ?? "tools";
}

export const PURPOSE_ORDER: AppPurpose[] = ["chat", "tasks", "board", "tools"];

export function localizedAppText(
  values: Record<string, string> | undefined,
  locale: string,
  fallback = "",
): string {
  return localizedValue(values, locale)?.trim() || fallback.trim();
}

export function localizedAppList(
  values: Record<string, string[]> | undefined,
  locale: string,
): string[] {
  return (localizedValue(values, locale) ?? [])
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, 3);
}

function localizedValue<T>(values: Record<string, T> | undefined, locale: string): T | undefined {
  if (!values) return undefined;
  return values[locale] ?? values[locale.split("-")[0]] ?? values.en ?? Object.values(values)[0];
}

export function connectionReady(input: {
  mode: ConnectionMode;
  connectorTypes: string[];
  installedTypes: string[];
}): boolean {
  if (input.mode === "none") return true;
  if (input.connectorTypes.length === 0) return false;
  const installed = new Set(input.installedTypes);
  return input.mode === "all"
    ? input.connectorTypes.every((type) => installed.has(type))
    : input.connectorTypes.some((type) => installed.has(type));
}

export function orderedConnectorTypes(
  connectorTypes: string[],
  primaryConnectorType?: string | null,
): string[] {
  const unique = [...new Set(connectorTypes)];
  if (!primaryConnectorType || !unique.includes(primaryConnectorType)) return unique;
  return [primaryConnectorType, ...unique.filter((type) => type !== primaryConnectorType)];
}

export function directSetupType(
  connectorTypes: string[],
  primaryConnectorType?: string | null,
): string | null {
  const ordered = orderedConnectorTypes(connectorTypes, primaryConnectorType);
  return primaryConnectorType && ordered.includes(primaryConnectorType)
    ? primaryConnectorType
    : ordered.length === 1 ? ordered[0] : null;
}

export function isJargonCopy(line: string): boolean {
  return /内核|插件|npm|plugin|kernel|@[\w.-]+\/[\w.-]+|connector[_\s]?type|完整性|摘要|ECONN|ENOENT|TypeError|status \d+/i.test(line);
}

export function friendlyActionError(text: string | null | undefined, fallback: string): string {
  const trimmed = text?.trim() ?? "";
  if (!trimmed || isJargonCopy(trimmed) || /^(Error|error):/.test(trimmed)) return fallback;
  return trimmed;
}

export function showAppInTab(
  tab: "discover" | "mine",
  added: boolean,
  searching: boolean,
  onKernel = false,
): boolean {
  const mine = added || onKernel;
  if (tab === "mine") return mine;
  return !mine || searching;
}

export function shouldRestartAfterAdd(input: {
  wasAdded: boolean;
  restartRequired: boolean;
  runtimeReady: boolean;
}): boolean {
  if (input.wasAdded) return input.restartRequired;
  return !input.runtimeReady;
}

/** A new install that never became live is still installed. */
export function installNotLiveOutcome(input: {
  mode: string | null | undefined;
  restartPending: boolean;
}): "apply" | "manual" | "installed" | "unavailable" {
  if (input.mode === "unavailable") return "unavailable";
  if (input.mode !== "automatic") return "manual";
  return input.restartPending ? "apply" : "installed";
}

/** One sentence for the pending-update banner. Unavailable is not a restart hint. */
export function pluginApplyStatusKey(mode: string | null | undefined):
  "plugins.applyPrepared" | "plugins.applyUnavailable" | "plugins.remoteRestartHint" {
  if (mode === "automatic") return "plugins.applyPrepared";
  if (mode === "unavailable") return "plugins.applyUnavailable";
  return "plugins.remoteRestartHint";
}

const APPLY_FAILURES = {
  "Work is still active. Apply changes after it finishes.": "plugins.applyCancelledWork",
  "Plugin changes changed during application. Refresh and confirm again.": "plugins.applyFailedChanged",
  "Plugin application timed out. Check the core before retrying.": "plugins.applyFailedTimeout",
  "Core did not become ready in time.": "plugins.applyFailedReady",
  "Core restart did not complete within its recovery budget.": "plugins.applyFailedBudget",
  "Operation belongs to a different core.": "plugins.applyFailedOtherCore",
  "The requested plugin configuration could not be loaded.": "plugins.applyFailedConfig",
} as const;

/** Terminal copy is a product sentence. The operation id is the reference, not the server text. */
export function applyOutcomeMessageKey(operation: { phase: string; error?: string | null }):
  "plugins.applyRolledBack" | "plugins.applyCancelled" | "plugins.applyCancelledWork" | "plugins.applyFailedChanged"
  | "plugins.applyFailedTimeout" | "plugins.applyFailedReady" | "plugins.applyFailedBudget"
  | "plugins.applyFailedOtherCore" | "plugins.applyFailedConfig" | "plugins.actionFailed" {
  if (operation.phase === "rolled_back") return "plugins.applyRolledBack";
  const specific = operation.error && operation.error in APPLY_FAILURES
    ? APPLY_FAILURES[operation.error as keyof typeof APPLY_FAILURES]
    : undefined;
  if (operation.phase === "cancelled") return specific ?? "plugins.applyCancelled";
  if (operation.phase === "failed") return specific ?? "plugins.actionFailed";
  return "plugins.actionFailed";
}

export function isDevLinked(source?: {
  type?: string;
  mode?: string;
} | null): boolean {
  if (!source) return false;
  return source.mode === "link" || source.type === "directory" || source.type === "env";
}

export function isAdded(entry?: { uninstalled?: boolean } | null): boolean {
  return Boolean(entry && !entry.uninstalled);
}

/** Keep the running version visible when the catalog list has not caught up. */
export function historyReleases<T extends { version: string }>(
  releases: readonly T[],
  currentVersion: string,
  fallback: T,
): T[] {
  const current = currentVersion.trim();
  if (!current || releases.some((release) => release.version === current)) {
    return [...releases];
  }
  return [fallback, ...releases];
}

/** A staged update already has the catalog release; the recorded version waits out the stable window. */
export function hasMarketUpdate(input: {
  added: boolean;
  catalogVersion: string;
  installedVersion: string;
  stagedVersion?: string | null;
  behind?: number;
}): boolean {
  if (!input.added) return false;
  const staged = input.stagedVersion?.trim() ?? "";
  const current = staged || input.installedVersion;
  if (compareMarketVersions(input.catalogVersion, current) > 0) return true;
  return (input.behind ?? 0) > 0 && staged.length === 0;
}

/**
 * A local checkout does not take a registry version.
 * Commits published on that checkout still show as an update.
 */
export function marketUpdateVisible(input: {
  source?: { type?: string; mode?: string } | null;
  blocked?: string | null;
  added: boolean;
  catalogVersion: string;
  installedVersion: string;
  stagedVersion?: string | null;
  behind?: number;
}): boolean {
  if (input.blocked) return false;
  if (isDevLinked(input.source)) {
    if (!input.added) return false;
    const staged = input.stagedVersion?.trim() ?? "";
    return (input.behind ?? 0) > 0 && staged.length === 0;
  }
  return hasMarketUpdate(input);
}

function compareMarketVersions(left: string, right: string): number {
  const a = left.split(/[.-]/).map((part) => Number(part) || 0);
  const b = right.split(/[.-]/).map((part) => Number(part) || 0);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function primaryAction(input: {
  kind?: string;
  added: boolean;
  enabled: boolean;
  compatible: boolean;
  blocked?: string | null;
  /** App pages open only on a kernel running on this computer. */
  localOnly?: boolean;
  machineOnly?: boolean;
  busy?: boolean;
  restartPending?: boolean;
  restartRemote?: boolean;
  runtimeFailed?: boolean;
  needsSetup?: boolean;
  needsAttention?: boolean;
  /** Host status of an installed app. Missing means the host has not reported yet. */
  appStatus?: "starting" | "ready" | "unavailable";
}): PrimaryAction {
  if (input.busy) return "adding";
  // Directory restrictions cover installation; existing connectors can still be configured and enabled.
  if (input.blocked && (!input.machineOnly || !input.added || input.localOnly)) {
    return input.localOnly ? "local_only" : input.machineOnly ? "machine_only" : "blocked";
  }
  if (!input.compatible) return "incompatible";
  if (!input.added) return "add";
  if (input.restartPending) {
    if (!input.enabled) return "fix";
    return input.restartRemote ? "restart_remote" : "restart";
  }
  if (!input.enabled || input.runtimeFailed || input.needsAttention) return "fix";
  if (input.needsSetup) return "setup";
  if (input.kind === "app" && input.appStatus === "starting") return "starting";
  if (input.kind === "app" && input.appStatus === "unavailable") return "unavailable";
  return input.kind && input.kind !== "app" ? "accounts" : "open";
}

export type FixKind = "enable" | "reload" | "setup" | "retry" | "restart";

export function fixKind(input: {
  enabled: boolean;
  runtimeFailed?: boolean;
  restartPending?: boolean;
  needsSetup?: boolean;
  needsAttention?: boolean;
}): FixKind {
  if (input.restartPending) return "restart";
  if (!input.enabled) return "enable";
  if (input.runtimeFailed) return "reload";
  if (input.needsSetup) return "setup";
  if (input.needsAttention) return "retry";
  return "reload";
}

export function pickSetupFields<T extends { advanced?: boolean }>(
  fields: T[],
  limit = 3,
): { shown: T[]; extra: T[] } {
  const basic = fields.filter((field) => !field.advanced);
  const advanced = fields.filter((field) => field.advanced);
  return {
    shown: basic.slice(0, limit),
    extra: [...basic.slice(limit), ...advanced],
  };
}

export async function waitUntil(
  check: () => Promise<boolean>,
  options: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? 12_000;
  const intervalMs = options.intervalMs ?? 400;
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return check();
}

export function latestReleaseSummary(
  releases: Array<{ summaries?: Record<string, string>; version: string }>,
  locale: string,
): string | null {
  for (const release of releases) {
    const line = localizedAppText(release.summaries, locale);
    if (line) return line;
  }
  return null;
}

export function localizedReleaseSummaries(
  releases: Array<{ summaries?: Record<string, string>; version: string }>,
  locale: string,
): string[] {
  return releases.flatMap((release) => {
    const line = localizedAppText(release.summaries, locale);
    return line ? [line] : [];
  });
}

/** Only a desktop-owned local kernel can be restarted by this desktop. */
export function canRestartPluginKernel(deployment?: string, desktopMode?: string): boolean {
  return deployment === "local" && desktopMode === "local";
}
