const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const { once } = require("node:events");
const { join } = require("node:path");
const { describe, it } = require("node:test");
const { createSessionTaskExecutor, projectExecutorCapabilities } = require("@regenic/domain");
const {
  createRoot,
  startPersonalApi,
} = require("./personal-api-harness.cjs");

describe("application runs", () => {
  it("projects cancel from the executor method", () => {
    const session = projectExecutorCapabilities(createSessionTaskExecutor());
    assert.equal(session.interactive, true);
    assert.equal(session.cancel, false);
    assert.equal(session.steer, false);
    assert.equal(session.continue, false);
    assert.equal(session.mcp, false);
  });

  it("starts, replays, and stops interactive runs without unattended rules", async () => {
    const root = await createRoot();
    const started = [];
    const cancelled = [];
    const cancelledIds = new Set();
    const server = createServer((request, response) => {
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        const body = text ? JSON.parse(text) : undefined;
        if (request.method === "POST" && request.url === "/v1/runs") {
          started.push(body);
          const external = `ext-${started.length}`;
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({
            status: "running",
            external_run_id: external,
          }));
          return;
        }
        const cancel = request.url?.match(/^\/v1\/runs\/([^/]+)\/cancel$/);
        if (request.method === "POST" && cancel) {
          const external = decodeURIComponent(cancel[1]);
          cancelled.push(external);
          cancelledIds.add(external);
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({
            status: "cancelled",
            external_run_id: external,
          }));
          return;
        }
        const status = request.url?.match(/^\/v1\/runs\/([^/]+)$/);
        if (request.method === "GET" && status) {
          const external = decodeURIComponent(status[1]);
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({
            status: cancelledIds.has(external) ? "cancelled" : "running",
            external_run_id: external,
          }));
          return;
        }
        response.statusCode = 404;
        response.end();
      });
    });
    await listen(server);
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const { app, origin } = await startPersonalApi(
      join(root, "authority.db"),
      join(root, "blobs"),
    );
    try {
      const installed = await post(origin, "/v1/me/executors", {
        kind: "http",
        name: "Remote agent",
        config: { base_url: baseUrl },
      });
      assert.equal(installed.status, 201, JSON.stringify(installed.body));
      const executorId = installed.body.id;

      const catalog = await (await fetch(`${origin}/v1/me/executors`)).json();
      const listed = catalog.find((item) => item.executor_type === executorId);
      assert.equal(listed.capabilities.interactive, true);
      assert.equal(listed.capabilities.cancel, true);
      assert.equal(listed.capabilities.steer, false);
      assert.equal(listed.capabilities.prompts, true);
      assert.equal(listed.capabilities.continue, false);
      assert.equal(listed.capabilities.mcp, false);

      const engine = await (await fetch(`${origin}/v1/me/engine`)).json();
      const engineRow = engine.executor_installations.find((item) => item.id === executorId);
      assert.equal(engineRow.capabilities.cancel, listed.capabilities.cancel);
      assert.equal(engineRow.capabilities.interactive, listed.capabilities.interactive);

      const first = await post(origin, "/v1/me/runs", {
        app_id: "regenic.agent",
        chain_id: "front",
        executor_id: executorId,
        mode: "interactive",
        task: "Say hello",
        client_request_id: "req-1",
      });
      assert.equal(first.status, 201, JSON.stringify(first.body));
      assert.equal(first.body.mode, "interactive");
      assert.equal(first.body.reply_protocol, false);
      assert.equal(first.body.chain_id, "front");
      assert.equal(first.body.executor_id, executorId);
      assert.equal(first.body.status, "running");
      assert.equal(started.length, 1);
      assert.equal(started[0].task_instruction, "Say hello");
      assert.equal(started[0].task_instruction.includes("## Unattended"), false);
      assert.equal(String(started[0].thread_id).startsWith("app:regenic.agent:front"), true);

      const replay = await post(origin, "/v1/me/runs", {
        app_id: "regenic.agent",
        chain_id: "front",
        mode: "interactive",
        task: "Say hello",
        client_request_id: "req-1",
      });
      assert.equal(replay.status, 201, JSON.stringify(replay.body));
      assert.equal(replay.body.run_id, first.body.run_id);
      assert.equal(started.length, 1);

      const conflict = await post(origin, "/v1/me/runs", {
        app_id: "regenic.agent",
        chain_id: "front",
        mode: "interactive",
        task: "Say something else",
        client_request_id: "req-1",
      });
      assert.equal(conflict.status, 409);
      assert.equal(conflict.body.error.code, "request_conflict");

      const busy = await post(origin, "/v1/me/runs", {
        app_id: "regenic.agent",
        chain_id: "front",
        executor_id: executorId,
        mode: "interactive",
        task: "Next turn",
        client_request_id: "req-2",
      });
      assert.equal(busy.status, 409);
      assert.equal(busy.body.error.code, "chain_busy");

      const second = await post(origin, "/v1/me/runs", {
        app_id: "regenic.agent",
        chain_id: "task-a",
        mode: "interactive",
        task: "Work in parallel",
        client_request_id: "req-task",
      });
      assert.equal(second.status, 201, JSON.stringify(second.body));
      assert.notEqual(second.body.run_id, first.body.run_id);
      assert.equal(second.body.executor_id, executorId);
      assert.equal(started.length, 2);

      const read = await (await fetch(`${origin}/v1/me/runs/${first.body.run_id}`)).json();
      assert.equal(read.run_id, first.body.run_id);
      assert.equal(read.mode, "interactive");

      const missing = await fetch(`${origin}/v1/me/runs/run-missing`);
      assert.equal(missing.status, 404);

      const stopped = await post(origin, `/v1/me/runs/${first.body.run_id}/stop`, {});
      assert.equal(stopped.status, 201, JSON.stringify(stopped.body));
      assert.equal(stopped.body.remote_stop, "requested");
      const finished = await waitForRun(origin, first.body.run_id, "cancelled");
      assert.equal(finished.status, "cancelled");
      assert.equal(cancelled.length, 1);

      const still = await (await fetch(`${origin}/v1/me/runs/${second.body.run_id}`)).json();
      assert.equal(still.status, "running");

      const flows = await (await fetch(`${origin}/v1/me/flows`)).json();
      assert.equal(flows.some((flow) => String(flow.id).startsWith("system:")), false);

      const again = await post(origin, `/v1/me/runs/${first.body.run_id}/stop`, {});
      assert.equal(again.body.remote_stop, "not_running");

      const next = await post(origin, "/v1/me/runs", {
        app_id: "regenic.agent",
        chain_id: "front",
        executor_id: executorId,
        mode: "interactive",
        task: "Next turn",
        client_request_id: "req-3",
      });
      assert.equal(next.status, 201, JSON.stringify(next.body));
      assert.notEqual(next.body.run_id, first.body.run_id);
      assert.equal(next.body.reply_protocol, false);
      assert.equal(started.at(-1).task_instruction, "Next turn");

      const quiet = await post(origin, "/v1/me/runs", {
        app_id: "regenic.agent",
        chain_id: "back",
        executor_id: executorId,
        mode: "unattended",
        task: "Check quietly",
      });
      assert.equal(quiet.status, 201, JSON.stringify(quiet.body));
      assert.equal(quiet.body.mode, "unattended");
      assert.equal(quiet.body.reply_protocol, true);
      assert.equal(started.at(-1).task_instruction.includes("Check quietly"), true);
      assert.equal(started.at(-1).task_instruction.includes("## Unattended"), true);
    } finally {
      await app.close();
      server.close();
    }
  });
});

async function post(origin, path, body) {
  const response = await fetch(`${origin}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text ? JSON.parse(text) : undefined,
  };
}

async function waitForRun(origin, id, status) {
  const started = Date.now();
  let last;
  while (Date.now() - started < 8_000) {
    const response = await fetch(`${origin}/v1/me/runs/${id}`);
    last = await response.json();
    if (response.ok && last.status === status) {
      return last;
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`run ${id} stayed ${last?.status}`);
}

function listen(server) {
  server.listen(0, "127.0.0.1");
  return once(server, "listening");
}
