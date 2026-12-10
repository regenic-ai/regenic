const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { compareSearchCandidateOrder, rankedMatchOrderSql } = require("../dist");

const older = { rank_score: 10, occurred_at: "2026-01-01T00:00:00.000Z", candidate_id: "event:old" };
const newer = { rank_score: 1, occurred_at: "2026-12-01T00:00:00.000Z", candidate_id: "event:new" };

describe("search candidate order", () => {
  it("keeps relevance on the rank score", () => {
    assert.ok(compareSearchCandidateOrder("relevance", older, newer) < 0);
    assert.ok(compareSearchCandidateOrder(undefined, newer, older) > 0);
  });

  it("orders newest and oldest by occurred_at even when the older match scores higher", () => {
    assert.ok(compareSearchCandidateOrder("newest", older, newer) > 0);
    assert.ok(compareSearchCandidateOrder("oldest", older, newer) < 0);
  });

  it("breaks equal timestamps by candidate id", () => {
    const left = { ...newer, candidate_id: "event:b" };
    const right = { ...newer, candidate_id: "event:a" };
    assert.ok(compareSearchCandidateOrder("newest", left, right) > 0);
  });

  it("chooses a fixed SQL order clause for each sort", () => {
    assert.equal(rankedMatchOrderSql(undefined), "bm25(context_lexical_documents_fts), d.event_id");
    assert.equal(rankedMatchOrderSql("relevance"), "bm25(context_lexical_documents_fts), d.event_id");
    assert.equal(rankedMatchOrderSql("newest"), "julianday(e.occurred_at) DESC, d.event_id");
    assert.equal(rankedMatchOrderSql("oldest"), "julianday(e.occurred_at) ASC, d.event_id");
  });
});
