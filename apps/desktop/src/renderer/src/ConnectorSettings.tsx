import { useCallback, useEffect, useState, type ReactNode } from "react";
import { fetchCatalogFieldOptions, fetchConnectorCredentials } from "./api";
import { ConnectorFormFields } from "./ConnectorFormFields";
import {
  catalogFieldOptions,
} from "./connector-config";
import {
  connectorFieldMissing,
  connectorFieldInvalid,
  connectorFormPayload,
  initialConnectorValues,
  invalidatedOptionFields,
  initialConnectorOptions,
  type ConnectorFormValues,
} from "./connector-form";
import {
  catalogInstallConfirm,
  matchesCatalogFieldWhen,
} from "./connector-install-guard";
import { helperVersionFact, setupTerminalScript, visibleSetupSteps } from "./connector-setup";
import { pickSetupFields } from "./plugin-market-ui";
import { openExternal } from "./CatalogDocs";
import { useLocale } from "./LocaleContext";
import type {
  ConnectorCatalogItem,
  ConnectorSetupStep,
  ConnectorFieldOption,
} from "./types";

export function ConnectorSettingsForm({
  kind,
  busy,
  error,
  initialValues,
  installationId,
  submitLabel,
  busyLabel,
  showSetup = false,
  simple = false,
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
  simple?: boolean;
  onSubmit: (config: ConnectorFormValues) => void;
}) {
  const { t, locale } = useLocale();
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
  function changeField(key: string, value: unknown) {
    const invalidated = invalidatedOptionFields(kind.fields, key);
    setValues(current => {
      const next = { ...current, [key]: value };
      for (const field of invalidated) {
        delete next[field.key];
        if (field.option_labels_key) delete next[field.option_labels_key];
      }
      return next;
    });
    if (invalidated.length) {
      setInstallConfirmed(false);
      setRemoteOptions(current => {
        const next = { ...current };
        for (const field of invalidated) delete next[field.key];
        return next;
      });
    }
  }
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
  const visibleFields = resolvedFields.filter((field) =>
    matchesCatalogFieldWhen(field.visible_when, values),
  );
  const split = simple ? pickSetupFields(visibleFields) : { shown: visibleFields, extra: [] as typeof visibleFields };
  const fields = split.shown;
  const extraFields = split.extra;
  const lookupHref = (kind.setup_steps ?? []).find((step) => step.href)?.href
    ?? (locale === "zh" ? kind.docs[0]?.href_zh || kind.docs[0]?.href : kind.docs[0]?.href);
  const blocked = prerequisites.some((item) => item.required && !item.ready);
  const missingRequired = visibleFields.some(
    (field) => connectorFieldMissing(field, values[field.key], credentials[field.key]),
  );
  const invalid = visibleFields.some((field) => connectorFieldInvalid(field, values[field.key]));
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
      {simple && kind.credential_hint ? (
        <p className="muted">{kind.credential_hint}</p>
      ) : null}
      {showSetup && !simple ? (
        <SetupStepList
          steps={kind.setup_steps ?? []}
          values={values}
          prerequisites={prerequisites}
        />
      ) : null}
      {simple ? null : <PrerequisiteList items={prerequisites} />}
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
        optionsEnabled={prerequisitesReady} guide={simple} findHref={simple ? lookupHref : undefined}
        onChange={changeField}
        onOptions={rememberOptions}
      />
      {simple ? (
        <SetupStepList
          steps={kind.setup_steps ?? []}
          values={values}
          prerequisites={prerequisites}
          extra={(
            extraFields.length > 0 ? (
              <ConnectorFormFields connectorType={kind.connector_type} fields={extraFields} values={values}
                credentials={credentials} busy={busy || credentialsPending} loading={loadingOptions}
                optionsEnabled={prerequisitesReady} guide findHref={lookupHref}
                onChange={changeField}
                onOptions={rememberOptions}
              />
            ) : null
          )}
        />
      ) : null}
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
  extra,
}: {
  steps: ConnectorSetupStep[];
  values: ConnectorFormValues;
  prerequisites: ConnectorCatalogItem["prerequisites"];
  extra?: ReactNode;
}) {
  const { t } = useLocale();
  const [copied, setCopied] = useState<string | null>(null);
  const visible = visibleSetupSteps(steps, values, prerequisites);
  const needsHelp = visible.some((step) => step.when_phase === "missing" || step.when_phase === "signed_out")
    || prerequisites.some((item) => (item.required && !item.ready) || item.phase === "wrong_target" || item.phase === "outdated");
  const [stepsOpen, setStepsOpen] = useState(needsHelp);
  if (visible.length === 0 && !extra && !prerequisites.some((item) => item.phase === "wrong_target")) {
    return null;
  }
  const script = setupTerminalScript(visible, t("connector.terminalDone"));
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
                      : t("connector.copyCommand")}
                  </button>
                </div>
              </div>
            ) : null}
          </li>
        );
      })}
    </ol>
  );
  return (
    <details
      className="setup-steps"
      open={stepsOpen}
      onToggle={(event) => setStepsOpen(event.currentTarget.open)}
    >
      <summary>{t("connector.trouble")}</summary>
      {script ? (
        <p className="muted">{t("connector.copyCommandHint")}</p>
      ) : null}
      <PrerequisiteList items={prerequisites} />
      {extra}
      {visible.length > 0 ? list : null}
    </details>
  );
}

export function PrerequisiteList({ items }: { items: ConnectorCatalogItem["prerequisites"] }) {
  const { t } = useLocale();
  if (items.length === 0) {
    return null;
  }
  return (
    <ul className="prereq-list">
      {items.map((item, index) => {
        const wrongTarget = item.phase === "wrong_target";
        // The service and its credential can share one port warning.
        if (wrongTarget && items.slice(0, index).some((other) =>
          other.phase === "wrong_target" && other.hint === item.hint,
        )) return null;
        const version = helperVersionFact(item);
        const versionText = version
          ? version.found
            ? t("connector.versionGap", { required: version.required, found: version.found })
            : t("connector.versionRequired", { required: version.required })
          : "";
        return (
          <li key={`${item.kind}:${item.key}`}>
            <span className={`chip ${item.ready ? "running" : (item.required || wrongTarget || item.phase === "outdated") ? "stopped" : ""}`.trim()}>
              {item.phase === "outdated"
                ? t("connector.outdated")
                : item.ready
                  ? t("connector.ready")
                  : item.required || wrongTarget
                    ? t("connector.needed")
                    : t("connector.optional")}
            </span>
            {` ${item.label}`}
            {versionText ? ` · ${versionText}` : ""}
            {item.hint ? ` · ${item.hint}` : ""}
          </li>
        );
      })}
    </ul>
  );
}

export function visiblePrerequisites(
  kind: ConnectorCatalogItem,
  values: ConnectorFormValues,
): ConnectorCatalogItem["prerequisites"] {
  return (kind.prerequisites ?? []).filter((item) =>
    matchesCatalogFieldWhen(item.visible_when, values),
  );
}

