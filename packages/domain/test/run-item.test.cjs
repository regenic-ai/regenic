const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { dropCitedEvidence, heldSourceBody, readHeldSource, runItemsFromHandle, unseenRunItems } = require("../dist/run-item");
const { applyHeldSource } = require("../dist/work-policy");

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

  it("drops a result that cites an event this run already cited", () => {
    const cited = new Set(["evt-1"]);
    const planned = [
      { kind: "result", body: { evidence_event_ids: ["evt-1"] } },
      { kind: "result", body: { evidence_event_ids: ["evt-2"] } },
      { kind: "result", body: { evidence_scan: { after_id: "evt-9" } } },
      { kind: "transcript", body: { text: "进度" } },
    ];
    const final = { kind: "result", body: { summary: "answer", evidence_event_ids: ["evt-1"] } };
    assert.deepEqual(dropCitedEvidence([final], cited), [final]);
    assert.deepEqual(dropCitedEvidence(planned, cited).map((item) => item.body), [
      { evidence_event_ids: ["evt-2"] },
      { evidence_scan: { after_id: "evt-9" } },
      { text: "进度" },
    ]);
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
    const failed = runItemsFromHandle({
      result: { summary: "provider down", kind: "error", reason: "provider down" },
    });
    assert.deepEqual(failed, []);
    const quiet = runItemsFromHandle({ result: { summary: "QUIET", kind: "quiet" } });
    assert.deepEqual(quiet, []);
  });

  it("marks only a claimed finish as an unproven source", () => {
    const held = heldSourceBody("dsh:sess", "completed");
    assert.deepEqual(readHeldSource(held), { threadId: "dsh:sess", claimedStatus: "completed" });
    assert.equal(readHeldSource({ thread_id: "dsh:sess", output: "unresolved" }), undefined);
    const face = { id: "work", status: "running", version: 1 };
    assert.equal(applyHeldSource(face, held, "done").output_state, undefined);
    assert.equal(applyHeldSource(face, held, "running").output_state, "unresolved");
    assert.equal(applyHeldSource(face, held, "running").source_thread_id, "dsh:sess");
  });
});
