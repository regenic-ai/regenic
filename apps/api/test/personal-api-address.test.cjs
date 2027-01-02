const assert = require("node:assert/strict");
const { join } = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { describe, it } = require("node:test");
const { SqliteAuthorityStore } = require("@regenic/authority-store/sqlite");
const { FsBlobStore } = require("@regenic/blob-store");
const { ChannelDriverRegistry, SendNotAcceptedError, INGEST_SCHEMA_VERSION, IngestionService } = require("@regenic/domain");
const {
  createRoot,
  ingestActionable,
  startDshWebStub,
  startPersonalApi,
  waitUntil,
} = require("./personal-api-harness.cjs");

async function openApi(stubOptions = {}) {
  const root = await createRoot();
  const database = join(root, "authority.db");
  const blobRoot = join(root, "blobs");
  await ingestActionable(database, blobRoot);
  const dsh = await startDshWebStub(stubOptions);
  const { app, origin } = await startPersonalApi(database, blobRoot, {
    REGENIC_CONNECTOR_PULL_MS: "1000",
  });
  const created = await fetch(`${origin}/v1/me/connectors`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      connector_type: "dsh-session",
      config: { transport: "web", base_url: dsh.origin },
    }),
  });
  const createdBody = await created.json();
  assert.equal(created.status, 201, JSON.stringify(createdBody));
  await waitUntil("dsh sess-a after install", async () => {
    const inbox = await (await fetch(`${origin}/v1/me/inbox`)).json();
    return inbox.some((item) => item.event.external_id === "sess-a:1");
  });
  return { app, origin, dsh, database };
}

async function ingestUnsendable(database, blobRoot, count) {
  const authority = new SqliteAuthorityStore(database);
  const blobs = new FsBlobStore(blobRoot);
  const service = new IngestionService(blobs, authority);
  await service.ingest({
    schema_version: INGEST_SCHEMA_VERSION,
    connector_id: "native-local",
    org_id: "local-owner",
    delivery_id: "delivery-unsendable",
    received_at: "2026-08-22T00:00:00.000Z",
    records: Array.from({ length: count }, (_, index) => ({
      operation: "create",
      source: "regenic",
      external_id: `mute-${index}`,
      occurred_at: "2026-08-22T00:00:00.000Z",
      actor: { id: "local-owner" },
      scope: { id: "personal" },
      type: "text",
      content: [
        {
          role: "body",
          media_type: "text/plain",
          text: `Read only ${index}.`,
        },
      ],
    })),
  });
  authority.close();
}

describe("personal writable addresses", { concurrency: 1 }, () => {
  it("lists writable addresses and sends with a durable receipt", async () => {
    const { app, origin, dsh } = await openApi();
    try {
      const listed = await fetch(`${origin}/v1/me/addresses`);
      const directory = await listed.json();
      assert.equal(listed.status, 200, JSON.stringify(directory));
      const address = directory.addresses.find((row) => row.id === "dsh:sess-a");
      assert.ok(address, JSON.stringify(directory));
      assert.equal(typeof address.label, "string");
      assert.equal(address.label.length > 0, true);
      assert.equal(address.label === address.id, false);
      assert.equal(directory.addresses.every((row) => row.label !== row.id), true);
      assert.deepEqual(address.accepts, { text: true, attachments: false, structured: null });
      assert.equal("source" in address, false);

      const missing = await fetch(`${origin}/v1/me/addresses/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ address_id: "dsh:sess-a", body: "缺编号" }),
      });
      assert.equal(missing.status, 400);

      const unknown = await fetch(`${origin}/v1/me/addresses/messages/never-sent`);
      const unknownBody = await unknown.json();
      assert.equal(unknown.status, 200, JSON.stringify(unknownBody));
      assert.equal(unknownBody.status, "missing");

      const unavailable = await fetch(`${origin}/v1/me/addresses/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          address_id: "dsh:missing-thread",
          client_request_id: "addr-missing",
          body: "不会发出",
        }),
      });
      const unavailableBody = await unavailable.json();
      assert.equal(unavailable.status, 200, JSON.stringify(unavailableBody));
      assert.equal(unavailableBody.status, "rejected");
      assert.equal(unavailableBody.code, "address_unavailable");

      const structured = await fetch(`${origin}/v1/me/addresses/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          address_id: "dsh:sess-a",
          client_request_id: "addr-payload",
          body: "表格",
          payload: { note: "表格" },
        }),
      });
      const structuredBody = await structured.json();
      assert.equal(structured.status, 422, JSON.stringify(structuredBody));
      assert.equal(structuredBody.error.code, "format_unsupported");
      assert.equal(structuredBody.error.details.field, "payload");

      const sent = await fetch(`${origin}/v1/me/addresses/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          address_id: "dsh:sess-a",
          client_request_id: "addr-1",
          body: "库存已核对",
        }),
      });
      const sentBody = await sent.json();
      assert.equal(sent.status, 200, JSON.stringify(sentBody));
      assert.equal(sentBody.status, "accepted");
      assert.equal(sentBody.client_request_id, "addr-1");
      assert.equal(sentBody.address_id, "dsh:sess-a");
      const promptsAfterSend = dsh.prompts.length;

      const replay = await fetch(`${origin}/v1/me/addresses/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          address_id: "dsh:sess-a",
          client_request_id: "addr-1",
          body: "库存已核对",
        }),
      });
      const replayBody = await replay.json();
      assert.equal(replay.status, 200, JSON.stringify(replayBody));
      assert.equal(replayBody.status, "accepted");
      assert.equal(dsh.prompts.length, promptsAfterSend);

      const conflict = await fetch(`${origin}/v1/me/addresses/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          address_id: "dsh:sess-a",
          client_request_id: "addr-1",
          body: "另一段正文",
        }),
      });
      const conflictBody = await conflict.json();
      assert.equal(conflict.status, 409, JSON.stringify(conflictBody));
      assert.equal(conflictBody.error.code, "request_conflict");
      assert.equal(dsh.prompts.length, promptsAfterSend);

      const receipt = await fetch(`${origin}/v1/me/addresses/messages/addr-1`);
      const receiptBody = await receipt.json();
      assert.equal(receipt.status, 200, JSON.stringify(receiptBody));
      assert.equal(receiptBody.status, "accepted");
      assert.equal(receiptBody.address_id, "dsh:sess-a");
    } finally {
      await app.close();
      await dsh.close();
    }
  });

  it("lists a sendable address after newer conversations that cannot send", async () => {
    const root = await createRoot();
    const database = join(root, "authority.db");
    const blobRoot = join(root, "blobs");
    await ingestActionable(database, blobRoot);
    await ingestUnsendable(database, blobRoot, 50);
    const dsh = await startDshWebStub();
    const { app, origin } = await startPersonalApi(database, blobRoot, {
      REGENIC_CONNECTOR_PULL_MS: "1000",
    });
    try {
      const created = await fetch(`${origin}/v1/me/connectors`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          connector_type: "dsh-session",
          config: { transport: "web", base_url: dsh.origin },
        }),
      });
      const createdBody = await created.json();
      assert.equal(created.status, 201, JSON.stringify(createdBody));
      await waitUntil("dsh sess-a after install", async () => {
        const inbox = await (await fetch(`${origin}/v1/me/inbox`)).json();
        return inbox.some((item) => item.event.external_id === "sess-a:1");
      });

      const shown = await (await fetch(`${origin}/v1/me/inbox?heads=1&list=shown`)).json();
      assert.equal(shown.length > 50, true, JSON.stringify(shown.map((row) => row.thread_id)));

      const listed = await fetch(`${origin}/v1/me/addresses`);
      const directory = await listed.json();
      assert.equal(listed.status, 200, JSON.stringify(directory));
      assert.equal(directory.addresses.some((row) => row.id === "dsh:sess-a"), true, JSON.stringify(directory));
      assert.equal(directory.addresses.some((row) => row.id === "regenic:mute-0"), false);
    } finally {
      await app.close();
      await dsh.close();
    }
  });

  it("returns checking when the channel outcome is unknown", async () => {
    const { app, origin, dsh } = await openApi({ dropPromptResponse: true });
    try {
      const sent = await fetch(`${origin}/v1/me/addresses/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          address_id: "dsh:sess-a",
          client_request_id: "addr-uncertain",
          body: "结果未知",
        }),
      });
      const sentBody = await sent.json();
      assert.equal(sent.status, 200, JSON.stringify(sentBody));
      assert.equal(sentBody.status, "checking");

      const receipt = await fetch(`${origin}/v1/me/addresses/messages/addr-uncertain`);
      const receiptBody = await receipt.json();
      assert.equal(receipt.status, 200, JSON.stringify(receiptBody));
      assert.equal(receiptBody.status, "checking");

      const replay = await fetch(`${origin}/v1/me/addresses/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          address_id: "dsh:sess-a",
          client_request_id: "addr-uncertain",
          body: "结果未知",
        }),
      });
      const replayBody = await replay.json();
      assert.equal(replay.status, 200, JSON.stringify(replayBody));
      assert.equal(replayBody.status, "checking");
    } finally {
      await app.close();
      await dsh.close();
    }
  });

  it("does not retry a legacy rejection without a recorded sender", async () => {
    const { app, origin, dsh, database } = await openApi();
    try {
      const db = new DatabaseSync(database);
      const now = new Date().toISOString();
      db.prepare(`
        INSERT INTO outbound_attempts (
          org_id, client_request_id, thread_id, status, created_at, updated_at
        ) VALUES (?, ?, ?, 'rejected', ?, ?)
      `).run("local-owner", "addr-reject", "dsh:sess-a", now, now);
      db.close();

      const receipt = await fetch(`${origin}/v1/me/addresses/messages/addr-reject`);
      const receiptBody = await receipt.json();
      assert.equal(receipt.status, 200, JSON.stringify(receiptBody));
      assert.equal(receiptBody.status, "rejected");

      const promptsBefore = dsh.prompts.length;
      const retry = await fetch(`${origin}/v1/me/addresses/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          address_id: "dsh:sess-a",
          client_request_id: "addr-reject",
          body: "再发一次",
        }),
      });
      const retryBody = await retry.json();
      assert.equal(retry.status, 200, JSON.stringify(retryBody));
      assert.equal(retryBody.status, "rejected");
      assert.equal(dsh.prompts.length, promptsBefore);
    } finally {
      await app.close();
      await dsh.close();
    }
  });

  it("retries a definite rejection with its recorded sender and request id", async (t) => {
    const { app, origin, dsh } = await openApi();
    try {
      const drivers = app.get(ChannelDriverRegistry);
      const find = drivers.findForThread.bind(drivers);
      const reject = t.mock.method(drivers, "findForThread", (...args) => {
        const found = find(...args);
        if (!found) return found;
        const driver = Object.create(found.driver);
        driver.bindEgress = async () => ({
          async send() { throw new SendNotAcceptedError("throttled", "not queued"); },
        });
        return { ...found, driver };
      });
      const send = async () => (await fetch(origin + "/v1/me/addresses/messages", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ address_id: "dsh:sess-a", client_request_id: "addr-retry", body: "retry" }),
      })).json();
      const promptsBefore = dsh.prompts.length;
      assert.equal((await send()).status, "rejected");
      assert.equal(dsh.prompts.length, promptsBefore);
      reject.mock.restore();
      assert.equal((await send()).status, "accepted");
      assert.equal(dsh.prompts.length > promptsBefore, true);
    } finally {
      await app.close();
      await dsh.close();
    }
  });
});
