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
const { continueAgentThread } = require("../dist/personal-app-runs");

describe("application runs", () => {
  it("projects cancel from the executor method", () => {
    const session = projectExecutorCapabilities(createSessionTaskExecutor());
    assert.equal(session.interactive, true);
    assert.equal(session.cancel, false);
    assert.equal(session.steer, true);
    assert.equal(session.continue, true);
    const silent = projectExecutorCapabilities({
      capabilities: () => ({ start: true, resume: true, status: true }),
    });
    assert.equal(silent.steer, false);
    assert.equal(silent.continue, false);
    assert.equal(session.mcp, false);
    assert.equal(session.client_tools, false);
    assert.equal(session.worktree, false);
    assert.equal(projectExecutorCapabilities({
      capabilities: () => ({ start: true, resume: true, status: true, mcp: true }),
    }).client_tools, false);
    assert.equal(projectExecutorCapabilities({
      capabilities: () => ({ start: true, resume: true, status: true, client_tools: true }),
    }).client_tools, true);
    const finished = {
      agent_thread_id: "sess-1",
      status: "completed",
      updated_at: "2026-12-16T00:00:00.000Z",
    };
    assert.equal(continueAgentThread(true, false, [finished]), undefined);
    assert.equal(continueAgentThread(true, true, [{ ...finished, status: "running" }]), undefined);
    assert.equal(continueAgentThread(true, true, [finished]), "sess-1");
    const older = { agent_thread_id: "dsh:a", status: "completed", updated_at: "2026-12-15T00:00:00.000Z" };
    const foreign = { agent_thread_id: "cursor:b", status: "failed", updated_at: "2026-12-16T00:00:00.000Z" };
    assert.equal(continueAgentThread(true, true, [older, foreign], "dsh"), "dsh:a");
    assert.equal(continueAgentThread(true, true, [foreign], "dsh"), undefined);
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
      assert.equal(listed.capabilities.steer, true);
      assert.equal(listed.capabilities.prompts, true);
      assert.equal(listed.capabilities.continue, true);
      assert.equal(listed.capabilities.mcp, false);
      assert.equal(listed.capabilities.worktree, false);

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
      assert.notEqual(first.body.start_state, "uncertain");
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

  it("replays a start when stored context key order differs", async () => {
    const root = await createRoot();
    const started = [];
    const server = createServer((request, response) => {
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        if (request.method === "POST" && request.url === "/v1/runs") {
          started.push(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({
            status: "running",
            external_run_id: `ext-${started.length}`,
          }));
          return;
        }
        const status = request.url?.match(/^\/v1\/runs\/([^/]+)$/);
        if (request.method === "GET" && status) {
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({
            status: "running",
            external_run_id: decodeURIComponent(status[1]),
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
      const context = {
        type: "recent_conversation",
        messages: [{ role: "user", text: "hello" }],
      };
      const first = await post(origin, "/v1/me/runs", {
        app_id: "regenic.agent",
        chain_id: "front",
        executor_id: executorId,
        mode: "interactive",
        task: "Say hello",
        client_request_id: "req-context",
        context,
      });
      assert.equal(first.status, 201, JSON.stringify(first.body));
      const replay = await post(origin, "/v1/me/runs", {
        app_id: "regenic.agent",
        chain_id: "front",
        executor_id: executorId,
        mode: "interactive",
        task: "Say hello",
        client_request_id: "req-context",
        context: {
          messages: [{ role: "user", text: "hello" }],
          type: "recent_conversation",
        },
      });
      assert.equal(replay.status, 201, JSON.stringify(replay.body));
      assert.equal(replay.body.run_id, first.body.run_id);
      assert.equal(started.length, 1);
      assert.equal(started[0].task_instruction, "Say hello");
      assert.equal(started[0].evidence_text, `CONTEXT\n${JSON.stringify(context)}`);
    } finally {
      await app.close();
      server.close();
    }
  });

  it("replays an existing start after the executor goes offline", async () => {
    const root = await createRoot();
    const started = [];
    const server = createServer((request, response) => {
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        if (request.method === "POST" && request.url === "/v1/runs") {
          started.push(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({
            status: "running",
            external_run_id: `ext-${started.length}`,
          }));
          return;
        }
        const status = request.url?.match(/^\/v1\/runs\/([^/]+)$/);
        if (request.method === "GET" && status) {
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({
            status: "running",
            external_run_id: decodeURIComponent(status[1]),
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
      const first = await post(origin, "/v1/me/runs", {
        app_id: "regenic.agent",
        chain_id: "front",
        executor_id: executorId,
        mode: "interactive",
        task: "Say hello",
        client_request_id: "req-offline",
      });
      assert.equal(first.status, 201, JSON.stringify(first.body));
      const removed = await fetch(`${origin}/v1/me/executors/${executorId}`, { method: "DELETE" });
      assert.equal(removed.status, 200, await removed.text());
      const replay = await post(origin, "/v1/me/runs", {
        app_id: "regenic.agent",
        chain_id: "front",
        executor_id: executorId,
        mode: "interactive",
        task: "Say hello",
        client_request_id: "req-offline",
      });
      assert.equal(replay.status, 201, JSON.stringify(replay.body));
      assert.equal(replay.body.run_id, first.body.run_id);
      assert.equal(started.length, 1);
      const fresh = await post(origin, "/v1/me/runs", {
        app_id: "regenic.agent",
        chain_id: "front",
        executor_id: executorId,
        mode: "interactive",
        task: "Next turn",
        client_request_id: "req-offline-next",
      });
      assert.equal(fresh.status, 409);
      assert.equal(fresh.body.error.code, "executor_unavailable");
    } finally {
      await app.close();
      server.close();
    }
  });

  it("reuses the previous agent session when continue is requested", async () => {
    const root = await createRoot();
    const started = [];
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
            agent_thread_id: "sess-1",
          }));
          return;
        }
        const cancel = request.url?.match(/^\/v1\/runs\/([^/]+)\/cancel$/);
        if (request.method === "POST" && cancel) {
          cancelledIds.add(decodeURIComponent(cancel[1]));
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({
            status: "cancelled",
            external_run_id: decodeURIComponent(cancel[1]),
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
            agent_thread_id: "sess-1",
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
      const executorId = installed.body.id;
      const first = await post(origin, "/v1/me/runs", {
        app_id: "regenic.agent",
        chain_id: "front",
        executor_id: executorId,
        mode: "interactive",
        task: "Say hello",
        client_request_id: "turn-1",
        continue: true,
      });
      assert.equal(first.status, 201, JSON.stringify(first.body));
      assert.equal(first.body.continued, false);
      assert.equal(started[0].continue_thread_id, undefined);

      const flipped = await post(origin, "/v1/me/runs", {
        app_id: "regenic.agent",
        chain_id: "front",
        executor_id: executorId,
        mode: "interactive",
        task: "Say hello",
        client_request_id: "turn-1",
      });
      assert.equal(flipped.status, 409);
      assert.equal(flipped.body.error.code, "request_conflict");
      assert.equal(started.length, 1);

      const stopped = await post(origin, `/v1/me/runs/${first.body.run_id}/stop`, {});
      assert.equal(stopped.status, 201, JSON.stringify(stopped.body));
      await waitForRun(origin, first.body.run_id, "cancelled");

      const second = await post(origin, "/v1/me/runs", {
        app_id: "regenic.agent",
        chain_id: "front",
        executor_id: executorId,
        mode: "interactive",
        task: "Say more",
        client_request_id: "turn-2",
        continue: true,
      });
      assert.equal(second.status, 201, JSON.stringify(second.body));
      assert.equal(second.body.continued, true);
      assert.equal(started[1].continue_thread_id, "sess-1");
      assert.equal(String(started[1].evidence_text).includes("<earlier_runs>"), false);
    } finally {
      await app.close();
      server.close();
    }
  });

  it("queues one follow-up into a running turn and keeps the receipt", async () => {
    const root = await createRoot();
    const attempts = [];
    const cancelledIds = new Set();
    const server = createServer((request, response) => {
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        const body = text ? JSON.parse(text) : undefined;
        if (request.method === "POST" && request.url === "/v1/runs") {
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({ status: "running", external_run_id: "ext-steer" }));
          return;
        }
        const input = request.url?.match(/^\/v1\/runs\/([^/]+)\/input$/);
        if (request.method === "POST" && input) {
          attempts.push({ text: body?.text, external: decodeURIComponent(input[1]) });
          const external = decodeURIComponent(input[1]);
          if (body?.text === "拒绝") {
            response.statusCode = 400;
            response.end("no");
            return;
          }
          if (body?.text === "失败") {
            response.statusCode = 500;
            response.end("no");
            return;
          }
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({ status: "running", external_run_id: external }));
          return;
        }
        const cancel = request.url?.match(/^\/v1\/runs\/([^/]+)\/cancel$/);
        if (request.method === "POST" && cancel) {
          cancelledIds.add(decodeURIComponent(cancel[1]));
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({
            status: "cancelled",
            external_run_id: decodeURIComponent(cancel[1]),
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
      const executorId = installed.body.id;
      const started = await post(origin, "/v1/me/runs", {
        app_id: "regenic.agent",
        chain_id: "steer",
        executor_id: executorId,
        mode: "interactive",
        task: "Listen",
        client_request_id: "open",
      });
      assert.equal(started.status, 201, JSON.stringify(started.body));
      const runId = started.body.run_id;

      const first = await post(origin, `/v1/me/runs/${runId}/input`, {
        text: "接着说",
        client_request_id: "s1",
      });
      assert.equal(first.status, 201, JSON.stringify(first.body));
      assert.equal(first.body.status, "delivered");
      assert.equal(attempts.length, 1);
      assert.equal(attempts[0].text, "接着说");
      assert.equal(attempts[0].external, "ext-steer");

      const replay = await post(origin, `/v1/me/runs/${runId}/input`, {
        text: "接着说",
        client_request_id: "s1",
      });
      assert.equal(replay.status, 201);
      assert.equal(replay.body.status, "delivered");
      assert.equal(attempts.length, 1);

      const conflict = await post(origin, `/v1/me/runs/${runId}/input`, {
        text: "换一句",
        client_request_id: "s1",
      });
      assert.equal(conflict.status, 409);
      assert.equal(conflict.body.error.code, "request_conflict");
      assert.equal(attempts.length, 1);

      const second = await post(origin, `/v1/me/runs/${runId}/input`, {
        text: "再一句",
        client_request_id: "s2",
      });
      assert.equal(second.body.status, "delivered");
      assert.equal(attempts.length, 2);

      const rejected = await post(origin, `/v1/me/runs/${runId}/input`, {
        text: "拒绝",
        client_request_id: "s3",
      });
      assert.equal(rejected.body.status, "rejected");
      const rejectedAgain = await post(origin, `/v1/me/runs/${runId}/input`, {
        text: "拒绝",
        client_request_id: "s3",
      });
      assert.equal(rejectedAgain.body.status, "rejected");
      assert.equal(attempts.filter((item) => item.text === "拒绝").length, 1);

      const uncertain = await post(origin, `/v1/me/runs/${runId}/input`, {
        text: "失败",
        client_request_id: "s4",
      });
      assert.equal(uncertain.body.status, "checking");
      const uncertainAgain = await post(origin, `/v1/me/runs/${runId}/input`, {
        text: "失败",
        client_request_id: "s4",
      });
      assert.equal(uncertainAgain.body.status, "checking");
      assert.equal(attempts.filter((item) => item.text === "失败").length, 1);

      const stopped = await post(origin, `/v1/me/runs/${runId}/stop`, {});
      assert.equal(stopped.status, 201, JSON.stringify(stopped.body));
      await waitForRun(origin, runId, "cancelled");
      const late = await post(origin, `/v1/me/runs/${runId}/input`, {
        text: "来晚了",
        client_request_id: "s5",
      });
      assert.equal(late.status, 409);
      assert.equal(late.body.error.code, "run_not_steerable");
      const kept = await fetch(`${origin}/v1/me/runs/${runId}/inputs/s1`);
      assert.equal(kept.status, 200);
      assert.equal((await kept.json()).status, "delivered");
      const replayAfterStop = await post(origin, `/v1/me/runs/${runId}/input`, {
        text: "接着说",
        client_request_id: "s1",
      });
      assert.equal(replayAfterStop.status, 201, JSON.stringify(replayAfterStop.body));
      assert.equal(replayAfterStop.body.status, "delivered");
      assert.equal(attempts.filter((item) => item.text === "接着说").length, 1);
    } finally {
      await app.close();
      server.close();
    }
  });

  it("keeps an input receipt after the executor goes offline and does not resume twice", async () => {
    const root = await createRoot();
    const attempts = [];
    const server = createServer((request, response) => {
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        const body = text ? JSON.parse(text) : undefined;
        if (request.method === "POST" && request.url === "/v1/runs") {
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({ status: "running", external_run_id: "ext-offline-input" }));
          return;
        }
        const input = request.url?.match(/^\/v1\/runs\/([^/]+)\/input$/);
        if (request.method === "POST" && input) {
          attempts.push({ text: body?.text, request: body });
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({ status: "running", external_run_id: "ext-offline-input" }));
          return;
        }
        const status = request.url?.match(/^\/v1\/runs\/([^/]+)$/);
        if (request.method === "GET" && status) {
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({ status: "running", external_run_id: "ext-offline-input" }));
          return;
        }
        response.statusCode = 404;
        response.end();
      });
    });
    await listen(server);
    const { app, origin } = await startPersonalApi(join(root, "authority.db"), join(root, "blobs"));
    try {
      const installed = await post(origin, "/v1/me/executors", {
        kind: "http",
        name: "Remote agent",
        config: { base_url: `http://127.0.0.1:${server.address().port}` },
      });
      const started = await post(origin, "/v1/me/runs", {
        app_id: "regenic.agent",
        chain_id: "steer-offline",
        executor_id: installed.body.id,
        mode: "interactive",
        task: "Listen",
        client_request_id: "open-offline",
      });
      assert.equal(started.status, 201, JSON.stringify(started.body));
      const runId = started.body.run_id;
      const first = await post(origin, `/v1/me/runs/${runId}/input`, {
        text: "接着说",
        client_request_id: "offline-s1",
      });
      assert.equal(first.status, 201, JSON.stringify(first.body));
      const removed = await fetch(`${origin}/v1/me/executors/${installed.body.id}`, { method: "DELETE" });
      assert.equal(removed.status, 200, await removed.text());
      const kept = await fetch(`${origin}/v1/me/runs/${runId}/inputs/offline-s1`);
      assert.equal(kept.status, 200);
      assert.equal((await kept.json()).status, "delivered");
      const replay = await post(origin, `/v1/me/runs/${runId}/input`, {
        text: "接着说",
        client_request_id: "offline-s1",
      });
      assert.equal(replay.status, 201, JSON.stringify(replay.body));
      assert.equal(replay.body.status, "delivered");
      assert.equal(attempts.length, 1);
      const conflict = await post(origin, `/v1/me/runs/${runId}/input`, {
        text: "换一句",
        client_request_id: "offline-s1",
      });
      assert.equal(conflict.status, 409);
      assert.equal(conflict.body.error.code, "request_conflict");
      assert.equal(attempts.length, 1);
    } finally {
      await app.close();
      server.close();
    }
  });

  it("stores a changed transcript once and reads it after a cursor", async () => {
    const root = await createRoot();
    let transcript = "先看一眼";
    const server = createServer((request, response) => {
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        const external = "ext-items";
        const body = {
          status: "running",
          external_run_id: external,
          transcript: { kind: "assistant", text: transcript, activity: "working" },
        };
        if (request.method === "POST" && (request.url === "/v1/runs" || request.url === `/v1/runs/${external}/input`)) {
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify(body));
          return;
        }
        if (request.method === "GET" && request.url === `/v1/runs/${external}`) {
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify(body));
          return;
        }
        response.statusCode = 404;
        response.end();
      });
    });
    await listen(server);
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const { app, origin } = await startPersonalApi(join(root, "authority.db"), join(root, "blobs"));
    try {
      const installed = await post(origin, "/v1/me/executors", {
        kind: "http",
        name: "Remote agent",
        config: { base_url: baseUrl },
      });
      const started = await post(origin, "/v1/me/runs", {
        app_id: "regenic.agent",
        chain_id: "items",
        executor_id: installed.body.id,
        mode: "interactive",
        task: "Look",
        client_request_id: "open",
      });
      assert.equal(started.status, 201, JSON.stringify(started.body));
      const runId = started.body.run_id;
      const first = await (await fetch(`${origin}/v1/me/runs/${runId}/items`)).json();
      assert.equal(first.items.length, 1);
      assert.equal(first.items[0].kind, "transcript");
      assert.equal(first.items[0].body.text, "先看一眼");
      assert.equal(first.cursor, 1);
      const none = await (await fetch(`${origin}/v1/me/runs/${runId}/items?after=1`)).json();
      assert.deepEqual(none.items, []);
      assert.equal(none.cursor, 1);
      const bad = await fetch(`${origin}/v1/me/runs/${runId}/items?after=later`);
      assert.equal(bad.status, 400);

      transcript = "看完了";
      const follow = await post(origin, `/v1/me/runs/${runId}/input`, {
        text: "继续",
        client_request_id: "more",
      });
      assert.equal(follow.status, 201, JSON.stringify(follow.body));
      const second = await (await fetch(`${origin}/v1/me/runs/${runId}/items?after=1`)).json();
      assert.equal(second.items.length, 1);
      assert.equal(second.items[0].body.text, "看完了");
      const repeat = await post(origin, `/v1/me/runs/${runId}/input`, {
        text: "还是这句",
        client_request_id: "same",
      });
      assert.equal(repeat.status, 201, JSON.stringify(repeat.body));
      const still = await (await fetch(`${origin}/v1/me/runs/${runId}/items?after=${second.cursor}`)).json();
      assert.deepEqual(still.items, []);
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
