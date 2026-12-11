import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  installConnector,
  setConnectorStatus,
  uninstallConnector,
  updateConnectorConfig,
  addPluginSource,
  checkPluginUpdates,
  disableAllPlugins,
  fetchEngine,
  exportPluginManifest as fetchExportedPluginManifest,
  fetchPluginCatalog,
  fetchPluginState,
  installPlugin,
  openSetupTerminal,
  syncAppPlugins,
  installPluginDirectory,
  openLocalPath,
  rollbackPlugin,
  pickDirectory,
  removePluginSource,
  restartKernel,
  setPluginEnabled,
  uninstallPlugin,
  type CatalogPlugin,
  type ManagedPluginEntry,
  type ManagedPluginState,
  type PluginCatalog,
} from "./api";
import { ConnectorSettingsForm } from "./ConnectorSettings";
import { connectionSetupPlan, setupTerminalScript } from "./connector-setup";
import { installationStatusLabel } from "./format";
import { useLocale } from "./LocaleContext";
import type { MessageKey } from "../../shared/i18n.ts";
import type { ConnectorCatalogItem, EngineInstallationView, PersonalEngineView } from "./types";

type PluginTab = "market" | "installed" | "updates";
type DetailTab = "overview" | "changes" | "versions" | "permissions" | "config";

export interface PluginFocus {
  connectorType: string;
  installationId?: string;
}

type ConfigMode = { kind: "new"; connectorType: string } | { kind: "edit"; installationId: string } | null;

interface PluginsPageProps {
  engine: PersonalEngineView | null;
  kindFilter?: "connector" | null;
  focus?: (PluginFocus & { at: number }) | null;
  onChanged?: () => Promise<void>;
  onOpenConnections?: () => void;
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
  catalog: CatalogPlugin | null;
  entry: ManagedPluginEntry | null;
  installed: boolean;
  hasUpdate: boolean;
}

interface Notice {
  tone: "ok" | "error";
  text: string;
  configure?: { pluginId: string; connectorType: string; fresh?: boolean };
  openPage?: { extensionId: string; pageId: string };
}

const KIND_KEYS: Record<string, MessageKey> = {
  connector: "plugins.kindConnector",
  executor: "plugins.kindExecutor",
  app: "plugins.kindApp",
};

const ICON_TONES = ["blue", "teal", "purple", "green", "orange"] as const;

export function PluginsPage({ engine, kindFilter, focus, onChanged, onOpenConnections, onOpenExtension }: PluginsPageProps) {
  const { t, locale } = useLocale();
  const [tab, setTab] = useState<PluginTab>("market");
  const [detailTab, setDetailTab] = useState<DetailTab>("overview");
  const [query, setQuery] = useState(kindFilter ? `/kind:${kindFilter} ` : "");
  const [sourceFilter, setSourceFilter] = useState("all");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<PluginCatalog>({ plugins: [], sources: [] });
  const [state, setState] = useState<ManagedPluginState | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [confirming, setConfirming] = useState<"install" | "disable" | "uninstall" | "rollback" | null>(null);
  const [gearOpen, setGearOpen] = useState(false);
  const [restartDismissed, setRestartDismissed] = useState(false);
  const [configMode, setConfigMode] = useState<ConfigMode>(null);
  const gearRef = useRef<HTMLDivElement | null>(null);
  const appliedFocus = useRef<number | null>(null);

  useEffect(() => {
    if (kindFilter) setQuery(`/kind:${kindFilter} `);
  }, [kindFilter]);

  const reload = useCallback(async (refresh = false) => {
    const [nextCatalog, nextState] = await Promise.all([
      fetchPluginCatalog(refresh),
      fetchPluginState(),
    ]);
    setCatalog(nextCatalog);
    setState(nextState);
    setLoadError(nextState.available ? null : t("plugins.unavailable", { error: nextState.error ?? "" }));
  }, [t]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    reload()
      .catch((cause: unknown) => {
        if (!cancelled) setLoadError(errorText(cause));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [reload]);

  useEffect(() => {
    if (!gearOpen) return;
    const close = (event: MouseEvent) => {
      if (!gearRef.current?.contains(event.target as Node)) setGearOpen(false);
    };
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [gearOpen]);

  const rows = useMemo(() => buildRows(catalog.plugins, state?.plugins ?? {}, locale), [catalog, state, locale]);
  const counts = useMemo(() => ({
    installed: rows.filter((row) => row.installed).length,
    updates: rows.filter((row) => row.hasUpdate).length,
  }), [rows]);

  const visible = useMemo(() => {
    const filter = parseQuery(query);
    return rows.filter((row) => {
      if (tab === "installed" && !row.entry) return false;
      if (tab === "updates" && !row.hasUpdate) return false;
      if (filter.installed && !row.installed) return false;
      if (filter.updates && !row.hasUpdate) return false;
      if (filter.kind && row.kind !== filter.kind) return false;
      if (filter.category && !row.keywords.some((word) => word.toLowerCase().includes(filter.category!))) return false;
      const source = row.catalog?.source.type ?? row.entry?.source.type ?? "";
      if (sourceFilter === "official" ? !row.catalog?.official : sourceFilter !== "all" && source !== sourceFilter) return false;
      if (filter.source && !`${row.catalog?.source.label ?? ""} ${row.publisher} ${source}`.toLowerCase().includes(filter.source)) return false;
      if (!filter.text) return true;
      return `${row.name} ${row.id} ${row.description} ${row.publisher} ${row.keywords.join(" ")}`
        .toLowerCase()
        .includes(filter.text);
    });
  }, [query, rows, sourceFilter, tab]);

  const groups = useMemo(() => groupRows(visible, tab, t), [visible, tab, t]);
  const selected = visible.find((row) => row.id === selectedId) ?? visible[0] ?? null;

  useEffect(() => {
    setConfirming(null);
  }, [selected?.id]);

  useEffect(() => {
    if (!focus || appliedFocus.current === focus.at || rows.length === 0) return;
    const row = rows.find((candidate) =>
      candidate.entry?.runtime?.connector_types.includes(focus.connectorType));
    if (!row) return;
    appliedFocus.current = focus.at;
    setTab("installed");
    setSelectedId(row.id);
    setDetailTab("config");
    setConfigMode(focus.installationId
      ? { kind: "edit", installationId: focus.installationId }
      : { kind: "new", connectorType: focus.connectorType });
  }, [focus, rows]);

  function openConfig(row: Row, connectorType?: string, fresh = true): void {
    setSelectedId(row.id);
    setDetailTab("config");
    const type = connectorType ?? row.entry?.runtime?.connector_types[0];
    setConfigMode(fresh && type ? { kind: "new", connectorType: type } : null);
  }

  const connectorTypes = selected?.entry?.runtime?.connector_types ?? [];
  const connections = (engine?.installations ?? []).filter((item) => connectorTypes.includes(item.connector_type));
  const restartIds = state?.restart_required ?? [];
  const showRestart = restartIds.length > 0 && !restartDismissed;

  async function run(label: string, action: () => Promise<void>): Promise<void> {
    setBusy(label);
    setNotice(null);
    try {
      await action();
      await reload();
      await syncAppPlugins();
      await onChanged?.();
    } catch (cause) {
      setNotice({ tone: "error", text: errorText(cause) });
    } finally {
      setBusy(null);
      setConfirming(null);
    }
  }

  async function install(row: Row, version?: string): Promise<void> {
    await run(`install:${row.id}`, async () => {
      const result = await installPlugin(row.id, version);
      setRestartDismissed(false);
      const stateNow = await fetchPluginState();
      const runtimeTypes = Object.entries(stateNow.plugins).find(([id, entry]) => samePlugin(
        { id: row.id, aliases: row.catalog?.legacy_ids },
        { id, aliases: entry.aliases },
      ))?.[1]?.runtime?.connector_types ?? [];
      const freshInstall = !row.entry && !result.restart_required;
      const settled = freshInstall ? await settleInstalledPlugin(runtimeTypes) : null;
      if (row.kind === "app") await syncAppPlugins();
      const appPage = row.kind === "app"
        ? matchingAppPage(row, await window.regenic?.listExtensions?.() ?? [])
        : null;
      const lines = [
        settled?.created
          ? t("plugins.configuredNotice", { name: row.name })
          : settled?.guided
            ? t(settled.openedTerminal ? "plugins.guideNotice" : "plugins.guideFormNotice", { name: row.name })
            : row.entry
              ? t("plugins.updatedNotice", { name: row.name, version: result.version })
              : row.kind === "app"
                ? t("plugins.installedAppNotice", { name: row.name })
                : t("plugins.installedNotice", { name: row.name }),
        ...result.notes,
      ];
      if (settled?.error) lines.push(settled.error);
      if (result.restart_required) lines.push(t("plugins.restartNotice"));
      const connectorType = settled?.guideType ?? runtimeTypes[0];
      setNotice({
        tone: "ok",
        text: lines.join("\n"),
        configure: connectorType
          ? { pluginId: row.id, connectorType, fresh: Boolean(settled?.guided) }
          : undefined,
        openPage: appPage ?? undefined,
      });
      setTab("installed");
      setSelectedId(row.id);
      if (appPage) onOpenExtension?.(appPage);
      if (settled?.guideType) openConfig(row, settled.guideType, true);
    });
  }

  async function settleInstalledPlugin(types: string[]): Promise<{
    created: boolean;
    guided: boolean;
    openedTerminal: boolean;
    guideType?: string;
    error?: string;
  }> {
    const engineNow = await fetchEngine({ detailed: false });
    let created = false;
    let guided = false;
    let openedTerminal = false;
    let guideType: string | undefined;
    let error: string | undefined;
    for (const type of types) {
      const kind = engineNow.catalog?.find((item) => item.connector_type === type);
      if (!kind) continue;
      const exists = (engineNow.installations ?? []).some((item) => item.connector_type === type);
      if (exists) continue;
      const plan = connectionSetupPlan(kind);
      if (plan.action === "install") {
        try {
          await installConnector(type, plan.config);
          created = true;
        } catch (cause) {
          error = errorText(cause);
          guided = true;
          guideType ??= type;
        }
        continue;
      }
      guided = true;
      guideType ??= type;
      const script = setupTerminalScript(plan.steps, t("connector.terminalDone"));
      if (script && !openedTerminal) {
        try {
          await openSetupTerminal(script);
          openedTerminal = true;
        } catch (cause) {
          error = errorText(cause);
        }
      }
    }
    return { created, guided, openedTerminal, guideType, error };
  }

  async function toggle(row: Row, enabled: boolean): Promise<void> {
    await run(`toggle:${row.id}`, async () => {
      await setPluginEnabled(row.id, enabled);
      setRestartDismissed(false);
    });
  }

  async function updateAll(): Promise<void> {
    const targets = visible.filter((row) => row.hasUpdate);
    await run("updateAll", async () => {
      for (const row of targets) {
        await installPlugin(row.id, row.catalog?.version);
      }
      setRestartDismissed(false);
      setNotice({ tone: "ok", text: t("plugins.updateAllDone", { count: targets.length }) });
    });
  }

  async function exportManifest(): Promise<void> {
    const manifest = await fetchExportedPluginManifest();
    const blob = new Blob([JSON.stringify(manifest, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "regenic-plugins.json";
    anchor.click();
    URL.revokeObjectURL(url);
  }

  async function rollback(row: Row, confirmed = false): Promise<void> {
    await run(`rollback:${row.id}`, async () => {
      await rollbackPlugin(row.id, confirmed);
      setRestartDismissed(false);
      setNotice({ tone: "ok", text: t("plugins.rolledBack", { name: row.name }) });
    });
  }

  async function uninstall(row: Row): Promise<void> {
    await run(`uninstall:${row.id}`, async () => {
      await uninstallPlugin(row.id, false);
      setRestartDismissed(false);
      setNotice({ tone: "ok", text: t("plugins.uninstalledNotice", { name: row.name }) });
    });
  }

  async function restart(): Promise<void> {
    setBusy("restart");
    try {
      await restartKernel();
      await new Promise((resolve) => setTimeout(resolve, 600));
      await reload();
      await onChanged?.();
      setNotice({ tone: "ok", text: t("plugins.restartedNotice") });
    } catch (cause) {
      setNotice({ tone: "error", text: errorText(cause) });
    } finally {
      setBusy(null);
    }
  }

  async function gear(action: "dir" | "source" | "updates" | "open" | "disableAll" | "export"): Promise<void> {
    setGearOpen(false);
    if (action === "export") {
      await run("export", () => exportManifest());
      return;
    }
    if (action === "open") {
      if (state?.plugin_dir) await openLocalPath(state.plugin_dir);
      return;
    }
    if (action === "dir" || action === "source") {
      const picked = await pickDirectory();
      if (!picked) return;
      await run(action, async () => {
        if (action === "dir") {
          await installPluginDirectory(picked);
          setRestartDismissed(false);
          setNotice({ tone: "ok", text: t("plugins.dirInstalledNotice") });
        } else {
          await addPluginSource(picked);
          setNotice({ tone: "ok", text: t("plugins.sourceAddedNotice") });
        }
      });
      return;
    }
    if (action === "updates") {
      await run("updates", async () => {
        const next = await checkPluginUpdates();
        setCatalog(next);
        setTab("updates");
      });
      return;
    }
    if (!window.confirm(t("plugins.confirmDisableAll"))) return;
    await run("disableAll", async () => {
      await disableAllPlugins();
      setRestartDismissed(false);
    });
  }

  const sourceLabels = catalog.sources.map((source) => source.label);

  return (
    <div className="page page-wide plugins-page">
      <header className="page-hero plugins-hero">
        <div>
          <p className="page-eyebrow">{t("plugins.local")}</p>
          <h1>{t("plugins.title")}</h1>
          <p className="page-lead">{t("plugins.lead")}</p>
        </div>
        <div className="plugins-hero-actions">
          <button
            type="button"
            className="plugins-hero-button"
            disabled={busy === "dir"}
            title={t("plugins.installDirHint")}
            onClick={() => void gear("dir")}
          >
            <FolderIcon />
            {t("plugins.installDir")}
          </button>
          <button
            type="button"
            className="plugins-hero-button"
            disabled={busy === "source"}
            title={t("plugins.addSourceHint")}
            onClick={() => void gear("source")}
          >
            <SourceIcon />
            {t("plugins.addSource")}
          </button>
        <div className="plugins-gear" ref={gearRef}>
          <button
            type="button"
            className="plugins-hero-button"
            aria-haspopup="menu"
            aria-expanded={gearOpen}
            onClick={() => setGearOpen((open) => !open)}
          >
            <GearIcon />
            {t("plugins.gearMore")}
          </button>
          {gearOpen ? (
            <div className="plugins-menu" role="menu">
              <button type="button" role="menuitem" onClick={() => void gear("updates")}>{t("plugins.gearCheckUpdates")}</button>
              <button type="button" role="menuitem" disabled={!state} onClick={() => void gear("export")}>{t("plugins.gearExport")}</button>
              <button type="button" role="menuitem" disabled={!state?.plugin_dir} onClick={() => void gear("open")}>{t("plugins.gearOpenDir")}</button>
              <div className="plugins-menu-sep" />
              <button type="button" role="menuitem" className="danger" onClick={() => void gear("disableAll")}>{t("plugins.gearDisableAll")}</button>
            </div>
          ) : null}
        </div>
        </div>
      </header>

      <div className="page-tabs" role="tablist" aria-label={t("plugins.title")}>
        {([
          ["market", t("plugins.market"), null],
          ["installed", t("plugins.installed"), counts.installed],
          ["updates", t("plugins.updates"), counts.updates],
        ] as const).map(([id, label, count]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            className={tab === id ? "active" : ""}
            onClick={() => setTab(id)}
          >
            {label}
            {count !== null ? <span className="page-tab-count">{count}</span> : null}
          </button>
        ))}
      </div>

      {showRestart ? (
        <div className="plugins-banner" role="status">
          <span>{t("plugins.restartBanner", { count: restartIds.length })}</span>
          <div className="plugins-banner-actions">
            <button type="button" className="primary" disabled={busy === "restart"} onClick={() => void restart()}>
              {busy === "restart" ? t("plugins.restarting") : t("plugins.restartNow")}
            </button>
            <button type="button" className="ghost" onClick={() => setRestartDismissed(true)}>
              {t("plugins.restartLater")}
            </button>
          </div>
        </div>
      ) : null}

      {notice ? (
        <div className={`plugins-notice ${notice.tone}`} role="status">
          <p>{notice.text}</p>
          <div className="plugins-banner-actions">
            {notice.openPage ? (
              <button
                type="button"
                className="primary"
                onClick={() => {
                  onOpenExtension?.(notice.openPage!);
                  setNotice(null);
                }}
              >
                {t("plugins.openPage")}
              </button>
            ) : null}
            {notice.configure ? (
              <button
                type="button"
                className="primary"
                onClick={() => {
                  const row = rows.find((candidate) => candidate.id === notice.configure!.pluginId);
                  if (row) openConfig(row, notice.configure!.connectorType, notice.configure!.fresh !== false);
                  setNotice(null);
                }}
              >
                {t("plugins.goConfigure")}
              </button>
            ) : null}
            <button type="button" className="ghost" aria-label={t("plugins.dismiss")} onClick={() => setNotice(null)}>
              ×
            </button>
          </div>
        </div>
      ) : null}
      {loadError ? <p className="action-error">{loadError}</p> : null}

      <section className="card plugins-shell">
        <aside className="plugins-sidebar">
          <div className="plugins-search">
            <SearchIcon />
            <input
              value={query}
              placeholder={t("plugins.searchPlaceholder")}
              aria-label={t("plugins.searchPlaceholder")}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
          <div className="plugins-filters">
            <select
              aria-label={t("plugins.kind")}
              value={parseQuery(query).kind ?? "all"}
              onChange={(event) => setQuery(withKind(query, event.target.value))}
            >
              <option value="all">{t("plugins.kindAll")}</option>
              <option value="connector">{t("plugins.kindConnector")}</option>
              <option value="executor">{t("plugins.kindExecutor")}</option>
              <option value="app">{t("plugins.kindApp")}</option>
            </select>
            <select aria-label={t("plugins.source")} value={sourceFilter} onChange={(event) => setSourceFilter(event.target.value)}>
              <option value="all">{t("plugins.sourceAll")}</option>
              <option value="official">{t("plugins.sourceOfficial")}</option>
              <option value="directory">{t("plugins.sourceDirectory")}</option>
              <option value="npm">npm</option>
            </select>
          </div>
          <div className="plugins-list">
            {loading && rows.length === 0 ? <p className="plugins-empty">{t("plugins.loading")}</p> : null}
            {tab === "updates" && visible.length > 0 ? (
              <div className="plugins-update-all">
                <button type="button" className="primary" disabled={busy === "updateAll"} onClick={() => void updateAll()}>
                  {busy === "updateAll" ? t("plugins.updatingAll") : t("plugins.updateAll")}
                </button>
              </div>
            ) : null}
            {!loading && visible.length === 0 ? (
              <p className="plugins-empty">
                {tab === "updates" ? t("plugins.emptyUpdates") : tab === "installed" ? t("plugins.emptyInstalled") : t("plugins.emptyMarket")}
                {tab === "installed" ? <><br />{t("plugins.emptyInstalledHint")}</> : null}
              </p>
            ) : null}
            {groups.map((group) => (
              <div key={group.label} className="plugins-group">
                <h3>{group.label}</h3>
                {group.rows.map((row) => (
                  <button
                    key={row.id}
                    type="button"
                    className={`plugins-row${selected?.id === row.id ? " active" : ""}`}
                    onClick={() => {
                      setSelectedId(row.id);
                      setDetailTab("overview");
                    }}
                  >
                    <PluginIcon name={row.name} id={row.id} />
                    <span className="plugins-row-copy">
                      <span className="plugins-row-title">
                        {row.name}
                        {row.official ? <OfficialMark label={t("plugins.official")} /> : null}
                      </span>
                      <span className="plugins-row-meta">
                        {row.publisher || "—"} · {kindLabel(row.kind, t)}
                      </span>
                    </span>
                    <span className={`plugins-row-state ${rowState(row)}`}>{rowStateLabel(row, t)}</span>
                  </button>
                ))}
              </div>
            ))}
          </div>
          {sourceLabels.length > 0 ? (
            <p className="plugins-sources">{t("plugins.sourcesFooter", { list: sourceLabels.join(" · ") })}</p>
          ) : null}
        </aside>

        <article className="plugins-detail">
          {selected ? (
            <PluginDetail
              row={selected}
              tab={detailTab}
              onTab={setDetailTab}
              busy={busy}
              confirming={confirming}
              onConfirm={setConfirming}
              connectionCount={connections.length}
              restartPending={restartIds.includes(selected.id)}
              onInstall={(version) => void install(selected, version)}
              onToggle={(enabled) => void toggle(selected, enabled)}
              onUninstall={() => void uninstall(selected)}
              onRollback={(confirmed) => void rollback(selected, confirmed)}
              onAddConnection={connectorTypes[0] ? () => openConfig(selected) : undefined}
              onOpenPage={selected.kind === "app" && selected.installed
                ? () => {
                    void window.regenic?.listExtensions?.().then((items) => {
                      const page = matchingAppPage(selected, items);
                      if (page) onOpenExtension?.(page);
                    });
                  }
                : undefined}
              configPanel={selected.installed && connectorTypes.length > 0 ? (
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
                  onOpenConnections={onOpenConnections}
                />
              ) : undefined}
              onRemoveSource={selected.catalog?.source.type === "directory" && selected.catalog.source.path
                ? () => void run("source", async () => {
                    await removePluginSource(sourceRootOf(selected.catalog!, catalog));
                  })
                : undefined}
            />
          ) : (
            <div className="plugins-detail-empty">{loading ? t("plugins.loading") : t("plugins.detailEmpty")}</div>
          )}
        </article>
      </section>
    </div>
  );
}

function PluginDetail({
  row,
  tab,
  onTab,
  busy,
  confirming,
  onConfirm,
  connectionCount,
  restartPending,
  onInstall,
  onToggle,
  onUninstall,
  onRollback,
  onAddConnection,
  onOpenPage,
  onRemoveSource,
  configPanel,
}: {
  row: Row;
  tab: DetailTab;
  onTab: (tab: DetailTab) => void;
  busy: string | null;
  confirming: "install" | "disable" | "uninstall" | "rollback" | null;
  onConfirm: (value: "install" | "disable" | "uninstall" | "rollback" | null) => void;
  connectionCount: number;
  restartPending: boolean;
  onInstall: (version?: string) => void;
  onToggle: (enabled: boolean) => void;
  onUninstall: () => void;
  onRollback?: (confirmed: boolean) => void;
  onAddConnection?: () => void;
  onOpenPage?: () => void;
  onRemoveSource?: () => void;
  configPanel?: ReactNode;
}) {
  const { t } = useLocale();
  const entry = row.entry;
  const catalog = row.catalog;
  const installing = busy === `install:${row.id}`;
  const toggling = busy === `toggle:${row.id}`;
  const removing = busy === `uninstall:${row.id}`;
  const releases = catalog?.releases ?? [];
  const compatibleRelease = releases.find((release) => release.compatible);
  const compatible = !catalog || Boolean(compatibleRelease);
  const [chosen, setChosen] = useState(catalog?.version ?? "");
  useEffect(() => {
    setChosen(catalog?.version ?? entry?.version ?? "");
  }, [row.id, catalog?.version, entry?.version]);
  const version = chosen || (entry && !entry.uninstalled ? entry.version : catalog?.version ?? "");
  const incompatibleNote = releases.find((release) => !release.compatible)?.note;

  return (
    <>
      <header className="plugins-detail-head">
        <PluginIcon name={row.name} id={row.id} large />
        <div className="plugins-detail-title">
          <h2>{row.name}</h2>
          <p className="plugins-detail-meta">
            {row.publisher || "—"}
            {row.official ? ` · ${t("plugins.official")}` : ""}
            {` · ${kindLabel(row.kind, t)}`}
            {version ? ` · ${version}` : ""}
          </p>
          {releases.length > 1 ? (
            <label className="plugins-version-picker">
              <select aria-label={t("plugins.colVersion")} value={version} onChange={(event) => setChosen(event.target.value)}>
                {releases.map((release) => (
                  <option key={release.version} value={release.version} disabled={!release.compatible}>
                    {release.version}{release.channel === "beta" ? ` (${t("plugins.beta")})` : ""}{release.compatible ? "" : ` · ${release.note ?? t("plugins.incompatible")}`}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <div className="plugins-detail-actions">
            {!row.installed && !entry?.enabled ? (
              row.entry && !row.entry.uninstalled ? null : catalog?.install_blocked ? (
                <p className="plugins-inline-hint">{catalog.install_blocked}</p>
              ) : (
                <button
                  type="button"
                  className="primary"
                  disabled={!catalog || !compatible || installing}
                  onClick={() => onConfirm("install")}
                >
                  {installing ? t("plugins.installing") : compatible ? t("plugins.install") : (incompatibleNote || t("plugins.incompatible"))}
                </button>
              )
            ) : null}
            {row.hasUpdate ? (
              <button type="button" className="primary" disabled={installing} onClick={() => onConfirm("install")}>
                {installing ? t("plugins.updating") : t("plugins.update")}
              </button>
            ) : null}
            {row.installed && onOpenPage ? (
              <button type="button" className={row.hasUpdate ? "ghost" : "primary"} onClick={onOpenPage}>
                {t("plugins.openPage")}
              </button>
            ) : null}
            {row.installed && onAddConnection ? (
              <button type="button" className={row.hasUpdate ? "ghost" : "primary"} onClick={onAddConnection}>
                {t("plugins.addConnection")}
              </button>
            ) : null}
            {entry && !entry.uninstalled ? (
              entry.enabled ? (
                <button type="button" className="ghost" disabled={toggling} onClick={() => onConfirm("disable")}>
                  {t("plugins.disable")}
                </button>
              ) : (
                <button type="button" className="ghost" disabled={toggling} onClick={() => onToggle(true)}>
                  {t("plugins.enable")}
                </button>
              )
            ) : null}
            {entry && !entry.uninstalled && onRollback ? (
              <button
                type="button"
                className="ghost"
                onClick={() => entry.rollback === "backup_required" ? onConfirm("rollback") : onRollback(false)}
              >
                {t("plugins.rollback")}
              </button>
            ) : null}
            <button
              type="button"
              className="ghost"
              onClick={() => void navigator.clipboard?.writeText(row.id)}
            >
              {t("plugins.copyId")}
            </button>
            {entry && !entry.uninstalled && entry.source.type !== "env" && entry.source.type !== "builtin" ? (
              <button type="button" className="ghost danger" disabled={removing} onClick={() => onConfirm("uninstall")}>
                {t("plugins.uninstall")}
              </button>
            ) : null}
          </div>
        </div>
      </header>

      {confirming ? (
        <div className="plugins-confirm">
          {confirming === "install" ? (
            <>
              <p>
                {t("plugins.confirmInstall", {
                  name: row.name,
                  version,
                  publisher: `${row.publisher || "—"}${row.official ? `（${t("plugins.official")}）` : ""}`,
                })}
              </p>
              {catalog?.source.type === "directory" ? <p className="muted">{t("plugins.confirmPull")}</p> : null}
              <div className="plugins-confirm-actions">
                <button type="button" className="primary" disabled={installing} onClick={() => onInstall(version)}>
                  {installing ? t("plugins.installing") : row.hasUpdate ? t("plugins.update") : t("plugins.install")}
                </button>
                <button type="button" className="ghost" onClick={() => onConfirm(null)}>{t("plugins.cancel")}</button>
              </div>
            </>
          ) : null}
          {confirming === "disable" ? (
            <>
              <p>{t("plugins.confirmDisable", { name: row.name, count: connectionCount })}</p>
              <div className="plugins-confirm-actions">
                <button type="button" className="primary" disabled={toggling} onClick={() => onToggle(false)}>{t("plugins.disable")}</button>
                <button type="button" className="ghost" onClick={() => onConfirm(null)}>{t("plugins.cancel")}</button>
              </div>
            </>
          ) : null}
          {confirming === "rollback" ? (
            <>
              <p>{t("plugins.confirmRollback", { name: row.name })}</p>
              <div className="plugins-confirm-actions">
                <button type="button" className="primary" disabled={busy === `rollback:${row.id}`} onClick={() => onRollback?.(true)}>
                  {t("plugins.rollback")}
                </button>
                <button type="button" className="ghost" onClick={() => onConfirm(null)}>{t("plugins.cancel")}</button>
              </div>
            </>
          ) : null}
          {confirming === "uninstall" ? (
            connectionCount > 0 ? (
              <>
                <p>{t("plugins.uninstallBlocked", { count: connectionCount })}</p>
                <div className="plugins-confirm-actions">
                  <button type="button" className="ghost" onClick={() => onConfirm(null)}>{t("plugins.cancel")}</button>
                </div>
              </>
            ) : (
              <>
                <p>{t("plugins.confirmUninstall", { name: row.name })}</p>
                <div className="plugins-confirm-actions">
                  <button type="button" className="primary danger" disabled={removing} onClick={onUninstall}>{t("plugins.uninstall")}</button>
                  <button type="button" className="ghost" onClick={() => onConfirm(null)}>{t("plugins.cancel")}</button>
                </div>
              </>
            )
          ) : null}
        </div>
      ) : null}

      {restartPending ? <p className="plugins-inline-hint">{t("plugins.restartNotice")}</p> : null}
      {entry?.runtime?.error ? <p className="action-error">{entry.runtime.error}</p> : null}
      {entry?.status && entry.status !== "已卸载但保留数据" ? <p className="plugins-inline-hint">{entry.status}</p> : null}

      <div className="plugins-detail-tabs" role="tablist">
        {([
          ["overview", t("plugins.tabOverview")],
          ["changes", t("plugins.tabChanges")],
          ["versions", t("plugins.tabVersions")],
          ["permissions", t("plugins.tabPermissions")],
          ["config", t("plugins.tabConfig")],
        ] as const).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            className={tab === id ? "active" : ""}
            onClick={() => onTab(id)}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="plugins-detail-body">
        {tab === "overview" ? (
          <>
            <p className="plugins-description">{row.description || t("plugins.noDescription")}</p>
            {catalog && catalog.behind > 0 ? <p className="plugins-inline-hint">{t("plugins.behind", { count: catalog.behind })}</p> : null}
            <dl className="plugins-facts">
              <dt>{t("plugins.fieldId")}</dt>
              <dd className="mono">{row.id}</dd>
              <dt>{t("plugins.fieldStatus")}</dt>
              <dd>{statusLabel(row, restartPending, t)}</dd>
              <dt>{t("plugins.fieldSource")}</dt>
              <dd>{sourceLabel(row, t)}</dd>
              {catalog?.source.path ?? entry?.source.path ? (
                <>
                  <dt>{t("plugins.fieldPath")}</dt>
                  <dd className="mono">{catalog?.source.path ?? entry?.source.path}</dd>
                </>
              ) : null}
              {entry?.runtime?.connector_types.length ? (
                <>
                  <dt>{t("plugins.fieldTypes")}</dt>
                  <dd className="mono">{entry.runtime.connector_types.join(", ")}</dd>
                </>
              ) : null}
              {catalog?.homepage ? (
                <>
                  <dt>{t("plugins.fieldHomepage")}</dt>
                  <dd>
                    <button type="button" className="link" onClick={() => void window.regenic?.openExternal(catalog.homepage!)}>
                      {catalog.homepage}
                    </button>
                  </dd>
                </>
              ) : null}
            </dl>
            {onRemoveSource ? (
              <button type="button" className="link plugins-remove-source" onClick={onRemoveSource}>
                {t("plugins.removeSource")}
              </button>
            ) : null}
          </>
        ) : null}

        {tab === "changes" ? (
          releases.some((release) => release.changelog) ? (
            <ol className="plugins-changes">
              {releases.map((release) => (
                <li key={release.version}>
                  <span className="plugins-change-date">{release.version}</span>
                  <span>
                    {release.changelog}
                    {release.restart === "restart_kernel" ? ` · ${t("plugins.needsRestart")}` : ""}
                    {release.data_version != null ? ` · ${t("plugins.migratesData")}` : ""}
                  </span>
                </li>
              ))}
            </ol>
          ) : catalog && catalog.changes.length > 0 ? (
            <ol className="plugins-changes">
              {catalog.changes.map((change) => (
                <li key={change.commit}>
                  <span className="plugins-change-date">{change.date}</span>
                  <span>{change.subject}</span>
                  <span className="mono plugins-change-commit">{change.commit}</span>
                </li>
              ))}
            </ol>
          ) : (
            <p className="muted">{t("plugins.noChanges")}</p>
          )
        ) : null}

        {tab === "versions" ? (
          catalog && catalog.releases.length > 0 ? (
            <table className="plugins-versions">
              <thead>
                <tr>
                  <th>{t("plugins.colVersion")}</th>
                  <th>{t("plugins.colDate")}</th>
                  <th>{t("plugins.colCompat")}</th>
                </tr>
              </thead>
              <tbody>
                {catalog.releases.map((release) => (
                  <tr key={release.version} className={release.version === entry?.version ? "current" : ""}>
                    <td className="mono">
                      {release.version}
                      {release.version === entry?.version ? <span className="plugins-tag">{t("plugins.currentVersion")}</span> : null}
                    </td>
                    <td>{release.published_at ? release.published_at.slice(0, 10) : "—"}</td>
                    <td>{release.compatible ? t("plugins.compatOk") : release.note ?? t("plugins.incompatible")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="muted">{t("plugins.noVersions")}</p>
          )
        ) : null}

        {tab === "permissions" ? (
          <div className="plugins-permissions">
            <p className="plugins-permission-row">
              <strong>{t("plugins.permissionProcess")}</strong>
              <span>{row.kind === "app" ? t("plugins.permissionApp") : t("plugins.permissionConnector")}</span>
            </p>
            <p className="muted">{t("plugins.permissionLead")}</p>
          </div>
        ) : null}

        {tab === "config" ? (
          configPanel ?? <p className="muted">{t("plugins.configNotInstalled")}</p>
        ) : null}
      </div>
    </>
  );
}

function localizedPluginName(name: string, names: Record<string, string> | undefined, locale: string): string {
  const localized = names?.[locale]?.trim();
  return localized || name;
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
    const installed = Boolean(entry && !entry.uninstalled && entry.enabled);
    return {
      id: plugin.id,
      name: localizedPluginName(plugin.name, plugin.names ?? entry?.names, locale),
      description: plugin.description,
      publisher: plugin.publisher,
      official: plugin.official,
      kind: plugin.kind,
      keywords: plugin.keywords,
      catalog: plugin,
      entry,
      installed,
      hasUpdate: Boolean(entry && !entry.uninstalled && (
        compareVersions(plugin.version, entry.version) > 0 || plugin.behind > 0
      )),
    };
  });
  for (const [id, entry] of Object.entries(entries)) {
    if (used.has(id) || rows.some((row) => row.id === id)) continue;
    rows.push({
      id,
      name: localizedPluginName(entry.name || id.replace(/^@[^/]+\//, ""), entry.names, locale),
      description: "",
      publisher: id.startsWith("@") ? id.slice(1).split("/")[0] ?? "" : "",
      official: false,
      kind: entry.kind,
      keywords: [],
      catalog: null,
      entry,
      installed: !entry.uninstalled && entry.enabled,
      hasUpdate: false,
    });
  }
  return rows;
}

function groupRows(
  rows: Row[],
  tab: PluginTab,
  t: (key: MessageKey, vars?: Record<string, string | number>) => string,
): Array<{ label: string; rows: Row[] }> {
  const buckets = new Map<string, Row[]>();
  const order: string[] = [];
  const add = (label: string, row: Row) => {
    if (!buckets.has(label)) {
      buckets.set(label, []);
      order.push(label);
    }
    buckets.get(label)!.push(row);
  };
  for (const row of rows) {
    if (tab === "installed") {
      if (row.entry?.source.type === "builtin") add(t("plugins.groupBuiltin"), row);
      else if (row.entry?.uninstalled) add(t("plugins.groupRetained"), row);
      else if (row.entry?.source.mode === "link" || row.entry?.source.type === "directory" || row.entry?.source.type === "env") {
        add(t("plugins.groupDirectory"), row);
      } else if (row.entry?.enabled) add(t("plugins.groupEnabled"), row);
      else add(t("plugins.groupDisabled"), row);
      continue;
    }
    if (tab === "updates") {
      add(t("plugins.updates"), row);
      continue;
    }
    const source = row.catalog?.source.type ?? "directory";
    add(
      row.catalog?.official
        ? t("plugins.sourceOfficial")
        : source === "npm"
          ? t("plugins.groupNpm")
          : t("plugins.sourceDirectory"),
      row,
    );
  }
  return order.map((label) => ({ label, rows: buckets.get(label)! }));
}

function parseQuery(query: string): {
  text: string;
  kind?: string;
  category?: string;
  source?: string;
  installed: boolean;
  updates: boolean;
} {
  const result = { text: "", installed: false, updates: false } as ReturnType<typeof parseQuery>;
  const words: string[] = [];
  for (const token of query.trim().split(/\s+/).filter(Boolean)) {
    const lower = token.toLowerCase();
    if (lower.startsWith("/kind:")) result.kind = lower.slice(6) || undefined;
    else if (lower.startsWith("/category:")) result.category = lower.slice(10) || undefined;
    else if (lower.startsWith("/source:")) result.source = lower.slice(8) || undefined;
    else if (lower === "/installed") result.installed = true;
    else if (lower === "/updates") result.updates = true;
    else words.push(lower);
  }
  result.text = words.join(" ");
  return result;
}

function withKind(query: string, kind: string): string {
  const rest = query.split(/\s+/).filter((token) => token && !token.toLowerCase().startsWith("/kind:"));
  return [kind === "all" ? "" : `/kind:${kind}`, ...rest].filter(Boolean).join(" ") + (kind === "all" && rest.length === 0 ? "" : " ");
}

function rowState(row: Row): string {
  if (row.hasUpdate) return "update";
  if (row.entry && !row.entry.uninstalled && !row.entry.enabled) return "disabled";
  if (row.installed) return "installed";
  if (row.catalog && row.catalog.releases.length > 0 && !row.catalog.releases.some((release) => release.compatible)) {
    return "incompatible";
  }
  return "available";
}

function rowStateLabel(row: Row, t: (key: MessageKey) => string): string {
  switch (rowState(row)) {
    case "update": return t("plugins.update");
    case "disabled": return t("plugins.statusDisabled");
    case "installed": return t("plugins.installedAction");
    case "incompatible": return row.catalog?.releases.find((release) => release.note)?.note ?? t("plugins.incompatible");
    default: return t("plugins.install");
  }
}

function statusLabel(row: Row, restartPending: boolean, t: (key: MessageKey) => string): string {
  const entry = row.entry;
  if (!entry || entry.uninstalled) return t("plugins.statusNotInstalled");
  if (!entry.enabled) return t("plugins.statusDisabled");
  if (restartPending) return t("plugins.statusRestart");
  if (entry.runtime?.status === "loaded") return t("plugins.statusRunning");
  if (entry.runtime?.status === "failed") return t("plugins.statusFailed");
  if (entry.kind === "app" || entry.kind === "theme" || entry.kind === "language") return t("plugins.statusRunning");
  return t("plugins.statusRestart");
}

function sourceLabel(row: Row, t: (key: MessageKey) => string): string {
  const type = row.catalog?.source.type ?? row.entry?.source.type;
  if (row.catalog?.official) return t("plugins.sourceOfficial");
  if (type === "npm") return "npm";
  if (row.entry?.source.mode === "link" || type === "directory") return t("plugins.sourceDirectory");
  return type ?? "—";
}

function kindLabel(kind: string, t: (key: MessageKey) => string): string {
  const key = KIND_KEYS[kind];
  return key ? t(key) : kind;
}

function sourceRootOf(plugin: CatalogPlugin, catalog: PluginCatalog): string {
  const path = plugin.source.path ?? "";
  const root = catalog.sources
    .filter((source) => source.type === "directory" && source.path && path.startsWith(source.path))
    .sort((a, b) => (b.path?.length ?? 0) - (a.path?.length ?? 0))[0];
  return root?.path ?? path;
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

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function PluginIcon({ name, id, large }: { name: string; id: string; large?: boolean }) {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  const tone = ICON_TONES[hash % ICON_TONES.length];
  const letter = (name.trim()[0] ?? "?").toUpperCase();
  return (
    <span className={`plugins-icon tone-${tone}${large ? " large" : ""}`} aria-hidden="true">
      {letter}
    </span>
  );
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

function GearIcon() {
  return (
    <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
      <circle cx="10" cy="10" r="2.6" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path
        d="M10 2.5v2M10 15.5v2M2.5 10h2M15.5 10h2M4.7 4.7l1.4 1.4M13.9 13.9l1.4 1.4M4.7 15.3l1.4-1.4M13.9 6.1l1.4-1.4"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

function FolderIcon() {
  return (
    <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
      <path
        d="M2.75 5.5a1.5 1.5 0 0 1 1.5-1.5h3.2l1.6 1.75h6.7a1.5 1.5 0 0 1 1.5 1.5v7.25a1.5 1.5 0 0 1-1.5 1.5H4.25a1.5 1.5 0 0 1-1.5-1.5z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      <path d="M10 8.5v5M7.5 11h5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function SourceIcon() {
  return (
    <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
      <ellipse cx="10" cy="5" rx="6.25" ry="2.25" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path
        d="M3.75 5v5c0 1.25 2.8 2.25 6.25 2.25S16.25 11.25 16.25 10V5M3.75 10v5c0 1.25 2.8 2.25 6.25 2.25s6.25-1 6.25-2.25v-5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
      />
    </svg>
  );
}

function ConnectionPanel({
  kinds,
  installations,
  mode,
  onMode,
  onChanged,
  onOpenConnections,
}: {
  kinds: ConnectorCatalogItem[];
  installations: EngineInstallationView[];
  mode: ConfigMode;
  onMode: (mode: ConfigMode) => void;
  onChanged: () => Promise<void>;
  onOpenConnections?: () => void;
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
      setError(cause instanceof Error ? cause.message : String(cause));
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
                  className="primary"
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
                  {t("plugins.addConnection")}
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
                  submitLabel={t("connector.install")}
                  busyLabel={t("connector.installing")}
                  showSetup
                  onSubmit={(config) =>
                    void run(`new:${kind.connector_type}`, async () => {
                      const installed = await installConnector(kind.connector_type, config);
                      const code = installed.pairing_code?.trim();
                      if (code) setPairing((current) => ({ ...current, [installed.id]: code }));
                      onMode({ kind: "edit", installationId: installed.id });
                    })}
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
      {onOpenConnections ? (
        <p className="muted plugins-config-foot">
          {t("plugins.configSyncHint")}{" "}
          <button type="button" className="link" onClick={onOpenConnections}>{t("plugins.configOpenConnections")}</button>
        </p>
      ) : null}
    </div>
  );
}
