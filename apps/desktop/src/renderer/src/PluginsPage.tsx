import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  installConnector,
  setConnectorStatus,
  uninstallConnector,
  updateConnectorConfig,
  fetchEngine,
  fetchPluginCatalog,
  fetchPluginState,
  installPlugin,
  reloadPlugins,
  retryConnectorQuarantines,
  syncAppPlugins,
  rollbackPlugin,
  restartKernel,
  setPluginEnabled,
  uninstallPlugin,
  type CatalogPlugin,
  type ManagedPluginEntry,
  type ManagedPluginState,
} from "./api";
import { ConnectorSettingsForm } from "./ConnectorSettings";
import { connectionSetupPlan } from "./connector-setup";
import { installationStatusLabel } from "./format";
import { useLocale } from "./LocaleContext";
import {
  PURPOSE_ORDER,
  appBrand,
  appCapabilities,
  appPurpose,
  fixKind,
  friendlyActionError,
  friendlyAppName,
  friendlyAppSummary,
  humanizeChange,
  humanizedChanges,
  isAdded,
  isDevLinked,
  latestChange,
  primaryAction,
  shouldRestartAfterAdd,
  showAppInTab,
  waitUntil,
  type AppBrand,
  type AppPurpose,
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
  connectorType: string;
  installationId?: string;
}

interface PluginsPageProps {
  engine: PersonalEngineView | null;
  focus?: (PluginFocus & { at: number }) | null;
  onChanged?: () => Promise<void>;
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
  keywords: string[];
  purpose: AppPurpose;
  iconUrl: string | null;
  catalog: CatalogPlugin | null;
  entry: ManagedPluginEntry | null;
  added: boolean;
  hasUpdate: boolean;
  developing: boolean;
  capabilities: string[];
}

interface Notice {
  tone: "ok" | "error";
  text: string;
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

const ACTION_KEYS: Record<PrimaryAction, MessageKey> = {
  add: "plugins.install",
  adding: "plugins.installing",
  setup: "plugins.addConnection",
  open: "plugins.openPage",
  fix: "plugins.actionFix",
  restart: "plugins.actionRestart",
  incompatible: "plugins.incompatible",
  blocked: "plugins.incompatible",
};

const DATA_KEYS: Record<AppPurpose, MessageKey> = {
  chat: "plugins.dataUseChat",
  tasks: "plugins.dataUseTasks",
  board: "plugins.dataUseBoard",
  tools: "plugins.dataUseTools",
};

const CONFIRM_BODY_KEYS: Record<AppPurpose, MessageKey> = {
  chat: "plugins.confirmBodyChat",
  tasks: "plugins.confirmBodyTasks",
  board: "plugins.confirmBodyBoard",
  tools: "plugins.confirmBodyTools",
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
  restart: "plugins.actionRestart",
};

export function PluginsPage({
  engine,
  focus,
  onChanged,
  onOpenInbox,
  onOpenExtension,
}: PluginsPageProps) {
  const { t, locale } = useLocale();
  const [tab, setTab] = useState<PluginTab>("discover");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<{ plugins: CatalogPlugin[] }>({ plugins: [] });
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
  const [accountsOpen, setAccountsOpen] = useState(false);
  const [historyRow, setHistoryRow] = useState<Row | null>(null);
  const appliedFocus = useRef<number | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const autoEnable = useRef(false);

  const reload = useCallback(async (refresh = false) => {
    const [nextCatalog, nextState] = await Promise.all([
      fetchPluginCatalog(refresh),
      fetchPluginState(),
    ]);
    setCatalog(nextCatalog);
    setState(nextState);
    if (nextState.available) {
      setLoadError(null);
      setLoadDetail(null);
    } else {
      setLoadError(t("plugins.unavailable"));
      setLoadDetail(nextState.error ?? null);
    }
  }, [t]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    reload()
      .catch((cause: unknown) => {
        if (!cancelled) {
          setLoadError(t("plugins.unavailable"));
          setLoadDetail(errorText(cause));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [reload, t]);

  useEffect(() => {
    if (!menuId) return;
    const close = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setMenuId(null);
    };
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [menuId]);

  const rows = useMemo(() => buildRows(catalog.plugins, state?.plugins ?? {}, locale), [catalog, state, locale]);
  const counts = useMemo(() => ({
    mine: rows.filter((row) => row.added).length,
    updates: rows.filter((row) => row.hasUpdate).length,
  }), [rows]);

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return rows.filter((row) => {
      if (!showAppInTab(tab, row.added, Boolean(needle))) return false;
      if (!needle) return true;
      return searchableText(row).includes(needle);
    });
  }, [query, rows, tab]);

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

  const selected = rows.find((row) => row.id === selectedId) ?? null;
  const connectorTypes = selected?.entry?.runtime?.connector_types ?? [];
  const connections = (engine?.installations ?? []).filter((item) => connectorTypes.includes(item.connector_type));
  const restartIds = state?.restart_required ?? [];
  const showRestart = restartIds.length > 0;

  useEffect(() => {
    setChangesOpen(false);
  }, [selected?.id]);

  function askConfirm(kind: ConfirmKind, row: Row): void {
    setPendingRow(row);
    setConfirming(kind);
  }

  useEffect(() => {
    if (!focus || appliedFocus.current === focus.at || rows.length === 0) return;
    const row = rows.find((candidate) =>
      candidate.entry?.runtime?.connector_types.includes(focus.connectorType));
    if (!row) return;
    appliedFocus.current = focus.at;
    setTab("mine");
    setSelectedId(row.id);
    if (focus.installationId) {
      setAccountsOpen(true);
      setConfigMode({ kind: "edit", installationId: focus.installationId });
      return;
    }
    setAddFlow({ step: "setup", row, connectorType: focus.connectorType });
  }, [focus, rows]);

  function openSetup(row: Row, connectorType?: string): void {
    const type = connectorType ?? row.entry?.runtime?.connector_types[0];
    if (!type) return;
    setSelectedId(row.id);
    setAddFlow({ step: "setup", row, connectorType: type });
  }

  function actionFor(row: Row): PrimaryAction {
    const types = row.entry?.runtime?.connector_types ?? [];
    const own = (engine?.installations ?? []).filter((item) => types.includes(item.connector_type));
    const compatible = !row.catalog || row.catalog.releases.some((release) => release.compatible);
    return primaryAction({
      added: row.added,
      enabled: Boolean(row.entry?.enabled),
      compatible,
      blocked: row.catalog?.install_blocked,
      busy: busy === `install:${row.id}` || busy === `toggle:${row.id}` || busy === `fix:${row.id}`
        || (addFlow?.step === "working" && addFlow.row.id === row.id),
      restartPending: restartIds.includes(row.id),
      runtimeFailed: row.entry?.runtime?.status === "failed",
      needsSetup: row.added && row.kind !== "app" && types.length > 0 && own.length === 0,
      needsAttention: own.some((item) => item.status === "needs_attention"),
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
    let next: AddFlow | "failed" | null = null;
    const ok = await run(`install:${row.id}`, async () => {
      const wasAdded = row.added;
      const result = await installPlugin(row.id, version);
      await reloadPlugins().catch(() => undefined);
      await syncAppPlugins();
      let types = await waitForRuntime(row);
      let appPage = row.kind === "app"
        ? matchingAppPage(row, await window.regenic?.listExtensions?.() ?? [])
        : null;
      const runtimeReady = row.kind === "app" ? Boolean(appPage) : types.length > 0;
      if (shouldRestartAfterAdd({
        wasAdded,
        restartRequired: result.restart_required,
        runtimeReady,
      })) {
        setAddFlow({ step: "working", row, message: t("plugins.restarting") });
        autoEnable.current = true;
        await restartKernel();
        types = await waitForRuntime(row, true);
        appPage = row.kind === "app"
          ? matchingAppPage(row, await window.regenic?.listExtensions?.() ?? [])
          : null;
      }
      const settled = row.kind === "app" ? null : await settleInstalledPlugin(types);
      if (settled?.guided && settled.guideType) {
        next = { step: "setup", row, connectorType: settled.guideType };
        return;
      }
      if (row.kind !== "app" && !settled?.created) {
        if (types[0]) {
          next = { step: "setup", row, connectorType: types[0] };
          return;
        }
        next = "failed";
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

  async function settleInstalledPlugin(types: string[]): Promise<{
    created: boolean;
    guided: boolean;
    guideType?: string;
  }> {
    const engineNow = await fetchEngine({ detailed: false });
    let created = false;
    let guided = false;
    let guideType: string | undefined;
    for (const type of types) {
      const kind = engineNow.catalog?.find((item) => item.connector_type === type);
      if (!kind) continue;
      const exists = (engineNow.installations ?? []).some((item) => item.connector_type === type);
      if (exists) {
        created = true;
        continue;
      }
      const plan = connectionSetupPlan(kind);
      if (plan.action === "install") {
        try {
          await installConnector(type, plan.config);
          created = true;
        } catch {
          guided = true;
          guideType ??= type;
        }
        continue;
      }
      guided = true;
      guideType ??= type;
    }
    return { created, guided, guideType };
  }

  async function toggle(row: Row, enabled: boolean): Promise<void> {
    await run(`toggle:${row.id}`, async () => {
      await setPluginEnabled(row.id, enabled);
    });
  }

  async function updateAll(): Promise<void> {
    const targets = rows.filter((row) => row.hasUpdate);
    await run("updateAll", async () => {
      let needsRestart = false;
      for (const row of targets) {
        const result = await installPlugin(row.id, row.catalog?.version);
        if (result.restart_required) needsRestart = true;
      }
      await reloadPlugins().catch(() => undefined);
      const stateNow = await fetchPluginState();
      if (needsRestart || (stateNow.restart_required ?? []).length > 0) {
        autoEnable.current = true;
        await restartKernel();
        await waitUntil(async () => {
          try {
            return (await fetchPluginState()).available;
          } catch {
            return false;
          }
        }, { timeoutMs: 20_000 });
      }
      setNotice({ tone: "ok", text: t("plugins.updateAllDone", { count: targets.length }) });
    });
  }

  async function rollback(row: Row, confirmed = false): Promise<void> {
    await run(`rollback:${row.id}`, async () => {
      await rollbackPlugin(row.id, confirmed);
      setNotice({ tone: "ok", text: t("plugins.rolledBack", { name: row.name }) });
    });
  }

  async function uninstall(row: Row): Promise<void> {
    await run(`uninstall:${row.id}`, async () => {
      await uninstallPlugin(row.id, false);
      setNotice({ tone: "ok", text: t("plugins.uninstalledNotice", { name: row.name }) });
      if (selectedId === row.id) setSelectedId(null);
    });
  }

  async function enablePending(manual = false): Promise<void> {
    if (busy === "restart") return;
    setBusy("restart");
    try {
      await reloadPlugins().catch(() => undefined);
      let next = await fetchPluginState();
      if ((next.restart_required ?? []).length > 0) {
        await restartKernel();
        await waitUntil(async () => {
          try {
            return (await fetchPluginState()).available;
          } catch {
            return false;
          }
        }, { timeoutMs: 20_000 });
        next = await fetchPluginState();
      }
      await reload();
      await onChanged?.();
      if (manual && (next.restart_required ?? []).length === 0) {
        setNotice({ tone: "ok", text: t("plugins.restartedNotice") });
      }
    } catch (cause) {
      setNotice({
        tone: "error",
        text: t("plugins.actionFailed"),
        detail: errorText(cause),
        retry: () => enablePending(true),
      });
    } finally {
      setBusy(null);
    }
  }

  useEffect(() => {
    if (autoEnable.current || loading || addFlow || busy) return;
    if (!state?.available || (state.restart_required ?? []).length === 0) return;
    autoEnable.current = true;
    void enablePending(false);
  }, [addFlow, busy, loading, state]);

  function rowFixKind(row: Row) {
    const types = row.entry?.runtime?.connector_types ?? [];
    const own = (engine?.installations ?? []).filter((item) => types.includes(item.connector_type));
    return fixKind({
      enabled: Boolean(row.entry?.enabled),
      runtimeFailed: row.entry?.runtime?.status === "failed",
      restartPending: restartIds.includes(row.id),
      needsSetup: row.added && row.kind !== "app" && types.length > 0 && own.length === 0,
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
      await enablePending(true);
      return;
    }
    if (kind === "setup") {
      const type = row.entry?.runtime?.connector_types[0];
      if (type) setAddFlow({ step: "setup", row, connectorType: type });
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
        setAddFlow({ step: "working", row, message: t("plugins.restarting") });
        await restartKernel();
        await waitForRuntime(row, true);
      }
    });
    setAddFlow(null);
  }

  function runPrimary(row: Row): void {
    const action = actionFor(row);
    if (action === "add") {
      askConfirm("install", row);
      return;
    }
    if (action === "setup") {
      const type = row.entry?.runtime?.connector_types[0];
      if (type) setAddFlow({ step: "setup", row, connectorType: type });
      return;
    }
    if (action === "open") {
      if (row.kind === "app") {
        void window.regenic?.listExtensions?.().then((items) => {
          const page = matchingAppPage(row, items);
          if (page) onOpenExtension?.(page);
        });
        return;
      }
      onOpenInbox?.();
      return;
    }
    if (action === "fix") {
      const kind = rowFixKind(row);
      if (kind === "setup") {
        const type = row.entry?.runtime?.connector_types[0];
        if (type) setAddFlow({ step: "setup", row, connectorType: type });
        return;
      }
      askConfirm("fix", row);
      return;
    }
    if (action === "restart") {
      void enablePending(true);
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
            {counts.mine > 0 ? <span className="page-tab-count">{counts.mine}</span> : null}
            {counts.updates > 0 ? <span className="plugins-dot" aria-label={t("plugins.updates")} /> : null}
          </button>
        </div>
        <div className="plugins-search">
          <SearchIcon />
          <input
            value={query}
            placeholder={t("plugins.searchPlaceholder")}
            aria-label={t("plugins.searchPlaceholder")}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
      </div>

      {showRestart ? (
        <div className="plugins-banner" role="status">
          <span>{busy === "restart" ? t("plugins.restarting") : t("plugins.restartBanner", { count: restartIds.length })}</span>
          <button type="button" className="primary" disabled={busy === "restart"} onClick={() => void enablePending(true)}>
            {busy === "restart" ? t("plugins.restarting") : t("plugins.actionRestart")}
          </button>
        </div>
      ) : null}

      {notice ? (
        <div className={`plugins-notice ${notice.tone}`} role="status">
          <div>
            <p>{notice.text}</p>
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

      {!loading && visible.length === 0 ? (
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
          ) : counts.mine > 0 ? (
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
              return (
                <article key={row.id} className={`plugins-card${selected?.id === row.id ? " active" : ""}`}>
                  <button type="button" className="plugins-card-main" onClick={() => setSelectedId(row.id)}>
                    <PluginIcon name={row.name} id={row.id} purpose={row.purpose} iconUrl={row.iconUrl} />
                    <span className="plugins-card-copy">
                      <span className="plugins-card-title">
                        {row.name}
                        {row.official ? <OfficialMark label={t("plugins.verifiedBy")} /> : null}
                        {row.developing ? <span className="plugins-dev">{t("plugins.devBadge")}</span> : null}
                      </span>
                      <span className="plugins-card-desc">{row.description || t("plugins.noDescription")}</span>
                    </span>
                  </button>
                  <div className="plugins-card-foot">
                    <button
                      type="button"
                      className={action === "open" && row.hasUpdate ? "ghost" : "primary"}
                      disabled={action === "adding" || action === "incompatible" || action === "blocked"}
                      onClick={() => runPrimary(row)}
                    >
                      {actionLabel(action, row, t)}
                    </button>
                    {row.hasUpdate && action === "open" ? (
                      <button
                        type="button"
                        className="ghost"
                        disabled={busy === `install:${row.id}`}
                        onClick={() => askConfirm("install", row)}
                      >
                        {t("plugins.update")}
                      </button>
                    ) : null}
                    {row.added ? (
                      <div className="plugins-more" ref={menuId === row.id ? menuRef : undefined}>
                        <button
                          type="button"
                          className="ghost plugins-more-btn"
                          aria-label={t("plugins.more")}
                          onClick={() => setMenuId((current) => current === row.id ? null : row.id)}
                        >
                          ⋯
                        </button>
                        {menuId === row.id ? (
                          <div className="plugins-menu" role="menu">
                            {row.hasUpdate ? (
                              <button type="button" role="menuitem" onClick={() => { setMenuId(null); askConfirm("install", row); }}>
                                {t("plugins.update")}
                              </button>
                            ) : null}
                            {row.kind !== "app" && (row.entry?.runtime?.connector_types.length ?? 0) > 0 ? (
                              <button type="button" role="menuitem" onClick={() => { setMenuId(null); setSelectedId(row.id); setAccountsOpen(true); }}>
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

      {selected && !addFlow && !accountsOpen && !historyRow ? (
        <PluginDrawer
          row={selected}
          action={actionFor(selected)}
          restartPending={restartIds.includes(selected.id)}
          changesOpen={changesOpen}
          onToggleChanges={() => setChangesOpen((open) => !open)}
          onClose={() => { setSelectedId(null); setConfigMode(null); }}
          onPrimary={() => runPrimary(selected)}
        />
      ) : null}

      {confirmRow && confirming ? (
        <div className="dialog-backdrop" role="dialog" aria-modal="true">
          <div className="dialog plugins-dialog">
            <div className="dialog-head">
              <h2>
                {confirming === "install"
                  ? t("plugins.confirmTitle", { name: confirmRow.name })
                  : confirming === "disable"
                    ? t("plugins.disable")
                    : confirming === "rollback"
                      ? t("plugins.rollback")
                      : confirming === "fix"
                        ? t("plugins.actionFix")
                        : t("plugins.uninstall")}
              </h2>
            </div>
            <p className="dialog-lead">
              {confirming === "install" ? t(CONFIRM_BODY_KEYS[confirmRow.purpose]) : null}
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
            <div className="plugins-dialog-actions">
              {confirming === "uninstall" && confirmConnections > 0 ? (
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
            </div>
          </div>
        </div>
      ) : null}

      {addFlow ? (
        <div className="dialog-backdrop" role="dialog" aria-modal="true">
          <div className="dialog plugins-dialog">
            <div className="dialog-head">
              <h2>{addFlow.row.name}</h2>
              {addFlow.step !== "working" ? (
                <button
                  type="button"
                  className="ghost"
                  onClick={() => {
                    setTab("mine");
                    setAddFlow(null);
                  }}
                >
                  {t("plugins.cancel")}
                </button>
              ) : null}
            </div>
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
              <>
                <p className="dialog-lead">{addFlow.text}</p>
                <div className="plugins-dialog-actions">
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
                  {addFlow.openPage || addFlow.openInbox ? (
                    <button type="button" className="ghost" onClick={() => setAddFlow(null)}>{t("plugins.dismiss")}</button>
                  ) : null}
                </div>
              </>
            ) : null}
          </div>
        </div>
      ) : null}

      {historyRow ? (
        <div className="dialog-backdrop" role="dialog" aria-modal="true">
          <div className="dialog plugins-dialog">
            <div className="dialog-head">
              <h2>{t("plugins.history")}</h2>
            </div>
            <ul className="plugins-history">
              {(historyRow.catalog?.releases ?? []).map((release) => {
                const current = historyRow.entry?.version === release.version;
                return (
                  <li key={release.version}>
                    <div>
                      <strong>{release.version}</strong>
                      {current ? <span className="plugins-pill">{t("plugins.currentVersion")}</span> : null}
                      {humanizeChange(release.changelog) ? <p className="muted">{humanizeChange(release.changelog)}</p> : null}
                    </div>
                    {current || !release.compatible ? null : (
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
            <div className="plugins-dialog-actions">
              <button type="button" className="ghost" onClick={() => setHistoryRow(null)}>{t("plugins.cancel")}</button>
            </div>
          </div>
        </div>
      ) : null}

      {accountsOpen && selected ? (
        <div className="dialog-backdrop" role="dialog" aria-modal="true" onClick={() => { setAccountsOpen(false); setConfigMode(null); }}>
          <div className="dialog plugins-dialog" onClick={(event) => event.stopPropagation()}>
            <div className="dialog-head">
              <h2>{t("plugins.accounts")}</h2>
              <button type="button" className="ghost" aria-label={t("plugins.dismiss")} onClick={() => { setAccountsOpen(false); setConfigMode(null); }}>×</button>
            </div>
            <ConnectionPanel
              kinds={connectorTypes
                .map((type) => engine?.catalog?.find((item) => item.connector_type === type))
                .filter((item): item is ConnectorCatalogItem => Boolean(item))}
              installations={connections}
              mode={configMode}
              onMode={setConfigMode}
              onChanged={async () => {
                await onChanged?.();
              }}
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}

function PluginDrawer({
  row,
  action,
  restartPending,
  changesOpen,
  onToggleChanges,
  onClose,
  onPrimary,
}: {
  row: Row;
  action: PrimaryAction;
  restartPending: boolean;
  changesOpen: boolean;
  onToggleChanges: () => void;
  onClose: () => void;
  onPrimary: () => void;
}) {
  const { t } = useLocale();
  const change = latestChange(row.catalog?.releases ?? [], row.catalog?.changes ?? []);
  const allChanges = humanizedChanges(row.catalog?.releases ?? []);

  return (
    <div className="plugins-drawer-backdrop" onClick={onClose}>
      <aside className="plugins-drawer" role="dialog" aria-labelledby="plugins-drawer-title" onClick={(event) => event.stopPropagation()}>
        <header className="plugins-drawer-head">
          <PluginIcon name={row.name} id={row.id} purpose={row.purpose} iconUrl={row.iconUrl} large />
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
          <section>
            <h3>{t("plugins.dataUse")}</h3>
            <p>{t(DATA_KEYS[row.purpose])}</p>
          </section>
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
          {restartPending ? <p className="plugins-inline-hint">{t("plugins.restarting")}</p> : null}
        </div>

        <footer className="plugins-drawer-foot">
          <button
            type="button"
            className="primary"
            disabled={action === "adding" || action === "incompatible" || action === "blocked"}
            onClick={onPrimary}
          >
            {actionLabel(action, row, t)}
          </button>
        </footer>
      </aside>
    </div>
  );
}

function ConnectionPanel({
  kinds,
  installations,
  mode,
  onMode,
  onChanged,
}: {
  kinds: ConnectorCatalogItem[];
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

function actionLabel(
  action: PrimaryAction,
  row: Row,
  t: (key: MessageKey) => string,
): string {
  if (action === "blocked") return t("plugins.incompatible");
  return t(ACTION_KEYS[action]);
}

function displayName(
  id: string,
  name: string,
  names: Record<string, string> | undefined,
  locale: string,
  keywords: string[] = [],
): string {
  const localized = names?.[locale]?.trim();
  if (localized) return localized;
  return friendlyAppName(id, name, locale, keywords);
}

function pluginKeys(id: string, aliases: string[] = []): string[] {
  return [...new Set([id, ...aliases].map((item) => item.trim()).filter(Boolean))];
}

function samePlugin(
  left: { id: string; aliases?: string[] },
  right: { id: string; aliases?: string[] },
): boolean {
  const keys = new Set(pluginKeys(left.id, left.aliases));
  return pluginKeys(right.id, right.aliases).some((key) => keys.has(key));
}

function matchingAppPage(
  row: Row,
  items: Array<{ id: string; name: string; status: string; pages: Array<{ id: string }> }>,
): { extensionId: string; pageId: string } | null {
  const item = items.find((candidate) =>
    candidate.status === "ready"
    && candidate.pages.length > 0
    && (
      samePlugin(
        { id: row.id, aliases: [...(row.catalog?.legacy_ids ?? []), ...(row.entry?.aliases ?? [])] },
        { id: candidate.id },
      )
      || candidate.name === row.name
    )
  );
  const page = item?.pages[0];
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
      name: displayName(plugin.id, plugin.name, plugin.names ?? entry?.names, locale, plugin.keywords),
      description: friendlyAppSummary(plugin.id, plugin.description, locale, plugin.keywords),
      publisher: plugin.publisher,
      official: plugin.official,
      kind: plugin.kind,
      keywords: plugin.keywords,
      purpose,
      iconUrl: plugin.icon_url ?? null,
      catalog: plugin,
      entry,
      added,
      hasUpdate: Boolean(added && (
        compareVersions(plugin.version, entry!.version) > 0 || plugin.behind > 0
      )),
      developing: isDevLinked(entry?.source ?? plugin.source),
      capabilities: appCapabilities({ id: plugin.id, purpose, locale, keywords: plugin.keywords }),
    };
  });
  for (const [id, entry] of Object.entries(entries)) {
    if (used.has(id) || rows.some((row) => row.id === id)) continue;
    const fallback = entry.name || id.replace(/^@[^/]+\//, "");
    const purpose = appPurpose({ id, name: fallback, description: "", kind: entry.kind });
    rows.push({
      id,
      name: displayName(id, fallback, entry.names, locale),
      description: friendlyAppSummary(id, "", locale),
      publisher: id.startsWith("@") ? id.slice(1).split("/")[0] ?? "" : "",
      official: false,
      kind: entry.kind,
      keywords: [],
      purpose,
      iconUrl: null,
      catalog: null,
      entry,
      added: isAdded(entry),
      hasUpdate: false,
      developing: isDevLinked(entry.source),
      capabilities: appCapabilities({ id, purpose, locale }),
    });
  }
  return rows;
}

function compareVersions(left: string, right: string): number {
  const a = left.split(/[.-]/).map((part) => Number(part) || 0);
  const b = right.split(/[.-]/).map((part) => Number(part) || 0);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function searchableText(row: Row): string {
  const keywords = row.keywords.filter((item) =>
    item.length > 1 && !/[/@]/.test(item) && !/^(npm|plugin|connector|kernel)$/i.test(item)
  );
  return `${row.name} ${row.description} ${row.publisher} ${keywords.join(" ")}`.toLowerCase();
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function PluginIcon({
  id,
  purpose,
  iconUrl,
  large,
}: {
  name?: string;
  id?: string;
  purpose: AppPurpose;
  iconUrl?: string | null;
  large?: boolean;
}) {
  const brand = id ? appBrand(id) : null;
  const tone = iconUrl ? "has-image" : brand ? `brand-${brand}` : `tone-${purpose}`;
  return (
    <span className={`plugins-icon ${tone}${large ? " large" : ""}`} aria-hidden="true">
      {iconUrl
        ? <img src={iconUrl} alt="" />
        : <BrandGlyph brand={brand} purpose={purpose} />}
    </span>
  );
}

function BrandGlyph({ brand, purpose }: { brand: AppBrand | null; purpose: AppPurpose }) {
  if (brand === "feishu") return <FeishuGlyph />;
  if (brand === "dingtalk") return <DingTalkGlyph />;
  if (brand === "cursor") return <CursorGlyph />;
  if (brand === "copilot") return <CopilotGlyph />;
  if (brand === "dsh") return <DshGlyph />;
  if (brand === "insights") return <BoardGlyph />;
  if (brand === "server") return <ServerGlyph />;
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

function FeishuGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
      <path d="M7 8.5A4 4 0 0 1 11 4.5h5A3.5 3.5 0 0 1 19.5 8v4.5A3.5 3.5 0 0 1 16 16h-4.2L8 19v-3H7.5A3.5 3.5 0 0 1 4 12.5V11" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" />
      <circle cx="10" cy="10.5" r="0.9" fill="currentColor" />
      <circle cx="14" cy="10.5" r="0.9" fill="currentColor" />
    </svg>
  );
}

function DingTalkGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
      <path d="M12 4.5 14.2 9l4.8.4-3.7 3.2 1.1 4.7L12 15.2 7.6 17.3l1.1-4.7L5 9.4 9.8 9z" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" />
    </svg>
  );
}

function CursorGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
      <path d="M6 5.5 18 12l-6.2 1.4L9.5 19z" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" />
    </svg>
  );
}

function CopilotGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
      <circle cx="8.5" cy="12" r="3.2" fill="none" stroke="currentColor" strokeWidth="1.7" />
      <circle cx="15.5" cy="12" r="3.2" fill="none" stroke="currentColor" strokeWidth="1.7" />
      <path d="M11.7 12h.6" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
    </svg>
  );
}

function DshGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
      <path d="M12 4.5 18.5 12 12 19.5 5.5 12z" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" />
    </svg>
  );
}

function ServerGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
      <rect x="5" y="5" width="14" height="5" rx="1.4" fill="none" stroke="currentColor" strokeWidth="1.7" />
      <rect x="5" y="14" width="14" height="5" rx="1.4" fill="none" stroke="currentColor" strokeWidth="1.7" />
      <circle cx="8.2" cy="7.5" r="0.7" fill="currentColor" />
      <circle cx="8.2" cy="16.5" r="0.7" fill="currentColor" />
    </svg>
  );
}
