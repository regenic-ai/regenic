import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { measureSamples, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import {
  contextLexicalAuthorizationHash,
  type ContextLexicalDocument,
  type ContextLexicalKey,
} from "@regenic/domain";
import { SqliteContextLexicalIndex } from "@regenic/lexical-index";
import { NO_MATCH_QUERY } from "./measure";

const ORG_ID = "search-perf";
const GENERATION = "search-perf-auth-cache-v1";
const CONTENT_HASH = "ab".repeat(32);

export interface AuthorizationCacheMeasurement {
  documents: number;
  warm: LatencyStats;
  cold: LatencyStats;
  matched: number;
  control_matched: number;
  control: LatencyStats;
}

export async function measureAuthorizationCache(
  documents: number,
  options: SampleOptions,
): Promise<AuthorizationCacheMeasurement> {
  if (!Number.isSafeInteger(documents) || documents < 2) {
    throw new Error("Authorization cache measurement needs at least two documents");
  }
  const directory = await mkdtemp(join(tmpdir(), "regenic-search-perf-auth-cache-"));
  const index = new SqliteContextLexicalIndex(join(directory, "lexical.db"));
  try {
    const keys = batchKeys(documents);
    const authorization_hash = contextLexicalAuthorizationHash(keys);
    await index.replaceOrganization({
      org_id: ORG_ID,
      generation: GENERATION,
      watermark: "search-perf:auth-cache",
      documents: batchDocuments(documents),
    });
    await queryMatched(index, keys, "alpha", authorization_hash);
    const warm = await measureSamples(
      () => queryMatched(index, keys, "alpha", authorization_hash),
      options,
    );
    const cold = await measureSamples(
      () => queryMatched(index, keys, "alpha"),
      options,
    );
    const control = await measureSamples(
      () => queryMatched(index, [], "alpha"),
      options,
    );
    const miss = await queryMatched(index, keys, NO_MATCH_QUERY, authorization_hash);
    return {
      documents,
      warm: warm.latency,
      cold: cold.latency,
      matched: warm.last,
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
  authorization_hash?: string,
): Promise<number> {
  const result = await index.matchAuthorized({
    org_id: ORG_ID,
    query,
    authorized,
    ...(authorization_hash ? { authorization_hash } : {}),
  });
  return result.matched.length;
}

function batchDocuments(documents: number): ContextLexicalDocument[] {
  return Array.from({ length: documents }, (_, index) => ({
    event_id: `auth-cache-${index}`,
    content_hash: CONTENT_HASH,
    text: `alpha report auth-cache-${index}`,
  }));
}

function batchKeys(documents: number): ContextLexicalKey[] {
  return Array.from({ length: documents }, (_, index) => ({
    event_id: `auth-cache-${index}`,
    content_hash: CONTENT_HASH,
  }));
}
