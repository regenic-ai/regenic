import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { measureSamples, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import type { ContextLexicalDocument, ContextLexicalKey } from "@regenic/domain";
import { SqliteContextLexicalIndex } from "@regenic/lexical-index";
import { NO_MATCH_QUERY } from "./measure";

const ORG_ID = "search-perf";
const GENERATION = "search-perf-auth-v1";
const CONTENT_HASH = "ab".repeat(32);

export interface AuthorizationMeasurement {
  documents: number;
  query: LatencyStats;
  matched: number;
  half_matched: number;
  control_matched: number;
  control: LatencyStats;
}

export async function measureAuthorization(
  documents: number,
  options: SampleOptions,
): Promise<AuthorizationMeasurement> {
  if (!Number.isSafeInteger(documents) || documents < 2) {
    throw new Error("Authorization measurement needs at least two documents");
  }
  const directory = await mkdtemp(join(tmpdir(), "regenic-search-perf-auth-"));
  const index = new SqliteContextLexicalIndex(join(directory, "lexical.db"));
  try {
    await index.replaceOrganization({
      org_id: ORG_ID,
      generation: GENERATION,
      watermark: "search-perf:auth",
      documents: batchDocuments(documents),
    });
    const keys = batchKeys(documents);
    const query = await measureSamples(
      () => queryMatched(index, keys, "alpha"),
      options,
    );
    const half = await queryMatched(index, keys.slice(0, Math.floor(documents / 2)), "alpha");
    const control = await measureSamples(
      () => queryMatched(index, [], "alpha"),
      options,
    );
    const miss = await queryMatched(index, keys, NO_MATCH_QUERY);
    return {
      documents,
      query: query.latency,
      matched: query.last,
      half_matched: half,
      control_matched: control.last + miss,
      control: control.latency,
    };
  } finally {
    await index.close();
    await rm(directory, { recursive: true, force: true });
  }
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

function batchDocuments(documents: number): ContextLexicalDocument[] {
  return Array.from({ length: documents }, (_, index) => ({
    event_id: `auth-${index}`,
    content_hash: CONTENT_HASH,
    text: `alpha report auth-${index}`,
  }));
}

function batchKeys(documents: number): ContextLexicalKey[] {
  return Array.from({ length: documents }, (_, index) => ({
    event_id: `auth-${index}`,
    content_hash: CONTENT_HASH,
  }));
}
