import { useCallback, useEffect, useState } from "react";
import {
  addPluginSource,
  checkPluginUpdates,
  disableAllPlugins,
  exportPluginManifest as fetchExportedPluginManifest,
  fetchPluginState,
  installPluginDirectory,
  openLocalPath,
  pickDirectory,
  syncAppPlugins,
} from "./api";
import { useLocale } from "./LocaleContext";

export function PluginDeveloperSettings({ onChanged }: { onChanged: () => Promise<void> }) {
  const { t } = useLocale();
  const [pluginDir, setPluginDir] = useState<string | null>(null);
  const [remoteCore, setRemoteCore] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  const reload = useCallback(async () => {
    const next = await fetchPluginState();
    setPluginDir(next.plugin_dir);
    setRemoteCore(next.deployment === "server");
  }, []);

  useEffect(() => {
    void reload().catch(() => undefined);
  }, [reload]);

  async function run(label: string, action: () => Promise<void>): Promise<void> {
    setBusy(label);
    setNotice(null);
    try {
      await action();
      await reload();
      await syncAppPlugins();
      await onChanged();
    } catch (cause) {
      setNotice({ tone: "error", text: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      setBusy(null);
    }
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

  return (
    <section className="card" id="settings-developer">
      <details className="sync-settings-advanced">
        <summary>
          <div>
            <h2 className="settings-heading">{t("settings.developer")}</h2>
            <p className="muted">{t("settings.developerLead")}</p>
          </div>
          <Chevron />
        </summary>
        <div className="sync-settings-advanced-body developer-tools">
          {remoteCore ? <p className="muted">{t("plugins.machineRemoteHint")}</p> : null}
          <div className="developer-tools-row">
            <button
              type="button"
              className="ghost"
              disabled={remoteCore || busy === "dir"}
              title={remoteCore ? t("plugins.machineRemoteHint") : t("plugins.installDirHint")}
              onClick={() => {
                void (async () => {
                  const picked = await pickDirectory();
                  if (!picked) return;
                  await run("dir", async () => {
                    await installPluginDirectory(picked);
                    setNotice({ tone: "ok", text: t("plugins.dirInstalledNotice") });
                  });
                })();
              }}
            >
              {t("plugins.installDir")}
            </button>
            <button
              type="button"
              className="ghost"
              disabled={remoteCore || busy === "source"}
              title={remoteCore ? t("plugins.machineRemoteHint") : t("plugins.addSourceHint")}
              onClick={() => {
                void (async () => {
                  const picked = await pickDirectory();
                  if (!picked) return;
                  await run("source", async () => {
                    await addPluginSource(picked);
                    setNotice({ tone: "ok", text: t("plugins.sourceAddedNotice") });
                  });
                })();
              }}
            >
              {t("plugins.addSource")}
            </button>
            <button
              type="button"
              className="ghost"
              disabled={remoteCore || busy === "updates"}
              title={remoteCore ? t("plugins.machineRemoteHint") : undefined}
              onClick={() => void run("updates", async () => {
                await checkPluginUpdates();
              })}
            >
              {t("plugins.gearCheckUpdates")}
            </button>
            <button type="button" className="ghost" disabled={busy === "export"} onClick={() => void run("export", () => exportManifest())}>
              {t("plugins.gearExport")}
            </button>
            <button
              type="button"
              className="ghost"
              disabled={remoteCore || !pluginDir}
              title={remoteCore ? t("plugins.machineRemoteHint") : undefined}
              onClick={() => {
                if (pluginDir) void openLocalPath(pluginDir);
              }}
            >
              {t("plugins.gearOpenDir")}
            </button>
            <button
              type="button"
              className="ghost danger"
              disabled={busy === "disableAll"}
              onClick={() => {
                if (!window.confirm(t("plugins.confirmDisableAll"))) return;
                void run("disableAll", async () => {
                  await disableAllPlugins();
                });
              }}
            >
              {t("plugins.gearDisableAll")}
            </button>
          </div>
          {notice ? (
            <p className={`developer-notice ${notice.tone === "error" ? "action-error" : "action-ok"}`}>
              {notice.text}
            </p>
          ) : null}
        </div>
      </details>
    </section>
  );
}

function Chevron() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
      <path d="M4 2.5 8 6 4 9.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}
