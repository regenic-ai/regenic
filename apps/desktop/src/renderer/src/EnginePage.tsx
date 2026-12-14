import { useEffect, useRef, useState } from "react";
import {
  installConnector,
  releaseConnectorStream,
  retryConnectorQuarantines,
  setConnectorStatus,
  setExecutorStatus,
  uninstallConnector,
  updateConnectorConfig,
} from "./api";
import { ConnectorKind } from "./ConnectorSettings";
import { connectorAnomalies } from "./connector-anomalies";
import { releasableStreams } from "./connector-recovery";
import { AgentList } from "./ExecutorSettings";
import { connectorActionError } from "./format";
import { useLocale } from "./LocaleContext";
import type { PluginFocus } from "./PluginsPage";
import type {
  ConnectorCatalogItem,
  PersonalEngineView,
} from "./types";

export function EnginePage({
  engine,
  error,
  onChanged,
  onOpenPlugins,
  openInstallType,
  initialTab = "handlers",
}: {
  engine: PersonalEngineView | null;
  error: string | null;
  onChanged: () => Promise<void>;
  onOpenPlugins: (focus?: PluginFocus) => void;
  openInstallType?: string | null;
  initialTab?: "sources" | "handlers";
}) {
  const { t } = useLocale();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [installingType, setInstallingType] = useState<string | null>(null);
  const [pairingCodes, setPairingCodes] = useState<Record<string, string>>({});
  const [pendingUninstallIds, setPendingUninstallIds] = useState<string[]>([]);
  const [actionError, setActionError] = useState<string | null>(null);
  const [tab, setTab] = useState<"sources" | "handlers">(initialTab);
  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);
  const actionLock = useRef(false);

  useEffect(() => {
    if (openInstallType) setInstallingType(openInstallType);
  }, [openInstallType]);

  const runAction = async (id: string, action: () => Promise<void>) => {
    if (actionLock.current) {
      return false;
    }
    actionLock.current = true;
    setBusyId(id);
    setActionError(null);
    try {
      await action();
      await onChanged();
      return true;
    } catch (caught) {
      setActionError(
        caught instanceof Error ? connectorActionError(caught) : t("engine.actionFailed"),
      );
      return false;
    } finally {
      setBusyId(null);
      actionLock.current = false;
    }
  };

  if (!engine) {
    return (
      <div className="page page-wide page-apps">
        <header className="page-hero">
          <p className="page-eyebrow">{t("engine.eyebrow")}</p>
          <h1>{t("engine.title")}</h1>
          <p className="page-lead">{error ?? t("engine.disconnected")}</p>
        </header>
      </div>
    );
  }

  const unsignedPlugins = unsignedPluginCount(engine);
  const failedPlugins = failedPluginCount(engine);
  const catalog = engine.catalog ?? [];
  const listedKinds = catalog.filter(
    (kind) => kind.installed || kind.connector_type === openInstallType,
  );
  const renderKind = (kind: ConnectorCatalogItem) => (
    <ConnectorKind
      key={kind.connector_type}
      kind={kind}
      onConfigure={(installationId) =>
        onOpenPlugins({ connectorType: kind.connector_type, installationId })}
      installations={engine.installations.filter(
        (item) =>
          item.connector_type === kind.connector_type &&
          !pendingUninstallIds.includes(item.id),
      )}
      busyId={busyId}
      installing={installingType === kind.connector_type}
      pendingUninstall={engine.installations.some(
        (item) =>
          item.connector_type === kind.connector_type &&
          pendingUninstallIds.includes(item.id),
      )}
      pairingCode={pairingCodes}
      onOpenInstall={() => {
        if (actionLock.current || busyId !== null) {
          return;
        }
        setInstallingType(kind.connector_type);
      }}
      onCloseInstall={() => {
        if (actionLock.current || busyId === kind.connector_type) {
          return;
        }
        setInstallingType(null);
      }}
      onInstall={(config) =>
        void runAction(kind.connector_type, async () => {
          const installed = await installConnector(
            kind.connector_type,
            config,
          );
          if (installed.pairing_code?.trim()) {
            setPairingCodes((current) => ({
              ...current,
              [installed.id]: installed.pairing_code!.trim(),
            }));
          }
          setInstallingType(null);
        })
      }
      onRetryQuarantines={(id) =>
        void runAction(id, async () => {
          await retryConnectorQuarantines(id);
        })
      }
      onEnable={(installation) =>
        void runAction(installation.id, async () => {
          await setConnectorStatus(
            installation.id,
            "enabled",
          );
        })
      }
      onUpdate={(installation, config) =>
        runAction(installation.id, async () => {
          await updateConnectorConfig(installation.id, config);
        })
      }
      error={actionError}
      onRefresh={onChanged}
      onPairingCode={(id, code) => {
        setPairingCodes((current) => ({ ...current, [id]: code }));
      }}
      onUninstall={(installation) => {
        if (
          actionLock.current ||
          busyId !== null ||
          pendingUninstallIds.includes(installation.id)
        ) {
          return;
        }
        if (
          !window.confirm(
            t("engine.uninstallConfirm", {
              type: kind.title,
              name: installation.label,
            }),
          )
        ) {
          return;
        }
        setPendingUninstallIds((current) =>
          current.includes(installation.id)
            ? current
            : [...current, installation.id],
        );
        void runAction(installation.id, async () => {
          await uninstallConnector(installation.id);
          setPairingCodes((current) => {
            const next = { ...current };
            delete next[installation.id];
            return next;
          });
        }).then((ok) => {
          if (!ok) {
            setPendingUninstallIds((current) =>
              current.filter((id) => id !== installation.id),
            );
          }
        });
      }}
      releases={releasableStreams(connectorAnomalies(engine)).filter((item) =>
        engine.installations.some(
          (installation) =>
            installation.id === item.installationId &&
            installation.connector_type === kind.connector_type &&
            !pendingUninstallIds.includes(installation.id),
        ),
      )}
      onRelease={(installationId, streamKey) => {
        void runAction(streamKey, () =>
          releaseConnectorStream(installationId, streamKey),
        );
      }}
    />
  );

  return (
    <div className="page page-wide page-apps">
      <header className="page-hero">
        <p className="page-eyebrow">{t("engine.eyebrow")}</p>
        <h1>{t("engine.title")}</h1>
        <p className="page-lead">{t("engine.lead")}</p>
      </header>
      <div className="page-tabs" role="tablist" aria-label={t("engine.title")}>
        {([
          ["sources", t("engine.tabSources"), engine.installations.length],
          ["handlers", t("engine.tabHandlers"), (engine.executor_installations ?? []).length],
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
            <span className="page-tab-count">{count}</span>
          </button>
        ))}
      </div>
      {tab === "sources" ? (
        <>
          <section className="card engine-connectors" id="engine-connector-config">
            <div className="card-head">
              <div className="card-title">
                <h2 className="settings-heading">{t("engine.connectors")}</h2>
              </div>
            </div>
            {unsignedPlugins > 0 ? (
              <p className="action-hint">
                {t("engine.unsignedPlugins", { count: unsignedPlugins })}
              </p>
            ) : null}
            {failedPlugins > 0 ? (
              <p className="action-error">
                {t("engine.failedPlugins", { count: failedPlugins })}
              </p>
            ) : null}
            <p className="muted">{t("plugins.connectorListLead")}</p>
            {listedKinds.map(renderKind)}
            <button type="button" className="ghost" onClick={() => onOpenPlugins()}>
              {t("plugins.addConnector")}
            </button>
            {actionError ? <p className="action-error">{actionError}</p> : null}
          </section>
        </>
      ) : (
        <section className="card engine-connectors">
          <div className="card-head">
            <div className="card-title">
              <h2 className="settings-heading">{t("engine.executors")}</h2>
            </div>
          </div>
          <p className="muted">{t("engine.executorsLead")}</p>
          <AgentList
            agents={engine.executor_installations ?? []}
            apps={engine.installations}
            busyId={busyId}
            onToggle={(agent) =>
              void runAction(`ex:${agent.id}`, async () => {
                await setExecutorStatus(
                  agent.id,
                  agent.status === "disabled" ? "enabled" : "disabled",
                );
              })
            }
          />
          {actionError ? <p className="action-error">{actionError}</p> : null}
        </section>
      )}
    </div>
  );
}

function unsignedPluginCount(engine: PersonalEngineView): number {
  return (engine.plugins ?? []).filter(
    (item) =>
      item.origin === "extra" &&
      item.trust === "unsigned" &&
      item.status === "loaded",
  ).length;
}

function failedPluginCount(engine: PersonalEngineView): number {
  return (engine.plugins ?? []).filter((item) => item.status === "failed").length;
}
