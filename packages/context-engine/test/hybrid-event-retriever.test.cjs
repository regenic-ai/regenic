const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { it } = require("node:test");
const {
  embeddingGeneration,   EmbeddingError, ContextVectorUnavailableError,
  contextVectorAuthorizationHash,
  observeSearch,
  MemoryContextArtifactStore, MemoryContextRetrieverRegistry, validateContextSnapshot,
  ContextRetrievalTraceSchema,
} = require("@regenic/domain");
const {
  HybridEventRetriever, DeterministicEventRetriever, DeterministicContextEngine, HYBRID_RETRIEVAL_PROFILE,
  HYBRID_RRF_PROFILE, fuseHybridRoute,
} = require("../dist");

const descriptor = {
  model_id: "synthetic/test", model_revision: "a".repeat(40), tokenizer_revision: "a".repeat(40),
  dimensions: 2, max_input_tokens: 128, query_template: "query: ", document_template: "doc: ",
  normalization: "l2", similarity: "cosine", numeric_format: "float32",
};
const generation = embeddingGeneration(descriptor, 32);
const request = {
  schema_version: "1.0", id: "hybrid-test", org_id: "org",
  principal: { actor_type: "human", actor_id: "owner" }, consumer_id: "test",
  purpose: "retrieve authorized text", allowed_uses: ["display"], query: "rollback",
  temporal: { mode: "current" }, requested_kinds: ["event"],
  budget: { profile: "test-v1", max_tokens: 1000, max_items: 10, max_raw_evidence: 10 },
};
function event(id, text, threadId = "thread") {
  return {
    event: {
      event_id: id, org_id: "org", source: "synthetic", external_id: id, operation: "create",
      occurred_at: "2026-10-16T00:00:00.000Z", ingested_at: "2026-10-16T00:00:00.000Z",
      content_hash: createHash("sha256").update(text).digest("hex"),
    }, text, thread_id: threadId, required_scope_ids: ["visible"], status: "current",
  };
}
const events = [event("semantic", "部署失败时恢复上一版本。"), event("literal", "rollback RG-2048")];
function fixture(options = {}) {
  let calls = 0;
  let epoch = "authority:1";
  const provider = {
    descriptor, async countTokens() { return [12]; }, async health() { return { status: "ok" }; },
    async embed() { calls++; if (options.changeEpoch) epoch = "authority:2";
      if (options.error) throw options.error; return [[1, 0]]; },
  };
  const index = {
    async matchAuthorized(input) {
      assert.deepEqual(input.authorized.map((key) => key.event_id).sort(), ["literal", "semantic"]);
      assert.equal(input.authorization_hash, contextVectorAuthorizationHash(input.authorized));
      if (options.indexError) throw options.indexError;
      const result = {
        generation: generation.id,
        covered: events.map((source) => ({ event_id: source.event.event_id, content_hash: source.event.content_hash })),
        matched: [{ event_id: "semantic", content_hash: events[0].event.content_hash, score: 0.9,
          chunk_ordinal: 0, start: 0, end: events[0].text.length, ...options.hit }],
      };
      if (options.compact) {
        result.covered = [];
        result.coverage = {
          authorization_hash: options.proofHash ?? input.authorization_hash,
          authorized_count: input.authorized.length,
          covered_count: input.authorized.length,
          complete: true,
          uncovered: [],
        };
      }
      if (options.acceleration) {
        result.acceleration = options.acceleration;
      }
      if (options.partial) result.covered = result.covered.slice(0, 1);
      if (options.skipped) result.skipped = [
        { event_id: "literal", content_hash: events[1].event.content_hash },
      ];
      if (options.duplicate) result.matched.push({ ...result.matched[0] });
      return result;
    },
  };
  const retriever = new HybridEventRetriever(new DeterministicEventRetriever(), provider,
    options.absent ? undefined : index, generation);
  const registry = new MemoryContextRetrieverRegistry();
  registry.register(retriever);
  const engine = new DeterministicContextEngine({
    source: { async openRead() { return {
      read_epoch: epoch, recorded_at: "2026-10-17T00:00:00.000Z", lifecycle_complete: true,
      lifecycle_heads: events.map((source) => ({
        source: "synthetic", external_id: source.event.external_id, head_event_id: source.event.event_id,
      })), events,
    }; } },
    policy: {
      async policyHash() { return "b".repeat(64); }, async visible() { return true; },
      async protectedEventIds() { return []; }, async canReplay() { return true; },
    },
    artifacts: new MemoryContextArtifactStore(), retrievers: registry,
    retrieval_profile: HYBRID_RETRIEVAL_PROFILE,
  });
  const plan = { request, events, read_epoch: "authorized:1", recorded_at: "2026-10-17T00:00:00.000Z",
    principal_policy_hash: "b".repeat(64) };
  return { engine, retriever, plan, get calls() { return calls; } };
}

it("emits exact authorization deltas between successive retrieval plans", async () => {
  const inputs = [];
  const provider = {
    descriptor,
    async countTokens() { return [1]; },
    async health() { return { status: "ok" }; },
    async embed() { return [[1, 0]]; },
  };
  const index = {
    async matchAuthorized(input) {
      inputs.push(input);
      return {
        generation: generation.id,
        covered: input.authorized.map(({ event_id, content_hash }) => ({
          event_id,
          content_hash,
        })),
        matched: [],
      };
    },
  };
  const retriever = new HybridEventRetriever(
    new DeterministicEventRetriever(),
    provider,
    index,
    generation,
  );
  const first = [event("a", "rollback one"), event("b", "rollback two")];
  const second = [first[1], event("c", "rollback three")];
  const base = {
    request,
    read_epoch: "authorized:1",
    recorded_at: "2026-10-17T00:00:00.000Z",
    principal_policy_hash: "b".repeat(64),
  };
  await retriever.retrieve({ ...base, events: first });
  await retriever.retrieve({ ...base, read_epoch: "authorized:2", events: second });
  assert.equal(inputs[0].authorization_delta, undefined);
  assert.equal(inputs[0].authorization_accumulator.length, 64);
  assert.deepEqual(
    inputs[1].authorization_delta.removed.map((key) => key.event_id),
    ["a"],
  );
  assert.deepEqual(
    inputs[1].authorization_delta.added.map((key) => key.event_id),
    ["c"],
  );
  assert.equal(
    inputs[1].authorization_delta.previous_authorization_hash,
    inputs[0].authorization_hash,
  );
  assert.equal(inputs[1].authorization_delta.accumulator, inputs[1].authorization_accumulator);
});

it("accepts compact vector coverage bound to the exact authorization snapshot", async () => {
  const acceleration = {
    algorithm_version: "sqlite-vec-authorized-exact-v1",
    authorized_chunks: 2,
    candidate_chunks: 2,
    authorization_update: "delta",
    added_events: 1,
    removed_events: 0,
  };
  const f = fixture({ compact: true, acceleration });
  const result = await f.retriever.retrieve(f.plan);
  assert.equal(result.trace.covered_count, 2);
  assert.equal(result.trace.mode, "hybrid");
  assert.deepEqual(result.trace.vector_acceleration, acceleration);
  assert.equal(ContextRetrievalTraceSchema.safeParse(result.trace).success, true);
});

it("rejects compact vector coverage for another authorization snapshot", async () => {
  const f = fixture({ compact: true, proofHash: "f".repeat(64) });
  await assert.rejects(
    f.retriever.retrieve(f.plan),
    /Invalid vector coverage proof/,
  );
});

it("rejects an invalid native vector acceleration proof", async () => {
  const f = fixture({ compact: true, acceleration: {
    algorithm_version: "sqlite-vec-authorized-exact-v1",
    authorized_chunks: 1,
    candidate_chunks: 2,
  } });
  await assert.rejects(
    f.retriever.retrieve(f.plan),
    /Invalid vector acceleration proof/,
  );
});

it("leaves a time-ordered search on the lexical matches", async () => {
  const f = fixture();
  const result = await f.engine.assemble({ ...request, search_sort: "newest" });
  assert.deepEqual(result.snapshot.selected.map((value) => value.resource_id), ["literal"]);
  assert.equal(f.calls, 0);
  assert.equal(result.snapshot.retrieval_trace, undefined);
});

it("admits semantic zero-lexical evidence, deduplicates and pins replayable retrieval trace", async () => {
  const f = fixture();
  const result = await f.engine.assemble(request);
  assert.deepEqual(result.snapshot.selected.map((value) => value.resource_id).sort(), ["literal", "semantic"]);
  assert.equal(result.snapshot.retrieval_profile_version, HYBRID_RETRIEVAL_PROFILE.version);
  const [trace] = result.snapshot.retrieval_trace;
  assert.equal(trace.generation, generation.id);
  assert.equal(trace.model_revision, descriptor.model_revision);
  assert.equal(trace.covered_count, 2);
  assert.equal(trace.routes.find((route) => route.event_id === "semantic").lexical_rank, undefined);
  assert.equal(trace.routes.find((route) => route.event_id === "semantic").vector_rank, 1);
  assert.ok(validateContextSnapshot(result.snapshot).success);
  assert.deepEqual(await f.engine.assemble(request), result);
  assert.equal(f.calls, 1);
});

it("uses one counted embedding call when the provider supports it", async () => {
  let combined = 0;
  const retriever = new HybridEventRetriever(new DeterministicEventRetriever(), {
    descriptor,
    async countTokens() { throw new Error("separate token call"); },
    async embed() { throw new Error("separate embed call"); },
    async embedWithTokenCounts() {
      combined++;
      return { counts: [12], vectors: [[1, 0]] };
    },
  }, {
    async matchAuthorized(input) {
      return { generation: generation.id, covered: input.authorized, matched: [] };
    },
  }, generation);
  await retriever.retrieve(fixture().plan);
  assert.equal(combined, 1);

  for (const batch of [
    { counts: [], vectors: [[1, 0]] },
    { counts: [0], vectors: [[1, 0]] },
    { counts: [12], vectors: [] },
  ]) {
    const invalid = new HybridEventRetriever(new DeterministicEventRetriever(), {
      descriptor,
      async countTokens() { throw new Error("separate token call"); },
      async embed() { throw new Error("separate embed call"); },
      async embedWithTokenCounts() { return batch; },
    }, {
      async matchAuthorized() { throw new Error("invalid batch reached index"); },
    }, generation);
    const result = await invalid.retrieve(fixture().plan);
    assert.ok(result.degradation_flags.includes("embedding_unavailable"));
  }
  const oversized = new HybridEventRetriever(new DeterministicEventRetriever(), {
    descriptor,
    async countTokens() { throw new Error("separate token call"); },
    async embed() { throw new Error("separate embed call"); },
    async embedWithTokenCounts() { return { counts: [129], vectors: [[1, 0]] }; },
  }, {
    async matchAuthorized() { throw new Error("oversized batch reached index"); },
  }, generation);
  await assert.rejects(oversized.retrieve(fixture().plan),
    (error) => error instanceof EmbeddingError && error.code === "input_too_large");
});

it("reranks authorized threads, rewards complementary evidence and suppresses repeated text", async () => {
  const sources = [
    event("alpha-member", "Alice was selected for the launch.", "alpha"),
    event("alpha-status", "Bob is still pending a reply.", "alpha"),
    event("alpha-duplicate", "Bob is still pending a reply.", "alpha"),
    event("beta-summary", "Alice has a pending profile review.", "beta"),
  ];
  const localRequest = {
    ...request, query: "Alice Bob pending",
    budget: { ...request.budget, max_items: 3, max_raw_evidence: 3 },
  };
  const scores = new Map([
    ["alpha-member", 0.95],
    ["alpha-status", 0.94],
    ["beta-summary", 0.93],
    ["alpha-duplicate", 0.9],
  ]);
  const retriever = new HybridEventRetriever(new DeterministicEventRetriever(), {
    descriptor, async countTokens() { return [3]; }, async embed() { return [[1, 0]]; },
  }, {
    async matchAuthorized(input) {
      return {
        generation: generation.id,
        covered: input.authorized,
        matched: [...scores].map(([eventId, score], chunk_ordinal) => {
          const source = sources.find((entry) => entry.event.event_id === eventId);
          return {
            event_id: eventId, content_hash: source.event.content_hash, score,
            chunk_ordinal, start: 0, end: source.text.length,
          };
        }),
      };
    },
  }, generation);
  const plan = {
    request: localRequest, events: sources, read_epoch: "authority:thread",
    recorded_at: "2026-10-17T00:00:00.000Z", principal_policy_hash: "b".repeat(64),
  };
  const retrieved = await retriever.retrieve(plan);
  const candidates = new Map(retrieved.candidates.map((entry) => [entry.candidate.resource_id, entry.candidate]));
  assert.equal(retriever.capabilities().rerank, true);
  assert.ok(candidates.get("alpha-member").scores.thread > candidates.get("beta-summary").scores.thread);
  assert.ok(candidates.get("alpha-status").scores.evidence_diversity > 0);
  assert.equal(candidates.get("alpha-duplicate").scores.thread, 0);
  assert.equal(candidates.get("alpha-duplicate").scores.evidence_diversity, 0);
  assert.equal(
    retrieved.trace.routes.find((route) => route.event_id === "alpha-duplicate").evidence_diversity,
    0,
  );
  assert.deepEqual(
    retrieved.trace.routes.filter((route) => route.thread_id === "alpha")
      .map((route) => [route.event_id, route.thread_rank]),
    [["alpha-duplicate", 1], ["alpha-member", 1], ["alpha-status", 1]],
  );
  assert.equal(retrieved.trace.routes.find((route) => route.event_id === "beta-summary").thread_rank, 2);
  assert.ok(ContextRetrievalTraceSchema.safeParse(retrieved.trace).success);
  assert.equal(ContextRetrievalTraceSchema.safeParse({
    ...retrieved.trace,
    routes: [{ event_id: "invalid", thread_id: "alpha" }],
  }).success, false);

  const registry = new MemoryContextRetrieverRegistry();
  registry.register(retriever);
  const engine = new DeterministicContextEngine({
    source: { async openRead() { return {
      read_epoch: "authority:thread", recorded_at: plan.recorded_at, lifecycle_complete: true,
      lifecycle_heads: sources.map((source) => ({
        source: source.event.source, external_id: source.event.external_id,
        head_event_id: source.event.event_id,
      })),
      events: sources,
    }; } },
    policy: {
      async policyHash() { return "b".repeat(64); }, async visible() { return true; },
      async protectedEventIds() { return []; }, async canReplay() { return true; },
    },
    artifacts: new MemoryContextArtifactStore(), retrievers: registry,
    retrieval_profile: HYBRID_RETRIEVAL_PROFILE,
  });
  const assembled = await engine.assemble(localRequest);
  assert.deepEqual(
    assembled.snapshot.selected.map((entry) => entry.resource_id).sort(),
    ["alpha-member", "alpha-status", "beta-summary"],
  );
});

it("accepts attachment extraction spans only when bound to a verified projection length", async () => {
  const f = fixture({ hit: { end: 10000, material_length: 10000 } });
  const result = await f.retriever.retrieve(f.plan);
  assert.ok(result.candidates.some((entry) => entry.candidate.resource_id === "semantic"));
  for (const material_length of [-1, 1, NaN, 1.5]) {
    const invalid = fixture({ hit: { end: 10000, material_length } });
    await assert.rejects(invalid.retriever.retrieve(invalid.plan), /Invalid authorized vector chunk binding/);
  }
});

it("does not mistake explicitly skipped empty events for missing vector coverage", async () => {
  const f = fixture({ partial: true, skipped: true });
  const result = await f.retriever.retrieve(f.plan);
  assert.ok(!result.degradation_flags.includes("vector_index_partial"));
  assert.equal(result.trace.covered_count, 1);
});

it("returns visual-only file evidence without inventing a text body", async () => {
  const image = event("image", "");
  delete image.text;
  const retriever = new HybridEventRetriever(
    new DeterministicEventRetriever(),
    { descriptor, async countTokens() { return [5]; }, async embed() { return [[1, 0]]; } },
    {
      async matchAuthorized(input) {
        return {
          generation: generation.id, covered: input.authorized,
          matched: [{ ...input.authorized[0], score: 0.9, chunk_ordinal: 0,
            start: 0, end: 1, material_length: 1 }],
        };
      },
    },
    generation,
  );
  const result = await retriever.retrieve({
    request, events: [image], read_epoch: "authority:1",
    recorded_at: "2026-10-17T00:00:00.000Z", principal_policy_hash: "b".repeat(64),
  });
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].item.text, undefined);
  assert.equal(result.candidates[0].item.content_hash, image.event.content_hash);
});

it("pins one selected generation across query inference even when the active pointer switches", async () => {
  const next = embeddingGeneration(descriptor, 64);
  let active = next;
  let selected = 0;
  const retriever = new HybridEventRetriever(new DeterministicEventRetriever(), {
    descriptor,
    async countTokens() { active = generation; return [12]; },
    async embed() { return [[1, 0]]; },
  }, {
    async matchAuthorized(input) {
      assert.equal(input.generation, next.id);
      return { generation: input.generation, covered: [], matched: [] };
    },
  }, generation, {
    async activeGeneration() { selected++; return active; },
  });

  const result = await retriever.retrieve(fixture().plan);
  assert.equal(result.trace.generation, next.id);
  assert.equal(active.id, generation.id);
  assert.equal(selected, 1);
});

it("searches beyond 10000 authorized events and validates a complete large-scope trace", async () => {
  const sources = Array.from({ length: 10001 }, (_, index) =>
    event(`capacity-${String(index).padStart(5, "0")}`, "rollback approved"));
  let calls = 0;
  const retriever = new HybridEventRetriever(new DeterministicEventRetriever(), {
    descriptor, async countTokens() { return [12]; }, async embed() { calls++; return [[1, 0]]; },
  }, {
    async matchAuthorized(input) {
      assert.equal(input.authorized.length, 10001);
      assert.equal(input.limit, 50);
      return {
        generation: generation.id,
        covered: input.authorized,
        matched: [{ ...input.authorized.at(-1), score: 1, chunk_ordinal: 0, start: 0, end: 8 }],
      };
    },
  }, generation);
  const result = await retriever.retrieve({ ...fixture().plan, events: sources });
  assert.equal(calls, 1);
  assert.equal(result.trace.authorized_count, 10001);
  assert.equal(result.trace.covered_count, 10001);
  assert.equal(result.trace.routes.length, 10001);
  assert.equal(result.trace.routes.find((route) => route.event_id === sources.at(-1).event.event_id).vector_rank, 1);
  assert.ok(ContextRetrievalTraceSchema.safeParse(result.trace).success);
  assert.ok(!result.degradation_flags.includes("vector_index_capacity"));
});

it("drops a document that only shares a character inside another word", async () => {
  const weak = event("weak", "每月十日核对账单。");
  for (const covered of [true, false]) {
    const retriever = new HybridEventRetriever(new DeterministicEventRetriever(), {
      descriptor, async countTokens() { return [12]; }, async embed() { return [[1, 0]]; },
    }, { async matchAuthorized() { return {
      generation: generation.id, matched: [],
      covered: covered ? [{ event_id: weak.event.event_id, content_hash: weak.event.content_hash }] : [],
    }; } }, generation);
    const result = await retriever.retrieve({ ...fixture().plan, events: [weak],
      request: { ...request, query: "火星上的向日葵怎样授粉？" } });
    assert.equal(result.candidates.length, 0);
  }
});

it("preserves explicit CJK single-character queries and ASCII single-letter identifiers", async () => {
  for (const [text, query] of [["15日发货", "日"], ["C", "C API"]]) {
    const value = event("single", text);
    const retriever = new HybridEventRetriever(new DeterministicEventRetriever(), {
      descriptor, async countTokens() { return [12]; }, async embed() { return [[1, 0]]; },
    }, { async matchAuthorized() { return { generation: generation.id, matched: [],
      covered: [{ event_id: value.event.event_id, content_hash: value.event.content_hash }] }; } }, generation);
    assert.equal((await retriever.retrieve({ ...fixture().plan, events: [value],
      request: { ...request, query } })).candidates.length, 1);
  }
});

it("preserves lexical candidates and records explicit model/index degradation", async () => {
  for (const [options, flag] of [
    [{ error: new EmbeddingError("timeout", true) }, "embedding_timeout"],
    [{ error: new EmbeddingError("model_mismatch", false) }, "embedding_unavailable"],
    [{ absent: true }, "vector_index_absent"],
    [{ indexError: new ContextVectorUnavailableError("unbuilt") }, "vector_index_unbuilt"],
    [{ indexError: new ContextVectorUnavailableError("corrupt") }, "vector_index_corrupt"],
  ]) {
    const result = await fixture(options).engine.assemble(request);
    assert.deepEqual(result.snapshot.selected.map((value) => value.resource_id), ["literal"]);
    assert.ok(result.bundle.degradation_flags.includes(flag));
    assert.equal(result.snapshot.retrieval_trace[0].mode, "lexical");
    assert.equal(result.snapshot.retrieval_trace[0].generation, undefined);
  }
});

it("does not cache failed query inference", async () => {
  const f = fixture({ error: new EmbeddingError("timeout", true) });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await f.retriever.retrieve(f.plan);
    assert.ok(result.degradation_flags.includes("embedding_timeout"));
  }
  assert.equal(f.calls, 2);
});

it("does not run query inference for browsing/history or non-Event requests", async () => {
  for (const override of [
    { query: undefined }, { temporal: { mode: "history" } }, { requested_kinds: ["artifact"] },
  ]) {
    const f = fixture();
    await f.retriever.retrieve({ ...f.plan, request: { ...request, ...override } });
    assert.equal(f.calls, 0);
  }
});

it("fails closed on foreign keys, hash mismatches, duplicate/out-of-bounds or invalid scores", async () => {
  for (const hit of [
    { event_id: "hidden" }, { content_hash: "f".repeat(64) }, { end: 10000 },
    { score: NaN }, { score: 1.1 }, { start: -1 }, { chunk_ordinal: -1 },
  ]) await assert.rejects(fixture({ hit }).engine.assemble(request));
  await assert.rejects(fixture({ duplicate: true }).engine.assemble(request));
});

it("preserves uncovered lexical hits and reports partial authorized coverage", async () => {
  const f = fixture({ partial: true });
  const result = await f.engine.assemble(request);
  assert.deepEqual(result.snapshot.selected.map((value) => value.resource_id).sort(), ["literal", "semantic"]);
  assert.ok(result.bundle.degradation_flags.includes("vector_index_partial"));
  assert.equal(result.snapshot.retrieval_trace[0].covered_count, 1);
});

it("rejects an authoritative change observed after model inference instead of storing stale evidence", async () => {
  await assert.rejects(fixture({ changeEpoch: true }).engine.assemble(request),
    (error) => error.code === "source_boundary");
});

it("normalizes each route before weighting vector above lexical", () => {
  const lexical = { min: 1, max: 5 };
  const vector = { min: 0.2, max: 0.8 };
  assert.equal(fuseHybridRoute(HYBRID_RETRIEVAL_PROFILE, {
    lexicalScore: 5, vectorScore: 0.8,
  }, lexical, vector), 1);
  assert.equal(fuseHybridRoute(HYBRID_RETRIEVAL_PROFILE, {
    lexicalScore: 1, vectorScore: 0.2,
  }, lexical, vector), 0);
  assert.equal(fuseHybridRoute(HYBRID_RETRIEVAL_PROFILE, {
    lexicalScore: 5, vectorScore: 0.5,
  }, lexical, vector), 0.7);
  assert.equal(fuseHybridRoute(HYBRID_RETRIEVAL_PROFILE, {
    vectorScore: 0.8,
  }, lexical, vector), 0.6);
  assert.equal(fuseHybridRoute(HYBRID_RETRIEVAL_PROFILE, {
    lexicalScore: 3,
  }, { min: 3, max: 3 }, vector), 0.4);
  assert.equal(fuseHybridRoute(HYBRID_RRF_PROFILE, {
    lexicalRank: 1, vectorRank: 1,
  }, lexical, vector), 1);
});

it("keeps a below-0.7 semantic hit in the default profile and drops it from the RRF profile", async () => {
  const semantic = event("semantic", "部署失败时恢复上一版本。");
  const sources = [semantic];
  const plan = {
    request, events: sources, read_epoch: "authority:1",
    recorded_at: "2026-10-17T00:00:00.000Z", principal_policy_hash: "b".repeat(64),
  };
  const index = {
    async matchAuthorized(input) {
      return {
        generation: generation.id, covered: input.authorized,
        matched: [{ ...input.authorized[0], score: 0.4, chunk_ordinal: 0, start: 0, end: semantic.text.length }],
      };
    },
  };
  const provider = { descriptor, async countTokens() { return [12]; }, async embed() { return [[1, 0]]; } };
  const admitted = await new HybridEventRetriever(new DeterministicEventRetriever(), provider, index, generation)
    .retrieve(plan);
  assert.equal(admitted.trace.profile, "personal-hybrid-thread-minmax-v5");
  assert.equal(admitted.trace.mode, "hybrid");
  assert.equal(admitted.candidates.some((entry) => entry.candidate.resource_id === "semantic"), true);
  assert.equal(admitted.candidates.find((entry) => entry.candidate.resource_id === "semantic").candidate.scores.hybrid, 0.6);
  const dropped = await new HybridEventRetriever(
    new DeterministicEventRetriever(), provider, index, generation, undefined, HYBRID_RRF_PROFILE,
  ).retrieve(plan);
  assert.equal(dropped.trace.profile, HYBRID_RRF_PROFILE.version);
  assert.equal(dropped.candidates.some((entry) => entry.candidate.resource_id === "semantic"), false);
});

it("records tokenize, embed, vector, and rerank time, and reuses the query vector", async () => {
  const f = fixture();
  const first = await observeSearch(() => f.retriever.retrieve(f.plan));
  const second = await observeSearch(() => f.retriever.retrieve(f.plan));
  const stage = (timing, id) => timing.stages.find((entry) => entry.id === id);
  for (const id of ["tokenize", "lexical", "embed", "vector", "authorize", "rerank"]) {
    assert.ok(stage(first.timing, id), id);
  }
  assert.equal(stage(first.timing, "embed").cache, "miss");
  assert.equal(stage(second.timing, "embed").cache, "hit");
  assert.equal(f.calls, 1);
  assert.equal(first.value.trace.mode, "hybrid");
});

it("does not disguise invalid/oversized query input as a successful lexical fallback", async () => {
  for (const code of ["input_too_large", "invalid_input"]) {
    await assert.rejects(fixture({ error: new EmbeddingError(code, false) }).engine.assemble(request),
      (error) => error.code === code);
  }
});

it("rejects a vector origin bound to the wrong attachment hash", async () => {
  const source = event("file", "ordinary");
  source.search_parts = [{
    part_index: 1, media_type: "image/png", filename: "target.png", content_hash: "b".repeat(64),
  }];
  const plan = {
    request: { ...request, query: "landscape", search_kind: "files" },
    events: [source], read_epoch: "authority:1", recorded_at: "2026-10-17T00:00:00.000Z",
    principal_policy_hash: "b".repeat(64),
  };
  const index = {
    async matchAuthorized(input) {
      return {
        generation: generation.id, covered: input.authorized,
        matched: [{
          ...input.authorized[0], score: 0.9, chunk_ordinal: 0, start: 0, end: source.text.length,
          search_matches: [{
            origin: { part_index: 1, content_hash: "f".repeat(64), mode: "visual", start: 0 },
            score: 1, lexical: false,
          }],
        }],
      };
    },
  };
  const provider = { descriptor, async countTokens() { return [12]; }, async embed() { return [[1, 0]]; } };
  await assert.rejects(
    new HybridEventRetriever(new DeterministicEventRetriever(), provider, index, generation).retrieve(plan),
    (error) => error.code === "invalid_candidate",
  );
});
