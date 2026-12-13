const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const {
  assertThreadWindowRequest,
  threadReadEpoch,
  threadWindowFetchLimit,
  THREAD_WINDOW_PAGE_LIMIT,
  THREAD_WINDOW_RANGE_LIMIT,
} = require("../dist/thread-window");
const { selectWindowedContext } = require("../dist/context-selection");

describe("thread window selection", () => {
  it("does not treat a hole between windows as a neighbor step", () => {
    const left = [
      { id: "a", source: "s", external_id: "a" },
      { id: "seed-1", source: "s", external_id: "seed-1" },
      { id: "b", source: "s", external_id: "b" },
    ];
    const right = [
      { id: "c", source: "s", external_id: "c" },
      { id: "seed-2", source: "s", external_id: "seed-2" },
      { id: "d", source: "s", external_id: "d" },
    ];
    const selected = selectWindowedContext(
      [left, right],
      [],
      ["seed-1", "seed-2"],
      4,
    );
    assert.equal(threadReadEpoch(3), "thread:3");
    assert.equal(selected.ids.filter((id) => id === "seed-1" || id === "seed-2").length, 2);
    assert.equal(selected.truncated, true);
    assert.equal(selected.reasons.get("a"), "neighbor");
    assert.equal(selected.reasons.get("c") === "neighbor" || selected.reasons.get("b") === "neighbor", true);
  });

  it("keeps the requested page at the max and reads one lookahead row", () => {
    const boundary = { occurred_at: "2026-01-01T00:00:00.000Z", event_id: "event-1" };
    const page = { direction: "after", boundary, limit: THREAD_WINDOW_PAGE_LIMIT };
    assert.equal(THREAD_WINDOW_RANGE_LIMIT, THREAD_WINDOW_PAGE_LIMIT);
    assert.equal(threadWindowFetchLimit(page), THREAD_WINDOW_PAGE_LIMIT + 1);
    assert.equal(threadWindowFetchLimit({ direction: "latest", limit: 1 }), 1);
    assert.doesNotThrow(() => assertThreadWindowRequest({ ranges: [page] }));
    assert.throws(() => assertThreadWindowRequest({
      ranges: [{ direction: "after", boundary, limit: THREAD_WINDOW_PAGE_LIMIT + 1 }],
    }), /range limit is invalid/);
    assert.throws(() => assertThreadWindowRequest({
      ranges: [
        { direction: "before", boundary, limit: THREAD_WINDOW_PAGE_LIMIT },
        { direction: "after", boundary, limit: THREAD_WINDOW_PAGE_LIMIT },
      ],
    }), /too many rows/);
  });

  it("rejects a window that would read the whole thread", () => {
    assert.throws(() => assertThreadWindowRequest({
      ranges: [
        { direction: "latest", limit: 40 },
        { direction: "latest", limit: 40 },
        { direction: "latest", limit: 40 },
      ],
    }), /too many rows/);
  });
});
