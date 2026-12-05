const assert = require("node:assert/strict");
const { mkdtemp, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { it } = require("node:test");
const { sqliteAuthorityPlugin } = require("@regenic/authority-store");
const { fsBlobPlugin } = require("@regenic/blob-store");
const { createKernelHost } = require("../dist/kernel-host");
const { EMBEDDINGGEMMA_2 } = require("@regenic/embedding-provider");
const { EmbeddingError } = require("@regenic/domain");
const { ContextEngineError } = require("@regenic/context-engine");
const { PersonalContextService } = require("../dist/personal-context.service");
const { PersonalContextProjectionService } = require("../dist/personal-context-projection.service");
const { noteInteractiveReadFinished, resetInteractiveGate } = require("../dist/personal-interactive-gate");

it("expands file-only searches without false message anchors and reauthorizes the exact part on open", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "regenic-api-search-files-"));
  const database = join(root, "authority.db");
  const host = await createKernelHost({
    authority: { plugin: sqliteAuthorityPlugin, config: { path: database } },
    blobs: { plugin: fsBlobPlugin, config: { root: join(root, "blobs") } },
    orgId: "owner", lexicalDatabase: `${database}.lexical.db`,
  });
  t.after(async () => {
    resetInteractiveGate();
    await host.dispose();
    await rm(root, { recursive: true, force: true });
  });
  const runtime = { orgId: () => "owner", isReady: () => true, requireHost: () => host };
  const projections = new PersonalContextProjectionService(runtime, {
    shouldDeferHistorySync: () => false,
  });
  const service = new PersonalContextService(runtime, undefined, undefined, projections);
  t.after(() => projections.onModuleDestroy());
  const ingest = async (operation, content) => host.get("ingest").ingest({
    schema_version: "1.0", connector_id: "synthetic", org_id: "owner", delivery_id: operation,
    received_at: "2026-10-30T00:00:00.000Z",
    records: [{
      operation, source: "synthetic", external_id: "files", occurred_at: "2026-10-30T00:00:00.000Z",
      actor: { id: "actor" }, scope: { id: "thread" }, type: "message", ...(content ? { content } : {}),
    }],
  });
  await ingest("create", [
    { role: "body", media_type: "text/plain", text: "ordinary message" },
    { role: "attachment", media_type: "text/plain", source_filename: "budget.txt", bytes: Buffer.from("invoice content") },
    { role: "attachment", media_type: "text/plain", source_filename: "other.txt", bytes: Buffer.from("other") },
  ]);
  noteInteractiveReadFinished();
  await projections.runOnce();
  const result = await service.searchExpanded({ query: "budget.txt", kind: "files" });
  assert.equal(result.items.length, 1);
  assert.deepEqual(result.conversations, []);
  assert.equal(result.expansion.returned_messages, 0);
  const hit = result.items[0];
  assert.equal(hit.matches[0].part_index, 1);
  assert.equal((await service.searchExpanded({ query: "budget.txt", kind: "messages" })).items.length, 0);
  await assert.rejects(service.searchExpanded({ query: "budget", kind: "invalid" }), (error) => error.code === "invalid_request");
  const reference = { event_id: hit.event_id, content_hash: hit.content_hash, part_index: 1 };
  const opened = await service.searchSource(reference);
  assert.equal(opened.attachment.filename, "budget.txt");
  assert.equal(opened.attachment.content_hash, hit.matches[0].content_hash);
  await assert.rejects(service.searchSource({ ...reference, part_index: 0 }), (error) => error.code === "not_found");
  await assert.rejects(service.searchSource({ ...reference, part_index: 100 }), (error) => error.code === "not_found");
  await ingest("tombstone");
  await assert.rejects(service.searchSource(reference), (error) => error.code === "not_found");
});

it("returns the search before indexing and resumes the queue once", async () => {
  let resumed = 0;
  let resumedAtSearch = -1;
  const projections = { noteSearchFinished() { resumed += 1; } };
  const runtime = {
    orgId: () => "owner",
    requireHost: () => ({
      get(name) {
        if (name !== "context") throw new Error(`unexpected ${name}`);
        return {
          async assemble() {
            resumedAtSearch = resumed;
            throw new Error("search body reached");
          },
        };
      },
    }),
  };
  const service = new PersonalContextService(runtime, undefined, undefined, projections);
  await assert.rejects(service.search({ query: "密码" }), /search body reached/);
  assert.equal(resumedAtSearch, 0);
  assert.equal(resumed, 1);
  await assert.rejects(service.searchExpanded({ query: "密码" }), /search body reached/);
  assert.equal(resumedAtSearch, 1);
  assert.equal(resumed, 2);
});

it("maps observed Authority races to 503 and invalid embedding queries to 400", async () => {
  for (const [error, status, code] of [
    [new ContextEngineError("source_boundary", "private detail"), 503, "retrieval_unavailable"],
    [new ContextEngineError("invalid_candidate", "private detail"), 503, "retrieval_unavailable"],
    [Object.assign(new Error("private detail"), { code: "SQLITE_BUSY" }), 503, "retrieval_unavailable"],
    [new EmbeddingError("input_too_large", false), 400, "invalid_request"],
  ]) {
    const service = new PersonalContextService({
      orgId: () => "owner",
      requireHost: () => ({ get: () => ({ async assemble() { throw error; } }) }),
    });
    await assert.rejects(service.assemble({}), (failure) =>
      failure.httpStatus === status && failure.code === code && !failure.message.includes("private detail"));
  }
});

it("rejects stale expanded-search anchors instead of returning partial context", async () => {
  const service = new PersonalContextService({
    orgId: () => "owner",
    requireHost: () => ({
      get(name) {
        if (name === "authority") {
          return { async getEvent() { return null; } };
        }
        if (name === "context-authority") {
          return { async openContextReadForThread() { throw new Error("Unexpected context read"); } };
        }
        if (name === "blobs") {
          return { async getMany() { throw new Error("Unexpected blob read"); } };
        }
        throw new Error(`Unexpected host port: ${name}`);
      },
    }),
  });
  service.search = async () => ({
    request_id: "request",
    snapshot_id: "snapshot",
    read_epoch: "epoch",
    retrieval_profile: "test",
    generation: null,
    coverage: null,
    degradation_flags: [],
    truncated: false,
    items: [{
      event_id: "event-1",
      content_hash: "a".repeat(64),
      source: "fixture",
      occurred_at: "2026-10-24T00:00:00.000Z",
      rank: 1,
      snippet: "stale",
      snippet_start: 0,
      snippet_end: 5,
      evidence: [],
    }],
  });

  await assert.rejects(
    service.searchExpanded({ query: "stale" }),
    (error) => error.code === "context_changed" && error.httpStatus === 409,
  );
});

it("indexes and assembles zero-lexical semantic evidence through the actual kernel", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "regenic-api-hybrid-"));
  const database = join(root, "authority.db");
  const modes = [];
  const host = await createKernelHost({
    authority: { plugin: sqliteAuthorityPlugin, config: { path: database } },
    blobs: { plugin: fsBlobPlugin, config: { root: join(root, "blobs") } },
    orgId: "owner", lexicalDatabase: `${database}.lexical.db`,
    embedding: {
      database: `${database}.vector.db`, base_url: "http://127.0.0.1:8765",
      chunk_tokens: 256, max_chunks_per_event: 128,
      fetch: async (url, init) => {
        const input = JSON.parse(init.body);
        modes.push(input.mode);
        return new Response(JSON.stringify({
          descriptor: EMBEDDINGGEMMA_2,
          ...(url.endsWith("/tokens") ? { counts: input.texts.map(() => 10) }
            : {
                counts: input.texts.map(() => 10),
                vectors: input.texts.map(() => [1, ...Array(767).fill(0)]),
              }),
        }));
      },
    },
  });
  t.after(async () => { await host.dispose(); await rm(root, { recursive: true, force: true }); });
  assert.equal(host.get("context-retrievers").get("event-lexical-indexed"), undefined);
  assert.ok(host.get("context-retrievers").get("event-hybrid"));
  await host.get("ingest").ingest({
    schema_version: "1.0", connector_id: "synthetic", org_id: "owner", delivery_id: "hybrid",
    received_at: "2026-10-16T00:00:00.000Z",
    records: [{
      operation: "create", source: "synthetic", external_id: "rollback",
      occurred_at: "2026-10-16T00:00:00.000Z", actor: { id: "person" }, scope: { id: "thread" },
      type: "message", content: [{ role: "body", media_type: "text/plain", text: "部署失败时恢复上一版本。" }],
    }],
  });
  assert.equal((await host.get("context-embedding-worker").runOnce()).processed, 1);
  const result = await host.get("context").assemble({
    schema_version: "1.0", id: "hybrid-query", org_id: "owner",
    principal: { actor_type: "human", actor_id: "owner" }, consumer_id: "test",
    purpose: "find rollback", allowed_uses: ["display"], query: "rollback",
    temporal: { mode: "current" }, requested_kinds: ["event"],
    budget: { profile: "test-v1", max_tokens: 100, max_items: 10, max_raw_evidence: 10 },
  });
  assert.equal(result.snapshot.selected.length, 1);
  assert.equal(result.snapshot.retrieval_trace[0].mode, "hybrid");
  assert.equal(result.snapshot.retrieval_trace[0].routes[0].lexical_rank, undefined);
  assert.ok(modes.includes("document") && modes.includes("query"));
  assert.equal(modes.filter((mode) => mode === "query").length, 1);
});

for (const corrupt of [false, true]) {
  it(`preserves API lexical ingestion/retrieval when vector ${corrupt ? "storage is corrupt" : "inference is unavailable"}`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "regenic-api-embedding-"));
    const database = join(root, "authority.db");
    if (corrupt) await writeFile(`${database}.vector.db`, "not sqlite");
    let calls = 0;
    const host = await createKernelHost({
      authority: { plugin: sqliteAuthorityPlugin, config: { path: database } },
      blobs: { plugin: fsBlobPlugin, config: { root: join(root, "blobs") } },
      orgId: "owner",
      lexicalDatabase: `${database}.lexical.db`,
      embedding: {
        database: `${database}.vector.db`, base_url: "http://127.0.0.1:8765",
        chunk_tokens: 256, max_chunks_per_event: 128,
        fetch: async () => { calls++; throw new TypeError("model offline"); },
      },
    });
    t.after(async () => {
      await host.dispose();
      await rm(root, { recursive: true, force: true });
    });
    assert.equal(calls, 0, "kernel assembly must not depend on model availability");
    assert.equal(host.get("context-vector-status").status, corrupt ? "unavailable" : "ready");
    const accepted = await host.get("ingest").ingest({
      schema_version: "1.0", connector_id: "synthetic", org_id: "owner", delivery_id: "delivery",
      received_at: "2026-10-16T00:00:00.000Z",
      records: [{
        operation: "create", source: "synthetic", external_id: "release",
        occurred_at: "2026-10-16T00:00:00.000Z", actor: { id: "person" }, scope: { id: "thread" },
        type: "message", content: [{ role: "body", media_type: "text/plain", text: "发布批准 RG-2048" }],
      }],
    });
    assert.equal(accepted.records[0].status, "accepted");
    if (!corrupt) {
      assert.equal((await host.get("context-embedding-worker").runOnce()).failed, 1);
      assert.ok(calls > 0);
    }
    await host.get("context-projections").syncLexicalIndex("owner", "continuous-v1");
    const assembled = await host.get("context").assemble({
      schema_version: "1.0", id: "lexical-without-model", org_id: "owner",
      principal: { actor_type: "human", actor_id: "owner" }, consumer_id: "test",
      purpose: "find release", allowed_uses: ["display"], query: "发布批准",
      temporal: { mode: "current" }, requested_kinds: ["event"],
      budget: { profile: "test-v1", max_tokens: 100, max_items: 10, max_raw_evidence: 10 },
    });
    assert.ok(JSON.stringify(assembled.bundle.sections).includes("RG-2048"));
  });
}
