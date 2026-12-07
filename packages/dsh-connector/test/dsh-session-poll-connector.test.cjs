const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { SURFACE_MEDIA_TYPE } = require("@regenic/connector-contract");
const { verifyPollConnectorConformance } = require("@regenic/connector-test-utils");
const { DshCliSessionClient, DshSessionPollConnector, MemoryDshRunLog } = require("../dist");

function run(seq, task, stdout) {
  return {
    run_id: `run-${seq}`,
    seq,
    task,
    stdout,
    started_at: "2026-08-21T00:00:00.000Z",
    finished_at: "2026-08-21T00:00:01.000Z",
  };
}

function createConnector(log) {
  return new DshSessionPollConnector(new DshCliSessionClient(log), {
    connector_id: "dsh-session",
    org_id: "local-owner",
    session_id: "dsh-main",
    now: () => "2026-08-21T00:00:00.000Z",
  });
}

describe("DshSessionPollConnector", () => {
  it("maps journaled CLI runs into inbound and outbound records", async () => {
    const connector = createConnector(new MemoryDshRunLog([run(0, "Hello", "Hi")]));
    const result = await connector.poll(null);

    assert.equal(result.next_cursor, "1");
    assert.deepEqual(result.poll_hint, {
      live_seeded: true,
      history_pending: false,
    });
    assert.equal(result.batch.records[0].external_id, "dsh-main:0");
    assert.equal(result.batch.records[0].actor.id, "user");
    assert.deepEqual(result.batch.records[0].direction_tags, ["outbound"]);
    assert.equal(surfaceKind(result.batch.records[0]), "user");
    assert.equal(result.batch.records[1].external_id, "dsh-main:1");
    assert.equal(result.batch.records[1].actor.id, "assistant");
    assert.deepEqual(result.batch.records[1].direction_tags, ["inbound"]);
    assert.equal(surfaceKind(result.batch.records[1]), "assistant");
  });

  it("maps DSH web history like the harness conversation nodes", async () => {
    const connector = new DshSessionPollConnector(
      {
        async sessionHistory() {
          return {
            hasMore: false,
            events: [
              {
                type: "user/message",
                seq: 1,
                time: 1_724_208_000_000,
                data: {
                  role: "user",
                  content: [{ type: "text", text: "Review the form" }],
                  source: { kind: "user" },
                },
              },
              {
                type: "user/message",
                seq: 2,
                time: 1_724_208_000_100,
                data: {
                  role: "user",
                  content: [{ type: "text", text: "Current runtime context" }],
                  source: { kind: "plugin", plugin: "dsh-agent-instructions" },
                },
              },
              {
                type: "assistant/message",
                seq: 3,
                time: 1_724_208_000_200,
                data: {
                  turn: 1,
                  step: 1,
                  message: {
                    role: "assistant",
                    content: [
                      { type: "reasoning", text: "I should inspect the diff." },
                      { type: "tool-call", id: "call_1", name: "bash", arguments: "{}" },
                    ],
                    source: { kind: "model", provider: "deepseek-official", model: "deepseek-v4-flash" },
                  },
                },
              },
              {
                type: "assistant/chunk",
                seq: 4,
                time: 1_724_208_000_300,
                data: { turn: 1, step: 2, chunk: { type: "text-delta", text: "ignore" } },
              },
              {
                type: "assistant/message",
                seq: 5,
                time: 1_724_208_000_400,
                data: {
                  turn: 1,
                  step: 2,
                  message: {
                    role: "assistant",
                    content: [
                      { type: "reasoning", text: "Ready to answer." },
                      { type: "text", text: "The form is ready to ship." },
                    ],
                    source: { kind: "model", provider: "deepseek-official", model: "deepseek-v4-flash" },
                  },
                },
              },
            ],
          };
        },
      },
      {
        connector_id: "dsh-session",
        org_id: "local-owner",
        session_id: "sess-web",
        now: () => "2026-08-21T00:00:00.000Z",
      },
    );

    const result = await connector.poll(null);
    assert.deepEqual(
      result.batch.records.map((record) => [
        record.external_id,
        record.actor.id,
        surfaceKind(record),
        record.direction_tags,
      ]),
      [
        ["sess-web:1", "user", "user", ["outbound"]],
        ["sess-web:2", "plugin", "system", ["inbound"]],
        ["sess-web:5", "assistant", "assistant", ["inbound"]],
      ],
    );
    assert.match(result.batch.records[2].content[0].text, /ready to ship/);
    assert.doesNotMatch(result.batch.records[2].content[0].text, /Ready to answer/);
  });

  it("surfaces ask_user_question tool calls as assistant prompts", async () => {
    const connector = new DshSessionPollConnector(
      {
        async sessionHistory() {
          return {
            hasMore: false,
            events: [
              {
                type: "assistant/message",
                seq: 10,
                time: 1_724_208_001_000,
                data: {
                  message: {
                    content: [{ type: "text", text: "我需要先确认几个关键信息才能正确实现：" }],
                  },
                },
              },
              {
                type: "tool/call",
                seq: 11,
                time: 1_724_208_001_100,
                data: {
                  name: "bash",
                  arguments: "{\"command\":\"ls\"}",
                },
              },
              {
                type: "tool/call",
                seq: 12,
                time: 1_724_208_001_200,
                data: {
                  name: "ask_user_question",
                  arguments: JSON.stringify({
                    questions: [
                      {
                        id: "channel",
                        header: "发送渠道",
                        question: "日报通过什么方式发送给你？",
                        options: [
                          {
                            label: "写入本地文件（推荐）",
                            description: "每天生成一份 Markdown 日报",
                          },
                          { label: "Webhook / 邮件" },
                        ],
                      },
                      {
                        id: "scope",
                        question: "日报总结的范围是什么？",
                      },
                    ],
                  }),
                },
              },
            ],
          };
        },
      },
      {
        connector_id: "dsh-session",
        org_id: "local-owner",
        session_id: "sess-ask",
        now: () => "2026-08-21T00:00:00.000Z",
      },
    );

    const result = await connector.poll(null);
    assert.deepEqual(
      result.batch.records.map((record) => [
        record.external_id,
        surfaceKind(record),
      ]),
      [
        ["sess-ask:10", "assistant"],
        ["sess-ask:12", "assistant"],
      ],
    );
    assert.match(result.batch.records[1].content[0].text, /日报通过什么方式发送给你？/);
    assert.match(result.batch.records[1].content[0].text, /写入本地文件（推荐）/);
    assert.match(result.batch.records[1].content[0].text, /日报总结的范围是什么？/);
    assert.doesNotMatch(result.batch.records[1].content[0].text, /bash/);
    assert.equal(surfaceActivity(result.batch.records[1]), "awaiting_user");
  });

  it("does not invent a working conversation when nothing is visible", async () => {
    const connector = new DshSessionPollConnector(
      {
        async sessionHistory() {
          return {
            hasMore: false,
            events: [
              {
                type: "tool/call",
                seq: 2,
                time: 1_724_208_002_100,
                data: {
                  name: "bash",
                  arguments: "{\"command\":\"ls\"}",
                },
              },
            ],
          };
        },
      },
      {
        connector_id: "dsh-session",
        org_id: "local-owner",
        session_id: "sess-empty",
        now: () => "2026-08-21T00:00:00.000Z",
      },
    );

    const result = await connector.poll(null);
    assert.deepEqual(result.batch.records, []);
    // Invisible-only history still advances past the walked seqs.
    assert.equal(result.next_cursor, "2");
  });

  it("seeds an empty tip with a concrete cursor so unseeded slots free", async () => {
    const connector = new DshSessionPollConnector(
      {
        async sessionHistory() {
          return { hasMore: false, events: [] };
        },
      },
      {
        connector_id: "dsh-session",
        org_id: "local-owner",
        session_id: "sess-blank",
        now: () => "2026-08-21T00:00:00.000Z",
      },
    );

    const result = await connector.poll(null);
    assert.deepEqual(result.batch.records, []);
    assert.equal(result.next_cursor, "-1");
  });

  it("marks invisible labor as a working thread status", async () => {
    const connector = new DshSessionPollConnector(
      {
        async sessionHistory() {
          return {
            hasMore: false,
            events: [
              {
                type: "user/message",
                seq: 1,
                time: 1_724_208_002_000,
                data: {
                  content: [{ type: "text", text: "Continue" }],
                  source: { kind: "user" },
                },
              },
              {
                type: "tool/call",
                seq: 2,
                time: 1_724_208_002_100,
                data: {
                  name: "bash",
                  arguments: "{\"command\":\"ls\"}",
                },
              },
            ],
          };
        },
      },
      {
        connector_id: "dsh-session",
        org_id: "local-owner",
        session_id: "sess-work",
        now: () => "2026-08-21T00:00:00.000Z",
      },
    );

    const result = await connector.poll(null);
    assert.deepEqual(
      result.batch.records.map((record) => [
        record.external_id,
        record.type,
        surfaceKind(record),
        surfaceActivity(record),
      ]),
      [
        ["sess-work:1", "message", "user", undefined],
        ["sess-work:2", "thread_status", "system", "working"],
      ],
    );
    assert.match(result.batch.records[1].content[0].text, /Still working/);
  });

  it("marks an in-progress chunk as working when it is the latest event", async () => {
    const connector = new DshSessionPollConnector(
      {
        async sessionHistory() {
          return {
            hasMore: false,
            events: [
              {
                type: "user/message",
                seq: 3,
                time: 1_724_208_002_200,
                data: {
                  content: [{ type: "text", text: "Continue" }],
                  source: { kind: "user" },
                },
              },
              {
                type: "assistant/chunk",
                seq: 4,
                time: 1_724_208_002_300,
                data: { chunk: { type: "text-delta", text: "Deep diving" } },
              },
            ],
          };
        },
      },
      {
        connector_id: "dsh-session",
        org_id: "local-owner",
        session_id: "sess-chunk",
        now: () => "2026-08-21T00:00:00.000Z",
      },
    );

    const result = await connector.poll(null);
    assert.deepEqual(
      result.batch.records.map((record) => [
        record.external_id,
        record.type,
        surfaceActivity(record),
      ]),
      [
        ["sess-chunk:3", "message", undefined],
        ["sess-chunk:4", "thread_status", "working"],
      ],
    );
  });

  it("does not add a working marker when invisible labor follows a visible reply", async () => {
    const connector = new DshSessionPollConnector(
      {
        async sessionHistory() {
          return {
            hasMore: false,
            events: [
              {
                type: "user/message",
                seq: 1,
                time: 1_724_208_002_000,
                data: {
                  content: [{ type: "text", text: "只用一句话回复：pong" }],
                  source: { kind: "user" },
                },
              },
              {
                type: "assistant/message",
                seq: 2,
                time: 1_724_208_002_100,
                data: {
                  message: { content: [{ type: "text", text: "pong" }] },
                },
              },
              {
                type: "tool/call",
                seq: 3,
                time: 1_724_208_002_200,
                data: {
                  name: "bash",
                  arguments: "{\"command\":\"ls\"}",
                },
              },
            ],
          };
        },
      },
      {
        connector_id: "dsh-session",
        org_id: "local-owner",
        session_id: "sess-replied",
        now: () => "2026-08-21T00:00:00.000Z",
      },
    );

    const result = await connector.poll(null);
    assert.deepEqual(
      result.batch.records.map((record) => [
        record.external_id,
        record.type,
        surfaceKind(record),
        surfaceActivity(record),
      ]),
      [
        ["sess-replied:1", "message", "user", undefined],
        ["sess-replied:2", "message", "assistant", undefined],
      ],
    );
  });

  it("does not add a working marker after a visible assistant reply", async () => {
    const connector = new DshSessionPollConnector(
      {
        async sessionHistory() {
          return {
            hasMore: false,
            events: [
              {
                type: "assistant/reasoning",
                seq: 7,
                time: 1_724_208_003_000,
                data: {},
              },
              {
                type: "assistant/message",
                seq: 8,
                time: 1_724_208_003_100,
                data: {
                  message: { content: [{ type: "text", text: "Here is the outline." }] },
                },
              },
            ],
          };
        },
      },
      {
        connector_id: "dsh-session",
        org_id: "local-owner",
        session_id: "sess-done",
        now: () => "2026-08-21T00:00:00.000Z",
      },
    );

    const result = await connector.poll(null);
    assert.deepEqual(
      result.batch.records.map((record) => [
        record.external_id,
        surfaceKind(record),
        surfaceActivity(record),
      ]),
      [["sess-done:8", "assistant", undefined]],
    );
  });

  it("maps DSH turn/start and turn/end as thread status, not speech", async () => {
    const connector = new DshSessionPollConnector(
      {
        async sessionHistory() {
          return {
            hasMore: false,
            events: [
              {
                type: "turn/start",
                seq: 1,
                time: 1_724_208_004_000,
                data: { turn: 1 },
              },
              {
                type: "user/message",
                seq: 2,
                time: 1_724_208_004_100,
                data: {
                  content: [{ type: "text", text: "Approve travel" }],
                  source: { kind: "user" },
                },
              },
              {
                type: "assistant/message",
                seq: 3,
                time: 1_724_208_004_200,
                data: {
                  message: { content: [{ type: "text", text: "Looking now." }] },
                },
              },
              {
                type: "tool/call",
                seq: 4,
                time: 1_724_208_004_300,
                data: {
                  name: "bash",
                  arguments: "{\"command\":\"ls\"}",
                },
              },
              {
                type: "assistant/message",
                seq: 5,
                time: 1_724_208_004_400,
                data: {
                  message: {
                    content: [{ type: "text", text: "The travel request is approved." }],
                  },
                },
              },
              {
                type: "turn/end",
                seq: 6,
                time: 1_724_208_004_500,
                data: { turn: 1, reason: { kind: "completed" } },
              },
            ],
          };
        },
      },
      {
        connector_id: "dsh-session",
        org_id: "local-owner",
        session_id: "sess-turn",
        now: () => "2026-08-21T00:00:00.000Z",
      },
    );

    const result = await connector.poll(null);
    assert.deepEqual(
      result.batch.records.map((record) => [
        record.external_id,
        record.type,
        surfaceKind(record),
        surfaceActivity(record),
        surfaceOf(record).turn?.state,
        surfaceOf(record).turn?.reason,
      ]),
      [
        ["sess-turn:1", "thread_status", "system", "working", "open", undefined],
        ["sess-turn:2", "message", "user", undefined, undefined, undefined],
        ["sess-turn:3", "message", "assistant", undefined, undefined, undefined],
        ["sess-turn:5", "message", "assistant", undefined, undefined, undefined],
        ["sess-turn:6", "thread_status", "system", undefined, "ended", "completed"],
      ],
    );
  });

  it("reports the increase since the last session total, on the newest ended turn", async () => {
    let reads = 0;
    const connector = new DshSessionPollConnector(
      {
        async sessionHistory() {
          if (reads === 0) {
            return {
              hasMore: false,
              events: [
                turnEnd(4),
                turnEnd(6),
              ],
            };
          }
          return { hasMore: false, events: [turnEnd(8)] };
        },
        async sessionTokenUsage() {
          reads += 1;
          return reads === 1
            ? { uncached_input_tokens: 100, cache_read_tokens: 40, cache_write_tokens: 0, output_tokens: 10 }
            : { uncached_input_tokens: 130, cache_read_tokens: 40, cache_write_tokens: 1, output_tokens: 16 };
        },
      },
      {
        connector_id: "dsh-session",
        org_id: "local-owner",
        session_id: "sess-usage",
        now: () => "2026-08-21T00:00:00.000Z",
      },
    );
    const first = await connector.poll(null);
    assert.equal(surfaceOf(first.batch.records[0]).usage, undefined);
    assert.equal(surfaceOf(first.batch.records[1]).usage, undefined);
    assert.equal(first.next_cursor, "6+100,40,0,10");

    const second = await connector.poll({ value: first.next_cursor });
    assert.deepEqual(surfaceOf(second.batch.records[0]).usage, {
      uncached_input_tokens: 30,
      cache_write_tokens: 1,
      output_tokens: 6,
    });
    assert.equal(second.next_cursor, "8+130,40,1,16");
  });

  it("keeps an ended turn when the session total cannot be read", async () => {
    let fail = true;
    const connector = new DshSessionPollConnector(
      {
        async sessionHistory() {
          return {
            hasMore: false,
            events: [
              {
                type: "user/message",
                seq: 7,
                time: 1_724_208_004_000,
                data: { content: [{ type: "text", text: "继续" }] },
              },
              turnEnd(8),
            ],
          };
        },
        async sessionTokenUsage() {
          if (fail) throw new Error("projections down");
          return { uncached_input_tokens: 100, cache_read_tokens: 40, cache_write_tokens: 0, output_tokens: 12 };
        },
      },
      {
        connector_id: "dsh-session",
        org_id: "local-owner",
        session_id: "sess-usage",
        now: () => "2026-08-21T00:00:00.000Z",
      },
    );
    const held = await connector.poll({ value: "6+100,40,0,10" });
    assert.deepEqual(held.batch.records.map((record) => record.external_id), ["sess-usage:7"]);
    assert.equal(held.next_cursor, "7+100,40,0,10");
    fail = false;
    const retried = await connector.poll({ value: held.next_cursor });
    assert.equal(retried.batch.records[0].external_id, "sess-usage:8");
    assert.deepEqual(surfaceOf(retried.batch.records[0]).usage, { output_tokens: 2 });
  });

  it("keeps working after an assistant face while the DSH turn is still open", async () => {
    const connector = new DshSessionPollConnector(
      {
        async sessionHistory() {
          return {
            hasMore: false,
            events: [
              {
                type: "turn/start",
                seq: 1,
                time: 1_724_208_005_000,
                data: { turn: 1 },
              },
              {
                type: "assistant/message",
                seq: 2,
                time: 1_724_208_005_100,
                data: {
                  message: { content: [{ type: "text", text: "Checking." }] },
                },
              },
              {
                type: "tool/call",
                seq: 3,
                time: 1_724_208_005_200,
                data: {
                  name: "bash",
                  arguments: "{\"command\":\"ls\"}",
                },
              },
            ],
          };
        },
      },
      {
        connector_id: "dsh-session",
        org_id: "local-owner",
        session_id: "sess-open-turn",
        now: () => "2026-08-21T00:00:00.000Z",
      },
    );

    const result = await connector.poll(null);
    const last = result.batch.records[result.batch.records.length - 1];
    assert.equal(last.type, "thread_status");
    assert.equal(surfaceActivity(last), "working");
    assert.equal(surfaceOf(last).turn.state, "open");
  });

  it("only accepts events after the committed seq cursor", async () => {
    const connector = createConnector(new MemoryDshRunLog([
      run(0, "Old", "Old reply"),
      run(1, "New", "New reply"),
    ]));
    const result = await connector.poll({ value: "1" });
    assert.equal(result.batch.records.length, 2);
    assert.equal(result.batch.records[0].external_id, "dsh-main:2");
    assert.equal(result.next_cursor, "3");
  });

  it("returns one history page and resumes from the cursor", async () => {
    const client = pagingHistoryClient(6, 2);
    const connector = new DshSessionPollConnector(client, {
      connector_id: "dsh-session",
      org_id: "local-owner",
      session_id: "dsh-main",
      page_size: 2,
      max_history_pages: 100,
      now: () => "2026-08-21T00:00:00.000Z",
    });

    const first = await connector.poll(null);
    assert.deepEqual(client.calls, [
      { sessionId: "dsh-main", maxMessages: 2, beforeSeq: undefined },
    ]);
    assert.deepEqual(first.batch.records, []);
    assert.equal(first.next_cursor, "-1:4");
    assert.equal(first.has_more, true);
    assert.equal(first.poll_hint.history_pending, true);

    const second = await connector.poll({ value: first.next_cursor });
    assert.equal(second.next_cursor, "-1:2");
    assert.equal(second.has_more, true);
    assert.deepEqual(client.calls[1], {
      sessionId: "dsh-main",
      maxMessages: 2,
      beforeSeq: 4,
    });

    const third = await connector.poll({ value: second.next_cursor });
    assert.deepEqual(third.batch.records.map((record) => record.external_id), [
      "dsh-main:0",
      "dsh-main:1",
    ]);
    assert.equal(third.next_cursor, "1");
    assert.notEqual(third.has_more, true);
    assert.equal(third.poll_hint.history_pending, false);
    assert.equal(client.calls.length, 3);
  });

  it("returns the requested DSH history page without using the ingest cursor", async () => {
    const client = pagingHistoryClient(6, 2);
    const connector = new DshSessionPollConnector(client, {
      connector_id: "dsh-session",
      org_id: "local-owner",
      session_id: "dsh-main",
      page_size: 2,
      now: () => "2026-08-21T00:00:00.000Z",
    });

    await connector.poll(null);
    const tail = await connector.historyPage();
    const older = await connector.historyPage({ beforeSeq: 4, maxMessages: 2 });

    assert.deepEqual(tail.events.map((event) => event.seq), [4, 5]);
    assert.equal(tail.hasMore, true);
    assert.deepEqual(older.events.map((event) => event.seq), [2, 3]);
    assert.equal(older.hasMore, true);
  });

  it("passes the reusable poll connector conformance suite", async () => {
    const connector = createConnector(new MemoryDshRunLog([run(0, "Hello", "Hi")]));
    const report = await verifyPollConnectorConformance({
      connector,
      cursor: null,
      connector_id: "dsh-session",
      source: "dsh",
    });
    assert.deepEqual(report, {
      delivery_id: report.delivery_id,
      record_count: 2,
      next_cursor: "1",
    });
  });
});

function pagingHistoryClient(count, pageSize) {
  const events = Array.from({ length: count }, (_, seq) => historyEvent(seq));
  const calls = [];
  return {
    calls,
    async sessionHistory(input) {
      calls.push({
        sessionId: input.sessionId,
        maxMessages: input.maxMessages,
        beforeSeq: input.beforeSeq,
      });
      const older = input.beforeSeq === undefined
        ? events
        : events.filter((event) => event.seq < input.beforeSeq);
      const cap = input.maxMessages ?? pageSize;
      return {
        events: older.slice(-cap),
        hasMore: older.length > cap,
      };
    },
  };
}

function surfaceKind(record) {
  return surfaceOf(record).kind;
}

function surfaceActivity(record) {
  return surfaceOf(record).activity;
}

function turnEnd(seq) {
  return {
    type: "turn/end",
    seq,
    time: 1_724_208_004_500,
    data: { turn: 1, reason: { kind: "completed" } },
  };
}

function surfaceOf(record) {
  const part = record.content.find(
    (entry) => entry.role === "metadata" && entry.media_type === SURFACE_MEDIA_TYPE,
  );
  return JSON.parse(part.text);
}

function historyEvent(seq) {
  const inbound = seq % 2 === 1;
  return {
    type: inbound ? "assistant/message" : "user/message",
    seq,
    time: 1_724_208_000_000 + seq,
    data: inbound
      ? { message: { content: [{ type: "text", text: `a${seq}` }] } }
      : { content: [{ type: "text", text: `u${seq}` }], source: { kind: "user" } },
  };
}
