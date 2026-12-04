import type {
  EngineInstallationView,
  PersonalEngineView,
  PullStatusView,
} from "./types.ts";

/**
 * Why a connector is in a bad state. This module does not decide chrome,
 * copy, or which surface should show the fault.
 */
export type ConnectorAnomalyKind =
  | "kernel_stopped"
  | "needs_attention"
  | "attempt_failed"
  | "stream_failed"
  | "resource_gone";

export type ConnectorAnomaly = {
  kind: ConnectorAnomalyKind;
  installationId: string | null;
  connectorName: string;
  code: string;
  /** Raw fact, such as a session id. Callers decide whether to show it. */
  detail: string | null;
  streamKey: string | null;
  subject: string | null;
  note: string | null;
};

export function softSyncTone(
  errorCode: string | null | undefined,
): "catchup" | "retry" | null {
  const code = errorCode?.trim();
  if (code === "blob_reservation_conflict") {
    return "catchup";
  }
  if (code === "deadline_exceeded" || code === "lease_unavailable") {
    return "retry";
  }
  return null;
}

export function isSoftSyncFailure(errorCode: string | null | undefined): boolean {
  return softSyncTone(errorCode) != null;
}

type FailureClock = {
  id?: string;
  status: string;
  started_at: string;
  finished_at?: string;
  error_code?: string;
};

export function laterCheckMovedPast(
  checkedAt: string | null | undefined,
  attempt: { started_at: string; finished_at?: string },
): boolean {
  const checked = checkedAt ? Date.parse(checkedAt) : Number.NaN;
  const at = Date.parse(attempt.finished_at ?? attempt.started_at);
  return Number.isFinite(checked) && Number.isFinite(at) && checked > at;
}

export function resolveHardFailure(input: {
  lastAttempt: FailureClock | null;
  hardFailure?: FailureClock | null;
}): FailureClock | null {
  const candidate = input.hardFailure
    ?? (input.lastAttempt?.status === "failed" ? input.lastAttempt : null);
  if (!candidate || candidate.status !== "failed" || isSoftSyncFailure(candidate.error_code)) {
    return null;
  }
  return candidate;
}

export function hardFailureSettled(input: {
  status: "enabled" | "disabled" | "needs_attention";
  lastCheckedAt?: string | null;
  lastAttempt: { id?: string; status: string } | null;
  hardFailure: FailureClock;
}): boolean {
  if (input.status === "needs_attention") {
    return false;
  }
  const latest = input.lastAttempt;
  if (!latest || latest.status !== "succeeded") {
    return false;
  }
  if (latest.id && input.hardFailure.id) {
    return latest.id !== input.hardFailure.id;
  }
  return laterCheckMovedPast(input.lastCheckedAt, input.hardFailure);
}

export function connectorDisplayName(
  installation: Pick<EngineInstallationView, "label" | "channel_label" | "connector_type">,
): string {
  return (
    installation.channel_label?.trim() ||
    installation.label?.trim() ||
    installation.connector_type
  );
}

/** A session the upstream no longer has. Retrying it will not bring it back. */
export function sessionGoneId(message: string): string | null | undefined {
  const text = message.trim();
  const quoted = text.match(/session\s+"([^"]+)"\s+not found/i);
  if (quoted) {
    return quoted[1] ?? null;
  }
  if (/session not found/i.test(text)) {
    return null;
  }
  return undefined;
}

function looksLikeSyncSoftMissMessage(message: string): boolean {
  const text = message.trim();
  if (/\btimed out after \d+ms\b/i.test(text)) {
    return true;
  }
  if (text.startsWith("Blob reservation is busy or unavailable")) {
    return true;
  }
  const lower = text.toLowerCase();
  return (
    lower.includes("already leased") ||
    lower.includes("already syncing") ||
    lower.includes("lease_unavailable")
  );
}

function isActiveInstallation(item: EngineInstallationView): boolean {
  return item.status === "enabled" || item.status === "needs_attention";
}

export function connectorAnomalies(
  engine: PersonalEngineView | null,
): ConnectorAnomaly[] {
  if (!engine) {
    return [];
  }
  const anomalies: ConnectorAnomaly[] = [];
  const seen = new Set<string>();
  const push = (anomaly: ConnectorAnomaly) => {
    const key = [
      anomaly.kind,
      anomaly.installationId ?? "",
      anomaly.streamKey ?? "",
      anomaly.code,
      anomaly.detail ?? "",
    ].join("|");
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    anomalies.push(anomaly);
  };

  const active = engine.installations.filter(isActiveInstallation);
  if (engine.kernel === "stopped" && active.length > 0) {
    for (const installation of active) {
      push({
        kind: "kernel_stopped",
        installationId: installation.id,
        connectorName: connectorDisplayName(installation),
        code: "kernel_stopped",
        detail: null,
        streamKey: null,
        subject: null,
        note: null,
      });
    }
  }

  for (const installation of active) {
    const gone = installation.detail ? sessionGoneId(installation.detail) : undefined;
    if (installation.status === "needs_attention" && gone === undefined) {
      push({
        kind: "needs_attention",
        installationId: installation.id,
        connectorName: connectorDisplayName(installation),
        code: "needs_attention",
        detail: installation.detail,
        streamKey: null,
        subject: null,
        note: null,
      });
    }
    if (gone !== undefined) {
      push({
        kind: "resource_gone",
        installationId: installation.id,
        connectorName: connectorDisplayName(installation),
        code: "session_gone",
        detail: gone,
        streamKey: null,
        subject: null,
        note: null,
      });
    }
    const hard = resolveHardFailure({
      lastAttempt: installation.last_attempt,
      hardFailure: installation.last_hard_failure,
    });
    if (
      hard &&
      !hardFailureSettled({
        status: installation.status,
        lastCheckedAt: installation.last_checked_at,
        lastAttempt: installation.last_attempt,
        hardFailure: hard,
      })
    ) {
      push({
        kind: "attempt_failed",
        installationId: installation.id,
        connectorName: connectorDisplayName(installation),
        code: hard.error_code?.trim() || "attempt_failed",
        detail: null,
        streamKey: null,
        subject: null,
        note: null,
      });
    }
  }

  for (const anomaly of pullAnomalies(engine.pull, active)) {
    push(anomaly);
  }
  return anomalies;
}

function pullAnomalies(
  pull: PullStatusView | undefined,
  activeInstallations: EngineInstallationView[],
): ConnectorAnomaly[] {
  if (!pull) {
    return [];
  }
  const anomalies: ConnectorAnomaly[] = [];
  for (const stream of pull.streams) {
    if (stream.phase !== "error") {
      continue;
    }
    const error = stream.last_error?.trim() ?? "";
    if (!error || looksLikeSyncSoftMissMessage(error)) {
      continue;
    }
    const matched = matchStreamInstallation(stream, activeInstallations);
    const gone = sessionGoneId(error);
    anomalies.push(
      gone === undefined
        ? {
            kind: "stream_failed",
            installationId: matched?.id ?? null,
            connectorName: matched
              ? connectorDisplayName(matched)
              : "",
            code: "stream_failed",
            detail: error,
            streamKey: stream.stream_key,
            subject: stream.label?.trim() || null,
            note: pull.last_error_hint,
          }
        : {
            kind: "resource_gone",
            installationId: matched?.id ?? null,
            connectorName: matched
              ? connectorDisplayName(matched)
              : "",
            code: "session_gone",
            detail: gone,
            streamKey: stream.stream_key,
            subject: stream.label?.trim() || null,
            note: null,
          },
    );
  }

  const top = pull.last_error?.trim() ?? "";
  if (!top || looksLikeSyncSoftMissMessage(top)) {
    return anomalies;
  }
  const gone = sessionGoneId(top);
  if (gone !== undefined) {
    const owned = anomalies.some((item) =>
      item.kind === "resource_gone" &&
      item.streamKey &&
      (gone === null || item.detail === gone)
    );
    if (!owned) {
      anomalies.unshift({
        kind: "resource_gone",
        installationId: null,
        connectorName: "",
        code: "session_gone",
        detail: gone,
        streamKey: null,
        subject: null,
        note: null,
      });
    }
    return anomalies;
  }
  const named = anomalies.find((item) => item.installationId) ?? anomalies[0];
  anomalies.unshift({
    kind: "stream_failed",
    installationId: named?.installationId ?? null,
    connectorName: named?.connectorName ?? "",
    code: "pull_failed",
    detail: top,
    streamKey: null,
    subject: null,
    note: pull.last_error_hint ?? pull.network?.hint ?? null,
  });
  return anomalies;
}

function matchStreamInstallation(
  stream: Pick<PullStatusView["streams"][number], "stream_key" | "label">,
  installations: EngineInstallationView[],
): EngineInstallationView | undefined {
  const key = stream.stream_key.trim();
  if (key) {
    const byKey = installations.find(
      (item) => key === item.id || key.startsWith(`${item.id}:`),
    );
    if (byKey) {
      return byKey;
    }
  }
  const label = stream.label?.trim().toLowerCase();
  if (!label) {
    return undefined;
  }
  return installations.find(
    (item) => connectorDisplayName(item).toLowerCase() === label,
  );
}
