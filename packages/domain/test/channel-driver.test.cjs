const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const {
  asConnectorHost,
  ChannelDriverError,
  ChannelDriverRegistry,
  conversationThreadFromStreamKey,
  threadForSyncStream,
  driverCanReply,
  parseConversationThread,
  streamKeysForThreadId,
  requireBindEgress,
  requireCreateThread,
  requireReplyPorts,
  requireWebhookPorts,
} = require("../dist");

function stubDriver(partial) {
  return {
    install() {
      throw new Error("not used");
    },
    resolveStreams() {
      return Promise.resolve([]);
    },
    resolveThreadStream() {
      return Promise.reject(new Error("not used"));
    },
    bindEgress() {
      return Promise.reject(new Error("not used"));
    },
    outboundId() {
      return "out";
    },
    capabilities() {
      return { sync: true, reply: false, create: false };
    },
    createThread() {
      return Promise.reject(new Error("not used"));
    },
    ...partial,
  };
}

describe("channel driver registry", () => {
  it("parses source:target and rejects empty sides", () => {
    assert.deepEqual(parseConversationThread("dsh:sess-a"), {
      source: "dsh",
      target: "sess-a",
    });
    assert.deepEqual(parseConversationThread("slack:C123"), {
      source: "slack",
      target: "C123",
    });
    assert.throws(
      () => parseConversationThread("dsh"),
      (error) => error instanceof ChannelDriverError && error.code === "invalid_config",
    );
  });

  it("recovers a thread from catalog stream_key prefixes", () => {
    assert.deepEqual(
      conversationThreadFromStreamKey("feishu", "chat:oc-1", "feishu:oc-1"),
      { source: "feishu", target: "oc-1" },
    );
    assert.deepEqual(conversationThreadFromStreamKey("slack", "channel:C123"), {
      source: "slack",
      target: "C123",
    });
    assert.deepEqual(conversationThreadFromStreamKey("dsh", "session:sess-a"), {
      source: "dsh",
      target: "sess-a",
    });
    assert.deepEqual(conversationThreadFromStreamKey("cursor", "agent:run-1"), {
      source: "cursor",
      target: "run-1",
    });
    assert.equal(conversationThreadFromStreamKey("slack", ""), null);
  });

  it("uses an opaque push stream key as the thread target", () => {
    assert.equal(
      threadForSyncStream({ source: "slack", streamKey: "room-9" }),
      null,
    );
    assert.deepEqual(
      threadForSyncStream({ source: "slack", streamKey: "room-9", allowOpaqueTarget: true }),
      { source: "slack", target: "room-9" },
    );
    assert.deepEqual(
      threadForSyncStream({
        source: "slack",
        streamKey: "channel:C123",
        allowOpaqueTarget: true,
      }),
      { source: "slack", target: "C123" },
    );
    assert.equal(
      threadForSyncStream({ source: "slack", streamKey: "  ", allowOpaqueTarget: true }),
      null,
    );
  });

  it("maps a thread_id to candidate stream_keys without a catalog scan", () => {
    assert.deepEqual(streamKeysForThreadId("feishu:oc-1").slice(0, 5), [
      "chat:oc-1",
      "session:oc-1",
      "channel:oc-1",
      "agent:oc-1",
      "feishu:oc-1",
    ]);
    assert.ok(streamKeysForThreadId("slack:C123").includes("channel:C123"));
    assert.deepEqual(streamKeysForThreadId(""), []);
  });

  it("keeps local attention acknowledgment successful when source acknowledgment fails", async (t) => {
    let acknowledged = 0;
    const errors = [];
    t.mock.method(console, "error", (...args) => errors.push(args));
    const failures = [
      { matchesThread() { throw new Error("match failed"); } },
      { matchesThread: () => true, ownsThread() { throw new Error("ownership failed"); } },
      {
        matchesThread: () => true,
        ownsThread: () => true,
        capabilities() { throw new Error("capabilities failed"); },
        async ackAttention() {},
      },
      {
        matchesThread: () => true,
        ownsThread: () => true,
        capabilities: () => ({ sync: true, reply: false, create: false, attention: true }),
        async ackAttention() {
          acknowledged += 1;
          throw new Error("source unavailable");
        },
      },
    ];

    for (const [index, failure] of failures.entries()) {
      const connectorType = `attention-source-${index}`;
      const drivers = new ChannelDriverRegistry().register(stubDriver({
        connector_type: connectorType,
        matchesThread: () => true,
        ownsThread: () => true,
        capabilities: () => ({ sync: true, reply: false, create: false, attention: true }),
        ...failure,
      }));
      const installation = {
        id: `attention-installation-${index}`,
        org_id: "local-owner",
        connector_type: connectorType,
        status: "enabled",
        config: {},
        created_at: "2026-08-21T00:00:00.000Z",
      };

      await assert.doesNotReject(
        drivers.ackAttention(
          [installation],
          { source: connectorType, target: "thread-1" },
          { last_read_external_id: "message-1" },
          {},
        ),
      );
    }

    assert.equal(acknowledged, 1);
    assert.equal(errors.length, failures.length);
    assert.ok(errors.every(([message]) =>
      message === "channel source attention acknowledgment failed"));
  });

  it("isolates source-attention matching and reader failures from other threads", async (t) => {
    const errors = [];
    t.mock.method(console, "error", (...args) => errors.push(args));
    const behaviors = [
      {
        id: "match-failure",
        matchesThread(_installation, thread) {
          if (thread.target === "match-failure") throw new Error("match failed");
          return false;
        },
      },
      {
        id: "capability-failure",
        matchesThread: (_installation, thread) => thread.target === "capability-failure",
        capabilities() { throw new Error("capabilities failed"); },
      },
      {
        id: "reader-failure",
        matchesThread: (_installation, thread) => thread.target === "reader-failure",
        async readAttention() { throw new Error("reader failed"); },
      },
      {
        id: "healthy",
        matchesThread: (_installation, thread) => thread.target === "healthy",
        async readAttention() {
          return new Map([["healthy", { unread: true, unread_count: 1 }]]);
        },
      },
    ];
    const drivers = new ChannelDriverRegistry();
    const installations = behaviors.map((behavior) => {
      drivers.register(stubDriver({
        connector_type: behavior.id,
        matchesThread: () => false,
        ownsThread: (_installation, thread) => thread.target === behavior.id,
        capabilities: () => ({ sync: true, reply: false, create: false, attention: true }),
        async readAttention() { return new Map(); },
        ...behavior,
      }));
      return {
        id: `installation-${behavior.id}`,
        org_id: "local-owner",
        connector_type: behavior.id,
        status: "enabled",
        config: {},
        created_at: "2026-08-21T00:00:00.000Z",
      };
    });

    const result = await drivers.readAttention(
      installations,
      behaviors.map(({ id }) => ({ source: id, target: id })),
      {},
    );
    assert.deepEqual(result.get("healthy"), { unread: true, unread_count: 1 });
    assert.equal(result.size, 1);
    assert.equal(errors.length, 3);
    assert.ok(errors.every(([message]) =>
      message === "channel source attention read failed"));
  });

  it("isolates receipt matching and reader failures from other threads", async (t) => {
    const errors = [];
    t.mock.method(console, "error", (...args) => errors.push(args));
    const behaviors = [
      {
        id: "match-failure",
        matchesThread(_installation, thread) {
          if (thread.target === "match-failure") throw new Error("match failed");
          return false;
        },
      },
      {
        id: "capability-failure",
        matchesThread: (_installation, thread) => thread.target === "capability-failure",
        capabilities() { throw new Error("capabilities failed"); },
      },
      {
        id: "reader-failure",
        matchesThread: (_installation, thread) => thread.target === "reader-failure",
        async readReceipts() { throw new Error("reader failed"); },
      },
      {
        id: "healthy",
        matchesThread: (_installation, thread) => thread.target === "healthy",
        async readReceipts(_installation, threads) {
          return new Map([[threads[0].outbound[0].external_id, { state: "read" }]]);
        },
      },
    ];
    const drivers = new ChannelDriverRegistry();
    const installations = behaviors.map((behavior) => {
      drivers.register(stubDriver({
        connector_type: behavior.id,
        matchesThread: () => false,
        ownsThread: (_installation, thread) => thread.target === behavior.id,
        capabilities: () => ({ sync: true, reply: false, create: false, receipts: true }),
        async readReceipts() { return new Map(); },
        ...behavior,
      }));
      return {
        id: `installation-${behavior.id}`,
        org_id: "local-owner",
        connector_type: behavior.id,
        status: "enabled",
        config: {},
        created_at: "2026-08-21T00:00:00.000Z",
      };
    });
    const threads = behaviors.map(({ id }) => ({
      source: id,
      target: id,
      outbound: [{ external_id: `message-${id}`, occurred_at: "2026-08-21T00:00:00.000Z" }],
    }));

    const result = await drivers.readReceipts(installations, threads, {});
    assert.deepEqual(result.get("message-healthy"), { state: "read" });
    assert.equal(result.size, 1);
    assert.equal(errors.length, 3);
    assert.ok(errors.every(([message]) =>
      message === "channel source receipt read failed"));
  });

  it("isolates prompt matching, capability, and reader failures", async (t) => {
    const errors = [];
    t.mock.method(console, "error", (...args) => errors.push(args));
    const behaviors = [
      {
        id: "match-failure",
        matchesThread(_installation, thread) {
          if (thread.target === "match-failure") throw new Error("match failed");
          return false;
        },
      },
      {
        id: "capability-failure",
        matchesThread: (_installation, thread) => thread.target === "capability-failure",
        capabilities() { throw new Error("capabilities failed"); },
      },
      {
        id: "reader-failure",
        matchesThread: (_installation, thread) => thread.target === "reader-failure",
        async listPrompts() { throw new Error("reader failed"); },
      },
      {
        id: "healthy",
        matchesThread: (_installation, thread) => thread.target === "healthy",
        async listPrompts() {
          return [{ prompt_id: "prompt-healthy" }];
        },
      },
    ];
    const drivers = new ChannelDriverRegistry();
    const installations = behaviors.map((behavior) => {
      drivers.register(stubDriver({
        connector_type: behavior.id,
        matchesThread: () => false,
        ownsThread: (_installation, thread) => thread.target === behavior.id,
        capabilities: () => ({ sync: true, reply: false, create: false, prompts: true }),
        async listPrompts() { return []; },
        ...behavior,
      }));
      return {
        id: `installation-${behavior.id}`,
        org_id: "local-owner",
        connector_type: behavior.id,
        status: "enabled",
        config: {},
        created_at: "2026-08-21T00:00:00.000Z",
      };
    });

    const result = await drivers.listPromptsForThreads(
      installations,
      behaviors.map(({ id }) => ({ source: id, target: id })),
      {},
    );
    assert.deepEqual(result.get("healthy:healthy"), [{ prompt_id: "prompt-healthy" }]);
    assert.equal(result.size, 1);
    assert.equal(errors.length, 3);
    assert.ok(errors.every(([message]) =>
      message === "channel prompt lookup failed"));
  });

  it("isolates conversation label matching and reader failures", async (t) => {
    const errors = [];
    t.mock.method(console, "error", (...args) => errors.push(args));
    const behaviors = [
      {
        id: "match-failure",
        matchesThread(_installation, thread) {
          if (thread.target === "match-failure") throw new Error("match failed");
          return false;
        },
      },
      {
        id: "reader-failure",
        matchesThread: (_installation, thread) => thread.target === "reader-failure",
        async resolveConversationLabels() { throw new Error("lookup failed"); },
      },
      {
        id: "healthy",
        matchesThread: (_installation, thread) => thread.target === "healthy",
        async resolveConversationLabels() {
          return new Map([["healthy:healthy", "Healthy source"]]);
        },
      },
    ];
    const drivers = new ChannelDriverRegistry();
    const installations = behaviors.map((behavior) => {
      drivers.register(stubDriver({
        connector_type: behavior.id,
        matchesThread: () => false,
        ownsThread: (_installation, thread) => thread.target === behavior.id,
        async resolveConversationLabels() { return new Map(); },
        ...behavior,
      }));
      return {
        id: `installation-${behavior.id}`,
        org_id: "local-owner",
        connector_type: behavior.id,
        status: "enabled",
        config: {},
        created_at: "2026-08-21T00:00:00.000Z",
      };
    });

    const labels = await drivers.resolveConversationLabels(
      installations,
      behaviors.map(({ id }) => ({ source: id, target: id })),
    );
    assert.equal(labels.get("healthy:healthy"), "Healthy source");
    assert.equal(labels.size, 1);
    assert.equal(errors.length, 2);
    assert.ok(errors.every(([message]) =>
      message === "channel conversation label lookup failed"));
  });

  it("uses conservative capability defaults when thread selection or metadata fails", (t) => {
    const errors = [];
    t.mock.method(console, "error", (...args) => errors.push(args));
    const brokenDrivers = [
      new ChannelDriverRegistry().register(stubDriver({
        connector_type: "broken-match",
        matchesThread() { throw new Error("match failed"); },
      })),
      new ChannelDriverRegistry().register(stubDriver({
        connector_type: "broken-capabilities",
        matchesThread: () => true,
        ownsThread: () => true,
        capabilities() { throw new Error("capabilities failed"); },
      })),
    ];
    const thread = { source: "broken", target: "thread-1" };
    const selectors = [
      ["canSend", (drivers, installation) => drivers.canSend([installation], thread), false],
      ["awaitReply", (drivers, installation) => drivers.awaitReply([installation], thread), false],
      ["holdWhileWorking", (drivers, installation) => drivers.holdWhileWorking([installation], thread), false],
      ["listTitle", (drivers, installation) => drivers.listTitle([installation], thread), "face"],
      ["hydrateOnOpen", (drivers, installation) => drivers.hydrateOnOpen([installation], thread), false],
      ["canPrompt", (drivers, installation) => drivers.canPrompt([installation], thread), false],
      ["canAttention", (drivers, installation) => drivers.canAttention([installation], thread), false],
      ["canReceipt", (drivers, installation) => drivers.canReceipt([installation], thread), false],
    ];
    const installations = brokenDrivers.map((_, index) => ({
      id: `broken-installation-${index}`,
      org_id: "local-owner",
      connector_type: index === 0 ? "broken-match" : "broken-capabilities",
      status: "enabled",
      config: {},
      created_at: "2026-08-21T00:00:00.000Z",
    }));

    for (const [name, select, fallback] of selectors) {
      for (const [index, drivers] of brokenDrivers.entries()) {
        assert.doesNotThrow(
          () => assert.equal(select(drivers, installations[index]), fallback),
          name,
        );
      }
    }
    assert.equal(errors.length, selectors.length * brokenDrivers.length);
    assert.ok(errors.every(([message]) => message === "channel capability lookup failed"));
  });

  it("resolves reply from installation + thread, not channel name in the kernel", () => {
    const drivers = new ChannelDriverRegistry()
      .register(
        stubDriver({
          connector_type: "dsh-session",
          source: "dsh",
          matchesThread: (installation, thread) =>
            thread.source === "dsh" &&
            installation.status === "enabled" &&
            (!installation.config.session_id ||
              installation.config.session_id === thread.target),
          ownsThread: (installation, thread) =>
            installation.config.session_id === thread.target,
          capabilities: (installation) => ({
            sync: installation.status === "enabled",
            reply: installation.status === "enabled",
            create: false,
          }),
        }),
      )
      .register(
        stubDriver({
          connector_type: "slack-channel",
          source: "slack",
          matchesThread: (installation, thread) =>
            thread.source === "slack" &&
            installation.config.channel_id === thread.target,
          ownsThread: (installation, thread) =>
            installation.config.channel_id === thread.target,
          canReply: () => false,
        }),
      );
    const dsh = {
      id: "dsh-1",
      org_id: "local-owner",
      connector_type: "dsh-session",
      status: "enabled",
      config: { transport: "web" },
      created_at: "2026-08-21T00:00:00.000Z",
    };
    const slack = {
      id: "slack-1",
      org_id: "local-owner",
      connector_type: "slack-channel",
      status: "enabled",
      config: { channel_id: "C123" },
      created_at: "2026-08-21T00:00:00.000Z",
    };

    const pinned = {
      ...dsh,
      id: "dsh-pinned",
      config: { transport: "web", session_id: "sess-a" },
    };

    assert.equal(drivers.canSend([dsh, slack], { source: "dsh", target: "sess-a" }), true);
    assert.equal(drivers.canSend([dsh, slack], { source: "slack", target: "C123" }), false);
    assert.equal(
      drivers.awaitReply([dsh, slack], { source: "dsh", target: "sess-a" }),
      false,
    );
    assert.equal(
      drivers.awaitReply([dsh, slack], { source: "slack", target: "C123" }),
      false,
    );
    assert.equal(drivers.findForThread([dsh], { source: "slack", target: "C123" }), undefined);
    assert.equal(
      drivers.findForThread([dsh, pinned], { source: "dsh", target: "sess-a" })
        .installation.id,
      "dsh-pinned",
    );
    assert.equal(
      drivers.findForThread([dsh, pinned], { source: "dsh", target: "sess-b" })
        .installation.id,
      "dsh-1",
    );
    assert.equal(drivers.canCreate([slack]), false);
    assert.equal(drivers.canCreate([dsh, slack]), false);
  });

  it("picks the first enabled installation that can create a thread", () => {
    const drivers = new ChannelDriverRegistry()
      .register(
        stubDriver({
          connector_type: "slack-channel",
          source: "slack",
          matchesThread: () => false,
          ownsThread: () => false,
          capabilities: () => ({ sync: true, reply: false, create: false }),
          canReply: () => false,
        }),
      )
      .register(
        stubDriver({
          connector_type: "dsh-session",
          source: "dsh",
          matchesThread: () => true,
          ownsThread: () => false,
          capabilities: (installation) => ({
            sync: true,
            reply: true,
            create: !installation.config.session_id,
          }),
          canReply: () => true,
        }),
      );
    const slack = {
      id: "slack-1",
      org_id: "local-owner",
      connector_type: "slack-channel",
      status: "enabled",
      config: { channel_id: "C123" },
      created_at: "2026-08-21T00:00:00.000Z",
    };
    const dsh = {
      id: "dsh-1",
      org_id: "local-owner",
      connector_type: "dsh-session",
      status: "enabled",
      config: { transport: "web" },
      created_at: "2026-08-21T00:00:00.000Z",
    };
    const pinned = {
      ...dsh,
      id: "dsh-pinned",
      config: { transport: "web", session_id: "sess-a" },
    };

    assert.equal(drivers.canCreate([slack]), false);
    assert.equal(drivers.findCreatable([slack, pinned]), undefined);
    assert.equal(drivers.findCreatable([slack, dsh])?.installation.id, "dsh-1");
    assert.equal(drivers.awaitReply([dsh], { source: "dsh", target: "sess-a" }), false);
  });

  it("reads hydrate_on_open from the driver, not the channel name", () => {
    const drivers = new ChannelDriverRegistry()
      .register(
        stubDriver({
          connector_type: "dsh-session",
          source: "dsh",
          matchesThread: (_installation, thread) => thread.source === "dsh",
          ownsThread: () => true,
          capabilities: () => ({
            sync: true,
            reply: true,
            create: true,
            list_title: "prompt",
          }),
          canReply: () => true,
        }),
      )
      .register(
        stubDriver({
          connector_type: "feishu-chat",
          source: "feishu",
          matchesThread: (_installation, thread) => thread.source === "feishu",
          ownsThread: () => true,
          capabilities: () => ({
            sync: true,
            reply: true,
            create: false,
            list_title: "conversation",
            hydrate_on_open: true,
          }),
          canReply: () => true,
        }),
      );
    const dsh = {
      id: "dsh-1",
      org_id: "local-owner",
      connector_type: "dsh-session",
      status: "enabled",
      config: { transport: "web" },
      created_at: "2026-08-21T00:00:00.000Z",
    };
    const feishu = {
      id: "feishu-1",
      org_id: "local-owner",
      connector_type: "feishu-chat",
      status: "enabled",
      config: { selection: "all" },
      created_at: "2026-08-21T00:00:00.000Z",
    };
    assert.equal(
      drivers.hydrateOnOpen([dsh], { source: "dsh", target: "sess-a" }),
      false,
    );
    assert.equal(
      drivers.hydrateOnOpen([feishu], { source: "feishu", target: "oc_1" }),
      true,
    );
  });

  it("reads list_title from the driver, not the channel name", async () => {
    const drivers = new ChannelDriverRegistry()
      .register(
        stubDriver({
          connector_type: "dsh-session",
          source: "dsh",
          matchesThread: (_installation, thread) => thread.source === "dsh",
          ownsThread: () => true,
          capabilities: () => ({
            sync: true,
            reply: true,
            create: true,
            await_reply: true,
            list_title: "prompt",
          }),
          canReply: () => true,
        }),
      )
      .register(
        stubDriver({
          connector_type: "feishu-chat",
          source: "feishu",
          matchesThread: (_installation, thread) => thread.source === "feishu",
          ownsThread: () => true,
          capabilities: () => ({
            sync: true,
            reply: true,
            create: false,
            list_title: "conversation",
          }),
          canReply: () => true,
          async resolveConversationLabels(_installation, threads) {
            return new Map(
              threads.map((thread) => [
                `${thread.source}:${thread.target}`,
                "Ada",
              ]),
            );
          },
        }),
      );
    const dsh = {
      id: "dsh-1",
      org_id: "local-owner",
      connector_type: "dsh-session",
      status: "enabled",
      config: { transport: "web" },
      created_at: "2026-08-21T00:00:00.000Z",
    };
    const feishu = {
      id: "feishu-1",
      org_id: "local-owner",
      connector_type: "feishu-chat",
      status: "enabled",
      config: { selection: "all" },
      created_at: "2026-08-21T00:00:00.000Z",
    };
    assert.equal(
      drivers.listTitle([dsh], { source: "dsh", target: "sess-a" }),
      "prompt",
    );
    assert.equal(
      drivers.listTitle([feishu], { source: "feishu", target: "oc_1" }),
      "conversation",
    );
    const labels = await drivers.resolveConversationLabels(
      [feishu],
      [{ source: "feishu", target: "oc_1" }],
    );
    assert.equal(labels.get("feishu:oc_1"), "Ada");
  });

  it("reads await_reply from the driver, not the channel name", () => {
    const drivers = new ChannelDriverRegistry()
      .register(
        stubDriver({
          connector_type: "dsh-session",
          source: "dsh",
          matchesThread: (_installation, thread) => thread.source === "dsh",
          ownsThread: () => true,
          capabilities: () => ({
            sync: true,
            reply: true,
            create: true,
            await_reply: true,
          }),
          canReply: () => true,
        }),
      )
      .register(
        stubDriver({
          connector_type: "feishu-chat",
          source: "feishu",
          matchesThread: (_installation, thread) => thread.source === "feishu",
          ownsThread: () => true,
          capabilities: () => ({ sync: true, reply: true, create: false }),
          canReply: () => true,
        }),
      );
    const dsh = {
      id: "dsh-1",
      org_id: "local-owner",
      connector_type: "dsh-session",
      status: "enabled",
      config: { transport: "web" },
      created_at: "2026-08-21T00:00:00.000Z",
    };
    const feishu = {
      id: "feishu-1",
      org_id: "local-owner",
      connector_type: "feishu-chat",
      status: "enabled",
      config: { selection: "all" },
      created_at: "2026-08-21T00:00:00.000Z",
    };
    assert.equal(drivers.awaitReply([dsh], { source: "dsh", target: "sess-a" }), true);
    assert.equal(
      drivers.awaitReply([feishu], { source: "feishu", target: "oc_1" }),
      false,
    );
    assert.equal(
      drivers.holdWhileWorking([dsh], { source: "dsh", target: "sess-a" }),
      false,
    );
    assert.equal(
      drivers.holdWhileWorking([feishu], { source: "feishu", target: "oc_1" }),
      false,
    );
  });

  it("reads create_with_task and hold_while_working from the driver", () => {
    const drivers = new ChannelDriverRegistry().register(
      stubDriver({
        connector_type: "cursor-agent",
        source: "cursor",
        matchesThread: (_installation, thread) => thread.source === "cursor",
        ownsThread: () => false,
        capabilities: () => ({
          sync: true,
          reply: true,
          create: true,
          await_reply: true,
          create_with_task: true,
          hold_while_working: true,
        }),
        canReply: () => true,
      }),
    );
    const cursor = {
      id: "cursor-1",
      org_id: "local-owner",
      connector_type: "cursor-agent",
      status: "enabled",
      config: {},
      created_at: "2026-08-21T00:00:00.000Z",
    };
    assert.equal(
      drivers.holdWhileWorking([cursor], { source: "cursor", target: "agent-1" }),
      true,
    );
    assert.equal(drivers.canCreate([cursor]), true);
  });

  it("merges catalog probes from drivers and isolates probe failures", async () => {
    const drivers = new ChannelDriverRegistry()
      .register(
        stubDriver({
          connector_type: "dsh-session",
          source: "dsh",
          matchesThread: () => false,
          ownsThread: () => false,
          canReply: () => false,
          async probeCatalog() {
            return {
              services: {
                "dsh-web": { ready: true, hint: "dsh web is reachable." },
              },
            };
          },
        }),
      )
      .register(
        stubDriver({
          connector_type: "feishu-chat",
          source: "feishu",
          matchesThread: () => false,
          ownsThread: () => false,
          canReply: () => false,
          async probeCatalog() {
            throw new Error("lark-cli missing");
          },
        }),
      );
    const probed = await drivers.probeCatalog({});
    assert.deepEqual(probed.services, {
      "dsh-web": { ready: true, hint: "dsh web is reachable." },
    });
    assert.deepEqual(probed.field_options, {});
  });

  it("passes matching installations into each catalog probe", async () => {
    const seen = [];
    const drivers = new ChannelDriverRegistry().register(
      stubDriver({
        connector_type: "dsh-session",
        source: "dsh",
        matchesThread: () => false,
        ownsThread: () => false,
        canReply: () => false,
        async probeCatalog(input) {
          seen.push(input.installations?.map((item) => item.id) ?? []);
          return { services: { "dsh-web": { ready: true } } };
        },
      }),
    );
    await drivers.probeCatalog({}, [
      {
        id: "dsh-1",
        org_id: "org",
        connector_type: "dsh-session",
        status: "enabled",
        config: { base_url: "http://127.0.0.1:4080" },
        created_at: "2026-12-23T00:00:00.000Z",
        updated_at: "2026-12-23T00:00:00.000Z",
      },
      {
        id: "feishu-1",
        org_id: "org",
        connector_type: "feishu-chat",
        status: "enabled",
        config: {},
        created_at: "2026-12-23T00:00:00.000Z",
        updated_at: "2026-12-23T00:00:00.000Z",
      },
    ]);
    assert.deepEqual(seen, [["dsh-1"]]);
  });

  it("does not let a hung catalog probe block other drivers", async () => {
    const drivers = new ChannelDriverRegistry()
      .register(
        stubDriver({
          connector_type: "dsh-session",
          source: "dsh",
          matchesThread: () => false,
          ownsThread: () => false,
          canReply: () => false,
          async probeCatalog() {
            return {
              services: {
                "dsh-web": { ready: true, hint: "dsh web is reachable." },
              },
            };
          },
        }),
      )
      .register(
        stubDriver({
          connector_type: "feishu-chat",
          source: "feishu",
          matchesThread: () => false,
          ownsThread: () => false,
          canReply: () => false,
          async probeCatalog() {
            await new Promise(() => {});
            return { services: {} };
          },
        }),
      );
    const started = Date.now();
    const probed = await drivers.probeCatalog({});
    assert.ok(Date.now() - started < 10_000);
    assert.deepEqual(probed.services, {
      "dsh-web": { ready: true, hint: "dsh web is reachable." },
    });
  });

  it("loads field options on demand, not during probeCatalog", async () => {
    let optionCalls = 0;
    const drivers = new ChannelDriverRegistry().register(
      stubDriver({
        connector_type: "feishu-chat",
        source: "feishu",
        matchesThread: () => false,
        ownsThread: () => false,
        canReply: () => false,
        async probeCatalog() {
          return { services: { "lark-cli": { ready: true } } };
        },
        async listCatalogFieldOptions() {
          optionCalls += 1;
          return { chat_ids: [{ value: "oc_1", label: "Group" }] };
        },
      }),
    );
    const probed = await drivers.probeCatalog({});
    assert.equal(optionCalls, 0);
    assert.deepEqual(probed.field_options, {});
    const options = await drivers.listCatalogFieldOptions("feishu-chat", {});
    assert.equal(optionCalls, 1);
    assert.equal(options.chat_ids[0].value, "oc_1");
  });

  it("keeps the first registered driver when a later one reuses the type", () => {
    const first = stubDriver({
      connector_type: "slack-channel",
      source: "slack",
      matchesThread: () => false,
      ownsThread: () => false,
      canReply: () => false,
      installCatalog: () => ({
        title: "Slack",
        description: "First.",
        credential_hint: "REGENIC_SLACK_TOKEN",
      }),
    });
    const drivers = new ChannelDriverRegistry()
      .register(first)
      .register(
        stubDriver({
          connector_type: "slack-channel",
          source: "extra",
          matchesThread: () => false,
          ownsThread: () => false,
          canReply: () => false,
          installCatalog: () => ({
            title: "Impostor",
            description: "Should not win.",
            credential_hint: "EXTRA",
          }),
        }),
      );
    assert.equal(drivers.get("slack-channel").installCatalog().title, "Slack");
    assert.equal(drivers.installCatalogs()[0].title, "Slack");
  });

  it("labels a source from the driver catalog, not CHANNELS", () => {
    const drivers = new ChannelDriverRegistry().register(
      stubDriver({
        connector_type: "dingtalk-chat",
        source: "dingtalk",
        matchesThread: () => false,
        ownsThread: () => false,
        installCatalog: () => ({
          title: "DingTalk",
          channel_label: "DingTalk",
          description: "Loaded plugin.",
          credential_hint: "none",
        }),
      }),
    );
    assert.equal(drivers.sourceLabel("dingtalk"), "DingTalk");
    assert.equal(drivers.sourceLabel("mail"), "MAIL");
  });

  it("falls back to catalog title when CHANNELS has no entry", () => {
    const drivers = new ChannelDriverRegistry().register(
      stubDriver({
        connector_type: "extra-review",
        source: "extra",
        matchesThread: () => false,
        ownsThread: () => false,
        installCatalog: () => ({
          title: "Extra review",
          description: "Loaded plugin.",
          credential_hint: "none",
        }),
      }),
    );
    assert.equal(drivers.sourceLabel("extra"), "Extra review");
  });

  it("labels unit_kind from the declared catalog, not the source name", () => {
    const drivers = new ChannelDriverRegistry().register(
      stubDriver({
        connector_type: "extra-review",
        source: "extra",
        matchesThread: () => false,
        ownsThread: () => false,
        subjectCatalog: () => ({
          kinds: [{ id: "extra.order_review", label: "Order review" }],
        }),
      }),
    );
    assert.equal(
      drivers.unitKindLabel("extra", "extra.order_review"),
      "Order review",
    );
    assert.equal(drivers.unitKindLabel("extra", "extra.unknown"), "extra.unknown");
    assert.equal(drivers.unitKindLabel("extra", undefined), undefined);
  });

  it("lists source names and declared conversation fields in the caller's locale", () => {
    const drivers = new ChannelDriverRegistry().register(
      stubDriver({
        connector_type: "extra-review",
        source: "extra",
        matchesThread: () => false,
        ownsThread: () => false,
        locales: () => [
          { locale: "en", messages: { "field.status": "Status" } },
          { locale: "zh", messages: { "field.status": "状态" } },
        ],
        installCatalog: () => ({
          title: "Extra review",
          description: "Loaded plugin.",
          credential_hint: "none",
        }),
        subjectCatalog: () => ({
          kinds: [],
          conversation_fields: [
            { key: "status", label: "field.status" },
            { key: "owner", label: { literal: "Owner" } },
            { key: "Bad-Key", label: "Ignored" },
            { key: "status", label: "Duplicate" },
          ],
        }),
      }),
    );
    assert.deepEqual(drivers.sourceCatalogs(process.env, "zh"), [{
      source: "extra",
      label: "Extra review",
      conversation_fields: [
        { key: "status", label: "状态" },
        { key: "owner", label: "Owner" },
      ],
    }]);
  });

  it("passes declared field types and enum options to extensions", () => {
    const drivers = new ChannelDriverRegistry().register(
      stubDriver({
        connector_type: "extra-review",
        source: "extra",
        matchesThread: () => false,
        ownsThread: () => false,
        locales: () => [
          { locale: "en", messages: { "state.open": "Open" } },
          { locale: "zh", messages: { "state.open": "进行中" } },
        ],
        installCatalog: () => ({ title: "Extra review", description: "Loaded plugin.", credential_hint: "none" }),
        subjectCatalog: () => ({
          kinds: [],
          conversation_fields: [
            {
              key: "state",
              label: { literal: "State" },
              type: "enum",
              options: [
                { value: " OPEN ", label: "state.open" },
                { value: "OPEN", label: "Duplicate" },
                { value: "", label: "Empty" },
                { value: "CLOSED", label: { literal: "Closed" } },
              ],
            },
            { key: "due_on", label: { literal: "Due" }, type: "date", options: [{ value: "x", label: "ignored" }] },
            { key: "no_options", label: { literal: "Loose" }, type: "enum", options: [] },
            { key: "budget", label: { literal: "Budget" }, type: "number" },
            { key: "posted_at", label: { literal: "Posted" }, type: "datetime" },
            { key: "later", label: { literal: "Later" }, type: "money" },
          ],
        }),
      }),
    );
    assert.deepEqual(drivers.sourceCatalogs(process.env, "zh")[0].conversation_fields, [
      {
        key: "state",
        label: "State",
        type: "enum",
        options: [
          { value: "OPEN", label: "进行中" },
          { value: "CLOSED", label: "Closed" },
        ],
      },
      { key: "due_on", label: "Due", type: "date" },
      { key: "no_options", label: "Loose" },
      { key: "budget", label: "Budget", type: "number" },
      { key: "posted_at", label: "Posted", type: "datetime" },
      { key: "later", label: "Later" },
    ]);
  });

  it("lists install cards only from drivers that declare them", () => {
    const drivers = new ChannelDriverRegistry()
      .register(
        stubDriver({
          connector_type: "slack-channel",
          source: "slack",
          matchesThread: () => false,
          ownsThread: () => false,
          canReply: () => false,
        }),
      )
      .register(
        stubDriver({
          connector_type: "extra-review",
          source: "extra",
          matchesThread: () => false,
          ownsThread: () => false,
          canReply: () => false,
          installCatalog: () => ({
            title: "Extra review",
            description: "Loaded plugin.",
            credential_hint: "EXTRA_URL",
            singleton: true,
          }),
        }),
      );
    assert.deepEqual(drivers.installCatalogs(), [
      {
        connector_type: "extra-review",
        title: "Extra review",
        description: "Loaded plugin.",
        credential_hint: "EXTRA_URL",
        singleton: true,
      },
    ]);
  });

  it("reads canSend from capabilities.reply and requires sink methods only when sending", () => {
    const slack = stubDriver({
      connector_type: "slack-channel",
      source: "slack",
      matchesThread: () => true,
      ownsThread: () => true,
      capabilities: () => ({ sync: true, reply: false, create: false }),
    });
    delete slack.bindEgress;
    delete slack.createThread;
    delete slack.outboundId;
    const drivers = new ChannelDriverRegistry().register(slack);
    const installation = {
      id: "slack-1",
      org_id: "local-owner",
      connector_type: "slack-channel",
      status: "enabled",
      config: {},
      created_at: "2026-08-21T00:00:00.000Z",
    };
    assert.equal(drivers.canSend([installation], { source: "slack", target: "C1" }), false);
    assert.throws(
      () => requireCreateThread(slack),
      (error) => error instanceof ChannelDriverError && error.code === "unsupported_channel",
    );
    assert.throws(
      () => requireBindEgress(slack),
      (error) => error instanceof ChannelDriverError && error.code === "unsupported_channel",
    );
  });

  it("does not treat reply as sendable without bindEgress and outboundId", () => {
    const extra = stubDriver({
      connector_type: "extra-review",
      source: "extra",
      matchesThread: () => true,
      ownsThread: () => true,
      capabilities: () => ({ sync: true, reply: true, create: false }),
    });
    delete extra.outboundId;
    const installation = {
      id: "extra-1",
      org_id: "local-owner",
      connector_type: "extra-review",
      status: "enabled",
      config: {},
      created_at: "2026-08-21T00:00:00.000Z",
    };
    assert.equal(driverCanReply(extra, installation), false);
    assert.throws(
      () => requireReplyPorts(extra),
      (error) => error instanceof ChannelDriverError && error.code === "unsupported_channel",
    );
  });

  it("requires bindWebhook for webhook ingest", () => {
    const extra = stubDriver({
      connector_type: "extra-push",
      source: "extra",
      source_mode: "webhook",
    });
    assert.throws(
      () => requireWebhookPorts(extra),
      (error) => error instanceof ChannelDriverError && error.code === "unsupported_channel",
    );
    extra.bindWebhook = async () => ({
      source: "extra",
      source_mode: "webhook",
      async verifyWebhook(request) {
        return { body: request.body, verified_at: request.received_at };
      },
      async handleWebhook() {
        return { records: [] };
      },
    });
    assert.equal(typeof requireWebhookPorts(extra).bindWebhook, "function");
  });

  it("scopes a driver to its own installation", async () => {
    const listed = [];
    const drivers = new ChannelDriverRegistry();
    drivers.register(stubDriver({
      connector_type: "scoped",
      source: "scoped",
      async startInstallation(_installation, host) {
        host.get("connectors").listStreams("inst-a");
        host.get("connectors").listStreams("inst-b");
      },
    }));
    const host = asConnectorHost({
      get(name) {
        if (name === "connectors") {
          return {
            listStreams(id) {
              listed.push(id);
              return [];
            },
          };
        }
        return {};
      },
      async plugin() {
        return { ready: async () => undefined, dispose: async () => undefined };
      },
    });
    const installation = {
      id: "inst-a",
      org_id: "org",
      connector_type: "scoped",
      status: "enabled",
      config: {},
      created_at: "2026-01-01T00:00:00.000Z",
    };
    await assert.rejects(
      () => drivers.get("scoped").startInstallation(installation, host),
      /another installation/,
    );
    assert.deepEqual(listed, ["inst-a"]);
  });

  it("keeps whole agent sources after uninstall and ignores list titles", () => {
    const drivers = new ChannelDriverRegistry()
      .register(stubDriver({
        connector_type: "dsh-session",
        source: "dsh",
        agent_source: true,
        capabilities: () => ({ sync: true, reply: true, create: true, list_title: "prompt" }),
      }))
      .register(stubDriver({
        connector_type: "feishu",
        source: "feishu",
        capabilities: () => ({ sync: true, reply: true, create: false, list_title: "prompt" }),
      }))
      .register(stubDriver({
        connector_type: "server-app",
        source: "server_app",
        threadIdPrefix: (installation) => `server_app:demo:${installation.id}:`,
        capabilities: (installation) => ({
          sync: true,
          reply: false,
          create: false,
          agent_sessions: installation.status === "enabled" && installation.config.agent === true,
        }),
      }));
    const agent = {
      id: "inst-1",
      org_id: "org",
      connector_type: "server-app",
      status: "disabled",
      config: { agent: true },
      created_at: "2026-01-01T00:00:00.000Z",
    };
    assert.deepEqual(drivers.agentSearchScope([]), {
      agent_sources: ["dsh"],
      agent_thread_prefixes: [],
    });
    assert.deepEqual(drivers.agentSearchScope([agent, {
      ...agent,
      id: "inst-2",
      connector_type: "missing-driver",
      config: { agent: true },
    }]), {
      agent_sources: ["dsh"],
      agent_thread_prefixes: ["server_app:demo:inst-1:"],
    });
  });

  it("skips an agent install whose classification throws", () => {
    const drivers = new ChannelDriverRegistry()
      .register(stubDriver({
        connector_type: "dsh-session",
        source: "dsh",
        agent_source: true,
      }))
      .register(stubDriver({
        connector_type: "server-app",
        source: "server_app",
        threadIdPrefix() {
          throw new Error("bad prefix");
        },
        capabilities() {
          throw new Error("bad manifest");
        },
      }));
    assert.deepEqual(drivers.agentSearchScope([{
      id: "inst-1",
      org_id: "org",
      connector_type: "server-app",
      status: "enabled",
      config: {},
      created_at: "2026-01-01T00:00:00.000Z",
    }]), {
      agent_sources: ["dsh"],
      agent_thread_prefixes: [],
    });
  });

  it("names an ordinary shared-source install without releasing an unclassified one", () => {
    const drivers = new ChannelDriverRegistry()
      .register(stubDriver({
        connector_type: "server-app",
        source: "server_app",
        threadIdPrefix: (installation) => `server_app:demo:${installation.id}:`,
        capabilities(installation) {
          if (installation.config.broken) throw new Error("bad manifest");
          return {
            sync: true,
            reply: false,
            create: false,
            agent_sessions: installation.config.agent === true,
          };
        },
      }));
    const installation = {
      id: "inst-2",
      org_id: "org",
      connector_type: "server-app",
      status: "enabled",
      config: {},
      created_at: "2026-01-01T00:00:00.000Z",
    };
    assert.deepEqual(drivers.searchClassification([
      installation,
      { ...installation, id: "inst-3", config: { broken: true } },
      { ...installation, id: "inst-1", config: { agent: true } },
    ]), {
      agent: {
        agent_sources: [],
        agent_thread_prefixes: ["server_app:demo:inst-1:"],
      },
      ordinary_thread_prefixes: ["server_app:demo:inst-2:"],
    });
  });
});

it("resolves a frozen message route without execution, authorization or quota probes", () => {
  const { messageInstallations, resolveMessageRoute } = require("../dist");
  const installations = ["first", "owner"].map(id => ({ id, status: "enabled", connector_type: "chat" }));
  const unavailable = () => { throw new Error("routing must stay local"); };
  const driver = {
    accountBinding: row => row.id,
    matchesThread: () => true,
    ownsThread: row => row.id === "owner",
    capabilities: unavailable, observeConnection: unavailable, inferenceCapacity: unavailable,
  };
  const route = pin => resolveMessageRoute(messageInstallations(installations, pin),
    { source: "chat", target: "conversation" }, () => driver);
  assert.equal(route().installation.id, "owner");
  assert.equal(route("first"), undefined);
  assert.equal(route("deleted"), undefined);
  assert.equal(route("owner").installation.id, "owner");
  installations[1].status = "disabled";
  assert.equal(route("owner"), undefined);
});
