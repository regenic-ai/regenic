const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const {
  finishWithin,
  workCancelMs,
  workStallDecision,
  workIdleStallMs,
  workToolStallMs,
} = require("../dist/work-progress");

describe("work progress watchdog", () => {
  const now = Date.parse("2026-12-25T09:45:00.000Z");

  it("does not stall when the executor reports no progress", () => {
    assert.deepEqual(workStallDecision({ now }), { stalled: false });
  });

  it("stalls immediately when the owner process is gone", () => {
    const decision = workStallDecision({
      now,
      progress: { owner_alive: false, last_progress_at: "2026-12-25T09:44:50.000Z" },
    });
    assert.equal(decision.stalled, true);
    assert.match(decision.reason, /执行进程已退出/);
  });

  it("stalls a tool that stays open past the tool window", () => {
    const decision = workStallDecision({
      now,
      progress: {
        current_tool: "search_conversations",
        tool_started_at: "2026-12-25T09:39:00.000Z",
        last_progress_at: "2026-12-25T09:39:00.000Z",
      },
    });
    assert.equal(decision.stalled, true);
    assert.match(decision.reason, /search_conversations/);
  });

  it("does not stall a tool that is still inside the tool window", () => {
    const decision = workStallDecision({
      now,
      progress: {
        current_tool: "search_conversations",
        tool_started_at: "2026-12-25T09:42:00.000Z",
        last_progress_at: "2026-12-25T09:42:00.000Z",
      },
    });
    assert.equal(decision.stalled, false);
  });

  it("stalls an idle run with no tool and no recent event", () => {
    const decision = workStallDecision({
      now,
      progress: { last_progress_at: "2026-12-25T09:40:00.000Z" },
    });
    assert.equal(decision.stalled, true);
    assert.match(decision.reason, /没有新进展/);
  });

  it("reads stall windows from env with a 30s floor", () => {
    assert.equal(workIdleStallMs({}), 3 * 60 * 1000);
    assert.equal(workToolStallMs({ REGENIC_WORK_TOOL_STALL_MS: "1000" }), 5 * 60 * 1000);
    assert.equal(workIdleStallMs({ REGENIC_WORK_IDLE_STALL_MS: "120000" }), 120000);
  });

  it("stops waiting when cancel does not return", async () => {
    assert.equal(workCancelMs({}), 8000);
    assert.equal(workCancelMs({ REGENIC_WORK_CANCEL_MS: "50" }), 8000);
    assert.equal(workCancelMs({ REGENIC_WORK_CANCEL_MS: "500" }), 500);
    const hung = finishWithin(new Promise(() => {}), 30);
    const outcome = await hung;
    assert.equal(outcome.done, false);
    const finished = await finishWithin(Promise.resolve("cancelled"), 30);
    assert.deepEqual(finished, { done: true, value: "cancelled" });
  });
});
