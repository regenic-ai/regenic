import { PluginApplyOutcomeError, type PluginApplyOperation, type PluginApplyPhase } from "../../shared/plugin-apply";
import { usePluginApplication } from "./use-plugin-application";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  installConnector,
  setConnectorStatus,
  uninstallConnector,
  updateConnectorConfig,
  fetchEngine,
  fetchAccountRoutingPreview,
  previewAccountOperation,
  bindOpenAIAccount,
  removeOpenAIAccount,
  type AccountRoutingPreview,
  fetchPluginCatalog,
  fetchPluginState,
  type PluginCatalog,
  installPlugin,
  reloadPlugins,
  retryConnectorQuarantines,
  syncAppPlugins,
  rollbackPlugin,
  setPluginEnabled,
  uninstallPlugin,
  type CatalogPlugin,
  type ManagedPluginEntry,
  type ManagedPluginState,
} from "./api";
import { initialConnectorValues } from "./connector-form";
import type { ConnectorAlert } from "./connector-alerts";
import { ConnectorSettingsForm, PrerequisiteList, visiblePrerequisites } from "./ConnectorSettings";
import { Dialog } from "./Dialog";
import { connectionSetupPlan } from "./connector-setup";
import { appIsOnKernel, kernelSurfaces } from "./installed-apps";
import { installationStatusLabel } from "./format";
import { MoreIcon } from "./Icons";
import { useLocale } from "./LocaleContext";
import {
  PURPOSE_ORDER,
  appPurpose,
  connectionReady,
  directSetupType,
  fixKind,
  friendlyActionError,
  marketUpdateVisible,
  historyReleases,
  installedMarketDescription,
  isAdded,
  isDevLinked,
  latestReleaseSummary,
  localizedAppList,
  catalogRecheckDelay,
  nextCatalogRecheckWait,
  CATALOG_RECHECK_RETRY_MS,
  sameMarketPlugin,
  CatalogLoad,
  catalogReloadWaits,
  marketListNotice,
  staleMarketNames,
  localizedAppText,
  localizedReleaseSummaries,
  orderedConnectorTypes,
  applyOutcomeMessageKey,
  installNotLiveOutcome,
  pluginApplyStatusKey,
  primaryAction,
  showAppInTab,
  waitUntil,
  type AppPurpose,
  type ConnectionMode,
  type FixKind,
  type PrimaryAction,
} from "./plugin-market-ui";
import type { MessageKey } from "../../shared/i18n.ts";
import type { ConnectorCatalogItem, EngineInstallationView, PersonalEngineView } from "./types";

type PluginTab = "discover" | "mine";
type ConfigMode = { kind: "new"; connectorType: string } | { kind: "edit"; installationId: string } | null;
type ConfirmKind = "install" | "disable" | "uninstall" | "rollback" | "fix";
type AddFlow =
  | { step: "working"; row: Row; message: string }
  | { step: "setup"; row: Row; connectorType: string }
  | { step: "done"; row: Row; text: string; openInbox?: boolean; openPage?: { extensionId: string; pageId: string } };

export interface PluginFocus {
  connectorType?: string;
  installationId?: string;
  tab?: "mine";
}

type AccountsTarget = { pluginId: string } | { connectorType: string };

interface PluginsPageProps {
  engine: PersonalEngineView | null;
  focus?: (PluginFocus & { at: number }) | null;
  onChanged?: () => Promise<void>;
  onConfigureInstallation?: (id: string) => void;
  alerts?: ConnectorAlert[];
  onOpenInbox?: () => void;
  onOpenExtension?: (page: { extensionId: string; pageId: string }) => void;
}

interface Row {
  id: string;
  name: string;
  description: string;
  publisher: string;
  official: boolean;
  kind: string;
  categories: string[];
  keywords: string[];
  purpose: AppPurpose;
  iconUrl: string | null;
  catalog: CatalogPlugin | null;
  entry: ManagedPluginEntry | null;
  added: boolean;
  hasUpdate: boolean;
  developing: boolean;
  capabilities: string[];
  dataUse: string;
  connectionMode: ConnectionMode;
  primaryConnectorType: string | null;
}

interface Notice {
  tone: "ok" | "error";
  text: string;
  /** Shown under the sentence, including an operation id for a finished apply. */
  footnote?: string;
  detail?: string;
  retry?: () => Promise<void>;
  configure?: { pluginId: string; connectorType: string; fresh?: boolean };
  openPage?: { extensionId: string; pageId: string };
  openInbox?: boolean;
}

const PURPOSE_KEYS: Record<AppPurpose, MessageKey> = {
  chat: "plugins.groupChat",
  tasks: "plugins.groupTasks",
  board: "plugins.groupBoard",
  tools: "plugins.groupTools",
};

const APPLY_PHASE_KEYS: Record<PluginApplyPhase | "reconnecting", MessageKey> = {
  prepared: "plugins.applyPrepared", draining: "plugins.applyDraining", restarting: "plugins.applyRestarting",
  reconnecting: "plugins.applyReconnecting", verifying: "plugins.applyVerifying", stabilizing: "plugins.applyStabilizing",
  succeeded: "plugins.applySucceeded", rolled_back: "plugins.applyRolledBack", failed: "plugins.actionFailed",
  cancelled: "plugins.applyCancelled",
};

const ACTION_KEYS: Record<PrimaryAction, MessageKey> = {
  add: "plugins.install",
  adding: "plugins.installing",
  setup: "plugins.addConnection",
  open: "plugins.openPage",
  starting: "extension.starting",
  unavailable: "extension.unavailable",
  accounts: "plugins.accounts",
  fix: "plugins.actionFix",
  restart: "plugins.applyNow",
  restart_remote: "plugins.remoteRestartPending",
  incompatible: "plugins.incompatible",
  blocked: "plugins.incompatible",
  local_only: "plugins.localOnly",
  machine_only: "plugins.machineOnly",
};

const CONFIRM_BODY_KEYS: Record<AppPurpose, MessageKey> = {
  chat: "plugins.confirmBodyChat",
  tasks: "plugins.confirmBodyTasks",
  board: "plugins.confirmBodyBoard",
  tools: "plugins.confirmBodyTools",
};

const REMOTE_CONFIRM_BODY_KEYS: Record<AppPurpose, MessageKey> = {
  chat: "plugins.confirmBodyChatRemote",
  tasks: "plugins.confirmBodyTasksRemote",
  board: "plugins.confirmBodyBoardRemote",
  tools: "plugins.confirmBodyToolsRemote",
};

const FIX_HINT_KEYS: Record<FixKind, MessageKey> = {
  enable: "plugins.fixEnable",
  reload: "plugins.fixReload",
  setup: "plugins.fixSetup",
  retry: "plugins.fixRetry",
  restart: "plugins.fixRestart",
};

const FIX_ACTION_KEYS: Record<FixKind, MessageKey> = {
  enable: "plugins.enable",
  reload: "plugins.actionFix",
  setup: "plugins.addConnection",
  retry: "plugins.retry",
  restart: "plugins.applyNow",
};

export function PluginsPage({
  engine,
  focus,
  onChanged,
  onConfigureInstallation,
  alerts = [],
  onOpenInbox,
  onOpenExtension,
}: PluginsPageProps) {
  const { t, locale } = useLocale();
  const [tab, setTab] = useState<PluginTab>("discover");
  const [query, setQuery] = useState("");
  const [detailId, setDetailId] = useState<string | null>(null);
  const [accountsTarget, setAccountsTarget] = useState<AccountsTarget | null>(null);
  const [catalog, setCatalog] = useState<PluginCatalog>({ plugins: [], sources: [] });
  const [state, setState] = useState<ManagedPluginState | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadDetail, setLoadDetail] = useState<string | null>(null);
  const [showLoadDetail, setShowLoadDetail] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [showErrorDetail, setShowErrorDetail] = useState(false);
  const [confirming, setConfirming] = useState<ConfirmKind | null>(null);
  const [pendingRow, setPendingRow] = useState<Row | null>(null);
  const [addFlow, setAddFlow] = useState<AddFlow | null>(null);
  const [setupBusy, setSetupBusy] = useState(false);
  const [setupError, setSetupError] = useState<string | null>(null);
  const [menuId, setMenuId] = useState<string | null>(null);
  const [configMode, setConfigMode] = useState<ConfigMode>(null);
  const [changesOpen, setChangesOpen] = useState(false);
  const [historyRow, setHistoryRow] = useState<Row | null>(null);
  const [hostedApps, setHostedApps] = useState<Array<{
    id: string;
    status: "starting" | "ready" | "unavailable";
    reason?: string;
    pages: Array<{ id: string }>;
  }>>([]);
  const appliedFocus = useRef<number | null>(null);
  const catalogLoad = useRef(new CatalogLoad());
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [applyLaterKey, setApplyLaterKey] = useState<string | null>(null);
  const [applyConfirmIds, setApplyConfirmIds] = useState<string[] | null>(null);
  const canApplyAutomatically = state?.apply_capability?.mode === "automatic";
  const applyStatusKey = pluginApplyStatusKey(state?.apply_capability?.mode);

  const reload = useCallback(async (refresh = false, wait = false) => {
    const epoch = catalogLoad.current.begin();
    const [nextCatalog, nextState] = await Promise.all([
      fetchPluginCatalog(refresh, wait),
      fetchPluginState(),
    ]);
    if (!catalogLoad.current.isCurrent(epoch)) return nextCatalog;
    setCatalog(nextCatalog);
    setState(nextState);
    if (nextState.available) {
      setLoadError(null);
      setLoadDetail(null);
    } else {
      setLoadError(t("plugins.unavailable"));
      setLoadDetail(nextState.error ?? null);
    }
    if (catalogReloadWaits(nextCatalog.refreshing)) {
      void fetchPluginCatalog(false, true).then((settled) => {
        if (!catalogLoad.current.isCurrent(epoch)) return;
        setCatalog(settled);
      }).catch(() => {
        if (!catalogLoad.current.isCurrent(epoch)) return;
        setCatalog((current) => ({ ...current, refreshing: false }));
      });
    }
    return nextCatalog;
  }, [t]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    reload()
      .then(() => {
        if (!cancelled) setLoading(false);
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          setLoadError(t("plugins.unavailable"));
          setLoadDetail(errorText(cause));
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
      catalogLoad.current.retire();
    };
  }, [reload, t]);

  useEffect(() => {
    const delay = catalogRecheckDelay(catalog.recheck_at, Date.now());
    if (delay === null) return;
    let cancelled = false;
    let timer = 0;
    const arm = (waitMs: number) => {
      timer = window.setTimeout(() => {
        void reload(false, true).then((next) => {
          if (cancelled) return;
          const again = nextCatalogRecheckWait(next?.recheck_at, Date.now());
          if (again === null) return;
          arm(again);
        }).catch(() => {
          if (!cancelled) arm(CATALOG_RECHECK_RETRY_MS);
        });
      }, waitMs);
    };
    arm(delay);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [catalog.recheck_at, reload]);

  useEffect(() => {
    if (!menuId) return;
    const close = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setMenuId(null);
    };
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [menuId]);

  const officialError = catalog.sources.some((source) => source.type === "npm" && !source.path && source.error);
  const marketNotice = marketListNotice(catalog.freshness, officialError, catalog.refreshing);
  const staleNames = staleMarketNames(catalog.plugins, catalog.stale_ids ?? [], locale.startsWith("zh") ? "、" : ", ");
  const rows = useMemo(() => buildRows(catalog.plugins, state?.plugins ?? {}, locale), [catalog, state, locale]);
  const installedTypes = useMemo(
    () => new Set((engine?.installations ?? []).map((item) => item.connector_type)),
    [engine],
  );
  const [agentTypes, setAgentTypes] = useState<Set<string>>(new Set());
  const installationsKey = (engine?.installations ?? [])
    .map((item) => `${item.id}:${item.status}`)
    .join(",");
  useEffect(() => {
    if (tab !== "mine") return;
    let cancelled = false;
    void fetchEngine()
      .then((detailed) => {
        if (cancelled) return;
        const ids = new Set(detailed.executor_installations
          .filter((item) => item.status !== "disabled" && item.runs_on)
          .map((item) => item.runs_on));
        setAgentTypes(new Set(detailed.installations
          .filter((item) => ids.has(item.id))
          .map((item) => item.connector_type)));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [tab, installationsKey]);
  const runsTasks = (row: Row) =>
    row.added && (row.entry?.runtime?.connector_types ?? []).some((type) => agentTypes.has(type));
  const onKernel = useCallback((row: Row) => appIsOnKernel(
    row.entry?.runtime?.connector_types ?? [],
    installedTypes,
  ), [installedTypes]);
  const counts = useMemo(() => ({
    mine: rows.filter((row) => row.added || onKernel(row)).length,
    updates: rows.filter((row) => row.hasUpdate).length,
  }), [onKernel, rows]);

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return rows.filter((row) => {
      if (!showAppInTab(tab, row.added, Boolean(needle), onKernel(row))) return false;
      if (!needle) return true;
      return searchableText(row).includes(needle);
    });
  }, [onKernel, query, rows, tab]);

  const groups = useMemo(() => {
    const buckets = new Map<AppPurpose, Row[]>();
    for (const row of visible) {
      const list = buckets.get(row.purpose) ?? [];
      list.push(row);
      buckets.set(row.purpose, list);
    }
    return PURPOSE_ORDER
      .filter((purpose) => buckets.has(purpose))
      .map((purpose) => ({ purpose, rows: buckets.get(purpose)! }));
  }, [visible]);

  const detail = rows.find((row) => row.id === detailId) ?? null;
  const accountsRow = accountsTarget && "pluginId" in accountsTarget
    ? rows.find((row) => row.id === accountsTarget.pluginId) ?? null
    : null;
  const accountTypes = !accountsTarget
    ? []
    : "pluginId" in accountsTarget
      ? (accountsRow?.entry?.runtime?.connector_types ?? [])
      : [accountsTarget.connectorType];
  const accountKinds = accountTypes
    .map((type) => engine?.catalog?.find((item) => item.connector_type === type))
    .filter((item): item is ConnectorCatalogItem => Boolean(item));
  const accountInstallations = (engine?.installations ?? []).filter((item) =>
    accountTypes.includes(item.connector_type),
  );
  const coveredTypes = useMemo(() => {
    const covered = new Set<string>();
    for (const row of rows) {
      if (!row.added && !appIsOnKernel(row.entry?.runtime?.connector_types ?? [], installedTypes)) continue;
      for (const type of row.entry?.runtime?.connector_types ?? []) covered.add(type);
    }
    return covered;
  }, [installedTypes, rows]);
  const kernel = useMemo(() => kernelSurfaces({
    installations: (engine?.installations ?? []).map((item) => ({
      id: item.id,
      connectorType: item.connector_type,
      label: item.label,
      status: item.status,
    })),
    catalog: (engine?.catalog ?? []).map((item) => ({
      connectorType: item.connector_type,
      title: item.title,
    })),
    coveredTypes,
  }), [coveredTypes, engine]);
  const kernelVisible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return kernel;
    return kernel.filter((surface) => surface.name.toLowerCase().includes(needle));
  }, [kernel, query]);
  const restartIds = state?.restart_required ?? [];
  const restartKey = [...restartIds].sort().join("\n");
  const showRestart = restartIds.length > 0 && applyLaterKey !== restartKey;

  useEffect(() => {
    setChangesOpen(false);
  }, [detail?.id]);

  useEffect(() => {
    let active = true;
    void window.regenic?.listExtensions?.().then((items) => {
      if (active) setHostedApps(items);
    });
    const stop = window.regenic?.onExtensionsChanged?.((items) => setHostedApps(items));
    return () => {
      active = false;
      stop?.();
    };
  }, []);

  function askConfirm(kind: ConfirmKind, row: Row): void {
    setPendingRow(row);
    setConfirming(kind);
  }

  useEffect(() => {
    if (!focus || appliedFocus.current === focus.at) return;
    const connectorType = focus.connectorType;
    if (!connectorType) {
      appliedFocus.current = focus.at;
      setTab("mine");
      setDetailId(null);
      setAccountsTarget(null);
      setConfigMode(null);
      return;
    }
    if (loading && rows.length === 0) return;
    appliedFocus.current = focus.at;
    setTab("mine");
    setDetailId(null);
    const row = rows.find((candidate) =>
      candidate.entry?.runtime?.connector_types.includes(connectorType));
    const mode = focus.installationId
      ? { kind: "edit" as const, installationId: focus.installationId }
      : null;
    if (!row) {
      setAccountsTarget({ connectorType });
      setConfigMode(mode);
      return;
    }
    if (focus.installationId) {
      setAccountsTarget({ pluginId: row.id });
      setConfigMode(mode);
      return;
    }
    setAddFlow({ step: "setup", row, connectorType });
  }, [focus, loading, rows]);

  function openSetup(row: Row, connectorType?: string): void {
    const types = row.entry?.runtime?.connector_types ?? [];
    const installed = new Set(installationsFor(row).map((item) => item.connector_type));
    const candidates = row.connectionMode === "all"
      ? types.filter((type) => !installed.has(type))
      : types;
    const type = connectorType ?? directSetupType(candidates, row.primaryConnectorType);
    if (!type) {
      setDetailId(null);
      setAccountsTarget({ pluginId: row.id });
      setConfigMode(null);
      return;
    }
    setAddFlow({ step: "setup", row, connectorType: type });
  }

  function isConnectionReady(row: Row, own = installationsFor(row)): boolean {
    return connectionReady({
      mode: row.connectionMode,
      connectorTypes: row.entry?.runtime?.connector_types ?? [],
      installedTypes: own.map((item) => item.connector_type),
    });
  }

  function installationsFor(row: Row): EngineInstallationView[] {
    const types = row.entry?.runtime?.connector_types ?? [];
    return (engine?.installations ?? []).filter((item) => types.includes(item.connector_type));
  }

  function actionFor(row: Row): PrimaryAction {
    const types = row.entry?.runtime?.connector_types ?? [];
    const own = installationsFor(row);
    const compatible = !row.catalog || row.catalog.releases.some((release) => release.compatible);
    return primaryAction({
      kind: row.kind,
      added: row.added,
      enabled: Boolean(row.entry?.enabled),
      compatible,
      blocked: row.catalog?.install_blocked,
      localOnly: row.catalog?.local_only,
      machineOnly: row.catalog?.source.type === "directory",
      busy: busy === `install:${row.id}` || busy === `toggle:${row.id}` || busy === `fix:${row.id}`
        || (addFlow?.step === "working" && addFlow.row.id === row.id),
      restartPending: restartIds.includes(row.id),
      restartRemote: !canApplyAutomatically,
      runtimeFailed: row.entry?.runtime?.status === "failed",
      needsSetup: row.added && row.connectionMode !== "none" && types.length > 0 && !isConnectionReady(row, own),
      needsAttention: own.some((item) => item.status === "needs_attention"),
      appStatus: row.kind === "app" ? hostedApp(row, hostedApps)?.status : undefined,
    });
  }

  async function run(label: string, action: () => Promise<void>): Promise<boolean> {
    setBusy(label);
    setNotice(null);
    setShowErrorDetail(false);
    try {
      await action();
      await reload();
      await syncAppPlugins();
      await onChanged?.();
      return true;
    } catch (cause) {
      setAddFlow((current) => current?.step === "working" ? null : current);
      setNotice({
        tone: "error",
        text: t(label.startsWith("install:") ? "plugins.addFailed" : "plugins.actionFailed"),
        detail: errorText(cause),
        retry: () => run(label, action).then(() => undefined),
      });
      return false;
    } finally {
      setBusy(null);
      setConfirming(null);
      setPendingRow(null);
    }
  }

  async function runtimeTypesOf(row: Row): Promise<string[]> {
    const stateNow = await fetchPluginState();
    return Object.entries(stateNow.plugins).find(([id, entry]) => samePlugin(
      { id: row.id, aliases: row.catalog?.legacy_ids },
      { id, aliases: entry.aliases },
    ))?.[1]?.runtime?.connector_types ?? [];
  }

  async function waitForRuntime(row: Row, afterRestart = false): Promise<string[]> {
    if (afterRestart) {
      await waitUntil(async () => {
        try {
          return (await fetchPluginState()).available;
        } catch {
          return false;
        }
      }, { timeoutMs: 20_000 });
    }
    let types: string[] = [];
    await waitUntil(async () => {
      try {
        if (row.kind === "app") {
          const page = matchingAppPage(row, await window.regenic?.listExtensions?.() ?? []);
          return Boolean(page);
        }
        types = await runtimeTypesOf(row);
        if (types.length === 0) return false;
        const engineNow = await fetchEngine({ detailed: false });
        return types.some((type) => engineNow.catalog?.some((item) => item.connector_type === type));
      } catch {
        return false;
      }
    }, { timeoutMs: afterRestart ? 20_000 : 12_000 });
    return types.length > 0 ? types : runtimeTypesOf(row).catch(() => []);
  }

  async function install(row: Row, version?: string): Promise<void> {
    setConfirming(null);
    setPendingRow(null);
    setAddFlow({ step: "working", row, message: t("plugins.installing") });
    let next: AddFlow | "accounts" | "failed" | null = null;
    const ok = await run(`install:${row.id}`, async () => {
      const wasAdded = row.added;
      const result = await installPlugin(row.id, version);
      await reloadPlugins().catch(() => undefined);
      await syncAppPlugins();
      const pending = await fetchPluginState().catch(() => undefined);
      const mode = pending?.apply_capability?.mode ?? state?.apply_capability?.mode;
      const restartListed = pending
        ? (pending.restart_required ?? []).some((id) => samePlugin(
          { id: row.id, aliases: row.catalog?.legacy_ids },
          { id, aliases: pending.plugins[id]?.aliases },
        ))
        : result.restart_required;
      if (restartListed) {
        next = { step: "done", row, text: t(pluginApplyStatusKey(mode)) };
        return;
      }
      let types = await waitForRuntime(row);
      let appPage = row.kind === "app"
        ? matchingAppPage(row, await window.regenic?.listExtensions?.() ?? [])
        : null;
      const runtimeReady = row.kind === "app" ? Boolean(appPage) : types.length > 0;
      if (!wasAdded && !runtimeReady) {
        const outcome = installNotLiveOutcome({ mode, restartPending: false });
        next = {
          step: "done",
          row,
          text: t(outcome === "installed" ? "plugins.installedNotLive" : pluginApplyStatusKey(mode), { name: row.name }),
        };
        return;
      }
      const settled = row.connectionMode === "none" ? null : await settleInstalledPlugin(row, types);
      if (settled && !settled.ready) {
        const type = directSetupType(settled.guidedTypes, row.primaryConnectorType);
        if (type) {
          next = { step: "setup", row, connectorType: type };
        } else if (settled.guidedTypes.length > 0) {
          next = "accounts";
        } else {
          next = { step: "done", row, text: t("plugins.installedNotLive", { name: row.name }) };
        }
        return;
      }
      const text = settled?.created
        ? t("plugins.configuredNotice", { name: row.name })
        : row.added
          ? t("plugins.updatedNotice", { name: row.name, version: result.version })
          : t("plugins.installedAppNotice", { name: row.name });
      next = {
        step: "done",
        row,
        text,
        openPage: appPage ?? undefined,
        openInbox: row.kind !== "app" && Boolean(settled?.created),
      };
    });
    if (!ok) return;
    setTab("mine");
    if (next === "accounts") {
      setAddFlow(null);
      setDetailId(null);
      setAccountsTarget({ pluginId: row.id });
      setConfigMode(null);
      return;
    }
    if (next === "failed") {
      setAddFlow(null);
      setNotice({
        tone: "error",
        text: t("plugins.addFailed"),
        retry: () => install(row),
      });
      return;
    }
    if (next) setAddFlow(next);
  }

  async function settleInstalledPlugin(row: Row, types: string[]): Promise<{
    created: boolean;
    ready: boolean;
    guidedTypes: string[];
  }> {
    const engineNow = await fetchEngine({ detailed: false });
    let created = false;
    const installedTypes = new Set(
      (engineNow.installations ?? []).map((item) => item.connector_type),
    );
    const guidedTypes: string[] = [];
    for (const type of orderedConnectorTypes(types, row.primaryConnectorType)) {
      const kind = engineNow.catalog?.find((item) => item.connector_type === type);
      if (!kind) continue;
      if (installedTypes.has(type)) {
        created = true;
        if (row.connectionMode === "any") break;
        continue;
      }
      const plan = connectionSetupPlan(kind);
      if (plan.action === "install") {
        try {
          await installConnector(type, plan.config);
          created = true;
          installedTypes.add(type);
          if (row.connectionMode === "any") break;
        } catch {
          guidedTypes.push(type);
        }
        continue;
      }
      guidedTypes.push(type);
    }
    return {
      created,
      ready: connectionReady({
        mode: row.connectionMode,
        connectorTypes: types,
        installedTypes: [...installedTypes],
      }),
      guidedTypes,
    };
  }

  async function toggle(row: Row, enabled: boolean): Promise<void> {
    await run(`toggle:${row.id}`, async () => {
      await setPluginEnabled(row.id, enabled);
    });
  }

  async function updateAll(): Promise<void> {
    const targets = rows.filter((row) => row.hasUpdate);
    await run("updateAll", async () => {
      for (const row of targets) {
        await installPlugin(row.id, row.catalog?.version);
      }
      await reloadPlugins().catch(() => undefined);
      const stateNow = await fetchPluginState();
      if ((stateNow.restart_required ?? []).length > 0) {
        setNotice({ tone: "ok", text: t(pluginApplyStatusKey(stateNow.apply_capability?.mode)) });
        return;
      }
      setNotice({ tone: "ok", text: t("plugins.updateAllDone", { count: targets.length }) });
    });
  }

  async function rollback(row: Row, confirmed = false): Promise<void> {
    await run(`rollback:${row.id}`, async () => {
      await rollbackPlugin(row.id, confirmed);
      const next = await fetchPluginState();
      await reload();
      if ((next.restart_required ?? []).length > 0) {
        setApplyLaterKey(null);
        if (next.apply_capability?.mode !== "automatic") {
          setNotice({ tone: "ok", text: t(pluginApplyStatusKey(next.apply_capability?.mode)) });
        }
        return;
      }
      setNotice({ tone: "ok", text: t("plugins.rolledBack", { name: row.name }) });
    });
  }

  async function uninstall(row: Row): Promise<void> {
    await run(`uninstall:${row.id}`, async () => {
      await uninstallPlugin(row.id, false);
      setNotice({ tone: "ok", text: t("plugins.uninstalledNotice", { name: row.name }) });
      if (detailId === row.id) setDetailId(null);
      if (accountsTarget && "pluginId" in accountsTarget && accountsTarget.pluginId === row.id) {
        setAccountsTarget(null);
      }
    });
  }

  const reportApplication = useCallback((error?: unknown) => {
    if (error instanceof PluginApplyOutcomeError) {
      rememberApplyOutcome(error.operation);
      setNotice({ tone: "error", ...applyOutcomeCopy(error.operation, t) });
      void Promise.allSettled([reload(), onChanged?.()]);
      return;
    }
    if (error !== undefined) {
      setNotice({ tone: "error", text: t("plugins.actionFailed"), detail: errorText(error) });
      return;
    }
    setNotice({ tone: "ok", text: t("plugins.applySucceeded") });
    void Promise.allSettled([reload(), onChanged?.()]);
  }, [reload, onChanged, t]);
  const { phase: applyPhase, running: applying, apply } = usePluginApplication({
    activeOperation: state?.active_operation,
    onResult: reportApplication,
  });

  useEffect(() => {
    const operation = state?.latest_operation;
    if (!operation || state?.active_operation || !["failed", "rolled_back", "cancelled"].includes(operation.phase)) return;
    const seenKey = `regenic-plugin-apply-seen:${operation.id}`;
    try {
      if (window.sessionStorage.getItem(seenKey)) return;
    } catch { /* A blocked session store still shows the result this time. */ }
    rememberApplyOutcome(operation);
    setNotice({ tone: "error", ...applyOutcomeCopy(operation, t) });
  }, [state?.active_operation, state?.latest_operation?.id, state?.latest_operation?.phase, state?.latest_operation?.error, t]);

  function askApply(): void {
    if (!canApplyAutomatically) {
      setNotice({ tone: "ok", text: t(applyStatusKey) });
      return;
    }
    if (restartIds.length === 0) return;
    setApplyConfirmIds([...restartIds]);
  }

  async function submitApply(confirmedIds: string[]): Promise<void> {
    setApplyConfirmIds(null);
    await apply((ids) => {
      const same = ids.length === confirmedIds.length
        && [...ids].sort().join("\n") === [...confirmedIds].sort().join("\n");
      if (!same) {
        setNotice({ tone: "error", text: t("plugins.applyListChanged") });
        return false;
      }
      return true;
    });
  }

  function pluginLabel(id: string): string {
    return rows.find((row) => samePlugin(
      { id: row.id, aliases: row.catalog?.legacy_ids },
      { id, aliases: state?.plugins[id]?.aliases },
    ))?.name || id;
  }

  function rowFixKind(row: Row) {
    const types = row.entry?.runtime?.connector_types ?? [];
    const own = installationsFor(row);
    return fixKind({
      enabled: Boolean(row.entry?.enabled),
      runtimeFailed: row.entry?.runtime?.status === "failed",
      restartPending: Boolean(row.entry?.enabled) && restartIds.includes(row.id),
      needsSetup: row.added && row.connectionMode !== "none" && types.length > 0 && !isConnectionReady(row, own),
      needsAttention: own.some((item) => item.status === "needs_attention"),
    });
  }

  async function runFix(row: Row): Promise<void> {
    const kind = rowFixKind(row);
    if (kind === "enable") {
      await toggle(row, true);
      return;
    }
    if (kind === "restart") {
      askApply();
      return;
    }
    if (kind === "setup") {
      openSetup(row);
      return;
    }
    await run(`fix:${row.id}`, async () => {
      if (kind === "retry") {
        const types = row.entry?.runtime?.connector_types ?? [];
        const own = (engine?.installations ?? []).filter((item) =>
          types.includes(item.connector_type) && item.status === "needs_attention");
        for (const item of own) {
          await setConnectorStatus(item.id, "enabled");
          await retryConnectorQuarantines(item.id).catch(() => undefined);
        }
        return;
      }
      await reloadPlugins();
      const types = await waitForRuntime(row);
      const stateNow = await fetchPluginState();
      const entry = Object.entries(stateNow.plugins).find(([id, item]) => samePlugin(
        { id: row.id, aliases: row.catalog?.legacy_ids },
        { id, aliases: item.aliases },
      ))?.[1];
      if (entry?.runtime?.status === "failed" || (row.kind !== "app" && types.length === 0)) {
        if (canApplyAutomatically) {
          askApply();
          return;
        }
        setNotice({ tone: "ok", text: t(applyStatusKey) });
      }
    });
    setAddFlow(null);
  }

  function openAccounts(row: Row): void {
    setMenuId(null);
    setDetailId(null);
    setConfigMode(null);
    setAccountsTarget({ pluginId: row.id });
  }

  function runPrimary(row: Row): void {
    const action = actionFor(row);
    if (action === "add") {
      askConfirm("install", row);
      return;
    }
    if (action === "setup") {
      openSetup(row);
      return;
    }
    if (action === "accounts") {
      openAccounts(row);
      return;
    }
    if (action === "open") {
      void (async () => {
        await window.regenic?.syncExtensions?.();
        const page = matchingAppPage(row, await window.regenic?.listExtensions?.() ?? []);
        if (page) onOpenExtension?.(page);
        else setNotice({ tone: "error", text: t("extension.unavailable") });
      })();
      return;
    }
    if (action === "fix") {
      const kind = rowFixKind(row);
      if (kind === "setup") {
        openSetup(row);
        return;
      }
      askConfirm("fix", row);
      return;
    }
    if (action === "restart") {
      askApply();
    }
  }

  const confirmRow = confirming && pendingRow ? pendingRow : null;
  const confirmConnections = confirmRow
    ? (engine?.installations ?? []).filter((item) =>
      (confirmRow.entry?.runtime?.connector_types ?? []).includes(item.connector_type)).length
    : 0;

  return (
    <div className="page page-wide plugins-page">
      <header className="page-hero plugins-hero">
        <div>
          <h1>{t("plugins.title")}</h1>
          <p className="page-lead">{t("plugins.lead")}</p>
        </div>
      </header>

      <div className="plugins-toolbar">
        <div className="page-tabs" role="tablist" aria-label={t("plugins.title")}>
          <button type="button" role="tab" aria-selected={tab === "discover"} className={tab === "discover" ? "active" : ""} onClick={() => setTab("discover")}>
            {t("plugins.discover")}
          </button>
          <button type="button" role="tab" aria-selected={tab === "mine"} className={tab === "mine" ? "active" : ""} onClick={() => setTab("mine")}>
            {t("plugins.mine")}
            {counts.mine + kernel.length > 0 ? <span className="page-tab-count">{counts.mine + kernel.length}</span> : null}
            {counts.updates > 0 ? <span className="plugins-dot" aria-label={t("plugins.updates")} /> : null}
          </button>
        </div>
        <div className="plugins-toolbar-end">
          <div className="plugins-search">
            <SearchIcon />
            <input
              value={query}
              placeholder={t("plugins.searchPlaceholder")}
              aria-label={t("plugins.searchPlaceholder")}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
          <button
            type="button"
            className={`ghost plugins-icon-btn${loading ? " is-loading" : ""}`}
            disabled={loading}
            aria-label={t("plugins.refresh")}
            title={t("plugins.refresh")}
            onClick={() => {
              setLoading(true);
              void reload(true)
                .catch((cause: unknown) => {
                  setLoadError(t("plugins.unavailable"));
                  setLoadDetail(errorText(cause));
                })
                .finally(() => setLoading(false));
            }}
          >
            <RefreshIcon />
          </button>
        </div>
      </div>

      {applyConfirmIds ? (
        <Dialog
          title={t("plugins.applyConfirmTitle")}
          closeLabel={t("plugins.cancel")}
          onClose={() => { if (!applying) setApplyConfirmIds(null); }}
          actions={(
            <>
              <button type="button" className="ghost" disabled={applying} onClick={() => setApplyConfirmIds(null)}>{t("plugins.cancel")}</button>
              <button type="button" className="primary" disabled={applying} onClick={() => void submitApply(applyConfirmIds)}>{t("plugins.applyNow")}</button>
            </>
          )}
        >
          <p>{t("plugins.applyConfirmLead")}</p>
          <ul className="plugins-changes">
            {applyConfirmIds.map((id) => <li key={id}>{pluginLabel(id)}</li>)}
          </ul>
          <p>{t("plugins.applyConfirmSources")}</p>
        </Dialog>
      ) : null}

      {applyPhase ? <div className="plugins-banner" role="status"><span>{t(APPLY_PHASE_KEYS[applyPhase])}</span></div> : null}
      {showRestart && !applyPhase ? (
        <div className="plugins-banner" role="status">
          <span>{t(applyStatusKey)}</span>
          {canApplyAutomatically ? (
            <div className="plugins-banner-actions">
              <button type="button" className="primary" disabled={applying} onClick={() => askApply()}>
                {t("plugins.applyNow")}
              </button>
              <button type="button" className="ghost" disabled={applying} onClick={() => setApplyLaterKey(restartKey)}>
                {t("plugins.restartLater")}
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      {notice ? (
        <div className={`plugins-notice ${notice.tone}`} role="status">
          <div>
            <p>{notice.text}</p>
            {notice.footnote?.split("\n").map((line, index) => (
              <p key={index} className="plugins-error-detail">{line}</p>
            ))}
            {notice.detail && notice.tone === "error" ? (
              showErrorDetail ? <p className="plugins-error-detail">{notice.detail}</p> : null
            ) : null}
          </div>
          <div className="plugins-banner-actions">
            {notice.openInbox && onOpenInbox ? (
              <button type="button" className="primary" onClick={() => { onOpenInbox(); setNotice(null); }}>
                {t("plugins.openPage")}
              </button>
            ) : null}
            {notice.openPage ? (
              <button type="button" className="primary" onClick={() => { onOpenExtension?.(notice.openPage!); setNotice(null); }}>
                {t("plugins.openPage")}
              </button>
            ) : null}
            {notice.configure ? (
              <button
                type="button"
                className="primary"
                onClick={() => {
                  const row = rows.find((candidate) => candidate.id === notice.configure!.pluginId);
                  if (row) openSetup(row, notice.configure!.connectorType);
                  setNotice(null);
                }}
              >
                {t("plugins.addConnection")}
              </button>
            ) : null}
            {notice.retry ? (
              <button type="button" className="primary" onClick={() => void notice.retry?.()}>
                {t("plugins.retry")}
              </button>
            ) : null}
            {notice.detail && notice.tone === "error" ? (
              <button type="button" className="ghost" onClick={() => setShowErrorDetail((open) => !open)}>
                {t("plugins.errorDetail")}
              </button>
            ) : null}
            <button type="button" className="ghost" aria-label={t("plugins.dismiss")} onClick={() => setNotice(null)}>
              ×
            </button>
          </div>
        </div>
      ) : null}

      {catalog.refreshing ? (
        <div className="plugins-notice plugins-banner" role="status">
          <p>{t("plugins.marketRefreshing")}</p>
        </div>
      ) : null}

      {marketNotice ? (
        <div
          className={marketNotice === "unavailable" ? "plugins-notice error" : "plugins-notice plugins-banner"}
          role={marketNotice === "unavailable" ? "alert" : "status"}
        >
          <p>{marketNotice === "partial"
            ? t("plugins.marketStalePartial", { names: staleNames })
            : marketNotice === "stale"
              ? t("plugins.marketStale")
              : t("plugins.unavailable")}</p>
          <div className="plugins-banner-actions">
            <button
              type="button"
              className="primary"
              onClick={() => {
                void reload(true).catch((cause: unknown) => {
                  setLoadError(t("plugins.unavailable"));
                  setLoadDetail(errorText(cause));
                });
              }}
            >
              {t("plugins.retry")}
            </button>
          </div>
        </div>
      ) : null}

      {loadError ? (
        <div className="plugins-notice error" role="alert">
          <div>
            <p>{loadError}</p>
            {showLoadDetail && loadDetail ? <p className="plugins-error-detail">{loadDetail}</p> : null}
          </div>
          <div className="plugins-banner-actions">
            <button type="button" className="primary" onClick={() => void reload()}>{t("plugins.retry")}</button>
            {loadDetail ? (
              <button type="button" className="ghost" onClick={() => setShowLoadDetail((open) => !open)}>
                {t("plugins.errorDetail")}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {tab === "mine" && counts.updates > 0 ? (
        <div className="plugins-update-bar">
          <span>{t("plugins.updateBar", { count: counts.updates })}</span>
          <button type="button" className="ghost" disabled={busy === "updateAll"} onClick={() => void updateAll()}>
            {busy === "updateAll" ? t("plugins.updatingAll") : t("plugins.updateAll")}
          </button>
        </div>
      ) : null}

      {loading && rows.length === 0 ? <p className="plugins-empty">{t("plugins.loading")}</p> : null}

      {!loading && visible.length === 0 && (tab !== "mine" || kernelVisible.length === 0) ? (
        <div className="plugins-empty-card">
          {tab === "mine" ? (
            <>
              <p>{t("plugins.emptyInstalled")}</p>
              <p className="muted">{t("plugins.emptyInstalledHint")}</p>
              <button type="button" className="primary" onClick={() => setTab("discover")}>
                {t("plugins.goDiscover")}
              </button>
            </>
          ) : query.trim() ? (
            <p>{t("plugins.emptyMarket")}</p>
          ) : counts.mine + kernel.length > 0 ? (
            <>
              <p>{t("plugins.emptyDiscoverAdded")}</p>
              <button type="button" className="primary" onClick={() => setTab("mine")}>
                {t("plugins.goMine")}
              </button>
            </>
          ) : (
            <p>{t("plugins.emptyMarket")}</p>
          )}
        </div>
      ) : null}

      {groups.map((group) => (
        <section key={group.purpose} className="plugins-section">
          <h2>{t(PURPOSE_KEYS[group.purpose])}</h2>
          <div className="plugins-grid">
            {group.rows.map((row) => {
              const action = actionFor(row);
              const showUpdate = row.hasUpdate && (action === "open" || action === "accounts") && !row.catalog?.install_blocked;
              return (
                <article key={row.id} className={`plugins-card${detail?.id === row.id ? " active" : ""}`}>
                  <button type="button" className="plugins-card-main" onClick={() => { setAccountsTarget(null); setDetailId(row.id); }}>
                    <PluginIcon purpose={row.purpose} iconUrl={row.iconUrl} />
                    <span className="plugins-card-copy">
                      <span className="plugins-card-title">
                        {row.name}
                        {row.official ? <OfficialMark label={t("plugins.verifiedBy")} /> : null}
                        {row.developing ? <span className="plugins-dev">{t("plugins.devBadge")}</span> : null}
                        {tab === "mine" && runsTasks(row) ? (
                          <span className="plugins-agent" title={t("plugins.agentBadgeHint")}>
                            {t("plugins.agentBadge")}
                          </span>
                        ) : null}
                      </span>
                      <span className="plugins-card-desc">{row.description || t("plugins.noDescription")}</span>
                    </span>
                  </button>
                  <div className="plugins-card-foot">
                    <button
                      type="button"
                      className={showUpdate ? "ghost" : "primary"}
                      disabled={applying || action === "adding" || action === "incompatible" || action === "blocked" || action === "local_only" || action === "machine_only" || action === "restart_remote" || action === "starting" || action === "unavailable"}
                      title={action === "local_only" ? t("plugins.localOnlyHint") : action === "machine_only" ? t("plugins.machineRemoteHint") : action === "restart_remote" ? t(applyStatusKey) : undefined}
                      onClick={() => runPrimary(row)}
                    >
                      {actionLabel(action, row, t)}
                    </button>
                    {showUpdate ? (
                      <button
                        type="button"
                        className="ghost"
                        disabled={busy === `install:${row.id}`}
                        onClick={() => askConfirm("install", row)}
                      >
                        {t("plugins.update")}
                      </button>
                    ) : null}
                    {!row.added && onKernel(row) && (row.entry?.runtime?.connector_types.length ?? 0) > 0 ? (
                      <button
                        type="button"
                        className="ghost"
                        onClick={() => openAccounts(row)}
                      >
                        {t("plugins.accounts")}
                      </button>
                    ) : null}
                    {row.added ? (
                      <div className="plugins-more" ref={menuId === row.id ? menuRef : undefined}>
                        <button
                          type="button"
                          className="plugins-more-btn"
                          aria-label={t("plugins.more")}
                          aria-haspopup="menu"
                          aria-expanded={menuId === row.id}
                          onClick={() => setMenuId((current) => current === row.id ? null : row.id)}
                        >
                          <MoreIcon />
                        </button>
                        {menuId === row.id ? (
                          <div className="plugins-menu" role="menu">
                            {row.hasUpdate && !row.catalog?.install_blocked ? (
                              <button type="button" role="menuitem" onClick={() => { setMenuId(null); askConfirm("install", row); }}>
                                {t("plugins.update")}
                              </button>
                            ) : null}
                            {row.kind !== "app" && (row.entry?.runtime?.connector_types.length ?? 0) > 0 ? (
                              <button type="button" role="menuitem" onClick={() => openAccounts(row)}>
                                {t("plugins.accounts")}
                              </button>
                            ) : null}
                            {(row.catalog?.releases.length ?? 0) > 1 ? (
                              <button type="button" role="menuitem" onClick={() => { setMenuId(null); setHistoryRow(row); }}>
                                {t("plugins.history")}
                              </button>
                            ) : null}
                            {row.entry?.enabled ? (
                              <button type="button" role="menuitem" onClick={() => { setMenuId(null); askConfirm("disable", row); }}>
                                {t("plugins.disable")}
                              </button>
                            ) : (
                              <button type="button" role="menuitem" onClick={() => { setMenuId(null); void toggle(row, true); }}>
                                {t("plugins.enable")}
                              </button>
                            )}
                            {row.entry?.rollback ? (
                              <button type="button" role="menuitem" onClick={() => { setMenuId(null); askConfirm("rollback", row); }}>
                                {t("plugins.rollback")}
                              </button>
                            ) : null}
                            {row.entry && row.entry.source.type !== "env" && row.entry.source.type !== "builtin" ? (
                              <button type="button" role="menuitem" className="danger" onClick={() => { setMenuId(null); askConfirm("uninstall", row); }}>
                                {t("plugins.uninstall")}
                              </button>
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      ))}

      {tab === "mine" && kernelVisible.length > 0 ? (
        <section className="plugins-section">
          <h2>{t("plugins.onKernel")}</h2>
          <div className="plugins-grid">
            {kernelVisible.map((surface) => {
              const connectorType = surface.connectorType;
              return (
              <article key={surface.key} className="plugins-card">
                <div className="plugins-card-main">
                  <PluginIcon purpose="tools" />
                  <span className="plugins-card-copy">
                    <span className="plugins-card-title">{surface.name}</span>
                    <span className="plugins-card-desc">{t("plugins.onKernelHint")}</span>
                  </span>
                </div>
                {connectorType ? (
                  <div className="plugins-card-foot">
                    <button
                      type="button"
                      className="primary"
                      onClick={() => {
                        setDetailId(null);
                        setAccountsTarget({ connectorType });
                        setConfigMode(null);
                      }}
                    >
                      {t("plugins.accounts")}
                    </button>
                  </div>
                ) : null}
              </article>
              );
            })}
          </div>
        </section>
      ) : null}

      {detail && !addFlow && !accountsTarget && !historyRow ? (
        <PluginDrawer
          row={detail}
          action={actionFor(detail)}
          restartPending={restartIds.includes(detail.id)}
          restartHint={t(applyStatusKey)}
          changesOpen={changesOpen}
          onToggleChanges={() => setChangesOpen((open) => !open)}
          onClose={() => { setDetailId(null); setConfigMode(null); }}
          onPrimary={() => runPrimary(detail)}
        />
      ) : null}

      {confirmRow && confirming ? (
        <Dialog
          title={confirming === "install"
            ? t(confirmRow.hasUpdate ? "plugins.confirmUpdateTitle" : "plugins.confirmTitle", { name: confirmRow.name })
            : confirming === "disable"
              ? t("plugins.disable")
              : confirming === "rollback"
                ? t("plugins.rollback")
                : confirming === "fix"
                  ? t("plugins.actionFix")
                  : t("plugins.uninstall")}
          closeLabel={t("plugins.cancel")}
          onClose={() => { setConfirming(null); setPendingRow(null); }}
          actions={confirming === "uninstall" && confirmConnections > 0 ? (
            <button type="button" className="ghost" onClick={() => { setConfirming(null); setPendingRow(null); }}>{t("plugins.cancel")}</button>
          ) : (
            <>
              <button type="button" className="ghost" onClick={() => { setConfirming(null); setPendingRow(null); }}>{t("plugins.cancel")}</button>
              <button
                type="button"
                className={confirming === "uninstall" ? "primary danger" : "primary"}
                disabled={Boolean(busy)}
                onClick={() => {
                  if (confirming === "install") void install(confirmRow, confirmRow.catalog?.version);
                  if (confirming === "disable") void toggle(confirmRow, false);
                  if (confirming === "rollback") void rollback(confirmRow, true);
                  if (confirming === "uninstall") void uninstall(confirmRow);
                  if (confirming === "fix") {
                    setConfirming(null);
                    setPendingRow(null);
                    void runFix(confirmRow);
                  }
                }}
              >
                {confirming === "install"
                  ? (busy === `install:${confirmRow.id}`
                    ? t("plugins.installing")
                    : confirmRow.hasUpdate ? t("plugins.update") : t("plugins.install"))
                  : confirming === "disable"
                    ? t("plugins.disable")
                    : confirming === "rollback"
                      ? t("plugins.rollback")
                      : confirming === "fix"
                        ? t(FIX_ACTION_KEYS[rowFixKind(confirmRow)])
                        : t("plugins.uninstall")}
              </button>
            </>
          )}
        >
          <p className="dialog-lead">
            {confirming === "install"
              ? confirmRow.dataUse || t((state?.deployment === "server" ? REMOTE_CONFIRM_BODY_KEYS : CONFIRM_BODY_KEYS)[confirmRow.purpose])
              : null}
            {confirming === "disable" ? t("plugins.confirmDisable", { name: confirmRow.name, count: confirmConnections }) : null}
            {confirming === "rollback" ? t("plugins.confirmRollback", { name: confirmRow.name }) : null}
            {confirming === "fix" ? t(FIX_HINT_KEYS[rowFixKind(confirmRow)]) : null}
            {confirming === "uninstall" && confirmConnections > 0
              ? t("plugins.uninstallBlocked", { count: confirmConnections })
              : confirming === "uninstall"
                ? t("plugins.confirmUninstall", { name: confirmRow.name })
                : null}
          </p>
          {confirming === "install" ? (
            <p className="dialog-lead">
              {confirmRow.official
                ? t("plugins.confirmOfficial")
                : t("plugins.confirmThirdParty", { publisher: confirmRow.publisher || t("plugins.unknownPublisher") })}
            </p>
          ) : null}
        </Dialog>
      ) : null}

      {addFlow ? (
        <Dialog
          title={addFlow.row.name}
          wide={addFlow.step === "setup"}
          closeLabel={t("plugins.cancel")}
          dismissible={addFlow.step !== "working"}
          onClose={addFlow.step === "working" ? undefined : () => {
            setTab("mine");
            setAddFlow(null);
          }}
          actions={addFlow.step === "done" ? (
            <>
              {addFlow.openPage || addFlow.openInbox ? (
                <button type="button" className="ghost" onClick={() => setAddFlow(null)}>{t("plugins.dismiss")}</button>
              ) : null}
              {addFlow.openPage ? (
                <button type="button" className="primary" onClick={() => {
                  onOpenExtension?.(addFlow.openPage!);
                  setAddFlow(null);
                }}>{t("plugins.openPage")}</button>
              ) : addFlow.openInbox && onOpenInbox ? (
                <button type="button" className="primary" onClick={() => {
                  onOpenInbox();
                  setAddFlow(null);
                }}>{t("plugins.openPage")}</button>
              ) : (
                <button type="button" className="primary" onClick={() => setAddFlow(null)}>{t("plugins.dismiss")}</button>
              )}
            </>
          ) : undefined}
        >
            {addFlow.step === "working" ? (
              <>
                <p className="dialog-lead">{addFlow.message}</p>
                <div className="plugins-progress" role="progressbar" aria-label={addFlow.message}>
                  <span />
                </div>
              </>
            ) : null}
            {addFlow.step === "setup" ? (
              <div className="dialog-form">
                <p className="dialog-lead">{t("plugins.guideFormNotice", { name: addFlow.row.name })}</p>
                {(() => {
                  const kind = engine?.catalog?.find((item) => item.connector_type === addFlow.connectorType);
                  if (!kind) return <p className="dialog-lead">{t("plugins.configLoading")}</p>;
                  return (
                    <ConnectorSettingsForm
                      kind={kind}
                      busy={setupBusy}
                      error={setupError}
                      submitLabel={t("plugins.addConnection")}
                      busyLabel={t("plugins.installing")}
                      showSetup
                      simple
                      onSubmit={(config) => {
                        setSetupBusy(true);
                        setSetupError(null);
                        void installConnector(addFlow.connectorType, config)
                          .then(async () => {
                            await onChanged?.();
                            setTab("mine");
                            if (addFlow.row.connectionMode === "all") {
                              const engineNow = await fetchEngine({ detailed: false });
                              const types = await runtimeTypesOf(addFlow.row).catch(
                                () => addFlow.row.entry?.runtime?.connector_types ?? [],
                              );
                              const ready = connectionReady({
                                mode: "all",
                                connectorTypes: types,
                                installedTypes: (engineNow.installations ?? []).map(
                                  (item) => item.connector_type,
                                ),
                              });
                              if (!ready) {
                                setAddFlow(null);
                                setDetailId(null);
                                setAccountsTarget({ pluginId: addFlow.row.id });
                                setConfigMode(null);
                                return;
                              }
                            }
                            setAddFlow({
                              step: "done",
                              row: addFlow.row,
                              text: t("plugins.configuredNotice", { name: addFlow.row.name }),
                              openInbox: true,
                            });
                          })
                          .catch((cause: unknown) => {
                            setSetupError(friendlyActionError(
                              cause instanceof Error ? cause.message : String(cause),
                              t("plugins.actionFailed"),
                            ));
                          })
                          .finally(() => setSetupBusy(false));
                      }}
                    />
                  );
                })()}
              </div>
            ) : null}
            {addFlow.step === "done" ? (
              <p className="dialog-lead">{addFlow.text}</p>
            ) : null}
        </Dialog>
      ) : null}

      {historyRow ? (
        <Dialog
          title={t("plugins.history")}
          closeLabel={t("plugins.cancel")}
          onClose={() => setHistoryRow(null)}
          actions={(
            <button type="button" className="ghost" onClick={() => setHistoryRow(null)}>{t("plugins.cancel")}</button>
          )}
        >
            <ul className="plugins-history">
              {historyReleases(
                historyRow.catalog?.releases ?? [],
                historyRow.entry?.version ?? "",
                {
                  version: historyRow.entry?.version ?? "",
                  published_at: null,
                  compatible: true,
                  note: null,
                  summaries: undefined,
                },
              ).map((release) => {
                const current = historyRow.entry?.version === release.version;
                const summary = localizedAppText(release.summaries, locale);
                return (
                  <li key={release.version}>
                    <div>
                      <strong>{release.version}</strong>
                      {current ? <span className="plugins-pill">{t("plugins.currentVersion")}</span> : null}
                      {summary ? <p className="muted">{summary}</p> : null}
                    </div>
                    {current || !release.compatible || historyRow.catalog?.install_blocked ? null : (
                      <button
                        type="button"
                        className="ghost"
                        disabled={Boolean(busy)}
                        onClick={() => {
                          setHistoryRow(null);
                          void install(historyRow, release.version);
                        }}
                      >
                        {t("plugins.useVersion", { version: release.version })}
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
        </Dialog>
      ) : null}

      {accountsTarget ? (
        <Dialog
          title={t("plugins.accounts")}
          wide
          closeLabel={t("plugins.dismiss")}
          onClose={() => { setAccountsTarget(null); setDetailId(null); setConfigMode(null); }}
        >
            {accountKinds.length > 0 ? (
              <ConnectionPanel
                kinds={accountKinds}
                alerts={alerts}
                installations={accountInstallations}
                mode={configMode}
                onMode={(mode) => {
                  if (mode?.kind === "edit") onConfigureInstallation?.(mode.installationId);
                  setConfigMode(mode);
                }}
                onChanged={async () => {
                  await onChanged?.();
                }}
              />
            ) : (
              <KernelAccountList
                alerts={alerts}
                installations={accountInstallations}
                onChanged={async () => {
                  await onChanged?.();
                }}
              />
            )}
        </Dialog>
      ) : null}
    </div>
  );
}

function PluginDrawer({
  row,
  action,
  restartPending,
  restartHint,
  changesOpen,
  onToggleChanges,
  onClose,
  onPrimary,
}: {
  row: Row;
  action: PrimaryAction;
  restartPending: boolean;
  restartHint: string;
  changesOpen: boolean;
  onToggleChanges: () => void;
  onClose: () => void;
  onPrimary: () => void;
}) {
  const { t, locale } = useLocale();
  const change = latestReleaseSummary(row.catalog?.releases ?? [], locale);
  const allChanges = localizedReleaseSummaries(row.catalog?.releases ?? [], locale);

  return (
    <div className="plugins-drawer-backdrop" onClick={onClose}>
      <aside className="plugins-drawer" role="dialog" aria-labelledby="plugins-drawer-title" onClick={(event) => event.stopPropagation()}>
        <header className="plugins-drawer-head">
          <PluginIcon purpose={row.purpose} iconUrl={row.iconUrl} large />
          <div>
            <h2 id="plugins-drawer-title">
              {row.name}
              {row.official ? <OfficialMark label={t("plugins.verifiedBy")} /> : null}
            </h2>
            {row.developing ? <p className="plugins-dev">{t("plugins.devBadge")}</p> : null}
          </div>
          <button type="button" className="ghost" aria-label={t("plugins.dismiss")} onClick={onClose}>×</button>
        </header>

        <div className="plugins-drawer-body">
          <section>
            <h3>{t("plugins.canDo")}</h3>
            {row.capabilities.length > 0 ? (
              <ul className="plugins-can-do">
                {row.capabilities.map((item) => <li key={item}>{item}</li>)}
              </ul>
            ) : (
              <p>{row.description || t("plugins.noDescription")}</p>
            )}
          </section>
          {row.dataUse ? (
            <section>
              <h3>{t("plugins.dataUse")}</h3>
              <p>{row.dataUse}</p>
            </section>
          ) : null}
          {change ? (
            <section>
              <h3>{t("plugins.latestChange")}</h3>
              <p>{change}</p>
              {allChanges.length > 1 ? (
                <>
                  <button type="button" className="link" onClick={onToggleChanges}>
                    {changesOpen ? t("plugins.hideChanges") : t("plugins.viewAllChanges")}
                  </button>
                  {changesOpen ? (
                    <ol className="plugins-changes">
                      {allChanges.map((item) => <li key={item}>{item}</li>)}
                    </ol>
                  ) : null}
                </>
              ) : null}
            </section>
          ) : null}
          {action === "machine_only" ? <p className="plugins-inline-hint">{t("plugins.machineRemoteHint")}</p> : null}
          {action === "local_only" ? <p className="plugins-inline-hint">{t("plugins.localOnlyHint")}</p> : null}
          {restartPending ? <p className="plugins-inline-hint">{restartHint}</p> : null}
        </div>

        <footer className="plugins-drawer-foot">
          <button
            type="button"
            className="primary"
            disabled={action === "adding" || action === "incompatible" || action === "blocked" || action === "local_only" || action === "machine_only" || action === "restart_remote" || action === "starting" || action === "unavailable"}
            title={action === "local_only" ? t("plugins.localOnlyHint") : action === "machine_only" ? t("plugins.machineRemoteHint") : action === "restart_remote" ? restartHint : undefined}
            onClick={onPrimary}
          >
            {actionLabel(action, row, t)}
          </button>
        </footer>
      </aside>
    </div>
  );
}

function InstallationWarning({ alerts, id }: { alerts: ConnectorAlert[]; id: string }) {
  const reason = alerts.filter((alert) => alert.installationId === id)
    .map((alert) => [alert.message, alert.hint].filter(Boolean).join(" · ")).join("\n");
  return reason ? (
    <details className="installation-warning">
      <summary aria-label={reason} title={reason}>⚠</summary>
      {reason}
    </details>
  ) : null;
}

function ConnectionPanel({
  kinds,
  alerts,
  installations,
  mode,
  onMode,
  onChanged,
}: {
  kinds: ConnectorCatalogItem[];
  alerts: ConnectorAlert[];
  installations: EngineInstallationView[];
  mode: ConfigMode;
  onMode: (mode: ConfigMode) => void;
  onChanged: () => Promise<void>;
}) {
  const { t } = useLocale();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pairing, setPairing] = useState<Record<string, string>>({});
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [preview, setPreview] = useState<AccountRoutingPreview | null>(null);
  const [previewError, setPreviewError] = useState(false);
  const [operation, setOperation] = useState("");
  const [operationKind, setOperationKind] = useState<"application" | "model">("application");
  const [allowPaidPreview, setAllowPaidPreview] = useState(false);
  const [operationResult, setOperationResult] = useState<string | null>(null);
  const [bindingId, setBindingId] = useState<string | null>(null);
  const [projectId, setProjectId] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [adminKey, setAdminKey] = useState("");


  const previewKey = installations.map((item) => `${item.id}:${item.status}`).join(",");
  useEffect(() => {
    let cancelled = false;
    setPreview(null);
    setPreviewError(false);
    void fetchAccountRoutingPreview().then((value) => {
      if (!cancelled) setPreview(value);
    }).catch(() => { if (!cancelled) setPreviewError(true); });
    return () => { cancelled = true; };
  }, [previewKey]);
  const accountPreview = (id: string) => preview?.apps.flatMap((app) => app.accounts.map((account) => ({ ...account, decision: app.decision }))).find((account) => account.installation_id === id);


  async function run(key: string, action: () => Promise<void>): Promise<void> {
    if (busy) return;
    setBusy(key);
    setError(null);
    try {
      await action();
      await onChanged();
    } catch (cause) {
      setError(friendlyActionError(
        cause instanceof Error ? cause.message : String(cause),
        t("plugins.actionFailed"),
      ));
    } finally {
      setBusy(null);
    }
  }

  if (kinds.length === 0) {
    return <p className="muted">{t("plugins.configLoading")}</p>;
  }

  return (
    <div className="plugins-config">
      <div className="plugins-config-head">
        <select aria-label={t("plugins.operationKind")} value={operationKind} onChange={(event) => { setOperationKind(event.target.value as "application" | "model"); setOperationResult(null); }}>
          <option value="application">{t("plugins.operationApplication")}</option>
          <option value="model">{t("plugins.operationModel")}</option>
        </select>
        <label>{t("plugins.operationLabel")} <input value={operation} maxLength={128} onChange={(event) => { setOperation(event.target.value); setOperationResult(null); }} /></label>
        <label><input type="checkbox" checked={allowPaidPreview} onChange={(event) => { setAllowPaidPreview(event.target.checked); setOperationResult(null); }} />{t("plugins.operationAllowPaid")}</label>
        <button type="button" className="ghost" disabled={!operation.trim() || !preview} onClick={() => {
          const app = preview?.apps.find((entry) => entry.accounts.some((account) => installations.some((item) => item.id === account.installation_id)));
          if (!app) { setOperationResult(t("plugins.routingUnavailable")); return; }
          void previewAccountOperation(app.plugin_id, operation.trim(), allowPaidPreview, operationKind).then((result) => {
            const match = installations.find((item) => item.id === result.decision.account_id);
            const observations = (result.openai_observations ?? []).map((entry) => {
              const name = installations.find((item) => item.id === entry.installation_id)?.label ?? entry.installation_id;
              const status = entry.authentication === "rejected" ? t("plugins.openaiRejected") : entry.model_visibility === "visible" ? t("plugins.openaiVisible") : t("plugins.openaiUnknown");
              const project = entry.project;
              const details = project ? ` · ${t("plugins.openaiPolicy")}: ${project.project_model_policy}${project.rate_ceiling ? ` · RPM ${project.rate_ceiling.requests_per_minute}, TPM ${project.rate_ceiling.tokens_per_minute}` : ""}${project.spend_limit ? ` · ${t("plugins.openaiLimit")}: ${project.spend_limit.cents / 100} ${project.spend_limit.currency} (${project.spend_limit.enforcement})` : ""}${project.reported_cost ? ` · ${t("plugins.openaiCost")}: ${project.reported_cost.usd.toFixed(4)} USD (${project.reported_cost.observed_at})` : ""}` : "";
              return `${name}: ${status}${details}`;
            });
            setOperationResult([match ? t("plugins.operationSelected", { name: match.label }) : t("plugins.operationUnavailable"), ...observations].join(" · "));

          }).catch(() => setOperationResult(t("plugins.routingUnavailable")));
        }}>{t("plugins.operationPreview")}</button>
      </div>
      {operationResult ? <p role="status" className="muted">{operationResult}</p> : null}
      {kinds.map((kind) => {
        const own = installations.filter((item) => item.connector_type === kind.connector_type);
        const adding = mode?.kind === "new" && mode.connectorType === kind.connector_type;
        return (
          <section key={kind.connector_type} className="plugins-config-kind">
            <header className="plugins-config-head">
              <div>
                <h3>{kinds.length > 1 ? kind.title : t("plugins.configLead")}</h3>
                <p className="muted">{t("plugins.configCount", { count: own.length })}</p>
              </div>
              {adding ? null : (
                <button
                  type="button"
                  className="ghost"
                  disabled={busy !== null}
                  onClick={() => {
                    setError(null);
                    const plan = connectionSetupPlan(kind);
                    if (own.length === 0 && plan.action === "install") {
                      void run(`new:${kind.connector_type}`, async () => {
                        const installed = await installConnector(kind.connector_type, plan.config);
                        const code = installed.pairing_code?.trim();
                        if (code) setPairing((current) => ({ ...current, [installed.id]: code }));
                      });
                      return;
                    }
                    onMode({ kind: "new", connectorType: kind.connector_type });
                  }}
                >
                  {t(own.length > 0 ? "plugins.addAccount" : "plugins.addConnection")}
                </button>
              )}
            </header>

            {adding ? (
              <div className="plugins-config-form">
                <div className="plugins-config-form-head">
                  <strong>{t("plugins.configNewTitle", { title: kind.title })}</strong>
                  <button type="button" className="ghost" onClick={() => onMode(null)}>
                    {t("plugins.cancel")}
                  </button>
                </div>
                <ConnectorSettingsForm
                  kind={kind}
                  busy={busy === `new:${kind.connector_type}`}
                  error={error}
                  submitLabel={t("plugins.addConnection")}
                  busyLabel={t("plugins.installing")}
                  showSetup
                  simple
                  onSubmit={(config) => {
                    void run(`new:${kind.connector_type}`, async () => {
                      const installed = await installConnector(kind.connector_type, config);
                      const code = installed.pairing_code?.trim();
                      if (code) setPairing((current) => ({ ...current, [installed.id]: code }));
                      onMode({ kind: "edit", installationId: installed.id });
                    });
                  }}
                />
              </div>
            ) : null}

            {own.length === 0 && !adding ? (
              <p className="muted">{t("plugins.configEmpty")}</p>
            ) : null}

            <ul className="plugins-config-list">
              {own.map((installation) => {
                const editing = mode?.kind === "edit" && mode.installationId === installation.id;
                const enabled = installation.status !== "disabled";
                return (
                  <li key={installation.id} className={editing ? "editing" : undefined}>
                    <div className="plugins-config-row">
                      <div className="plugins-config-name">
                        <strong>{installation.label}</strong>
                        <span className={`plugins-pill ${installation.status === "enabled" ? "ok" : installation.status === "needs_attention" ? "warn" : ""}`}>
                          {installationStatusLabel(installation.status)}
                        </span>
                        <InstallationWarning alerts={alerts} id={installation.id} />
                        {(() => {
                          const account = accountPreview(installation.id);
                          if (!account) return <span className="muted">{t(previewError || preview ? "plugins.routingUnavailable" : "plugins.routingLoading")}</span>;
                          const credentialKey = account.credential_status === "configured" ? "plugins.routingCredentialConfigured" : account.credential_status === "missing" ? "plugins.routingCredentialMissing" : "plugins.routingCredentialUnknown";
                          const quotaKey = account.availability === "available" ? "plugins.routingQuotaAvailable" : account.availability === "blocked" ? "plugins.routingQuotaBlocked" : "plugins.routingQuotaUnknown";
                          return <span className="muted">{t(credentialKey)} · {t(account.provider_authorization === "authenticated" ? "plugins.routingAuthenticated" : account.provider_authorization === "unauthenticated" ? "plugins.routingUnauthenticated" : "plugins.routingAuthUnknown")} · {t(quotaKey)} · {t(account.decision.account_id === installation.id ? "plugins.routingSelected" : account.authorized ? "plugins.routingNotSelected" : "plugins.routingNoDecision")}{(account.provider_quotas ?? []).map((quota) => <span key={quota.kind}> · {quota.kind}: {quota.unlimited ? t("plugins.routingUnlimited") : quota.remaining_percent === null ? t("plugins.routingQuotaUnknown") : `${quota.remaining_percent}%`}{quota.reset_at ? ` (${quota.reset_at})` : ""}</span>)}</span>;
                        })()}

                      </div>
                      <div>
                        {bindingId === installation.id ? <div>
                          <input aria-label={t("plugins.openaiProject")} placeholder="proj_..." value={projectId} onChange={(event) => setProjectId(event.target.value)} />
                          <input aria-label={t("plugins.openaiKey")} type="password" autoComplete="off" value={apiKey} onChange={(event) => setApiKey(event.target.value)} />
                          <input aria-label={t("plugins.openaiAdminKey")} type="password" autoComplete="off" value={adminKey} onChange={(event) => setAdminKey(event.target.value)} />
                          <button type="button" disabled={busy !== null || !projectId.trim() || !apiKey.trim()} onClick={() => void run(`openai:${installation.id}`, async () => {
                            await bindOpenAIAccount(installation.id, projectId.trim(), apiKey.trim(), adminKey.trim() || undefined);
                            setApiKey(""); setAdminKey(""); setProjectId(""); setBindingId(null);
                          })}>{t("plugins.openaiSave")}</button>
                          <button type="button" onClick={() => { setBindingId(null); setApiKey(""); setAdminKey(""); setProjectId(""); }}>{t("plugins.cancel")}</button>
                          <button type="button" disabled={busy !== null} onClick={() => void run(`openai-unlink:${installation.id}`, async () => { await removeOpenAIAccount(installation.id); setBindingId(null); setApiKey(""); setAdminKey(""); setProjectId(""); })}>{t("plugins.openaiUnlink")}</button>
                        </div> : <button type="button" className="ghost" onClick={() => setBindingId(installation.id)}>{t("plugins.openaiBind")}</button>}
                      </div>
                      <div className="plugins-config-actions">
                        <button
                          type="button"
                          className="ghost"
                          disabled={busy !== null}
                          onClick={() => onMode(editing ? null : { kind: "edit", installationId: installation.id })}
                        >
                          {editing ? t("plugins.configCollapse") : t("plugins.configEdit")}
                        </button>
                        <button
                          type="button"
                          className="ghost"
                          disabled={busy !== null}
                          onClick={() =>
                            void run(`status:${installation.id}`, async () => {
                              await setConnectorStatus(installation.id, enabled ? "disabled" : "enabled");
                            })}
                        >
                          {enabled ? t("connector.disable") : t("connector.enable")}
                        </button>
                        {confirmDelete === installation.id ? (
                          <>
                            <button
                              type="button"
                              className="primary danger"
                              disabled={busy !== null}
                              onClick={() =>
                                void run(`delete:${installation.id}`, async () => {
                                  await uninstallConnector(installation.id);
                                  setConfirmDelete(null);
                                  if (editing) onMode(null);
                                })}
                            >
                              {t("plugins.configDeleteConfirm")}
                            </button>
                            <button type="button" className="ghost" onClick={() => setConfirmDelete(null)}>
                              {t("plugins.cancel")}
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="ghost danger"
                            disabled={busy !== null}
                            onClick={() => setConfirmDelete(installation.id)}
                          >
                            {t("plugins.configDelete")}
                          </button>
                        )}
                      </div>
                    </div>
                    {!editing && enabled ? (
                      <PrerequisiteList items={visiblePrerequisites(kind,
                        initialConnectorValues(kind.fields, installation.settings),
                      ).filter((item) => item.phase === "outdated" || item.phase === "wrong_target")} />
                    ) : null}
                    {pairing[installation.id] ? (
                      <div className="plugins-config-pairing">
                        <strong>{t("connector.pairingCode")}</strong>
                        <p className="muted">{t("connector.pairingHint")}</p>
                        <code>{pairing[installation.id]}</code>
                      </div>
                    ) : null}
                    {editing ? (
                      <div className="plugins-config-form">
                        <ConnectorSettingsForm
                          key={installation.id}
                          kind={kind}
                          busy={busy === `edit:${installation.id}`}
                          error={error}
                          initialValues={installation.settings}
                          installationId={installation.id}
                          submitLabel={t("connector.save")}
                          busyLabel={t("connector.saving")}
                          onSubmit={(config) =>
                            void run(`edit:${installation.id}`, async () => {
                              await updateConnectorConfig(installation.id, config);
                              onMode(null);
                            })}
                        />
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
            {error && !adding && !(mode?.kind === "edit") ? <p className="plugins-config-error">{error}</p> : null}
          </section>
        );
      })}
    </div>
  );
}

function KernelAccountList({
  alerts,
  installations,
  onChanged,
}: {
  alerts: ConnectorAlert[];
  installations: EngineInstallationView[];
  onChanged: () => Promise<void>;
}) {
  const { t } = useLocale();
  const [busy, setBusy] = useState<string | null>(null);
  if (installations.length === 0) {
    return <p className="muted">{t("plugins.configEmpty")}</p>;
  }
  return (
    <ul className="plugins-config-list">
      {installations.map((installation) => (
        <li key={installation.id}>
          <div className="plugins-config-row">
            <div className="plugins-config-name">
              <strong>{installation.label || installation.connector_type}</strong>
              <span className="plugins-pill">{installationStatusLabel(installation.status)}</span>
              <InstallationWarning alerts={alerts} id={installation.id} />
            </div>
            <button
              type="button"
              className="ghost danger"
              disabled={busy !== null}
              onClick={() => {
                if (!window.confirm(t("plugins.configDeleteConfirm"))) return;
                setBusy(installation.id);
                void uninstallConnector(installation.id)
                  .then(() => onChanged())
                  .finally(() => setBusy(null));
              }}
            >
              {t("plugins.configDelete")}
            </button>
          </div>
        </li>
      ))}
    </ul>
  );
}

function actionLabel(
  action: PrimaryAction,
  _row: Row,
  t: (key: MessageKey) => string,
): string {
  return t(ACTION_KEYS[action]);
}

function displayName(
  name: string,
  names: Record<string, string> | undefined,
  locale: string,
): string {
  const localized = names?.[locale]?.trim();
  if (localized) return localized;
  const language = locale.split("-")[0];
  return names?.[language]?.trim() || names?.en?.trim() || name;
}

function samePlugin(
  left: { id: string; aliases?: readonly string[] | null },
  right: { id: string; aliases?: readonly string[] | null },
): boolean {
  return sameMarketPlugin(left, right);
}

function hostedApp<T extends { id: string }>(
  row: Row,
  items: T[],
): T | undefined {
  return items.find((candidate) => samePlugin(
    { id: row.id, aliases: [...(row.catalog?.legacy_ids ?? []), ...(row.entry?.aliases ?? [])] },
    { id: candidate.id },
  ));
}

function matchingAppPage(
  row: Row,
  items: Array<{ id: string; name: string; status: string; pages: Array<{ id: string }> }>,
): { extensionId: string; pageId: string } | null {
  const item = hostedApp(row, items);
  const page = item?.status === "ready" ? item.pages[0] : undefined;
  return item && page ? { extensionId: item.id, pageId: page.id } : null;
}

function buildRows(plugins: CatalogPlugin[], entries: Record<string, ManagedPluginEntry>, locale: string): Row[] {
  const used = new Set<string>();
  const rows: Row[] = plugins.map((plugin) => {
    const match = Object.entries(entries).find(([id, entry]) => samePlugin(
      { id: plugin.id, aliases: plugin.legacy_ids },
      { id, aliases: entry.aliases },
    ));
    const entry = match?.[1] ?? null;
    if (match) used.add(match[0]);
    const added = isAdded(entry);
    const purpose = appPurpose(plugin);
    return {
      id: plugin.id,
      name: displayName(plugin.name, plugin.names ?? entry?.names, locale),
      description: localizedAppText(plugin.summaries, locale, plugin.description)
        || installedMarketDescription(entry, locale),
      publisher: plugin.publisher,
      official: plugin.official,
      kind: plugin.kind,
      categories: plugin.categories,
      keywords: plugin.keywords,
      purpose,
      iconUrl: plugin.icon_url ?? null,
      catalog: plugin,
      entry,
      added,
      hasUpdate: marketUpdateVisible({
        source: entry?.source,
        blocked: plugin.install_blocked,
        added,
        catalogVersion: plugin.version,
        installedVersion: entry?.version ?? "",
        stagedVersion: entry?.pending?.action === "update" ? entry.pending.to : null,
        behind: plugin.behind,
      }),
      developing: isDevLinked(entry?.source ?? plugin.source),
      capabilities: localizedAppList(plugin.capabilities, locale),
      dataUse: localizedAppText(plugin.data_use, locale),
      connectionMode: plugin.connection_mode,
      primaryConnectorType: plugin.primary_connector_type,
    };
  });
  for (const [id, entry] of Object.entries(entries)) {
    if (used.has(id) || rows.some((row) => row.id === id)) continue;
    const fallback = entry.name || id.replace(/^@[^/]+\//, "");
    const purpose = appPurpose(entry);
    rows.push({
      id,
      name: displayName(fallback, entry.names, locale),
      description: installedMarketDescription(entry, locale),
      publisher: id.startsWith("@") ? id.slice(1).split("/")[0] ?? "" : "",
      official: false,
      kind: entry.kind,
      categories: [],
      keywords: [],
      purpose,
      iconUrl: null,
      catalog: null,
      entry,
      added: isAdded(entry),
      hasUpdate: false,
      developing: isDevLinked(entry.source),
      capabilities: [],
      dataUse: "",
      connectionMode: entry.kind === "app" ? "none" : "any",
      primaryConnectorType: null,
    });
  }
  return rows;
}

function searchableText(row: Row): string {
  const keywords = row.keywords.filter((item) =>
    item.length > 1 && !/[/@]/.test(item) && !/^(npm|plugin|connector|kernel)$/i.test(item)
  );
  return [
    row.id,
    row.name,
    row.description,
    row.publisher,
    ...row.capabilities,
    row.dataUse,
    ...row.categories,
    ...keywords,
  ].join(" ").toLowerCase();
}

function applyOutcomeCopy(
  operation: PluginApplyOperation,
  translate: (key: MessageKey, vars?: Record<string, string | number>) => string,
): { text: string; footnote: string } {
  return {
    text: translate(applyOutcomeMessageKey(operation)),
    footnote: translate("plugins.applyOperationId", { id: operation.id }),
  };
}

function rememberApplyOutcome(operation: PluginApplyOperation): void {
  try {
    window.sessionStorage.setItem(`regenic-plugin-apply-seen:${operation.id}`, operation.phase);
  } catch { /* A blocked session store still shows the result this time. */ }
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function PluginIcon({
  purpose,
  iconUrl,
  large,
}: {
  purpose: AppPurpose;
  iconUrl?: string | null;
  large?: boolean;
}) {
  const tone = iconUrl ? "has-image" : `tone-${purpose}`;
  return (
    <span className={`plugins-icon ${tone}${large ? " large" : ""}`} aria-hidden="true">
      {iconUrl
        ? <img src={iconUrl} alt="" />
        : <PurposeGlyph purpose={purpose} />}
    </span>
  );
}

function PurposeGlyph({ purpose }: { purpose: AppPurpose }) {
  return purpose === "chat" ? <ChatGlyph /> : purpose === "tasks" ? <TaskGlyph /> : purpose === "board" ? <BoardGlyph /> : <ToolGlyph />;
}

function OfficialMark({ label }: { label: string }) {
  return (
    <svg className="plugins-official" viewBox="0 0 16 16" role="img" aria-label={label}>
      <title>{label}</title>
      <path d="M8 1.5l1.6 1.2 2-.1.6 1.9 1.6 1.2-.6 1.9.6 1.9-1.6 1.2-.6 1.9-2-.1L8 14.5l-1.6-1.2-2 .1-.6-1.9-1.6-1.2.6-1.9-.6-1.9 1.6-1.2.6-1.9 2 .1z" />
      <path d="M5.5 8.2l1.7 1.7 3.4-3.6" fill="none" stroke="var(--on-accent)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function SearchIcon() {
  return (
    <svg className="plugins-search-icon" viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="7" cy="7" r="4.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path d="M10.5 10.5L14 14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function RefreshIcon() {
  return (
    <svg className="plugins-refresh-icon" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M13 8a5 5 0 1 1-1.46-3.54" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <path d="M13 2.5v3h-3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function ChatGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
      <path d="M5 7.5A3.5 3.5 0 0 1 8.5 4h7A3.5 3.5 0 0 1 19 7.5v5a3.5 3.5 0 0 1-3.5 3.5H11l-4 3v-3H8.5A3.5 3.5 0 0 1 5 12.5z" fill="none" stroke="currentColor" strokeWidth="1.7" />
    </svg>
  );
}

function TaskGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
      <rect x="5" y="5" width="14" height="14" rx="3" fill="none" stroke="currentColor" strokeWidth="1.7" />
      <path d="M8 4.5v2M16 4.5v2M8 12.5l2.2 2.2L16 9.5" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
    </svg>
  );
}

function BoardGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
      <path d="M6 16V9M12 16V6M18 16v-4" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
    </svg>
  );
}

function ToolGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
      <path d="M8 15.5 15.5 8A3.2 3.2 0 0 0 11 4.2L9.8 5.4 8.2 3.8 7 5l1.6 1.6L7.4 7.8A3.2 3.2 0 0 0 8 15.5ZM13 16l5 5" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
    </svg>
  );
}
