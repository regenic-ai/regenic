const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const {
  authorizedHeadFilterKey,
  hasRankedHeadQueryFilters,
  rankedHeadCorpusFilters,
  rankedHeadQueryWhere,
} = require("../dist");

describe("ranked head filters", () => {
  it("keeps request predicates out of the reusable corpus identity", () => {
    const generation = "generation-1";
    const first = authorizedHeadFilterKey("org", {
      thread_ids: ["thread-a"],
      sources: ["chat"],
      actor_ids: ["actor-a"],
      occurred_after: "2026-01-01T00:00:00.000Z",
    }, generation);
    const second = authorizedHeadFilterKey("org", {
      thread_ids: ["thread-b"],
      sources: ["mail"],
      actor_ids: ["actor-b"],
      occurred_before: "2026-12-01T00:00:00.000Z",
    }, generation);
    assert.equal(first, second);
    assert.equal(rankedHeadCorpusFilters({
      thread_ids: ["thread-a"],
      sources: ["chat"],
    }), undefined);
  });

  it("changes corpus identity when the app scope changes", () => {
    const app = {
      app_scope: {
        class: "app",
        agent_sources: ["agent"],
        agent_thread_prefixes: ["dsh:"],
      },
    };
    const agent = {
      app_scope: {
        ...app.app_scope,
        class: "agent",
      },
    };
    assert.notEqual(
      authorizedHeadFilterKey("org", app, "generation-1"),
      authorizedHeadFilterKey("org", agent, "generation-1"),
    );
    assert.deepEqual(rankedHeadCorpusFilters({
      ...app,
      thread_ids: ["thread-a"],
    }), app);
  });

  it("builds a parameterized event predicate only for request filters", () => {
    assert.equal(hasRankedHeadQueryFilters(undefined), false);
    assert.equal(hasRankedHeadQueryFilters({ app_scope: {
      class: "app",
      agent_sources: [],
      agent_thread_prefixes: [],
    } }), false);
    assert.equal(hasRankedHeadQueryFilters({ thread_ids: [] }), true);
    const where = rankedHeadQueryWhere("org", {
      thread_ids: ["thread-a"],
      sources: ["chat"],
      actor_ids: ["actor-a"],
      occurred_after: "not-a-date",
      occurred_before: "2026-12-01T00:00:00.999Z",
    });
    assert.match(where.sql, /e\.org_id = \?/);
    assert.match(where.sql, /e\.source IN/);
    assert.match(where.sql, /e\.thread_id IN/);
    assert.match(where.sql, /e\.actor_id IN/);
    assert.doesNotMatch(where.sql, />=/);
    assert.match(where.sql, /<=/);
    assert.deepEqual(where.params, [
      "org",
      JSON.stringify(["chat"]),
      JSON.stringify(["thread-a"]),
      JSON.stringify(["actor-a"]),
      "2026-12-01T00:00:00.000Z",
    ]);
  });
});
