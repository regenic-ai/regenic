const assert = require("node:assert/strict");
const { test } = require("node:test");
const { INGEST_SCHEMA_VERSION, channelRecord } = require("@regenic/domain");
const { isolatedHost } = require("./support/isolated-host.cjs");
const { PersonalReplyService } = require("../dist/personal-reply.service");
const { PersonalForwardService } = require("../dist/personal-forward.service");

test("two installed chat identities keep the same native conversation separate through delivery", async (t) => {
  const f = await isolatedHost(t);
  const sent = [];
  const source = "fixture";
  const scope = row => row.id + "~same";
  const owns = (row, thread) => thread.source === source && thread.target === scope(row);
  f.drivers.register({
    connector_type: source, source,
    installCatalog: () => ({
      connector_type: source, name: "Chat", description: "Offline fixture",
      allow_multiple: true, identity: { mode: "isolated" }, fields: [],
    }),
    install: ({ id, org_id, config, now }) => ({
      id, org_id, config, connector_type: source, status: "enabled",
      credentials_ref: "keychain:" + config.profile, created_at: now, updated_at: now,
    }),
    accountBinding: row => row.credentials_ref,
    matchesThread: owns, ownsThread: owns,
    capabilities: () => ({ sync: false, reply: true, create: false }),
    outboundId: (thread, receipt) => thread.target + ":out:" + receipt.rpc_id,
    async bindEgress(row) {
      return { async send(intent) {
        sent.push([row.id, intent.installation_id, intent.target.scope_id]);
        return { accepted: true, rpc_id: "same", channel_message_ids: ["same"] };
      } };
    },
  });
  async function receive(profile) {
    const row = await f.connectors.install({ connector_type: source, config: { profile } });
    const now = new Date().toISOString();
    await f.runtime.requireHost().get("ingest").ingest({
      schema_version: INGEST_SCHEMA_VERSION, connector_id: row.id, org_id: f.runtime.orgId(),
      delivery_id: "delivery:" + row.id, received_at: now,
      records: [channelRecord({
        channel: source, kind: "user", direction: "inbound", occurred_at: now,
        external_id: scope(row) + ":in", actor_id: "peer", scope_id: scope(row), text: profile,
      })],
    });
    return row;
  }
  const a = await receive("alice");
  const b = await receive("bob");
  const inbox = await f.request("/v1/me/inbox");
  const item = row => inbox.find(i => i.thread_id === source + ":" + scope(row));
  assert.equal(item(a).body_text, "alice");
  assert.equal(item(b).body_text, "bob");
  const reply = {
    thread_id: item(a).thread_id, reply_to_event_id: item(a).event.id,
    client_request_id: "alice-reply", text: "hello",
  };
  await assert.rejects(f.app.get(PersonalReplyService).send({
    ...reply, reply_to_event_id: item(b).event.id,
  }), { code: "invalid_reply" });
  const delivered = await f.request("/v1/me/replies", reply);
  assert.equal(delivered.item.thread_id, reply.thread_id);
  await f.request("/v1/me/replies", reply);
  const forward = {
    source_thread_id: reply.thread_id, mode: "messages", event_ids: [item(a).event.id],
    target: { thread_id: item(b).thread_id, installation_id: b.id },
  };
  await assert.rejects(f.app.get(PersonalForwardService).send({
    ...forward, target: { ...forward.target, installation_id: a.id },
  }), { code: "no_sender" });
  const forwarded = await f.request("/v1/me/forwards", forward);
  assert.equal(forwarded.item.thread_id, item(b).thread_id);
  await f.connectors.setStatus(a.id, "disabled");
  await assert.rejects(f.app.get(PersonalReplyService).send({
    ...reply, client_request_id: "disabled",
  }), { code: "no_sender" });
  assert.deepEqual(sent, [[a.id, a.id, scope(a)], [b.id, b.id, scope(b)]]);
  await f.close();
});
