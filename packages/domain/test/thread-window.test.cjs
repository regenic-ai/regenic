const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { assertThreadWindowRequest, threadReadEpoch } = require("../dist/thread-window");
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
