const assert = require("node:assert/strict");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { describe, it } = require("node:test");
const { RANKED_SCOPE_CI, eventId, latencyRatio, measureRankedScope, openSearchCorpus } = require("../dist");

describe("ranked scope performance", () => {
  it("keeps a thread query on the warm corpus", async () => {
    const directory = await mkdtemp(join(tmpdir(), "regenic-search-perf-"));
    const corpus = await openSearchCorpus({
      directory,
      events: RANKED_SCOPE_CI.events,
      dimensions: RANKED_SCOPE_CI.dimensions,
      threadEvents: RANKED_SCOPE_CI.events / RANKED_SCOPE_CI.threads,
    });
    try {
      const measured = await measureRankedScope(corpus, {
        samples: RANKED_SCOPE_CI.samples,
        warmup: RANKED_SCOPE_CI.warmup,
        limit: RANKED_SCOPE_CI.limit,
        broadTime: true,
      });
      assert.deepEqual(measured.scope_after, measured.scope_before);
      assert.equal(measured.control.matched.length, 0);
      assert.equal(measured.thread.lexical.authorized_count, corpus.threadEvents);
      assert.equal(measured.thread.vector.authorized_count, corpus.threadEvents);
      assert.equal(measured.switched_thread.lexical.authorized_count, corpus.events - corpus.threadEvents);
      assert.equal(measured.broad_time.lexical.authorized_count, corpus.events);
      assert.equal(measured.broad_time.vector.authorized_count, corpus.events);
      const boundary = eventId(corpus.threadEvents);
      assert.ok(measured.thread.lexical.matched.every((id) => id < boundary));
      assert.ok(measured.switched_thread.vector.matched.every((id) => id >= boundary));
      const lexicalRatio = latencyRatio(measured.thread.lexical.latency, measured.unscoped.lexical.latency);
      const vectorRatio = latencyRatio(measured.thread.vector.latency, measured.unscoped.vector.latency);
      const switchedLexical = latencyRatio(measured.switched_thread.lexical.latency, measured.thread.lexical.latency);
      const switchedVector = latencyRatio(measured.switched_thread.vector.latency, measured.thread.vector.latency);
      assert.ok(
        lexicalRatio < RANKED_SCOPE_CI.lexicalScopedToUnscoped,
        `lexical scoped/unscoped p50 ${lexicalRatio} (${measured.thread.lexical.latency.p50_ms} / ${measured.unscoped.lexical.latency.p50_ms})`,
      );
      assert.ok(
        vectorRatio < RANKED_SCOPE_CI.vectorScopedToUnscoped,
        `vector scoped/unscoped p50 ${vectorRatio} (${measured.thread.vector.latency.p50_ms} / ${measured.unscoped.vector.latency.p50_ms})`,
      );
      assert.ok(switchedLexical < RANKED_SCOPE_CI.switchedThread, `lexical thread switch p50 ratio ${switchedLexical}`);
      assert.ok(switchedVector < RANKED_SCOPE_CI.switchedThread, `vector thread switch p50 ratio ${switchedVector}`);
    } finally {
      await corpus.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});


