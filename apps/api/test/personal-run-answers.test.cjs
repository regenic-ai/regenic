const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const { once } = require("node:events");
const { join } = require("node:path");
const { describe, it } = require("node:test");
const { createRoot, startPersonalApi } = require("./personal-api-harness.cjs");

const PROMPT = {
  prompt_id: "p1",
  presentation: "choice",
  questions: [{
    id: "q",
    prompt: "Pick one",
    options: [{ label: "Yes" }, { label: "No" }],
  }],
};

describe("run question receipts", () => {
  it("answers only the matching run and keeps an unconfirmed receipt", async () => {
    const root = await createRoot();
    const resumes = [];
    const statusReads = [];
    const resumed = new Set();
    let startedCount = 0;
    let failNext = false;
    let snapshot = "full";
    const server = createServer((request, response) => {
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        const body = text ? JSON.parse(text) : undefined;
        if (request.method === "POST" && request.url === "/v1/runs") {
          const external = `ext-${++startedCount}`;
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({
            status: "waiting_human",
            external_run_id: external,
            prompts: [PROMPT],
          }));
          return;
        }
        const resume = request.url?.match(/^\/v1\/runs\/([^/]+)\/resume$/);
        if (request.method === "POST" && resume) {
          const external = decodeURIComponent(resume[1]);
          if (failNext) {
            failNext = false;
            response.statusCode = 500;
            response.end(JSON.stringify({ error: "lost" }));
            return;
          }
          resumes.push({ external, body });
          resumed.add(external);
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({
            status: "completed",
            external_run_id: external,
          }));
          return;
        }
        const status = request.url?.match(/^\/v1\/runs\/([^/]+)$/);
        if (request.method === "GET" && status) {
          const external = decodeURIComponent(status[1]);
          statusReads.push(external);
          const payload = resumed.has(external)
            ? { status: "completed", external_run_id: external }
            : snapshot === "omit"
              ? { status: "waiting_human", external_run_id: external }
              : snapshot === "clear"
                ? { status: "waiting_human", external_run_id: external, prompts: [] }
                : { status: "waiting_human", external_run_id: external, prompts: [PROMPT] };
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify(payload));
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
      const first = await startRun(origin, executorId, "a");
      const second = await startRun(origin, executorId, "b");
      assert.notEqual(first.questions[0].question_id, second.questions[0].question_id);
      assert.equal(first.questions[0].prompt_id, "p1");
      assert.equal(second.questions[0].prompt_id, "p1");

      const legacy = await post(origin, "/v1/me/conversations/prompts", {
        thread_id: "demo:room",
        prompt_id: "p1",
        answers: [{ id: "q", selected: ["Yes"] }],
      });
      assert.equal(legacy.status, 409, JSON.stringify(legacy.body));
      assert.equal(legacy.body.error.code, "execution_observation_conflict");
      assert.equal(resumes.length, 0);

      const wrong = await post(origin, `/v1/me/runs/${first.run_id}/answer`, {
        question_id: second.questions[0].question_id,
        client_request_id: "cross",
        answers: [{ id: "q", selected: ["Yes"] }],
      });
      assert.equal(wrong.status, 409, JSON.stringify(wrong.body));
      assert.equal(wrong.body.error.code, "question_closed");
      assert.equal(resumes.length, 0);

      const answered = await post(origin, `/v1/me/runs/${second.run_id}/answer`, {
        question_id: second.questions[0].question_id,
        client_request_id: "b-1",
        answers: [{ id: "q", selected: ["Yes"] }],
      });
      assert.equal(answered.status, 201, JSON.stringify(answered.body));
      assert.equal(answered.body.status, "accepted");
      assert.equal(resumes.length, 1);
      assert.equal(resumes[0].body.work_item_id, `app-chain:regenic.agent:b`);
      assert.equal(resumes[0].body.answer.prompt_id, "p1");

      const replay = await post(origin, `/v1/me/runs/${second.run_id}/answer`, {
        question_id: second.questions[0].question_id,
        client_request_id: "b-1",
        answers: [{ id: "q", selected: ["Yes"] }],
      });
      assert.equal(replay.status, 201, JSON.stringify(replay.body));
      assert.equal(replay.body.status, "accepted");
      assert.equal(resumes.length, 1);

      const changed = await post(origin, `/v1/me/runs/${second.run_id}/answer`, {
        question_id: second.questions[0].question_id,
        client_request_id: "b-1",
        answers: [{ id: "q", selected: ["No"] }],
      });
      assert.equal(changed.status, 409);
      assert.equal(changed.body.error.code, "request_conflict");

      const late = await post(origin, `/v1/me/runs/${second.run_id}/answer`, {
        question_id: second.questions[0].question_id,
        client_request_id: "b-2",
        answers: [{ id: "q", selected: ["Yes"] }],
      });
      assert.equal(late.status, 409);
      assert.equal(late.body.error.code, "run_not_answerable");
      assert.equal(resumes.length, 1);
      const receipt = await (await fetch(
        `${origin}/v1/me/runs/${second.run_id}/answers/b-1`,
      )).json();
      assert.equal(receipt.status, "accepted");

      const [left, right] = await Promise.all([
        post(origin, `/v1/me/runs/${first.run_id}/answer`, {
          question_id: first.questions[0].question_id,
          client_request_id: "a-1",
          answers: [{ id: "q", selected: ["No"] }],
        }),
        post(origin, `/v1/me/runs/${first.run_id}/answer`, {
          question_id: first.questions[0].question_id,
          client_request_id: "a-2",
          answers: [{ id: "q", selected: ["No"] }],
        }),
      ]);
      const statuses = [left.status, right.status].sort();
      assert.deepEqual(statuses, [201, 409]);
      assert.equal(resumes.length, 2);
      assert.equal(resumes[1].body.work_item_id, "app-chain:regenic.agent:a");

      const third = await startRun(origin, executorId, "c");
      failNext = true;
      const uncertain = await post(origin, `/v1/me/runs/${third.run_id}/answer`, {
        question_id: third.questions[0].question_id,
        client_request_id: "c-1",
        answers: [{ id: "q", selected: ["Yes"] }],
      });
      assert.equal(uncertain.status, 201, JSON.stringify(uncertain.body));
      assert.equal(uncertain.body.status, "checking");
      const again = await post(origin, `/v1/me/runs/${third.run_id}/answer`, {
        question_id: third.questions[0].question_id,
        client_request_id: "c-1",
        answers: [{ id: "q", selected: ["Yes"] }],
      });
      assert.equal(again.body.status, "checking");
      assert.equal(resumes.length, 2);
      const stillOpen = await (await fetch(`${origin}/v1/me/runs/${third.run_id}`)).json();
      assert.equal(stillOpen.questions[0].question_id, third.questions[0].question_id);

      const reads = statusReads.length;
      snapshot = "omit";
      await waitFor(() => statusReads.length > reads);
      await new Promise((resolve) => setTimeout(resolve, 300));
      const kept = await (await fetch(`${origin}/v1/me/runs/${third.run_id}`)).json();
      assert.equal(kept.questions[0].question_id, third.questions[0].question_id);

      snapshot = "clear";
      let closed;
      await waitFor(async () => {
        closed = await (await fetch(`${origin}/v1/me/runs/${third.run_id}`)).json();
        return closed.questions === undefined;
      });
      const stale = await post(origin, `/v1/me/runs/${third.run_id}/answer`, {
        question_id: third.questions[0].question_id,
        client_request_id: "c-2",
        answers: [{ id: "q", selected: ["Yes"] }],
      });
      assert.equal(stale.status, 409);
      assert.equal(stale.body.error.code, "question_closed");
      const oldReceipt = await (await fetch(
        `${origin}/v1/me/runs/${third.run_id}/answers/c-1`,
      )).json();
      assert.equal(oldReceipt.status, "checking");

      snapshot = "full";
      let reopened;
      await waitFor(async () => {
        reopened = await (await fetch(`${origin}/v1/me/runs/${third.run_id}`)).json();
        return Boolean(reopened.questions?.[0]?.question_id)
          && reopened.questions[0].question_id !== third.questions[0].question_id;
      });
      const reused = await post(origin, `/v1/me/runs/${third.run_id}/answer`, {
        question_id: third.questions[0].question_id,
        client_request_id: "c-3",
        answers: [{ id: "q", selected: ["Yes"] }],
      });
      assert.equal(reused.status, 409);
      assert.equal(reused.body.error.code, "question_closed");
      assert.match(reused.body.error.message, new RegExp(reopened.questions[0].question_id));
      assert.equal(resumes.length, 2);
    } finally {
      await app.close();
      server.close();
    }
  });
});

async function startRun(origin, executorId, chainId) {
  const created = await post(origin, "/v1/me/runs", {
    app_id: "regenic.agent",
    chain_id: chainId,
    executor_id: executorId,
    mode: "interactive",
    task: `Ask ${chainId}`,
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.questions.length, 1);
  return created.body;
}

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

async function waitFor(ready) {
  const started = Date.now();
  while (Date.now() - started < 8_000) {
    if (await ready()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("timed out waiting for the executor snapshot");
}

function listen(server) {
  server.listen(0, "127.0.0.1");
  return once(server, "listening");
}
