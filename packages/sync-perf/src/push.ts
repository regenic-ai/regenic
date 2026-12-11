import { measureSamples, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import {
  DEFAULT_PUSH_INGEST_LIMITS,
  IngestionService,
  MemoryAuthorityStore,
  MemoryBlobStore,
  MemoryConnectorRuntimeStore,
  PushIngestBackpressureError,
  PushIngestGate,
  SyncMetricsRegistry,
} from "@regenic/domain";
import { ingestPage } from "./source";

const INSTALL = { id: "install-1", org_id: "org-1" };
const SOURCE = "bench";

export interface PushIngestMeasurement {
  batches: number;
  events: number;
  ack: LatencyStats;
  accepted: number;
  duplicates: number;
  replay_duplicates: number;
  backpressure: number;
  ack_latency_ms: number;
  push_lag_ms: number;
  control_accepted: number;
}

export async function measurePushIngest(
  batches: number,
  options: SampleOptions & { events?: number; lagMs?: number },
): Promise<PushIngestMeasurement> {
  const events = options.events ?? 2;
  const lagMs = options.lagMs ?? 15_000;
  const blobs = new MemoryBlobStore();
  const authority = new MemoryAuthorityStore();
  const runtime = new MemoryConnectorRuntimeStore();
  await runtime.createInstallation({
    id: INSTALL.id,
    org_id: INSTALL.org_id,
    connector_type: "fake",
    status: "enabled",
    config: {},
    created_at: "2026-09-21T00:00:00.000Z",
  });
  const service = new IngestionService(blobs, authority);
  const metrics = new SyncMetricsRegistry();
  let nowMs = Date.parse("2026-09-21T00:00:00.000Z");
  const gate = new PushIngestGate(service, {
    metrics,
    watermarks: runtime,
    now: () => nowMs,
  });
  let seq = 0;
  const ack = await measureSamples(
    () => pushBatches(gate, batches, events, seq++),
    options,
  );
  const replay = await pushOne(gate, batches, events, seq - 1, batches - 1);
  const backpressure = await measureBackpressure();
  nowMs += lagMs;
  gate.sampleObservability(nowMs);
  const snapshot = metrics.snapshot();
  const ackSeries = snapshot.find((row) => row.name === "push_ack_latency_ms");
  const lagSeries = snapshot.find((row) => row.name === "push_lag_ms");
  return {
    batches,
    events,
    ack: ack.latency,
    accepted: ack.last.accepted,
    duplicates: ack.last.duplicates,
    replay_duplicates: replay.duplicates,
    backpressure,
    ack_latency_ms: ackSeries?.p50 ?? ackSeries?.last ?? 0,
    push_lag_ms: lagSeries?.last ?? 0,
    control_accepted: replay.accepted,
  };
}

async function pushBatches(
  gate: PushIngestGate,
  batches: number,
  events: number,
  seq: number,
): Promise<{ accepted: number; duplicates: number }> {
  let accepted = 0;
  let duplicates = 0;
  for (let index = 0; index < batches; index += 1) {
    const ack = await pushOne(gate, batches, events, seq, index);
    accepted += ack.accepted;
    duplicates += ack.duplicates;
  }
  return { accepted, duplicates };
}

async function pushOne(
  gate: PushIngestGate,
  batches: number,
  events: number,
  seq: number,
  index: number,
): Promise<{ accepted: number; duplicates: number }> {
  const page = ingestPage(`P${seq}-${index}`, 0, events);
  const ack = await gate.submit({
    installation: INSTALL,
    source: SOURCE,
    batch: {
      stream_key: `channel:P${seq}-${index}`,
      batch_id: `batch-${seq}-${index}`,
      events: page.records,
      watermark: `w-${seq}-${index}`,
    },
  });
  return { accepted: ack.accepted_count, duplicates: ack.duplicate_count };
}

async function measureBackpressure(): Promise<number> {
  let release: (() => void) | undefined;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const gate = new PushIngestGate(
    {
      async ingest(input) {
        await hold;
        const batch = input as { connector_id: string; delivery_id: string };
        return {
          valid: true,
          connector_id: batch.connector_id,
          delivery_id: batch.delivery_id,
          records: [],
        };
      },
    },
    {
      limits: {
        ...DEFAULT_PUSH_INGEST_LIMITS,
        max_pending_per_installation: 1,
        max_inflight_per_installation: 1,
        max_pending_global: 1,
        max_inflight_global: 1,
      },
    },
  );
  const page = ingestPage("BP0", 0, 1);
  const first = gate.submit({
    installation: INSTALL,
    source: SOURCE,
    batch: {
      stream_key: "channel:BP0",
      batch_id: "batch-bp-0",
      events: page.records,
    },
  });
  while (!gate.installationBusy(INSTALL.id)) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  let backpressure = 0;
  try {
    await gate.submit({
      installation: INSTALL,
      source: SOURCE,
      batch: {
        stream_key: "channel:BP1",
        batch_id: "batch-bp-1",
        events: ingestPage("BP1", 0, 1).records,
      },
    });
  } catch (error) {
    if (error instanceof PushIngestBackpressureError) {
      backpressure = 1;
    } else {
      release?.();
      throw error;
    }
  }
  release?.();
  await first;
  return backpressure;
}
