const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { runItemsFromHandle, unseenRunItems } = require("../dist/run-item");

describe("run items", () => {
  it("keeps a changed transcript and skips a repeated one", () => {
    const first = runItemsFromHandle({
      transcript: { kind: "assistant", text: " 先看一眼 ", activity: "working" },
    });
    assert.equal(first.length, 1);
    assert.equal(first[0].kind, "transcript");
    assert.equal(first[0].body.text, "先看一眼");
    const again = unseenRunItems({ transcript: first[0].body }, first);
    assert.equal(again.length, 0);
    const next = runItemsFromHandle({
      transcript: { kind: "assistant", text: "看完了", activity: "working" },
    });
    assert.equal(unseenRunItems({ transcript: first[0].body }, next).length, 1);
  });

  it("stores a prompt snapshot, an incremental update, and a result summary", () => {
    const snapshot = runItemsFromHandle({ prompts: [] });
    assert.deepEqual(snapshot, [{ kind: "prompt", body: { mode: "snapshot", prompts: [] } }]);
    const update = runItemsFromHandle({
      prompt_updates: [{
        prompt_id: "p1",
        presentation: "choice",
        questions: [{ id: "q", prompt: "继续吗？" }],
      }],
    });
    assert.equal(update[0].body.mode, "update");
    assert.equal(update[0].body.prompts[0].prompt_id, "p1");
    const omitted = runItemsFromHandle({});
    assert.equal(omitted.length, 0);
    const result = runItemsFromHandle({
      result: { summary: " 合计 200 ", evidence_event_ids: ["e1"], content: [{ type: "text", text: "skip" }] },
    });
    assert.deepEqual(result, [{
      kind: "result",
      body: { summary: "合计 200", evidence_event_ids: ["e1"] },
    }]);
  });
});
