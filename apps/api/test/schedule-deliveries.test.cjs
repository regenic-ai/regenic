const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const {
  parseScheduleCursor,
  projectScheduleDeliveries,
} = require("../dist/schedule-deliveries");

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
    ...patch,
  };
}

function item(index, threadId = "dsh:sess") {
  return { id: `item-${index}`, thread_id: threadId };
}

describe("schedule deliveries", () => {
  it("pages one thread's occurrences without repeating them", () => {
    const runs = Array.from({ length: 25 }, (_, index) => run(index));
    const items = runs.map((_, index) => item(index));
    const first = projectScheduleDeliveries({ runs, items, limit: 20 });
    assert.equal(first.deliveries.length, 20);
    assert.equal(first.deliveries[0].run_id, "run-0");
    assert.equal(first.deliveries[0].destination_id, "dsh:sess");
    assert.equal(first.deliveries[0].key, "daily/item-0");
    assert.equal(first.cursor.endsWith("run-19"), true);
    const second = projectScheduleDeliveries({ runs, items, after: first.cursor, limit: 20 });
    assert.deepEqual(second.deliveries.map((row) => row.run_id), ["run-20", "run-21", "run-22", "run-23", "run-24"]);
    const again = projectScheduleDeliveries({ runs, items, after: second.cursor, limit: 20 });
    assert.deepEqual(again, { deliveries: [], cursor: null });
    const ids = [...first.deliveries, ...second.deliveries].map((row) => row.run_id);
    assert.equal(new Set(ids).size, 25);
  });

  it("keeps two sessions and two triggers apart, and lets a later cancel share the key", () => {
    const morning = run(1, { result: { summary: "今日调研" } });
    const evening = run(2, { result: { summary: "今日调研" } });
    const other = run(3, { recipe_id: "daily", result: { summary: "今日调研" } });
    const items = [
      item(1, "dsh:sess-a"),
      item(2, "dsh:sess-a"),
      item(3, "dsh:sess-b"),
    ];
    const page = projectScheduleDeliveries({
      runs: [evening, morning, other, run(4, { status: "running", result: { summary: "还在写" } })],
      items,
      limit: 20,
    });
    assert.deepEqual(page.deliveries.map((row) => row.destination_id), ["dsh:sess-a", "dsh:sess-a", "dsh:sess-b"]);
    assert.equal(page.deliveries[0].key === page.deliveries[1].key, false);
    assert.equal(page.deliveries.some((row) => row.body === "还在写"), false);

    const cancelled = run(2, { status: "cancelled", updated_at: "2026-12-21T09:00:30.000Z", result: { summary: "今日调研" } });
    const next = projectScheduleDeliveries({
      runs: [morning, evening, cancelled],
      items,
      after: page.cursor,
      limit: 20,
    });
    assert.equal(next.deliveries.length, 1);
    assert.equal(next.deliveries[0].key, "daily/item-2");
    assert.equal(next.deliveries[0].disposition, "cancelled");
    assert.equal(next.deliveries[0].body, null);
  });

  it("publishes a visible answer once and stays quiet without one", () => {
    const rows = projectScheduleDeliveries({
      runs: [
        run(1, { result: { summary: "SAY\n完整报告\nNOTE\n内部记录" } }),
        run(2, { result: { summary: "QUIET" } }),
        run(3, { result: { summary: "" } }),
        run(4, { status: "failed", result: { summary: "执行器错误" } }),
        run(5, { trigger_kind: "manual", result: { summary: "不是定时" } }),
        run(6, { work_item_id: "missing" }),
      ],
      items: [item(1), item(2), item(3), item(4), item(5)],
      limit: 20,
    });
    assert.deepEqual(rows.deliveries.map((row) => [row.run_id, row.disposition, row.body]), [
      ["run-1", "notify", "完整报告"],
      ["run-2", "quiet", null],
      ["run-3", "quiet", null],
      ["run-4", "quiet", null],
    ]);
  });

  it("rejects a cursor that is not a saved position", () => {
    assert.equal(parseScheduleCursor(undefined), null);
    assert.equal(parseScheduleCursor(""), null);
    assert.equal(parseScheduleCursor("1"), undefined);
    assert.equal(parseScheduleCursor("2026-12-21T09:00:01.000Z\u0000run-1").endsWith("run-1"), true);
  });

  it("rejects a bad cursor before reading, and reads the org once per page", async () => {
    const { PersonalWorkService } = require("../dist/personal-work.service");
    const { PersonalConnectorError } = require("../dist/personal-errors");
    let reads = 0;
    const authority = {
      async listWorkRuns() {
        reads += 1;
        return [run(1)];
      },
      async listWorkItems() {
        return [item(1)];
      },
    };
    const service = Object.assign(Object.create(PersonalWorkService.prototype), {
      runtime: {
        orgId: () => "org",
        requireHost: () => ({ get: () => authority }),
      },
    });
    await assert.rejects(service.listScheduleDeliveries("1"), (error) => {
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
});
