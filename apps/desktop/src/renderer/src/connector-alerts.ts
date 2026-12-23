import { t } from "../../shared/i18n.ts";
import type { ConnectorAnomaly } from "./connector-anomalies.ts";

export type ConnectorAlert = {
  installationId: string | null;
  name: string;
  message: string;
  hint: string | null;
};

type BannerCopy = {
  message: string;
  hint: string | null;
};

/**
 * Shell banner copy. Kinds without an entry stay off the banner.
 * This module does not read the engine or decide why a fault exists.
 */
const presenters: Partial<
  Record<ConnectorAnomaly["kind"], (anomaly: ConnectorAnomaly) => BannerCopy>
> = {
  kernel_stopped: () => ({
    message: t("chrome.connectorKernelStopped"),
    hint: null,
  }),
  needs_attention: (anomaly) => ({
    message: t("chrome.connectorNeedsAttention"),
    hint: anomaly.detail,
  }),
  attempt_failed: (anomaly) => ({
    message: anomaly.code === "attempt_failed"
      ? t("chrome.connectorAttemptFailed")
      : anomaly.code,
    hint: null,
  }),
  stream_failed: (anomaly) => ({
    message: streamBannerMessage(anomaly),
    hint: anomaly.note,
  }),
  pull_failed: (anomaly) => ({
    message: anomaly.detail?.trim() || t("chrome.connectorStreamError"),
    hint: anomaly.note,
  }),
};

export function bannerAlerts(anomalies: readonly ConnectorAnomaly[]): ConnectorAlert[] {
  const alerts: ConnectorAlert[] = [];
  const seen = new Set<string>();
  for (const anomaly of anomalies) {
    const present = presenters[anomaly.kind];
    if (!present || pullDetailAlreadyOnStream(anomaly, anomalies)) {
      continue;
    }
    const copy = present(anomaly);
    const alert: ConnectorAlert = {
      installationId: anomaly.installationId,
      name: anomaly.connectorName || t("chrome.connectorUnknown"),
      message: copy.message,
      hint: copy.hint,
    };
    const key = `${alert.installationId ?? ""}|${alert.name}|${alert.message}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    alerts.push(alert);
  }
  return alerts;
}

function pullDetailAlreadyOnStream(
  anomaly: ConnectorAnomaly,
  anomalies: readonly ConnectorAnomaly[],
): boolean {
  if (anomaly.kind !== "pull_failed") {
    return false;
  }
  const detail = anomaly.detail?.trim() ?? "";
  if (!detail) {
    return false;
  }
  return anomalies.some((other) =>
    other.kind === "stream_failed" && other.detail?.trim() === detail
  );
}

export function hasBanner(anomalies: readonly ConnectorAnomaly[]): boolean {
  return bannerAlerts(anomalies).length > 0;
}

function streamBannerMessage(anomaly: ConnectorAnomaly): string {
  const detail = anomaly.detail?.trim() || t("chrome.connectorStreamError");
  return anomaly.subject ? `${anomaly.subject}: ${detail}` : detail;
}

// Keep potentially sensitive diagnostic text out of local storage.
export function bannerFingerprint(alert: ConnectorAlert): string {
  const value = JSON.stringify([alert.installationId, alert.name, alert.message, alert.hint]);
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash = Math.imul(hash ^ value.charCodeAt(i), 16777619);
  }
  return (hash >>> 0).toString(36);
}

export function readHiddenBanners(key: string): string[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    if (Array.isArray(saved)) return saved.filter((id) => typeof id === "string");
  } catch { /* Storage may be unavailable. */ }
  return [];
}
