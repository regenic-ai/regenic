import { measureSamples, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import {
  InProcessConnectorInvoker,
  MemorySyncStore,
  SyncEngine,
  validateIngestBatch,
} from "@regenic/domain";
import { BENCH_NOW, pagedDirectorySource, pollCursor, pollingConnector } from "./source";

export interface QuickStartMeasurement {
  streams: number;
  start: LatencyStats;
  discovered: number;
  accepted: number;
  control_discovered: number;
}

export async function measureQuickStart(
  streams: number,
  options: SampleOptions & { pageSize: number; recordsPerPage?: number },
): Promise<QuickStartMeasurement> {
  const recordsPerPage = options.recordsPerPage ?? 1;
  const start = await measureSamples(
    () => quickStart(streams, options.pageSize, recordsPerPage),
    options,
  );
  const control = await quickStart(1, options.pageSize, recordsPerPage);
  return {
    streams,
    start: start.latency,
    discovered: start.last.discovered,
    accepted: start.last.accepted,
    control_discovered: control.discovered,
  };
}

async function quickStart(
  streams: number,
  pageSize: number,
  recordsPerPage: number,
): Promise<{ discovered: number; accepted: number }> {
  const store = new MemorySyncStore();
  const engine = new SyncEngine(store, { now: () => BENCH_NOW });
  const pages = Math.max(1, Math.ceil(streams / pageSize));
  const view = await engine.refreshCatalog({
    installation_id: "install-1",
    source: pagedDirectorySource({ streams, pageSize }),
    pages,
    force: true,
  });
  const invoker = new InProcessConnectorInvoker(pollingConnector({
    recordsPerPage,
    pagesPerStream: 1,
  }));
  let accepted = 0;
  for (let index = 0; index < streams; index += 1) {
    const stream = `C${index}`;
    const result = await invoker.poll(pollCursor(stream, 0));
    const checked = validateIngestBatch(result.batch);
    if (!checked.success) continue;
    accepted += result.batch.records.length;
    await engine.rememberResult({
      installation_id: "install-1",
      stream_key: `channel:${stream}`,
      thread_id: `slack:${stream}`,
      older: false,
      media: false,
      accepted_count: result.batch.records.length,
      quarantined_count: 0,
      has_more: result.has_more === true,
      next_live_cursor: result.next_cursor,
      poll_hint: result.poll_hint,
      cursor_kind: "live",
      now: BENCH_NOW,
    });
  }
  return { discovered: view.members.length, accepted };
}
