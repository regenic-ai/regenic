const assert = require("node:assert/strict");
const { join } = require("node:path");
const { describe, it } = require("node:test");
const { SqliteAuthorityStore } = require("@regenic/authority-store/sqlite");
const { FsBlobStore } = require("@regenic/blob-store");
const { INGEST_SCHEMA_VERSION, IngestionService, channelRecord } = require("@regenic/domain");
const {
  dshPromptStoreFor,
  dropDshPromptStore,
  questionPromptId,
} = require("@regenic/connector-host");
const {
  createRoot,
  ingestActionable,
  startDshWebStub,
  startPersonalApi,
  waitUntil,
} = require("./personal-api-harness.cjs");

describe("personal /v1/me", { concurrency: 1 }, () => {
  it("resumes sealed evidence from the qualified SQLite thread, including offline arrivals", async () => {
    const { PersonalWorkService } = require("../dist/personal-work.service");
    const root = await createRoot();
    const db = new SqliteAuthorityStore(join(root, "authority.db"));
    const blobs = new FsBlobStore(join(root, "blobs"));
    const ingest = new IngestionService(blobs, db);
    const org = "local-owner";
    const run = {
      id: "sealed", status: "completed", agent_thread_id: "dsh:sess",
      checkpoint: { prompt_request_id: "req" },
    };
    const saved = [];
    // Exercise actual event queries, body decoding and matching; isolate run persistence.
    const authority = Object.assign(Object.create(db), {
      listWorkRuns: async () => [run],
      listRunItems: async (_, __, after) => saved.slice(after, after + 100),
      appendRunItems: async ({ items }) => {
        for (const item of items) saved.push({ ...item, seq: saved.length + 1 });
      },
    });
    const restart = () => Object.assign(Object.create(PersonalWorkService.prototype), {
      runtime: { requireHost: () => ({ get: () => blobs }) },
      evidenceScan: new Map(),
    });
    const put = (delivery, session, count) => ingest.ingest({
      schema_version: INGEST_SCHEMA_VERSION, connector_id: "dsh-session", org_id: org,
      delivery_id: delivery, received_at: NOW,
      records: Array.from({ length: count }, (_, index) => channelRecord({
        channel: "dsh", kind: "assistant", direction: "inbound", actor_id: "assistant",
        scope_id: session, external_id: session + ":" + delivery + index, occurred_at: NOW,
        purpose: "message", request_id: index === count - 1 ? "req" : "other", text: "reply",
      })),
    });
    const NOW = "2026-08-21T00:00:00.000Z";
    const citations = () => saved.flatMap((item) => item.body.evidence_event_ids ?? []);
    try {
      await put("first", "sess", 101);
      await put("foreign", "other", 1);
      await restart().continueSealedScans(authority, org);
      await restart().continueSealedScans(authority, org);
      assert.equal(citations().length, 1);
      await put("offline", "sess", 1);
      await restart().continueSealedScans(authority, org);
      await restart().continueSealedScans(authority, org);
      assert.equal(citations().length, 2);
      assert.equal(new Set(citations()).size, 2);
    } finally {
      db.close();
    }
  });

  it("reads one sealed session once and cites only the matching request", async () => {
    const { PersonalWorkService } = require("../dist/personal-work.service");
    const root = await createRoot();
    const db = new SqliteAuthorityStore(join(root, "authority.db"));
    const blobs = new FsBlobStore(join(root, "blobs"));
    const ingest = new IngestionService(blobs, db);
    const org = "local-owner";
    const NOW = "2026-08-21T00:00:00.000Z";
    const runs = Array.from({ length: 100 }, (_, index) => ({
      id: `run-${index}`,
      status: "completed",
      agent_thread_id: "dsh:sess",
      checkpoint: { prompt_request_id: `req-${index}` },
      result: { summary: "" },
    }));
    const saved = [];
    const queries = [];
    const authority = Object.assign(Object.create(db), {
      listWorkRuns: async () => runs.slice(),
      listRunItems: async (_org, runId, after) => saved.filter((item) => item.run_id === runId && item.seq > after),
      appendRunItems: async ({ run_id, items }) => {
        for (const item of items) saved.push({ ...item, run_id, seq: saved.length + 1 });
      },
    });
    const listEvents = authority.listEvents.bind(authority);
    authority.listEvents = async (orgId, query) => {
      queries.push(query);
      return listEvents(orgId, query);
    };
    const restart = () => Object.assign(Object.create(PersonalWorkService.prototype), {
      runtime: { requireHost: () => ({ get: () => blobs }) },
      evidenceScan: new Map(),
    });
    const citations = () => saved
      .filter((item) => Array.isArray(item.body.evidence_event_ids))
      .map((item) => ({ run: item.run_id, ids: item.body.evidence_event_ids }));
    const put = (delivery, requestId) => ingest.ingest({
      schema_version: INGEST_SCHEMA_VERSION, connector_id: "dsh-session", org_id: org,
      delivery_id: delivery, received_at: NOW,
      records: [channelRecord({
        channel: "dsh", kind: "assistant", direction: "inbound", actor_id: "assistant",
        scope_id: "sess", external_id: `sess:${delivery}`, occurred_at: NOW,
        purpose: "message", request_id: requestId, text: delivery,
      })],
    });
    try {
      const service = restart();
      await service.continueSealedScans(authority, org);
      assert.equal(queries.length, 1);
      assert.deepEqual(queries[0].thread_ids, ["dsh:sess"]);
      assert.equal(queries[0].after_id, undefined);
      await service.continueSealedScans(authority, org);
      assert.equal(queries.length, 1);

      await put("for-zero", "req-0");
      await put("for-late", "req-late");
      runs.push({
        id: "run-late", status: "completed", agent_thread_id: "dsh:sess",
        checkpoint: { prompt_request_id: "req-late" }, result: { summary: "" },
      });
      await restart().continueSealedScans(authority, org);
      assert.equal(queries.length, 2);
      assert.equal(queries[1].after_id, undefined);
      const linked = citations();
      assert.equal(linked.length, 2);
      assert.equal(linked.find((item) => item.run === "run-0").ids.length, 1);
      assert.equal(linked.find((item) => item.run === "run-late").ids.length, 1);
      assert.equal(linked.some((item) => item.run === "run-1"), false);
      assert.equal(new Set(linked.flatMap((item) => item.ids)).size, 2);

      await restart().continueSealedScans(authority, org);
      await restart().continueSealedScans(authority, org);
      assert.equal(citations().length, 2);
      assert.equal(queries.length, 4);
      assert.equal(typeof queries[2].after_id, "string");
      assert.equal(queries[3].after_id, queries[2].after_id);
    } finally {
      db.close();
    }
  });

  it("keeps a short DSH agent reply in the same conversation as the prompt", async () => {
    const root = await createRoot();
    const database = join(root, "authority.db");
    const blobRoot = join(root, "blobs");
    const authority = new SqliteAuthorityStore(database);
    const service = new IngestionService(new FsBlobStore(blobRoot), authority);
    await service.ingest({
      schema_version: INGEST_SCHEMA_VERSION,
      connector_id: "dsh-session",
      org_id: "local-owner",
      delivery_id: "dsh-1",
      received_at: "2026-08-21T00:00:00.000Z",
      records: [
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
          channel: "dsh",
          kind: "assistant",
          direction: "inbound",
          external_id: "session-x:49",
          occurred_at: "2026-08-21T00:00:01.000Z",
          actor_id: "assistant",
          scope_id: "session-x",
          text: "pong",
        }),
      ],
    });
    authority.close();
    const { app, origin } = await startPersonalApi(database, blobRoot);
    try {
      const inbox = await (await fetch(`${origin}/v1/me/inbox`)).json();
      const kinds = inbox
        .map((item) => [item.event.external_id, item.kind, item.body_text])
        .sort((left, right) => left[0].localeCompare(right[0]));
      assert.deepEqual(kinds, [
        ["session-x:49", "assistant", "pong"],
        ["session-x:7", "user", "只用一句话回复：pong"],
      ]);
    } finally {
      await app.close();
    }
  });

  it("titles DSH list heads from the first user message", async () => {
    const root = await createRoot();
    const database = join(root, "authority.db");
    const blobRoot = join(root, "blobs");
    const authority = new SqliteAuthorityStore(database);
    const service = new IngestionService(new FsBlobStore(blobRoot), authority);
    await authority.createInstallation({
      id: "dsh-1",
      org_id: "local-owner",
      connector_type: "dsh-session",
      status: "enabled",
      config: { transport: "web", base_url: "http://127.0.0.1:9" },
      created_at: "2026-08-21T00:00:00.000Z",
    });
    await service.ingest({
      schema_version: INGEST_SCHEMA_VERSION,
      connector_id: "dsh-session",
      org_id: "local-owner",
      delivery_id: "dsh-prompt-1",
      received_at: "2026-08-21T00:00:00.000Z",
      records: [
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
          channel: "dsh",
          kind: "assistant",
          direction: "inbound",
          external_id: "session-x:49",
          occurred_at: "2026-08-21T00:00:01.000Z",
          actor_id: "assistant",
          scope_id: "session-x",
          text: "pong",
        }),
        channelRecord({
          channel: "dsh",
          kind: "user",
          direction: "outbound",
          external_id: "session-x:50",
          occurred_at: "2026-08-21T00:00:02.000Z",
          actor_id: "user",
          scope_id: "session-x",
          text: "再来一句",
        }),
      ],
    });
    authority.close();
    const { app, origin } = await startPersonalApi(database, blobRoot);
    try {
      const heads = await (await fetch(`${origin}/v1/me/inbox?heads=1`)).json();
      assert.equal(heads.length, 1);
      assert.equal(heads[0].list_title, "prompt");
      assert.equal(heads[0].conversation_label, "只用一句话回复：pong");
      assert.equal(heads[0].body_text, undefined);
      assert.equal(heads[0].event.external_id, "session-x:50");
      const directory = await (await fetch(`${origin}/v1/me/inbox/directory`)).json();
      assert.equal(directory[0]?.id, "dsh:session-x");
      assert.equal(directory[0]?.label, "dsh:session-x");
      assert.equal(directory[0]?.conversation_name, undefined);
    } finally {
      await app.close();
    }
  });

  it("titles DSH list heads from the first user message after system injects", async () => {
    const root = await createRoot();
    const database = join(root, "authority.db");
    const blobRoot = join(root, "blobs");
    const authority = new SqliteAuthorityStore(database);
    const service = new IngestionService(new FsBlobStore(blobRoot), authority);
    await authority.createInstallation({
      id: "dsh-1",
      org_id: "local-owner",
      connector_type: "dsh-session",
      status: "enabled",
      config: { transport: "web", base_url: "http://127.0.0.1:9" },
      created_at: "2026-08-21T00:00:00.000Z",
    });
    const injects = Array.from({ length: 30 }, (_, index) =>
      channelRecord({
        channel: "dsh",
        kind: "system",
        direction: "inbound",
        external_id: `session-long:${index + 1}`,
        occurred_at: `2026-08-21T00:00:${String(index).padStart(2, "0")}.000Z`,
        actor_id: "plugin",
        scope_id: "session-long",
        text: `injected context ${index + 1}: skill and memory preamble`,
      }),
    );
    await service.ingest({
      schema_version: INGEST_SCHEMA_VERSION,
      connector_id: "dsh-session",
      org_id: "local-owner",
      delivery_id: "dsh-prompt-injects-1",
      received_at: "2026-08-21T00:01:00.000Z",
      records: [
        ...injects,
        channelRecord({
          channel: "dsh",
          kind: "user",
          direction: "outbound",
          external_id: "session-long:31",
          occurred_at: "2026-08-21T00:00:31.000Z",
          actor_id: "user",
          scope_id: "session-long",
          text: "只用一句话回复：pong",
        }),
        channelRecord({
          channel: "dsh",
          kind: "assistant",
          direction: "inbound",
          external_id: "session-long:32",
          occurred_at: "2026-08-21T00:00:32.000Z",
          actor_id: "assistant",
          scope_id: "session-long",
          text: "pong",
        }),
      ],
    });
    authority.close();
    const { DatabaseSync } = require("node:sqlite");
    const wiped = new DatabaseSync(database);
    wiped.prepare("UPDATE thread_heads SET display_name = NULL").run();
    wiped.close();
    const { app, origin } = await startPersonalApi(database, blobRoot);
    try {
      const heads = await (await fetch(`${origin}/v1/me/inbox?heads=1`)).json();
      assert.equal(heads.length, 1);
      assert.equal(heads[0].list_title, "prompt");
      assert.equal(heads[0].conversation_label, "只用一句话回复：pong");
      assert.equal(heads[0].body_text, undefined);
      assert.equal(heads[0].event.external_id, "session-long:32");
      const directory = await (await fetch(`${origin}/v1/me/inbox/directory`)).json();
      const named = directory.find((item) => item.id === "dsh:session-long");
      assert.equal(named?.label, "dsh:session-long");
      assert.equal(named?.conversation_name, undefined);
    } finally {
      await app.close();
    }
  });

  it("keeps a DSH list face when the first user prompt is still missing", async () => {
    const root = await createRoot();
    const database = join(root, "authority.db");
    const blobRoot = join(root, "blobs");
    const authority = new SqliteAuthorityStore(database);
    const service = new IngestionService(new FsBlobStore(blobRoot), authority);
    await authority.createInstallation({
      id: "dsh-1",
      org_id: "local-owner",
      connector_type: "dsh-session",
      status: "enabled",
      config: { transport: "web", base_url: "http://127.0.0.1:9" },
      created_at: "2026-08-21T00:00:00.000Z",
    });
    await service.ingest({
      schema_version: INGEST_SCHEMA_VERSION,
      connector_id: "dsh-session",
      org_id: "local-owner",
      delivery_id: "dsh-prompt-missing-1",
      received_at: "2026-08-21T00:00:00.000Z",
      records: [
        channelRecord({
          channel: "dsh",
          kind: "system",
          direction: "inbound",
          external_id: "session-bare:1",
          occurred_at: "2026-08-21T00:00:00.000Z",
          actor_id: "plugin",
          scope_id: "session-bare",
          text: "injected skill context",
        }),
        channelRecord({
          channel: "dsh",
          kind: "assistant",
          direction: "inbound",
          external_id: "session-bare:2",
          occurred_at: "2026-08-21T00:00:01.000Z",
          actor_id: "assistant",
          scope_id: "session-bare",
          text: "这是对方给我的初稿：一、Bioby AI品牌端介绍",
        }),
      ],
    });
    authority.close();
    const { app, origin } = await startPersonalApi(database, blobRoot);
    try {
      const heads = await (await fetch(`${origin}/v1/me/inbox?heads=1`)).json();
      assert.equal(heads.length, 1);
      assert.equal(heads[0].list_title, "prompt");
      assert.equal(heads[0].conversation_label, null);
      assert.equal(
        heads[0].body_text,
        "这是对方给我的初稿：一、Bioby AI品牌端介绍",
      );
    } finally {
      await app.close();
    }
  });

  it("persists a conversation title and pin across inbox reads", async () => {
    const root = await createRoot();
    const database = join(root, "authority.db");
    const blobRoot = join(root, "blobs");
    const authority = new SqliteAuthorityStore(database);
    const service = new IngestionService(new FsBlobStore(blobRoot), authority);
    await service.ingest({
      schema_version: INGEST_SCHEMA_VERSION,
      connector_id: "dsh-session",
      org_id: "local-owner",
      delivery_id: "dsh-title",
      received_at: "2026-08-21T00:00:00.000Z",
      records: [
        channelRecord({
          channel: "dsh",
          kind: "user",
          direction: "outbound",
          external_id: "session-title:7",
          occurred_at: "2026-08-21T00:00:00.000Z",
          actor_id: "user",
          scope_id: "session-title",
          text: "只用一句话回复：pong",
        }),
        channelRecord({
          channel: "dsh",
          kind: "assistant",
          direction: "inbound",
          external_id: "session-title:8",
          occurred_at: "2026-08-21T00:00:30.000Z",
          actor_id: "assistant",
          scope_id: "session-title",
          text: "pong",
        }),
      ],
    });
    authority.close();
    const { app, origin } = await startPersonalApi(database, blobRoot);
    try {
      const before = await (await fetch(`${origin}/v1/me/engine?detail=0`)).json();
      const created = await (
        await fetch(`${origin}/v1/me/conversations/prefs`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            thread_id: "dsh:session-title",
            title: "  Release desk  ",
            pinned: true,
          }),
        })
      ).json();
      assert.equal(created.title, "Release desk");
      assert.equal(created.pinned, true);
      assert.equal(created.visibility_version, 0);

      const missingVisibilityVersion = await fetch(`${origin}/v1/me/conversations/prefs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ thread_id: "dsh:session-title", hidden: true }),
      });
      assert.equal(missingVisibilityVersion.status, 400);
      const missingCommandId = await fetch(`${origin}/v1/me/conversations/prefs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          thread_id: "dsh:session-title",
          hidden: true,
          expected_visibility_version: 0,
        }),
      });
      assert.equal(missingCommandId.status, 400);
      const visibilityCommand = {
        thread_id: "dsh:session-title",
        hidden: true,
        expected_visibility_version: 0,
        command_id: "visibility-hide-1",
        issued_at: new Date().toISOString(),
      };
      const hidden = await fetch(`${origin}/v1/me/conversations/prefs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(visibilityCommand),
      });
      const hiddenBody = await hidden.json();
      assert.equal(hidden.status, 201);
      assert.equal(hiddenBody.hidden, true);
      assert.equal(hiddenBody.visibility_version, 1);
      const shown = await fetch(`${origin}/v1/me/conversations/prefs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          thread_id: "dsh:session-title",
          hidden: false,
          expected_visibility_version: 1,
          command_id: "visibility-show-1",
          issued_at: new Date().toISOString(),
        }),
      });
      assert.equal(shown.status, 201);
      assert.equal((await shown.json()).visibility_version, 2);

      const replayed = await fetch(`${origin}/v1/me/conversations/prefs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(visibilityCommand),
      });
      assert.equal(replayed.status, 201);
      const replayedBody = await replayed.json();
      assert.equal(replayedBody.hidden, true);
      assert.equal(replayedBody.visibility_version, 1);
      const commandConflict = await fetch(`${origin}/v1/me/conversations/prefs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...visibilityCommand, hidden: false }),
      });
      assert.equal(commandConflict.status, 409);

      const staleVisibility = await fetch(`${origin}/v1/me/conversations/prefs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          thread_id: "dsh:session-title",
          hidden: false,
          expected_visibility_version: 0,
          command_id: "visibility-stale-1",
          issued_at: new Date().toISOString(),
        }),
      });
      assert.equal(staleVisibility.status, 409);

      const after = await (await fetch(`${origin}/v1/me/engine?detail=0`)).json();
      assert.equal(after.inbox_count, before.inbox_count);
      assert.notEqual(after.inbox_digest, before.inbox_digest);

      const inbox = await (await fetch(`${origin}/v1/me/inbox`)).json();
      assert.equal(inbox[0].thread_id, "dsh:session-title");
      assert.equal(inbox[0].title, "Release desk");
      assert.equal(inbox[0].pinned, true);
      assert.equal(inbox[0].visibility_version, 2);

      const cleared = await (
        await fetch(`${origin}/v1/me/conversations/prefs`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            thread_id: "dsh:session-title",
            title: "",
          }),
        })
      ).json();
      assert.equal(cleared.title, null);
      assert.equal(cleared.pinned, true);

      const again = await (await fetch(`${origin}/v1/me/inbox`)).json();
      assert.equal(again[0].title, null);
      assert.equal(again[0].pinned, true);

      const invalid = await fetch(`${origin}/v1/me/conversations/prefs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "x" }),
      });
      assert.equal(invalid.status, 400);

      assert.equal(
        again.find((item) => item.event.external_id === "session-title:8")?.unread,
        true,
      );
      const read = await fetch(`${origin}/v1/me/conversations/attention`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          thread_id: "dsh:session-title",
          last_read_at: "2026-08-21T00:00:00.000Z",
          last_read_external_id: "session-title:8",
        }),
      });
      const readBody = await read.json();
      assert.ok(read.ok, JSON.stringify(readBody));
      assert.equal(readBody.last_read_external_id, "session-title:8");
      const afterRead = await (await fetch(`${origin}/v1/me/inbox`)).json();
      assert.equal(
        afterRead.find((item) => item.event.external_id === "session-title:8")?.unread,
        false,
      );

      const slackPrompt = await fetch(`${origin}/v1/me/conversations/prompts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          thread_id: "slack:C123",
          prompt_id: "q:nope",
          answers: [{ id: "go", selected: ["Yes"] }],
        }),
      });
      assert.equal(slackPrompt.status, 404);
    } finally {
      await app.close();
    }
  });

  it("routes same-ID questions by their displayed owner and rejects ambiguous legacy answers", async () => {
    const { PersonalInboxService } = require("../dist/personal-inbox.service");
    const inbox = Object.create(PersonalInboxService.prototype);
    const sourcePrompt = { prompt_id: "p1", questions: [{ id: "source", prompt: "Source question" }] };
    const runPrompt = { prompt_id: "p1", questions: [{ id: "run", prompt: "Run question" }] };
    const authority = {
      listInstallations: async () => [],
      getWorkItemByThread: async () => ({ id: "item" }),
      getActiveWorkRun: async () => ({ id: "run-1", prompts: [runPrompt] }),
    };
    const routed = [];
    inbox.runtime = { orgId: () => "org", requireHost: () => ({ get: () => authority }) };
    inbox.drivers = {
      listPrompts: async () => [sourcePrompt],
      answerPrompt: async (_installations, _thread, answer) => {
        routed.push(["source", answer.answers[0].id]);
        return { accepted: true };
      },
    };
    inbox.work = {
      runsOwningPrompt: async () => [],
      afterPrompt: async (_threadId, answer, runId) => {
        if (!answer) throw new Error("source answer resumed the run");
        routed.push([runId, answer.answers[0].id]);
      },
    };
    const submit = (prompt_run_id, id) => inbox.answerConversationPrompt({
      thread_id: "dsh:source", prompt_id: "p1", prompt_run_id,
      answers: [{ id, selected: ["Yes"] }],
    });
    const conflict = { code: "execution_observation_conflict" };
    await assert.rejects(submit(undefined, "source"), conflict);
    await assert.rejects(submit("previous-run", "run"), conflict);
    assert.deepEqual(routed, []);
    await submit(null, "source");
    await submit("run-1", "run");
    assert.deepEqual(routed, [["source", "source"], ["run-1", "run"]]);
    const { ChannelDriverError } = require("@regenic/domain");
    inbox.work.afterPrompt = async () => {
      throw new ChannelDriverError("send_failed", "The question expired", "prompt_expired");
    };
    await assert.rejects(submit("run-1", "run"), { code: "prompt_expired", httpStatus: 410 });
  });

  it("answers a live DSH prompt through the event stream, not session.prompt", async () => {
    const root = await createRoot();
    const database = join(root, "authority.db");
    const blobRoot = join(root, "blobs");
    await ingestActionable(database, blobRoot);
    const dsh = await startDshWebStub();
    const { app, origin } = await startPersonalApi(database, blobRoot, {
      REGENIC_CONNECTOR_PULL_MS: "1000",
    });
    let installation;
    try {
      const created = await fetch(`${origin}/v1/me/connectors`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          connector_type: "dsh-session",
          config: { transport: "web", base_url: dsh.origin },
        }),
      });
      installation = await created.json();
      assert.equal(created.status, 201, JSON.stringify(installation));
      const promptId = questionPromptId("rpc-q");
      await waitUntil("dsh sess-a after install", async () => {
        const heads = await (await fetch(`${origin}/v1/me/inbox?heads=1`)).json();
        return heads.some((item) => item.thread_id === "dsh:sess-a");
      });
      await waitUntil("dsh event stream ready", async () => {
        dsh.offerQuestion("sess-a", "rpc-q", [
          { id: "go", question: "Continue?", options: [{ label: "Yes" }] },
        ]);
        return dshPromptStoreFor(installation.id).list("sess-a").some((prompt) => prompt.prompt_id === promptId);
      });
      const engine = await (await fetch(`${origin}/v1/me/engine?detail=0`)).json();
      assert.match(engine.inbox_digest, /&s=/);
      const heads = await (await fetch(`${origin}/v1/me/inbox?heads=1`)).json();
      const sess = heads.find((item) => item.thread_id === "dsh:sess-a");
      assert.equal(sess.unread, true);
      assert.equal(sess.prompts[0].prompt_id, promptId);
      assert.equal(sess.prompts[0].prompt_run_id, null);

      const answered = await fetch(`${origin}/v1/me/conversations/prompts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          thread_id: "dsh:sess-a",
          prompt_id: promptId,
          answers: [{ id: "go", selected: ["Yes"] }],
        }),
      });
      const body = await answered.json();
      assert.ok(answered.ok, JSON.stringify(body));
      assert.equal(body.accepted, true);
      assert.equal(dsh.responds.length, 1);
      assert.equal(dsh.responds[0].method, "$events/result");
      assert.equal(dsh.responds[0].payload.args.eventId, "rpc-q");
      assert.equal(dsh.prompts.length, 0);
      const after = await (await fetch(`${origin}/v1/me/inbox?heads=1`)).json();
      assert.equal(
        (after.find((item) => item.thread_id === "dsh:sess-a")?.prompts ?? []).length,
        0,
      );
    } finally {
      if (installation?.id) {
        dropDshPromptStore(installation.id);
      }
      await app.close();
      await dsh.close();
    }
  });

  it("rejects conversation create when no connector can open a thread", async () => {
    const root = await createRoot();
    const database = join(root, "authority.db");
    const blobRoot = join(root, "blobs");
    await ingestActionable(database, blobRoot);
    const { app, origin } = await startPersonalApi(database, blobRoot);
    try {
      const created = await fetch(`${origin}/v1/me/conversations`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(created.status, 501);
    } finally {
      await app.close();
    }
  });
});
