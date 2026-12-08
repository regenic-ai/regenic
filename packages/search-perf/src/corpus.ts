import { mkdirSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { embeddingGeneration, type EmbeddingGeneration } from "@regenic/domain";
import { SqliteContextLexicalIndex } from "@regenic/lexical-index";
import { SqliteContextVectorIndex } from "@regenic/vector-index";

const ORG_ID = "search-perf";
const SOURCE = "synthetic";
const CONTENT_HASH = "ab".repeat(32);
const OCCURRED_AT = "2026-09-01T00:00:00.000Z";

export interface SearchCorpusOptions {
  directory: string;
  events: number;
  dimensions: number;
  /** Events that share the measured thread. The rest use other threads. */
  threadEvents: number;
  threads?: number;
}

export interface SearchCorpus {
  orgId: string;
  authorityPath: string;
  lexicalPath: string;
  vectorPath: string;
  generation: EmbeddingGeneration;
  events: number;
  threadEvents: number;
  threads: number;
  threadId: (index: number) => string;
  lexical: SqliteContextLexicalIndex;
  vector: SqliteContextVectorIndex;
  close: () => Promise<void>;
}

export async function openSearchCorpus(options: SearchCorpusOptions): Promise<SearchCorpus> {
  if (!Number.isSafeInteger(options.events) || options.events < 2) {
    throw new Error("Search corpus needs at least two events");
  }
  const threads = options.threads ?? 2;
  if (!Number.isSafeInteger(threads) || threads < 2) {
    throw new Error("Search corpus needs at least two threads");
  }
  if (!Number.isSafeInteger(options.threadEvents) || options.threadEvents < 1
    || options.threadEvents >= options.events) {
    throw new Error("Measured thread must be smaller than the corpus");
  }
  mkdirSync(options.directory, { recursive: true });
  const generation = embeddingGeneration({
    model_id: "synthetic/search-perf",
    model_revision: "a".repeat(40),
    tokenizer_revision: "a".repeat(40),
    dimensions: options.dimensions,
    max_input_tokens: 128,
    query_template: "query: ",
    document_template: "document: ",
    normalization: "l2",
    similarity: "cosine",
    numeric_format: "float32",
  }, 64);
  const vectorPath = join(options.directory, "vectors.db");
  const lexicalPath = join(options.directory, "lexical.db");
  const authorityPath = join(options.directory, "authority.db");
  const threadId = (index: number): string =>
    index < options.threadEvents ? "thread-1" : `thread-${(index % (threads - 1)) + 2}`;

  let staging = new SqliteContextVectorIndex(vectorPath);
  await staging.registerGeneration(ORG_ID, generation);
  await staging.close();
  writeVectorRows(vectorPath, generation.id, options.events, options.dimensions);
  writeAuthority(authorityPath, options.events, threadId);
  const lexical = new SqliteContextLexicalIndex(lexicalPath);
  await lexical.replaceOrganization({
    org_id: ORG_ID,
    generation: "search-perf-v1",
    watermark: "search-perf:1",
    documents: Array.from({ length: options.events }, (_, index) => ({
      event_id: eventId(index),
      content_hash: CONTENT_HASH,
      text: `${index < options.threadEvents ? "alpha" : "beta"} report ${eventId(index)}`,
    })),
  });
  const vector = new SqliteContextVectorIndex(vectorPath);
  return {
    orgId: ORG_ID,
    authorityPath,
    lexicalPath,
    vectorPath,
    generation,
    events: options.events,
    threadEvents: options.threadEvents,
    threads,
    threadId,
    lexical,
    vector,
    close: async () => {
      lexical.close();
      await vector.close();
    },
  };
}

export function eventId(index: number): string {
  return `event-${String(index).padStart(6, "0")}`;
}

export function queryVector(dimensions: number): number[] {
  return [1, ...Array.from({ length: dimensions - 1 }, () => 0)];
}

function writeVectorRows(path: string, generation: string, events: number, dimensions: number): void {
  const database = new Database(path);
  const vector = Buffer.alloc(dimensions * 4);
  vector.writeFloatLE(1, 0);
  const insertHead = database.prepare(
    "INSERT INTO source_heads (org_id, source, external_id, event_id, fence) VALUES (?, ?, ?, ?, ?)",
  );
  const insertCoverage = database.prepare(
    "INSERT INTO coverage (org_id, generation, event_id, content_hash, source, external_id, chunk_count) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  const insertChunk = database.prepare(
    "INSERT INTO chunks (org_id, generation, event_id, ordinal, start, end, text_hash, vector) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );
  database.transaction(() => {
    for (let index = 0; index < events; index += 1) {
      const id = eventId(index);
      if (dimensions > 1) vector.writeFloatLE((index + 1) / events, 4);
      insertHead.run(ORG_ID, SOURCE, id, id, 1);
      insertCoverage.run(ORG_ID, generation, id, CONTENT_HASH, SOURCE, id, 1);
      insertChunk.run(ORG_ID, generation, id, 0, 0, 2, CONTENT_HASH, Buffer.from(vector));
    }
  })();
  database.close();
}

function writeAuthority(
  path: string,
  events: number,
  threadId: (index: number) => string,
): void {
  const database = new Database(path);
  database.exec(`
    CREATE TABLE events (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL,
      source TEXT NOT NULL,
      external_id TEXT NOT NULL,
      operation TEXT NOT NULL,
      content_hash TEXT,
      parent_event_id TEXT,
      thread_id TEXT,
      actor_id TEXT,
      required_scope_ids_json TEXT,
      occurred_at TEXT NOT NULL,
      ingested_at TEXT NOT NULL
    );
    CREATE INDEX events_org_thread_occurred_idx
      ON events (org_id, thread_id, occurred_at, id);
    CREATE TABLE source_heads (
      org_id TEXT NOT NULL,
      source TEXT NOT NULL,
      external_id TEXT NOT NULL,
      current_event_id TEXT NOT NULL,
      PRIMARY KEY (org_id, source, external_id)
    );
    CREATE TABLE blobs (content_hash TEXT PRIMARY KEY, media_type TEXT NOT NULL);
  `);
  database.prepare("INSERT INTO blobs (content_hash, media_type) VALUES (?, 'text/plain')")
    .run(CONTENT_HASH);
  const insertEvent = database.prepare(`
    INSERT INTO events (
      id, org_id, source, external_id, operation, content_hash, thread_id, actor_id,
      required_scope_ids_json, occurred_at, ingested_at
    ) VALUES (?, ?, ?, ?, 'create', ?, ?, 'actor-1', '["scope"]', ?, ?)
  `);
  const insertHead = database.prepare(`
    INSERT INTO source_heads (org_id, source, external_id, current_event_id)
    VALUES (?, ?, ?, ?)
  `);
  database.transaction(() => {
    for (let index = 0; index < events; index += 1) {
      const id = eventId(index);
      insertEvent.run(id, ORG_ID, SOURCE, id, CONTENT_HASH, threadId(index), OCCURRED_AT, OCCURRED_AT);
      insertHead.run(ORG_ID, SOURCE, id, id);
    }
  })();
  database.close();
}
