import { measureSamples, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import {
  DEFAULT_SYNC_TICK_MS,
  UNSEEN_SEED_PER_TICK,
  estimateSyncReadiness,
  summarizeSyncProgress,
  type SyncCatalogView,
  type SyncPhase,
  type SyncPhaseHead,
} from "@regenic/domain";
import { catalogMembers } from "./catalog";

const NOW = "2026-09-21T00:00:00.000Z";

export interface ProgressMeasurement {
  streams: number;
  scan: LatencyStats;
  discovered: number;
  remaining_streams: number;
  unseeded: number;
  backfilling: number;
  media_pending: number;
  eta_low_ms: number | null;
  eta_high_ms: number | null;
  control_remaining: number;
  control_eta: null;
}

export async function measureSyncProgress(
  streams: number,
  options: SampleOptions,
): Promise<ProgressMeasurement> {
  const scan = await measureSamples(() => scanProgress(streams), options);
  const control = scanProgress(0);
  return {
    streams,
    scan: scan.latency,
    discovered: scan.last.discovered,
    remaining_streams: scan.last.remaining_streams,
    unseeded: scan.last.unseeded,
    backfilling: scan.last.backfilling,
    media_pending: scan.last.media_pending,
    eta_low_ms: scan.last.eta_low_ms,
    eta_high_ms: scan.last.eta_high_ms,
    control_remaining: control.remaining_streams,
    control_eta: null,
  };
}

function scanProgress(streams: number): {
  discovered: number;
  remaining_streams: number;
  unseeded: number;
  backfilling: number;
  media_pending: number;
  eta_low_ms: number | null;
  eta_high_ms: number | null;
} {
  const catalog = catalogView(streams);
  const states = phaseHeads(streams);
  const progress = summarizeSyncProgress(catalog, states);
  const readiness = estimateSyncReadiness({
    progress,
    tick_ms: DEFAULT_SYNC_TICK_MS,
    first_seed_per_tick: UNSEEN_SEED_PER_TICK,
  });
  return {
    discovered: progress.discovered,
    remaining_streams: readiness.remaining_streams,
    unseeded: progress.unseeded,
    backfilling: progress.backfilling,
    media_pending: progress.media_pending,
    eta_low_ms: readiness.eta?.low_ms ?? null,
    eta_high_ms: readiness.eta?.high_ms ?? null,
  };
}

function catalogView(streams: number): SyncCatalogView {
  return {
    members: catalogMembers(streams, NOW),
    catalog: {
      installation_id: "install-1",
      complete: true,
      generation: 1,
      updated_at: NOW,
    },
  };
}

function phaseHeads(streams: number): SyncPhaseHead[] {
  return Array.from({ length: streams }, (_, index) => ({
    stream_key: `channel:C${index}`,
    phase: phaseFor(index),
    media_pending: index % 8 === 0,
    generation: 1,
  }));
}

function phaseFor(index: number): SyncPhase {
  if (index % 4 === 0) return "unseeded";
  if (index % 4 === 1) return "history";
  return "live";
}
