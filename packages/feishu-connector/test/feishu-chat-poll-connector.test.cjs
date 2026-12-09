const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { verifyPollConnectorConformance } = require("@regenic/connector-test-utils");
const {
  FeishuApiError,
  FeishuChatEgress,
  feishuChatDriver,
  FeishuChatPollConnector,
  extractFeishuMedia,
  extractFeishuText,
  applyFeishuPlainMentions,
  feishuMentionNameIndex,
  feishuMentionText,
  feishuOutgoingBody,
  feishuPlainMentionNames,
  feishuConversationAttributes,
  feishuConversationKind,
  lastFeishuInbound,
  nextFeishuCursor,
  planFeishuHistoryRequest,
  decodeFeishuCursor,
  deferredHistoryToken,
  feishuPollHint,
  needsRecentSeed,
  resetFeishuAttention,
  clearFeishuMediaJobsForTests,
  peekFeishuMediaJobsForTests,
  setFeishuMediaJobsRootForTests,
  loadFeishuMediaJobs,
  pullingFeishuLocators,
  queuedFeishuLocators,
  requeueFeishuMediaJob,
  selectFeishuMediaPull,
  retainRequeuedMediaJobs,
  saveFeishuMediaJobs,
  filenameForMedia,
  sniffMediaType,
} = require("../dist");

const { beforeEach, afterEach } = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

let mediaJobsRoot;

beforeEach(() => {
  mediaJobsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-media-jobs-"));
  setFeishuMediaJobsRootForTests(mediaJobsRoot);
});

afterEach(() => {
  clearFeishuMediaJobsForTests();
  setFeishuMediaJobsRootForTests(undefined);
});

function createConnector(client, extras = {}) {
  return new FeishuChatPollConnector(client, {
    connector_id: "feishu-chat",
    org_id: "local-owner",
    chat_id: "oc_1",
    chat_name: "engineering",
    now: () => "2026-08-12T00:00:00.000Z",
    ...extras,
  });
}

function surfaceOf(record) {
  return JSON.parse(record.content.find((part) => part.role === "metadata").text);
}

function textItem(overrides = {}) {
  return {
    message_id: "om_1",
    msg_type: "text",
    create_time: "1723420800000",
    sender: { id: "ou_1", sender_type: "user", name: "Ada" },
    body: { content: JSON.stringify({ text: "Root" }) },
    ...overrides,
  };
}

describe("feishu conversation columns", () => {
  it("declares the five columns and fills a bag from one chat read", () => {
    assert.deepEqual(
      feishuChatDriver.subjectCatalog().conversation_fields.map((field) => field.key),
      ["chat_mode", "external", "description", "chat_tag", "user_count"],
    );
    assert.deepEqual(feishuConversationAttributes({
      chat_mode: "group",
      external: false,
      description: " 华东客户 ",
      chat_tag: "customer_service",
      user_count: "18",
    }), {
      chat_mode: "group",
      external: "internal",
      description: "华东客户",
      chat_tag: "customer_service",
      user_count: "18",
    });
    assert.equal(feishuConversationAttributes({ chat_tag: "no_tag", chat_mode: "group" })?.chat_tag, undefined);
    assert.deepEqual(feishuConversationAttributes({
      conversation_mode: "topic",
      external: true,
      user_count: "02",
    }), {
      chat_mode: "topic",
      external: "external",
    });
    assert.equal(feishuConversationAttributes(null), undefined);
    assert.equal(feishuConversationAttributes({}), undefined);
  });
});

describe("feishuConversationKind", () => {
  it("does not default an unknown chat to group", () => {
    assert.equal(feishuConversationKind("p2p"), "direct");
    assert.equal(feishuConversationKind("group"), "group");
    assert.equal(feishuConversationKind(undefined), undefined);
    assert.equal(feishuConversationKind("topic"), undefined);
  });
});

describe("FeishuChatPollConnector", () => {
  it("maps text, post, thread replies, and drops unknown types", async () => {
    const calls = [];
    const connector = createConnector(
      {
        async listMessages(input) {
        calls.push(input);
        return {
          items: [
            textItem(),
            {
              message_id: "om_2",
              msg_type: "post",
              create_time: "1723420860000",
              root_id: "om_1",
              parent_id: "om_1",
              sender: { id: "cli_bot", sender_type: "app" },
              body: {
                content: JSON.stringify({
                  zh_cn: {
                    title: "Note",
                    content: [[{ tag: "text", text: "Reply" }]],
                  },
                }),
              },
            },
            {
              message_id: "om_3",
              msg_type: "image",
              sender: { id: "ou_1", sender_type: "user" },
              body: { content: "{}" },
            },
            {
              message_id: "om_4",
              msg_type: "text",
              deleted: true,
              sender: { id: "ou_1", sender_type: "user" },
              body: { content: JSON.stringify({ text: "gone" }) },
            },
          ],
          has_more: true,
          page_token: "page-2",
        };
      },
      },
      { chat_mode: "group" },
    );

    const result = await connector.poll({
      value: JSON.stringify({
        page_token: "page-1",
        recent_seeded: true,
      }),
    });

    assert.deepEqual(calls, [
      {
        chat_id: "oc_1",
        page_size: 50,
        page_token: "page-1",
        start_time: undefined,
        sort_type: "ByCreateTimeAsc",
      },
    ]);
    assert.equal(result.batch.records.length, 2);
    assert.equal(result.batch.records[0].external_id, "oc_1:om_1");
    assert.equal(result.batch.records[0].type, "message");
    assert.equal(result.batch.records[1].type, "thread_reply");
    assert.equal(result.batch.records[1].parent_external_id, "oc_1:om_1");
    assert.equal(result.batch.records[0].actor.display_name, "Ada");
    assert.equal(result.batch.records[0].scope.name, "engineering");
    assert.equal(result.batch.records[1].scope.name, "engineering");
    const surface = JSON.parse(
      result.batch.records[0].content.find((part) => part.role === "metadata").text,
    );
    assert.equal(surface.conversation_label, "engineering");
    assert.equal(surface.conversation_kind, "group");
    assert.equal(surface.actor_label, "Ada");
    assert.equal(surface.direction, "inbound");
    assert.equal(
      result.next_cursor,
      JSON.stringify({
        page_token: "page-2",
        start_time: "1723420860",
        recent_seeded: true,
      }),
    );
    assert.equal(result.next_cursor, result.batch.next_cursor);
    assert.equal(result.has_more, true);
  });

  it("stamps conversation columns on the newest record only", async () => {
    let reads = 0;
    const connector = createConnector({
      async listMessages() {
        return {
          items: [
            textItem({ message_id: "om_old", create_time: "1723420800000" }),
            textItem({ message_id: "om_new", create_time: "1723420900000", body: { content: JSON.stringify({ text: "Later" }) } }),
          ],
          has_more: false,
        };
      },
      async getChat() {
        reads += 1;
        return {
          chat_id: "oc_1",
          name: "客户群",
          chat_mode: "group",
          external: true,
          description: "华东客户",
          chat_tag: "customer_service",
          user_count: "18",
        };
      },
    });
    const result = await connector.poll(null);
    assert.equal(reads, 1);
    assert.equal(result.batch.records.length, 2);
    const older = surfaceOf(result.batch.records[0]);
    const newer = surfaceOf(result.batch.records[1]);
    assert.equal(older.conversation_attributes, undefined);
    assert.deepEqual(newer.conversation_attributes, {
      chat_mode: "group",
      external: "external",
      description: "华东客户",
      chat_tag: "customer_service",
      user_count: "18",
    });
  });

  it("publishes a column change when the chat has no new message", async () => {
    let members = "18";
    const connector = createConnector({
      async listMessages() {
        return { items: [], has_more: false };
      },
      async getChat() {
        return {
          chat_id: "oc_1",
          name: "客户群",
          chat_mode: "group",
          external: true,
          description: "华东客户",
          chat_tag: "customer_service",
          user_count: members,
        };
      },
    });
    const seeded = {
      value: JSON.stringify({ recent_seeded: true, start_time: "1723420900" }),
    };
    const first = await connector.poll(seeded);
    assert.equal(first.batch.records.length, 0);
    assert.equal(first.conversation_updates?.length, 1);
    assert.equal(first.conversation_updates[0].thread_id, "feishu:oc_1");
    assert.equal(first.conversation_updates[0].attributes.user_count, "18");
    assert.equal(first.conversation_updates[0].observed_at, "2026-08-12T00:00:00.000Z");
    const again = await connector.poll({ value: first.next_cursor });
    assert.equal(again.conversation_updates, undefined);
    members = "19";
    const changed = await connector.poll({ value: again.next_cursor });
    assert.equal(changed.batch.records.length, 0);
    assert.equal(changed.conversation_updates?.length, 1);
    assert.equal(changed.conversation_updates[0].attributes.user_count, "19");
    assert.equal(
      changed.conversation_updates[0].observed_at,
      first.conversation_updates[0].observed_at,
    );
  });

  it("keeps the messages when the chat read fails", async () => {
    const connector = createConnector({
      async listMessages() {
        return { items: [textItem()], has_more: false };
      },
      async getChat() {
        throw new Error("chat unavailable");
      },
    });
    const result = await connector.poll(null);
    assert.equal(result.batch.records.length, 1);
    assert.equal(surfaceOf(result.batch.records[0]).conversation_attributes, undefined);
  });

  it("does not stamp group when chat_mode is still unknown", async () => {
    const connector = createConnector({
      async listMessages() {
        return { items: [textItem()], has_more: false };
      },
    });
    const result = await connector.poll({
      value: JSON.stringify({ recent_seeded: true, media_synced: true }),
    });
    const surface = JSON.parse(
      result.batch.records[0].content.find((part) => part.role === "metadata").text,
    );
    assert.equal(surface.conversation_kind, undefined);
    connector.rememberChat({ chat_mode: "p2p" });
    assert.equal(connector.describeChat().chat_mode, "p2p");
    const again = await connector.poll({
      value: JSON.stringify({ recent_seeded: true, media_synced: true }),
    });
    const direct = JSON.parse(
      again.batch.records[0].content.find((part) => part.role === "metadata").text,
    );
    assert.equal(direct.conversation_kind, "direct");
  });

  it("marks my Feishu history as outbound and remembers only newer peer inbound", async () => {
    resetFeishuAttention();
    const connector = createConnector(
      {
        async listMessages() {
          return {
            items: [
              textItem({
                message_id: "om_old",
                create_time: "1723420860000",
                sender: { id: "ou_peer", sender_type: "user", name: "Bea" },
                body: { content: JSON.stringify({ text: "old peer" }) },
              }),
              textItem({
                message_id: "om_mine",
                create_time: "1723420900000",
                sender: { id: "ou_me", sender_type: "user", name: "Me" },
                body: { content: JSON.stringify({ text: "from phone" }) },
              }),
              textItem({
                message_id: "om_new",
                create_time: "1723420800000",
                sender: { id: "ou_peer", sender_type: "user", name: "Bea" },
                body: { content: JSON.stringify({ text: "listed last" }) },
              }),
            ],
            has_more: false,
          };
        },
      },
      { self_user_id: "ou_me" },
    );
    const result = await connector.poll(null);
    assert.equal(result.batch.records.length, 3);
    const directions = result.batch.records.map((record) =>
      JSON.parse(record.content.find((part) => part.role === "metadata").text)
        .direction,
    );
    assert.deepEqual(directions, ["inbound", "outbound", "inbound"]);
    assert.equal(lastFeishuInbound("oc_1"), "om_old");
  });

  it("keeps a start_time cursor after the history page is caught up", async () => {
    const connector = createConnector({
      async listMessages() {
        return {
          items: [textItem({ create_time: "1723420800123" })],
          has_more: false,
        };
      },
    });
    const result = await connector.poll(null);
    assert.equal(
      result.next_cursor,
      JSON.stringify({
        start_time: "1723420800",
        recent_seeded: true,
      }),
    );
  });

  it("seeds the latest page first on a new conversation", async () => {
    const calls = [];
    const connector = createConnector({
      async listMessages(input) {
        calls.push(input);
        return {
          items: [
            textItem({
              message_id: "om_new",
              create_time: "1723500000000",
            }),
          ],
          has_more: true,
          page_token: "older",
        };
      },
    });
    const result = await connector.poll(null);
    assert.deepEqual(calls, [
      {
        chat_id: "oc_1",
        page_size: 50,
        sort_type: "ByCreateTimeDesc",
      },
    ]);
    assert.equal(result.batch.records[0].external_id, "oc_1:om_new");
    assert.equal(
      result.next_cursor,
      JSON.stringify({
        start_time: "1723500000",
        recent_seeded: true,
        history_token: "older",
      }),
    );
    assert.equal(result.has_more, false);
    assert.equal(result.poll_hint.history_pending, true);
  });

  it("skips attachment downloads when opening so the first page can land as text", async () => {
    const downloads = [];
    const connector = createConnector({
      async listMessages() {
        return {
          items: [
            {
              message_id: "om_img",
              msg_type: "image",
              create_time: "1723500000000",
              sender: { id: "ou_1", sender_type: "user", name: "Ada" },
              body: { content: JSON.stringify({ image_key: "img_shot" }) },
            },
          ],
          has_more: true,
          page_token: "older",
        };
      },
      async downloadResource(input) {
        downloads.push(input);
        return {
          bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
          media_type: "image/png",
          filename: "shot.png",
        };
      },
    });
    const result = await connector.poll(null, { media: false });
    const attachment = result.batch.records[0].content.find(
      (part) => part.role === "attachment",
    );
    assert.deepEqual(downloads, []);
    assert.equal(attachment.external_locator, "feishu:image:img_shot");
    assert.equal(attachment.bytes, undefined);
    assert.equal(result.has_more, false);
    assert.equal(result.poll_hint.history_pending, true);
    assert.equal(result.media_pending, true);
    assert.match(result.next_cursor ?? "", /"recent_seeded":true/);
    assert.equal(/"media_jobs"/.test(result.next_cursor ?? ""), false);
    assert.equal(
      (peekFeishuMediaJobsForTests("feishu-chat", "oc_1") ?? []).length,
      1,
    );
  });

  it("keeps live polling after the recent seed and only walks history when asked", async () => {
    const calls = [];
    const connector = createConnector({
      async listMessages(input) {
        calls.push(input);
        if (input.sort_type === "ByCreateTimeDesc" && input.page_token === "older") {
          return {
            items: [textItem({ message_id: "om_old", create_time: "1723400000000" })],
            has_more: true,
            page_token: "older-2",
          };
        }
        return {
          items: [textItem({ message_id: "om_live", create_time: "1723600000000" })],
          has_more: false,
        };
      },
    });
    const seeded = JSON.stringify({
      start_time: "1723500000",
      recent_seeded: true,
      history_token: "older",    });
    const live = await connector.poll({ value: seeded });
    const older = await connector.poll({ value: seeded }, { older: true });
    assert.deepEqual(calls[0], {
      chat_id: "oc_1",
      page_size: 50,
      page_token: undefined,
      start_time: "1723500000",
      sort_type: "ByCreateTimeAsc",
    });
    assert.deepEqual(calls[1], {
      chat_id: "oc_1",
      page_size: 50,
      page_token: "older",
      sort_type: "ByCreateTimeDesc",
    });
    assert.equal(live.batch.records[0].external_id, "oc_1:om_live");
    assert.equal(live.has_more, false);
    assert.equal(live.poll_hint.history_pending, true);
    assert.match(live.next_cursor ?? "", /"history_token":"older"/);
    assert.equal(older.batch.records[0].external_id, "oc_1:om_old");
    assert.match(older.next_cursor ?? "", /"history_token":"older-2"/);
    assert.match(older.next_cursor ?? "", /"start_time":"1723500000"/);
  });

  it("keeps a history walk when the newest page is refreshed", async () => {
    const calls = [];
    const connector = createConnector({
      async listMessages(input) {
        calls.push(input);
        if (input.page_token === "older-5") {
          return {
            items: [textItem({ message_id: "om_old", create_time: "1723000000000" })],
            has_more: true,
            page_token: "older-6",
          };
        }
        return {
          items: [textItem({ message_id: "om_new", create_time: "1723600000000" })],
          has_more: true,
          page_token: "older",
        };
      },
    });
    const seeded = JSON.stringify({
      start_time: "1723500000",
      recent_seeded: true,
      history_token: "older-5",
    });
    const live = await connector.poll({ value: seeded }, { latest: true });
    assert.deepEqual(calls[0], {
      chat_id: "oc_1",
      page_size: 50,
      page_token: undefined,
      start_time: "1723500000",
      sort_type: "ByCreateTimeAsc",
      timeout_ms: 8000,
    });
    assert.match(live.next_cursor ?? "", /"history_token":"older-5"/);
    assert.equal(live.has_more, true);
    assert.equal(live.poll_hint.history_pending, true);
    const older = await connector.poll({ value: live.next_cursor }, { older: true });
    assert.equal(calls[1].page_token, "older-5");
    assert.equal(calls[1].sort_type, "ByCreateTimeDesc");
    assert.equal(older.batch.records[0].external_id, "oc_1:om_old");
    assert.match(older.next_cursor ?? "", /"history_token":"older-6"/);
  });

  it("does not reopen a finished history walk from the newest page token", async () => {
    const connector = createConnector({
      async listMessages() {
        return {
          items: [textItem({ message_id: "om_new", create_time: "1723600000000" })],
          has_more: true,
          page_token: "older",
        };
      },
    });
    const caughtUp = JSON.stringify({
      start_time: "1723500000",
      recent_seeded: true,
    });
    const live = await connector.poll({ value: caughtUp }, { latest: true });
    assert.equal(/history_token/.test(live.next_cursor ?? ""), false);
    assert.equal(live.has_more, true);
    assert.equal(live.poll_hint.history_pending, false);
  });

  it("pages forward from the watermark instead of skipping to the newest page", async () => {
    const calls = [];
    const connector = createConnector({
      async listMessages(input) {
        calls.push(input);
        if (input.page_token === "forward-2") {
          return {
            items: [textItem({ message_id: "om_tip", create_time: "1723600000000" })],
            has_more: false,
          };
        }
        return {
          items: [textItem({ message_id: "om_gap", create_time: "1723550000000" })],
          has_more: true,
          page_token: "forward-2",
        };
      },
    });
    const seeded = JSON.stringify({
      start_time: "1723500000",
      recent_seeded: true,
    });
    const first = await connector.poll({ value: seeded }, { latest: true });
    assert.equal(first.batch.records[0].external_id, "oc_1:om_gap");
    assert.equal(first.has_more, true);
    const second = await connector.poll({ value: first.next_cursor }, { latest: true });
    assert.equal(calls[1].page_token, "forward-2");
    assert.equal(calls[1].sort_type, "ByCreateTimeAsc");
    assert.equal(second.batch.records[0].external_id, "oc_1:om_tip");
    assert.equal(second.has_more, false);
  });

  it("loads messages before the on-screen anchor without moving the history token", async () => {
    const calls = [];
    const anchorMs = 1723500000500;
    const connector = createConnector({
      async listMessages(input) {
        calls.push(input);
        return {
          items: [
            textItem({ message_id: "om_boundary", create_time: String(anchorMs) }),
            textItem({ message_id: "om_earlier", create_time: String(anchorMs - 400) }),
            textItem({ message_id: "om_older", create_time: "1723400000000" }),
          ],
          has_more: true,
          page_token: "shallow",
        };
      },
    });
    const seeded = JSON.stringify({
      start_time: "1723600000",
      recent_seeded: true,
      history_token: "older-5",
    });
    const older = await connector.poll(
      { value: seeded },
      {
        older: true,
        before: new Date(anchorMs).toISOString(),
        before_external_id: "oc_1:om_boundary",
      },
    );
    assert.deepEqual(calls[0], {
      chat_id: "oc_1",
      page_size: 50,
      end_time: "1723500000",
      sort_type: "ByCreateTimeDesc",
      timeout_ms: 8000,
    });
    assert.deepEqual(
      older.batch.records.map((record) => record.external_id),
      ["oc_1:om_earlier", "oc_1:om_older"],
    );
    assert.match(older.next_cursor ?? "", /"history_token":"older-5"/);
    assert.equal(/shallow/.test(older.next_cursor ?? ""), false);
    assert.equal(older.has_more, true);
    assert.equal(older.poll_hint.history_pending, true);
  });

  it("follows an anchored page past the boundary row and then closes history", async () => {
    const calls = [];
    const anchorMs = 1723500000500;
    const connector = createConnector({
      async listMessages(input) {
        calls.push(input);
        if (!input.page_token) {
          return {
            items: [textItem({ message_id: "om_boundary", create_time: String(anchorMs) })],
            has_more: true,
            page_token: "next-older",
          };
        }
        return {
          items: [textItem({ message_id: "om_older", create_time: "1723400000000" })],
          has_more: false,
        };
      },
    });
    const older = await connector.poll(
      {
        value: JSON.stringify({
          start_time: "1723600000",
          recent_seeded: true,
          history_token: "older-5",
        }),
      },
      {
        older: true,
        before: new Date(anchorMs).toISOString(),
        before_external_id: "oc_1:om_boundary",
      },
    );
    assert.equal(calls[1].page_token, "next-older");
    assert.equal(calls[1].end_time, "1723500000");
    assert.equal(older.batch.records[0].external_id, "oc_1:om_older");
    assert.equal(older.has_more, false);
    assert.equal(older.poll_hint.history_pending, false);
    assert.equal(/history_token/.test(older.next_cursor ?? ""), false);
    assert.match(older.next_cursor ?? "", /"start_time":"1723600000"/);
  });

  it("leaves a repeated history token and continues from the oldest time", async () => {
    const calls = [];
    const connector = createConnector({
      async listMessages(input) {
        calls.push(input);
        if (input.page_token === "stuck") {
          return {
            items: [textItem({ message_id: "om_same", create_time: "1723400000000" })],
            has_more: true,
            page_token: "stuck",
          };
        }
        return {
          items: [textItem({ message_id: "om_older", create_time: "1723300000000" })],
          has_more: true,
          page_token: "ignored",
        };
      },
    });
    const first = await connector.poll(
      {
        value: JSON.stringify({
          start_time: "1723600000",
          recent_seeded: true,
          history_token: "stuck",
        }),
      },
      { older: true },
    );
    assert.equal(calls[0].page_token, "stuck");
    assert.equal(/history_token/.test(first.next_cursor ?? ""), false);
    assert.match(first.next_cursor ?? "", /"history_before":"1723400000000"/);
    const second = await connector.poll({ value: first.next_cursor }, { older: true });
    assert.equal(calls[1].end_time, "1723400000");
    assert.equal(calls[1].page_token, undefined);
    assert.equal(second.batch.records[0].external_id, "oc_1:om_older");
    assert.match(second.next_cursor ?? "", /"history_before":"1723300000000"/);
    assert.match(second.next_cursor ?? "", /"start_time":"1723600000"/);
  });

  it("does not turn a scroll-up into a live pull when history is already caught up", async () => {
    const calls = [];
    const connector = createConnector({
      async listMessages(input) {
        calls.push(input);
        return { items: [textItem()], has_more: false };
      },
    });
    const caughtUp = JSON.stringify({
      start_time: "1723500000",
      recent_seeded: true,    });
    const older = await connector.poll({ value: caughtUp }, { older: true });
    assert.deepEqual(calls, []);
    assert.deepEqual(older.batch.records, []);
    assert.equal(older.has_more, false);
    assert.equal(older.next_cursor, caughtUp);
  });

  it("treats a leftover desc cursor as deferred history plus a live watermark", () => {
    const state = decodeFeishuCursor({
      value: JSON.stringify({
        page_token: "older",
        sort: "desc",
        head_time: "1723500000",
        recent_seeded: true,      }),
    });
    assert.equal(state.start_time, "1723500000");
    assert.equal(deferredHistoryToken(state), "older");
    assert.deepEqual(planFeishuHistoryRequest("oc_1", 50, state), {
      chat_id: "oc_1",
      page_size: 50,
      page_token: undefined,
      start_time: "1723500000",
      sort_type: "ByCreateTimeAsc",
    });
    assert.deepEqual(planFeishuHistoryRequest("oc_1", 50, state, { older: true }), {
      chat_id: "oc_1",
      page_size: 50,
      page_token: "older",
      sort_type: "ByCreateTimeDesc",
    });
  });

  it("polls latest from the newer watermark while history is still open", () => {
    const state = {
      start_time: "1788155027",
      head_time: "1786935878",
      recent_seeded: true,
      history_token: "older",
    };
    assert.deepEqual(planFeishuHistoryRequest("oc_1", 50, state), {
      chat_id: "oc_1",
      page_size: 50,
      page_token: undefined,
      start_time: "1788155027",
      sort_type: "ByCreateTimeAsc",
    });
    assert.deepEqual(planFeishuHistoryRequest("oc_1", 50, state, { older: true }), {
      chat_id: "oc_1",
      page_size: 50,
      page_token: "older",
      sort_type: "ByCreateTimeDesc",
    });
  });

  it("does not reuse an ascending page token as descending history", () => {
    const state = {
      page_token: "asc-20",
      start_time: "1723400000",
      head_time: "1723600000",
      recent_seeded: true,
    };
    assert.equal(deferredHistoryToken(state), undefined);
    assert.equal(feishuPollHint(state).history_pending, false);
    assert.equal(
      planFeishuHistoryRequest("oc_1", 50, state, { older: true }),
      null,
    );
    assert.deepEqual(planFeishuHistoryRequest("oc_1", 50, state), {
      chat_id: "oc_1",
      page_size: 50,
      page_token: "asc-20",
      start_time: "1723400000",
      sort_type: "ByCreateTimeAsc",
    });
  });

  it("keeps the descending page token from the newest page, not the old asc token", async () => {
    const calls = [];
    const connector = createConnector({
      async listMessages(input) {
        calls.push(input);
        return {
          items: [
            textItem({
              message_id: "om_latest",
              create_time: "1723600000000",
            }),
          ],
          has_more: true,
          page_token: "desc-2",
        };
      },
    });
    const result = await connector.poll({
      value: JSON.stringify({ page_token: "asc-20", start_time: "100" }),
    });
    assert.deepEqual(calls[0], {
      chat_id: "oc_1",
      page_size: 50,
      sort_type: "ByCreateTimeDesc",
    });
    assert.equal(
      result.next_cursor,
      JSON.stringify({
        start_time: "1723600000",
        recent_seeded: true,
        history_token: "desc-2",
      }),
    );
    assert.equal(result.has_more, false);
    assert.equal(result.poll_hint.history_pending, true);
    const seeded = decodeFeishuCursor({ value: result.next_cursor });
    assert.deepEqual(planFeishuHistoryRequest("oc_1", 50, seeded), {
      chat_id: "oc_1",
      page_size: 50,
      page_token: undefined,
      start_time: "1723600000",
      sort_type: "ByCreateTimeAsc",
    });
  });

  it("reseeds a live start_time cursor that never stored recent messages", async () => {
    const calls = [];
    const connector = createConnector({
      async listMessages(input) {
        calls.push(input);
        return {
          items: [textItem({ message_id: "om_recent", create_time: "1723600000000" })],
          has_more: true,
          page_token: "older",
        };
      },
    });
    const result = await connector.poll({
      value: JSON.stringify({ start_time: "1723420800" }),
    });
    assert.deepEqual(calls[0], {
      chat_id: "oc_1",
      page_size: 50,
      sort_type: "ByCreateTimeDesc",
    });
    assert.equal(result.batch.records[0].external_id, "oc_1:om_recent");
    assert.equal(result.has_more, false);
    assert.equal(result.poll_hint.history_pending, true);
  });

  it("passes the reusable poll connector conformance suite", async () => {
    const connector = createConnector({
      async listMessages() {
        return {
          items: [textItem()],
          has_more: true,
          page_token: "page-2",
        };
      },
    });
    const report = await verifyPollConnectorConformance({
      connector,
      cursor: null,
      connector_id: "feishu-chat",
      source: "feishu",
    });
    assert.equal(report.record_count, 1);
    assert.equal(
      report.next_cursor,
      JSON.stringify({
        start_time: "1723420800",
        recent_seeded: true,
        history_token: "page-2",
      }),
    );
  });

  it("extracts post plain text and ignores unknown msg_type", () => {
    assert.equal(
      extractFeishuText("text", JSON.stringify({ text: " hi " })),
      "hi",
    );
    assert.equal(
      extractFeishuText(
        "post",
        JSON.stringify({
          en_us: { content: [[{ tag: "text", text: "Hello" }, { tag: "a", text: " link" }]] },
        }),
      ),
      "Hello link",
    );
    assert.equal(
      extractFeishuText(
        "post",
        JSON.stringify({
          zh_cn: {
            content: [[{
              tag: "a",
              text: "需求文档",
              href: "https://example.feishu.cn/docx/abc",
            }]],
          },
        }),
      ),
      "需求文档 (https://example.feishu.cn/docx/abc)",
    );
    assert.equal(extractFeishuText("image", "{}"), undefined);
    assert.equal(extractFeishuText("interactive", "{\"title\":\"card\"}"), undefined);
    assert.equal(
      extractFeishuText("merge_forward", JSON.stringify({ title: "群聊的聊天记录" })),
      "群聊的聊天记录",
    );
    assert.equal(
      extractFeishuText(
        "merge_forward",
        JSON.stringify({
          title: "群聊的聊天记录",
          items: [
            {
              msg_type: "text",
              sender: { name: "Ada" },
              body: { content: JSON.stringify({ text: "hello" }) },
            },
            {
              sender_name: "Bea",
              text: "note",
            },
          ],
        }),
      ),
      "群聊的聊天记录\nAda: hello\nBea: note",
    );
    assert.equal(extractFeishuText("merge_forward", "{}"), "聊天记录");
    assert.equal(extractFeishuText("merge_forward", undefined), "聊天记录");
    assert.deepEqual(
      extractFeishuMedia("image", JSON.stringify({ image_key: "img_1" })),
      [{ kind: "image", key: "img_1", filename: "image.png", media_type: "image/png" }],
    );
    assert.deepEqual(
      extractFeishuMedia(
        "file",
        JSON.stringify({ file_key: "file_1", file_name: "notes.pdf" }),
      ),
      [
        {
          kind: "file",
          key: "file_1",
          filename: "notes.pdf",
          media_type: "application/pdf",
        },
      ],
    );
    assert.deepEqual(
      extractFeishuMedia(
        "post",
        JSON.stringify({
          zh_cn: {
            content: [[{ tag: "img", image_key: "img_post" }, { tag: "text", text: "see" }]],
          },
        }),
      ),
      [{ kind: "image", key: "img_post", filename: "image.png", media_type: "image/png" }],
    );
    assert.equal(
      extractFeishuText(
        "text",
        JSON.stringify({
          text: '<at user_id="ou_2">@_user_1</at> please look',
        }),
        new Map([["ou_2", "Ben"]]),
      ),
      "@Ben please look",
    );
  });

  it("stores a merged forward and still drops an unrecognized type", async () => {
    const connector = createConnector({
      async listMessages() {
        return {
          items: [
            textItem({
              message_id: "om_forward",
              msg_type: "merge_forward",
              body: { content: JSON.stringify({ title: "群聊的聊天记录" }) },
            }),
            textItem({
              message_id: "om_sticker",
              msg_type: "sticker",
              body: { content: JSON.stringify({ file_key: "sticker" }) },
            }),
          ],
          has_more: false,
        };
      },
    });
    const result = await connector.poll(null);
    assert.equal(result.batch.records.length, 1);
    assert.equal(result.batch.records[0].external_id, "oc_1:om_forward");
    assert.equal(
      result.batch.records[0].content.find((part) => part.role === "body").text,
      "群聊的聊天记录",
    );
  });

  it("uses native mentions so @ is readable without contact lookup", async () => {
    const searched = [];
    const connector = createConnector({
      async listMessages() {
        return {
          items: [
            textItem({
              message_id: "om_at",
              body: {
                content: JSON.stringify({
                  text: '<at user_id="ou_2">@_user_1</at> 看一下 <at user_id="all">@_all</at>',
                }),
              },
              mentions: [
                { key: "@_user_1", id: "ou_2", name: "Ben" },
                { key: "@_all", id: "all", name: "所有人" },
              ],
            }),
          ],
          has_more: false,
        };
      },
      async resolveUserNames(ids) {
        searched.push(ids);
        return new Map();
      },
    });
    const result = await connector.poll(null);
    const body = result.batch.records[0].content.find((part) => part.role === "body");
    assert.equal(body.text, "@Ben 看一下 @所有人");
    assert.deepEqual(searched, [["ou_1"]]);
  });

  it("keeps @_user_1 when mentions and lookup both miss, so the hash stays stable", () => {
    assert.equal(
      extractFeishuText(
        "text",
        JSON.stringify({
          text: '<at user_id="ou_2">@_user_1</at> 看一下',
        }),
      ),
      "@_user_1 看一下",
    );
    assert.equal(
      extractFeishuText(
        "text",
        JSON.stringify({
          text: '<at user_id="ou_2">@_user_1</at> 看一下',
        }),
        undefined,
        [{ key: "@_user_1", id: "ou_2", name: "张三" }],
      ),
      "@张三 看一下",
    );
    assert.equal(
      extractFeishuText(
        "post",
        JSON.stringify({
          zh_cn: {
            content: [[
              { tag: "at", user_id: "ou_2", user_name: "@_user_1" },
              { tag: "text", text: " 请看" },
            ]],
          },
        }),
        undefined,
        [{ key: "@_user_1", id: "ou_2", name: "张三" }],
      ),
      "@张三 请看",
    );
    assert.equal(
      extractFeishuText(
        "text",
        JSON.stringify({
          text: '<at user_id="all">@_all</at> standup',
        }),
      ),
      "@所有人 standup",
    );
  });

  it("does not keep paging once has_more is false", () => {
    assert.deepEqual(
      nextFeishuCursor(
        { page_token: "page-2", start_time: "100", recent_seeded: true },
        { items: [], has_more: false },
        "ByCreateTimeAsc",
      ),
      { start_time: "100", recent_seeded: true },
    );
    assert.deepEqual(
      nextFeishuCursor(
        { page_token: "older", sort: "desc", head_time: "200", recent_seeded: true },
        { items: [], has_more: false },
        "ByCreateTimeDesc",
      ),
      { start_time: "200", recent_seeded: true },
    );
    assert.equal(needsRecentSeed({}), true);
    assert.equal(needsRecentSeed({ page_token: "p1" }), true);
    assert.equal(needsRecentSeed({ start_time: "100" }), true);
    assert.equal(needsRecentSeed({ start_time: "100", recent_seeded: true }), false);
    assert.deepEqual(
      planFeishuHistoryRequest("oc_1", 50, {}),
      { chat_id: "oc_1", page_size: 50, sort_type: "ByCreateTimeDesc" },
    );
    assert.deepEqual(
      planFeishuHistoryRequest("oc_1", 50, { start_time: "100", recent_seeded: true }),
      {
        chat_id: "oc_1",
        page_size: 50,
        page_token: undefined,
        start_time: "100",
        sort_type: "ByCreateTimeAsc",
      },
    );
    assert.equal(
      planFeishuHistoryRequest(
        "oc_1",
        50,
        { start_time: "100", recent_seeded: true },
        { older: true },
      ),
      null,
    );
  });

  it("downloads image and file history into attachment parts", async () => {
    const downloads = [];
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const connector = createConnector({
      async listMessages() {
        return {
          items: [
            {
              message_id: "om_img",
              msg_type: "image",
              create_time: "1723420800000",
              sender: { id: "ou_1", sender_type: "user", name: "Ada" },
              body: { content: JSON.stringify({ image_key: "img_shot" }) },
            },
            {
              message_id: "om_file",
              msg_type: "file",
              create_time: "1723420860000",
              sender: { id: "ou_1", sender_type: "user", name: "Ada" },
              body: {
                content: JSON.stringify({
                  file_key: "file_notes",
                  file_name: "notes.pdf",
                }),
              },
            },
            {
              message_id: "om_post",
              msg_type: "post",
              create_time: "1723420900000",
              sender: { id: "ou_1", sender_type: "user", name: "Ada" },
              body: {
                content: JSON.stringify({
                  zh_cn: {
                    content: [
                      [
                        { tag: "text", text: "see this" },
                        { tag: "img", image_key: "img_inline" },
                      ],
                    ],
                  },
                }),
              },
            },
          ],
          has_more: false,
        };
      },
      async downloadResource(input) {
        downloads.push(input);
        if (input.file_key === "file_notes") {
          return {
            bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
            media_type: "application/pdf",
            filename: "notes.pdf",
          };
        }
        return {
          bytes: png,
          media_type: "application/octet-stream",
          filename: "shot.png",
        };
      },
    });
    const result = await connector.poll({
      value: JSON.stringify({
        start_time: "1723420800",
        recent_seeded: true,
      }),
    });
    assert.equal(result.batch.records.length, 6);
    assert.equal(result.batch.records.filter((record) => record.operation === "create").length, 3);
    assert.deepEqual(
      downloads.map((item) => `${item.message_id}:${item.file_key}:${item.type}`).sort(),
      [
        "om_file:file_notes:file",
        "om_img:img_shot:image",
        "om_post:img_inline:image",
      ],
    );
    const pointer = result.batch.records[0].content.find((part) => part.role === "attachment");
    assert.equal(pointer.external_locator, "feishu:image:img_shot");
    assert.equal(pointer.bytes, undefined);
    const revise = (messageId) => result.batch.records.find(
      (record) => record.operation === "revise" && record.external_id === `oc_1:${messageId}`,
    );
    const image = revise("om_img").content.find((part) => part.role === "attachment");
    assert.equal(image.media_type, "image/png");
    assert.equal(image.source_filename, "shot.png");
    assert.deepEqual(Array.from(image.bytes), Array.from(png));
    const file = revise("om_file").content.find((part) => part.role === "attachment");
    assert.equal(file.media_type, "application/pdf");
    assert.equal(file.source_filename, "notes.pdf");
    const post = revise("om_post");
    assert.equal(
      post.content.find((part) => part.role === "body").text,
      "see this",
    );
    assert.equal(
      post.content.find((part) => part.role === "attachment").source_filename,
      "shot.png",
    );
  });

  it("keeps class-method download this so image bytes survive", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    class BoundClient {
      async listMessages() {
        return {
          items: [
            {
              message_id: "om_img",
              msg_type: "image",
              create_time: "1723420800000",
              sender: { id: "ou_1", sender_type: "user", name: "Ada" },
              body: { content: JSON.stringify({ image_key: "img_shot" }) },
            },
          ],
          has_more: false,
        };
      }

      async downloadResource() {
        if (this === undefined || this === null) {
          throw new Error("downloadResource lost this");
        }
        return { bytes: png, media_type: "image/png", filename: "shot.png" };
      }
    }
    const connector = createConnector(new BoundClient());
    const result = await connector.poll({
      value: JSON.stringify({
        start_time: "1723420800",
        recent_seeded: true,      }),
    });
    const attachment = result.batch.records[1].content.find(
      (part) => part.role === "attachment",
    );
    assert.equal(result.batch.records[0].operation, "create");
    assert.equal(result.batch.records[1].operation, "revise");
    assert.deepEqual(Array.from(attachment.bytes), Array.from(png));
  });

  it("keeps an image row when download is unavailable", async () => {
    const connector = createConnector({
      async listMessages() {
        return {
          items: [
            {
              message_id: "om_img",
              msg_type: "image",
              create_time: "1723420800000",
              sender: { id: "ou_1", sender_type: "user", name: "Ada" },
              body: { content: JSON.stringify({ image_key: "img_shot" }) },
            },
          ],
          has_more: false,
        };
      },
    });
    const result = await connector.poll({
      value: JSON.stringify({
        start_time: "1723420800",
        recent_seeded: true,
      }),
    });
    assert.equal(result.batch.records.length, 1);
    const attachment = result.batch.records[0].content.find(
      (part) => part.role === "attachment",
    );
    assert.equal(attachment.source_filename, "image.png");
    assert.equal(attachment.external_locator, "feishu:image:img_shot");
    assert.equal(attachment.bytes, undefined);
    assert.equal(/"media_jobs"/.test(result.next_cursor ?? ""), false);
    assert.equal(
      (peekFeishuMediaJobsForTests("feishu-chat", "oc_1") ?? []).length,
      1,
    );
  });

  it("keeps live polling on a seeded cursor instead of rewinding history for media", async () => {
    const calls = [];
    const connector = createConnector({
      async listMessages(input) {
        calls.push(input);
        return {
          items: [
            {
              message_id: "om_img",
              msg_type: "image",
              create_time: "1723600000000",
              sender: { id: "ou_1", sender_type: "user", name: "Ada" },
              body: { content: JSON.stringify({ image_key: "img_shot" }) },
            },
          ],
          has_more: false,
        };
      },
    });
    const result = await connector.poll({
      value: JSON.stringify({ start_time: "1723420800", recent_seeded: true }),
    });
    assert.deepEqual(calls[0], {
      chat_id: "oc_1",
      page_size: 50,
      page_token: undefined,
      start_time: "1723420800",
      sort_type: "ByCreateTimeAsc",
    });
    assert.equal(result.batch.records[0].external_id, "oc_1:om_img");
    assert.equal(result.batch.records[0].operation, "create");
    assert.match(result.next_cursor ?? "", /"start_time":"1723600000"/);
  });

  it("downloads queued media on a later poll without rewinding the history cursor", async () => {
    const calls = [];
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const connector = createConnector({
      async listMessages(input) {
        calls.push(input);
        return {
          items: [
            {
              message_id: "om_img",
              msg_type: "image",
              create_time: "1723600000000",
              sender: { id: "ou_1", sender_type: "user", name: "Ada" },
              body: { content: JSON.stringify({ image_key: "img_shot" }) },
            },
          ],
          has_more: false,
        };
      },
      async downloadResource() {
        return { bytes: png, media_type: "image/png", filename: "shot.png" };
      },
    });
    const opened = await connector.poll(
      {
        value: JSON.stringify({
          start_time: "1723420800",
          recent_seeded: true,
        }),
      },
      { media: false },
    );
    const filled = await connector.poll({ value: opened.next_cursor }, { media: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].sort_type, "ByCreateTimeAsc");
    assert.equal(opened.batch.records[0].operation, "create");
    assert.equal(opened.batch.records[0].content.find((part) => part.role === "attachment").bytes, undefined);
    assert.equal(opened.media_pending, true);
    assert.equal(filled.batch.records[0].operation, "revise");
    assert.equal(filled.media_pending, false);
    assert.equal(
      filled.batch.records[0].content.find((part) => part.role === "attachment").bytes.byteLength,
      8,
    );
    assert.match(filled.next_cursor ?? "", /"start_time":"1723600000"/);
    assert.equal(/"media_jobs"/.test(filled.next_cursor ?? ""), false);
  });

  it("keeps queued media jobs across a process-local store restart", async () => {
    const connector = createConnector({
      async listMessages() {
        return {
          items: [
            {
              message_id: "om_img",
              msg_type: "image",
              create_time: "1723420800000",
              sender: { id: "ou_1", sender_type: "user", name: "Ada" },
              body: { content: JSON.stringify({ image_key: "img_shot" }) },
            },
          ],
          has_more: false,
        };
      },
    });
    const opened = await connector.poll(null, { media: false });
    assert.equal(opened.media_pending, true);
    assert.equal(
      (peekFeishuMediaJobsForTests("feishu-chat", "oc_1") ?? []).length,
      1,
    );

    // Drop memory cache; durable files under the test root remain.
    setFeishuMediaJobsRootForTests(mediaJobsRoot);
    const reloaded = loadFeishuMediaJobs("feishu-chat", "oc_1");
    assert.equal(reloaded.length, 1);
    assert.equal(reloaded[0].key, "img_shot");

    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const resumed = createConnector({
      async listMessages() {
        throw new Error("should not list");
      },
      async downloadResource() {
        return { bytes: png, media_type: "image/png", filename: "shot.png" };
      },
    });
    const filled = await resumed.poll(
      { value: opened.next_cursor },
      { media: true },
    );
    assert.equal(filled.media_pending, false);
    assert.equal(filled.batch.records[0].operation, "revise");
  });

  it("media-only poll never calls listMessages", async () => {
    let listed = 0;
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const connector = createConnector({
      async listMessages() {
        listed += 1;
        return { items: [], has_more: false };
      },
      async downloadResource() {
        return { bytes: png, media_type: "image/png", filename: "shot.png" };
      },
    });
    const result = await connector.poll(
      {
        value: JSON.stringify({
          start_time: "1723420800",
          recent_seeded: true,
          media_jobs: [
            {
              message_id: "om_img",
              key: "img_shot",
              kind: "image",
              attempts: 0,
              occurred_at: "2026-08-31T00:00:00.000Z",
              actor_id: "ou_1",
              sender_kind: "user",
              direction: "inbound",
              refs: [{ key: "img_shot", kind: "image" }],
            },
          ],
        }),
      },
      { media: true },
    );
    assert.equal(listed, 0);
    assert.equal(result.batch.records[0].operation, "revise");
    assert.equal(result.media_pending, false);
    assert.equal(result.has_more, false);
  });

  it("rejects a JSON error body instead of treating it as image bytes", async () => {
    const connector = createConnector({
      async listMessages() {
        return {
          items: [
            {
              message_id: "om_img",
              msg_type: "image",
              create_time: "1723420800000",
              sender: { id: "ou_1", sender_type: "user", name: "Ada" },
              body: { content: JSON.stringify({ image_key: "img_shot" }) },
            },
          ],
          has_more: false,
        };
      },
      async downloadResource() {
        return {
          bytes: Buffer.from(JSON.stringify({ code: 99991663, msg: "token invalid" })),
          media_type: "application/json",
          filename: "image.png",
        };
      },
    });
    const result = await connector.poll({
      value: JSON.stringify({
        start_time: "1723420800",
        recent_seeded: true,
      }),
    });
    assert.equal(result.batch.records.length, 1);
    assert.equal(result.batch.records[0].operation, "create");
    assert.equal(/"media_jobs"/.test(result.next_cursor ?? ""), false);
    assert.equal(result.media_pending, true);
  });
});

describe("FeishuChatEgress", () => {
  it("uses stable distinct multipart UUIDs isolated by installation, chat, and request", async () => {
    const keys = async (installationId, chatId, requestId) => {
      const texts = [];
      const messages = [];
      const egress = new FeishuChatEgress(recordingClient([], messages, texts), {
        installation_id: installationId, chat_id: chatId,
      });
      await egress.send({
        installation_id: installationId,
        idempotency_key: requestId,
        content: [
          { role: "body", media_type: "text/plain", text: "multipart" },
          ...["a.png", "b.png"].map((name) => ({
            role: "attachment", media_type: "image/png", source_filename: name, bytes: new Uint8Array([1]),
          })),
          ...["a.pdf", "b.pdf"].map((name) => ({
            role: "attachment", media_type: "application/pdf", source_filename: name, bytes: new Uint8Array([2]),
          })),
        ],
      });
      return [...texts, ...messages].map((message) => message.uuid);
    };
    const first = await keys("feishu-1", "oc_1", "request-1");
    assert.equal(first.length, 5);
    assert.equal(new Set(first).size, 5);
    assert.ok(first.every((uuid) => /^[a-f0-9]{32}$/.test(uuid)));
    assert.deepEqual(await keys("feishu-1", "oc_1", "request-1"), first);
    for (const args of [
      ["feishu-2", "oc_1", "request-1"],
      ["feishu-1", "oc_2", "request-1"],
      ["feishu-1", "oc_1", "request-2"],
    ]) {
      assert.ok((await keys(...args)).every((uuid) => !first.includes(uuid)));
    }
    assert.notDeepEqual(await keys("feishu-1", "oc_1"), await keys("feishu-1", "oc_1"));
  });

  it("sends the text body and returns the Feishu message_id", async () => {
    const calls = [];
    const egress = new FeishuChatEgress(
      {
        async sendText(input) {
          calls.push(input);
          return { message_id: "om_out" };
        },
      },
      { installation_id: "feishu-1", chat_id: "oc_1" },
    );
    const receipt = await egress.send({
      installation_id: "feishu-1",
      content: [{ role: "body", media_type: "text/plain", text: "hello" }],
    });
    assert.equal(calls[0].chat_id, "oc_1");
    assert.equal(calls[0].text, "hello");
    assert.equal(typeof calls[0].uuid, "string");
    assert.deepEqual(receipt, {
      accepted: true,
      rpc_id: "om_out",
      channel_message_ids: ["om_out"],
    });
  });

  it("uploads an image and sends it as an image message", async () => {
    const uploads = [];
    const messages = [];
    const texts = [];
    const egress = new FeishuChatEgress(recordingClient(uploads, messages, texts), {
      installation_id: "feishu-1",
      chat_id: "oc_1",
    });
    const receipt = await egress.send({
      installation_id: "feishu-1",
      content: [{
        role: "attachment",
        media_type: "image/png",
        source_filename: "shot.png",
        bytes: new Uint8Array([1, 2, 3]),
      }],
    });
    assert.deepEqual(uploads, [{
      filename: "shot.png",
      media_type: "image/png",
      bytes: new Uint8Array([1, 2, 3]),
    }]);
    assert.equal(texts.length, 0);
    assert.equal(messages[0].msg_type, "image");
    assert.deepEqual(messages[0].content, { image_key: "img_shot.png" });
    assert.deepEqual(receipt, {
      accepted: true,
      rpc_id: "om_image",
      channel_message_ids: ["om_image"],
    });
  });

  it("sends text and the image as separate IM messages", async () => {
    const uploads = [];
    const messages = [];
    const texts = [];
    const egress = new FeishuChatEgress(recordingClient(uploads, messages, texts), {
      installation_id: "feishu-1",
      chat_id: "oc_1",
    });
    const receipt = await egress.send({
      installation_id: "feishu-1",
      content: [
        { role: "body", media_type: "text/plain", text: "Agent OS准备改成这样" },
        {
          role: "attachment",
          media_type: "image/png",
          source_filename: "tasks.png",
          bytes: new Uint8Array([9]),
        },
      ],
    });
    assert.equal(texts[0].text, "Agent OS准备改成这样");
    assert.equal(uploads.length, 1);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].msg_type, "image");
    assert.deepEqual(messages[0].content, { image_key: "img_tasks.png" });
    assert.deepEqual(receipt, {
      accepted: true,
      rpc_id: "om_text",
      channel_message_ids: ["om_text", "om_image"],
    });
  });

  it("sends an <at> tag as a Feishu post mention", async () => {
    const uploads = [];
    const messages = [];
    const texts = [];
    const egress = new FeishuChatEgress(recordingClient(uploads, messages, texts), {
      installation_id: "feishu-1",
      chat_id: "oc_1",
    });
    const text = [
      "<at user_id=\u201cou_fe497f2d8fa7522ce42f78109618ecbc\u201d>\u718a\u5cf0</at>",
      "Sans | Software and AI",
      "https://instagram.com/npmisans",
      "\u8fbe\u4eba\u8fd9\u8fb9\u5df2\u786e\u8ba4\u63a5\u53d7\u5f53\u524d\u7684\u5408\u4f5c\u5185\u5bb9\uff0c\u672c\u6b21\u5408\u4f5c\u62a5\u4ef7\u4e3a 500 \u7f8e\u5143\u3002\u8bf7\u95ee\u60a8\u8fd9\u8fb9\u662f\u5426\u5e0c\u671b\u7ee7\u7eed\u63a8\u8fdb\uff1f",
    ].join("\n");
    await egress.send({
      installation_id: "feishu-1",
      content: [{ role: "body", media_type: "text/plain", text }],
    });
    assert.equal(texts.length, 0);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].msg_type, "post");
    assert.equal(messages[0].chat_id, "oc_1");
    const paragraphs = messages[0].content.zh_cn.content;
    assert.deepEqual(paragraphs[0], [{
      tag: "at",
      user_id: "ou_fe497f2d8fa7522ce42f78109618ecbc",
      user_name: "\u718a\u5cf0",
    }]);
    assert.deepEqual(paragraphs[1], [{ tag: "text", text: "Sans | Software and AI" }]);
    assert.equal(
      extractFeishuText("post", JSON.stringify(messages[0].content)),
      "@\u718a\u5cf0\nSans | Software and AI\nhttps://instagram.com/npmisans\n\u8fbe\u4eba\u8fd9\u8fb9\u5df2\u786e\u8ba4\u63a5\u53d7\u5f53\u524d\u7684\u5408\u4f5c\u5185\u5bb9\uff0c\u672c\u6b21\u5408\u4f5c\u62a5\u4ef7\u4e3a 500 \u7f8e\u5143\u3002\u8bf7\u95ee\u60a8\u8fd9\u8fb9\u662f\u5426\u5e0c\u671b\u7ee7\u7eed\u63a8\u8fdb\uff1f",
    );
  });

  it("sends composer marks as Feishu styles and keeps inbound styles", () => {
    assert.equal(feishuOutgoingBody("plain").msg_type, "text");
    assert.equal(feishuOutgoingBody("**not closed").msg_type, "text");
    const bold = feishuOutgoingBody("**title**");
    assert.equal(bold.msg_type, "post");
    assert.deepEqual(bold.content.zh_cn.content, [[
      { tag: "text", text: "title", style: ["bold"] },
    ]]);
    const mixed = feishuOutgoingBody("see *note* and ~~old~~ plus <u>line</u>");
    assert.deepEqual(mixed.content.zh_cn.content, [[
      { tag: "text", text: "see " },
      { tag: "text", text: "note", style: ["italic"] },
      { tag: "text", text: " and " },
      { tag: "text", text: "old", style: ["lineThrough"] },
      { tag: "text", text: " plus " },
      { tag: "text", text: "line", style: ["underline"] },
    ]]);
    const both = feishuOutgoingBody("***both***");
    assert.deepEqual(both.content.zh_cn.content, [[
      { tag: "text", text: "both", style: ["bold", "italic"] },
    ]]);
    const mentioned = feishuOutgoingBody('**hi** <at user_id="ou_2">Ada</at>');
    assert.deepEqual(mentioned.content.zh_cn.content, [[
      { tag: "text", text: "hi", style: ["bold"] },
      { tag: "text", text: " " },
      { tag: "at", user_id: "ou_2", user_name: "Ada" },
    ]]);
    const inbound = extractFeishuText("post", JSON.stringify({
      zh_cn: {
        content: [[{
          tag: "text",
          text: "title",
          style: ["bold", "italic", "underline", "lineThrough"],
        }]],
      },
    }));
    assert.equal(inbound, "<u>***~~title~~***</u>");
    const roundTrip = feishuOutgoingBody(inbound);
    assert.deepEqual(roundTrip.content.zh_cn.content, [[
      {
        tag: "text",
        text: "title",
        style: ["underline", "bold", "italic", "lineThrough"],
      },
    ]]);
  });

  it("keeps a plain @name as text and falls back when post is unavailable", async () => {
    assert.equal(feishuOutgoingBody("hello @\u718a\u5cf0").msg_type, "text");
    const inline = feishuOutgoingBody('please <at user_id="ou_2">\u718a\u5cf0</at> look <at user_id="all"></at>');
    assert.equal(inline.msg_type, "post");
    assert.deepEqual(inline.content.zh_cn.content, [[
      { tag: "text", text: "please " },
      { tag: "at", user_id: "ou_2", user_name: "\u718a\u5cf0" },
      { tag: "text", text: " look " },
      { tag: "at", user_id: "all", user_name: "\u6240\u6709\u4eba" },
    ]]);
    assert.equal(
      feishuMentionText('<at user_id="not an id">\u718a\u5cf0</at>'),
      '<at user_id="not an id">\u718a\u5cf0</at>',
    );
    const calls = [];
    const egress = new FeishuChatEgress(
      {
        async sendText(input) {
          calls.push(input);
          return { message_id: "om_text" };
        },
      },
      { installation_id: "feishu-1", chat_id: "oc_1" },
    );
    await egress.send({
      installation_id: "feishu-1",
      content: [{
        role: "body",
        media_type: "text/plain",
        text: '<at user_id="ou_2">@_user_1</at> \u770b\u4e00\u4e0b',
      }],
    });
    assert.equal(calls[0].text, '<at user_id="ou_2"></at> \u770b\u4e00\u4e0b');
  });

  it("mentions a chat member when the copied @name is unique", async () => {
    const messages = [];
    const lookups = [];
    const egress = new FeishuChatEgress(
      {
        async sendMessage(input) {
          messages.push(input);
          return { message_id: "om_post" };
        },
        async listChatMembers(chatId) {
          lookups.push(chatId);
          return {
            complete: true,
            items: [
              { id: "ou_fe497f2d8fa7522ce42f78109618ecbc", name: "\u718a\u5cf0" },
              { id: "ou_other", name: "Ada" },
            ],
          };
        },
      },
      { installation_id: "feishu-1", chat_id: "oc_1" },
    );
    await egress.send({
      installation_id: "feishu-1",
      content: [{
        role: "body",
        media_type: "text/plain",
        text: "@\u718a\u5cf0\nSans | Software and AI\n\u8bf7\u95ee\u662f\u5426\u7ee7\u7eed\uff1f",
      }],
    });
    assert.deepEqual(lookups, ["oc_1"]);
    assert.equal(messages[0].msg_type, "post");
    assert.deepEqual(messages[0].content.zh_cn.content[0], [{
      tag: "at",
      user_id: "ou_fe497f2d8fa7522ce42f78109618ecbc",
      user_name: "\u718a\u5cf0",
    }]);
    assert.deepEqual(messages[0].content.zh_cn.content[1], [
      { tag: "text", text: "Sans | Software and AI" },
    ]);
  });

  it("leaves a shared name and a failed member lookup as plain text", async () => {
    const shared = feishuMentionNameIndex([
      { id: "ou_a", name: "\u718a\u5cf0" },
      { id: "ou_b", name: "\u718a\u5cf0" },
    ]);
    assert.equal(shared.has("\u718a\u5cf0"), false);
    assert.equal(
      applyFeishuPlainMentions("\u8bf7@\u718a\u5cf0\uff0c\u770b\u4e00\u4e0b user@host.com @\u6240\u6709\u4eba @all @everyone", shared),
      "\u8bf7@\u718a\u5cf0\uff0c\u770b\u4e00\u4e0b user@host.com <at user_id=\"all\">\u6240\u6709\u4eba</at> @all @everyone",
    );
    const spaced = feishuMentionNameIndex([
      { id: "ou_short", name: "John" },
      { id: "ou_long", name: "John Smith" },
    ]);
    assert.equal(
      applyFeishuPlainMentions("@John Smith\uff0chi @John", spaced),
      "<at user_id=\"ou_long\">John Smith</at>\uff0chi <at user_id=\"ou_short\">John</at>",
    );
    assert.equal(
      applyFeishuPlainMentions("@JohnSmith", feishuMentionNameIndex([{ id: "ou_short", name: "John" }])),
      "@JohnSmith",
    );
    assert.deepEqual(feishuPlainMentionNames("@\u718a\u5cf0 @\u6240\u6709\u4eba <at user_id=\"ou_1\">Ada</at>"), ["\u718a\u5cf0"]);
    const texts = [];
    const egress = new FeishuChatEgress(
      {
        async sendText(input) {
          texts.push(input);
          return { message_id: "om_text" };
        },
        async sendMessage(input) {
          texts.push(input);
          return { message_id: "om_post" };
        },
        async listChatMembers() {
          throw new Error("members unavailable");
        },
      },
      { installation_id: "feishu-1", chat_id: "oc_1" },
    );
    await egress.send({
      installation_id: "feishu-1",
      content: [{ role: "body", media_type: "text/plain", text: "@\u718a\u5cf0 \u7ee7\u7eed" }],
    });
    assert.equal(texts[0].text, "@\u718a\u5cf0 \u7ee7\u7eed");
    const incomplete = [];
    const partial = new FeishuChatEgress(
      {
        async sendText(input) {
          incomplete.push(input);
          return { message_id: "om_text" };
        },
        async sendMessage(input) {
          incomplete.push(input);
          return { message_id: "om_post" };
        },
        async listChatMembers() {
          return {
            complete: false,
            items: [{ id: "ou_fe497f2d8fa7522ce42f78109618ecbc", name: "\u718a\u5cf0" }],
          };
        },
      },
      { installation_id: "feishu-1", chat_id: "oc_1" },
    );
    await partial.send({
      installation_id: "feishu-1",
      content: [{ role: "body", media_type: "text/plain", text: "@\u718a\u5cf0 \u7ee7\u7eed" }],
    });
    assert.equal(incomplete[0].text, "@\u718a\u5cf0 \u7ee7\u7eed");
  });

  it("rejects an attachment without bytes instead of sending text only", async () => {
    const egress = new FeishuChatEgress(
      recordingClient([], []),
      { installation_id: "feishu-1", chat_id: "oc_1" },
    );
    await assert.rejects(
      () =>
        egress.send({
          installation_id: "feishu-1",
          content: [
            { role: "body", media_type: "text/plain", text: "hello" },
            {
              role: "attachment",
              media_type: "image/png",
              source_filename: "a.png",
            },
          ],
        }),
      /attachment without bytes/,
    );
  });
});

function recordingClient(uploads, messages, texts = []) {
  return {
    async sendText(input) {
      texts.push(input);
      return { message_id: "om_text" };
    },
    async sendMessage(input) {
      messages.push(input);
      return { message_id: "om_image" };
    },
    async uploadImage(input) {
      uploads.push(input);
      return { image_key: `img_${input.filename}` };
    },
    async uploadFile(input) {
      uploads.push(input);
      return { file_key: `file_${input.filename}` };
    },
  };
}

describe("media job retry", () => {
  const job = {
    message_id: "om_1",
    key: "file_key",
    kind: "file",
    filename: "attachment",
    attempts: 4,
    occurred_at: "2026-11-26T03:33:00.000Z",
    actor_id: "ou_1",
    sender_kind: "user",
    direction: "inbound",
    refs: [{ kind: "file", key: "file_key", filename: "attachment" }],
  };

  it("puts a dropped download back in the queue and keeps it across a poll that started earlier", () => {
    saveFeishuMediaJobs("inst", "oc_chat", []);
    const started = Date.now();
    requeueFeishuMediaJob("inst", "oc_chat", job);
    const queued = queuedFeishuLocators("inst", ["oc_chat"]).get("oc_chat");
    assert.equal(queued.has("feishu:file:file_key"), true);
    const kept = retainRequeuedMediaJobs("inst", "oc_chat", [], started);
    assert.equal(kept.length, 1);
    assert.equal(kept[0].attempts, 0);
    assert.equal(retainRequeuedMediaJobs("inst", "oc_chat", kept, started).length, 0);
    const installation = {
      id: "inst",
      org_id: "local-owner",
      connector_type: "feishu-chat",
      status: "enabled",
      config: {},
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
    };
    const throughDriver = feishuChatDriver.queuedAttachmentLocators?.(
      installation,
      ["feishu:oc_chat", "dsh:nope"],
    );
    assert.equal(throughDriver?.get("feishu:oc_chat")?.has("feishu:file:file_key"), true);
    assert.equal(throughDriver?.has("dsh:nope"), false);
    assert.equal(feishuChatDriver.retryAttachment?.(installation, {
      thread_id: "feishu:oc_chat",
      external_id: "oc_chat:om_again",
      external_locator: "feishu:file:other",
      occurred_at: "2026-11-26T03:33:00.000Z",
      direction: "inbound",
    }), true);
    assert.equal(
      loadFeishuMediaJobs("inst", "oc_chat").some((item) => item.message_id === "om_again"),
      true,
    );
    assert.equal(feishuChatDriver.retryAttachment?.(installation, {
      thread_id: "feishu:oc_chat",
      external_id: "oc_chat:om_1",
      external_locator: "dsh:file:nope",
      occurred_at: "2026-11-26T03:33:00.000Z",
    }), false);
  });
});

describe("open-thread media pull", () => {
  function storedJob(key, occurredAt) {
    return {
      message_id: `om_${key}`,
      key,
      kind: "file",
      filename: "attachment",
      attempts: 0,
      occurred_at: occurredAt,
      actor_id: "ou_1",
      sender_kind: "user",
      direction: "inbound",
      refs: [{ kind: "file", key, filename: "attachment" }],
    };
  }

  const jobs = [
    storedJob("old", "2026-08-01T00:00:00.000Z"),
    storedJob("mid", "2026-11-01T00:00:00.000Z"),
    storedJob("new", "2026-11-26T03:37:00.000Z"),
    storedJob("newer", "2026-11-26T03:40:00.000Z"),
  ];

  it("downloads the three newest files inside the open window", async () => {
    const seen = [];
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const connector = createConnector({
      async listMessages() {
        throw new Error("media pull must not list messages");
      },
      async downloadResource(input) {
        seen.push(input.file_key);
        if (seen.length === 1) {
          const pulling = pullingFeishuLocators("feishu-chat", ["oc_1"]).get("oc_1");
          assert.equal(pulling.has("feishu:file:newer"), true);
          assert.equal(pulling.has("feishu:file:old"), false);
        }
        return { bytes: png, media_type: "application/octet-stream" };
      },
    });
    saveFeishuMediaJobs("feishu-chat", "oc_1", jobs);
    const floor = Date.parse("2026-11-01T00:00:00.000Z");
    assert.deepEqual(
      selectFeishuMediaPull(jobs, floor, floor).map((job) => job.key),
      ["newer", "new", "mid"],
    );
    const result = await connector.poll(
      { value: "{}" },
      { media: true, before: "2026-11-01T00:00:00.000Z" },
    );
    assert.deepEqual(seen, ["newer", "new", "mid"]);
    assert.equal(result.media_pending, true);
    assert.equal(
      loadFeishuMediaJobs("feishu-chat", "oc_1").some((job) => job.key === "old"),
      true,
    );
  });

  it("a click downloads that file and leaves the rest waiting", async () => {
    const seen = [];
    const png = new Uint8Array([1, 2, 3, 4]);
    const connector = createConnector({
      async listMessages() {
        throw new Error("media pull must not list messages");
      },
      async downloadResource(input) {
        seen.push(input.file_key);
        return { bytes: png, media_type: "application/octet-stream" };
      },
    });
    saveFeishuMediaJobs("feishu-chat", "oc_1", jobs);
    requeueFeishuMediaJob("feishu-chat", "oc_1", storedJob("old", "2026-08-01T00:00:00.000Z"));
    const result = await connector.poll({ value: "{}" }, { media: true });
    assert.deepEqual(seen, ["old"]);
    assert.equal(result.media_pending, true);
  });

  it("keeps a newer file when older jobs already fill the queue", async () => {
    const older = Array.from({ length: 40 }, (_, index) =>
      storedJob(`old${index}`, "2026-08-01T00:00:00.000Z"),
    );
    saveFeishuMediaJobs("feishu-chat", "oc_1", older);
    const connector = createConnector({
      async listMessages() {
        return {
          items: [
            {
              message_id: "om_new",
              msg_type: "file",
              create_time: String(Date.parse("2026-11-26T03:37:00.000Z")),
              sender: { id: "ou_1", sender_type: "user", name: "Ada" },
              body: {
                content: JSON.stringify({ file_key: "file_new", file_name: "notes.doc" }),
              },
            },
          ],
          has_more: false,
        };
      },
    });
    await connector.poll(
      { value: JSON.stringify({ start_time: "1", recent_seeded: true }) },
      { media: false },
    );
    const left = loadFeishuMediaJobs("feishu-chat", "oc_1");
    assert.equal(left.length, 40);
    assert.equal(left.some((job) => job.key === "file_new"), true);
  });
});

describe("attachment names", () => {
  it("adds a suffix when Feishu did not send one", () => {
    const docx = Buffer.concat([Buffer.from("PK\u0003\u0004"), Buffer.from("word/document.xml")]);
    assert.equal(
      sniffMediaType(docx, "application/octet-stream"),
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    assert.equal(
      filenameForMedia("attachment", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
      "attachment.docx",
    );
    assert.equal(filenameForMedia("notes.pdf", "application/pdf"), "notes.pdf");
    assert.equal(filenameForMedia("image.png", "image/jpeg"), "image.jpg");
    assert.equal(filenameForMedia("image.png", "video/mp4"), "image.mp4");
    const mp4 = Buffer.alloc(16);
    mp4.write("ftyp", 4);
    mp4.write("isom", 8);
    assert.equal(sniffMediaType(mp4, "application/octet-stream"), "video/mp4");
    assert.equal(sniffMediaType(Buffer.from("ID3test"), "application/octet-stream"), "audio/mpeg");
    const sheet = Buffer.concat([
      Buffer.from("PK\u0003\u0004"),
      Buffer.from("xl/workbook.xml"),
      Buffer.from("word/"),
    ]);
    assert.equal(
      sniffMediaType(sheet, "application/octet-stream"),
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
  });
});
