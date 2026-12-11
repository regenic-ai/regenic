import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { measureSamples, throughputPerSecond, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import type { ContextLexicalDocument, ContextLexicalKey } from "@regenic/domain";
import { SqliteContextLexicalIndex } from "@regenic/lexical-index";
import { NO_MATCH_QUERY } from "./measure";

const ORG_ID = "search-perf";
const GENERATION = "search-perf-incremental-v1";
const CONTENT_HASH = "ab".repeat(32);

export interface IncrementalIndexMeasurement {
  documents: number;
  upsert: LatencyStats;
  query_after: LatencyStats;
  records_per_second: number;
  matched: number;
  control_matched: number;
  control: LatencyStats;
}

export async function measureIncrementalIndex(
  documents: number,
  options: SampleOptions,
): Promise<IncrementalIndexMeasurement> {
  if (!Number.isSafeInteger(documents) || documents < 1) {
    throw new Error("Incremental index measurement needs at least one document");
  }
  const directory = await mkdtemp(join(tmpdir(), "regenic-search-perf-inc-"));
  const index = new SqliteContextLexicalIndex(join(directory, "lexical.db"));
  let seq = 0;
  try {
    await index.replaceOrganization({
      org_id: ORG_ID,
      generation: GENERATION,
      watermark: "search-perf:seed",
      documents: [],
    });
    const upsert = await measureSamples(
      () => upsertBatch(index, documents, seq++),
      options,
    );
    const authorized = batchKeys(documents, seq - 1);
    const query = await measureSamples(
      () => queryMatched(index, authorized, "alpha"),
      options,
    );
    const control = await measureSamples(
      async () => {
        await index.upsertDocuments({
          org_id: ORG_ID,
          generation: GENERATION,
          watermark: "search-perf:control",
          documents: [],
        });
        return queryMatched(index, authorized, NO_MATCH_QUERY);
      },
      options,
    );
    return {
      documents,
      upsert: upsert.latency,
      query_after: query.latency,
      records_per_second: throughputPerSecond(documents, upsert.latency.mean_ms),
      matched: query.last,
      control_matched: control.last,
      control: control.latency,
    };
  } finally {
    await index.close();
    await rm(directory, { recursive: true, force: true });
  }
}

export interface IncrementalQueryDuringMeasurement {
  documents: number;
  query: LatencyStats;
  idle: LatencyStats;
  writer_to_idle: number;
  matched: number;
  control_matched: number;
  control: LatencyStats;
}

export async function measureIncrementalQueryDuring(
  documents: number,
  options: SampleOptions,
): Promise<IncrementalQueryDuringMeasurement> {
  if (!Number.isSafeInteger(documents) || documents < 1) {
    throw new Error("Query-during measurement needs at least one document");
  }
  const directory = await mkdtemp(join(tmpdir(), "regenic-search-perf-qwrite-"));
  const index = new SqliteContextLexicalIndex(join(directory, "lexical.db"));
  let seq = 1;
  let stop = false;
  let writer: Promise<void> | undefined;
  try {
    await index.replaceOrganization({
      org_id: ORG_ID,
      generation: GENERATION,
      watermark: "search-perf:seed",
      documents: [],
    });
    await upsertBatch(index, documents, 0);
    const authorized = batchKeys(documents, 0);
    writer = (async () => {
      while (!stop) {
        await upsertBatch(index, documents, seq++);
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    })();
    const query = await measureSamples(
      () => queryMatched(index, authorized, "alpha"),
      options,
    );
    stop = true;
    await writer;
    writer = undefined;
    const idle = await measureSamples(
      () => queryMatched(index, authorized, "alpha"),
      options,
    );
    const control = await measureSamples(
      () => queryMatched(index, authorized, NO_MATCH_QUERY),
      options,
    );
    return {
      documents,
      query: query.latency,
      idle: idle.latency,
      writer_to_idle: Number((query.latency.p50_ms / Math.max(idle.latency.p50_ms, 0.001)).toFixed(3)),
      matched: query.last,
      control_matched: control.last,
      control: control.latency,
    };
  } finally {
    stop = true;
    await writer;
    await index.close();
    await rm(directory, { recursive: true, force: true });
  }
}

async function upsertBatch(
  index: SqliteContextLexicalIndex,
  documents: number,
  seq: number,
): Promise<number> {
  const batch = batchDocuments(documents, seq);
  await index.upsertDocuments({
    org_id: ORG_ID,
    generation: GENERATION,
    watermark: `search-perf:${seq}`,
    documents: batch,
  });
  return batch.length;
}

async function queryMatched(
  index: SqliteContextLexicalIndex,
  authorized: ContextLexicalKey[],
  query: string,
): Promise<number> {
  const result = await index.matchAuthorized({
    org_id: ORG_ID,
    query,
    authorized,
  });
  return result.matched.length;
}

function batchDocuments(documents: number, seq: number): ContextLexicalDocument[] {
  return Array.from({ length: documents }, (_, index) => ({
    event_id: eventId(seq, index),
    content_hash: CONTENT_HASH,
    text: `alpha report ${eventId(seq, index)}`,
  }));
}

function batchKeys(documents: number, seq: number): ContextLexicalKey[] {
  return Array.from({ length: documents }, (_, index) => ({
    event_id: eventId(seq, index),
    content_hash: CONTENT_HASH,
  }));
}

function eventId(seq: number, index: number): string {
  return `inc-${seq}-${index}`;
}
