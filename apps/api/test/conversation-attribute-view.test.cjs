const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { conversationAttributePanel } = require("../dist/conversation-attribute-view");

describe("conversation attribute panel", () => {
  it("labels declared columns and keeps an unknown enum visible", () => {
    const panel = conversationAttributePanel({
      threadId: "feishu:oc_1",
      source: "feishu",
      sourceLabel: "飞书",
      observedAt: "2026-12-09T11:00:00.000Z",
      attributes: {
        user_count: "18",
        chat_mode: "group",
        chat_tag: "mystery",
        description: "每周同步",
        extra: "kept",
      },
      fields: [
        { key: "chat_mode", label: "会话类型", type: "enum", options: [{ value: "group", label: "群" }] },
        { key: "description", label: "群描述", type: "text" },
        { key: "chat_tag", label: "群标签", type: "enum", options: [{ value: "department", label: "部门群" }] },
        { key: "user_count", label: "成员数", type: "number" },
        { key: "external", label: "范围", type: "enum", options: [{ value: "internal", label: "内部" }] },
      ],
    });
    assert.deepEqual(panel.fields.map((field) => [field.key, field.display, field.known_option]), [
      ["chat_mode", "群", true],
      ["description", "每周同步", true],
      ["chat_tag", "mystery", false],
      ["user_count", "18", true],
      ["extra", "kept", true],
    ]);
    assert.equal(panel.fields.find((field) => field.key === "user_count").type, "number");
    assert.equal(panel.observed_at, "2026-12-09T11:00:00.000Z");
  });
});
