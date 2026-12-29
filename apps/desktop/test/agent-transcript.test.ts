import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  activityGroupSeconds,
  activityGroupSummary,
  activityKind,
  activityStepHint,
  activityStepLabel,
  agentDisplayText,
  agentPromptTitle,
  isAgentTranscript,
  threadDisplayRows,
} from "../src/renderer/src/agent-transcript.ts";
import type { InboxViewItem } from "../src/renderer/src/types.ts";

function item(input: {
  id: string;
  text: string;
  kind?: InboxViewItem["kind"];
  record_class?: InboxViewItem["record_class"];
  native_type?: string;
  purpose?: InboxViewItem["purpose"];
  payload?: unknown;
}): InboxViewItem {
  return {
    decision: {
      event_id: input.id,
      org_id: "org",
      disposition: "current_work",
      layer: "L1_event",
      reason_codes: [],
      score: 1,
      decided_at: "2026-08-23T12:00:00.000Z",
    },
    event: {
      id: input.id,
      org_id: "org",
      source: "cursor",
      external_id: input.id,
      operation: "create",
      occurred_at: "2026-08-23T12:00:00.000Z",
      ingested_at: "2026-08-23T12:00:00.000Z",
      attrs: input.payload === undefined ? undefined : { payload: input.payload },
    },
    body_text: input.text,
    channel: "cursor",
    channel_label: "Cursor",
    kind: input.kind ?? "assistant",
    direction: input.kind === "user" ? "outbound" : "inbound",
    can_send: true,
    record_class: input.record_class,
    native_type: input.native_type,
    purpose: input.purpose,
  };
}

describe("agent transcript", () => {
  it("detects agent sessions from declared surface fields", () => {
    assert.equal(isAgentTranscript({ list_title: "prompt" }), true);
    assert.equal(isAgentTranscript({ thread_facet: "agent" }), true);
    assert.equal(isAgentTranscript({ list_title: "conversation", thread_facet: "chat" }), false);
  });

  it("shows the person's words instead of the executor brief", () => {
    const brief = item({
      id: "u1",
      kind: "user",
      text: `# 你的角色
你是用户的个人助手。

# 本轮
用户消息（2026-12-26 09:05 Asia/Shanghai）：
帮我定一下明天的午饭

Use only the regenic-context tools for recurring work.`,
    });
    assert.equal(agentDisplayText(brief, true), "帮我定一下明天的午饭");
    assert.equal(agentPromptTitle(brief.body_text), "帮我定一下明天的午饭");
    const followUp = `# 本轮
用户消息（2026-12-26 09:56 Asia/Shanghai）：
补充甲1：只用一句话补充 API 包名。

Use only the regenic-context tools for recurring work.`;
    assert.equal(agentPromptTitle(followUp), "补充甲1：只用一句话补充 API 包名。");
  });

  it("groups consecutive activity and hides protocol continuations", () => {
    const rows = threadDisplayRows(
      [
        item({
          id: "u1",
          kind: "user",
          text: "帮我定一下明天的午饭",
        }),
        item({
          id: "t1",
          record_class: "activity",
          native_type: "thinkingMessage",
          text: "先问中餐还是西餐",
        }),
        item({
          id: "t2",
          record_class: "activity",
          native_type: "toolCall",
          purpose: "tool",
          text: "toolCall",
          payload: {
            toolCall: {
              mcpToolCall: { args: { name: "regenic-context-ask_user" } },
            },
          },
        }),
        item({
          id: "q1",
          record_class: "activity",
          native_type: "step/start",
          text: "step/start",
        }),
        item({
          id: "a1",
          text: "明天午饭可以吃番茄炒蛋盖饭。",
        }),
        item({
          id: "p1",
          kind: "user",
          text: "客户端工具已经返回结果。根据结果继续，不要重复调用已经完成的工具。",
        }),
        item({
          id: "p2",
          text: "User answered: 西餐 (`call_id: call-1`). Continuing from that result with regenic-context tools.",
        }),
      ],
      true,
    );
    assert.deepEqual(
      rows.map((row) => row.kind),
      ["item", "activity", "item"],
    );
    const group = rows[1];
    assert.equal(group?.kind, "activity");
    if (group?.kind === "activity") {
      assert.equal(activityKind(group.items[0]!), "thought");
      assert.equal(activityKind(group.items[1]!), "tool");
      assert.equal(activityStepLabel(group.items[1]!), "ask_user");
      assert.equal(
        activityKind({
          native_type: undefined,
          body_text: "toolCall",
          purpose: undefined,
        }),
        "tool",
      );
      assert.deepEqual(activityGroupSummary(group.items), {
        tools: ["ask_user"],
        toolCount: 1,
        thoughtCount: 1,
        quietCount: 1,
      });
    }
  });

  it("leaves chat transcripts ungrouped", () => {
    const messages = [
      item({ id: "u1", kind: "user", text: "hello" }),
      item({
        id: "t1",
        record_class: "activity",
        native_type: "tool/call",
        text: "bash",
      }),
    ];
    assert.equal(threadDisplayRows(messages, false).length, 2);
  });

  it("hints each step with its tool argument or first thought line", () => {
    const remember = item({
      id: "t1",
      record_class: "activity",
      native_type: "toolCall",
      text: "toolCall",
      payload: {
        toolCall: {
          mcpToolCall: {
            args: {
              name: "regenic-context-v1_remember",
              args: { run_id: "run-1", key: "work.device", text: "工作笔记本型号是白榆 W935" },
            },
          },
        },
      },
    });
    assert.equal(activityStepLabel(remember), "remember");
    assert.equal(activityStepHint(remember), "工作笔记本型号是白榆 W935");
    const thought = item({
      id: "th1",
      record_class: "activity",
      native_type: "thinkingMessage",
      text: "\n  先问清楚口味\n再给建议",
    });
    assert.equal(activityStepHint(thought), "先问清楚口味");
    const listed = item({
      id: "t2",
      record_class: "activity",
      native_type: "toolCall",
      text: "toolCall",
      payload: { toolCall: { getMcpToolsToolCall: { args: {} } } },
    });
    assert.equal(activityStepHint(listed), undefined);
  });

  it("measures how long an activity group ran", () => {
    const first = item({ id: "a", record_class: "activity", native_type: "toolCall", text: "toolCall" });
    const last = item({ id: "b", record_class: "activity", native_type: "toolCall", text: "toolCall" });
    last.event.occurred_at = "2026-08-23T12:00:42.000Z";
    assert.equal(activityGroupSeconds([first, last]), 42);
    assert.equal(activityGroupSeconds([first]), 0);
  });
});
