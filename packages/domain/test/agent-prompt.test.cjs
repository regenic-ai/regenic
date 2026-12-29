const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const {
  agentPromptTitle,
  agentUserFaceText,
  isAgentProtocolUserText,
  looksLikeAgentBrief,
} = require("../dist");

const BRIEF = `# 你的角色
你是用户的个人助手，替用户处理事情。

# 工具
向用户提问用 ask_user。

# 本轮
用户消息（2026-12-26 09:05 Asia/Shanghai）：
这是一次独立的连通性测试。请仅回复 OK-66639be6

Regenic scheduling tools are unavailable. Do not claim that a schedule was created.`;

describe("agent prompt face", () => {
  it("pulls the person's words out of an executor brief", () => {
    assert.equal(looksLikeAgentBrief(BRIEF), true);
    assert.equal(
      agentUserFaceText(BRIEF),
      "这是一次独立的连通性测试。请仅回复 OK-66639be6",
    );
    assert.equal(
      agentPromptTitle(BRIEF),
      "这是一次独立的连通性测试。请仅回复 OK-66639be6",
    );
  });

  it("leaves an ordinary user message unchanged", () => {
    assert.equal(agentUserFaceText("只用一句话回复：pong"), "只用一句话回复：pong");
    assert.equal(agentPromptTitle("只用一句话回复：pong"), "只用一句话回复：pong");
  });

  it("strips follow-up protocol after the person's words", () => {
    const followUp = `# 本轮
用户消息（2026-12-26 09:56 Asia/Shanghai）：
帮我定一下明天的午饭

Use only the regenic-context tools for recurring work. Ask for a missing time.`;
    assert.equal(looksLikeAgentBrief(followUp), true);
    assert.equal(agentUserFaceText(followUp), "帮我定一下明天的午饭");
    assert.equal(agentPromptTitle(followUp), "帮我定一下明天的午饭");
  });

  it("hides client-tool continuation protocol", () => {
    const protocol =
      "客户端工具已经返回结果。根据结果继续，不要重复调用已经完成的工具。\ncall-1 v1_remember {}";
    assert.equal(isAgentProtocolUserText(protocol), true);
    assert.equal(agentUserFaceText(protocol), undefined);
    assert.equal(agentPromptTitle(protocol), undefined);
  });
});
