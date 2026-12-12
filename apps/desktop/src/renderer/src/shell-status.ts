import { t, type MessageKey, type Translate } from "../../shared/i18n.ts";
import {
  formatBytes,
  type HostMemoryWatch,
  type HostStats,
  type HostWatchKind,
} from "../../shared/host-watch.ts";
import type { ConnectorAlert } from "./connector-alerts.ts";
import {
  aggregateInstallationSync,
  chipLabel,
  formatChatTime,
  networkWatchHint,
  networkWatchLabel,
  pullStatusLabel,
  syncEtaSummary,
  syncFreshnessSummary,
  syncProgressSummary,
  syncProgressTone,
  syncReadinessTone,
} from "./format.ts";
import type {
  EngineChipState,
  ObservationPeak,
  PersonalEngineView,
} from "./types.ts";

export type StatusTone = "ok" | "warn" | "risk";

export interface ShellStatusRow {
  label: string;
  value: string;
  tone?: StatusTone;
  mono?: boolean;
}

export interface ShellStatus {
  chip: EngineChipState;
  tone: StatusTone;
  /** Older history or attachments are still catching up; not a problem. */
  syncing: boolean;
  rows: ShellStatusRow[];
  meta: ShellStatusRow[];
  hints: string[];
  errors: string[];
  alerts: ConnectorAlert[];
}

function hostTone(kind: HostWatchKind | undefined): StatusTone | undefined {
  if (kind === "critical") return "risk";
  if (kind === "attention") return "warn";
  return undefined;
}

function networkTone(kind: string | undefined): StatusTone | undefined {
  if (kind === "blocked") return "risk";
  if (kind === "proxy") return "warn";
  return undefined;
}

function quiet(tone: StatusTone | undefined): StatusTone | undefined {
  return tone === "ok" ? undefined : tone;
}

function memorySummary(memory: HostMemoryWatch, translate: Translate): string {
  if (memory.kernel_alive === false) {
    return translate("engine.memoryServiceStopped");
  }
  return translate("engine.memoryUsage", {
    service: memory.kernel_bytes == null ? "—" : formatBytes(memory.kernel_bytes),
    app: formatBytes(memory.app_bytes),
  });
}

function diskSummary(host: HostStats, translate: Translate): string {
  if (!host.disk.path && host.disk.total_bytes <= 0) return "—";
  return translate("engine.diskUsage", {
    data: formatBytes(host.disk.data_bytes),
    free: formatBytes(host.disk.free_bytes),
    total: formatBytes(host.disk.total_bytes),
  });
}

function observationRows(
  engine: PersonalEngineView,
  translate: Translate,
): ShellStatusRow[] {
  const observation = engine.observation;
  if (!observation) {
    return [];
  }
  const rows: ShellStatusRow[] = [];
  for (const item of observation.connector_timing) {
    rows.push({
      label: connectorTimingLabel(engine, item.source),
      value: translate("engine.connectorTimingValue", {
        wait: item.slot_wait_max_ms,
        child: item.subprocess_max_ms,
      }),
    });
  }
  const peaks: Array<[MessageKey, ObservationPeak | undefined]> = [
    ["engine.connectionWait", observation.connection_wait],
    ["engine.readHold", observation.exec],
    ["engine.checkpointHeld", observation.wal_blocked],
  ];
  for (const [label, peak] of peaks) {
    if (!peak) {
      continue;
    }
    rows.push({ label: translate(label), value: peakValue(peak, translate) });
  }
  return rows;
}

function connectorTimingLabel(engine: PersonalEngineView, source: string): string {
  const installed = engine.installations.find(
    (item) => item.channel === source && item.channel_label?.trim(),
  );
  if (installed?.channel_label) {
    return installed.channel_label;
  }
  const catalog = engine.catalog.find((item) => item.source === source && item.title.trim());
  if (catalog?.title) {
    return catalog.title;
  }
  return source;
}

function peakValue(peak: ObservationPeak, translate: Translate): string {
  const where = [peak.connection ?? peak.lane, peak.operation]
    .map((part) => part?.trim())
    .filter((part): part is string => Boolean(part))
    .join(" · ");
  return where
    ? translate("engine.observationWhere", { where, ms: peak.max_ms })
    : translate("engine.observationMs", { ms: peak.max_ms });
}

export function buildShellStatus(
  engine: PersonalEngineView | null,
  host: HostStats | null,
  chip: EngineChipState,
  alerts: ConnectorAlert[],
  translate: Translate = t,
  titles: ReadonlyArray<{ id: string; title: string }> = [],
): ShellStatus {
  const rows: ShellStatusRow[] = [];
  const meta: ShellStatusRow[] = [];
  const hints: string[] = [];
  const errors: string[] = [];
  if (engine) {
    const pull = engine.pull;
    const coverage = aggregateInstallationSync(engine.installations);
    rows.push(
      {
        label: translate("engine.livePull"),
        value: [
          pullStatusLabel(pull, titles),
          pull?.last_tick_at ? formatChatTime(pull.last_tick_at) : "",
          pull?.last_accepted_count ? `+${pull.last_accepted_count}` : "",
        ]
          .filter(Boolean)
          .join(" · "),
        tone: pull?.last_error
          ? "risk"
          : pull?.phase === "pulling" || (pull?.catching_up_count ?? 0) > 0
            ? "warn"
            : undefined,
      },
      {
        label: translate("engine.coverage"),
        value: coverage ? syncProgressSummary(coverage) : "—",
        tone: quiet(syncProgressTone(coverage)),
      },
      {
        label: translate("engine.freshness"),
        value: syncFreshnessSummary(engine.sync_readiness),
      },
      {
        label: translate("engine.eta"),
        value: syncEtaSummary(engine.sync_readiness),
        tone: quiet(syncReadinessTone(engine.sync_readiness)),
      },
      {
        label: translate("engine.network"),
        value: [
          networkWatchLabel(pull?.network?.kind),
          pull?.network?.kind !== "ok" && pull?.network?.proxy ? pull.network.proxy : "",
        ]
          .filter(Boolean)
          .join(" · "),
        tone: networkTone(pull?.network?.kind),
      },
    );
    meta.push(
      { label: translate("engine.org"), value: engine.org_id, mono: true },
      { label: translate("engine.database"), value: engine.database_path ?? "—", mono: true },
      { label: translate("engine.pluginDir"), value: engine.plugin_dir ?? "—", mono: true },
    );
    const lag = engine.pressure?.event_loop_lag_ms;
    if (typeof lag === "number") {
      meta.push({
        label: translate("engine.eventLoop"),
        value: translate("engine.eventLoopValue", { ms: lag }),
        tone: lag >= 500 ? "risk" : lag >= 100 ? "warn" : undefined,
      });
    }
    meta.push(...observationRows(engine, translate));
    if (pull?.last_error) errors.push(pull.last_error);
    const networkHint = networkWatchHint(pull?.last_error_hint ?? pull?.network?.hint);
    if (networkHint) hints.push(networkHint);
  }
  if (host) {
    rows.push(
      {
        label: translate("engine.memory"),
        value: memorySummary(host.memory, translate),
        tone: hostTone(host.memory.kind),
      },
      {
        label: translate("engine.disk"),
        value: diskSummary(host, translate),
        tone: hostTone(host.disk.kind),
      },
    );
    if (host.disk.kind === "critical") {
      hints.push(translate("engine.diskCriticalHint"));
    } else if (host.disk.kind === "attention") {
      hints.push(translate("engine.diskAttentionHint"));
    }
    if (host.memory.kernel_alive === false) {
      hints.push(translate("engine.memoryServiceStoppedHint"));
    } else if (host.memory.kind === "critical") {
      hints.push(translate("engine.memoryCriticalHint"));
    } else if (host.memory.kind === "attention") {
      hints.push(translate("engine.memoryAttentionHint"));
    }
  }
  if (engine?.workspace?.automations === "paused") {
    hints.push(translate("engine.workspacePaused"));
  }
  const tone: StatusTone =
    chip === "error" || chip === "stopped"
      ? "risk"
      : chip === "degraded" ||
          hostTone(host?.memory.kind) ||
          hostTone(host?.disk.kind) ||
          networkTone(engine?.pull?.network?.kind) ||
          engine?.workspace?.automations === "paused"
        ? "warn"
        : "ok";
  const syncing =
    engine?.pull?.phase === "pulling" || (engine?.pull?.catching_up_count ?? 0) > 0;
  return { chip, tone, syncing, rows, meta, hints, errors, alerts };
}

export function statusSummary(status: ShellStatus, translate: Translate = t): string {
  if (status.tone === "ok") {
    return status.syncing ? translate("chip.syncing") : translate("shell.status.ok");
  }
  return status.chip === "running"
    ? translate("shell.status.attention")
    : chipLabel(status.chip, translate);
}
