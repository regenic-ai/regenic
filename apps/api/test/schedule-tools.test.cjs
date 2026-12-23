const assert = require("node:assert/strict");
const { join } = require("node:path");
const { afterEach, describe, it } = require("node:test");
const { DatabaseSync } = require("node:sqlite");
const { SqliteAuthorityStore } = require("@regenic/authority-store/sqlite");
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
      notify: "on_change",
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
      notify: "on_change",
    });
    assert.equal(replay.operation_id, created.operation_id);
    assert.equal(replay.schedule_id, created.schedule_id);

    const listed = await json(`${origin}/v1/me/schedule-operations?run_id=run-open`);
    assert.equal(listed.response.status, 200, listed.text);
    const operations = JSON.parse(listed.text);
    assert.equal(operations.some((row) => row.operation_id === created.operation_id), true);

    const flows = JSON.parse((await json(`${origin}/v1/me/flows`)).text);
    assert.equal(flows.filter((flow) => flow.id === created.schedule_id).length, 1);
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

  it("pauses and resumes the same schedule", async () => {
    const { origin, token } = await startBoundApi();
    const created = await callTool(origin, token, "create_schedule", {
      instruction: "Research Regenic",
      schedule: { frequency: "daily", time: "09:00", timezone: "Asia/Shanghai" },
    });
    const paused = await callTool(origin, token, "pause_schedule", { ref: created.schedule_id });
    assert.equal(paused.status, "committed");
    assert.equal(paused.enabled, false);
    const resumed = await callTool(origin, token, "resume_schedule", { ref: created.schedule_id });
    assert.equal(resumed.status, "committed");
    assert.equal(resumed.enabled, true);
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
  return { origin: started.origin, token: access.runToken("run-open") };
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

async function callTool(origin, token, name, args) {
  const response = await fetch(`${origin}/v1/agent/context/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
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
