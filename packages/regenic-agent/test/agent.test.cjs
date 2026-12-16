const assert = require("node:assert/strict");
const { mkdtemp, readFile, readdir } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { describe, it } = require("node:test");
const { PersonalAgent } = require("../dist/agent");
const { selectExecutor } = require("../dist/capabilities");
const { createHttpKernel } = require("../dist/kernel");
const { agentPageHtml, retainCardChoices } = require("../dist/page");
const { startAgentServer } = require("../dist/server");

describe("personal agent", () => {
  it("chooses an executor by capability, not by its label", () => {
    const chosen = selectExecutor([
      { id: "inst-dsh", label: "DSH", interactive: false, steer: false, cancel: false, prompts: true },
      { id: "inst-other", label: "Cursor", interactive: true, steer: false, cancel: true, prompts: true },
    ]);
    assert.equal(chosen.id, "inst-other");
    assert.equal(selectExecutor([chosen], "inst-dsh"), null);
  });

  it("keeps kernel paths inside the kernel client", async () => {
    const sourceDir = join(__dirname, "..", "src");
    const files = await readdir(sourceDir);
    for (const file of files) {
      if (file === "kernel.ts") continue;
      const source = await readFile(join(sourceDir, file), "utf8");
      assert.equal(source.includes("/v1/me"), false, file);
      assert.equal(source.includes("@regenic/"), false, file);
    }
  });

  it("shows three messages immediately and answers them in order", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("一", "c1");
      await agent.postMessage("二", "c2");
      await agent.postMessage("三", "c3");
      const users = agent.snapshot().bubbles.filter((bubble) => bubble.role === "user");
      assert.deepEqual(users.map((bubble) => bubble.body), ["一", "二", "三"]);
      assert.equal(users[0].note, null);
      assert.equal(users[1].note, "这一轮结束后接着处理");
      assert.equal(users[2].note, "这一轮结束后接着处理");
      assert.equal(kernel.starts.length, 1);
      assert.match(kernel.starts[0].task, /一/);
      assert.equal(kernel.starts[0].task.includes("\n二"), false);

      kernel.complete(kernel.starts[0].returned.run_id, "SAY\n收到一");
      await agent.poll();
      kernel.complete(kernel.starts[1].returned.run_id, "SAY\n收到二");
      await agent.poll();
      kernel.complete(kernel.starts[2].returned.run_id, "SAY\n收到三");
      await agent.poll();
      const replies = agent.snapshot().bubbles.filter((bubble) => bubble.body.startsWith("收到"));
      assert.deepEqual(replies.map((bubble) => bubble.body), ["收到一", "收到二", "收到三"]);
      assert.deepEqual(kernel.starts.map((start) => start.chainId), [
        kernel.starts[0].chainId,
        kernel.starts[0].chainId,
        kernel.starts[0].chainId,
      ]);
    } finally {
      agent.close();
    }
  });

  it("continues the same session, then opens a fresh chain after 4am", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-"));
    const kernel = new FakeKernel();
    let now = new Date("2026-12-15T19:00:00.000Z");
    const agent = new PersonalAgent({
      dataDir,
      kernel,
      now: () => now,
    });
    await agent.start();
    try {
      await agent.switchExecutor("inst-b");
      await agent.postMessage("一", "c1");
      kernel.complete(kernel.starts[0].returned.run_id, "SAY\n收到一");
      await agent.poll();
      await agent.postMessage("二", "c2");
      assert.equal(kernel.starts.length, 2);
      assert.equal(kernel.starts[1].continue, true);
      assert.equal(kernel.starts[1].chainId, kernel.starts[0].chainId);
      assert.equal(kernel.starts[1].task.includes("用下面的行首回复"), false);
      assert.equal(kernel.starts[1].task.includes("二"), true);
      kernel.complete(kernel.starts[1].returned.run_id, "SAY\n收到二");
      await agent.poll();
      now = new Date("2026-12-15T21:00:00.000Z");
      await agent.postMessage("三", "c3");
      assert.equal(kernel.starts.length, 3);
      assert.equal(kernel.starts[2].continue, undefined);
      assert.notEqual(kernel.starts[2].chainId, kernel.starts[1].chainId);
      assert.equal(kernel.starts[2].task.includes("用下面的行首回复"), true);
    } finally {
      agent.close();
    }
  });

  it("sends a follow-up into the running turn when the executor can take input", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.switchExecutor("inst-b");
      await agent.postMessage("一", "c1");
      await agent.postMessage("二", "c2");
      assert.equal(kernel.starts.length, 1);
      assert.equal(kernel.inputs.length, 1);
      assert.equal(kernel.inputs[0].text, "二");
      assert.equal(kernel.inputs[0].runId, kernel.starts[0].returned.run_id);
      const second = agent.snapshot().bubbles.find((bubble) => bubble.body === "二");
      assert.equal(second.turn_state, "done");
      assert.equal(second.note, null);
      await agent.poll();
      assert.equal(kernel.inputs.length, 1);
      kernel.steerStatus = "checking";
      await agent.postMessage("三", "c3");
      assert.equal(kernel.inputs.length, 2);
      const third = agent.snapshot().bubbles.find((bubble) => bubble.body === "三");
      assert.equal(third.turn_state, "held");
      assert.equal(third.note, "正在核对");
      await agent.poll();
      assert.equal(kernel.inputs.length, 2);
      kernel.complete(kernel.starts[0].returned.run_id, "SAY\n收到");
      await agent.poll();
      assert.equal(kernel.starts.length, 1);
    } finally {
      agent.close();
    }
  });

  it("shows executor progress on the task and leaves the chat bubble alone", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("汇总一下", "work");
      kernel.complete(kernel.starts[0].returned.run_id, "TASK 汇总发票\n读报销会话\nSAY\n我去汇总");
      await agent.poll();
      const taskRun = kernel.starts[1].returned.run_id;
      kernel.pushItem(taskRun, { seq: 1, kind: "transcript", body: { text: "正在读报销" } });
      await agent.poll();
      assert.equal(agent.snapshot().tasks[0].status_line, "正在读报销");
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body === "正在读报销"), false);
      await agent.poll();
      assert.equal(kernel.itemReads.at(-1).after, 1);
    } finally {
      agent.close();
    }
  });

  it("keeps chatting while a background task is still running", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("汇总一下", "work");
      kernel.complete(kernel.starts[0].returned.run_id, "TASK 汇总发票\n读报销会话\nSAY\n我去汇总");
      await agent.poll();
      assert.equal(kernel.starts.length, 2);
      assert.equal(kernel.starts[1].chainId.startsWith("task-"), true);
      assert.notEqual(kernel.starts[1].chainId, kernel.starts[0].chainId);
      await agent.postMessage("另外问一句", "aside");
      assert.equal(kernel.starts.length, 3);
      assert.equal(kernel.runs.get(kernel.starts[1].returned.run_id).status, "running");
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body === "另外问一句"), true);
      kernel.complete(kernel.starts[1].returned.run_id, "SAY\n合计 200");
      await agent.poll();
      assert.equal(
        agent.snapshot().bubbles.some((bubble) => bubble.body.includes("关于「汇总一下」")),
        true,
      );
    } finally {
      agent.close();
    }
  });

  it("records a remembered line from the protocol", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("记住我周五不在", "mem");
      assert.equal(agent.snapshot().memory.rules, "");
      kernel.complete(kernel.starts[0].returned.run_id, "REMEMBER rule\n我周五不在");
      await agent.poll();
      const snapshot = agent.snapshot();
      assert.match(snapshot.memory.rules, /我周五不在/);
      assert.equal(snapshot.bubbles.some((bubble) => bubble.body === "已记住：我周五不在"), true);
    } finally {
      agent.close();
    }
  });

  it("does not send when the user cancels, and can still answer after a restart", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.postMessage("发给财务", "send");
    kernel.complete(kernel.starts[0].returned.run_id, "SEND demo:room\n本周合计 200");
    await agent.poll();
    const send = agent.snapshot().cards.find((card) => card.type === "send");
    await agent.cancelSend(send.id);
    assert.equal(kernel.replies.length, 0);
    assert.equal(agent.snapshot().cards.find((card) => card.id === send.id).status, "cancelled");

    await agent.postMessage("还有一个问题", "ask");
    const runId = kernel.starts[1].returned.run_id;
    const run = kernel.runs.get(runId);
    run.status = "waiting_human";
    run.questions = [{
      question_id: "q_aaaaaaaaaaaaaaaaaaaaaaaa",
      prompt: "金额对吗？",
      options: ["对"],
      items: [{ id: "q", prompt: "金额对吗？", options: ["对"] }],
    }];
    await agent.poll();
    agent.close();

    const restarted = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await restarted.start();
    const question = restarted.snapshot().cards.find((card) => card.question_id);
    assert.equal(question.status, "open");
    await restarted.answer(question.id, [{ id: "q", selected: ["对"] }]);
    assert.equal(kernel.answers.length, 1);
    assert.equal(kernel.answers[0].runId, runId);
    assert.equal(kernel.answers[0].input.questionId, question.question_id);
    assert.equal(restarted.snapshot().cards.find((card) => card.id === question.id).status, "done");
    restarted.close();
  });

  it("switches the installation id and leaves the label as display only", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.switchExecutor("inst-b");
      await agent.postMessage("你好", "hi");
      assert.equal(kernel.starts[0].executorId, "inst-b");
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.kind === "handover"), true);
    } finally {
      agent.close();
    }
  });

  it("keeps a checked answer when the chat is polled again", () => {
    assert.match(agentPageHtml(), /retainCardChoices\(chat/);
    const yes = {
      value: "Yes",
      checked: true,
      closest(selector) {
        if (selector === "[data-card]") return card;
        if (selector === "[data-question]") return question;
        return null;
      },
    };
    const question = {
      getAttribute(name) {
        return name === "data-question" ? "q" : null;
      },
      querySelectorAll() {
        return [yes];
      },
    };
    const card = {
      getAttribute(name) {
        return name === "data-card" ? "card-1" : null;
      },
      querySelector(selector) {
        return selector === '[data-question="q"]' ? question : null;
      },
    };
    let replaced = 0;
    const chat = {
      markup: null,
      html: "",
      getAttribute(name) {
        return name === "data-markup" ? this.markup : null;
      },
      setAttribute(name, value) {
        if (name === "data-markup") this.markup = value;
      },
      querySelectorAll(selector) {
        return selector === "input:checked" && yes.checked ? [yes] : [];
      },
      querySelector(selector) {
        return selector === '[data-card="card-1"]' ? card : null;
      },
      set innerHTML(value) {
        replaced += 1;
        yes.checked = false;
        this.html = value;
      },
      get innerHTML() {
        return this.html;
      },
    };
    const html = '<div data-card="card-1"></div>';
    retainCardChoices(chat, html);
    assert.equal(replaced, 1);
    assert.equal(yes.checked, true);
    retainCardChoices(chat, html);
    assert.equal(replaced, 1);
    assert.equal(yes.checked, true);
  });

  it("serves the page only to the extension host", async () => {
    const { agent } = await openAgent();
    const server = await startAgentServer({ agent, pageSecret: "page-secret", port: 0, pollMs: 60_000 });
    try {
      const denied = await fetch(`${server.url}/api/state`);
      assert.equal(denied.status, 401);
      const page = await fetch(server.url, { headers: { "x-regenic-page-secret": "page-secret" } });
      assert.match(await page.text(), /交代一件事/);
      const posted = await fetch(`${server.url}/api/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-regenic-page-secret": "page-secret",
        },
        body: JSON.stringify({ text: "在吗", client_id: "web-1" }),
      });
      assert.equal(posted.status, 201);
      const state = await posted.json();
      assert.equal(state.bubbles.some((bubble) => bubble.body === "在吗"), true);
    } finally {
      await server.close();
      agent.close();
    }
  });
});

describe("kernel http client", () => {
  it("maps catalog capabilities and run questions without sharing kernel types", async () => {
    const { createServer } = require("node:http");
    const server = createServer((request, response) => {
      if (request.url === "/v1/me/executors") {
        response.end(JSON.stringify([{
          executor_type: "inst-http",
          label: { literal: "Remote" },
          capabilities: { interactive: true, steer: false, cancel: true, prompts: true },
        }]));
        return;
      }
      response.end(JSON.stringify({
        run_id: "run-1",
        chain_id: "front-1",
        executor_id: "inst-http",
        status: "waiting_human",
        questions: [{
          question_id: "q_bbbbbbbbbbbbbbbbbbbbbbbb",
          prompt: {
            prompt_id: "p1",
            questions: [{ id: "q", prompt: "继续吗？", options: [{ label: "继续" }] }],
          },
        }],
      }));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const kernel = createHttpKernel({
        origin: `http://127.0.0.1:${server.address().port}`,
        personalKey: "key",
      });
      const executors = await kernel.listExecutors();
      assert.equal(executors[0].id, "inst-http");
      assert.equal(executors[0].interactive, true);
      assert.equal(executors[0].steer, false);
      assert.equal(executors[0].continue, false);
      const run = await kernel.getRun("run-1");
      assert.equal(run.questions[0].items[0].options[0], "继续");
    } finally {
      server.close();
    }
  });
});

async function openAgent() {
  const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-"));
  const kernel = new FakeKernel();
  const agent = new PersonalAgent({
    dataDir,
    kernel,
    now: () => new Date("2026-12-16T07:00:00.000Z"),
  });
  await agent.start();
  return { agent, kernel, dataDir };
}

class FakeKernel {
  constructor() {
    this.starts = [];
    this.answers = [];
    this.inputs = [];
    this.itemLog = new Map();
    this.itemReads = [];
    this.replies = [];
    this.steerStatus = "delivered";
    this.runs = new Map();
    this.sequence = 0;
  }

  async listExecutors() {
    return [
      { id: "inst-a", label: "DSH", interactive: true, steer: false, continue: false, cancel: false, prompts: true },
      { id: "inst-b", label: "Cursor", interactive: true, steer: true, continue: true, cancel: true, prompts: true },
    ];
  }

  async startRun(input) {
    const run = {
      run_id: `run-${++this.sequence}`,
      chain_id: input.chainId,
      executor_id: input.executorId,
      status: "running",
      questions: [],
    };
    this.runs.set(run.run_id, run);
    this.starts.push({ ...input, returned: run });
    return run;
  }

  async listItems(runId, after) {
    this.itemReads.push({ runId, after });
    const items = (this.itemLog.get(runId) ?? []).filter((item) => item.seq > after);
    const cursor = items.length > 0 ? items[items.length - 1].seq : after;
    return { items, cursor };
  }

  pushItem(runId, item) {
    const items = this.itemLog.get(runId) ?? [];
    items.push(item);
    this.itemLog.set(runId, items);
  }

  async getRun(runId) {
    const run = this.runs.get(runId);
    if (!run) {
      const error = new Error("missing");
      error.httpStatus = 404;
      error.code = "not_found";
      throw error;
    }
    return run;
  }

  async stopRun(runId) {
    const run = await this.getRun(runId);
    run.status = "cancelled";
    run.remote_stop = "unsupported";
    return run;
  }

  async steerRun(runId, input) {
    this.inputs.push({ runId, ...input });
    return { status: this.steerStatus };
  }

  async getInput(runId, clientRequestId) {
    const found = this.inputs.find((item) => item.runId === runId && item.clientRequestId === clientRequestId);
    return found ? { status: this.steerStatus } : null;
  }

  async answerRun(runId, input) {
    this.answers.push({ runId, input });
    return { status: "accepted" };
  }

  async getAnswer() {
    return null;
  }

  async sendReply(input) {
    this.replies.push(input);
    return { accepted: true };
  }

  complete(runId, summary) {
    const run = this.runs.get(runId);
    run.status = "completed";
    run.summary = summary;
    run.questions = [];
  }

  setQuestions(runId, questions) {
    this.runs.get(runId).questions = questions;
  }
}
