const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const { once } = require("node:events");
const { join } = require("node:path");
const { describe, it } = require("node:test");
const { PersonalAgentContextAccessService } = require("../dist/personal-agent-context-access.service");
const { argumentProblem, unionDeclaredTools, withDeclaredClientTools } = require("../dist/client-tools");
const { createRoot, startPersonalApi } = require("./personal-api-harness.cjs");

describe("client tools", () => {
  it("rejects an empty required list and inherits tools onto a reporting run", () => {
    const ask = {
      name: "ask_user",
      description: "Ask",
      input_schema: {
        type: "object",
        properties: { questions: { type: "array", minItems: 1 } },
        required: ["questions"],
      },
    };
    assert.equal(argumentProblem(ask, { questions: [] }), "questions");
    assert.equal(argumentProblem(ask, { questions: [{ prompt: "继续？" }] }), undefined);
    const inherited = withDeclaredClientTools(
      { report_to: { app_id: "regenic.agent", session_id: "bubble-1" } },
      [ask],
    );
    assert.deepEqual(inherited.client_tools, [ask]);
    const send = { name: "ask_user", description: "Other", input_schema: { type: "object" } };
    assert.deepEqual(unionDeclaredTools([[ask], [send]]), []);
    assert.deepEqual(unionDeclaredTools([[ask], [{ input_schema: ask.input_schema, description: ask.description, name: ask.name }]]), [ask]);
  });

  it("records a waiting call, replays the same result, and resumes once", async () => {
    const root = await createRoot();
    const inputs = [];
    const server = createServer((request, response) => {
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        const body = text ? JSON.parse(text) : undefined;
        const external = "ext-client";
        if (request.method === "POST" && request.url === `/v1/runs/${external}/input`) {
          inputs.push(body?.text ?? "");
        }
        if (
          request.method === "POST" && (request.url === "/v1/runs" || request.url === `/v1/runs/${external}/input`)
          || request.method === "GET" && request.url === `/v1/runs/${external}`
        ) {
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({ status: "running", external_run_id: external }));
          return;
        }
        response.statusCode = 404;
        response.end();
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { app, origin } = await startPersonalApi(join(root, "authority.db"), join(root, "blobs"));
    try {
      const capability = await (await fetch(`${origin}/v1/me/client-tools`)).json();
      assert.equal(capability.capability, "client_tools_v1");

      const installed = await post(origin, "/v1/me/executors", {
        kind: "http",
        name: "Remote agent",
        config: { base_url: `http://127.0.0.1:${server.address().port}` },
      });
      assert.equal(installed.status, 201, JSON.stringify(installed.body));

      const started = await post(origin, "/v1/me/runs", {
        app_id: "regenic.agent",
        chain_id: "client",
        executor_id: installed.body.id,
        mode: "interactive",
        task: "Ask then send",
        client_request_id: "req-client",
        client_tools: [{
          name: "send_message",
          description: "Send after the user confirms.",
          input_schema: {
            type: "object",
            additionalProperties: false,
            properties: { thread_id: { type: "string" }, text: { type: "string" } },
            required: ["thread_id", "text"],
          },
        }, {
          name: "ask_user",
          description: "Ask the user.",
          input_schema: {
            type: "object",
            additionalProperties: false,
            properties: { questions: { type: "array", minItems: 1 } },
            required: ["questions"],
          },
        }],
      });
      assert.equal(started.status, 201, JSON.stringify(started.body));
      const runId = started.body.run_id;
      const token = app.get(PersonalAgentContextAccessService).runToken(runId);

      const listed = await mcp(origin, token, "tools/list");
      assert.equal(listed.body.result.tools.some((tool) => tool.name === "send_message"), true);

      const incomplete = await mcp(origin, token, "tools/call", {
        name: "send_message",
        arguments: { thread_id: "demo:room" },
      });
      assert.equal(incomplete.body.result.isError, true);
      assert.match(JSON.stringify(incomplete.body), /send_message needs text/);
      const emptyAsk = await mcp(origin, token, "tools/call", {
        name: "ask_user",
        arguments: { questions: [] },
      });
      assert.equal(emptyAsk.body.result.isError, true);
      assert.match(JSON.stringify(emptyAsk.body), /ask_user needs questions/);
      const stillRunning = await (await fetch(`${origin}/v1/me/runs/${runId}`)).json();
      assert.equal(stillRunning.pending_calls, undefined);

      const waiting = await callTool(origin, token, "send_message", {
        thread_id: "demo:room",
        text: "本周报销合计 200 元",
      });
      assert.equal(waiting.status, "waiting");
      assert.match(waiting.call_id, /^call-/);

      const again = await callTool(origin, token, "send_message", {
        thread_id: "demo:room",
        text: "本周报销合计 200 元",
      });
      assert.equal(again.call_id, waiting.call_id);

      const snapshot = await waitForRun(origin, runId, "waiting_human");
      assert.equal(snapshot.pending_calls.length, 1);
      assert.equal(snapshot.pending_calls[0].call_id, waiting.call_id);
      assert.equal(snapshot.pending_calls[0].name, "send_message");
      const listedCalls = await (await fetch(`${origin}/v1/me/client-calls`)).json();
      assert.equal(listedCalls.calls.some((call) => call.call_id === waiting.call_id), true);

      const answered = await post(origin, `/v1/me/runs/${runId}/answer`, {
        call_id: waiting.call_id,
        client_request_id: "ans-1",
        result: { status: "sent" },
      });
      assert.equal(answered.status, 201, JSON.stringify(answered.body));
      assert.equal(answered.body.status, "accepted");

      const replay = await post(origin, `/v1/me/runs/${runId}/answer`, {
        call_id: waiting.call_id,
        client_request_id: "ans-1",
        result: { status: "sent" },
      });
      assert.equal(replay.status, 201, JSON.stringify(replay.body));

      const conflict = await post(origin, `/v1/me/runs/${runId}/answer`, {
        call_id: waiting.call_id,
        client_request_id: "ans-2",
        result: { status: "declined" },
      });
      assert.equal(conflict.status, 409);

      const resumed = await waitForRun(origin, runId, "running");
      assert.equal(resumed.pending_calls, undefined);
      assert.equal(inputs.length, 1);
      assert.match(inputs[0], /send_message/);
      assert.match(inputs[0], /sent/);

      const againWaiting = await callTool(origin, token, "send_message", {
        thread_id: "demo:room",
        text: "第二次",
      });
      await waitForRun(origin, runId, "waiting_human");
      const secondAnswer = await post(origin, `/v1/me/runs/${runId}/answer`, {
        call_id: againWaiting.call_id,
        client_request_id: "ans-3",
        result: { status: "declined" },
      });
      assert.equal(secondAnswer.status, 201, JSON.stringify(secondAnswer.body));
      await waitForRun(origin, runId, "running");
      assert.equal(inputs.length, 2);
      assert.equal(inputs[1].includes(waiting.call_id), false);
      assert.match(inputs[1], /declined/);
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
  return { status: response.status, body: text ? JSON.parse(text) : undefined };
}

async function mcp(origin, token, method, params) {
  const response = await fetch(`${origin}/v1/agent/context/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
  });
  return { status: response.status, body: await response.json() };
}

async function callTool(origin, token, name, args) {
  const listed = await mcp(origin, token, "tools/call", { name, arguments: args });
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.equal(listed.body.result.isError, undefined, JSON.stringify(listed.body));
  return listed.body.result.structuredContent;
}

async function waitForRun(origin, id, status) {
  const started = Date.now();
  let last;
  while (Date.now() - started < 8_000) {
    last = await (await fetch(`${origin}/v1/me/runs/${id}`)).json();
    if (last.status === status) return last;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`run ${id} stayed ${last?.status}: ${JSON.stringify(last)}`);
}
