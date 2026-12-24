const assert = require("node:assert/strict");
const { existsSync } = require("node:fs");
const { join } = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { describe, it } = require("node:test");
const { SqliteAuthorityStore } = require("@regenic/authority-store/sqlite");
const {
  parseScheduleCursor,
  applyScheduleDeliveries,
} = require("../dist/schedule-deliveries");
const { PERSONAL_API_KEY, createRoot, seedLegacyWorkIdentity, startDshWebStub, startPersonalApi } = require("./personal-api-harness.cjs");

function agentDist() {
  const root = process.env.REGENIC_AGENT_REPO || join(__dirname, "../../../../regenic-agent");
  const dist = join(root, "dist");
  return existsSync(join(dist, "kernel.js")) ? dist : null;
}

function run(index, patch = {}) {
  const stamp = `2026-12-21T09:00:${String(index).padStart(2, "0")}.000Z`;
  return {
    id: `run-${index}`,
    work_item_id: `item-${index}`,
    recipe_id: "daily",
    status: "completed",
    trigger_kind: "pull",
    result: { summary: `报告 ${index}` },
    updated_at: stamp,
    executor_config: {
      report_to: { app_id: "regenic.agent", session_id: "assistant-a", request_id: "req-daily" },
    },
    ...patch,
  };
}

function item(index, threadId = "dsh:group-b") {
  return { id: `item-${index}`, thread_id: threadId };
}

function reports(...bindings) {
  return (bindings.length > 0 ? bindings : [["daily", "assistant-a"]]).map(([id, sessionId]) => ({
    id,
    report_to: { app_id: "regenic.agent", session_id: sessionId, request_id: `req-${id}` },
  }));
}

function page(input, log = []) {
  return applyScheduleDeliveries({ recipes: reports(), log, limit: 20, ...input });
}

describe("schedule deliveries", () => {
  it("pages one task's occurrences without repeating them", () => {
    const runs = Array.from({ length: 25 }, (_, index) => run(index));
    const items = runs.map((_, index) => item(index));
    const first = page({ runs, items });
    assert.equal(first.deliveries.length, 20);
    assert.equal(first.deliveries[0].run_id, "run-0");
    assert.equal(first.deliveries[0].destination_id, "assistant-a");
    assert.equal(first.deliveries[0].key, "daily/item-0");
    assert.equal(first.deliveries[0].seq, 1);
    assert.deepEqual(first.deliveries.map((row) => row.seq), Array.from({ length: 20 }, (_, index) => index + 1));
    assert.equal(first.cursor, "20");
    const second = page({ runs, items, after: first.cursor }, first.log);
    assert.deepEqual(second.deliveries.map((row) => row.run_id), ["run-20", "run-21", "run-22", "run-23", "run-24"]);
    const again = page({ runs, items, after: second.cursor }, second.log);
    assert.deepEqual(again.deliveries, []);
    assert.equal(again.cursor, null);
    const ids = [...first.deliveries, ...second.deliveries].map((row) => row.run_id);
    assert.equal(new Set(ids).size, 25);
  });

  it("returns both triggers to the assistant that created the task", () => {
    const morning = run(1, { result: { summary: "今日调研" } });
    const evening = run(2, { result: { summary: "明日安排" } });
    const other = run(3, {
      recipe_id: "weekly",
      result: { summary: "另一份" },
      executor_config: {
        report_to: { app_id: "regenic.agent", session_id: "assistant-c", request_id: "req-weekly" },
      },
    });
    const items = [item(1), item(2), item(3)];
    const recipes = reports(["daily", "assistant-a"], ["weekly", "assistant-c"]);
    const opened = page({
      runs: [evening, morning, other, run(4, { status: "running", result: { summary: "还在写" } })],
      items,
      recipes,
    });
    assert.deepEqual(opened.deliveries.map((row) => [row.destination_id, row.key]), [
      ["assistant-a", "daily/item-1"],
      ["assistant-a", "daily/item-2"],
      ["assistant-c", "weekly/item-3"],
    ]);
    assert.equal(opened.deliveries.some((row) => row.destination_id === "dsh:group-b" || row.body === "还在写"), false);

    const moved = reports(["daily", "assistant-z"], ["weekly", "assistant-c"]);
    const cancelled = run(2, { status: "cancelled", updated_at: "2026-12-21T09:00:30.000Z", result: { summary: "明日安排" } });
    const next = page({
      runs: [morning, evening, cancelled],
      items,
      recipes: moved,
      after: opened.cursor,
    }, opened.log);
    assert.equal(next.deliveries.length, 1);
    assert.equal(next.deliveries[0].key, "daily/item-2");
    assert.equal(next.deliveries[0].destination_id, "assistant-a");
    assert.equal(next.deliveries[0].disposition, "cancelled");
    assert.equal(next.deliveries[0].body, null);
  });

  it("publishes a failed attempt once and still delivers the later answer", () => {
    const failed = run(1, { status: "failed", result: { summary: "执行器错误", kind: "error", reason: "failed" } });
    const first = page({ runs: [failed], items: [item(1)] });
    assert.deepEqual(first.deliveries.map((row) => [row.key, row.disposition, row.body, row.result_kind]), [
      ["daily/item-1/run-1", "failed", "failed", "error"],
    ]);
    const replay = page({ runs: [failed], items: [item(1)], after: first.cursor }, first.log);
    assert.deepEqual(replay.deliveries, []);
    const retried = run(1, {
      id: "run-1b",
      status: "completed",
      result: { summary: "补上的报告" },
      updated_at: "2026-12-21T09:00:05.000Z",
    });
    const second = page({ runs: [failed, retried], items: [item(1)], after: first.cursor }, first.log);
    assert.deepEqual(second.deliveries.map((row) => [row.key, row.disposition, row.body]), [
      ["daily/item-1", "notify", "补上的报告"],
    ]);
  });

  it("keeps an empty result off the feed and marks a truncated answer", () => {
    const empty = run(1, { result: { summary: "这一轮没有新的回答", kind: "empty" } });
    const quiet = run(2, { result: { summary: "QUIET", kind: "quiet" } });
    const cut = run(3, { result: { summary: "半句", kind: "truncated", reason: "max-tokens" } });
    const first = page({ runs: [empty, quiet, cut], items: [item(1), item(2), item(3)] });
    assert.deepEqual(first.deliveries.map((row) => [row.run_id, row.disposition, row.body, row.result_kind]), [
      ["run-2", "quiet", null, "quiet"],
      ["run-3", "notify", "半句", "truncated"],
    ]);
  });

  it("lets a later answer follow an empty summary, and keeps an explicit quiet", () => {
    const empty = run(1, { result: { summary: "   " } });
    const quiet = run(2, { result: { summary: "QUIET", kind: "quiet" } });
    const raw = "SAY\n可见回答\n  NOTE\n内部备注";
    const first = page({
      runs: [empty, quiet, run(3, { result: { summary: raw } })],
      items: [item(1), item(2), item(3)],
    });
    assert.deepEqual(first.deliveries.map((row) => [row.run_id, row.disposition, row.body]), [
      ["run-2", "quiet", null],
      ["run-3", "notify", raw],
    ]);
    const filled = run(1, { result: { summary: "补上的报告" }, updated_at: "2026-12-21T09:00:08.000Z" });
    const replay = run(2, { result: { summary: "SAY\n迟到的报告" }, updated_at: "2026-12-21T09:00:09.000Z" });
    const second = page({ runs: [filled, replay], items: [item(1), item(2)], after: first.cursor }, first.log);
    assert.deepEqual(second.deliveries.map((row) => [row.run_id, row.body]), [
      ["run-1", "补上的报告"],
    ]);
  });

  it("reads a same-millisecond row that was committed after the cursor", () => {
    const stamp = "2026-12-21T09:00:01.000Z";
    const laterId = run(1, { id: "run-z", updated_at: stamp });
    const first = page({ runs: [laterId], items: [item(1)] });
    assert.equal(first.cursor, "1");
    const earlierId = run(2, { id: "run-a", updated_at: stamp });
    const second = page({ runs: [laterId, earlierId], items: [item(1), item(2)], after: first.cursor }, first.log);
    assert.deepEqual(second.deliveries.map((row) => row.run_id), ["run-a"]);
  });

  it("merges one decision per trigger and does not grow on the same history", () => {
    const first = run(1, { result: { summary: "第一份" }, updated_at: "2026-12-21T09:00:01.000Z" });
    const second = run(1, {
      id: "run-1b",
      result: { summary: "第二份" },
      updated_at: "2026-12-21T09:00:02.000Z",
    });
    const quiet = run(2, { result: { summary: "QUIET", kind: "quiet" }, updated_at: "2026-12-21T09:00:03.000Z" });
    const cancelled = run(2, {
      id: "run-2b",
      status: "cancelled",
      updated_at: "2026-12-21T09:00:04.000Z",
    });
    let state = page({
      runs: [first, second, quiet, cancelled],
      items: [item(1), item(2)],
    });
    assert.deepEqual(state.deliveries.map((row) => [row.key, row.disposition, row.body]), [
      ["daily/item-1", "notify", "第二份"],
      ["daily/item-2", "cancelled", null],
    ]);
    const size = state.log.length;
    const replay = page({
      runs: [first, second, quiet, cancelled],
      items: [item(1), item(2)],
      after: state.cursor,
    }, state.log);
    const twice = page({
      runs: [first, second, quiet, cancelled],
      items: [item(1), item(2)],
      after: state.cursor,
    }, replay.log);
    assert.equal(twice.log.length, size);
    assert.deepEqual(twice.deliveries, []);
  });

  it("publishes a sealed empty summary from a linked message, not from progress", () => {
    const sealed = run(1, { result: { summary: "" } });
    const progress = { run_id: "run-1", kind: "activity", purpose: "progress", text: "正在检索" };
    const hidden = page({ runs: [sealed], items: [item(1)], evidence: [progress] });
    assert.deepEqual(hidden.deliveries, []);
    const message = { run_id: "run-1", kind: "assistant", purpose: "message", text: "补上的报告" };
    const opened = page({
      runs: [sealed],
      items: [item(1)],
      evidence: [progress, message],
    }, hidden.log);
    assert.deepEqual(opened.deliveries.map((row) => [row.disposition, row.body]), [
      ["notify", "补上的报告"],
    ]);
    assert.equal(sealed.result.summary, "");
    const again = page({
      runs: [sealed],
      items: [item(1)],
      evidence: [progress, message],
      after: opened.cursor,
    }, opened.log);
    assert.equal(again.log.length, opened.log.length);
    assert.deepEqual(again.deliveries, []);
  });

  it("keeps an attempt without a receipt unpublished after the task gains one", () => {
    const early = run(1, { executor_config: { report_to: null }, result: { summary: "旧报告" } });
    const hidden = page({ runs: [early], items: [item(1)] });
    assert.deepEqual(hidden.deliveries, []);
    const later = run(2, { result: { summary: "后来的报告" } });
    const opened = page({ runs: [early, later], items: [item(1), item(2)] }, hidden.log);
    assert.deepEqual(opened.deliveries.map((row) => [row.run_id, row.destination_id, row.body]), [
      ["run-2", "assistant-a", "后来的报告"],
    ]);
  });

  it("uses the receipt frozen on the attempt when the task target changes", () => {
    const frozen = run(1, {
      executor_config: {
        report_to: { app_id: "regenic.agent", session_id: "assistant-a", request_id: "req" },
      },
    });
    const opened = page({
      runs: [frozen],
      items: [item(1, "dsh:group-b")],
      recipes: reports(["daily", "assistant-z"]),
    });
    assert.equal(opened.deliveries.length, 1);
    assert.equal(opened.deliveries[0].destination_id, "assistant-a");
    assert.equal(opened.deliveries[0].request_id, "req");
  });

  it("leaves a historical run unpublished when it has no frozen receipt", () => {
    const opened = page({
      runs: [run(1, { executor_config: {} })],
      items: [item(1)],
      recipes: reports(),
    });
    assert.deepEqual(opened.deliveries, []);
  });

  it("publishes a note and a later answer as separate messages", () => {
    const sealed = run(1, { result: { summary: "" } });
    const note = {
      run_id: "run-1",
      kind: "assistant",
      purpose: "message",
      text: "NOTE\n内部备注",
      message_id: "m1",
      revision: 1,
    };
    const progress = {
      run_id: "run-1",
      kind: "activity",
      purpose: "progress",
      text: "正在检索",
      message_id: "p1",
      revision: 1,
    };
    const first = page({ runs: [sealed], items: [item(1)], evidence: [progress, note] });
    assert.deepEqual(first.deliveries.map((row) => [row.message_id, row.revision, row.body]), [
      ["m1", 1, "NOTE\n内部备注"],
    ]);
    const answer = {
      run_id: "run-1",
      kind: "assistant",
      purpose: "message",
      text: "SAY\n日报已完成",
      message_id: "m2",
      revision: 1,
    };
    const second = page({
      runs: [sealed],
      items: [item(1)],
      evidence: [progress, note, answer],
      after: first.cursor,
    }, first.log);
    assert.deepEqual(second.deliveries.map((row) => [row.message_id, row.body]), [
      ["m2", "SAY\n日报已完成"],
    ]);
    const revised = { ...answer, message_id: "m2", revision: 2, text: "SAY\n日报已修订" };
    const third = page({
      runs: [sealed],
      items: [item(1)],
      evidence: [note, answer, revised],
      after: second.cursor,
    }, second.log);
    assert.deepEqual(third.deliveries.map((row) => [row.message_id, row.revision, row.body]), [
      ["m2", 2, "SAY\n日报已修订"],
    ]);
    const stale = page({
      runs: [sealed],
      items: [item(1)],
      evidence: [note, answer],
      after: third.cursor,
    }, third.log);
    assert.deepEqual(stale.deliveries, []);
  });

  it("publishes a linked answer after a note summary without repeating it", () => {
    const noted = run(1, { result: { summary: "NOTE\n内部备注" } });
    const first = page({ runs: [noted], items: [item(1)] });
    assert.deepEqual(first.deliveries.map((row) => [row.body, row.scope, row.occurrence_id]), [
      ["NOTE\n内部备注", "message", "item-1"],
    ]);
    const answer = {
      run_id: "run-1",
      kind: "assistant",
      purpose: "message",
      text: "SAY\n日报已完成",
      message_id: "m2",
      revision: 1,
    };
    const second = page({
      runs: [noted],
      items: [item(1)],
      evidence: [answer],
      after: first.cursor,
    }, first.log);
    assert.deepEqual(second.deliveries.map((row) => [row.message_id, row.body, row.scope]), [
      ["m2", "SAY\n日报已完成", "message"],
    ]);
    const same = page({
      runs: [run(2, { result: { summary: "SAY\n日报已完成" } })],
      items: [item(2)],
      evidence: [{ ...answer, run_id: "run-2" }],
    });
    assert.equal(same.deliveries.length, 1);
    assert.equal(same.deliveries[0].message_id, "m2");
    const visible = page({ runs: [run(3, { result: { summary: "今日调研" } })], items: [item(3)] });
    const extra = page({
      runs: [run(3, { result: { summary: "今日调研" } })],
      items: [item(3)],
      evidence: [{
        run_id: "run-3",
        kind: "assistant",
        purpose: "message",
        text: "SAY\n补充安排",
        message_id: "m9",
        revision: 1,
      }],
      after: visible.cursor,
    }, visible.log);
    assert.deepEqual(extra.deliveries.map((row) => row.body), ["SAY\n补充安排"]);
    const replay = page({
      runs: [noted],
      items: [item(1)],
      evidence: [answer],
      after: second.cursor,
    }, second.log);
    assert.deepEqual(replay.deliveries, []);
  });

  it("uses one delivery when the summary and the linked answer arrive apart", async () => {
    const summary = "SAY\n日报已完成";
    const noted = run(1, { result: { summary } });
    const answer = {
      run_id: "run-1",
      kind: "assistant",
      purpose: "message",
      text: summary,
      message_id: "m1",
      revision: 1,
    };
    const listed = page({ runs: [noted], items: [item(1)] });
    assert.deepEqual(listed.deliveries.map((row) => [row.key, row.message_id, row.body]), [
      ["daily/item-1", null, summary],
    ]);
    const linked = page({
      runs: [noted],
      items: [item(1)],
      evidence: [answer],
      after: listed.cursor,
    }, listed.log);
    assert.deepEqual(linked.deliveries.map((row) => [row.key, row.message_id]), [
      ["daily/item-1", "m1"],
    ]);
    assert.equal(linked.deliveries.some((row) => row.key === "daily/item-1/m1"), false);
    const again = page({
      runs: [noted],
      items: [item(1)],
      evidence: [answer],
      after: linked.cursor,
    }, linked.log);
    assert.deepEqual(again.deliveries, []);

    const linkedFirst = page({ runs: [noted], items: [item(1)], evidence: [answer] });
    assert.deepEqual(linkedFirst.deliveries.map((row) => [row.key, row.message_id, row.body]), [
      ["daily/item-1", "m1", summary],
    ]);
    const listedLater = page({
      runs: [noted],
      items: [item(1)],
      after: linkedFirst.cursor,
    }, linkedFirst.log);
    assert.deepEqual(listedLater.deliveries, []);

    const root = await createRoot();
    const store = new SqliteAuthorityStore(join(root, "authority.db"));
    await store.appendScheduleDeliveryLog("local-owner", listed.log, "2026-12-21T09:00:00.000Z");
    store.close();
    const reopened = new SqliteAuthorityStore(join(root, "authority.db"));
    try {
      const saved = await reopened.listScheduleDeliveryFacts("local-owner");
      const afterRestart = page({
        runs: [noted],
        items: [item(1)],
        evidence: [answer],
        after: String(saved.at(-1).seq),
      }, saved);
      assert.equal(afterRestart.deliveries.every((row) => row.key === "daily/item-1"), true);
      assert.equal(afterRestart.log.some((row) => row.key === "daily/item-1/m1"), false);
      const repeated = page({
        runs: [noted],
        items: [item(1)],
        evidence: [answer],
        after: String(afterRestart.log.at(-1).seq),
      }, afterRestart.log);
      assert.deepEqual(repeated.deliveries, []);
    } finally {
      reopened.close();
    }

    const twins = page({
      runs: [run(2, { result: { summary: "" } })],
      items: [item(2)],
      evidence: [
        { run_id: "run-2", kind: "assistant", purpose: "message", text: summary, message_id: "a", revision: 1 },
        { run_id: "run-2", kind: "assistant", purpose: "message", text: summary, message_id: "b", revision: 1 },
      ],
    });
    assert.deepEqual(twins.deliveries.map((row) => row.key).sort(), ["daily/item-2/a", "daily/item-2/b"]);
  });

  it("keeps a retry on the receipt recorded by the first attempt", () => {
    const { receiptForAttempt, freezeReportConfig } = require("../dist/schedule-deliveries");
    const addressA = { app_id: "regenic.agent", session_id: "assistant-a", request_id: "req-a" };
    const addressB = { app_id: "regenic.agent", session_id: "assistant-b", request_id: "req-b" };
    const first = run(1, {
      id: "run-a",
      work_item_id: "item-9",
      created_at: "2026-12-21T09:00:01.000Z",
      result: { summary: "SAY\n日报已完成" },
      executor_config: { report_to: addressA },
    });
    const pending = page({ runs: [first], items: [{ id: "item-9" }] });
    assert.equal(pending.deliveries[0].destination_id, "assistant-a");
    const retry = run(1, {
      id: "run-b",
      work_item_id: "item-9",
      created_at: "2026-12-21T09:00:02.000Z",
      updated_at: "2026-12-21T09:00:02.000Z",
      status: "cancelled",
      executor_config: { report_to: addressB },
      result: { summary: "SAY\n日报已完成" },
    });
    const stopped = page({
      runs: [first, retry],
      items: [{ id: "item-9" }],
      after: pending.cursor,
    }, pending.log);
    assert.deepEqual(stopped.deliveries.map((row) => [row.destination_id, row.disposition, row.scope]), [
      ["assistant-a", "cancelled", "occurrence"],
    ]);
    const next = page({
      runs: [run(10, {
        executor_config: { report_to: addressB },
        result: { summary: "下一班" },
      })],
      items: [item(10)],
    });
    assert.equal(next.deliveries[0].destination_id, "assistant-b");
    const cleared = run(11, {
      id: "run-cleared",
      work_item_id: "item-11",
      created_at: "2026-12-21T09:00:01.000Z",
      executor_config: { report_to: null },
      result: { summary: "不该出现" },
    });
    const adopted = run(11, {
      id: "run-adopted",
      work_item_id: "item-11",
      created_at: "2026-12-21T09:00:02.000Z",
      updated_at: "2026-12-21T09:00:02.000Z",
      executor_config: { report_to: addressB },
      result: { summary: "不该出现" },
    });
    assert.deepEqual(page({ runs: [cleared, adopted], items: [{ id: "item-11" }] }).deliveries, []);
    assert.deepEqual(receiptForAttempt([], addressA), addressA);
    assert.deepEqual(receiptForAttempt([first], addressB), addressA);
    assert.equal(receiptForAttempt([cleared], addressB), undefined);
    assert.equal(freezeReportConfig({}, receiptForAttempt([first], addressB)).report_to.session_id, "assistant-a");
    assert.equal(freezeReportConfig({}, receiptForAttempt([cleared], addressB)).report_to, null);
    assert.equal(freezeReportConfig({}, receiptForAttempt([], null)).report_to, null);
  });

  it("keeps later revisions of one answer on the key where it was first saved", () => {
    const summary = "SAY\n旧内容";
    const noted = run(1, { result: { summary } });
    const v1 = {
      run_id: "run-1",
      kind: "assistant",
      purpose: "message",
      text: summary,
      message_id: "m1",
      revision: 1,
    };
    const first = page({ runs: [noted], items: [item(1)], evidence: [v1] });
    assert.deepEqual(first.deliveries.map((row) => [row.key, row.message_id, row.body]), [
      ["daily/item-1", "m1", summary],
    ]);
    const v2 = { ...v1, revision: 2, text: "SAY\n新内容" };
    const second = page({
      runs: [noted],
      items: [item(1)],
      evidence: [v2, v1],
      after: first.cursor,
    }, first.log);
    assert.deepEqual(second.deliveries.map((row) => [row.key, row.revision, row.body]), [
      ["daily/item-1", 2, "SAY\n新内容"],
    ]);
    assert.equal(second.log.some((row) => row.key === "daily/item-1/m1"), false);
    const hidden = page({
      runs: [noted],
      items: [item(1)],
      evidence: [{ ...v1, revision: 3, text: "NOTE\n已转内部" }, v1],
      after: second.cursor,
    }, second.log);
    assert.deepEqual(hidden.deliveries.map((row) => [row.key, row.revision, row.body]), [
      ["daily/item-1", 3, "NOTE\n已转内部"],
    ]);
    const stale = page({
      runs: [noted],
      items: [item(1)],
      evidence: [v1, v2],
      after: hidden.cursor,
    }, hidden.log);
    assert.deepEqual(stale.deliveries, []);
    const batched = page({
      runs: [run(2, { result: { summary } })],
      items: [item(2)],
      evidence: [
        { ...v2, run_id: "run-2" },
        { ...v1, run_id: "run-2" },
      ],
    });
    assert.deepEqual(batched.deliveries.map((row) => [row.key, row.revision, row.body]), [
      ["daily/item-2", 2, "SAY\n新内容"],
    ]);
  });

  it("keeps a trigger cancel after the merged answer is already revision 1", async () => {
    const summary = "SAY\n日报已完成";
    const noted = run(1, { result: { summary } });
    const answer = {
      run_id: "run-1",
      kind: "assistant",
      purpose: "message",
      text: summary,
      message_id: "m1",
      revision: 1,
    };
    const opened = page({ runs: [noted], items: [item(1)], evidence: [answer] });
    const root = await createRoot();
    const database = join(root, "authority.db");
    const store = new SqliteAuthorityStore(database);
    await store.appendScheduleDeliveryLog("local-owner", opened.log, "2026-12-21T09:00:00.000Z");
    const saved = await store.listScheduleDeliveryFacts("local-owner");
    const cancel = run(1, {
      id: "run-cancel",
      status: "cancelled",
      updated_at: "2026-12-21T09:00:02.000Z",
      result: { summary },
    });
    const stopped = page({
      runs: [noted, cancel],
      items: [item(1)],
      evidence: [answer],
      after: String(saved.at(-1).seq),
    }, saved);
    assert.deepEqual(stopped.deliveries.map((row) => [row.key, row.disposition, row.scope]), [
      ["daily/item-1", "cancelled", "occurrence"],
    ]);
    await store.appendScheduleDeliveryLog(
      "local-owner",
      stopped.log.slice(saved.length),
      "2026-12-21T09:01:00.000Z",
    );
    const quietAnswer = { ...answer, run_id: "run-2" };
    const quietOpened = page({
      runs: [run(2, { result: { summary } })],
      items: [item(2)],
      evidence: [quietAnswer],
    });
    const quietStopped = page({
      runs: [
        run(2, { result: { summary } }),
        run(2, { id: "run-2q", result: { summary: "QUIET", kind: "quiet" }, updated_at: "2026-12-21T09:00:04.000Z" }),
      ],
      items: [item(2)],
      evidence: [quietAnswer],
      after: quietOpened.cursor,
    }, quietOpened.log);
    assert.deepEqual(quietStopped.deliveries.map((row) => [row.disposition, row.scope]), [
      ["quiet", "occurrence"],
    ]);
    const next = page({ runs: [run(3, { result: { summary: "下一班" } })], items: [item(3)] });
    assert.equal(next.deliveries[0].disposition, "notify");
    assert.equal(next.deliveries[0].key, "daily/item-3");
    store.close();
    const reopened = new SqliteAuthorityStore(database);
    try {
      const rows = await reopened.listScheduleDeliveryFacts("local-owner");
      assert.equal(rows.some((row) => row.key === "daily/item-1" && row.disposition === "cancelled"), true);
      assert.equal(rows.some((row) => row.key === "daily/item-1" && row.message_id === "m1"), true);
    } finally {
      reopened.close();
    }
  });

  it("keeps a terminal decision whether the history is read at once or in pages", async () => {
    for (const kind of ["quiet", "cancelled"]) {
      const terminal = kind === "quiet"
        ? run(1, { result: { summary: "QUIET", kind: "quiet" }, updated_at: "2026-12-21T09:00:01.000Z" })
        : run(1, { status: "cancelled", result: { summary: "SAY\n日报已完成" }, updated_at: "2026-12-21T09:00:01.000Z" });
      const answer = run(1, {
        id: "run-1b",
        status: "completed",
        result: { summary: "SAY\n日报已完成" },
        updated_at: "2026-12-21T09:00:02.000Z",
      });
      const message = {
        run_id: "run-1b",
        kind: "assistant",
        purpose: "message",
        text: "SAY\n日报已完成",
        message_id: "m1",
        revision: 1,
      };
      const extra = { ...message, message_id: "m2", text: "SAY\n补充" };
      const once = page({ runs: [terminal, answer], items: [item(1)], evidence: [message, extra] });
      assert.deepEqual(once.deliveries.map((row) => row.disposition), [kind]);
      assert.equal(once.deliveries.some((row) => row.body), false);
      const again = page({
        runs: [terminal, answer],
        items: [item(1)],
        evidence: [message, extra],
        after: once.cursor,
      }, once.log);
      assert.deepEqual(again.deliveries, []);

      const saved = page({ runs: [terminal], items: [item(1)] });
      const later = page({
        runs: [terminal, answer],
        items: [item(1)],
        evidence: [message, extra],
        after: saved.cursor,
      }, saved.log);
      assert.deepEqual(later.deliveries, []);
      const root = await createRoot();
      const store = new SqliteAuthorityStore(join(root, "authority.db"));
      await store.appendScheduleDeliveryLog("local-owner", saved.log, "2026-12-21T09:00:00.000Z");
      store.close();
      const reopened = new SqliteAuthorityStore(join(root, "authority.db"));
      try {
        const facts = await reopened.listScheduleDeliveryFacts("local-owner");
        const resumed = page({
          runs: [terminal, answer],
          items: [item(1)],
          evidence: [message, extra],
          after: String(facts.at(-1).seq),
        }, facts);
        assert.deepEqual(resumed.deliveries, []);
      } finally {
        reopened.close();
      }
    }
    const next = page({
      runs: [run(2, {
        result: { summary: "下一班" },
        executor_config: { report_to: { app_id: "regenic.agent", session_id: "assistant-c", request_id: "req-c" } },
      })],
      items: [item(2)],
    });
    assert.equal(next.deliveries[0].disposition, "notify");
    assert.equal(next.deliveries[0].destination_id, "assistant-c");
    assert.equal(next.deliveries[0].body, "下一班");
  });

  it("marks a trigger quiet or cancel as an occurrence decision", () => {
    const quiet = page({ runs: [run(1, { result: { summary: "QUIET", kind: "quiet" } })], items: [item(1)] });
    const cancelled = page({
      runs: [run(2, { status: "cancelled", result: { summary: "今日调研" } })],
      items: [item(2)],
    });
    assert.equal(quiet.deliveries[0].scope, "occurrence");
    assert.equal(quiet.deliveries[0].occurrence_id, "item-1");
    assert.equal(quiet.deliveries[0].disposition, "quiet");
    assert.equal(cancelled.deliveries[0].scope, "occurrence");
    assert.equal(cancelled.deliveries[0].occurrence_id, "item-2");
    assert.equal(cancelled.deliveries[0].disposition, "cancelled");
  });

  it("keeps the formal receipt when executor params repeat the field", () => {
    const { parseFlowConfig, recipeFieldsFromFlow } = require("@regenic/domain");
    const { freezeReportConfig } = require("../dist/schedule-deliveries");
    const base = {
      source: { installations: "all" },
      scope: { kind: "new_messages", match: { record_class: "task" } },
      handler: {
        kind: "agent",
        executor_type: "dsh",
        task: "分析群里的安排",
        params: { report_to: { app_id: "regenic.agent", session_id: "assistant-b" } },
      },
      trigger: { kind: "pull", interval_ms: 86_400_000 },
      hide_on_success: false,
      include_context: false,
      unattended: true,
      enabled: true,
    };
    const parsed = parseFlowConfig({
      ...base,
      report_to: { app_id: "regenic.agent", session_id: "assistant-a", request_id: "req" },
    });
    const fields = recipeFieldsFromFlow(parsed);
    assert.equal(fields.executor_config.report_to, undefined);
    assert.equal(fields.report_to.session_id, "assistant-a");
    const frozen = freezeReportConfig(fields.executor_config, fields.report_to);
    assert.equal(frozen.report_to.session_id, "assistant-a");
    const omitted = recipeFieldsFromFlow(parseFlowConfig(base));
    const withoutReceipt = freezeReportConfig(omitted.executor_config, omitted.report_to);
    assert.equal(withoutReceipt.report_to, null);
    const cleared = parseFlowConfig({ ...base, report_to: null });
    assert.equal(cleared.report_to, null);
    assert.equal(recipeFieldsFromFlow(cleared).report_to, null);
  });

  it("rejects a cursor that is not a saved position", () => {
    assert.equal(parseScheduleCursor(undefined), null);
    assert.equal(parseScheduleCursor(""), null);
    assert.equal(parseScheduleCursor("1"), 1);
    assert.equal(parseScheduleCursor("2026-12-21T09:00:01.000Zrun-1"), null);
    assert.equal(parseScheduleCursor("2026-12-21T09:00:01.000Z"), undefined);
    assert.equal(parseScheduleCursor("not-a-cursor"), undefined);
  });

  it("rejects a bad cursor before reading, and reads the org once per page", async () => {
    const { PersonalWorkService } = require("../dist/personal-work.service");
    const { PersonalConnectorError } = require("../dist/personal-errors");
    let reads = 0;
    const log = [];
    const authority = {
      async listWorkRuns() {
        reads += 1;
        return [run(1)];
      },
      async listWorkItems() {
        return [item(1)];
      },
      async listRecipes() {
        return reports();
      },
      async listScheduleDeliveryFacts() {
        return log;
      },
      async appendScheduleDeliveryLog(_orgId, rows) {
        for (const row of rows) log.push({ ...row, seq: log.length + 1 });
      },
      async listScheduleDeliveryLog(_orgId, afterSeq, limit) {
        return log.filter((row) => row.seq > afterSeq).slice(0, limit);
      },
    };
    const service = Object.assign(Object.create(PersonalWorkService.prototype), {
      runtime: {
        orgId: () => "org",
        requireHost: () => ({ get: () => authority }),
      },
      clientTools: { markedQuiet: async () => false },
    });
    await assert.rejects(service.listScheduleDeliveries("not-a-cursor"), (error) => {
      assert.equal(error instanceof PersonalConnectorError, true);
      assert.equal(error.httpStatus, 400);
      return true;
    });
    assert.equal(reads, 0);
    const page = await service.listScheduleDeliveries();
    assert.equal(reads, 1);
    assert.equal(page.deliveries[0].body, "报告 1");
    const rest = await service.listScheduleDeliveries(page.cursor);
    assert.deepEqual(rest.deliveries, []);
    assert.equal(reads, 2);
  });

  it("serves the feed over HTTP, then continues after a restart", async () => {
    const root = await createRoot();
    const database = join(root, "authority.db");
    const blobRoot = join(root, "blobs");
    const now = "2026-12-21T00:00:00.000Z";
    const authority = new SqliteAuthorityStore(database);
    await authority.putRecipe({
      id: "daily",
      org_id: "local-owner",
      name: "每日调研",
      match: { record_class: "task" },
      trigger: { kind: "pull" },
      executor_type: "dsh",
      executor_config: {},
      include_context: false,
      can_write_back: false,
      enabled: true,
      report_to: { app_id: "regenic.agent", session_id: "assistant-a", request_id: "req-daily" },
      created_at: now,
      updated_at: now,
    });
    await authority.putRecipe({
      id: "other",
      org_id: "local-owner",
      name: "每日调研",
      match: { record_class: "task" },
      trigger: { kind: "pull" },
      executor_type: "dsh",
      executor_config: {},
      include_context: false,
      can_write_back: false,
      enabled: true,
      report_to: { app_id: "regenic.agent", session_id: "assistant-b", request_id: "req-other" },
      created_at: now,
      updated_at: now,
    });
    authority.close();
    for (let index = 0; index < 21; index += 1) {
      seedOccurrence(database, index, "dsh:group-b", "completed", "pull", `报告 ${index}`);
    }
    seedOccurrence(database, 21, "dsh:group-b", "completed", "pull", "另一会话", "other");
    seedOccurrence(database, 30, "dsh:sess-a", "running", "pull", "还在写");
    seedOccurrence(database, 31, "dsh:sess-a", "completed", "manual", "不是定时");
    seedRunOnly(database, {
      id: "run-cancel",
      work_item_id: "item-0",
      status: "cancelled",
      trigger_kind: "pull",
      updated_at: "2026-12-21T09:00:40.000Z",
      summary: "报告 0",
    });

    const started = await startPersonalApi(database, blobRoot);
    try {
      const first = await readFeed(started.origin);
      assert.equal(first.status, 200);
      assert.equal(first.body.deliveries.length, 20);
      assert.deepEqual(first.body.deliveries.map((row) => row.seq), Array.from({ length: 20 }, (_, index) => index + 1));
      assert.equal(first.body.deliveries.every((row) => row.destination_id === "assistant-a"), true);
      assert.equal(new Set(first.body.deliveries.map((row) => row.key)).size, 20);
      assert.equal(first.body.deliveries.some((row) => row.body === "还在写" || row.body === "不是定时"), false);
      const cursor = first.body.cursor;
      assert.equal(cursor, "20");

      await started.app.close();
      const restarted = await startPersonalApi(database, blobRoot);
      try {
        const second = await readFeed(restarted.origin, cursor);
        assert.equal(second.status, 200);
        assert.deepEqual(second.body.deliveries.map((row) => [row.run_id, row.destination_id, row.disposition, row.seq]), [
          ["run-21", "assistant-b", "notify", 21],
          ["run-cancel", "assistant-a", "cancelled", 22],
        ]);
        assert.equal(second.body.deliveries[1].key, "daily/item-0");
        assert.equal(second.body.deliveries[1].body, null);
        const done = await readFeed(restarted.origin, second.body.cursor);
        assert.equal(done.status, 200);
        assert.deepEqual(done.body, { deliveries: [], cursor: null });
        const legacy = await readFeed(restarted.origin, "2026-12-21T09:00:01.000Zrun-1");
        assert.equal(legacy.status, 200);
        assert.equal(legacy.body.deliveries[0].run_id, "run-1");
        const bad = await readFeed(restarted.origin, "not-a-cursor");
        assert.equal(bad.status, 400);
        assert.equal(bad.body.error.code, "invalid_config");
        assert.equal(bad.body.deliveries, undefined);
      } finally {
        await restarted.app.close();
      }
    } finally {
      if (started.app) {
        await started.app.close().catch(() => {});
      }
    }
  });

  it("keeps report_to through HTTP create, rename, and restart", async () => {
    const root = await createRoot();
    const database = join(root, "authority.db");
    const blobRoot = join(root, "blobs");
    const report = { app_id: "regenic.agent", session_id: "assistant-a", request_id: "req" };
    const dsh = await startDshWebStub();
    const started = await startPersonalApi(database, blobRoot);
    try {
      const installed = await fetch(`${started.origin}/v1/me/connectors`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          connector_type: "dsh-session",
          config: { transport: "web", base_url: dsh.origin },
        }),
      });
      assert.equal(installed.status, 201, await installed.text());
      const createdResponse = await fetch(`${started.origin}/v1/me/flows`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "每天调研",
          config: {
            source: { installations: "all" },
            scope: { kind: "new_messages", match: { record_class: "task", thread_id: "dsh:group-b" } },
            handler: { kind: "agent", executor_type: "dsh", task: "分析群里的安排" },
            trigger: { kind: "pull", interval_ms: 86_400_000 },
            hide_on_success: false,
            include_context: false,
            unattended: true,
            enabled: true,
            report_to: report,
          },
        }),
      });
      const created = await createdResponse.json();
      assert.equal(createdResponse.status, 201, JSON.stringify(created));
      assert.deepEqual(created.config.report_to, report);
      const renamedResponse = await fetch(`${started.origin}/v1/me/flows/${created.id}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "改名后的日报" }),
      });
      const renamed = await renamedResponse.json();
      assert.equal(renamedResponse.status, 201, JSON.stringify(renamed));
      assert.equal(renamed.name, "改名后的日报");
      assert.deepEqual(renamed.config.report_to, report);
      await started.app.close();
      const restarted = await startPersonalApi(database, blobRoot);
      try {
        const listed = await (await fetch(`${restarted.origin}/v1/me/flows`)).json();
        const saved = listed.find((flow) => flow.id === created.id);
        assert.deepEqual(saved.config.report_to, report);
        await restarted.app.close();
        seedOccurrence(database, 1, "dsh:group-b", "completed", "pull", "群里的安排", created.id, report);
        const reading = await startPersonalApi(database, blobRoot);
        try {
          const feed = await readFeed(reading.origin);
          assert.equal(feed.status, 200, JSON.stringify(feed.body));
          assert.equal(feed.body.deliveries.length, 1);
          assert.equal(feed.body.deliveries[0].destination_id, "assistant-a");
          assert.equal(feed.body.deliveries[0].body, "群里的安排");
          const clearedResponse = await fetch(`${reading.origin}/v1/me/flows/${created.id}/report-target`, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              expected_report_to: report,
              report_to: null,
            }),
          });
          const cleared = await clearedResponse.json();
          assert.equal(clearedResponse.status, 200, JSON.stringify(cleared));
          assert.equal(cleared.config.report_to, undefined);
          assert.equal(cleared.config.enabled, true);
          await reading.app.close();
          seedOccurrence(database, 2, "dsh:group-b", "completed", "pull", "不该再回传", created.id, null);
          const afterClear = await startPersonalApi(database, blobRoot);
          try {
            const listed = await (await fetch(`${afterClear.origin}/v1/me/flows`)).json();
            const saved = listed.find((flow) => flow.id === created.id);
            assert.equal(saved.config.report_to, undefined);
            assert.equal(saved.config.enabled, true);
            const next = await readFeed(afterClear.origin, feed.body.cursor);
            assert.equal(next.status, 200, JSON.stringify(next.body));
            assert.deepEqual(next.body.deliveries, []);
          } finally {
            await afterClear.app.close();
          }
        } finally {
          await reading.app.close();
        }
      } finally {
        await restarted.app.close().catch(() => {});
      }
    } finally {
      await started.app.close().catch(() => {});
      await dsh.close();
    }
  });

  it("patches only the report target and keeps a concurrent pause and rename", async () => {
    const root = await createRoot();
    const database = join(root, "authority.db");
    const blobRoot = join(root, "blobs");
    const originReport = { app_id: "regenic.agent", session_id: "assistant-a", request_id: "req" };
    const destReport = { app_id: "regenic.agent", session_id: "assistant-b", request_id: "req-b" };
    const dsh = await startDshWebStub();
    const started = await startPersonalApi(database, blobRoot);
    try {
      const installed = await fetch(`${started.origin}/v1/me/connectors`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          connector_type: "dsh-session",
          config: { transport: "web", base_url: dsh.origin },
        }),
      });
      assert.equal(installed.status, 201, await installed.text());
      const createdResponse = await fetch(`${started.origin}/v1/me/flows`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "每天调研",
          config: {
            source: { installations: "all" },
            scope: { kind: "new_messages", match: { record_class: "task", thread_id: "dsh:group-b" } },
            handler: { kind: "agent", executor_type: "dsh", task: "分析群里的安排" },
            trigger: { kind: "pull", interval_ms: 86_400_000 },
            hide_on_success: false,
            include_context: false,
            unattended: true,
            enabled: true,
            report_to: originReport,
          },
        }),
      });
      const created = await createdResponse.json();
      assert.equal(createdResponse.status, 201, JSON.stringify(created));
      const pausedResponse = await fetch(`${started.origin}/v1/me/flows/${created.id}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "已暂停的日报",
          config: { ...created.config, enabled: false },
        }),
      });
      const paused = await pausedResponse.json();
      assert.equal(pausedResponse.status, 201, JSON.stringify(paused));
      assert.equal(paused.config.enabled, false);
      const patchedResponse = await fetch(`${started.origin}/v1/me/flows/${created.id}/report-target`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          expected_report_to: originReport,
          report_to: destReport,
        }),
      });
      const patched = await patchedResponse.json();
      assert.equal(patchedResponse.status, 200, JSON.stringify(patched));
      assert.equal(patched.name, "已暂停的日报");
      assert.equal(patched.config.enabled, false);
      assert.deepEqual(patched.config.report_to, destReport);
      const conflictResponse = await fetch(`${started.origin}/v1/me/flows/${created.id}/report-target`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          expected_report_to: originReport,
          report_to: { app_id: "regenic.agent", session_id: "assistant-c" },
        }),
      });
      const conflict = await conflictResponse.json();
      assert.equal(conflictResponse.status, 409, JSON.stringify(conflict));
      assert.equal(conflict.error.code, "daily_address_conflict");
      const listed = await (await fetch(`${started.origin}/v1/me/flows`)).json();
      const saved = listed.find((flow) => flow.id === created.id);
      assert.equal(saved.name, "已暂停的日报");
      assert.equal(saved.config.enabled, false);
      assert.deepEqual(saved.config.report_to, destReport);
      const requestShift = await fetch(`${started.origin}/v1/me/flows/${created.id}/report-target`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          expected_report_to: destReport,
          report_to: { ...destReport, request_id: "req-shifted" },
        }),
      });
      assert.equal(requestShift.status, 200, await requestShift.text());
      const staleRequest = await fetch(`${started.origin}/v1/me/flows/${created.id}/report-target`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          expected_report_to: destReport,
          report_to: { app_id: "regenic.agent", session_id: "assistant-d" },
        }),
      });
      const staleBody = await staleRequest.json();
      assert.equal(staleRequest.status, 409, JSON.stringify(staleBody));
      assert.equal(staleBody.error.code, "daily_address_conflict");
      const afterStale = await (await fetch(`${started.origin}/v1/me/flows`)).json();
      const kept = afterStale.find((flow) => flow.id === created.id);
      assert.deepEqual(kept.config.report_to, { ...destReport, request_id: "req-shifted" });
    } finally {
      await started.app.close().catch(() => {});
      await dsh.close();
    }
  });

  it("keeps a patched report target when a stale pause arrives at the same time", async () => {
    const root = await createRoot();
    const database = join(root, "authority.db");
    const blobRoot = join(root, "blobs");
    const originReport = { app_id: "regenic.agent", session_id: "assistant-a", request_id: "req" };
    const destReport = { app_id: "regenic.agent", session_id: "assistant-b", request_id: "req-b" };
    const dsh = await startDshWebStub();
    const started = await startPersonalApi(database, blobRoot);
    try {
      const installed = await fetch(`${started.origin}/v1/me/connectors`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          connector_type: "dsh-session",
          config: { transport: "web", base_url: dsh.origin },
        }),
      });
      assert.equal(installed.status, 201, await installed.text());
      for (let round = 0; round < 12; round += 1) {
        const createdResponse = await fetch(`${started.origin}/v1/me/flows`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: "每天调研",
            config: {
              source: { installations: "all" },
              scope: { kind: "new_messages", match: { record_class: "task", thread_id: `dsh:group-race-${round}` } },
              handler: { kind: "agent", executor_type: "dsh", task: "分析群里的安排" },
              trigger: { kind: "pull", interval_ms: 86_400_000 },
              hide_on_success: false,
              include_context: false,
              unattended: true,
              enabled: true,
              report_to: originReport,
            },
          }),
        });
        const created = await createdResponse.json();
        assert.equal(createdResponse.status, 201, JSON.stringify(created));
        const [pausedResponse, patchedResponse] = await Promise.all([
          fetch(`${started.origin}/v1/me/flows/${created.id}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              name: "已暂停的日报",
              config: { ...created.config, enabled: false },
            }),
          }),
          fetch(`${started.origin}/v1/me/flows/${created.id}/report-target`, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              expected_report_to: originReport,
              report_to: destReport,
            }),
          }),
        ]);
        const paused = await pausedResponse.json();
        const patched = await patchedResponse.json();
        const listed = await (await fetch(`${started.origin}/v1/me/flows`)).json();
        const saved = listed.find((flow) => flow.id === created.id);
        assert.equal(saved.config.report_to.session_id, "assistant-b", JSON.stringify({ round, paused, patched, saved }));
        assert.equal(patchedResponse.status, 200, JSON.stringify(patched));
        if (pausedResponse.status === 201) {
          assert.equal(saved.config.enabled, false);
          assert.equal(saved.name, "已暂停的日报");
        } else {
          assert.equal(pausedResponse.status, 409, JSON.stringify(paused));
        }
      }
    } finally {
      await started.app.close().catch(() => {});
      await dsh.close();
    }
  });

  it("keeps a patched report target when a later pause still carries the old address", async () => {
    const root = await createRoot();
    const database = join(root, "authority.db");
    const blobRoot = join(root, "blobs");
    const originReport = { app_id: "regenic.agent", session_id: "assistant-a", request_id: "req" };
    const destReport = { app_id: "regenic.agent", session_id: "assistant-b", request_id: "req-b" };
    const dsh = await startDshWebStub();
    const started = await startPersonalApi(database, blobRoot);
    try {
      const installed = await fetch(`${started.origin}/v1/me/connectors`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          connector_type: "dsh-session",
          config: { transport: "web", base_url: dsh.origin },
        }),
      });
      assert.equal(installed.status, 201, await installed.text());
      const createdResponse = await fetch(`${started.origin}/v1/me/flows`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "每天调研",
          config: {
            source: { installations: "all" },
            scope: { kind: "new_messages", match: { record_class: "task", thread_id: "dsh:group-stale-pause" } },
            handler: { kind: "agent", executor_type: "dsh", task: "分析群里的安排" },
            trigger: { kind: "pull", interval_ms: 86_400_000 },
            hide_on_success: false,
            include_context: false,
            unattended: true,
            enabled: true,
            report_to: originReport,
          },
        }),
      });
      const created = await createdResponse.json();
      assert.equal(createdResponse.status, 201, JSON.stringify(created));
      const patchedResponse = await fetch(`${started.origin}/v1/me/flows/${created.id}/report-target`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          expected_report_to: originReport,
          report_to: destReport,
        }),
      });
      assert.equal(patchedResponse.status, 200, await patchedResponse.text());
      const pausedResponse = await fetch(`${started.origin}/v1/me/flows/${created.id}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "已暂停的日报",
          config: { ...created.config, enabled: false },
        }),
      });
      const paused = await pausedResponse.json();
      assert.equal(pausedResponse.status, 201, JSON.stringify(paused));
      assert.equal(paused.name, "已暂停的日报");
      assert.equal(paused.config.enabled, false);
      assert.deepEqual(paused.config.report_to, destReport);
    } finally {
      await started.app.close().catch(() => {});
      await dsh.close();
    }
  });

  it("keeps a retargeted address after pause clears unstarted work", async () => {
    const root = await createRoot();
    const database = join(root, "authority.db");
    const blobRoot = join(root, "blobs");
    const originReport = { app_id: "regenic.agent", session_id: "assistant-a", request_id: "req" };
    const destReport = { app_id: "regenic.agent", session_id: "assistant-b", request_id: "req-b" };
    const dsh = await startDshWebStub();
    const started = await startPersonalApi(database, blobRoot);
    try {
      const installed = await fetch(`${started.origin}/v1/me/connectors`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          connector_type: "dsh-session",
          config: { transport: "web", base_url: dsh.origin },
        }),
      });
      assert.equal(installed.status, 201, await installed.text());
      const createdResponse = await fetch(`${started.origin}/v1/me/flows`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "每天调研",
          config: {
            source: { installations: "all" },
            scope: { kind: "new_messages", match: { record_class: "task", thread_id: "dsh:group-clear-queue" } },
            handler: { kind: "agent", executor_type: "dsh", task: "分析群里的安排" },
            trigger: { kind: "pull", interval_ms: 86_400_000 },
            hide_on_success: false,
            include_context: false,
            unattended: true,
            enabled: true,
            report_to: originReport,
          },
        }),
      });
      const created = await createdResponse.json();
      assert.equal(createdResponse.status, 201, JSON.stringify(created));
      const patchedResponse = await fetch(`${started.origin}/v1/me/flows/${created.id}/report-target`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          expected_report_to: originReport,
          report_to: destReport,
        }),
      });
      assert.equal(patchedResponse.status, 200, await patchedResponse.text());
      await started.app.close();
      const queuedAt = "2026-12-23T09:00:00.000Z";
      const db = new DatabaseSync(database);
      db.prepare(`INSERT INTO work_items (
        id, org_id, thread_id, unit_key, record_class, thread_facet, status,
        recipe_id, created_at, updated_at, version
      ) VALUES (?, 'local-owner', ?, ?, 'task', 'ticket', 'open', ?, ?, ?, 0)`).run(
        "item-clear-queue",
        "dsh:group-clear-queue",
        `pull:${created.id}:${queuedAt}`,
        created.id,
        queuedAt,
        queuedAt,
      );
      db.close();
      const restarted = await startPersonalApi(database, blobRoot);
      try {
        const pausedResponse = await fetch(`${restarted.origin}/v1/me/flows/${created.id}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: "已暂停的日报",
            queue: "clear",
            config: { ...created.config, enabled: false },
          }),
        });
        const paused = await pausedResponse.json();
        assert.equal(pausedResponse.status, 201, JSON.stringify(paused));
        assert.equal(paused.name, "已暂停的日报");
        assert.equal(paused.config.enabled, false);
        assert.deepEqual(paused.config.report_to, destReport);
        const listed = await (await fetch(`${restarted.origin}/v1/me/flows`)).json();
        const saved = listed.find((flow) => flow.id === created.id);
        assert.deepEqual(saved.config.report_to, destReport);
        await restarted.app.close();
        const check = new DatabaseSync(database);
        const item = check.prepare(`SELECT status FROM work_items WHERE id = ?`).get("item-clear-queue");
        check.close();
        assert.equal(item.status, "skipped");
      } finally {
        await restarted.app.close().catch(() => {});
      }
    } finally {
      await started.app.close().catch(() => {});
      await dsh.close();
    }
  });

  it("lets the assistant client catch up, then show only the known session", { skip: !agentDist() }, async () => {
    const dist = agentDist();
    const { createHttpKernel } = require(join(dist, "kernel"));
    const { deliveryFeedAction } = require(join(dist, "delivery-state"));
    const { DeliverySync } = require(join(dist, "delivery-sync"));
    const { AgentStore } = require(join(dist, "store"));
    const root = await createRoot();
    const database = join(root, "authority.db");
    const blobRoot = join(root, "blobs");
    const now = "2026-12-21T00:00:00.000Z";
    const authority = new SqliteAuthorityStore(database);
    await authority.putRecipe({
      id: "daily",
      org_id: "local-owner",
      name: "每日调研",
      match: { record_class: "task" },
      trigger: { kind: "pull" },
      executor_type: "dsh",
      executor_config: {},
      include_context: false,
      can_write_back: false,
      enabled: true,
      report_to: { app_id: "regenic.agent", session_id: "bubble-setup", request_id: "setup" },
      created_at: now,
      updated_at: now,
    });
    await authority.putRecipe({
      id: "other",
      org_id: "local-owner",
      name: "每日调研",
      match: { record_class: "task" },
      trigger: { kind: "pull" },
      executor_type: "dsh",
      executor_config: {},
      include_context: false,
      can_write_back: false,
      enabled: true,
      report_to: { app_id: "regenic.agent", session_id: "bubble-other", request_id: "req-other" },
      created_at: now,
      updated_at: now,
    });
    authority.close();
    const setupReceipt = { app_id: "regenic.agent", session_id: "bubble-setup", request_id: "setup" };
    const otherReceipt = { app_id: "regenic.agent", session_id: "bubble-other", request_id: "req-other" };
    seedOccurrence(database, 1, "dsh:group-b", "completed", "pull", "今日调研", "daily", setupReceipt);
    seedOccurrence(database, 2, "dsh:group-b", "completed", "pull", "明日安排", "daily", setupReceipt);
    seedOccurrence(database, 3, "dsh:group-b", "completed", "pull", "另一会话", "other", otherReceipt);
    seedOccurrence(database, 4, "dsh:group-b", "running", "pull", "还在写", "daily", setupReceipt);
    seedOccurrence(database, 5, "dsh:group-b", "completed", "manual", "不是定时", "daily", setupReceipt);
    seedOccurrence(database, 6, "dsh:group-b", "completed", "pull", "SAY\n可见回答\n  NOTE\n内部备注", "daily", setupReceipt);
    seedOccurrence(database, 7, "dsh:group-b", "completed", "pull", "SAY\r\n可见回答\r\nNOTE\r\n内部备注", "daily", setupReceipt);
    seedOccurrence(database, 8, "dsh:group-b", "completed", "pull", "SAY\n可见回答\n```\nNOTE\n示例\n```\n后面的正文", "daily", setupReceipt);
    seedRunOnly(database, {
      id: "run-cancel",
      work_item_id: "item-1",
      status: "cancelled",
      trigger_kind: "pull",
      updated_at: "2026-12-21T09:00:40.000Z",
      summary: "今日调研",
      report_to: setupReceipt,
    });
    const store = new AgentStore(join(root, "agent.db"));
    store.insertBubble({
      id: "bubble-setup",
      role: "user",
      kind: "text",
      body: "每天调研",
      client_id: null,
      task_id: null,
      turn_state: "done",
      note: null,
      client_request_id: "setup",
      steer_run_id: null,
      start_request: null,
      seq: 1,
      created_at: now,
    });
    store.insertRun({
      run_id: "setup-run",
      chain_id: "front",
      role: "front",
      bubble_id: "bubble-setup",
      task_id: null,
      executor_id: "dsh",
      status: "completed",
      applied: 1,
      apply_cursor: 1,
      parser_version: 1,
      activity_seen: 1,
      activity_state: "ended",
      summary: "已设置",
      source_thread_id: "dsh:unrelated",
      output_state: null,
      more_messages: null,
      last_item_at: null,
      items_cursor: 0,
    });
    const shown = [];
    const sync = new DeliverySync(store, () => "2026-12-21T09:01:00.000Z", (body) => shown.push(body));
    const started = await startPersonalApi(database, blobRoot);
    try {
      const kernel = createHttpKernel({ origin: started.origin, personalKey: PERSONAL_API_KEY });
      let after = null;
      let caughtUp = false;
      for (let step = 0; step < 8 && !caughtUp; step += 1) {
        const page = await kernel.listScheduleDeliveries(after, { retain: Boolean(after) });
        const pending = store.deliveries().some((row) => row.shown === 0);
        const action = deliveryFeedAction({
          status: page.status,
          hasCursor: Boolean(after),
          hasPending: pending,
        });
        assert.equal(action.retry, false, JSON.stringify(page));
        if (action.advance) {
          assert.equal(shown.length, 0);
          for (const delivery of page.deliveries) sync.ingest(delivery);
          assert.equal(typeof page.cursor, "string");
          assert.notEqual(page.cursor, after);
          after = page.cursor;
          continue;
        }
        assert.equal(action.show, true);
        caughtUp = true;
      }
      assert.equal(caughtUp, true);
      const indented = store.delivery("daily/item-6");
      assert.equal(indented.body.includes("内部备注"), true);
      assert.equal(indented.destination_id, "bubble-setup");
      assert.equal(indented.app_id, "regenic.agent");
      assert.equal(indented.request_id, "setup");
      sync.project();
      assert.deepEqual(shown, [
        "明日安排\n\n关于「每天调研」",
        "SAY\n可见回答\n  NOTE\n内部备注\n\n关于「每天调研」",
        "SAY\r\n可见回答\r\nNOTE\r\n内部备注\n\n关于「每天调研」",
        "SAY\n可见回答\n```\nNOTE\n示例\n```\n后面的正文\n\n关于「每天调研」",
      ]);
      assert.equal(store.delivery("daily/item-1").disposition, "cancelled");
      assert.equal(store.delivery("daily/item-1").shown, 0);
      assert.equal(store.delivery("other/item-3").shown, 0);
      assert.equal(shown.some((body) => body.includes("另一会话")), false);
      assert.equal(store.deliveries().some((row) => row.body === "还在写" || row.body === "不是定时"), false);

      const again = createHttpKernel({ origin: started.origin, personalKey: PERSONAL_API_KEY });
      const replay = await again.listScheduleDeliveries(after);
      assert.equal(replay.status, "caught_up");
      sync.project();
      assert.equal(shown.length, 4);

      const bad = await again.listScheduleDeliveries("not-a-cursor", { retain: true });
      const badAction = deliveryFeedAction({
        status: bad.status,
        hasCursor: true,
        hasPending: false,
      });
      assert.equal(bad.status, "unavailable");
      assert.deepEqual(badAction, { show: false, advance: false, retry: true });
    } finally {
      store.close?.();
      await started.app.close();
    }
  });

  it("keeps truncated, quiet, and failure facts on the HTTP feed for the assistant", { skip: !agentDist() }, async () => {
    const dist = agentDist();
    const { createHttpKernel } = require(join(dist, "kernel"));
    const { DeliverySync } = require(join(dist, "delivery-sync"));
    const { AgentStore } = require(join(dist, "store"));
    const root = await createRoot();
    const database = join(root, "authority.db");
    const blobRoot = join(root, "blobs");
    const now = "2026-12-21T00:00:00.000Z";
    const receipt = { app_id: "regenic.agent", session_id: "bubble-setup", request_id: "setup" };
    const authority = new SqliteAuthorityStore(database);
    await authority.putRecipe({
      id: "daily",
      org_id: "local-owner",
      name: "每日调研",
      match: { record_class: "task" },
      trigger: { kind: "pull" },
      executor_type: "dsh",
      executor_config: {},
      include_context: false,
      can_write_back: false,
      enabled: true,
      report_to: receipt,
      created_at: now,
      updated_at: now,
    });
    authority.close();
    seedOccurrence(database, 1, "dsh:group-b", "failed", "pull", "执行器错误", "daily", receipt, { kind: "error", reason: "failed" });
    seedOccurrence(database, 2, "dsh:group-b", "completed", "pull", "QUIET", "daily", receipt, { kind: "quiet" });
    seedOccurrence(database, 3, "dsh:group-b", "failed", "pull", "执行器错误", "daily", receipt, { kind: "error", reason: "failed" });
    seedOccurrence(
      database,
      4,
      "dsh:group-b",
      "completed",
      "pull",
      "半句",
      "daily",
      receipt,
      { kind: "truncated", reason: "max-tokens" },
    );
    const store = new AgentStore(join(root, "agent.db"));
    store.insertBubble({
      id: "bubble-setup",
      role: "user",
      kind: "text",
      body: "每天调研",
      client_id: null,
      task_id: null,
      turn_state: "done",
      note: null,
      client_request_id: "setup",
      steer_run_id: null,
      start_request: null,
      seq: 1,
      created_at: now,
    });
    const shown = [];
    const sync = new DeliverySync(store, () => "2026-12-21T09:01:00.000Z", (body) => shown.push(body));
    const started = await startPersonalApi(database, blobRoot);
    try {
      const raw = await readFeed(started.origin);
      assert.equal(raw.status, 200);
      assert.deepEqual(raw.body.deliveries.map((row) => [row.seq, row.disposition, row.result_kind]), [
        [1, "failed", "error"],
        [2, "quiet", "quiet"],
        [3, "failed", "error"],
        [4, "notify", "truncated"],
      ]);
      assert.equal(raw.body.cursor, "4");
      const kernel = createHttpKernel({ origin: started.origin, personalKey: PERSONAL_API_KEY });
      const page = await kernel.listScheduleDeliveries(null);
      assert.equal(page.status, "page");
      assert.deepEqual(page.deliveries.map((row) => [row.seq, row.result_kind]), [
        [1, "error"],
        [2, "quiet"],
        [3, "error"],
        [4, "truncated"],
      ]);
      for (const delivery of page.deliveries) sync.ingest(delivery);
      const caught = await kernel.listScheduleDeliveries(page.cursor);
      assert.equal(caught.status, "caught_up");
      sync.project();
      assert.equal(shown.some((body) => body.includes("连续失败：")), false);
      assert.equal(shown.filter((body) => body.includes("半句") && body.includes("回答已截断")).length, 1);
      assert.match(store.bubble("bubble-setup").note, /定时任务 失败：failed/);

      await started.app.close();
      const restarted = await startPersonalApi(database, blobRoot);
      try {
        const again = createHttpKernel({ origin: restarted.origin, personalKey: PERSONAL_API_KEY });
        const replay = await again.listScheduleDeliveries(page.cursor);
        assert.equal(replay.status, "caught_up");
        assert.deepEqual(replay.deliveries, []);
        for (const delivery of replay.deliveries) sync.ingest(delivery);
        sync.project();
        assert.equal(shown.filter((body) => body.includes("半句") && body.includes("回答已截断")).length, 1);
        assert.equal(shown.some((body) => body.includes("连续失败：")), false);
      } finally {
        await restarted.app.close();
      }
    } finally {
      store.close?.();
      if (started.app) await started.app.close().catch(() => {});
    }
  });
});

function seedOccurrence(database, index, threadId, status, triggerKind, summary, recipeId = "daily", receipt, resultPatch = {}) {
  const report = receipt === undefined
    ? (recipeId === "other"
      ? { app_id: "regenic.agent", session_id: "assistant-b", request_id: "req-other" }
      : { app_id: "regenic.agent", session_id: "assistant-a", request_id: "req-daily" })
    : receipt;
  const second = String(index).padStart(2, "0");
  const at = `2026-12-21T09:00:${second}.000Z`;
  seedLegacyWorkIdentity(database, {
    item: {
      id: `item-${index}`,
      org_id: "local-owner",
      thread_id: threadId,
      unit_key: `pull:${recipeId}:${at}`,
      record_class: "task",
      thread_facet: "ticket",
      status: "open",
      recipe_id: recipeId,
      created_at: at,
      updated_at: at,
    },
    run: {
      id: `run-${index}`,
      org_id: "local-owner",
      work_item_id: `item-${index}`,
      recipe_id: recipeId,
      executor_type: "dsh",
      status,
      trigger_kind: triggerKind,
      result: { summary, ...resultPatch },
      executor_config: { report_to: report },
      created_at: at,
      updated_at: at,
    },
  });
}

function seedRunOnly(database, input) {
  const db = new DatabaseSync(database);
  db.prepare(`INSERT INTO work_runs (
    id, org_id, work_item_id, recipe_id, executor_type, status, result_json,
    created_at, updated_at, version, trigger_kind, executor_config_json
  ) VALUES (?, 'local-owner', ?, 'daily', 'dsh', ?, ?, ?, ?, 0, ?, ?)`).run(
    input.id,
    input.work_item_id,
    input.status,
    JSON.stringify({ summary: input.summary }),
    input.updated_at,
    input.updated_at,
    input.trigger_kind,
    JSON.stringify({
      report_to: input.report_to ?? {
        app_id: "regenic.agent",
        session_id: "assistant-a",
        request_id: "req-daily",
      },
    }),
  );
  db.close();
}

async function readFeed(origin, after) {
  const query = after ? `?after=${encodeURIComponent(after)}` : "";
  const response = await fetch(`${origin}/v1/me/schedule-deliveries${query}`);
  return { status: response.status, body: await response.json() };
}
