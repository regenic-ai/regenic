const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const { WebSocketServer } = require("ws");
const { mkdir, rm } = require("node:fs/promises");
const { randomUUID } = require("node:crypto");
const { join } = require("node:path");
const { afterEach } = require("node:test");
const { DatabaseSync } = require("node:sqlite");
const {
  createHttpApp,
  enablePersonalCors,
  listenHttpApp,
} = require("../dist/http-app");
const { SqliteAuthorityStore } = require("@regenic/authority-store/sqlite");
const { FsBlobStore } = require("@regenic/blob-store");
const { INGEST_SCHEMA_VERSION, IngestionService, setKeychainStoreForTests } = require("@regenic/domain");

const roots = [];
const closers = [];
const previousEnv = {};
const PERSONAL_API_KEY = "test-personal-api-key";

afterEach(async () => {
  // Node runs afterEach hooks in registration order. Harness cleanup is
  // registered when the file is required, before a test file can close its
  // servers, so close tracked resources here before deleting their roots.
  const pending = closers.splice(0);
  const closed = await Promise.allSettled(pending.map((close) => close()));
  restoreEnv();
  setKeychainStoreForTests();
  await Promise.all(roots.splice(0).map((root) => rm(root, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 40,
  })));
  const failed = closed.find((result) => result.status === "rejected");
  if (failed) {
    throw failed.reason;
  }
});

async function waitForSyncRun(origin, runId, timeoutMs = 8_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const response = await fetch(`${origin}/v1/me/sync-runs/${runId}`);
    const body = await response.json();
    if (
      response.ok &&
      (body.status === "succeeded" ||
        body.status === "failed" ||
        body.status === "cancelled")
    ) {
      return body;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`sync run ${runId} did not finish`);
}

async function createRoot() {
  const root = join(process.cwd(), `.test-personal-api-${randomUUID()}`);
  await mkdir(root, { recursive: true });
  roots.push(root);
  return root;
}

function setEnv(overrides) {
  for (const key of Object.keys(overrides)) {
    previousEnv[key] = process.env[key];
    if (overrides[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = overrides[key];
    }
  }
}

function restoreEnv() {
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
    delete previousEnv[key];
  }
}

async function ingestActionable(database, blobRoot) {
  const authority = new SqliteAuthorityStore(database);
  const blobs = new FsBlobStore(blobRoot);
  const service = new IngestionService(blobs, authority);
  const result = await service.ingest({
    schema_version: INGEST_SCHEMA_VERSION,
    connector_id: "native-local",
    org_id: "local-owner",
    delivery_id: "delivery-1",
    received_at: "2026-08-21T00:00:00.000Z",
    records: [
      {
        operation: "create",
        source: "regenic",
        external_id: "ask-1",
        occurred_at: "2026-08-21T00:00:00.000Z",
        actor: { id: "local-owner" },
        scope: { id: "personal" },
        type: "text",
        content: [
          {
            role: "body",
            media_type: "text/plain",
            text: "Please confirm the release.",
          },
        ],
      },
    ],
  });
  await authority.createInstallation({
    id: "slack-1",
    org_id: "local-owner",
    connector_type: "slack-channel",
    status: "enabled",
    config: { channel_id: "C123" },
    created_at: "2026-08-21T00:00:00.000Z",
  });
  authority.close();
  return result.records[0].event_id;
}

async function startDshWebStub(options = {}) {
  const prompts = [];
  const responds = [];
  const echoes = new Map();
  const extras = new Map();
  const created = [];
  let createdCount = 0;
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => {
      raw += chunk;
    });
    request.on("end", () => {
      const body = raw ? JSON.parse(raw) : {};
      const url = String(request.url ?? "");
      const args = body.payload?.args ?? {};
      const sessionId = args.request?.sessionId ?? args.request?.address?.sessionId;
      response.setHeader("content-type", "application/json");
      if (url.includes("/api/respond") || /\/respond(?:\?|$)/.test(url)) {
        responds.push(body);
        response.end(JSON.stringify({ accepted: true }));
        return;
      }
      if (url.includes("/api/$events/result")) {
        responds.push(body);
        response.end(
          JSON.stringify({
            type: "server-response",
            rpcId: body.rpcId,
            result: { ok: true },
          }),
        );
        return;
      }
      if (url.includes("/api/session/prompt")) {
        prompts.push(body);
        const text = (args.request?.content ?? [])
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("");
        echoes.set(sessionId, {
          text,
          time: Date.now(),
        });
        if (options.dropPromptResponse) {
          response.destroy();
          return;
        }
        if (options.rejectPrompt) {
          response.end(
            JSON.stringify({
              type: "server-response",
              rpcId: body.rpcId,
              result: { ok: false, error: { code: "rejected", message: "not accepted" } },
            }),
          );
          return;
        }
        response.end(
          JSON.stringify({
            type: "server-response",
            rpcId: body.rpcId,
            result: { ok: true, value: { accepted: true } },
          }),
        );
        return;
      }
      if (url.includes("/api/account/getBalance") && options.wallet) {
        options.wallet.reads++;
        response.end(JSON.stringify({ type: "server-response", rpcId: body.rpcId, result: {
          ok: true, value: { status: "ready", value: [{ currency: "CNY", balance: options.wallet.amount }], bonusWallets: [] },
        } }));
        return;
      }
      if (url.includes("/api/session/create")) {
        if (options.retryAfter) {
          response.writeHead(429, { "retry-after": options.retryAfter });
          response.end("{}");
          return;
        }
        if (options.rejectCreate) {
          response.writeHead(401);
          response.end("{}");
          return;
        }
        createdCount += 1;
        const sessionId = `created-${createdCount}`;
        created.push(sessionId);
        if (options.dropCreateResponse) {
          response.destroy();
          return;
        }
        response.end(
          JSON.stringify({
            type: "server-response",
            rpcId: body.rpcId,
            result: { ok: true, value: { sessionId } },
          }),
        );
        return;
      }
      if (url.includes("/api/session/list")) {
        response.end(
          JSON.stringify({
            type: "server-response",
            rpcId: body.rpcId,
            result: {
              ok: true,
              value: {
                items: [
                  { sessionId: "sess-a" },
                  { sessionId: "sess-b" },
                  ...created.map((sessionId) => ({ sessionId })),
                ],
                hasMore: false,
              },
            },
          }),
        );
        return;
      }
      response.end(
        JSON.stringify({
          type: "server-response",
          rpcId: body.rpcId,
          result: {
            ok: true,
            value: { hasMore: false, records: sessionRecords(sessionId) },
          },
        }),
      );
    });
  });
  // `/api/remote.mux` serves the `session/follow` opening snapshot.
  const mux = new WebSocketServer({ server, path: "/api/remote.mux" });
  const eventStreams = [];
  mux.on("connection", (socket) => {
    socket.on("message", (data) => {
      const frame = JSON.parse(String(data));
      if (frame.type !== "open") {
        return;
      }
      if (frame.endpoint === "session/control") {
        socket.send(JSON.stringify({
          type: "item",
          streamId: frame.streamId,
          value: { type: "baseline", value: { projections: {} } },
        }));
        return;
      }
      if (frame.endpoint === "$events") {
        eventStreams.push({ socket, streamId: frame.streamId });
        socket.send(JSON.stringify({
          type: "item",
          streamId: frame.streamId,
          value: { type: "ready", clientId: "stub-client", host: { home: "/tmp" } },
        }));
        return;
      }
      if (frame.endpoint !== "session/follow") {
        return;
      }
      const records = sessionRecords(frame.payload.args.request.address.sessionId);
      socket.send(JSON.stringify({
        type: "item",
        streamId: frame.streamId,
        value: {
          type: "snapshot",
          cursor: records.reduce((max, record) => Math.max(max, record.event.seq), 0),
          hasMore: false,
          records,
        },
      }));
    });
  });
  function sessionRecords(sessionId) {
    const echo = echoes.get(sessionId);
    const events = [
      {
        type: "user/message",
        seq: 1,
        time: Date.parse("2026-08-21T00:00:00.000Z"),
        data: {
          content: [
            {
              type: "text",
              text:
                sessionId === "sess-a"
                  ? "Need a decision from session A."
                  : "Need a decision from session B.",
            },
          ],
          source: { kind: "user" },
        },
      },
    ];
    if (echo) {
      events.push(
        {
          type: "user/message",
          seq: 2,
          time: echo.time,
          data: {
            content: [{ type: "text", text: echo.text }],
            source: { kind: "user" },
          },
        },
        {
          type: "assistant/message",
          seq: 3,
          time: echo.time + 1,
          data: {
            message: { content: [{ type: "text", text: "pong" }] },
          },
        },
      );
    }
    events.push(...(extras.get(sessionId) ?? []));
    return events.map((event) => ({ type: "event", event }));
  }
  await new Promise((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  let closed = false;
  const close = () => {
    if (closed) {
      return Promise.resolve();
    }
    closed = true;
    return new Promise((resolve, reject) => {
      for (const client of mux.clients) {
        client.terminate();
      }
      mux.close();
      server.closeAllConnections?.();
      server.close((error) => (error ? reject(error) : resolve()));
    });
  };
  closers.push(close);
  return {
    origin: `http://127.0.0.1:${address.port}`,
    prompts,
    responds,
    created,
    push(sessionId, event) {
      const current = extras.get(sessionId) ?? [];
      current.push(event);
      extras.set(sessionId, current);
    },
    offerQuestion(sessionId, eventId, questions) {
      for (const stream of eventStreams) {
        if (stream.socket.readyState !== 1) continue;
        stream.socket.send(JSON.stringify({
          type: "item",
          streamId: stream.streamId,
          value: {
            type: "waterfall",
            event: "user-questions/request",
            eventId,
            agentId: sessionId,
            request: { questions },
          },
        }));
      }
    },
    close,
  };
}

async function waitUntil(label, probe, timeoutMs = 4000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await probe()) {
      return;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 150);
    });
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function seedHostedWork(authority, input) {
  const now = "2026-08-25T00:00:00.000Z";
  await authority.putRecipe({
    id: input.recipeId,
    org_id: "local-owner",
    name: "Seed recipe",
    match: { record_class: "task", source: "feishu" },
    trigger: { kind: "push", coalesce: true },
    executor_type: "dsh",
    executor_config: {},
    can_write_back: true,
    include_context: false,
    hide_on_success: input.hideOnSuccess === true,
    enabled: true,
    created_at: now,
    updated_at: now,
  });
  const recipe = await authority.getRecipe("local-owner", input.recipeId);
  const created = await authority.createWorkItem({
    item: {
      id: input.workId,
      org_id: "local-owner",
      thread_id: input.threadId,
      unit_key: input.eventId,
      head_event_id: input.eventId,
      record_class: "task",
      thread_facet: "ticket",
      status: "open",
      recipe_id: input.recipeId,
      created_at: now,
      updated_at: now,
    },
    recipe,
    expected_recipe: recipe,
  });
  assert.equal(created.outcome, "applied");
  const run = {
    id: input.runId,
    org_id: "local-owner",
    work_item_id: input.workId,
    recipe_id: input.recipeId,
    executor_type: "dsh",
    external_run_id: "dsh:seed-sysout",
    agent_thread_id: "dsh:seed-sysout",
    status: "running",
    start_state: "pending",
    write_back_required: input.writeBackRequired,
    created_at: now,
    updated_at: now,
  };
  assert.equal(await authority.claimWorkRunStart({ run }), true);
  const submitted = await authority.checkpointWorkRunStart({
    expected_item: await authority.getWorkItem("local-owner", run.work_item_id),
    expected_run: await authority.getWorkRun("local-owner", run.id),
    kind: "submitted", external_run_id: run.external_run_id,
    agent_thread_id: run.agent_thread_id, now,
  });
  assert.equal(submitted.outcome, "applied");
  const running = await authority.commitWorkObservation({
    expected_item: submitted.item, expected_run: submitted.run,
    handle: {
      external_run_id: run.external_run_id, agent_thread_id: run.agent_thread_id, status: "running",
    },
    can_write_back: false, trigger_kind: "push", now,
  });
  assert.equal(running.outcome, "applied");
  if (input.status === "done" || input.status === "failed") {
    const observed = await authority.commitWorkObservation({
      expected_item: running.transition.item, expected_run: running.transition.run,
      handle: {
        external_run_id: run.external_run_id, agent_thread_id: run.agent_thread_id,
        status: input.status === "done" ? "completed" : "failed",
        result: { summary: input.resultSummary },
      },
      can_write_back: false, trigger_kind: "push", now,
    });
    assert.equal(observed.outcome, "applied");
  } else if (input.status === "skipped") {
    const dismissed = await authority.dismissWorkItem({ expected_item: running.transition.item, now });
    assert.equal(dismissed.outcome, "applied");
  } else {
    assert.equal(input.status, "running");
  }
}

function seedLegacyWorkIdentity(database, { item, run }) {
  const db = new DatabaseSync(database);
  try {
    db.exec("BEGIN");
    db.prepare(`INSERT INTO work_items (
      id, org_id, thread_id, unit_key, head_event_id, record_class, thread_facet, status,
      recipe_id, created_at, updated_at, current_run_id, version, visibility_intent_version
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      item.id, item.org_id, item.thread_id, item.unit_key, item.head_event_id ?? null,
      item.record_class, item.thread_facet, item.status, item.recipe_id ?? null,
      item.created_at, item.updated_at, item.current_run_id ?? null, item.version ?? 0,
      item.visibility_intent_version ?? 0,
    );
    db.prepare(`INSERT INTO work_runs (
      id, org_id, work_item_id, recipe_id, executor_type, external_run_id, agent_thread_id,
      status, start_state, result_json, created_at, updated_at, version, write_back_required,
      write_back_target_json, trigger_kind, executor_config_json, include_context
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      run.id, run.org_id, run.work_item_id, run.recipe_id, run.executor_type,
      run.external_run_id ?? null, run.agent_thread_id ?? null, run.status,
      run.start_state ?? null, run.result ? JSON.stringify(run.result) : null,
      run.created_at, run.updated_at, run.version ?? 0,
      run.write_back_required === undefined ? null : Number(run.write_back_required),
      run.write_back_target ? JSON.stringify(run.write_back_target) : null,
      run.trigger_kind ?? null,
      run.executor_config ? JSON.stringify(run.executor_config) : null,
      run.include_context === undefined ? null : Number(run.include_context),
    );
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  } finally {
    db.close();
  }
}

async function startPersonalApi(database, blobRoot, extraEnv = {}) {
  const secrets = new Map();
  setKeychainStoreForTests({
    write(service, account, secret) {
      secrets.set(`${service}:${account}`, secret);
    },
    async read(service, account) {
      return secrets.get(`${service}:${account}`);
    },
    delete(service, account) {
      secrets.delete(`${service}:${account}`);
    },
  });
  setEnv({
    REGENIC_AUTHORITY_DRIVER: "sqlite",
    REGENIC_DATABASE: database,
    REGENIC_BLOB_ROOT: blobRoot,
    REGENIC_ORG: "local-owner",
    PORT: "4370",
    LISTEN_HOST: "127.0.0.1",
    REGENIC_CONNECTOR_PULL_MS: "0",
    REGENIC_LEGACY_PLUGINS: "on",
    REGENIC_PERSONAL_API: undefined,
    REGENIC_PERSONAL_API_KEY: PERSONAL_API_KEY,
    REGENIC_PERSONAL_LIVE_KEY: undefined,
    HOME: join(database, ".."),
    USERPROFILE: join(database, ".."),
    // Isolated CI lanes set a process-wide plugin directory. Each API fixture
    // still needs its own kernel lock, so pin the directory to this test root
    // unless the caller overrides it.
    REGENIC_PLUGIN_DIR: join(database, "..", ".regenic", "plugins"),
    ...extraEnv,
  });
  const app = await createHttpApp({ logger: false });
  enablePersonalCors(app);
  await listenHttpApp(app, 0, "127.0.0.1");
  // Capture the original before replacing it. All callers must await the
  // same shutdown before the harness can remove the SQLite files.
  const closeApp = app.close.bind(app);
  let closing;
  const close = () => (closing ??= closeApp());
  app.close = close;
  closers.push(close);
  return { app, origin: await app.getUrl() };
}

module.exports = {
  PERSONAL_API_KEY,
  waitForSyncRun,
  createRoot,
  setEnv,
  restoreEnv,
  ingestActionable,
  startDshWebStub,
  waitUntil,
  seedHostedWork,
  seedLegacyWorkIdentity,
  startPersonalApi,
};
