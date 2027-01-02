const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const {
  conversationDirectoryLabel,
  conversationDirectoryStatement,
  conversationNamesFromRecords,
  opaqueConversationName,
  shouldRememberConversationName,
} = require("../dist/conversation-directory");
const { channelRecord } = require("../dist/message-contract");

describe("conversation directory names", () => {
  it("prefers a catalog title over a stored prompt, and an id over nothing", () => {
    assert.equal(opaqueConversationName("feishu:oc_abc", "feishu:oc_abc"), true);
    assert.equal(opaqueConversationName("oc_abc", "feishu:oc_abc"), true);
    assert.equal(opaqueConversationName("合合信息日报", "feishu:oc_abc"), false);
    const named = conversationDirectoryLabel({
      thread_id: "feishu:oc_abc",
      pref_title: null,
      catalog_label: "项目群",
      display_name: "第一条消息",
    });
    assert.equal(named.label, "项目群");
    assert.equal(named.conversation_name, "项目群");
    const stored = conversationDirectoryLabel({
      thread_id: "dsh:session-1",
      pref_title: null,
      catalog_label: null,
      display_name: "只用一句话回复：pong",
    });
    assert.equal(stored.label, "只用一句话回复：pong");
    const bare = conversationDirectoryLabel({
      thread_id: "feishu:oc_abc",
      pref_title: null,
      catalog_label: "oc_abc",
      display_name: null,
    });
    assert.equal(bare.label, "feishu:oc_abc");
    assert.equal(bare.conversation_name, undefined);
  });

  it("stores a chat title from the record and ignores message text", () => {
    const names = conversationNamesFromRecords([
      channelRecord({
        channel: "dsh",
        kind: "user",
        direction: "outbound",
        external_id: "session-x:7",
        occurred_at: "2026-08-21T00:00:00.000Z",
        actor_id: "user",
        scope_id: "session-x",
        text: "只用一句话回复：pong",
      }),
      channelRecord({
        channel: "feishu",
        kind: "user",
        direction: "inbound",
        external_id: "oc_abc:m1",
        occurred_at: "2026-08-21T00:00:00.000Z",
        actor_id: "user",
        scope_id: "oc_abc",
        scope_name: "项目群",
        text: "你好",
      }),
    ]);
    const dsh = names.find((item) => item.thread_id === "dsh:session-x");
    const feishu = names.find((item) => item.thread_id === "feishu:oc_abc");
    assert.equal(dsh, undefined);
    assert.equal(feishu?.kind, "conversation");
    assert.equal(feishu?.display_name, "项目群");
    assert.equal(feishu?.attributes, undefined);
    const attributed = conversationNamesFromRecords([
      channelRecord({
        channel: "crm-delivery",
        kind: "assistant",
        direction: "inbound",
        external_id: "order-1:context",
        occurred_at: "2026-08-21T00:00:00.000Z",
        actor_id: "order",
        scope_id: "order-1",
        scope_name: "订单 A",
        conversation_attributes: { delivery_status: "待发布", creator_name: "Ada" },
        text: "达人：Ada",
      }),
      channelRecord({
        channel: "crm-delivery",
        kind: "user",
        direction: "inbound",
        external_id: "order-1:mail",
        occurred_at: "2026-08-21T00:01:00.000Z",
        actor_id: "user",
        scope_id: "order-1",
        scope_name: "订单 A",
        text: "后到的信没有这张表",
      }),
    ]);
    const order = attributed.find((item) => item.thread_id === "crm-delivery:order-1");
    assert.equal(order?.display_name, "订单 A");
    assert.deepEqual(order?.attributes, { delivery_status: "待发布", creator_name: "Ada" });
    assert.equal(order?.attributes_observed_at, "2026-08-21T00:00:00.000Z");
    const cleared = conversationNamesFromRecords([
      channelRecord({
        channel: "crm-delivery",
        kind: "assistant",
        direction: "inbound",
        external_id: "order-1:context",
        occurred_at: "2026-08-21T00:02:00.000Z",
        actor_id: "order",
        scope_id: "order-1",
        scope_name: "订单 A",
        conversation_attributes: {},
        text: "清空",
      }),
    ]);
    assert.deepEqual(cleared[0]?.attributes, {});
    assert.equal(cleared[0]?.attributes_observed_at, "2026-08-21T00:02:00.000Z");
    assert.equal(shouldRememberConversationName("项目群", {
      display_name: "你好",
      kind: "prompt",
    }, "feishu:oc_abc"), false);
    assert.equal(shouldRememberConversationName("你好", {
      display_name: "项目群",
      kind: "conversation",
    }, "feishu:oc_abc"), true);
  });

  it("looks up named conversations without the page cap", () => {
    const statement = conversationDirectoryStatement("org", {
      thread_ids: ["crm:a", "crm:b"],
    }, "1 = 1");
    assert.match(statement.sql, /th\.thread_id IN \(\?, \?\)/);
    assert.equal(statement.params.at(-1), 2);
    assert.equal(statement.params[1], "crm:a");
    assert.equal(statement.params[2], "crm:b");
  });

  it("scans every shown conversation when the caller asks for the full set", () => {
    const statement = conversationDirectoryStatement("org", {
      list: "shown",
      uncapped: true,
    }, "1 = 1");
    assert.doesNotMatch(statement.sql, /LIMIT \?/);
    assert.equal(statement.params.includes(50), false);
  });
});
