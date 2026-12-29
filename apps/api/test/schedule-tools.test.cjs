const assert = require("node:assert/strict");
const { createRequire } = require("node:module");
const { join } = require("node:path");
const { afterEach, describe, it } = require("node:test");
const { SqliteAuthorityStore } = require("@regenic/authority-store/sqlite");
// node:sqlite on a live WAL raises SIGBUS on Node 22. Use the store driver.
const Database = createRequire(require.resolve("@regenic/authority-store/sqlite"))("better-sqlite3");
const { FsBlobStore } = require("@regenic/blob-store");
const { INGEST_SCHEMA_VERSION, IngestionService } = require("@regenic/domain");
const { PersonalAgentContextAccessService } = require("../dist/personal-agent-context-access.service");
const { createRoot, startDshWebStub, startPersonalApi } = require("./personal-api-harness.cjs");

const extras = [];

afterEach(async () => {
  await Promise.all(extras.splice(0).map((close) => close()));
});

describe("schedule MCP tools", () => {
  it("creates one schedule from a bound conversation and replays the same receipt", async () => {
    const { origin, token } = await startBoundApi();
    const created = await callTool(origin, token, "create_schedule", {
      title: "Regenic research",
      instruction: "Compare changes and cite sources",
      schedule: { frequency: "daily", time: "09:00", timezone: "Asia/Shanghai" },
      delivery: "current_conversation",
      notify: "always",
    });
    assert.equal(created.status, "committed", JSON.stringify(created));
    assert.equal(created.timezone, "Asia/Shanghai");
    assert.equal(created.destination, "current_conversation");
    assert.equal(created.report_to.session_id, "b-origin");
    assert.ok(created.schedule_id);
    assert.ok(created.next_run_at);

    const replay = await callTool(origin, token, "create_schedule", {
      title: "Regenic research",
      instruction: "Compare changes and cite sources",
      schedule: { frequency: "daily", time: "09:00", timezone: "Asia/Shanghai" },
      delivery: "current_conversation",
      notify: "always",
    });
    assert.equal(replay.operation_id, created.operation_id);
    assert.equal(replay.schedule_id, created.schedule_id);

    const bound = await callTool(origin, token, "create_schedule", {
      title: "Call identity",
      instruction: "E03 call identity",
      schedule: { frequency: "daily", time: "09:00", timezone: "Asia/Shanghai" },
    }, "call-e03");
    assert.equal(bound.status, "committed", JSON.stringify(bound));
    const sameCall = await callTool(origin, token, "create_schedule", {
      title: "Call identity",
      instruction: "E03 call identity",
      schedule: { frequency: "daily", time: "09:00", timezone: "Asia/Shanghai" },
    }, "call-e03");
    assert.equal(sameCall.operation_id, bound.operation_id);
    assert.equal(sameCall.schedule_id, bound.schedule_id);
    const sameIdRead = await callTool(origin, token, "list_schedules", {}, "call-e03");
    assert.equal(sameIdRead.status, "committed");
    assert.equal(sameIdRead.tool, "list_schedules");
    const replayAfterRead = await callTool(origin, token, "create_schedule", {
      title: "Call identity",
      instruction: "E03 call identity",
      schedule: { frequency: "daily", time: "09:00", timezone: "Asia/Shanghai" },
    }, "call-e03");
    assert.equal(replayAfterRead.operation_id, bound.operation_id);
    assert.equal(replayAfterRead.schedule_id, bound.schedule_id);
    const changed = await callTool(origin, token, "create_schedule", {
      title: "Call identity",
      instruction: "E03 call identity",
      schedule: { frequency: "daily", time: "10:00", timezone: "Asia/Shanghai" },
    }, "call-e03");
    assert.equal(changed.status, "rejected");
    assert.equal(changed.operation_id, bound.operation_id);

    const listed = await json(`${origin}/v1/me/schedule-operations?run_id=run-open`);
    assert.equal(listed.response.status, 200, listed.text);
    const operations = JSON.parse(listed.text);
    assert.equal(operations.some((row) => row.operation_id === created.operation_id), true);

    const flows = JSON.parse((await json(`${origin}/v1/me/flows`)).text);
    assert.equal(flows.filter((flow) => flow.id === created.schedule_id).length, 1);
  });

  it("rejects notify-on-change until a reliable baseline exists", async () => {
    const { origin, token } = await startBoundApi();
    const rejected = await callTool(origin, token, "create_schedule", {
      instruction: "Research Regenic",
      schedule: { frequency: "daily", time: "09:00", timezone: "Asia/Shanghai" },
      notify: "on_change",
    });
    assert.equal(rejected.status, "unsupported");
    const flows = JSON.parse((await json(`${origin}/v1/me/flows`)).text);
    assert.equal(flows.filter((flow) => flow.name !== "Assistant" && !String(flow.id).startsWith("system:")).length, 0);
  });

  it("blocks schedule writes from an unattended manual run", async () => {
    const { origin, token, database } = await startBoundApi();
    const db = new Database(database);
    db.prepare(`UPDATE work_runs SET run_mode = 'unattended' WHERE id = 'run-open'`).run();
    db.close();
    const rejected = await callTool(origin, token, "create_schedule", {
      instruction: "Research Regenic",
      schedule: { frequency: "daily", time: "09:00", timezone: "Asia/Shanghai" },
    });
    assert.equal(rejected.status, "unsupported");
    assert.match(rejected.message, /cannot create or change schedules/);
  });

  it("asks for a missing time and does not write a flow", async () => {
    const { origin, token } = await startBoundApi();
    const asked = await callTool(origin, token, "create_schedule", {
      instruction: "Research Regenic",
      schedule: { frequency: "daily" },
    });
    assert.equal(asked.status, "needs_input");
    assert.ok(asked.proposal_id);
    const flows = JSON.parse((await json(`${origin}/v1/me/flows`)).text);
    assert.equal(flows.filter((flow) => flow.name !== "Assistant" && !String(flow.id).startsWith("system:")).length, 0);
  });

  it("retargets future reports to the bound conversation and rejects a stale version", async () => {
    const { origin, token } = await startBoundApi();
    const created = await callTool(origin, token, "create_schedule", {
      instruction: "Research Regenic",
      schedule: { frequency: "daily", time: "09:00", timezone: "Asia/Shanghai" },
    });
    assert.equal(created.status, "committed");
    const shifted = await fetch(`${origin}/v1/me/flows/${created.schedule_id}/report-target`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        expected_report_to: created.report_to,
        report_to: { app_id: "regenic.agent", session_id: "b-other", request_id: "b-other" },
      }),
    });
    assert.equal(shifted.status, 200, await shifted.text());
    const moved = await callTool(origin, token, "retarget_schedule", {
      ref: created.schedule_id,
      version: created.version,
    });
    assert.equal(moved.status, "committed", JSON.stringify(moved));
    assert.equal(moved.report_to.session_id, "b-origin");
    const stale = await callTool(origin, token, "retarget_schedule", {
      ref: created.schedule_id,
      version: 1,
    });
    assert.equal(stale.status, "conflict");
    const flows = JSON.parse((await json(`${origin}/v1/me/flows`)).text);
    const flow = flows.find((item) => item.id === created.schedule_id);
    assert.equal(flow.config.report_to.session_id, "b-origin");
  });

  it("pauses and resumes the same schedule", async () => {
    const { origin, token } = await startBoundApi();
    const created = await callTool(origin, token, "create_schedule", {
      instruction: "Research Regenic",
      schedule: { frequency: "daily", time: "09:00", timezone: "Asia/Shanghai" },
    });
    const missing = await callTool(origin, token, "pause_schedule", { ref: created.schedule_id });
    assert.equal(missing.status, "needs_input");
    const paused = await callTool(origin, token, "pause_schedule", { ref: created.schedule_id, version: created.version });
    assert.equal(paused.status, "committed");
    assert.equal(paused.enabled, false);
    const resumed = await callTool(origin, token, "resume_schedule", { ref: created.schedule_id, version: paused.version });
    assert.equal(resumed.status, "committed");
    assert.equal(resumed.enabled, true);
  });

  it("pauses again after a resume even when the pause arguments match", async () => {
    const { origin, token } = await startBoundApi();
    const created = await callTool(origin, token, "create_schedule", {
      instruction: "Research Regenic",
      schedule: { frequency: "daily", time: "09:00", timezone: "Asia/Shanghai" },
    }, "call-create-pause");
    const first = await callTool(origin, token, "pause_schedule", { ref: created.schedule_id, version: created.version }, "call-shared-write");
    assert.equal(first.status, "committed");
    assert.equal(first.enabled, false);
    const resumed = await callTool(origin, token, "resume_schedule", { ref: created.schedule_id, version: first.version }, "call-shared-write");
    assert.equal(resumed.status, "committed", JSON.stringify(resumed));
    assert.equal(resumed.enabled, true);
    assert.notEqual(resumed.operation_id, first.operation_id);
    const second = await callTool(origin, token, "pause_schedule", { ref: created.schedule_id, version: resumed.version }, "call-pause-2");
    assert.equal(second.status, "committed", JSON.stringify(second));
    assert.equal(second.enabled, false);
    assert.notEqual(second.operation_id, first.operation_id);
    const listed = await callTool(origin, token, "list_schedules", {}, "call-list-pause");
    const row = (listed.schedules ?? []).find((item) => item.ref === created.schedule_id);
    assert.equal(row.enabled, false);
    const flows = JSON.parse((await json(`${origin}/v1/me/flows`)).text);
    const flow = flows.find((item) => item.id === created.schedule_id);
    assert.equal(flow.config.enabled, false);
  });

  it("asks before creating a similar schedule and keeps the receipt after reopen", async () => {
    const { origin, token, database, blobRoot, close } = await startBoundApi();
    const created = await callTool(origin, token, "create_schedule", {
      instruction: "Research Regenic",
      schedule: { frequency: "daily", time: "09:00", timezone: "Asia/Shanghai" },
    });
    assert.equal(created.status, "committed");
    const similar = await callTool(origin, token, "create_schedule", {
      instruction: "Research Regenic projects",
      schedule: { frequency: "daily", time: "09:00", timezone: "Asia/Shanghai" },
      confirm_create: true,
    });
    assert.equal(similar.status, "needs_confirmation");
    assert.deepEqual(similar.choices.map((choice) => choice.id), ["keep", "edit", "create", "cancel"]);
    assert.equal(similar.expected_destination.session_id, "b-origin");
    assert.equal(similar.changes.instruction, "Research Regenic projects");
    const listedOpen = JSON.parse((await json(`${origin}/v1/me/schedule-operations?run_id=run-open`)).text);
    const open = listedOpen.find((row) => row.operation_id === similar.operation_id);
    assert.equal(open.status, "needs_confirmation");
    const kept = await jsonPost(`${origin}/v1/me/schedule-proposals/${similar.proposal_id}`, {
      decision: "keep",
      version: similar.version,
    });
    assert.equal(kept.status, "committed", JSON.stringify(kept));
    assert.equal(kept.kept, true);
    assert.equal(kept.schedule_id, created.schedule_id);
    assert.equal(kept.title, created.title);
    assert.equal(kept.enabled, true);
    assert.equal(kept.destination, "current_conversation");
    assert.equal(kept.schedule.time, "09:00");
    assert.ok(kept.report_to);
    const flows = JSON.parse((await json(`${origin}/v1/me/flows`)).text);
    assert.equal(flows.filter((flow) => flow.id === created.schedule_id).length, 1);

    await close();
    const restarted = await startPersonalApi(database, blobRoot);
    extras.push(() => restarted.app.close());
    const listed = JSON.parse((await json(`${restarted.origin}/v1/me/schedule-operations?run_id=run-open`)).text);
    assert.equal(listed.some((row) => row.operation_id === created.operation_id && row.status === "committed"), true);
  });

  it("commits the original confirmation receipt and keeps it after a second submit", async () => {
    const { origin, token } = await startBoundApi();
    const created = await callTool(origin, token, "create_schedule", {
      instruction: "Research Regenic",
      schedule: { frequency: "daily", time: "09:00", timezone: "Asia/Shanghai" },
    });
    assert.equal(created.status, "committed");
    const similar = await callTool(origin, token, "create_schedule", {
      instruction: "Research Regenic projects",
      schedule: { frequency: "daily", time: "09:00", timezone: "Asia/Shanghai" },
    });
    assert.equal(similar.status, "needs_confirmation");
    const listedOpen = JSON.parse((await json(`${origin}/v1/me/schedule-operations/${similar.operation_id}`)).text);
    assert.equal(listedOpen.status, "needs_confirmation");
    const missingVersion = await jsonPost(`${origin}/v1/me/schedule-proposals/${similar.proposal_id}`, {
      decision: "create",
    });
    assert.equal(missingVersion.status, "conflict");
    const confirmed = await jsonPost(`${origin}/v1/me/schedule-proposals/${similar.proposal_id}`, {
      decision: "create",
      version: similar.version,
    });
    assert.equal(confirmed.status, "committed", JSON.stringify(confirmed));
    assert.equal(confirmed.operation_id, similar.operation_id);
    const replay = await jsonPost(`${origin}/v1/me/schedule-proposals/${similar.proposal_id}`, {
      decision: "create",
      version: similar.version,
    });
    assert.equal(replay.status, "committed", JSON.stringify(replay));
    const stored = JSON.parse((await json(`${origin}/v1/me/schedule-operations/${similar.operation_id}`)).text);
    assert.equal(stored.status, "committed");
    assert.equal(stored.schedule_id, confirmed.schedule_id);
    const operations = JSON.parse((await json(`${origin}/v1/me/schedule-operations?run_id=run-open`)).text);
    assert.equal(operations.some((row) => row.operation_id === similar.operation_id && row.status === "committed"), true);
  });

  it("persists a recovered cancellation after a confirmation claim", async () => {
    const { origin, token, database, blobRoot, close } = await startBoundApi();
    await callTool(origin, token, "create_schedule", {
      instruction: "Research Regenic",
      schedule: { frequency: "daily", time: "09:00", timezone: "Asia/Shanghai" },
    });
    const similar = await callTool(origin, token, "create_schedule", {
      instruction: "Research Regenic projects",
      schedule: { frequency: "daily", time: "09:00", timezone: "Asia/Shanghai" },
    });
    assert.equal(similar.status, "needs_confirmation");
    const db = new Database(database);
    const row = db.prepare(
      "SELECT args_json FROM schedule_tool_proposals WHERE proposal_id = ?",
    ).get(similar.proposal_id);
    db.prepare(
      "UPDATE schedule_tool_proposals SET status = 'accepted', args_json = ? WHERE proposal_id = ?",
    ).run(JSON.stringify({ ...JSON.parse(row.args_json), decision: "cancel" }), similar.proposal_id);
    db.close();

    await close();
    const restarted = await startPersonalApi(database, blobRoot);
    extras.push(() => restarted.app.close());
    const recovered = JSON.parse((await json(
      `${restarted.origin}/v1/me/schedule-operations/${similar.operation_id}`,
    )).text);
    assert.equal(recovered.status, "rejected");

    const storedDb = new Database(database);
    const operation = storedDb.prepare(
      "SELECT receipt_json FROM schedule_tool_operations WHERE operation_id = ?",
    ).get(similar.operation_id);
    const proposal = storedDb.prepare(
      "SELECT status FROM schedule_tool_proposals WHERE proposal_id = ?",
    ).get(similar.proposal_id);
    storedDb.close();
    assert.equal(JSON.parse(operation.receipt_json).status, "rejected");
    assert.equal(proposal.status, "declined");
  });

  it("claims a proposal once and applies edits against the reviewed version", async () => {
    const { origin, token, database } = await startBoundApi();
    const created = await callTool(origin, token, "create_schedule", {
      instruction: "Research Regenic",
      schedule: { frequency: "daily", time: "09:00", timezone: "Asia/Shanghai" },
    });
    const beforeConcurrent = await callTool(origin, token, "list_schedules", {}, "call-before-concurrent");
    const concurrent = await callTool(origin, token, "create_schedule", {
      instruction: "Research Regenic projects",
      schedule: { frequency: "daily", time: "09:00", timezone: "Asia/Shanghai" },
    });
    const submissions = await Promise.all([
      jsonPost(`${origin}/v1/me/schedule-proposals/${concurrent.proposal_id}`, {
        decision: "create",
        version: concurrent.version,
      }),
      jsonPost(`${origin}/v1/me/schedule-proposals/${concurrent.proposal_id}`, {
        decision: "create",
        version: concurrent.version,
      }),
    ]);
    assert.equal(submissions.some((receipt) => receipt.status === "committed"), true);
    assert.equal(submissions.every((receipt) => receipt.status === "committed" || receipt.status === "checking"), true);
    const confirmedIds = submissions.map((receipt) => receipt.schedule_id).filter(Boolean);
    assert.equal(new Set(confirmedIds).size, 1);
    const afterConcurrent = await callTool(origin, token, "list_schedules", {}, "call-after-concurrent");
    assert.equal(afterConcurrent.schedules.length, beforeConcurrent.schedules.length + 1);

    const stale = await callTool(origin, token, "create_schedule", {
      instruction: "Research Regenic with citations",
      schedule: { frequency: "daily", time: "09:00", timezone: "Asia/Shanghai" },
    });
    assert.equal(stale.status, "needs_confirmation");
    const listed = await callTool(origin, token, "list_schedules", {}, "call-stale-list");
    const reviewed = listed.schedules.find((schedule) => schedule.ref === stale.similar_id);
    assert.ok(reviewed);
    const updated = await callTool(origin, token, "update_schedule", {
      ref: stale.similar_id,
      version: reviewed.version,
      title: "Updated independently",
    }, "call-independent-update");
    assert.equal(updated.status, "committed", JSON.stringify(updated));
    const conflict = await jsonPost(`${origin}/v1/me/schedule-proposals/${stale.proposal_id}`, {
      decision: "edit",
      version: stale.version,
    });
    assert.equal(conflict.status, "conflict", JSON.stringify(conflict));
    const db = new Database(database);
    const proposal = db.prepare(
      "SELECT status FROM schedule_tool_proposals WHERE proposal_id = ?",
    ).get(stale.proposal_id);
    db.close();
    assert.equal(proposal.status, "declined");
  });

  it("allows only one concurrent write for the same schedule version", async () => {
    const { origin, token } = await startBoundApi();
    const created = await callTool(origin, token, "create_schedule", {
      title: "Original",
      instruction: "Research Regenic",
      schedule: { frequency: "daily", time: "09:00", timezone: "Asia/Shanghai" },
    });
    const writes = await Promise.all([
      callTool(origin, token, "update_schedule", {
        ref: created.schedule_id,
        version: created.version,
        title: "Concurrent A",
      }, "call-concurrent-a"),
      callTool(origin, token, "update_schedule", {
        ref: created.schedule_id,
        version: created.version,
        title: "Concurrent B",
      }, "call-concurrent-b"),
    ]);
    assert.equal(writes.filter((receipt) => receipt.status === "committed").length, 1);
    assert.equal(writes.filter((receipt) => receipt.status === "conflict").length, 1);
    const listed = await callTool(origin, token, "list_schedules", {}, "call-concurrent-list");
    const saved = listed.schedules.find((schedule) => schedule.ref === created.schedule_id);
    assert.equal(saved.version, created.version + 1);
    assert.equal(["Concurrent A", "Concurrent B"].includes(saved.title), true);
  });

  it("lists the latest schedules after a create in the same run", async () => {
    const { origin, token } = await startBoundApi();
    const before = await callTool(origin, token, "list_schedules", {}, "call-list-1");
    assert.equal(before.status, "committed");
    assert.equal((before.schedules ?? []).some((row) => row.title === "Fresh research"), false);
    const created = await callTool(origin, token, "create_schedule", {
      title: "Fresh research",
      instruction: "Summarize competitor pricing",
      schedule: { frequency: "daily", time: "09:00", timezone: "Asia/Shanghai" },
    }, "call-create-1");
    assert.equal(created.status, "committed", JSON.stringify(created));
    const after = await callTool(origin, token, "list_schedules", {}, "call-list-2");
    assert.equal(after.status, "committed");
    assert.equal((after.schedules ?? []).some((row) => row.ref === created.schedule_id), true);
    const replayList = await callTool(origin, token, "list_schedules", {});
    assert.equal((replayList.schedules ?? []).some((row) => row.ref === created.schedule_id), true);
  });

  it("reports the real destination after a schedule is retargeted", async () => {
    const { origin, token } = await startBoundApi();
    const created = await callTool(origin, token, "create_schedule", {
      instruction: "Research Regenic",
      schedule: { frequency: "daily", time: "09:00", timezone: "Asia/Shanghai" },
    });
    const shifted = await fetch(`${origin}/v1/me/flows/${created.schedule_id}/report-target`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        expected_report_to: created.report_to,
        report_to: { app_id: "regenic.agent", session_id: "b-other", request_id: "b-other" },
      }),
    });
    assert.equal(shifted.status, 200, await shifted.text());
    const paused = await callTool(origin, token, "pause_schedule", { ref: created.schedule_id, version: created.version });
    assert.equal(paused.status, "committed", JSON.stringify(paused));
    assert.equal(paused.report_to.session_id, "b-other");
    assert.equal(paused.destination, "other_conversation");
    const listed = await callTool(origin, token, "list_schedules", {});
    const row = (listed.schedules ?? []).find((item) => item.ref === created.schedule_id);
    assert.equal(row.destination, "other_conversation");
    assert.equal(row.report_to.session_id, "b-other");
  });

  it("pages schedules and previews daylight-saving gaps", async () => {
    const { previewScheduleClock } = require("../dist/schedule-tools");
    const skipped = previewScheduleClock(
      { time: "02:30", timezone: "America/New_York" },
      Date.parse("2026-03-08T06:00:00.000Z"),
    );
    assert.equal(skipped.dst, "skipped");
    assert.equal(skipped.next_run_at, "2026-03-09T06:30:00.000Z");
    const repeated = previewScheduleClock(
      { time: "01:30", timezone: "America/New_York" },
      Date.parse("2026-11-01T05:00:00.000Z"),
    );
    assert.equal(repeated.dst, "repeated");

    const { origin, token } = await startBoundApi();
    const first = await callTool(origin, token, "create_schedule", {
      title: "Alpha research",
      instruction: "Summarize alpha sources",
      schedule: { frequency: "daily", time: "09:00", timezone: "Asia/Shanghai" },
    }, "call-page-1");
    const second = await callTool(origin, token, "create_schedule", {
      title: "Beta research",
      instruction: "Summarize beta sources",
      schedule: { frequency: "daily", time: "10:00", timezone: "Asia/Shanghai" },
    }, "call-page-2");
    assert.equal(first.status, "committed");
    assert.equal(second.status, "committed");
    const page = await callTool(origin, token, "list_schedules", { limit: 1 }, "call-page-list");
    assert.equal(page.schedules.length, 1);
    assert.ok(page.next_cursor);
    const rest = await callTool(origin, token, "list_schedules", { limit: 1, cursor: page.next_cursor }, "call-page-list-2");
    assert.equal(rest.schedules.length, 1);
    assert.notEqual(rest.schedules[0].ref, page.schedules[0].ref);
  });

  it("rejects an expired confirmation without writing a schedule", async () => {
    const previous = process.env.REGENIC_SCHEDULE_PROPOSAL_TTL_MS;
    process.env.REGENIC_SCHEDULE_PROPOSAL_TTL_MS = "1";
    try {
      const { origin, token } = await startBoundApi();
      const asked = await callTool(origin, token, "create_schedule", {
        instruction: "Research Regenic",
        schedule: { frequency: "daily" },
      });
      assert.equal(asked.status, "needs_input");
      await new Promise((resolve) => setTimeout(resolve, 5));
      const expired = await jsonPost(`${origin}/v1/me/schedule-proposals/${asked.proposal_id}`, {
        decision: "confirm",
        version: asked.version,
      });
      assert.equal(expired.status, "rejected");
      const stored = JSON.parse((await json(`${origin}/v1/me/schedule-operations/${asked.operation_id}`)).text);
      assert.equal(stored.status, "rejected");
      const flows = JSON.parse((await json(`${origin}/v1/me/flows`)).text);
      assert.equal(flows.filter((flow) => flow.name !== "Assistant" && !String(flow.id).startsWith("system:")).length, 0);
    } finally {
      if (previous === undefined) delete process.env.REGENIC_SCHEDULE_PROPOSAL_TTL_MS;
      else process.env.REGENIC_SCHEDULE_PROPOSAL_TTL_MS = previous;
    }
  });

  it("replays a write when the MCP request id is a stable string", async () => {
    const { origin, token } = await startBoundApi();
    const created = await callTool(origin, token, "create_schedule", {
      instruction: "Research stable rpc identity",
      schedule: { frequency: "daily", time: "09:00", timezone: "Asia/Shanghai" },
    }, undefined, "rpc-call-1");
    const replay = await callTool(origin, token, "create_schedule", {
      instruction: "Research stable rpc identity",
      schedule: { frequency: "daily", time: "09:00", timezone: "Asia/Shanghai" },
    }, undefined, "rpc-call-1");
    assert.equal(replay.operation_id, created.operation_id);
    assert.equal(replay.schedule_id, created.schedule_id);
  });

  it("creates one schedule on each independent dataset and writes nothing for advice", async () => {
    const expressions = [
      "每天早上九点帮我调研当天值得关注的开源项目动态",
      "Research notable open-source projects every day at 09:00",
      "每天 09:00 调研 开源项目",
    ];
    for (const instruction of expressions) {
      const { origin, token } = await startBoundApi();
      const created = await callTool(origin, token, "create_schedule", {
        instruction,
        schedule: { frequency: "daily", time: "09:00", timezone: "Asia/Shanghai" },
      });
      assert.equal(created.status, "committed", instruction);
      const flows = JSON.parse((await json(`${origin}/v1/me/flows`)).text);
      assert.equal(flows.filter((flow) => !String(flow.id).startsWith("system:") && flow.name !== "Assistant").length, 1);
    }
    const { origin, token } = await startBoundApi();
    const listed = await callTool(origin, token, "list_schedules", { query: "如何设置每天九点调研" });
    assert.equal(listed.status, "committed");
    const flows = JSON.parse((await json(`${origin}/v1/me/flows`)).text);
    assert.equal(flows.filter((flow) => !String(flow.id).startsWith("system:") && flow.name !== "Assistant").length, 0);
  });
});

async function startBoundApi() {
  const root = await createRoot();
  const database = join(root, "authority.db");
  const blobRoot = join(root, "blobs");
  await seedBoundRun(database, blobRoot);
  const dsh = await startDshWebStub();
  extras.push(() => dsh.close());
  const started = await startPersonalApi(database, blobRoot);
  extras.push(() => started.app.close());
  const installed = await fetch(`${started.origin}/v1/me/connectors`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      connector_type: "dsh-session",
      config: { transport: "web", base_url: dsh.origin },
    }),
  });
  assert.equal(installed.status, 201, await installed.text());
  const access = started.app.get(PersonalAgentContextAccessService);
  return {
    origin: started.origin,
    token: access.runToken("run-open"),
    database,
    blobRoot,
    close: async () => {
      const server = started.app.getHttpServer();
      await started.app.close();
      assert.equal(server.listening, false, "stop the original API before reopening its database");
    },
  };
}

async function seedBoundRun(database, blobRoot) {
  const authority = new SqliteAuthorityStore(database);
  const service = new IngestionService(new FsBlobStore(blobRoot), authority);
  const ingested = await service.ingest({
    schema_version: INGEST_SCHEMA_VERSION,
    connector_id: "regenic.agent",
    org_id: "local-owner",
    delivery_id: "delivery-schedule-tools",
    received_at: "2026-12-24T00:00:00.000Z",
    records: [{
      operation: "create",
      source: "regenic.agent",
      external_id: "b-origin:1",
      occurred_at: "2026-12-24T00:00:00.000Z",
      actor: { id: "local-owner" },
      scope: { id: "regenic.agent:b-origin" },
      type: "message",
      direction_tags: ["product"],
      weight_hints: { urgency: 1, importance: 1 },
      content: [{ role: "body", media_type: "text/plain", text: "每天九点调研" }],
    }],
  });
  const now = new Date().toISOString();
  const recipe = {
    id: "recipe-app",
    org_id: "local-owner",
    name: "Assistant",
    match: { record_class: "message" },
    trigger: { kind: "manual" },
    executor_type: "dsh",
    executor_config: {},
    include_context: true,
    can_write_back: false,
    enabled: true,
    created_at: now,
    updated_at: now,
  };
  await authority.putRecipe(recipe);
  const savedRecipe = await authority.getRecipe("local-owner", recipe.id);
  const createdItem = await authority.createWorkItem({
    item: {
      id: "work-app",
      org_id: "local-owner",
      recipe_id: recipe.id,
      thread_id: "app:regenic.agent:front-1",
      unit_key: "front-1",
      head_event_id: ingested.records[0].event_id,
      record_class: "message",
      thread_facet: "agent",
      status: "open",
      created_at: now,
      updated_at: now,
    },
    recipe: savedRecipe,
    expected_recipe: savedRecipe,
  });
  assert.equal(createdItem.outcome, "applied");
  assert.equal(await authority.claimWorkRunStart({
    expected_item: createdItem.item,
    expected_recipe: savedRecipe,
    run: {
      id: "run-open",
      org_id: "local-owner",
      work_item_id: createdItem.item.id,
      recipe_id: recipe.id,
      executor_type: "dsh",
      executor_config: {
        app_id: "regenic.agent",
        client_request_id: "turn-b-origin",
        schedule_origin: {
          app_id: "regenic.agent",
          session_id: "b-origin",
          request_id: "b-origin",
        },
      },
      status: "running",
      start_state: "pending",
      created_at: now,
      updated_at: now,
    },
  }), true);
  authority.close();
}

async function callTool(origin, token, name, args, callId, rpcId) {
  const response = await fetch(`${origin}/v1/agent/context/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: rpcId ?? 1,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        ...(callId ? { _meta: { callId } } : {}),
      },
    }),
  });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.result.isError, undefined, JSON.stringify(body));
  return body.result.structuredContent;
}

async function json(url) {
  const response = await fetch(url);
  return { response, text: await response.text() };
}

async function jsonPost(url, body) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  assert.equal(response.status === 200 || response.status === 201, true, text);
  return JSON.parse(text);
}
