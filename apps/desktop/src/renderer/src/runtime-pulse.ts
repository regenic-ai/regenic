import { isSoftSyncFailure } from "./connector-anomalies.ts";
import type {
  EngineInstallationView,
  IngestAttempt,
  PersonalEngineView,
  PersonalHeartbeatView,
  PullStatusView,
} from "./types.ts";

function laterIso(current: string | undefined, next: string | undefined): string | undefined {
  if (!next) {
    return current;
  }
  if (!current || next > current) {
    return next;
  }
  return current;
}

function notePulseAttempt(
  installation: EngineInstallationView,
  attempt: IngestAttempt | null | undefined,
): Partial<Pick<EngineInstallationView, "last_attempt" | "last_hard_failure">> {
  if (attempt === undefined) {
    return {};
  }
  if (
    attempt &&
    attempt.status === "failed" &&
    !isSoftSyncFailure(attempt.error_code)
  ) {
    return { last_attempt: attempt, last_hard_failure: attempt };
  }
  return { last_attempt: attempt };
}

const EMPTY_PULL: PullStatusView = {
  interval_ms: 0,
  last_tick_at: null,
  last_error: null,
  last_error_hint: null,
  network: { kind: "ok", proxy: null, hint: null },
  phase: "idle",
  catching_up_count: 0,
  last_accepted_count: 0,
  last_pages: 0,
  streams: [],
};

export function applyHeartbeatToEngine(
  current: PersonalEngineView,
  heartbeat: PersonalHeartbeatView,
): PersonalEngineView {
  const pull: PullStatusView = {
    ...(current.pull ?? EMPTY_PULL),
    phase: heartbeat.pull.phase,
    catching_up_count: heartbeat.pull.catching_up_count,
    last_tick_at: heartbeat.pull.last_tick_at,
    last_accepted_count: heartbeat.pull.last_accepted_count,
    streams: heartbeat.pull.streams ?? current.pull?.streams ?? [],
  };
  const pulseById = new Map(
    (heartbeat.installations ?? []).map((item) => [item.id, item] as const),
  );
  const installations =
    pulseById.size === 0
      ? current.installations
      : current.installations.map((installation) => {
          const pulse = pulseById.get(installation.id);
          if (!pulse) {
            return installation;
          }
          const lastPushAt = laterIso(installation.last_push_at, pulse.watermark_updated_at);
          const lastCheckedAt = laterIso(
            laterIso(installation.last_checked_at, pulse.last_pull_at),
            pulse.watermark_updated_at,
          );
          return {
            ...installation,
            ...(pulse.sync ? { sync: pulse.sync } : {}),
            ...notePulseAttempt(installation, pulse.last_attempt),
            ...(lastPushAt ? { last_push_at: lastPushAt } : {}),
            ...(lastCheckedAt ? { last_checked_at: lastCheckedAt } : {}),
          };
        });
  return {
    ...current,
    kernel: heartbeat.kernel,
    org_id: heartbeat.org_id,
    inbox_count: heartbeat.inbox_count,
    inbox_hidden_count: heartbeat.inbox_hidden_count ?? current.inbox_hidden_count ?? 0,
    inbox_digest: heartbeat.inbox_digest,
    memory: heartbeat.memory,
    pressure: heartbeat.pressure,
    ...(heartbeat.observation ? { observation: heartbeat.observation } : {}),
    pull,
    installations,
  };
}
