import { measureSamples, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import { PUSH_WATERMARK_PAGE_MAX } from "@regenic/connector-contract";
import {
  IngestionService,
  MemoryAuthorityStore,
  MemoryBlobStore,
  MemoryConnectorRuntimeStore,
  PushIngestGate,
  SyncMetricsRegistry,
} from "@regenic/domain";
import { BENCH_NOW, ingestPage } from "./source";

const INSTALL = { id: "install-1", org_id: "org-1" };
const SOURCE = "bench";

export interface PushReconcileMeasurement {
  watermarks: number;
  reconcile: LatencyStats;
  repushed: number;
  unpushed: number;
  gaps_left: number;
  control_repushed: number;
  push_reconcile_ms: number;
}

export async function measurePushReconcile(
  watermarks: number,
  options: SampleOptions,
): Promise<PushReconcileMeasurement> {
  if (!Number.isSafeInteger(watermarks) || watermarks < 1) {
    throw new Error("Push reconcile needs at least one watermark");
  }
  const reconcile = await measureSamples(() => reconcileGaps(watermarks, "2"), options);
  const control = await reconcileGaps(watermarks, "1");
  return {
    watermarks,
    reconcile: reconcile.latency,
    repushed: reconcile.last.repushed,
    unpushed: watermarks - reconcile.last.repushed,
    gaps_left: reconcile.last.gaps_left,
    control_repushed: control.repushed,
    push_reconcile_ms: reconcile.last.push_reconcile_ms,
  };
}

async function reconcileGaps(
  watermarks: number,
  channelHead: string,
): Promise<{ repushed: number; gaps_left: number; push_reconcile_ms: number }> {
  const runtime = new MemoryConnectorRuntimeStore();
  const authority = new MemoryAuthorityStore();
  const blobs = new MemoryBlobStore();
  await runtime.createInstallation({
    id: INSTALL.id,
    org_id: INSTALL.org_id,
    connector_type: "fake",
    status: "enabled",
    config: {},
    created_at: BENCH_NOW,
  });
  for (let index = 0; index < watermarks; index += 1) {
    await runtime.recordPushWatermark({
      installation_id: INSTALL.id,
      stream_key: streamKey(index),
      watermark: "1",
      updated_at: BENCH_NOW,
    });
  }
  const metrics = new SyncMetricsRegistry();
  const gate = new PushIngestGate(new IngestionService(blobs, authority), {
    metrics,
    watermarks: runtime,
  });
  const started = Date.now();
  let repushed = 0;
  let after: string | undefined;
  for (;;) {
    const page = await runtime.listPushWatermarks(INSTALL.id, {
      after,
      limit: PUSH_WATERMARK_PAGE_MAX,
    });
    if (page.length === 0) break;
    for (const row of page) {
      if (row.watermark === channelHead) continue;
      const events = ingestPage(row.stream_key, 0, 1);
      await gate.submit({
        installation: INSTALL,
        source: SOURCE,
        batch: {
          stream_key: row.stream_key,
          batch_id: `batch-${row.stream_key}`,
          events: events.records,
          watermark: channelHead,
        },
      });
      repushed += 1;
    }
    if (page.length < PUSH_WATERMARK_PAGE_MAX) break;
    const last = page[page.length - 1];
    if (!last) break;
    after = last.stream_key;
  }
  metrics.record({
    name: "push_reconcile_ms",
    value: Math.max(0, Date.now() - started),
    labels: { installation_id: INSTALL.id, operation: "push", status: "ok" },
  });
  const left = (await runtime.listPushWatermarks(INSTALL.id))
    .filter((row) => row.watermark !== channelHead)
    .length;
  const series = metrics.snapshot().find((row) => row.name === "push_reconcile_ms");
  return {
    repushed,
    gaps_left: left,
    push_reconcile_ms: series?.last ?? 0,
  };
}

function streamKey(index: number): string {
  return `bench:stream-${String(index).padStart(6, "0")}`;
}
