import { measureSamples, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import { planDueSyncWork, type SyncPhaseHead } from "@regenic/domain";
import { catalogMembers } from "./catalog";

const NOW = "2026-09-21T00:00:00.000Z";
const PREFERRED = "slack:C0";

export interface InteractiveRefreshMeasurement {
  streams: number;
  refresh: LatencyStats;
  interactive: number;
  live: number;
  control_interactive: number;
}

export async function measureInteractiveRefresh(
  streams: number,
  options: SampleOptions,
): Promise<InteractiveRefreshMeasurement> {
  const members = catalogMembers(streams);
  const states = liveStates(streams);
  const refresh = await measureSamples(
    () => planDueSyncWork({
      installation_id: "install-1",
      now: NOW,
      plane: "steady",
      preferredThreadId: PREFERRED,
      members,
      states,
    }),
    options,
  );
  const control = planDueSyncWork({
    installation_id: "install-1",
    now: NOW,
    plane: "steady",
    preferredThreadId: null,
    members,
    states,
  });
  const planned = refresh.last;
  return {
    streams,
    refresh: refresh.latency,
    interactive: planned.filter((item) => item.lane === "interactive").length,
    live: planned.filter((item) => item.lane === "live").length,
    control_interactive: control.filter((item) => item.lane === "interactive").length,
  };
}

function liveStates(streams: number): Map<string, SyncPhaseHead> {
  return new Map(
    Array.from({ length: streams }, (_, index) => {
      const stream_key = `channel:C${index}`;
      const head: SyncPhaseHead = {
        stream_key,
        phase: "live",
        media_pending: false,
        generation: 1,
      };
      return [stream_key, head] as const;
    }),
  );
}
