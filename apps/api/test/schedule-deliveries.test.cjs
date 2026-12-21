const assert = require("node:assert/strict");
const { existsSync } = require("node:fs");
const { join } = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { describe, it } = require("node:test");
const { SqliteAuthorityStore } = require("@regenic/authority-store/sqlite");
const {
  parseScheduleCursor,
  projectScheduleDeliveries,
} = require("../dist/schedule-deliveries");
const { PERSONAL_API_KEY, createRoot, seedLegacyWorkIdentity, startPersonalApi } = require("./personal-api-harness.cjs");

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
    assert.equal(parseScheduleCursor("2026-12-21T09:00:01.000Zrun-1"), "2026-12-21T09:00:01.000Zrun-1");
    assert.equal(parseScheduleCursor("2026-12-21T09:00:01.000Z"), undefined);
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
      created_at: now,
      updated_at: now,
    });
    authority.close();
    for (let index = 0; index < 21; index += 1) {
      seedOccurrence(database, index, "dsh:sess-a", "completed", "pull", `报告 ${index}`);
    }
    seedOccurrence(database, 21, "dsh:sess-b", "completed", "pull", "另一会话");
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
      assert.equal(first.body.deliveries.every((row) => row.destination_id === "dsh:sess-a"), true);
      assert.equal(new Set(first.body.deliveries.map((row) => row.key)).size, 20);
      assert.equal(first.body.deliveries.some((row) => row.body === "还在写" || row.body === "不是定时"), false);
      const cursor = first.body.cursor;
      assert.equal(typeof cursor, "string");
      assert.equal(cursor.endsWith("run-19"), true);

      await started.app.close();
      const restarted = await startPersonalApi(database, blobRoot);
      try {
        const second = await readFeed(restarted.origin, cursor);
        assert.equal(second.status, 200);
        assert.deepEqual(second.body.deliveries.map((row) => [row.run_id, row.destination_id, row.disposition]), [
          ["run-20", "dsh:sess-a", "notify"],
          ["run-21", "dsh:sess-b", "notify"],
          ["run-cancel", "dsh:sess-a", "cancelled"],
        ]);
        assert.equal(second.body.deliveries[2].key, "daily/item-0");
        assert.equal(second.body.deliveries[2].body, null);
        const done = await readFeed(restarted.origin, second.body.cursor);
        assert.equal(done.status, 200);
        assert.deepEqual(done.body, { deliveries: [], cursor: null });
        const bad = await readFeed(restarted.origin, "1");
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
      created_at: now,
      updated_at: now,
    });
    authority.close();
    seedOccurrence(database, 1, "dsh:sess-a", "completed", "pull", "今日调研");
    seedOccurrence(database, 2, "dsh:sess-a", "completed", "pull", "明日安排");
    seedOccurrence(database, 3, "dsh:sess-b", "completed", "pull", "另一会话");
    seedOccurrence(database, 4, "dsh:sess-a", "running", "pull", "还在写");
    seedOccurrence(database, 5, "dsh:sess-a", "completed", "manual", "不是定时");
    seedRunOnly(database, {
      id: "run-cancel",
      work_item_id: "item-1",
      status: "cancelled",
      trigger_kind: "pull",
      updated_at: "2026-12-21T09:00:40.000Z",
      summary: "今日调研",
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
      source_thread_id: "dsh:sess-a",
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
      sync.project();
      assert.deepEqual(shown, ["明日安排\n\n关于「每天调研」"]);
      assert.equal(store.delivery("daily/item-1").disposition, "cancelled");
      assert.equal(store.delivery("daily/item-1").shown, 0);
      assert.equal(store.delivery("daily/item-3").shown, 0);
      assert.equal(store.deliveries().some((row) => row.body === "还在写" || row.body === "不是定时"), false);

      const again = createHttpKernel({ origin: started.origin, personalKey: PERSONAL_API_KEY });
      const replay = await again.listScheduleDeliveries(after);
      assert.equal(replay.status, "caught_up");
      sync.project();
      assert.deepEqual(shown, ["明日安排\n\n关于「每天调研」"]);

      const bad = await again.listScheduleDeliveries("1", { retain: true });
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
});

function seedOccurrence(database, index, threadId, status, triggerKind, summary) {
  const second = String(index).padStart(2, "0");
  const at = `2026-12-21T09:00:${second}.000Z`;
  seedLegacyWorkIdentity(database, {
    item: {
      id: `item-${index}`,
      org_id: "local-owner",
      thread_id: threadId,
      unit_key: `pull:daily:${at}`,
      record_class: "task",
      thread_facet: "ticket",
      status: "open",
      recipe_id: "daily",
      created_at: at,
      updated_at: at,
    },
    run: {
      id: `run-${index}`,
      org_id: "local-owner",
      work_item_id: `item-${index}`,
      recipe_id: "daily",
      executor_type: "dsh",
      status,
      trigger_kind: triggerKind,
      result: { summary },
      created_at: at,
      updated_at: at,
    },
  });
}

function seedRunOnly(database, input) {
  const db = new DatabaseSync(database);
  db.prepare(`INSERT INTO work_runs (
    id, org_id, work_item_id, recipe_id, executor_type, status, result_json,
    created_at, updated_at, version, trigger_kind
  ) VALUES (?, 'local-owner', ?, 'daily', 'dsh', ?, ?, ?, ?, 0, ?)`).run(
    input.id,
    input.work_item_id,
    input.status,
    JSON.stringify({ summary: input.summary }),
    input.updated_at,
    input.updated_at,
    input.trigger_kind,
  );
  db.close();
}

async function readFeed(origin, after) {
  const query = after ? `?after=${encodeURIComponent(after)}` : "";
  const response = await fetch(`${origin}/v1/me/schedule-deliveries${query}`);
  return { status: response.status, body: await response.json() };
}
