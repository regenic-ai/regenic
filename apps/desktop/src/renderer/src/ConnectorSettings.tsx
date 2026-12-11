import { useCallback, useEffect, useRef, useState } from "react";
import { fetchConnectorPairingCode, fetchCatalogFieldOptions, fetchConnectorCredentials, importConnectorFile, openSetupTerminal } from "./api";
import { ConnectorFormFields } from "./ConnectorFormFields";
import { InfoTip } from "./InfoTip";
import {
  importConnectorFiles,
  connectorImportSummary,
} from "./connector-import";
import {
  catalogFieldOptions,
} from "./connector-config";
import {
  connectorFieldMissing,
  connectorFieldInvalid,
  connectorFormPayload,
  initialConnectorValues,
  initialConnectorOptions,
  type ConnectorFormValues,
} from "./connector-form";
import {
  catalogInstallConfirm,
  matchesCatalogFieldWhen,
} from "./connector-install-guard";
import { cliPhase, setupTerminalScript, visibleSetupSteps } from "./connector-setup";
import {
  attemptSummary,
  connectorActionError,
  formatTime,
  installationHasStoredConversations,
  installationStatusLabel,
  recoveredFailureSummary,
  syncProgressSummary,
  syncWorkSettled,
} from "./format";
import { hardFailureSettled, isSoftSyncFailure } from "./connector-anomalies";
import { connectorCardMode } from "./sync-copy";
import { openExternal } from "./CatalogDocs";
import { useLocale } from "./LocaleContext";
import type {
  ConnectorCatalogItem,
  ConnectorSetupStep,
  ConnectorFieldOption,
  EngineInstallationView,
} from "./types";

export function ConnectorKind({
  kind,
  installations,
  busyId,
  installing,
  pendingUninstall,
  pairingCode,
  error,
  onOpenInstall,
  onCloseInstall,
  onInstall,
  onRetryQuarantines,
  onEnable,
  onUpdate,
  onRefresh,
  onUninstall,
  onPairingCode,
  releases = [],
  onRelease,
  onConfigure,
}: {
  kind: ConnectorCatalogItem;
  installations: EngineInstallationView[];
  busyId: string | null;
  installing: boolean;
  pendingUninstall: boolean;
  pairingCode?: Record<string, string>;
  error?: string | null;
  onOpenInstall: () => void;
  onCloseInstall: () => void;
  onInstall: (config: ConnectorFormValues) => void;
  onRetryQuarantines: (id: string) => void;
  onEnable: (installation: EngineInstallationView) => void;
  onUpdate: (
    installation: EngineInstallationView,
    config: ConnectorFormValues,
  ) => Promise<boolean>;
  onRefresh?: () => Promise<void>;
  onUninstall: (installation: EngineInstallationView) => void;
  onPairingCode?: (id: string, code: string) => void;
  releases?: Array<{
    installationId: string;
    streamKey: string;
    detail: string | null;
  }>;
  onRelease?: (installationId: string, streamKey: string) => void;
  /** Opens setup in the plugin page instead of the dialog. */
  onConfigure?: (installationId?: string) => void;
}) {
  const { t } = useLocale();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [managing, setManaging] = useState(false);
  const summary = installations.length > 0
    ? installations.map((item) => item.label).filter(Boolean).join("、")
    : kind.description?.trim() || null;
  const serverApp = kind.connector_type === "server-app";
  const addingAnother = kind.installed && kind.setup_ready;
  const idleInstallLabel = addingAnother
    ? t("connector.addAnother")
    : kind.setup_ready
      ? t(serverApp ? "serverApp.connect" : "connector.install")
      : t("connector.setup");
  return (
    <div
      id={`connector-type-${kind.connector_type}`}
      className={`connector-kind${kind.installed ? " is-installed" : ""}`}
    >
      <div className="app-row">
        <div className="app-row-copy">
          <strong>{kind.title}</strong>
          {summary ? <p>{summary}</p> : null}
        </div>
        <div className="app-row-actions">
          {installations.length > 0 ? (
            <button
              type="button"
              className="ghost"
              aria-expanded={managing}
              onClick={() => setManaging((current) => !current)}
            >
              {t("connector.manage")}
            </button>
          ) : null}
          {!kind.singleton || !kind.installed ? (
            <button
              type="button"
              className={kind.installed ? "ghost" : "primary"}
              disabled={busyId !== null || installing}
              onClick={() => (onConfigure ? onConfigure() : onOpenInstall())}
            >
              {busyId === kind.connector_type
                ? t(serverApp ? "serverApp.connecting" : "connector.installing")
                : idleInstallLabel}
            </button>
          ) : null}
        </div>
      </div>
      {releases.map((item) => (
        <div className="app-row" key={item.streamKey}>
          <div className="app-row-copy">
            <strong>{t("chrome.sessionGone")}</strong>
            {item.detail ? <p>{item.detail}</p> : null}
          </div>
          <div className="app-row-actions">
            <button
              type="button"
              className="ghost"
              disabled={busyId === item.streamKey}
              onClick={() => onRelease?.(item.installationId, item.streamKey)}
            >
              {t("chrome.stopSync")}
            </button>
          </div>
        </div>
      ))}
      {kind.import_files ? (
        <ConnectorFileImport
          kind={kind}
          disabled={busyId !== null || installing}
          onImported={onRefresh}
        />
      ) : null}
      {pendingUninstall && installations.length === 0 ? (
        <p className="muted">{t("connector.uninstalling")}</p>
      ) : null}
      {installing && !onConfigure ? (
        <ConnectorSettingsDialog
          title={addingAnother
            ? t("connector.addAnotherTitle", { title: kind.title })
            : serverApp
              ? t("serverApp.connectTitle")
              : t(
                  kind.setup_ready ? "connector.installTitle" : "connector.setupTitle",
                  { title: kind.title },
                )}
          kind={kind}
          busy={busyId === kind.connector_type}
          error={error}
          submitLabel={idleInstallLabel}
          busyLabel={t(serverApp ? "serverApp.connecting" : "connector.installing")}
          showSetup
          onSubmit={onInstall}
          onClose={onCloseInstall}
        />
      ) : null}
      {managing ? installations.map((installation) => (
        <ConnectorRow
          key={installation.id}
          id={`connector-installation-${installation.id}`}
          kind={kind}
          installation={installation}
          busy={busyId === installation.id}
          editing={editingId === installation.id}
          pairingCode={pairingCode?.[installation.id]}
          error={error}
          onEdit={() =>
            onConfigure
              ? onConfigure(installation.id)
              : setEditingId((current) =>
                  current === installation.id ? null : installation.id,
                )
          }
          onRetryQuarantines={() => onRetryQuarantines(installation.id)}
          onEnable={() => onEnable(installation)}
          onSave={(config) => {
            void onUpdate(installation, config).then((saved) => {
              if (saved) {
                setEditingId(null);
              }
            });
          }}
          onUninstall={() => onUninstall(installation)}
          onPairingCode={onPairingCode}
        />
      )) : null}
    </div>
  );
}

function ConnectorFileImport({
  kind,
  disabled,
  onImported,
}: {
  kind: ConnectorCatalogItem;
  disabled: boolean;
  onImported?: () => Promise<void>;
}) {
  const { t } = useLocale();
  const fileRef = useRef<HTMLInputElement>(null);
  const [importing, setImporting] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const spec = kind.import_files;
  if (!spec) {
    return null;
  }
  return (
    <div className="connector-import">
      <button
        type="button"
        className="ghost"
        disabled={disabled || importing}
        onClick={() => fileRef.current?.click()}
      >
        {importing ? t("connector.importing") : t("connector.import")}
      </button>
      <input
        ref={fileRef}
        type="file"
        multiple
        accept={spec.accept}
        hidden
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = "";
          if (files.length === 0) {
            return;
          }
          void (async () => {
            setImporting(true);
            setError(null);
            setStatus(null);
            try {
              const result = await importConnectorFiles(files, (content, fileName) =>
                importConnectorFile(kind.connector_type, content, fileName),
              );
              setStatus(connectorImportSummary(result));
              if (result.completed_files > 0) {
                await onImported?.();
              }
              if (result.failures.length > 0) {
                const first = result.failures[0];
                setError(
                  t("connector.importFileFailures", {
                    count: result.failures.length,
                    file: first.file_name,
                    message: connectorActionError(first.message),
                  }),
                );
              }
            } catch (caught) {
              setError(
                caught instanceof Error
                  ? connectorActionError(caught)
                  : t("connector.importFailed"),
              );
            } finally {
              setImporting(false);
            }
          })();
        }}
      />
      {status ? <p className="action-ok">{status}</p> : null}
      {error ? <p className="action-error">{error}</p> : null}
    </div>
  );
}

function ConnectorSettingsDialog({
  title,
  kind,
  busy,
  error,
  initialValues,
  installationId,
  submitLabel,
  busyLabel,
  showSetup = false,
  onSubmit,
  onClose,
}: {
  title: string;
  kind: ConnectorCatalogItem;
  busy: boolean;
  error?: string | null;
  initialValues?: ConnectorFormValues;
  installationId?: string;
  submitLabel: string;
  busyLabel: string;
  showSetup?: boolean;
  onSubmit: (config: ConnectorFormValues) => void;
  onClose: () => void;
}) {
  const { t } = useLocale();
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);
  return (
    <div
      className="dialog-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) {
          onClose();
        }
      }}
    >
      <div className="dialog" role="dialog" aria-modal="true" aria-label={title}>
        <div className="dialog-head">
          <h2>{title}</h2>
          <button type="button" className="ghost" disabled={busy} onClick={onClose}>
            {t("connector.close")}
          </button>
        </div>
        {kind.connector_type === "server-app" ? (
          <p className="dialog-lead">{kind.description}</p>
        ) : null}
        <ConnectorSettingsForm
          kind={kind}
          busy={busy}
          error={error}
          initialValues={initialValues}
          installationId={installationId}
          submitLabel={submitLabel}
          busyLabel={busyLabel}
          showSetup={showSetup}
          onSubmit={onSubmit}
        />
      </div>
    </div>
  );
}

export function ConnectorSettingsForm({
  kind,
  busy,
  error,
  initialValues,
  installationId,
  submitLabel,
  busyLabel,
  showSetup = false,
  onSubmit,
}: {
  kind: ConnectorCatalogItem;
  busy: boolean;
  error?: string | null;
  initialValues?: ConnectorFormValues;
  installationId?: string;
  submitLabel: string;
  busyLabel: string;
  showSetup?: boolean;
  onSubmit: (config: ConnectorFormValues) => void;
}) {
  const { t } = useLocale();
  const [values, setValues] = useState<ConnectorFormValues>(() =>
    initialConnectorValues(kind.fields, initialValues),
  );
  const [installConfirmed, setInstallConfirmed] = useState(false);
  const installConfirm = catalogInstallConfirm(kind, values);
  const [remoteOptions, setRemoteOptions] = useState<
    Record<string, ConnectorFieldOption[]>
  >(() => initialConnectorOptions(kind.fields, initialValues));
  const [loadingOptions, setLoadingOptions] = useState(false);
  const [optionsError, setOptionsError] = useState(false);
  const [optionsAttempt, setOptionsAttempt] = useState(0);
  const [credentials, setCredentials] = useState<Record<string, boolean>>({});
  const [credentialsPending, setCredentialsPending] = useState(Boolean(installationId));
  const [credentialsError, setCredentialsError] = useState(false);
  const [credentialsAttempt, setCredentialsAttempt] = useState(0);
  useEffect(() => {
    if (!installationId) return;
    let cancelled = false;
    setCredentialsPending(true);
    setCredentialsError(false);
    void fetchConnectorCredentials(installationId).then((value) => {
      if (!cancelled) setCredentials(value);
    }).catch(() => {
      if (!cancelled) setCredentialsError(true);
    }).finally(() => {
      if (!cancelled) setCredentialsPending(false);
    });
    return () => { cancelled = true; };
  }, [installationId, credentialsAttempt]);
  const rememberOptions = useCallback((key: string, options: ConnectorFieldOption[]) => {
    setRemoteOptions((current) => ({
      ...current,
      [key]: [...new Map([...(current[key] ?? []), ...options].map((option) => [option.value, option])).values()],
    }));
  }, []);
  const prerequisites = visiblePrerequisites(kind, values);
  const prerequisitesReady = prerequisites.every(
    (item) => !item.required || item.ready,
  );
  const needsRemote = kind.fields
    .filter((field) => matchesCatalogFieldWhen(field.visible_when, values))
    .some((field) => !field.dynamic_options && fieldNeedsRemoteOptions(field));
  useEffect(() => {
    if (!installConfirm && installConfirmed) {
      setInstallConfirmed(false);
    }
  }, [installConfirm, installConfirmed]);
  useEffect(() => {
    if (!needsRemote || !prerequisitesReady) {
      return;
    }
    let cancelled = false;
    setLoadingOptions(true);
    setOptionsError(false);
    void fetchCatalogFieldOptions(kind.connector_type)
      .then((options) => {
        if (!cancelled) {
          setRemoteOptions(options);
        }
      })
      .catch(() => {
        if (!cancelled) setOptionsError(true);
      })
      .finally(() => {
        if (!cancelled) {
          setLoadingOptions(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [kind.connector_type, needsRemote, prerequisitesReady, optionsAttempt]);
  const resolvedFields = kind.fields.map((field) => ({
      ...field,
      options: catalogFieldOptions(
        field,
        field.options,
        remoteOptions[field.key],
        values,
      ),
    }));
  const fields = resolvedFields.filter((field) =>
    matchesCatalogFieldWhen(field.visible_when, values),
  );
  const blocked = prerequisites.some((item) => item.required && !item.ready);
  const missingRequired = fields.some(
    (field) => connectorFieldMissing(field, values[field.key], credentials[field.key]),
  );
  const invalid = fields.some((field) => connectorFieldInvalid(field, values[field.key]));
  const guardBlocked = installConfirm !== undefined && !installConfirmed;
  return (
    <form
      className="install-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (busy || guardBlocked) {
          return;
        }
        if (blocked || missingRequired || invalid || credentialsPending || credentialsError) return;
        onSubmit(connectorFormPayload(resolvedFields, values));
      }}
    >
      {showSetup ? (
        <SetupStepList
          steps={kind.setup_steps ?? []}
          values={values}
          prerequisites={prerequisites}
          collapsible={kind.setup_ready}
        />
      ) : null}
      <PrerequisiteList items={prerequisites} />
      {optionsError && needsRemote ? (
        <div className="action-error" role="alert">
          {t("connector.optionsFailed")}{" "}
          <button type="button" className="ghost" onClick={() => setOptionsAttempt((attempt) => attempt + 1)}>
            {t("connector.retryOptions")}
          </button>
        </div>
      ) : null}
      {credentialsError ? <div className="action-error" role="alert">{t("connector.credentialsFailed")}{" "}
        <button type="button" className="ghost" onClick={() => setCredentialsAttempt((value) => value + 1)}>
          {t("connector.retryOptions")}
        </button>
      </div> : null}
      <ConnectorFormFields connectorType={kind.connector_type} fields={fields} values={values}
        credentials={credentials} busy={busy || credentialsPending} loading={loadingOptions}
        optionsEnabled={prerequisitesReady}
        onChange={(key, value) => setValues((current) => ({ ...current, [key]: value }))}
        onOptions={rememberOptions}
      />
      {installConfirm ? (
        <div className="install-guard">
          <p className="action-error">{installConfirm.warning}</p>
          <label className="check-item">
            <input
              type="checkbox"
              checked={installConfirmed}
              onChange={(event) => setInstallConfirmed(event.target.checked)}
            />
            <span>{installConfirm.ack}</span>
          </label>
        </div>
      ) : null}
      {error ? <p className="action-error" role="alert">{error}</p> : null}
      <button
        type="submit"
        className="primary"
        disabled={busy || blocked || missingRequired || invalid || guardBlocked || credentialsPending || credentialsError}
      >
        {busy
          ? busyLabel
          : guardBlocked
            ? t("connector.installConfirmRequired")
            : blocked
              ? t("connector.prereqFirst")
              : invalid
                ? t("connector.invalidFields")
              : missingRequired
                ? t("connector.fillRequired")
                : submitLabel}
      </button>
    </form>
  );
}

function fieldNeedsRemoteOptions(
  field: ConnectorCatalogItem["fields"][number],
): boolean {
  return field.dynamic_options === true ||
    (field.multiple === true && field.type === undefined && (field.options?.length ?? 0) === 0);
}

function SetupStepList({
  steps,
  values,
  prerequisites,
  collapsible,
}: {
  steps: ConnectorSetupStep[];
  values: ConnectorFormValues;
  prerequisites: ConnectorCatalogItem["prerequisites"];
  collapsible: boolean;
}) {
  const { t } = useLocale();
  const [copied, setCopied] = useState<string | null>(null);
  const [terminalError, setTerminalError] = useState<string | null>(null);
  // React 19 DetailsHTMLAttributes only has `open` (no defaultOpen).
  const [stepsOpen, setStepsOpen] = useState(true);
  const phase = cliPhase(prerequisites);
  const visible = visibleSetupSteps(steps, values, prerequisites);
  const startedInstall = useRef(false);
  const installCommand = visible.find((step) => step.command && /\b(?:npm|npx|pnpm|yarn|brew)\b/.test(step.command) && /\binstall\b/.test(step.command))?.command;
  useEffect(() => {
    if (phase !== "missing" || !installCommand || startedInstall.current) return;
    startedInstall.current = true;
    const body = setupTerminalScript([{ title: "", command: installCommand }], t("connector.terminalDone"));
    if (!body) return;
    setTerminalError(null);
    void openSetupTerminal(body).catch(() => setTerminalError(t("connector.terminalFailed")));
  }, [installCommand, phase, t]);
  if (visible.length === 0) {
    return null;
  }
  const script = setupTerminalScript(visible, t("connector.terminalDone"));
  async function openTerminal(source: typeof visible): Promise<void> {
    const body = setupTerminalScript(source, t("connector.terminalDone"));
    if (!body) return;
    setTerminalError(null);
    try {
      await openSetupTerminal(body);
    } catch {
      setTerminalError(t("connector.terminalFailed"));
    }
  }
  const list = (
    <ol className="setup-step-list">
      {visible.map((step, index) => {
        const copyKey = `${index}:${step.command ?? ""}`;
        const title = step.title;
        const body = step.body;
        const href = step.href;
        return (
          <li key={`${index}:${step.title}`}>
            {href ? (
              <a
                className="setup-step-link"
                href={href}
                target="_blank"
                rel="noreferrer"
                onClick={(event) => {
                  event.preventDefault();
                  openExternal(href);
                }}
              >
                {title}
              </a>
            ) : (
              <strong>{title}</strong>
            )}
            {body ? <div className="muted">{body}</div> : null}
            {step.command ? (
              <div className="setup-step-command">
                <code>{step.command}</code>
                <div className="setup-step-actions">
                  <button
                    type="button"
                    className="ghost"
                    onClick={() => {
                      void navigator.clipboard?.writeText(step.command!).then(
                        () => {
                          setCopied(copyKey);
                          window.setTimeout(() => {
                            setCopied((current) =>
                              current === copyKey ? null : current,
                            );
                          }, 1500);
                        },
                        () => undefined,
                      );
                    }}
                  >
                    {copied === copyKey
                      ? t("connector.copied")
                      : t("connector.copy")}
                  </button>
                  <button type="button" className="ghost" onClick={() => void openTerminal([step])}>
                    {t("connector.openTerminal")}
                  </button>
                </div>
              </div>
            ) : null}
          </li>
        );
      })}
    </ol>
  );
  const guide = script ? (
    <button type="button" className="ghost" onClick={() => void openTerminal(visible)}>
      {t("connector.openTerminal")}
    </button>
  ) : null;
  const failure = terminalError ? <p className="action-error">{terminalError}</p> : null;
  if (!collapsible) {
    return (
      <div className="setup-steps">
        <h3>{t("connector.setupSteps")}</h3>
        {guide}
        {failure}
        {list}
      </div>
    );
  }
  return (
    <details
      className="setup-steps"
      open={stepsOpen}
      onToggle={(event) => setStepsOpen(event.currentTarget.open)}
    >
      <summary>{t("connector.setupSteps")}</summary>
      {guide}
      {failure}
      {list}
    </details>
  );
}

function PrerequisiteList({ items }: { items: ConnectorCatalogItem["prerequisites"] }) {
  const { t } = useLocale();
  if (items.length === 0) {
    return null;
  }
  return (
    <ul className="prereq-list">
      {items.map((item) => (
        <li key={`${item.kind}:${item.key}`}>
          <span className={`chip ${item.ready ? "running" : item.required ? "stopped" : ""}`.trim()}>
            {item.ready
              ? t("connector.ready")
              : item.required
                ? t("connector.needed")
                : t("connector.optional")}
          </span>
          {` ${item.label}`}
          {item.hint ? ` · ${item.hint}` : ""}
        </li>
      ))}
    </ul>
  );
}

function defaultFieldValues(kind: ConnectorCatalogItem): ConnectorFormValues {
  return initialConnectorValues(kind.fields);
}

function visiblePrerequisites(
  kind: ConnectorCatalogItem,
  values: ConnectorFormValues,
): ConnectorCatalogItem["prerequisites"] {
  return (kind.prerequisites ?? []).filter((item) =>
    matchesCatalogFieldWhen(item.visible_when, values),
  );
}

const FAULT_ACK_KEY = "regenic.connectorFaultAck";

function readFaultAck(installationId: string): string | null {
  try {
    const raw = localStorage.getItem(FAULT_ACK_KEY);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") {
      return null;
    }
    const value = (parsed as Record<string, unknown>)[installationId];
    return typeof value === "string" ? value : null;
  } catch {
    return null;
  }
}

function writeFaultAck(installationId: string, attemptId: string): void {
  try {
    const raw = localStorage.getItem(FAULT_ACK_KEY);
    const parsed = raw ? JSON.parse(raw) as unknown : {};
    const next = parsed && typeof parsed === "object"
      ? { ...(parsed as Record<string, string>) }
      : {};
    next[installationId] = attemptId;
    localStorage.setItem(FAULT_ACK_KEY, JSON.stringify(next));
  } catch {
    // The recovered line stays visible if storage is refused.
  }
}

function ConnectorRow({
  id,
  kind,
  installation,
  busy,
  editing,
  pairingCode,
  error,
  onEdit,
  onRetryQuarantines,
  onEnable,
  onSave,
  onUninstall,
  onPairingCode,
}: {
  id: string;
  kind: ConnectorCatalogItem;
  installation: EngineInstallationView;
  busy: boolean;
  editing: boolean;
  pairingCode?: string;
  error?: string | null;
  onEdit: () => void;
  onRetryQuarantines: () => void;
  onEnable: () => void;
  onSave: (config: ConnectorFormValues) => void;
  onUninstall: () => void;
  onPairingCode?: (id: string, code: string) => void;
}) {
  const { t } = useLocale();
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [ackedFaultId, setAckedFaultId] = useState<string | null>(() =>
    readFaultAck(installation.id),
  );
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => {
    setAckedFaultId(readFaultAck(installation.id));
  }, [installation.id]);
  const statusChip =
    installation.status === "enabled"
      ? "running"
      : installation.status === "needs_attention"
        ? "stopped"
        : "";
  const syncUnavailableHint = installation.status === "enabled" && !installation.syncable
    ? kind.sync_unavailable_hint
    : undefined;
  const activeSourceMode =
    installation.status === "enabled" ? installation.source_mode : "poll";
  const receivesPush = installation.status === "enabled";
  const attemptSourceMode = installation.last_attempt
    ? installation.source_mode
    : activeSourceMode;
  const hasConversations = installationHasStoredConversations(installation.sync);
  const settled = syncWorkSettled(installation.sync);
  const fault = installation.last_hard_failure ?? null;
  const card = connectorCardMode({
    status: installation.status,
    syncable: installation.syncable,
    hasConversations,
    lastAttempt: installation.last_attempt,
    hardFailure: fault,
    lastCheckedAt: installation.last_checked_at,
    nowMs,
  });
  const faultId = fault?.id ?? null;
  const faultAcked = faultId != null && ackedFaultId === faultId;
  const sourceMode = attemptSourceMode ?? "poll";
  const latestIsSoft =
    installation.last_attempt?.status === "failed" &&
    isSoftSyncFailure(installation.last_attempt.error_code);
  const faultSettled = fault
    ? hardFailureSettled({
      status: installation.status,
      lastCheckedAt: installation.last_checked_at,
      lastAttempt: installation.last_attempt,
      hardFailure: fault,
    })
    : false;
  const summaryAttempt =
    fault &&
    installation.last_attempt?.status !== "running" &&
    (card.mode === "recovered" || (card.mode === "attempt" && !latestIsSoft) || !faultSettled)
      ? fault
      : installation.last_attempt;
  const activity =
    card.mode === "recovered"
      ? faultAcked
        ? null
        : recoveredFailureSummary(summaryAttempt)
      : card.mode === "stale" && installation.last_checked_at
        ? t("sync.lastChecked", { when: formatTime(installation.last_checked_at) })
        : card.mode === "attempt"
          ? attemptSummary(summaryAttempt, sourceMode)
          : card.mode === "waiting"
            ? sourceMode === "poll"
              ? t("connector.push.waiting")
              : attemptSummary(null, sourceMode)
            : null;
  return (
    <div id={id} className="install-block">
      <div className="install install-instance">
        <div className="install-copy">
          <strong title={installation.id}>
            {installation.label}
          </strong>
          <div className="install-meta">
            <span className={`chip ${statusChip}`.trim()}>
              {installationStatusLabel(installation.status)}
            </span>
            {receivesPush ? (
              <span className="connector-mode-chip">
                {t("connector.mode.push")}
              </span>
            ) : null}
            {hasConversations ? (
              <span
                className={`chip ${card.staleChip ? "stopped" : settled ? "running" : "syncing"}`}
              >
                <span className="dot" />
                {card.staleChip
                  ? t("sync.checkStale")
                  : settled
                    ? t("sync.caughtUp")
                    : t("sync.catching")}
              </span>
            ) : null}
            {installation.detail ? (
              <span className="muted">{installation.detail}</span>
            ) : null}
          </div>
          {activity ? (
            <div className={receivesPush ? "connector-activity" : "muted"}>
              {activity}
              {card.mode === "recovered" && faultId ? (
                <>
                  {" "}
                  <button
                    type="button"
                    className="link muted-link"
                    onClick={() => {
                      writeFaultAck(installation.id, faultId);
                      setAckedFaultId(faultId);
                    }}
                  >
                    {t("sync.dismissFailure")}
                  </button>
                </>
              ) : null}
            </div>
          ) : null}
          {!hasConversations &&
          !installation.last_attempt &&
          !installation.last_push_at &&
          receivesPush ? (
            <p className="muted connector-next">
              {t("connector.push.waitingHint")}
            </p>
          ) : null}
          {syncUnavailableHint ? (
            <p className="muted connector-next">{syncUnavailableHint}</p>
          ) : null}
          {installation.sync ? (
            <div className="muted connector-next">{syncProgressSummary(installation.sync)}</div>
          ) : null}
          {installation.can_pair ? (
            <PairingCodeCard
              installationId={installation.id}
              pairingCode={pairingCode}
              onPairingCode={onPairingCode}
            />
          ) : null}
        </div>
        <div className="install-actions">
          {(installation.last_attempt?.quarantined_count ?? 0) > 0 ? (
            <button
              type="button"
              className="ghost"
              disabled={busy}
              onClick={onRetryQuarantines}
            >
              {t("sync.retryQuarantine")}
            </button>
          ) : null}
          {installation.status === "disabled" ? (
            <button type="button" className="ghost" disabled={busy} onClick={onEnable}>
              {t("connector.enable")}
            </button>
          ) : null}
          {kind.fields.length > 0 ? (
            <button type="button" className="ghost" disabled={busy} onClick={onEdit}>
              {t("connector.editSync")}
            </button>
          ) : null}
          <button
            type="button"
            className="ghost danger"
            disabled={busy}
            onClick={onUninstall}
          >
            {t("connector.uninstall")}
          </button>
        </div>
      </div>
      {editing ? (
        <ConnectorSettingsDialog
          key={`${installation.id}:${JSON.stringify(installation.settings ?? {})}`}
          title={t("connector.editTitle", {
            type: kind.title,
          })}
          kind={kind}
          busy={busy}
          error={error}
          initialValues={installation.settings}
          installationId={installation.id}
          submitLabel={t("connector.save")}
          busyLabel={t("connector.saving")}
          onSubmit={onSave}
          onClose={onEdit}
        />
      ) : null}
    </div>
  );
}

function PairingCodeCard({
  installationId,
  pairingCode,
  onPairingCode,
}: {
  installationId: string;
  pairingCode?: string;
  onPairingCode?: (id: string, code: string) => void;
}) {
  const { t } = useLocale();
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const code = pairingCode?.trim() ?? "";

  return (
    <div className="pairing-card">
      <strong>{t("connector.pairingCode")}</strong>
      <p className="muted">{t("connector.pairingHint")}</p>
      {code ? (
        <div className="setup-step-command">
          <code>{code}</code>
          <button
            type="button"
            className="ghost"
            onClick={() => {
              void navigator.clipboard?.writeText(code).then(
                () => {
                  setCopied(true);
                  window.setTimeout(() => setCopied(false), 1500);
                },
                () => undefined,
              );
            }}
          >
            {copied ? t("connector.copied") : t("connector.copy")}
          </button>
        </div>
      ) : (
        <button
          type="button"
          className="ghost"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            setError(null);
            void fetchConnectorPairingCode(installationId)
              .then((next) => {
                onPairingCode?.(installationId, next);
              })
              .catch((caught) => {
                setError(
                  caught instanceof Error
                    ? connectorActionError(caught)
                    : t("engine.actionFailed"),
                );
              })
              .finally(() => setBusy(false));
          }}
        >
          {t("connector.showPairing")}
        </button>
      )}
      {error ? <p className="action-error">{error}</p> : null}
    </div>
  );
}
