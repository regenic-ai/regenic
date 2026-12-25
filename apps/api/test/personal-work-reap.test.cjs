const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const {
  answerFromBoundTurn,
  answerFromInboxEnd,
  handleFromInboxEnd,
  isStaleWork,
  boundPromptLocated,
  mergeRunCheckpoint,
  observationForBoundPrompt,
  promptRequestIdOf,
  resolveBoundPrompt,
  scanInboxTurns,
  shouldForceReap,
  withPromptRequestId,
  workAgeMs,
  workReapStaleMs,
} = require("../dist/personal-work-reap");

describe("work reap helpers", () => {
  it("treats work older than the stale window as stale", () => {
    const now = Date.parse("2026-09-04T05:00:00.000Z");
    assert.equal(workAgeMs("2026-09-04T04:56:00.000Z", now), 4 * 60 * 1000);
    assert.equal(isStaleWork("2026-09-04T04:57:30.000Z", now, 3 * 60 * 1000), false);
    assert.equal(isStaleWork("2026-09-04T04:56:00.000Z", now, 3 * 60 * 1000), true);
  });

  it("reads the stale window from env with a 30s floor", () => {
    assert.equal(workReapStaleMs({}), 3 * 60 * 1000);
    assert.equal(workReapStaleMs({ REGENIC_WORK_REAP_STALE_MS: "120000" }), 120000);
    assert.equal(workReapStaleMs({ REGENIC_WORK_REAP_STALE_MS: "1000" }), 3 * 60 * 1000);
  });

  it("reaps from any ended thread_status even if live is still working", () => {
    const scan = scanInboxTurns([
      { status: true, turn: { state: "open" }, activity: "working" },
      { status: true, turn: { state: "ended", ok: true, reason: "completed" }, text: "SEND_AND_CLOSE" },
      { status: false, text: "done" },
    ]);
    assert.equal(scan.liveTurn, "open");
    assert.equal(scan.liveActivity, "working");
    assert.equal(scan.inboxEnded, true);
    assert.equal(scan.endedSummary, "SEND_AND_CLOSE");
    assert.equal(shouldForceReap({ handleStatus: "running", inboxEnded: true }), true);
    assert.equal(shouldForceReap({ handleStatus: "waiting_human", inboxEnded: true }), false);
    assert.equal(shouldForceReap({ handleStatus: "running", inboxEnded: false }), false);
  });

  it("does not force-complete a request-bound run from a session end", () => {
    assert.equal(shouldForceReap({ handleStatus: "running", inboxEnded: true, requestBound: true }), false);
    assert.equal(shouldForceReap({ handleStatus: "running", inboxEnded: true }), true);
  });

  it("uses the assistant line beside an empty turn/end", () => {
    const scan = scanInboxTurns([
      { status: true, turn: { state: "open" }, activity: "working", text: "Still working." },
      { status: true, turn: { state: "ended", ok: true, reason: "completed" }, text: "" },
      { status: false, assistant: true, text: "SAY\n最近两天合了 19 个 PR" },
      { status: false, text: "看下最近regenic做了哪些事" },
    ]);
    assert.equal(scan.liveTurn, "open");
    assert.equal(scan.inboxEnded, true);
    assert.equal(scan.endedSummary, "SAY\n最近两天合了 19 个 PR");
    const handle = handleFromInboxEnd(
      { id: "run-1", agent_thread_id: "dsh:session:abc" },
      scan,
      { kind: "system", activity: "working", turn: { state: "open" } },
    );
    assert.equal(handle.status, "completed");
    assert.equal(handle.result?.summary, "SAY\n最近两天合了 19 个 PR");
  });

  it("leaves a later assistant line on the next turn", () => {
    const scan = scanInboxTurns([
      { status: false, assistant: true, text: "SAY\n更完整的回答" },
      { status: true, turn: { state: "open" }, activity: "working", text: "Still working." },
      { status: true, turn: { state: "ended", ok: true, reason: "completed" }, text: "" },
      { status: false, assistant: true, text: "SAY\n最近两天合了 19 个 PR" },
    ]);
    assert.equal(scan.endedSummary, "SAY\n最近两天合了 19 个 PR");
  });

  it("leaves a heartbeating run open when the turn/end has no answer", () => {
    const scan = scanInboxTurns([
      { status: true, turn: { state: "open" }, activity: "working", text: "Still working." },
      { status: true, turn: { state: "ended", ok: true }, text: "" },
    ]);
    assert.equal(scan.inboxEnded, true);
    assert.equal(answerFromInboxEnd(
      { id: "run-1", agent_thread_id: "dsh:session:abc" },
      scan,
      { kind: "system", activity: "working", turn: { state: "open" } },
    ), undefined);
  });

  it("does not treat the user prompt as the reap summary", () => {
    const scan = scanInboxTurns([
      { status: true, turn: { state: "ended", ok: true }, text: "" },
      { status: true, turn: { state: "open" }, activity: "working", text: "Still working." },
      { status: false, text: "看下最近regenic做了哪些事" },
    ]);
    assert.equal(scan.endedSummary, undefined);
  });

  it("uses the end reason when a failed turn only has the user prompt", () => {
    const handle = handleFromInboxEnd(
      { id: "run-1", agent_thread_id: "cursor:agent-1" },
      {
        inboxEnded: true,
        endedOk: false,
        endedReason: "the stall detector cut the stream: no activity for 90000 ms",
      },
      { kind: "user", text: "帮我跟进下研发群", turn: { state: "ended", ok: false } },
    );
    assert.equal(handle.status, "failed");
    assert.equal(handle.result?.summary, "the stall detector cut the stream: no activity for 90000 ms");
    assert.equal(handle.result?.reason, "the stall detector cut the stream: no activity for 90000 ms");
  });

  it("builds a completed handle from the ended inbox row", () => {
    const handle = handleFromInboxEnd(
      { id: "run-1", agent_thread_id: "dsh:session:abc" },
      {
        liveTurn: "open",
        liveActivity: "working",
        inboxEnded: true,
        endedOk: true,
        endedReason: "completed",
        endedSummary: "APPROVED",
      },
    );
    assert.equal(handle.status, "completed");
    assert.equal(handle.result?.summary, "APPROVED");
    assert.equal(handle.agent_thread_id, "dsh:session:abc");
  });

  it("keeps a prompt request id when a later checkpoint is merged", () => {
    const saved = withPromptRequestId({ usage_baseline: { output_tokens: 1 } }, "prompt-a");
    const merged = mergeRunCheckpoint(saved, { usage_baseline: { output_tokens: 4 } });
    assert.equal(promptRequestIdOf(merged), "prompt-a");
    assert.equal(merged.usage_baseline.output_tokens, 4);
    const overwritten = mergeRunCheckpoint(saved, {
      usage_baseline: { output_tokens: 4 },
      prompt_request_id: "executor-b",
    });
    assert.equal(promptRequestIdOf(overwritten), "prompt-a");
    const planted = mergeRunCheckpoint(undefined, {
      usage_baseline: { output_tokens: 2 },
      prompt_request_id: "executor-b",
    });
    assert.equal(promptRequestIdOf(planted), undefined);
    assert.equal(planted.usage_baseline.output_tokens, 2);
    const kept = withPromptRequestId({ usage_baseline: { output_tokens: 1 }, note: "old" }, "prompt-a");
    const replaced = mergeRunCheckpoint(kept, { usage_baseline: { output_tokens: 4 } });
    assert.equal(promptRequestIdOf(replaced), "prompt-a");
    assert.equal(replaced.usage_baseline.output_tokens, 4);
    assert.equal(replaced.note, undefined);
    assert.equal(mergeRunCheckpoint(kept, { prompt_request_id: "executor-b" }), undefined);
    assert.equal(mergeRunCheckpoint(undefined, { prompt_request_id: "executor-b" }), undefined);
    const pending = {
      usage_baseline: { output_tokens: 1 },
      prompt_request_id: "prompt-b",
      effective_prompt_request_id: "prompt-a",
    };
    const keptEffective = mergeRunCheckpoint(pending, {
      usage_baseline: { output_tokens: 4 },
      prompt_request_id: "executor-b",
      effective_prompt_request_id: "executor-a",
    });
    assert.equal(keptEffective.prompt_request_id, "prompt-b");
    assert.equal(keptEffective.effective_prompt_request_id, "prompt-a");
  });

  it("binds only the turn that contains the prompt and ignores a heartbeat", () => {
    const rows = [
      { status: true, synthetic: true, turn: { state: "open", synthetic: true }, activity: "working", text: "Still working." },
      { status: false, assistant: true, text: "下一轮的回答" },
      { status: true, turnIndex: 2, turn: { state: "open", index: 2 }, activity: "working" },
      { status: false, requestId: "prompt-b", text: "下一轮" },
      { status: true, turnIndex: 1, turn: { state: "ended", index: 1, ok: true, reason: "completed" } },
      { status: false, assistant: true, text: "这一轮的回答" },
      { status: false, requestId: "prompt-a", text: "这一轮" },
      { status: true, turnIndex: 1, turn: { state: "open", index: 1 }, activity: "working" },
    ];
    const bound = resolveBoundPrompt(rows, "prompt-a");
    assert.equal(bound.ended, true);
    assert.equal(bound.summary, "这一轮的回答");
    assert.equal(resolveBoundPrompt(rows, "prompt-b").ended, false);
    const scan = scanInboxTurns(rows, { promptRequestId: "prompt-a" });
    assert.equal(answerFromBoundTurn({ id: "run-1", agent_thread_id: "dsh:sess" }, scan), undefined);
  });

  it("does not attribute a turn that holds two prompts or a late line", () => {
    const shared = [
      { status: true, turnIndex: 1, turn: { state: "ended", index: 1, ok: true, reason: "completed" } },
      { status: false, assistant: true, text: "混在一起" },
      { status: false, requestId: "prompt-b", text: "另一个" },
      { status: false, requestId: "prompt-a", text: "这个" },
      { status: true, turnIndex: 1, turn: { state: "open", index: 1 } },
    ];
    assert.equal(resolveBoundPrompt(shared, "prompt-a").ended, false);
    assert.equal(resolveBoundPrompt(shared, "prompt-b").ended, false);
    const late = [
      { status: false, assistant: true, text: "结束后才到" },
      { status: true, turnIndex: 1, turn: { state: "ended", index: 1, ok: true, reason: "completed" } },
      { status: false, assistant: true, text: "轮内回答" },
      { status: false, requestId: "prompt-a", text: "这个" },
      { status: true, turnIndex: 1, turn: { state: "open", index: 1 } },
    ];
    const lateBound = resolveBoundPrompt(late, "prompt-a");
    assert.equal(lateBound.ended, true);
    assert.equal(lateBound.summary, "轮内回答");
  });

  it("attributes a later line only when it carries the ended turn number", () => {
    const rows = [
      { status: false, assistant: true, text: "SAY\n补回的回答", turnIndex: 1, turn: { state: "ended", index: 1 } },
      { status: true, turnIndex: 1, turn: { state: "ended", index: 1, ok: true, reason: "completed" } },
      { status: false, requestId: "prompt-a", text: "这个" },
      { status: true, turnIndex: 1, turn: { state: "open", index: 1 } },
    ];
    const bound = resolveBoundPrompt(rows, "prompt-a");
    assert.equal(bound.ended, true);
    assert.equal(bound.unresolved, undefined);
    assert.equal(bound.summary, "SAY\n补回的回答");
  });

  it("records an empty bound turn without borrowing another line", () => {
    const rows = [
      { status: true, turnIndex: 3, turn: { state: "ended", index: 3, ok: true, reason: "completed" } },
      { status: false, requestId: "prompt-a", text: "继续" },
      { status: true, turnIndex: 3, turn: { state: "open", index: 3 } },
      { status: false, assistant: true, text: "更早的回答" },
    ];
    const scan = scanInboxTurns(rows, { promptRequestId: "prompt-a" });
    assert.equal(scan.boundEnded, false);
    assert.equal(scan.boundUnresolved, true);
    assert.equal(answerFromBoundTurn({ id: "run-1", external_run_id: "dsh:sess" }, scan), undefined);
  });

  it("binds a queued prompt to the next turn, not the one that already ended", () => {
    const rows = [
      { status: true, turnIndex: 2, turn: { state: "ended", index: 2, ok: true, reason: "completed" } },
      { status: false, assistant: true, text: "回答 B" },
      { status: true, turnIndex: 2, turn: { state: "open", index: 2 } },
      { status: false, requestId: "prompt-b", text: "排队的 B" },
      { status: true, turnIndex: 1, turn: { state: "ended", index: 1, ok: true, reason: "completed" } },
      { status: false, assistant: true, text: "回答 A" },
      { status: false, requestId: "prompt-a", text: "A" },
      { status: true, turnIndex: 1, turn: { state: "open", index: 1 } },
    ];
    const first = resolveBoundPrompt(rows, "prompt-a");
    assert.equal(first.ended, true);
    assert.equal(first.summary, "回答 A");
    const queued = resolveBoundPrompt(rows, "prompt-b");
    assert.equal(queued.ended, true);
    assert.equal(queued.summary, "回答 B");
  });

  it("attributes neither prompt when two are queued ahead of one turn", () => {
    const rows = [
      { status: true, turnIndex: 2, turn: { state: "ended", index: 2, ok: true, reason: "completed" } },
      { status: false, assistant: true, text: "一个回答" },
      { status: true, turnIndex: 2, turn: { state: "open", index: 2 } },
      { status: false, requestId: "prompt-c", text: "C" },
      { status: false, requestId: "prompt-b", text: "B" },
      { status: true, turnIndex: 1, turn: { state: "ended", index: 1, ok: true, reason: "completed" } },
    ];
    assert.equal(resolveBoundPrompt(rows, "prompt-b").ended, false);
    assert.equal(resolveBoundPrompt(rows, "prompt-c").ended, false);
  });

  it("keeps a request-bound run running when the log has no prompt identity", () => {
    const handle = {
      external_run_id: "dsh:sess",
      agent_thread_id: "dsh:sess",
      status: "completed",
      result: { summary: "旧会话结束" },
    };
    const scan = scanInboxTurns([
      { status: true, turn: { state: "ended", ok: true, reason: "completed" }, text: "旧会话结束" },
      { status: false, assistant: true, text: "旧会话结束" },
    ], { promptRequestId: "prompt-a" });
    const next = observationForBoundPrompt(
      { id: "run-1", external_run_id: "dsh:sess", agent_thread_id: "dsh:sess" },
      handle,
      scan,
    );
    assert.equal(next.status, "running");
    assert.equal(next.result, undefined);
  });

  it("does not treat a page that starts at turn/start as the whole queue", () => {
    const partial = [
      { status: true, turnIndex: 2, turn: { state: "ended", index: 2, ok: true, reason: "completed" } },
      { status: false, assistant: true, text: "共同回答" },
      { status: false, requestId: "prompt-b", text: "B" },
      { status: true, turnIndex: 2, turn: { state: "open", index: 2 } },
    ];
    assert.equal(boundPromptLocated(partial, "prompt-b"), false);
    assert.equal(resolveBoundPrompt(partial, "prompt-b").ended, true);
    const full = [
      ...partial,
      { status: false, requestId: "prompt-a", text: "A" },
      { status: true, turnIndex: 1, turn: { state: "ended", index: 1, ok: true, reason: "completed" } },
    ];
    assert.equal(boundPromptLocated(full, "prompt-b"), true);
    assert.equal(resolveBoundPrompt(full, "prompt-b").ended, false);
    assert.equal(resolveBoundPrompt(full, "prompt-a").ended, false);
  });

  it("keeps an ended turn open until a later poll brings its own answer", () => {
    const ended = [
      { status: true, turnIndex: 1, turn: { state: "ended", index: 1, ok: true, reason: "completed" } },
      { status: false, requestId: "prompt-a", text: "这个" },
      { status: true, turnIndex: 1, turn: { state: "open", index: 1 } },
    ];
    const first = scanInboxTurns(ended, { promptRequestId: "prompt-a" });
    assert.equal(first.boundEnded, false);
    assert.equal(first.boundUnresolved, true);
    const run = { id: "run-1", external_run_id: "dsh:sess", agent_thread_id: "dsh:sess" };
    const waiting = observationForBoundPrompt(run, {
      external_run_id: "dsh:sess",
      status: "completed",
      result: { summary: "旧回答" },
    }, first);
    assert.equal(waiting.status, "running");
    assert.equal(waiting.result, undefined);
    const arrived = [
      { status: false, assistant: true, turnIndex: 1, text: "结束后的回答" },
      { status: false, assistant: true, text: "没有回合号" },
      ...ended,
    ];
    const second = scanInboxTurns(arrived, { promptRequestId: "prompt-a" });
    assert.equal(second.boundEnded, true);
    assert.equal(second.boundSummary, "结束后的回答");
    const done = observationForBoundPrompt(run, {
      external_run_id: "dsh:sess",
      status: "completed",
      result: { summary: "结束后的回答" },
    }, second);
    assert.equal(done.status, "running");
    assert.equal(done.result, undefined);
  });
});
