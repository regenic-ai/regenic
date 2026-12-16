const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } = require("node:fs");
const { mkdtemp, readFile, readdir, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { describe, it } = require("node:test");
const { PersonalAgent } = require("../dist/agent");
const { selectExecutor } = require("../dist/capabilities");
const { createHttpKernel, KernelRequestError } = require("../dist/kernel");
const { dropStoredOutgoing, readOutgoing, rememberOutgoing } = require("../dist/outbox");
const { agentPageHtml, retainCardChoices } = require("../dist/page");
const { validateAnswers } = require("../dist/questions");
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

  it("keeps a checked or typed answer when the chat is polled again", () => {
    const page = agentPageHtml();
    assert.match(page, /retainCardChoices\(chat/);
    assert.match(page, /validateAnswers\(/);
    const composer = page.slice(page.indexOf("onsubmit = "), page.indexOf("chat.onclick"));
    const fetchAt = composer.indexOf("await fetch");
    const clearAt = composer.indexOf('draft.value = ""');
    assert.ok(clearAt > 0 && fetchAt > clearAt);
    assert.equal(page.includes("localStorage"), false);
    assert.match(page, /if \(!text \|\| !ready\) return/);
    assert.match(page, /sendButton\.disabled = false/);
    assert.match(composer, /outgoing\.push\(\{/);
    assert.match(composer, /void deliverQueue\(\)/);
    assert.match(page, /pagehide/);
    assert.match(page, /keepalive: true/);
    assert.equal(composer.includes("reassigned"), false);
    assert.equal(composer.includes("sending"), false);
    assert.match(composer, /client_id: item\.clientId/);
    assert.equal(composer.includes("seq:"), false);
    assert.match(page, /没有发出去，重试/);
    assert.match(page, /等前面的消息/);
    assert.match(page, /正在保存/);
    assert.match(page, /已交给应用/);
    assert.match(page, /data-act="stop"/);
    assert.match(page, /\/api\/tasks\//);
    assert.match(page, /正在发送/);
    assert.match(page, /结果还没确认/);
    assert.match(page, /查看原会话/);
    assert.match(page, /openRecord\(\{ target: "thread"/);
    const answerClick = page.slice(page.indexOf("chat.onclick"), page.indexOf("async function refresh"));
    const hintAt = answerClick.indexOf("note.textContent");
    const stopAt = answerClick.indexOf("return;", hintAt);
    const submitAt = answerClick.indexOf("await fetch(path");
    assert.ok(hintAt > 0 && stopAt > hintAt && stopAt < submitAt);
    assert.match(page, /"checkbox" : "radio"/);
    assert.match(page, /data-custom/);
    assert.match(page, /正在核对/);
    assert.match(page, /已收到，正在继续任务/);
    const yes = {
      value: "Yes",
      checked: true,
      getAttribute() {
        return null;
      },
      closest(selector) {
        if (selector === "[data-card]") return card;
        if (selector === "[data-question]") return question;
        return null;
      },
    };
    const note = {
      value: "补充",
      checked: false,
      getAttribute(name) {
        return name === "data-custom" ? "" : null;
      },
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
      querySelector(selector) {
        return selector === "input[data-custom]" ? note : null;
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
        return selector === "input" ? [yes, note] : [];
      },
      querySelector(selector) {
        return selector === '[data-card="card-1"]' ? card : null;
      },
      set innerHTML(value) {
        replaced += 1;
        yes.checked = false;
        note.value = "";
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
    assert.equal(note.value, "补充");
    retainCardChoices(chat, html);
    assert.equal(replaced, 1);
    assert.equal(yes.checked, true);
    assert.equal(note.value, "补充");
  });

  it("serves the page only to the extension host", async () => {
    const { agent } = await openAgent();
    const server = await startAgentServer({ agent, pageSecret: "page-secret", port: 0, pollMs: 60_000 });
    try {
      const denied = await fetch(`${server.url}/api/state`);
      assert.equal(denied.status, 401);
      const page = await fetch(server.url, { headers: { "x-regenic-page-secret": "page-secret" } });
      const html = await page.text();
      assert.match(html, /交代一件事/);
      assert.match(html, /"checkbox" : "radio"/);
      assert.match(html, /data-custom/);
      assert.match(html, /正在核对/);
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

  it("keeps an empty answer on the card until the user picks one", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("还有一个问题", "ask");
      const run = kernel.runs.get(kernel.starts[0].returned.run_id);
      run.status = "waiting_human";
      run.questions = [{
        question_id: "q_aaaaaaaaaaaaaaaaaaaaaaaa",
        prompt: "金额对吗？",
        options: ["对"],
        items: [{ id: "q", prompt: "金额对吗？", options: ["对"], multi: false, custom: false }],
      }];
      await agent.poll();
      const card = agent.snapshot().cards.find((item) => item.question_id);
      await assert.rejects(() => agent.answer(card.id, [{ id: "q", selected: [] }]), /请选择一个/);
      assert.equal(kernel.answers.length, 0);
      const held = agent.snapshot().cards.find((item) => item.id === card.id);
      assert.equal(held.status, "open");
      assert.equal(held.payload.notice, "请选择一个");
      await agent.answer(card.id, [{ id: "q", selected: ["对"] }]);
      assert.equal(kernel.answers.length, 1);
      assert.equal(kernel.answers[0].input.answers[0].selected[0], "对");
      assert.equal(agent.snapshot().cards.find((item) => item.id === card.id).status, "done");
    } finally {
      agent.close();
    }
  });

  it("reopens a rejected answer and only holds the card when delivery is unknown", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("还有一个问题", "ask");
      const run = kernel.runs.get(kernel.starts[0].returned.run_id);
      run.status = "waiting_human";
      run.questions = [{
        question_id: "q_aaaaaaaaaaaaaaaaaaaaaaaa",
        prompt: "金额对吗？",
        options: ["对"],
        items: [{ id: "q", prompt: "金额对吗？", options: ["对"], multi: false, custom: false }],
      }];
      await agent.poll();
      const card = agent.snapshot().cards.find((item) => item.question_id);
      kernel.answerError = new KernelRequestError(400, "invalid_config", "An answer needs a selection or custom text");
      await agent.answer(card.id, [{ id: "q", selected: ["对"] }]);
      const rejected = agent.snapshot().cards.find((item) => item.id === card.id);
      assert.equal(rejected.status, "open");
      assert.equal(rejected.client_request_id, null);
      assert.match(rejected.payload.notice, /selection or custom text/);
      assert.equal(kernel.answers.length, 1);
      await agent.answer(card.id, [{ id: "q", selected: ["对"] }]);
      assert.equal(kernel.answers.length, 2);
      assert.notEqual(kernel.answers[0].input.clientRequestId, kernel.answers[1].input.clientRequestId);
      assert.equal(agent.snapshot().cards.find((item) => item.id === card.id).status, "done");
      kernel.complete(kernel.starts[0].returned.run_id, "SAY\n好");
      await agent.poll();

      await agent.postMessage("再问一次", "ask-2");
      const second = kernel.runs.get(kernel.starts[1].returned.run_id);
      second.status = "waiting_human";
      second.questions = [{
        question_id: "q_bbbbbbbbbbbbbbbbbbbbbbbb",
        prompt: "金额对吗？",
        options: ["对"],
        items: [{ id: "q", prompt: "金额对吗？", options: ["对"], multi: false, custom: false }],
      }];
      await agent.poll();
      const again = agent.snapshot().cards.find((item) => item.question_id === "q_bbbbbbbbbbbbbbbbbbbbbbbb");
      kernel.answerError = new KernelRequestError(502, "unavailable", "连接中断");
      await agent.answer(again.id, [{ id: "q", selected: ["对"] }]);
      const checking = agent.snapshot().cards.find((item) => item.id === again.id);
      assert.equal(checking.status, "checking");
      assert.equal(checking.client_request_id, kernel.answers.at(-1).input.clientRequestId);
      const sent = kernel.answers.length;
      await agent.answer(again.id, [{ id: "q", selected: ["不对"] }]);
      await agent.poll();
      assert.equal(kernel.answers.length, sent);
      assert.equal(agent.snapshot().cards.find((item) => item.id === again.id).status, "checking");
    } finally {
      agent.close();
    }
  });

  it("submits free text and an optional custom answer", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("补充一下", "free");
      const run = kernel.runs.get(kernel.starts[0].returned.run_id);
      run.status = "waiting_human";
      run.questions = [{
        question_id: "q_cccccccccccccccccccccccc",
        prompt: "补充说明",
        options: [],
        items: [{ id: "note", prompt: "补充说明", options: [], multi: false, custom: true }],
      }];
      await agent.poll();
      const card = agent.snapshot().cards.find((item) => item.question_id);
      await assert.rejects(() => agent.answer(card.id, [{ id: "note", selected: [] }]), /请填写回答/);
      assert.equal(kernel.answers.length, 0);
      await agent.answer(card.id, [{ id: "note", selected: [], custom: "下周一" }]);
      assert.equal(kernel.answers[0].input.answers[0].custom, "下周一");
      assert.equal(agent.snapshot().cards.find((item) => item.id === card.id).status, "done");
      kernel.complete(kernel.starts[0].returned.run_id, "SAY\n记下了");
      await agent.poll();

      await agent.postMessage("也可以自己写", "custom");
      const other = kernel.runs.get(kernel.starts[1].returned.run_id);
      other.status = "waiting_human";
      other.questions = [{
        question_id: "q_dddddddddddddddddddddddd",
        prompt: "金额对吗？",
        options: ["对"],
        items: [{ id: "q", prompt: "金额对吗？", options: ["对"], multi: false, custom: true }],
      }];
      await agent.poll();
      const custom = agent.snapshot().cards.find((item) => item.question_id === "q_dddddddddddddddddddddddd");
      await agent.answer(custom.id, [{ id: "q", selected: [], custom: "改成 300" }]);
      assert.equal(kernel.answers.at(-1).input.answers[0].custom, "改成 300");
      assert.equal(agent.snapshot().cards.find((item) => item.id === custom.id).status, "done");
    } finally {
      agent.close();
    }
  });

  it("continues each background task from its own question, including after a restart", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.postMessage("两件事", "c1");
    kernel.complete(kernel.starts[0].returned.run_id, "TASK 报销汇总\n汇总发票\nTASK 订房\n选酒店");
    await agent.poll();
    const invoice = kernel.starts.find((item) => item.task.includes("汇总发票"));
    const room = kernel.starts.find((item) => item.task.includes("选酒店"));
    kernel.complete(invoice.returned.run_id, "ASK\n确认发票？\n- 确认\n- 退回");
    kernel.complete(room.returned.run_id, "ASK\n选房型？\n- 大床\n- 双床");
    await agent.poll();
    const cards = agent.snapshot().cards.filter((card) => card.type === "question");
    const invoiceCard = cards.find((card) => card.payload.items[0].prompt === "确认发票？");
    const roomCard = cards.find((card) => card.payload.items[0].prompt === "选房型？");
    assert.equal(agent.snapshot().bubbles.find((bubble) => bubble.id === roomCard.bubble_id).body, "订房需要你确认");
    assert.equal(agent.snapshot().tasks.find((task) => task.title === "订房").status_line, "等你回复");

    await agent.answer(roomCard.id, [{ id: "choice", selected: ["大床"] }]);
    const roomStarts = kernel.starts.filter((item) => item.chainId === room.chainId);
    assert.equal(roomStarts.length, 2);
    assert.match(roomStarts[1].task, /答案：大床/);
    assert.equal(roomStarts[1].executorId, room.executorId);
    assert.equal(kernel.starts.filter((item) => item.chainId === invoice.chainId).length, 1);
    assert.equal(agent.snapshot().cards.find((card) => card.id === roomCard.id).status, "done");
    assert.equal(agent.snapshot().tasks.find((task) => task.title === "订房").status_line, "正在继续");
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.role === "user" && bubble.body.includes("大床")), false);

    kernel.failNextStart = true;
    await agent.answer(invoiceCard.id, [{ id: "choice", selected: ["确认"] }]);
    const pending = agent.snapshot().cards.find((card) => card.id === invoiceCard.id);
    assert.equal(pending.status, "continuing");
    assert.match(pending.payload.notice, /连接中断/);
    assert.equal(kernel.starts.filter((item) => item.chainId === invoice.chainId).length, 1);
    agent.close();

    const restarted = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await restarted.start();
    const invoiceFollow = kernel.starts.find((item) => item.clientRequestId === pending.client_request_id);
    assert.equal(invoiceFollow.chainId, invoice.chainId);
    assert.match(invoiceFollow.task, /答案：确认/);
    assert.equal(kernel.starts.filter((item) => item.chainId === room.chainId).length, 2);
    assert.equal(restarted.snapshot().cards.find((card) => card.id === invoiceCard.id).status, "done");
    assert.equal(restarted.snapshot().cards.find((card) => card.id === roomCard.id).status, "done");
    assert.deepEqual(
      restarted.snapshot().bubbles.filter((bubble) => bubble.role === "user").map((bubble) => bubble.body),
      ["两件事"],
    );
    restarted.close();
  });

  it("finishes a summary after a restart when the first attempt stopped halfway", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.postMessage("汇总一下", "work");
    kernel.complete(
      kernel.starts[0].returned.run_id,
      "SAY\n我去汇总\nTASK 报销\n汇总发票\nREMEMBER rule\n我周五不在",
    );
    kernel.failNextStart = true;
    await agent.poll();
    assert.equal(agent.snapshot().bubbles.filter((bubble) => bubble.body === "我去汇总").length, 1);
    assert.equal(agent.snapshot().memory.rules, "");
    assert.equal(kernel.starts.length, 1);
    assert.equal(agent.snapshot().bubbles.find((bubble) => bubble.client_id === "work").turn_state, "running");
    agent.close();

    const restarted = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await restarted.start();
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.body === "我去汇总").length, 1);
    assert.equal((restarted.snapshot().memory.rules.match(/我周五不在/g) ?? []).length, 1);
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.body === "已记住：我周五不在").length, 1);
    assert.equal(kernel.starts.length, 2);
    assert.equal(kernel.starts[1].chainId.startsWith("task-"), true);
    assert.match(kernel.starts[1].task, /汇总发票/);
    assert.equal(restarted.snapshot().tasks.length, 1);
    assert.equal(restarted.snapshot().bubbles.find((bubble) => bubble.client_id === "work").turn_state, "done");
    await restarted.poll();
    assert.equal(kernel.starts.length, 2);
    assert.equal((restarted.snapshot().memory.rules.match(/我周五不在/g) ?? []).length, 1);
    restarted.close();
  });

  it("holds the next message until a failed result has been applied", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("汇总一下", "work");
      await agent.postMessage("接着问", "next");
      kernel.complete(
        kernel.starts[0].returned.run_id,
        "SAY\n我去汇总\nTASK 报销\n汇总发票\nREMEMBER rule\n我周五不在",
      );
      kernel.failNextStart = true;
      await agent.poll();
      assert.equal(kernel.starts.length, 1);
      assert.equal(agent.snapshot().memory.rules, "");
      const waiting = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "next");
      const current = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "work");
      assert.equal(waiting.turn_state, "pending");
      assert.match(waiting.note, /等上一轮结果写完/);
      assert.match(current.note, /结果还没写完/);
      await agent.poll();
      assert.equal(kernel.starts.length, 3);
      assert.equal(kernel.starts[1].chainId.startsWith("task-"), true);
      assert.match(kernel.starts[2].task, /接着问/);
      assert.match(kernel.starts[2].task, /我周五不在/);
      assert.equal(agent.snapshot().bubbles.find((bubble) => bubble.client_id === "next").turn_state, "running");
    } finally {
      agent.close();
    }
  });

  it("retries a background task with the request saved before the first send", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    try {
      await agent.postMessage("汇总一下", "work");
      kernel.complete(kernel.starts[0].returned.run_id, "TASK 报销\n汇总发票");
      kernel.loseNextStart = true;
      await agent.poll();
      assert.equal(kernel.starts.length, 2);
      const saved = JSON.parse(agent.snapshot().tasks[0].start_request);
      assert.equal(saved.task, kernel.starts[1].task);
      assert.equal(saved.executorId, "inst-a");
      assert.equal(saved.chainId, kernel.starts[1].chainId);
      assert.equal(saved.clientRequestId, kernel.starts[1].clientRequestId);
      await writeFile(join(dataDir, "rules.md"), "临时改掉的规则\n");
      await agent.switchExecutor("inst-b");
      await agent.poll();
      assert.equal(kernel.starts.length, 2);
      assert.equal(kernel.starts[1].executorId, "inst-a");
      assert.equal(kernel.starts[1].task, saved.task);
      assert.equal(kernel.starts[1].task.includes("临时改掉的规则"), false);
      assert.equal(agent.snapshot().tasks[0].run_id, kernel.starts[1].returned.run_id);
    } finally {
      agent.close();
    }
  });

  it("waits to continue a protocol question until the result that asked is applied", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("汇总一下", "work");
      const front = kernel.starts[0];
      kernel.complete(
        front.returned.run_id,
        "ASK\n要记住吗\n- 要\n- 不要\nTASK 报销\n汇总发票\nREMEMBER rule\n我周五不在",
      );
      kernel.failNextStart = true;
      await agent.poll();
      const card = agent.snapshot().cards.find((item) => item.type === "question");
      await agent.answer(card.id, [{ id: "choice", selected: ["要"] }]);
      assert.equal(kernel.starts.length, 1);
      assert.equal(agent.snapshot().cards.find((item) => item.id === card.id).status, "continuing");
      assert.match(agent.snapshot().cards.find((item) => item.id === card.id).payload.notice, /结果还没写完/);
      await agent.poll();
      const follow = kernel.starts.find((item) => item.chainId === front.chainId && item !== front);
      assert.match(follow.task, /答案：要/);
      assert.match(follow.task, /我周五不在/);
      assert.equal(agent.snapshot().cards.find((item) => item.id === card.id).status, "done");
    } finally {
      agent.close();
    }
  });

  it("retries a front turn with the request saved before the first send", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    try {
      await agent.postMessage("一", "c1");
      kernel.complete(kernel.starts[0].returned.run_id, "SAY\n收到一");
      await agent.poll();
      kernel.loseNextStart = true;
      await agent.postMessage("二", "c2");
      assert.equal(kernel.starts.length, 2);
      const second = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "c2");
      assert.equal(second.turn_state, "pending");
      assert.match(second.note, /还没发出去，正在重试/);
      const saved = kernel.starts[1].task;
      await writeFile(join(dataDir, "rules.md"), "临时改掉的规则\n");
      await agent.switchExecutor("inst-b");
      await agent.poll();
      assert.equal(kernel.starts.length, 2);
      assert.equal(kernel.starts[1].executorId, "inst-a");
      assert.equal(kernel.starts[1].chainId, kernel.starts[0].chainId);
      assert.equal(kernel.starts[1].task, saved);
      assert.equal(kernel.starts[1].task.includes("临时改掉的规则"), false);
      assert.equal(agent.snapshot().bubbles.find((bubble) => bubble.client_id === "c2").turn_state, "running");
    } finally {
      agent.close();
    }
  });

  it("links a front run again when the process stopped after marking the message running", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.postMessage("在吗", "c1");
    assert.equal(kernel.starts.length, 1);
    agent.close();
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(join(dataDir, "agent.db"));
    db.prepare(`DELETE FROM runs`).run();
    db.close();
    const restarted = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await restarted.start();
    assert.equal(kernel.starts.length, 1);
    assert.equal(restarted.snapshot().bubbles.find((bubble) => bubble.client_id === "c1").turn_state, "running");
    kernel.complete(kernel.starts[0].returned.run_id, "SAY\n在的");
    await restarted.poll();
    assert.equal(restarted.snapshot().bubbles.some((bubble) => bubble.body === "在的"), true);
    restarted.close();
  });

  it("keeps chatting and continues another task while one task result is stuck", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("两件事", "c1");
      kernel.complete(kernel.starts[0].returned.run_id, "TASK 报销\n汇总发票\nTASK 订房\n选酒店");
      await agent.poll();
      const invoice = kernel.starts.find((item) => item.task.includes("汇总发票"));
      const room = kernel.starts.find((item) => item.task.includes("选酒店"));
      kernel.complete(invoice.returned.run_id, "SAY\n合计\nTASK 归档\n保存");
      kernel.failNextStart = true;
      await agent.poll();
      assert.equal(kernel.starts.some((item) => item.task.includes("保存")), false);
      await agent.postMessage("另外问一句", "aside");
      assert.equal(kernel.starts.some((item) => item.task.includes("另外问一句")), true);
      kernel.complete(room.returned.run_id, "ASK\n选房型？\n- 大床");
      await agent.poll();
      const card = agent.snapshot().cards.find((item) => item.payload.items?.[0]?.prompt === "选房型？");
      await agent.answer(card.id, [{ id: "choice", selected: ["大床"] }]);
      const follow = kernel.starts.filter((item) => item.chainId === room.chainId);
      assert.equal(follow.length, 2);
      assert.match(follow[1].task, /答案：大床/);
    } finally {
      agent.close();
    }
  });

  it("keeps a pending message when the app restarts on another port", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-"));
    const headers = {
      "content-type": "application/json",
      "x-regenic-page-secret": "page-secret",
    };
    const firstKernel = new FakeKernel();
    const firstAgent = new PersonalAgent({
      dataDir,
      kernel: firstKernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await firstAgent.start();
    const first = await startAgentServer({
      agent: firstAgent,
      pageSecret: "page-secret",
      port: 0,
      pollMs: 60_000,
    });
    let second;
    let restarted;
    try {
      const saved = await fetch(`${first.url}/api/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "还在", client_id: "c1" }),
      });
      assert.equal(saved.status, 201);
      const created = await saved.json();
      assert.equal(created.bubbles.find((bubble) => bubble.client_id === "c1").seq, 1);
      await firstAgent.poll();
      await first.close();
      firstAgent.close();
      restarted = new PersonalAgent({
        dataDir,
        kernel: new FakeKernel(),
        now: () => new Date("2026-12-16T07:00:00.000Z"),
      });
      await restarted.start();
      second = await startAgentServer({
        agent: restarted,
        pageSecret: "page-secret",
        port: 0,
        pollMs: 60_000,
      });
      assert.notEqual(new URL(first.url).port, new URL(second.url).port);
      const state = await fetch(`${second.url}/api/state`, { headers });
      assert.equal(state.status, 200);
      const body = await state.json();
      const bubble = body.bubbles.find((item) => item.client_id === "c1");
      assert.equal(bubble.body, "还在");
      assert.equal(bubble.seq, 1);
    } finally {
      await second?.close();
      restarted?.close();
    }
  });

  it("stores a whole queue in order and continues it without a missing sequence", async () => {
    const { agent, kernel } = await openAgent();
    const server = await startAgentServer({ agent, pageSecret: "page-secret", port: 0, pollMs: 60_000 });
    const headers = {
      "content-type": "application/json",
      "x-regenic-page-secret": "page-secret",
    };
    try {
      const first = await fetch(`${server.url}/api/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "已有", client_id: "old" }),
      });
      assert.equal(first.status, 201);
      const queued = await fetch(`${server.url}/api/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          messages: [
            { text: "已有", client_id: "old" },
            { text: "第二条", client_id: "b" },
            { text: "第三条", client_id: "c" },
          ],
        }),
      });
      assert.equal(queued.status, 201);
      const saved = await queued.json();
      const users = saved.bubbles.filter((bubble) => bubble.role === "user");
      assert.deepEqual(users.map((bubble) => [bubble.body, bubble.seq]), [
        ["已有", 1],
        ["第二条", 2],
        ["第三条", 3],
      ]);
      assert.equal(users.some((bubble) => bubble.note === "等更早发出的消息"), false);
      await agent.poll();
      assert.match(kernel.starts[0].task, /已有/);
      kernel.complete(kernel.starts[0].returned.run_id, "SAY\n好");
      await agent.poll();
      assert.match(kernel.starts[1].task, /第二条/);
      kernel.complete(kernel.starts[1].returned.run_id, "SAY\n好");
      await agent.poll();
      assert.match(kernel.starts[2].task, /第三条/);
    } finally {
      await server.close();
      agent.close();
    }
  });

  it("keeps a message that was only on disk when the app process starts again", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    agent.close();
    await writeFile(
      join(dataDir, "outgoing.jsonl"),
      `${JSON.stringify({ client_id: "c1", text: "还在" })}\n`,
    );
    const restarted = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await restarted.start();
    try {
      const saved = restarted.snapshot().bubbles.find((bubble) => bubble.client_id === "c1");
      assert.equal(saved.body, "还在");
      assert.equal(saved.seq, 1);
    } finally {
      restarted.close();
    }
  });

  it("restores the whole batch when a later message cannot be saved", async () => {
    const { agent, dataDir } = await openAgent();
    const original = agent.store.insertBubble.bind(agent.store);
    let calls = 0;
    agent.store.insertBubble = (row) => {
      calls += 1;
      if (calls === 2) throw new Error("disk full");
      original(row);
    };
    try {
      await assert.rejects(
        () => agent.acceptMessages([
          { text: "一", clientId: "a" },
          { text: "二", clientId: "b" },
        ]),
        /disk full/,
      );
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.role === "user"), false);
      assert.deepEqual(readOutgoing(dataDir).map((item) => item.text), ["一", "二"]);
      agent.store.insertBubble = original;
      await agent.poll();
      const users = agent.snapshot().bubbles.filter((bubble) => bubble.role === "user");
      assert.deepEqual(users.map((bubble) => [bubble.body, bubble.seq]), [
        ["一", 1],
        ["二", 2],
      ]);
    } finally {
      agent.store.insertBubble = original;
      agent.close();
    }
  });

  it("keeps already saved messages when a queue cleanup stops before the replacement", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-outbox-"));
    rememberOutgoing(dataDir, [
      { clientId: "a", text: "已入库" },
      { clientId: "b", text: "还在队列" },
    ]);
    assert.throws(
      () => dropStoredOutgoing(dataDir, (clientId) => clientId === "a", () => {
        throw new Error("crash");
      }),
      /crash/,
    );
    assert.match(readFileSync(join(dataDir, "outgoing.jsonl"), "utf8"), /还在队列/);
    assert.deepEqual(readOutgoing(dataDir).map((item) => item.text), ["已入库", "还在队列"]);
    dropStoredOutgoing(dataDir, (clientId) => clientId === "a");
    assert.deepEqual(readOutgoing(dataDir).map((item) => item.text), ["还在队列"]);
  });

  it("leaves the queue lock in place while its owner is still alive", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-lock-"));
    rememberOutgoing(dataDir, [{ clientId: "keep", text: "还在" }]);
    const lock = join(dataDir, "outgoing.lock");
    mkdirSync(lock);
    writeFileSync(join(lock, "owner"), `${process.pid}\n`);
    assert.throws(
      () => rememberOutgoing(dataDir, [{ clientId: "new", text: "新的" }]),
      /队列正在被写入/,
    );
    assert.equal(existsSync(lock), true);
    assert.equal(readFileSync(join(dataDir, "outgoing.jsonl"), "utf8").includes("新的"), false);
  });

  it("keeps the queue lock while its owner file has not received a pid", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-lock-"));
    const hold = join(dataDir, "hold");
    const child = spawn(process.execPath, ["-e", `
      const { rememberOutgoing } = require(process.env.OUTBOX);
      const fs = require("node:fs");
      rememberOutgoing(process.env.DATA_DIR, [{ clientId: "hold", text: "持有" }], () => {
        fs.writeFileSync(process.env.HOLD, "1");
        while (fs.existsSync(process.env.HOLD)) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
        }
      });
    `], {
      env: { ...process.env, OUTBOX: require.resolve("../dist/outbox"), DATA_DIR: dataDir, HOLD: hold },
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    try {
      for (let i = 0; i < 100 && !existsSync(hold); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(existsSync(hold), true, stderr);
      assert.equal(readFileSync(join(dataDir, "outgoing.lock", "owner"), "utf8").trim(), "");
      assert.throws(
        () => rememberOutgoing(dataDir, [{ clientId: "new", text: "新的" }]),
        /队列正在被写入/,
      );
      assert.equal(existsSync(join(dataDir, "outgoing.lock")), true);
      assert.equal(readFileSync(join(dataDir, "outgoing.lock", "owner"), "utf8").trim(), "");
      const queued = existsSync(join(dataDir, "outgoing.jsonl"))
        ? readFileSync(join(dataDir, "outgoing.jsonl"), "utf8")
        : "";
      assert.equal(queued.includes("新的"), false);
    } finally {
      if (existsSync(hold)) rmSync(hold);
    }
    const exit = await new Promise((resolve) => child.once("exit", resolve));
    assert.equal(exit, 0, stderr);
    const saved = readFileSync(join(dataDir, "outgoing.jsonl"), "utf8");
    assert.match(saved, /持有/);
    assert.equal(saved.includes("新的"), false);
  });

  it("takes a queue lock whose empty owner file has been left behind", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-lock-"));
    const lock = join(dataDir, "outgoing.lock");
    mkdirSync(lock);
    const owner = join(lock, "owner");
    writeFileSync(owner, "");
    const old = new Date(Date.now() - 10_000);
    utimesSync(owner, old, old);
    rememberOutgoing(dataDir, [{ clientId: "c1", text: "补上" }]);
    assert.equal(existsSync(lock), false);
    assert.deepEqual(readOutgoing(dataDir).map((item) => item.text), ["补上"]);
  });

  it("takes the queue lock after its owner has exited", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-lock-"));
    const lock = join(dataDir, "outgoing.lock");
    mkdirSync(lock);
    writeFileSync(join(lock, "owner"), "2147483646\n");
    rememberOutgoing(dataDir, [{ clientId: "c1", text: "补上" }]);
    assert.equal(existsSync(lock), false);
    assert.deepEqual(readOutgoing(dataDir).map((item) => item.text), ["补上"]);
  });

  it("keeps the second message when the page leaves before the first submit returns", async () => {
    const { createServer } = require("node:http");
    const { agentPageHtml } = require("../dist/page");
    const stored = [];
    const pageServer = createServer((req, res) => {
      if (req.method === "GET" && (req.url === "/" || req.url === "")) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(agentPageHtml());
        return;
      }
      if (req.method === "GET" && req.url === "/api/state") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          executor_id: null,
          executors: [],
          bubbles: stored.map((item, index) => ({
            id: item.client_id,
            role: "user",
            kind: "text",
            body: item.text,
            client_id: item.client_id,
            seq: index + 1,
            task_id: null,
            turn_state: "pending",
            note: null,
          })),
          tasks: [],
          cards: [],
          memory: { about: "", rules: "", log: "" },
        }));
        return;
      }
      if (req.method === "POST" && req.url === "/api/messages") {
        const chunks = [];
        req.on("data", (chunk) => chunks.push(chunk));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString() || "{}");
          const messages = Array.isArray(parsed.messages) ? parsed.messages : [parsed];
          for (const item of messages) {
            if (!stored.some((saved) => saved.client_id === item.client_id)) stored.push(item);
          }
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => pageServer.listen(0, "127.0.0.1", resolve));
    const pagePort = pageServer.address().port;
    const chrome = await openChrome(`http://127.0.0.1:${pagePort}/`);
    try {
      await chrome.evaluate(`new Promise((resolve, reject) => {
        const started = Date.now();
        const wait = () => {
          const send = document.querySelector("#send");
          if (send && !send.disabled) resolve("ready");
          else if (Date.now() - started > 8000) reject(new Error("send stayed disabled"));
          else setTimeout(wait, 20);
        };
        wait();
      })`);
      await chrome.evaluate(`(() => {
        const draft = document.querySelector("#draft");
        const form = document.querySelector("#composer");
        draft.value = "第一条";
        form.requestSubmit();
        draft.value = "第二条";
        form.requestSubmit();
        return document.querySelector("#chat").innerText;
      })()`);
      for (let i = 0; i < 50 && stored.length < 2; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.deepEqual(stored.map((item) => item.text), ["第一条", "第二条"]);
      await chrome.navigate("about:blank");
    } finally {
      await chrome.close();
      pageServer.closeAllConnections();
      await new Promise((resolve, reject) => pageServer.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("sends a failed message again when the page leaves", async () => {
    const { createServer } = require("node:http");
    const { agentPageHtml } = require("../dist/page");
    const requests = [];
    const pageServer = createServer((req, res) => {
      if (req.method === "GET" && (req.url === "/" || req.url === "")) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(agentPageHtml());
        return;
      }
      if (req.method === "GET" && req.url === "/api/state") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          executor_id: null,
          executors: [],
          bubbles: [],
          tasks: [],
          cards: [],
          memory: { about: "", rules: "", log: "" },
        }));
        return;
      }
      if (req.method === "POST" && req.url === "/api/messages") {
        const chunks = [];
        req.on("data", (chunk) => chunks.push(chunk));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString() || "{}");
          const messages = Array.isArray(parsed.messages) ? parsed.messages : [parsed];
          requests.push(messages.map((item) => item.text));
          res.writeHead(500, { "content-type": "application/json" });
          res.end("{}");
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => pageServer.listen(0, "127.0.0.1", resolve));
    const pagePort = pageServer.address().port;
    const chrome = await openChrome(`http://127.0.0.1:${pagePort}/`);
    try {
      await chrome.evaluate(`new Promise((resolve, reject) => {
        const started = Date.now();
        const wait = () => {
          const send = document.querySelector("#send");
          if (send && !send.disabled) resolve("ready");
          else if (Date.now() - started > 8000) reject(new Error("send stayed disabled"));
          else setTimeout(wait, 20);
        };
        wait();
      })`);
      await chrome.evaluate(`(() => {
        const draft = document.querySelector("#draft");
        draft.value = "还没发出去";
        document.querySelector("#composer").requestSubmit();
        return "sent";
      })()`);
      await chrome.evaluate(`new Promise((resolve, reject) => {
        const started = Date.now();
        const wait = () => {
          const retry = [...document.querySelectorAll("button")].some((button) => button.textContent === "没有发出去，重试");
          if (retry) resolve("retry");
          else if (Date.now() - started > 8000) reject(new Error(document.body.innerText));
          else setTimeout(wait, 20);
        };
        wait();
      })`);
      assert.deepEqual(requests, [["还没发出去"]]);
      await chrome.navigate("about:blank");
      for (let i = 0; i < 50 && requests.length < 2; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.deepEqual(requests[1], ["还没发出去"]);
    } finally {
      await chrome.close();
      pageServer.closeAllConnections();
      await new Promise((resolve, reject) => pageServer.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("holds a later message until the failed one is sent again", async () => {
    const { createServer } = require("node:http");
    const { agentPageHtml } = require("../dist/page");
    const requests = [];
    const pageServer = createServer((req, res) => {
      if (req.method === "GET" && (req.url === "/" || req.url === "")) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(agentPageHtml());
        return;
      }
      if (req.method === "GET" && req.url === "/api/state") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          executor_id: null,
          executors: [],
          bubbles: [],
          tasks: [],
          cards: [],
          memory: { about: "", rules: "", log: "" },
        }));
        return;
      }
      if (req.method === "POST" && req.url === "/api/messages") {
        const chunks = [];
        req.on("data", (chunk) => chunks.push(chunk));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString() || "{}");
          const messages = Array.isArray(parsed.messages) ? parsed.messages : [parsed];
          requests.push(messages.map((item) => item.text));
          res.writeHead(500, { "content-type": "application/json" });
          res.end("{}");
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => pageServer.listen(0, "127.0.0.1", resolve));
    const chrome = await openChrome(`http://127.0.0.1:${pageServer.address().port}/`);
    try {
      await chrome.evaluate(`new Promise((resolve, reject) => {
        const started = Date.now();
        const wait = () => {
          const send = document.querySelector("#send");
          if (send && !send.disabled) resolve("ready");
          else if (Date.now() - started > 8000) reject(new Error("send stayed disabled"));
          else setTimeout(wait, 20);
        };
        wait();
      })`);
      await chrome.evaluate(`(() => {
        document.querySelector("#draft").value = "先";
        document.querySelector("#composer").requestSubmit();
        return "sent";
      })()`);
      await chrome.evaluate(`new Promise((resolve, reject) => {
        const started = Date.now();
        const wait = () => {
          const retry = [...document.querySelectorAll("button")].some((button) => button.textContent === "没有发出去，重试");
          if (retry) resolve("retry");
          else if (Date.now() - started > 8000) reject(new Error(document.body.innerText));
          else setTimeout(wait, 20);
        };
        wait();
      })`);
      await chrome.evaluate(`(() => {
        document.querySelector("#draft").value = "后";
        document.querySelector("#composer").requestSubmit();
        return "sent";
      })()`);
      await chrome.evaluate(`new Promise((resolve, reject) => {
        const started = Date.now();
        const wait = () => {
          const text = document.querySelector("#chat").innerText;
          if (text.includes("等前面的消息")) resolve(text);
          else if (Date.now() - started > 8000) reject(new Error(text));
          else setTimeout(wait, 20);
        };
        wait();
      })`);
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.deepEqual(requests, [["先"]]);
      await chrome.evaluate(`(() => {
        const retry = [...document.querySelectorAll("button")].find((button) => button.textContent === "没有发出去，重试");
        retry.click();
        return "retried";
      })()`);
      for (let i = 0; i < 50 && requests.length < 2; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.deepEqual(requests[1], ["先", "后"]);
    } finally {
      await chrome.close();
      pageServer.closeAllConnections();
      await new Promise((resolve, reject) => pageServer.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("shows a message as handed to the app only after the durable save accepts it", async () => {
    const { createServer } = require("node:http");
    const { agentPageHtml } = require("../dist/page");
    const saved = [];
    const posted = [];
    let releaseSave = () => {};
    const pageServer = createServer((req, res) => {
      if (req.method === "GET" && (req.url === "/" || req.url === "")) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(agentPageHtml());
        return;
      }
      if (req.method === "GET" && req.url === "/api/state") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          executor_id: null,
          executors: [],
          bubbles: [],
          tasks: [],
          cards: [],
          memory: { about: "", rules: "", log: "" },
        }));
        return;
      }
      if (req.method === "POST" && (req.url === "/api/outbox" || req.url === "/api/messages")) {
        const chunks = [];
        req.on("data", (chunk) => chunks.push(chunk));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString() || "{}");
          if (req.url === "/api/outbox") {
            saved.push(parsed);
            releaseSave = () => {
              if (!res.writableEnded) {
                res.writeHead(200, { "content-type": "application/json" });
                res.end("{}");
              }
            };
            return;
          }
          posted.push(parsed);
          res.writeHead(500, { "content-type": "application/json" });
          res.end("{}");
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => pageServer.listen(0, "127.0.0.1", resolve));
    const chrome = await openChrome(`http://127.0.0.1:${pageServer.address().port}/`);
    try {
      await chrome.evaluate(`new Promise((resolve, reject) => {
        const started = Date.now();
        const wait = () => {
          const send = document.querySelector("#send");
          if (send && !send.disabled) resolve("ready");
          else if (Date.now() - started > 8000) reject(new Error("send stayed disabled"));
          else setTimeout(wait, 20);
        };
        wait();
      })`);
      await chrome.evaluate(`(() => {
        window.regenic = {
          rememberOutgoing(entries) {
            return fetch("/api/outbox", {
              method: "POST",
              keepalive: true,
              headers: { "content-type": "application/json" },
              body: JSON.stringify(entries),
            }).then((response) => { if (!response.ok) throw new Error("outbox"); });
          },
        };
        document.querySelector("#draft").value = "留下";
        document.querySelector("#composer").requestSubmit();
        return "sent";
      })()`);
      for (let i = 0; i < 50 && saved.length < 1; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const waiting = await chrome.evaluate(`document.querySelector("#chat").innerText`);
      assert.match(waiting, /正在保存/);
      assert.equal(waiting.includes("已交给应用"), false);
      assert.equal(posted.length, 0);
      releaseSave();
      const handed = await chrome.evaluate(`new Promise((resolve, reject) => {
        const started = Date.now();
        const wait = () => {
          const text = document.querySelector("#chat").innerText;
          const retry = [...document.querySelectorAll("button")].some((button) => button.textContent === "没有发出去，重试");
          if (text.includes("已交给应用") && !retry) resolve(text);
          else if (Date.now() - started > 8000) reject(new Error(text));
          else setTimeout(wait, 20);
        };
        wait();
      })`);
      assert.match(handed, /留下/);
      assert.deepEqual(saved[0].map((item) => item.text), ["留下"]);
      for (let i = 0; i < 50 && posted.length < 1; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(posted.length, 1);
      await chrome.navigate("about:blank");
      assert.deepEqual(saved[0].map((item) => item.text), ["留下"]);
    } finally {
      releaseSave();
      await chrome.close();
      pageServer.closeAllConnections();
      await new Promise((resolve, reject) => pageServer.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("stores a second message while the first turn is still starting", async () => {
    const { agent, kernel } = await openAgent();
    const server = await startAgentServer({ agent, pageSecret: "page-secret", port: 0, pollMs: 60_000 });
    let release;
    kernel.holdStart = new Promise((resolve) => { release = resolve; });
    try {
      const headers = {
        "content-type": "application/json",
        "x-regenic-page-secret": "page-secret",
      };
      const first = await fetch(`${server.url}/api/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "一", client_id: "a" }),
      });
      assert.equal(first.status, 201);
      for (let i = 0; i < 50 && !kernel.holdStarted; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(kernel.holdStarted, true);
      const second = await fetch(`${server.url}/api/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "二", client_id: "b" }),
      });
      assert.equal(second.status, 201);
      const saved = await second.json();
      assert.deepEqual(saved.bubbles.filter((bubble) => bubble.role === "user").map((bubble) => bubble.body), ["一", "二"]);
      assert.equal(kernel.starts.length, 0);
      release();
      await agent.poll();
      assert.equal(kernel.starts.length, 1);
      assert.match(kernel.starts[0].task, /一/);
    } finally {
      release();
      await server.close();
      agent.close();
    }
  });

  it("continues a foreground protocol question on the same chain", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("现在呢", "front-ask");
      const front = kernel.starts[0];
      kernel.complete(front.returned.run_id, "ASK\n现在继续吗？");
      await agent.poll();
      const card = agent.snapshot().cards.find((item) => item.type === "question");
      assert.equal(card.payload.items[0].custom, true);
      assert.equal(agent.snapshot().bubbles.find((bubble) => bubble.id === card.bubble_id).body, "现在继续吗？");
      await agent.answer(card.id, [{ id: "choice", selected: [], custom: "继续" }]);
      assert.equal(kernel.starts.length, 2);
      assert.equal(kernel.starts[1].chainId, front.chainId);
      assert.match(kernel.starts[1].task, /答案：继续/);
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.role === "user" && bubble.body === "继续"), false);
      assert.equal(agent.snapshot().cards.find((item) => item.id === card.id).status, "done");
    } finally {
      agent.close();
    }
  });

  it("rejects cancel once a send has started, and checks again when the result is lost", async () => {
    const { agent, kernel } = await openAgent();
    const send = await openSend(agent, kernel);
    const hold = holdKernel(kernel, "send");
    const pending = agent.confirmSend(send.id);
    try {
      await hold.ready();
      assert.equal(agent.snapshot().cards.find((card) => card.id === send.id).status, "submitting");
      await agent.cancelSend(send.id);
      await agent.confirmSend(send.id);
      assert.equal(agent.snapshot().cards.find((card) => card.id === send.id).status, "submitting");
      assert.equal(kernel.replies.length, 0);
      await agent.acceptMessage("先记下来", "aside");
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body === "先记下来"), true);
      hold.release();
      await pending;
      assert.equal(kernel.replies.length, 1);
      assert.equal(agent.snapshot().cards.find((card) => card.id === send.id).status, "done");
      await agent.poll();
    } finally {
      hold.release();
      agent.close();
    }

    const again = await openAgent();
    const lost = await openSend(again.agent, again.kernel);
    again.kernel.loseNextSend = true;
    await again.agent.confirmSend(lost.id);
    assert.equal(again.agent.snapshot().cards.find((card) => card.id === lost.id).status, "checking");
    assert.equal(again.agent.snapshot().bubbles.some((bubble) => bubble.body.includes("发送失败")), false);
    await again.agent.cancelSend(lost.id);
    assert.equal(again.agent.snapshot().cards.find((card) => card.id === lost.id).status, "checking");
    again.agent.close();
    const restarted = new PersonalAgent({
      dataDir: again.dataDir,
      kernel: again.kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await restarted.start();
    assert.equal(restarted.snapshot().cards.find((card) => card.id === lost.id).status, "done");
    assert.equal(again.kernel.replies.length, 1);
    restarted.close();
  });

  it("keeps an uncertain send unconfirmed instead of offering another send", async () => {
    const { agent, kernel } = await openAgent();
    try {
      const send = await openSend(agent, kernel);
      kernel.failNextSend = new KernelRequestError(409, "send_uncertain", "Delivery is in progress or its outcome is unknown");
      await agent.confirmSend(send.id);
      const card = agent.snapshot().cards.find((item) => item.id === send.id);
      assert.equal(card.status, "checking");
      assert.equal(card.payload.review, true);
      assert.match(card.payload.notice, /结果还没确认/);
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("发送失败")), false);
      await agent.cancelSend(send.id);
      await agent.poll();
      assert.equal(agent.snapshot().cards.find((item) => item.id === send.id).status, "checking");
      assert.equal(kernel.replies.length, 0);
    } finally {
      agent.close();
    }
  });

  it("shows a failed send when the channel rejects it", async () => {
    const { agent, kernel } = await openAgent();
    try {
      const send = await openSend(agent, kernel);
      kernel.failNextSend = new KernelRequestError(400, "invalid_reply", "发送内容无效");
      await agent.confirmSend(send.id);
      assert.equal(agent.snapshot().cards.find((card) => card.id === send.id).status, "failed");
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("发送失败")), true);
      assert.equal(kernel.replies.length, 0);
    } finally {
      agent.close();
    }
  });

  it("ignores a second answer while the first is still being submitted", async () => {
    const { agent, kernel } = await openAgent();
    const hold = holdKernel(kernel, "answer");
    try {
      await agent.postMessage("还有一个问题", "ask");
      const run = kernel.runs.get(kernel.starts[0].returned.run_id);
      run.status = "waiting_human";
      run.questions = [{
        question_id: "q_aaaaaaaaaaaaaaaaaaaaaaaa",
        prompt: "金额对吗？",
        options: ["对"],
        items: [{ id: "q", prompt: "金额对吗？", options: ["对"] }],
      }];
      await agent.poll();
      const card = agent.snapshot().cards.find((item) => item.question_id);
      const pending = agent.answer(card.id, [{ id: "q", selected: ["对"] }]);
      await hold.ready();
      await agent.answer(card.id, [{ id: "q", selected: ["对"] }]);
      assert.equal(kernel.answers.length, 0);
      assert.equal(agent.snapshot().cards.find((item) => item.id === card.id).status, "submitting");
      await agent.acceptMessage("另外问一句", "aside");
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body === "另外问一句"), true);
      hold.release();
      await pending;
      assert.equal(kernel.answers.length, 1);
      assert.equal(agent.snapshot().cards.find((item) => item.id === card.id).status, "done");
      await agent.poll();
    } finally {
      hold.release();
      agent.close();
    }
  });

  it("ignores a second stop while the first stop is still in flight", async () => {
    const { agent, kernel } = await openAgent();
    const hold = holdKernel(kernel, "stop");
    try {
      await agent.postMessage("汇总一下", "work");
      kernel.complete(kernel.starts[0].returned.run_id, "TASK 汇总发票\n读报销");
      await agent.poll();
      const task = agent.snapshot().tasks.find((item) => item.title === "汇总发票");
      const pending = agent.stopTask(task.id);
      await hold.ready();
      await agent.stopTask(task.id);
      await agent.acceptMessage("另外问一句", "aside");
      assert.equal(kernel.stops.length, 0);
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body === "另外问一句"), true);
      hold.release();
      await pending;
      assert.equal(kernel.stops.length, 1);
      assert.equal(kernel.runs.get(task.run_id).status, "cancelled");
      await agent.poll();
    } finally {
      hold.release();
      agent.close();
    }
  });

  it("stops a running task and retires its question", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("汇总一下", "work");
      kernel.complete(kernel.starts[0].returned.run_id, "TASK 报销\n汇总发票");
      await agent.poll();
      const task = agent.snapshot().tasks.find((item) => item.title === "报销");
      kernel.setQuestions(task.run_id, [{
        question_id: "q_aaaaaaaaaaaaaaaaaaaaaaaa",
        prompt: "金额对吗？",
        options: ["对"],
        items: [{ id: "q", prompt: "金额对吗？", options: ["对"] }],
      }]);
      kernel.runs.get(task.run_id).status = "waiting_human";
      await agent.poll();
      const card = agent.snapshot().cards.find((item) => item.question_id);
      await agent.stopTask(task.id);
      const stopped = agent.snapshot().tasks.find((item) => item.id === task.id);
      assert.equal(stopped.status_line, "本地已停止，远端可能还在收尾");
      assert.equal(stopped.status, "stopped");
      const retired = agent.snapshot().cards.find((item) => item.id === card.id);
      assert.equal(retired.status, "expired");
      assert.match(retired.payload.notice, /任务已停止/);
      await agent.poll();
      assert.equal(agent.snapshot().cards.find((item) => item.id === card.id).status, "expired");
      await agent.answer(card.id, [{ id: "q", selected: ["对"] }]);
      assert.equal(kernel.answers.length, 0);
    } finally {
      agent.close();
    }
  });

  it("says the stop was requested when the executor can cancel", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.switchExecutor("inst-b");
      await agent.postMessage("汇总一下", "work");
      kernel.complete(kernel.starts[0].returned.run_id, "TASK 报销\n汇总发票");
      await agent.poll();
      const task = agent.snapshot().tasks.find((item) => item.title === "报销");
      await agent.stopTask(task.id);
      assert.equal(agent.snapshot().tasks.find((item) => item.id === task.id).status_line, "已请求停止");
      assert.equal(kernel.runs.get(task.run_id).remote_stop, "requested");
    } finally {
      agent.close();
    }
  });

  it("keeps checking an answer that was already submitted when the task stops", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("汇总一下", "work");
      kernel.complete(kernel.starts[0].returned.run_id, "TASK 报销\n汇总发票");
      await agent.poll();
      const task = agent.snapshot().tasks.find((item) => item.title === "报销");
      kernel.setQuestions(task.run_id, [{
        question_id: "q_aaaaaaaaaaaaaaaaaaaaaaaa",
        prompt: "金额对吗？",
        options: ["对"],
        items: [{ id: "q", prompt: "金额对吗？", options: ["对"] }],
      }]);
      kernel.runs.get(task.run_id).status = "waiting_human";
      await agent.poll();
      const card = agent.snapshot().cards.find((item) => item.question_id);
      kernel.answerError = new KernelRequestError(502, "unavailable", "连接中断");
      await agent.answer(card.id, [{ id: "q", selected: ["对"] }]);
      assert.equal(agent.snapshot().cards.find((item) => item.id === card.id).status, "checking");
      const starts = kernel.starts.length;
      await agent.stopTask(task.id);
      const stopped = agent.snapshot().cards.find((item) => item.id === card.id);
      assert.equal(stopped.status, "checking");
      kernel.answerReceipt = { status: "accepted" };
      await agent.poll();
      assert.equal(agent.snapshot().cards.find((item) => item.id === card.id).status, "done");
      assert.equal(kernel.starts.length, starts);
    } finally {
      agent.close();
    }
  });

  it("shows the final result after a stop that was still running", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("汇总一下", "work");
      kernel.complete(kernel.starts[0].returned.run_id, "TASK 报销\n汇总发票");
      await agent.poll();
      const task = agent.snapshot().tasks.find((item) => item.title === "报销");
      kernel.leaveStopRunning = true;
      await agent.stopTask(task.id);
      const stopping = agent.snapshot().tasks.find((item) => item.id === task.id);
      assert.equal(stopping.status, "stopping");
      assert.equal(stopping.status_line, "已请求停止");
      kernel.runs.get(task.run_id).status = "cancelled";
      await agent.poll();
      const finished = agent.snapshot().tasks.find((item) => item.id === task.id);
      assert.equal(finished.status, "stopped");
      assert.equal(finished.status_line, "已停止");
    } finally {
      agent.close();
    }
  });

  it("drops a finished result that arrives while the stop is still returning", async () => {
    const { agent, kernel } = await openAgent();
    const hold = holdKernel(kernel, "stop");
    try {
      await agent.postMessage("汇总一下", "work");
      kernel.complete(kernel.starts[0].returned.run_id, "TASK 报销\n汇总发票");
      await agent.poll();
      const task = agent.snapshot().tasks.find((item) => item.title === "报销");
      const pending = agent.stopTask(task.id);
      await hold.ready();
      kernel.complete(task.run_id, [
        "SAY",
        "汇总好了",
        "ASK",
        "要发吗",
        "- 发",
        "SEND demo:room",
        "发给财务",
        "REMEMBER log",
        "发票已汇总",
      ].join("\n"));
      await agent.poll();
      hold.release();
      await pending;
      await agent.poll();
      const bodies = agent.snapshot().bubbles.map((bubble) => bubble.body);
      assert.equal(bodies.some((body) => body.includes("汇总好了")), false);
      assert.equal(bodies.some((body) => body.includes("要发吗")), false);
      assert.equal(bodies.some((body) => body.includes("已记住")), false);
      assert.equal(agent.snapshot().cards.some((card) => card.type === "send" || card.type === "question"), false);
      assert.equal(agent.snapshot().tasks.find((item) => item.id === task.id).status, "stopped");
    } finally {
      hold.release();
      agent.close();
    }
  });

  it("does not start a task again after it was stopped while the start was still returning", async () => {
    const { agent, kernel } = await openAgent();
    let release = () => {};
    try {
      await agent.postMessage("汇总一下", "work");
      kernel.complete(kernel.starts[0].returned.run_id, "TASK 报销\n汇总发票");
      kernel.holdStart = new Promise((resolve) => { release = resolve; });
      const pending = agent.poll();
      for (let i = 0; i < 50 && !kernel.holdStarted; i += 1) {
        await new Promise((done) => setTimeout(done, 10));
      }
      assert.equal(kernel.holdStarted, true);
      const task = agent.snapshot().tasks.find((item) => item.title === "报销");
      assert.equal(task.run_id, null);
      await agent.stopTask(task.id);
      assert.equal(agent.snapshot().tasks.find((item) => item.id === task.id).status, "stopped");
      release();
      await pending;
      const settled = agent.snapshot().tasks.find((item) => item.id === task.id);
      assert.equal(settled.status, "stopped");
      assert.equal(kernel.stops.length, 1);
      assert.equal(kernel.stops[0], settled.run_id);
      assert.equal(kernel.starts.length, 2);
      await agent.poll();
      assert.equal(kernel.starts.length, 2);
      assert.equal(agent.snapshot().tasks.find((item) => item.id === task.id).status, "stopped");
    } finally {
      release();
      agent.close();
    }
  });

  it("does not continue a task that was stopped while the next turn was starting", async () => {
    const { agent, kernel } = await openAgent();
    let release = () => {};
    try {
      await agent.postMessage("汇总一下", "work");
      kernel.complete(kernel.starts[0].returned.run_id, "TASK 报销\n汇总发票");
      await agent.poll();
      const task = agent.snapshot().tasks.find((item) => item.title === "报销");
      kernel.complete(task.run_id, "ASK\n要继续吗\n- 要");
      await agent.poll();
      const card = agent.snapshot().cards.find((item) => item.type === "question");
      kernel.holdStart = new Promise((resolve) => { release = resolve; });
      const pending = agent.answer(card.id, [{ id: "choice", selected: ["要"] }]);
      for (let i = 0; i < 50 && !kernel.holdStarted; i += 1) {
        await new Promise((done) => setTimeout(done, 10));
      }
      assert.equal(kernel.holdStarted, true);
      const starts = kernel.starts.length;
      await agent.stopTask(task.id);
      release();
      await pending;
      const settled = agent.snapshot().tasks.find((item) => item.id === task.id);
      assert.equal(settled.status, "stopped");
      assert.equal(kernel.stops.at(-1), settled.run_id);
      assert.notEqual(settled.run_id, task.run_id);
      const settledCard = agent.snapshot().cards.find((item) => item.id === card.id);
      assert.equal(settledCard.status, "done");
      assert.match(settledCard.payload.notice, /不再继续/);
      await agent.poll();
      assert.equal(kernel.starts.length, starts + 1);
      assert.equal(agent.snapshot().tasks.find((item) => item.id === task.id).status, "stopped");
    } finally {
      release();
      agent.close();
    }
  });

  it("stops showing a received answer as still continuing after the task stops", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("汇总一下", "work");
      kernel.complete(kernel.starts[0].returned.run_id, "TASK 报销\n汇总发票");
      await agent.poll();
      const task = agent.snapshot().tasks.find((item) => item.title === "报销");
      kernel.complete(task.run_id, "ASK\n要继续吗\n- 要");
      await agent.poll();
      kernel.failNextStart = true;
      const card = agent.snapshot().cards.find((item) => item.type === "question");
      const starts = kernel.starts.length;
      await agent.answer(card.id, [{ id: "choice", selected: ["要"] }]);
      assert.equal(agent.snapshot().cards.find((item) => item.id === card.id).status, "continuing");
      await agent.stopTask(task.id);
      await agent.poll();
      const settled = agent.snapshot().cards.find((item) => item.id === card.id);
      assert.equal(settled.status, "done");
      assert.match(settled.payload.notice, /不再继续/);
      assert.equal(kernel.starts.length, starts);
    } finally {
      agent.close();
    }
  });

  it("does not reopen a rejected answer after the task has stopped", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("汇总一下", "work");
      kernel.complete(kernel.starts[0].returned.run_id, "TASK 报销\n汇总发票");
      await agent.poll();
      const task = agent.snapshot().tasks.find((item) => item.title === "报销");
      kernel.setQuestions(task.run_id, [{
        question_id: "q_aaaaaaaaaaaaaaaaaaaaaaaa",
        prompt: "金额对吗？",
        options: ["对"],
        items: [{ id: "q", prompt: "金额对吗？", options: ["对"] }],
      }]);
      kernel.runs.get(task.run_id).status = "waiting_human";
      await agent.poll();
      const card = agent.snapshot().cards.find((item) => item.question_id);
      kernel.answerError = new KernelRequestError(502, "unavailable", "连接中断");
      await agent.answer(card.id, [{ id: "q", selected: ["对"] }]);
      await agent.stopTask(task.id);
      kernel.answerReceipt = { status: "rejected" };
      await agent.poll();
      const retired = agent.snapshot().cards.find((item) => item.id === card.id);
      assert.equal(retired.status, "expired");
      assert.match(retired.payload.notice, /不用再答/);
      const answers = kernel.answers.length;
      await agent.answer(card.id, [{ id: "q", selected: ["对"] }]);
      assert.equal(kernel.answers.length, answers);
    } finally {
      agent.close();
    }
  });

  it("keeps an in-flight turn on the executor it already started with", async () => {
    const { agent, kernel } = await openAgent();
    let release = () => {};
    kernel.holdStart = new Promise((resolve) => { release = resolve; });
    try {
      const pending = agent.postMessage("先说", "a");
      for (let i = 0; i < 50 && !kernel.holdStarted; i += 1) {
        await new Promise((done) => setTimeout(done, 10));
      }
      assert.equal(kernel.holdStarted, true);
      await agent.switchExecutor("inst-b");
      assert.equal(agent.snapshot().executor_id, "inst-b");
      release();
      await pending;
      assert.equal(kernel.starts[0].executorId, "inst-a");
      kernel.complete(kernel.starts[0].returned.run_id, "SAY\n好");
      await agent.poll();
      await agent.postMessage("再说", "b");
      assert.equal(kernel.starts.at(-1).executorId, "inst-b");
      assert.match(kernel.starts.at(-1).task, /再说/);
    } finally {
      release();
      agent.close();
    }
  });

  it("stores a message while executors are loading and then uses the one that was chosen", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-"));
    const kernel = new FakeKernel();
    const agent = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    const hold = holdKernel(kernel, "list");
    try {
      const pending = agent.switchExecutor("inst-b");
      await hold.ready();
      await agent.acceptMessage("插一句", "early");
      assert.equal(kernel.starts.length, 0);
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body === "插一句"), true);
      hold.release();
      await pending;
      await agent.poll();
      assert.equal(agent.snapshot().executor_id, "inst-b");
      assert.equal(kernel.starts[0].executorId, "inst-b");
      assert.match(kernel.starts[0].task, /插一句/);
    } finally {
      hold.release();
      agent.close();
    }
  });
});

describe("question answers", () => {
  it("names what to fix before a card is submitted", () => {
    const choice = { id: "q", options: ["对"], multi: false, custom: false };
    assert.deepEqual(validateAnswers([choice], [{ id: "q", selected: [] }]), ["请选择一个"]);
    assert.deepEqual(
      validateAnswers([{ ...choice, multi: true, options: ["对", "不对"] }], [{ id: "q", selected: [] }]),
      ["请至少选一个"],
    );
    assert.deepEqual(validateAnswers([choice], [{ id: "q", selected: ["对", "不对"] }]), ["只能选一个"]);
    assert.deepEqual(
      validateAnswers([{ id: "q", options: [], custom: true }], [{ id: "q", selected: [], custom: "  " }]),
      ["请填写回答"],
    );
    assert.deepEqual(
      validateAnswers([{ id: "q", options: ["对"], custom: true }], [{ id: "q", selected: [], custom: "改成 300" }]),
      [],
    );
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
            questions: [
              { id: "q", prompt: "继续吗？", multi_select: true, allow_custom: true, options: [{ label: "继续" }] },
              { id: "note", prompt: "补充" },
            ],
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
      assert.equal(run.questions[0].items[0].multi, true);
      assert.equal(run.questions[0].items[0].custom, true);
      assert.equal(run.questions[0].items[1].options.length, 0);
      assert.equal(run.questions[0].items[1].custom, true);
      assert.equal(run.questions[0].items[1].multi, false);
    } finally {
      server.close();
    }
  });
});

function chromeBinary() {
  const candidates = [
    process.env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium-browser",
    "/usr/bin/chromium",
  ].filter(Boolean);
  const found = candidates.find((item) => existsSync(item));
  if (!found) throw new Error("需要本机 Chrome 才能验证页面关闭前的发送");
  return found;
}

async function openChrome(url) {
  const { createServer } = require("node:http");
  const port = await new Promise((resolve) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const value = probe.address().port;
      probe.close(() => resolve(value));
    });
  });
  const profile = await mkdtemp(join(tmpdir(), "regenic-page-"));
  const child = spawn(chromeBinary(), [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--remote-allow-origins=*",
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    "about:blank",
  ], { stdio: "ignore" });
  let page = null;
  for (let i = 0; i < 50 && !page; i += 1) {
    try {
      const list = await fetch(`http://127.0.0.1:${port}/json/list`).then((response) => response.json());
      page = list.find((item) => item.type === "page" && item.webSocketDebuggerUrl);
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  if (!page) {
    child.kill("SIGKILL");
    throw new Error("Chrome 调试端口没有起来");
  }
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  let next = 0;
  const pending = new Map();
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    waiter(message);
  });
  const send = (method, params = {}) => new Promise((resolve) => {
    const id = next + 1;
    next = id;
    pending.set(id, resolve);
    socket.send(JSON.stringify({ id, method, params }));
  });
  await send("Page.enable");
  await send("Page.navigate", { url });
  return {
    async evaluate(expression) {
      const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (result.result && result.result.exceptionDetails) {
        throw new Error(JSON.stringify(result.result.exceptionDetails));
      }
      return result.result && result.result.result ? result.result.result.value : undefined;
    },
    async navigate(target) {
      await send("Page.navigate", { url: target });
      await new Promise((resolve) => setTimeout(resolve, 300));
    },
    async close() {
      socket.close();
      child.kill("SIGKILL");
    },
  };
}

function holdKernel(kernel, name) {
  let release = () => {};
  const promise = new Promise((resolve) => { release = resolve; });
  kernel.holds[name] = promise;
  return {
    ready: async () => {
      for (let i = 0; i < 50 && kernel.gated !== name; i += 1) {
        await new Promise((done) => setTimeout(done, 10));
      }
      assert.equal(kernel.gated, name);
    },
    release: () => {
      kernel.holds[name] = null;
      release();
    },
  };
}

async function openSend(agent, kernel) {
  await agent.postMessage("发给财务", "send");
  kernel.complete(kernel.starts[0].returned.run_id, "SEND demo:room\n本周合计 200");
  await agent.poll();
  return agent.snapshot().cards.find((card) => card.type === "send");
}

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
    this.stops = [];
    this.steerStatus = "delivered";
    this.runs = new Map();
    this.sequence = 0;
    this.holds = {};
  }

  async gate(name) {
    const hold = this.holds[name];
    if (!hold) return;
    this.gated = name;
    try {
      await hold;
    } finally {
      if (this.gated === name) this.gated = null;
    }
  }

  async listExecutors() {
    await this.gate("list");
    return [
      { id: "inst-a", label: "DSH", interactive: true, steer: false, continue: false, cancel: false, prompts: true },
      { id: "inst-b", label: "Cursor", interactive: true, steer: true, continue: true, cancel: true, prompts: true },
    ];
  }

  async startRun(input) {
    if (this.holdStart) {
      this.holdStarted = true;
      await this.holdStart;
      this.holdStart = null;
    }
    if (this.failNextStart) {
      this.failNextStart = false;
      throw new KernelRequestError(502, "unavailable", "连接中断");
    }
    const prior = this.starts.find((item) => item.clientRequestId === input.clientRequestId);
    if (prior) {
      if (prior.task !== input.task || prior.chainId !== input.chainId || prior.executorId !== input.executorId) {
        throw new KernelRequestError(409, "request_conflict", "conflict");
      }
      return prior.returned;
    }
    const run = {
      run_id: `run-${++this.sequence}`,
      chain_id: input.chainId,
      executor_id: input.executorId,
      status: "running",
      questions: [],
    };
    this.runs.set(run.run_id, run);
    this.starts.push({ ...input, returned: run });
    if (this.loseNextStart) {
      this.loseNextStart = false;
      throw new KernelRequestError(502, "unavailable", "连接中断");
    }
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
    await this.gate("stop");
    this.stops.push(runId);
    const run = await this.getRun(runId);
    if (this.leaveStopRunning) {
      run.remote_stop = "requested";
      return run;
    }
    run.status = "cancelled";
    run.remote_stop = run.executor_id === "inst-b" ? "requested" : "unsupported";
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
    await this.gate("answer");
    this.answers.push({ runId, input });
    if (this.answerError) {
      const error = this.answerError;
      this.answerError = null;
      throw error;
    }
    return { status: "accepted" };
  }

  async getAnswer() {
    return this.answerReceipt ?? null;
  }

  async sendReply(input) {
    await this.gate("send");
    if (this.failNextSend) {
      const error = this.failNextSend;
      this.failNextSend = null;
      throw error;
    }
    const prior = this.replies.find((item) => item.clientRequestId === input.clientRequestId);
    if (prior) return { accepted: true };
    this.replies.push(input);
    if (this.loseNextSend) {
      this.loseNextSend = false;
      throw new KernelRequestError(502, "unavailable", "连接中断");
    }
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
