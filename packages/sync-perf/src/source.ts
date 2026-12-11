import type {
  ChannelConnector,
  ConnectorCursor,
  IngestBatch,
  PollResult,
  SyncDirectoryPage,
  SyncSource,
} from "@regenic/domain";
import { INGEST_SCHEMA_VERSION } from "@regenic/domain";

export const BENCH_NOW = "2026-09-21T00:00:00.000Z";
export const BENCH_ORG = "org-1";
export const BENCH_CONNECTOR = "bench-poll";

export class BenchmarkThrottleError extends Error {
  readonly code = "throttled" as const;

  constructor() {
    super("429");
    this.name = "BenchmarkThrottleError";
  }
}

export class BenchmarkPollError extends Error {
  readonly code = "poll_error" as const;

  constructor() {
    super("poll failed");
    this.name = "BenchmarkPollError";
  }
}

export interface DirectorySourceOptions {
  streams: number;
  pageSize: number;
}

/** Stateless paged catalog. Cursor state lives in the sync store, not here. */
export function pagedDirectorySource(options: DirectorySourceOptions): SyncSource {
  return {
    async listDirectory(cursor: string | null): Promise<SyncDirectoryPage> {
      const start = cursor ? Number.parseInt(cursor, 10) : 0;
      const begin = Number.isFinite(start) && start > 0 ? start : 0;
      const end = Math.min(options.streams, begin + options.pageSize);
      const members = Array.from({ length: Math.max(0, end - begin) }, (_, offset) => {
        const index = begin + offset;
        return { stream_key: `channel:C${index}`, thread_id: `slack:C${index}` };
      });
      const complete = end >= options.streams;
      return {
        members,
        complete,
        ...(complete ? {} : { next_cursor: String(end) }),
      };
    },
  };
}

export interface PollSourceOptions {
  recordsPerPage: number;
  pagesPerStream: number;
  /** Deterministic throttle: every Nth poll throws. 0 disables. */
  throttleEvery?: number;
  /** Injected source delay per poll, in milliseconds. */
  pageLatencyMs?: number;
  /** `fixed` waits `pageLatencyMs`; `lognormal` samples around that mean. */
  latencyShape?: "fixed" | "lognormal";
  /** Log-normal sigma when `latencyShape` is `lognormal`. */
  latencySigma?: number;
  /** Deterministic failure: every Nth poll throws. 0 disables. */
  errorEvery?: number;
}

export function pollingConnector(options: PollSourceOptions): ChannelConnector {
  let polls = 0;
  const rng = mulberry32(0x9e3779b9);
  return {
    source: "bench",
    source_mode: "poll",
    async poll(cursor: ConnectorCursor | null): Promise<PollResult> {
      polls += 1;
      if (options.throttleEvery && polls % options.throttleEvery === 0) {
        throw new BenchmarkThrottleError();
      }
      const waitMs = samplePageLatencyMs(options, rng);
      if (waitMs > 0) {
        await delay(waitMs);
      }
      if (options.errorEvery && polls % options.errorEvery === 0) {
        throw new BenchmarkPollError();
      }
      const parsed = parsePollCursor(cursor);
      const last = parsed.page + 1 >= options.pagesPerStream;
      const batch = ingestPage(parsed.stream, parsed.page, options.recordsPerPage);
      return {
        batch,
        next_cursor: last ? undefined : `${parsed.stream}:${parsed.page + 1}`,
        has_more: !last,
        poll_hint: {
          live_seeded: true,
          history_pending: !last,
        },
      };
    },
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function samplePageLatencyMs(
  options: PollSourceOptions,
  rng: () => number,
): number {
  const mean = options.pageLatencyMs ?? 0;
  if (mean <= 0) {
    return 0;
  }
  if (options.latencyShape !== "lognormal") {
    return mean;
  }
  return lognormalMs(mean, options.latencySigma ?? 0.5, rng);
}

function lognormalMs(mean: number, sigma: number, rng: () => number): number {
  const u1 = Math.max(rng(), 1e-12);
  const u2 = rng();
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  const mu = Math.log(mean) - (sigma * sigma) / 2;
  return Math.max(0, Math.round(Math.exp(mu + sigma * z)));
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let x = Math.imul(state ^ (state >>> 15), 1 | state);
    x ^= x + Math.imul(x ^ (x >>> 7), 61 | x);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

export function pollCursor(stream: string, page = 0): ConnectorCursor {
  return { value: `${stream}:${page}` };
}

function parsePollCursor(cursor: ConnectorCursor | null): { stream: string; page: number } {
  const raw = cursor?.value?.trim();
  if (!raw) {
    return { stream: "C0", page: 0 };
  }
  const separator = raw.lastIndexOf(":");
  if (separator <= 0) {
    return { stream: raw, page: 0 };
  }
  const page = Number.parseInt(raw.slice(separator + 1), 10);
  return {
    stream: raw.slice(0, separator),
    page: Number.isFinite(page) && page > 0 ? page : 0,
  };
}

export function ingestPage(
  stream: string,
  page: number,
  records: number,
  at = BENCH_NOW,
  operation: "create" | "revise" = "create",
): IngestBatch {
  return {
    schema_version: INGEST_SCHEMA_VERSION,
    connector_id: BENCH_CONNECTOR,
    org_id: BENCH_ORG,
    delivery_id: `delivery-${stream}-${page}-${operation}`,
    received_at: at,
    records: Array.from({ length: records }, (_, index) => ({
      operation,
      source: "bench",
      external_id: `${stream}:${page}:${index}`,
      occurred_at: at,
      actor: { id: "actor-1" },
      scope: { id: "scope-1" },
      type: "message",
      thread: { id: `slack:${stream}` },
      content: [{ role: "body" as const, media_type: "text/plain", text: "alpha report" }],
    })),
  };
}
