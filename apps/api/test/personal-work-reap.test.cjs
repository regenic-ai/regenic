const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const {
  answerFromInboxEnd,
  handleFromInboxEnd,
  isStaleWork,
  scanInboxTurns,
  shouldForceReap,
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

  it("does not force-complete a DSH run using an unbound session end", () => {
    assert.equal(shouldForceReap({ handleStatus: "running", inboxEnded: true, sysoutId: "dsh:session-1" }), false);
    assert.equal(shouldForceReap({ handleStatus: "running", inboxEnded: true, sysoutId: "other:session-1" }), true);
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
});
