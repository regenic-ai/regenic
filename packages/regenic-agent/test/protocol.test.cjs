const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { parseAgentText, composeInstruction } = require("../dist/protocol");

describe("agent text protocol", () => {
  it("keeps a plain reply as one say", () => {
    assert.deepEqual(parseAgentText("  好的，我看一下。  "), [
      { type: "say", text: "好的，我看一下。" },
    ]);
  });

  it("splits directives without knowing which executor wrote them", () => {
    const actions = parseAgentText([
      "SAY",
      "我去汇总，好了告诉你。",
      "TASK 汇总本周发票",
      "读报销会话，算合计。",
      "REMEMBER rule",
      "发到外部群之前先给我看",
      "ASK",
      "发给谁？",
      "- 财务群",
      "- 先不发",
      "SEND demo:room",
      "本周发票合计 200。",
      "NOTE",
      "正在读报销会话",
      "QUIET",
    ].join("\n"));
    assert.deepEqual(actions.map((action) => action.type), [
      "say", "task", "remember", "ask", "send", "note", "quiet",
    ]);
    assert.equal(actions[1].title, "汇总本周发票");
    assert.equal(actions[2].kind, "rule");
    assert.deepEqual(actions[3].options, ["财务群", "先不发"]);
    assert.equal(actions[4].threadId, "demo:room");
  });

  it("treats an ask without options as a question with no choices", () => {
    const [action] = parseAgentText("ASK\n补充一句");
    assert.equal(action.type, "ask");
    assert.equal(action.question, "补充一句");
    assert.deepEqual(action.options, []);
  });

  it("puts the protocol in the instruction and not an executor name", () => {
    const text = composeInstruction({ memory: "# 规则\n（空）", envelope: "[时间 · 主聊天]\n你好" });
    assert.match(text, /SAY/);
    assert.match(text, /你好/);
    assert.equal(/dsh|cursor/i.test(text), false);
  });
});
