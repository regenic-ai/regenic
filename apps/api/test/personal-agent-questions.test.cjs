const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const { once } = require("node:events");
const { mkdir } = require("node:fs/promises");
const { join } = require("node:path");
const { describe, it } = require("node:test");
const { PersonalAgent } = require("../../../packages/regenic-agent/dist/agent");
const { createHttpKernel } = require("../../../packages/regenic-agent/dist/kernel");
const { createRoot, startPersonalApi, PERSONAL_API_KEY } = require("./personal-api-harness.cjs");

/**
 * Shapes that actually arrive at the kernel. DSH omits options on a free-text
 * question and sets multi_select without allow_custom. HTTP passes allow_custom
 * through on the prompt question.
 */
const SINGLE = {
  prompt_id: "p-single",
  presentation: "choice",
  questions: [{
    id: "q",
    prompt: "继续吗？",
    options: [{ label: "继续" }],
  }],
};
const MULTI = {
  prompt_id: "p-multi",
  presentation: "choice",
  questions: [{
    id: "q",
    prompt: "要哪些？",
    options: [{ label: "发票" }, { label: "行程" }],
    multi_select: true,
  }],
};
const FREE = {
  prompt_id: "p-free",
  presentation: "choice",
  questions: [{ id: "q", prompt: "补充一句" }],
};
const CUSTOM = {
  prompt_id: "p-custom",
  presentation: "choice",
  questions: [{
    id: "q",
    prompt: "金额对吗？",
    options: [{ label: "对" }],
    allow_custom: true,
  }],
};

describe("personal agent questions through a real executor", () => {
  it("answers single, multi, free-text, and custom prompts the executor returns", async () => {
    const root = await createRoot();
    const resumes = [];
    const runs = new Map();
    const byKey = new Map();
    let sequence = 0;
    const server = createServer((request, response) => {
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        const body = text ? JSON.parse(text) : {};
        response.setHeader("content-type", "application/json");
        if (request.method === "POST" && request.url === "/v1/runs") {
          const key = request.headers["idempotency-key"];
          if (key && byKey.has(String(key))) {
            response.end(JSON.stringify(byKey.get(String(key))));
            return;
          }
          const external = `ext-${++sequence}`;
          const payload = {
            status: "waiting_human",
            external_run_id: external,
            agent_thread_id: "sess-1",
            prompts: [promptFor(body.task_instruction)],
          };
          runs.set(external, payload);
          if (key) byKey.set(String(key), payload);
          response.end(JSON.stringify(payload));
          return;
        }
        const resume = request.url?.match(/^\/v1\/runs\/([^/]+)\/resume$/);
        if (request.method === "POST" && resume) {
          const external = decodeURIComponent(resume[1]);
          resumes.push(body);
          const payload = {
            status: "completed",
            external_run_id: external,
            prompts: [],
            result: { summary: "SAY\n收到" },
          };
          runs.set(external, payload);
          response.end(JSON.stringify(payload));
          return;
        }
        const input = request.url?.match(/^\/v1\/runs\/([^/]+)\/input$/);
        if (request.method === "POST" && input) {
          const external = decodeURIComponent(input[1]);
          response.end(JSON.stringify(runs.get(external) ?? { status: "running", external_run_id: external }));
          return;
        }
        const status = request.url?.match(/^\/v1\/runs\/([^/]+)$/);
        if (request.method === "GET" && status) {
          const external = decodeURIComponent(status[1]);
          const payload = runs.get(external);
          if (!payload) {
            response.statusCode = 404;
            response.end(JSON.stringify({ error: "missing" }));
            return;
          }
          response.end(JSON.stringify(payload));
          return;
        }
        response.statusCode = 404;
        response.end(JSON.stringify({ error: "not_found" }));
      });
    });
    await listen(server);
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const { app, origin } = await startPersonalApi(join(root, "authority.db"), join(root, "blobs"));
    const agentDir = join(root, "agent");
    await mkdir(agentDir, { recursive: true });
    const agent = new PersonalAgent({
      dataDir: agentDir,
      kernel: createHttpKernel({ origin, personalKey: PERSONAL_API_KEY }),
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    try {
      const installed = await post(origin, "/v1/me/executors", {
        kind: "http",
        name: "Remote agent",
        config: { base_url: baseUrl },
      });
      assert.equal(installed.status, 201, JSON.stringify(installed.body));
      await agent.start();

      await answerQuestion(agent, origin, "CASE-SINGLE", "single", {
        multi: false,
        custom: false,
        options: ["继续"],
        selected: ["继续"],
      });
      assert.deepEqual(lastAnswer(resumes).selected, ["继续"]);
      assert.equal(lastAnswer(resumes).custom, undefined);

      await answerQuestion(agent, origin, "CASE-MULTI", "multi", {
        multi: true,
        custom: false,
        options: ["发票", "行程"],
        selected: ["发票", "行程"],
      });
      assert.deepEqual(lastAnswer(resumes).selected, ["发票", "行程"]);

      await answerQuestion(agent, origin, "CASE-FREE", "free", {
        multi: false,
        custom: true,
        options: [],
        customText: "下周一",
      });
      assert.equal(lastAnswer(resumes).custom, "下周一");
      assert.deepEqual(lastAnswer(resumes).selected, []);

      await answerQuestion(agent, origin, "CASE-CUSTOM", "custom", {
        multi: false,
        custom: true,
        options: ["对"],
        customText: "改成 300",
      });
      assert.equal(lastAnswer(resumes).custom, "改成 300");
      assert.deepEqual(lastAnswer(resumes).selected, []);
      assert.equal(resumes.length, 4);
      assert.equal(resumes.every((item) => item.answer?.prompt_id), true);
    } finally {
      agent.close();
      await app.close();
      server.close();
    }
  });
});

function promptFor(task) {
  const text = typeof task === "string" ? task : "";
  if (text.includes("CASE-MULTI")) return MULTI;
  if (text.includes("CASE-FREE")) return FREE;
  if (text.includes("CASE-CUSTOM")) return CUSTOM;
  return SINGLE;
}

function lastAnswer(resumes) {
  const answer = resumes.at(-1)?.answer?.answers?.[0];
  assert.ok(answer, "executor resume did not receive an answer");
  return answer;
}

async function answerQuestion(agent, origin, text, clientId, expected) {
  await agent.postMessage(text, clientId);
  const card = agent.snapshot().cards.find((item) => item.type === "question" && item.status === "open");
  assert.ok(card, `${text} did not open a question card`);
  const item = card.payload.items[0];
  assert.equal(item.multi, expected.multi, text);
  assert.equal(item.custom, expected.custom, text);
  assert.deepEqual(item.options, expected.options, text);
  assert.match(card.question_id, /^q_[0-9a-f]{24}$/);
  const view = await (await fetch(`${origin}/v1/me/runs/${card.run_id}`)).json();
  assert.equal(view.questions[0].question_id, card.question_id);
  await agent.answer(card.id, [{
    id: item.id,
    selected: expected.selected ?? [],
    ...(expected.customText ? { custom: expected.customText } : {}),
  }]);
  assert.equal(agent.snapshot().cards.find((entry) => entry.id === card.id).status, "done");
  await waitUntilDone(agent, clientId);
}

async function waitUntilDone(agent, clientId) {
  const started = Date.now();
  while (Date.now() - started < 8_000) {
    await agent.poll();
    const bubble = agent.snapshot().bubbles.find((item) => item.client_id === clientId);
    if (bubble?.turn_state === "done") return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`turn ${clientId} did not finish`);
}

async function post(origin, path, body) {
  const response = await fetch(`${origin}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : undefined };
}

function listen(server) {
  server.listen(0, "127.0.0.1");
  return once(server, "listening");
}
