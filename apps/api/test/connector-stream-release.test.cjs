const assert = require("node:assert/strict");
const { afterEach, test } = require("node:test");
const {
  ChannelDriverRegistry,
  MemoryConnectorRegistry,
  MemoryEgressRegistry,
} = require("@regenic/domain");
const { PersonalConnectorService } = require("../dist/personal-connector.service");
const { PersonalRuntimeService } = require("../dist/personal-runtime.service");
const { pullStatus, resetPullStatus } = require("../dist/personal-pull-status");

afterEach(() => resetPullStatus());

function releaseFixture() {
  const installation = {
    id: "dsh-1",
    connector_type: "dsh-session",
    org_id: "org",
    status: "enabled",
    config: {},
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  };
  const store = {
    findInstallation: async (id) => (id === installation.id ? installation : null),
  };
  const connectors = new MemoryConnectorRegistry();
  const egress = new MemoryEgressRegistry();
  const connector = { source: "dsh-session" };
  const gone = { send: async () => ({ accepted: true }) };
  const kept = { send: async () => ({ accepted: true }) };
  connectors.register("dsh-1", connector, {
    stream_key: "session:sess-1",
    thread_id: "dsh:sess-1",
  });
  connectors.register("dsh-1", connector, {
    stream_key: "session:sess-keep",
    thread_id: "dsh:sess-keep",
  });
  egress.register("dsh-1", gone, "session:sess-1");
  egress.register("dsh-1", kept, "session:sess-keep");
  const host = {
    get(name) {
      if (name === "authority") return store;
      if (name === "connectors") return connectors;
      if (name === "egress") return egress;
      throw new Error(`unexpected service ${name}`);
    },
  };
  const runtime = new PersonalRuntimeService();
  runtime.host = host;
  runtime.orgId = () => "org";
  const service = new PersonalConnectorService(
    runtime,
    {},
    new ChannelDriverRegistry(),
    {},
    { expectedKey: () => null },
  );
  const state = service.connectorState();
  state.rememberStreamPace({
    key: "dsh-1:session:sess-1",
    pages: [],
    pagesBudget: 1,
    error: new Error('session "sess-1" not found'),
  });
  state.rememberStreamPace({
    key: "dsh-1:session:sess-keep",
    pages: [],
    pagesBudget: 1,
    error: new Error("token expired"),
  });
  state.streamCatchingUp.add("dsh-1:session:sess-1");
  state.streamCatchingUp.add("dsh-1:session:sess-keep");
  state.publishStreams();
  return { service, connectors, egress, kept, state };
}

test("release strips the installation prefix, drops that pace error, and stays idempotent", async () => {
  const f = releaseFixture();
  assert.equal(
    pullStatus.streams.find((item) => item.stream_key === "dsh-1:session:sess-1")?.last_error,
    'session "sess-1" not found',
  );

  const first = await f.service.releaseStream("dsh-1", "dsh-1:session:sess-1");
  assert.deepEqual(first, { released: true });
  assert.equal(f.connectors.get("dsh-1", "session:sess-1"), undefined);
  assert.equal(f.egress.get("dsh-1", "session:sess-1"), undefined);
  assert.equal(f.connectors.get("dsh-1", "session:sess-keep")?.source, "dsh-session");
  assert.equal(f.egress.get("dsh-1", "session:sess-keep"), f.kept);
  assert.equal(f.state.streamCatchingUp.has("dsh-1:session:sess-1"), false);
  assert.equal(f.state.streamCatchingUp.has("dsh-1:session:sess-keep"), true);
  assert.equal(
    pullStatus.streams.some((item) => item.stream_key === "dsh-1:session:sess-1"),
    false,
  );
  assert.equal(
    pullStatus.streams.find((item) => item.stream_key === "dsh-1:session:sess-keep")?.last_error,
    "token expired",
  );

  const second = await f.service.releaseStream("dsh-1", "dsh-1:session:sess-1");
  assert.deepEqual(second, { released: false });
  assert.equal(f.connectors.get("dsh-1", "session:sess-keep")?.source, "dsh-session");
  assert.equal(
    pullStatus.streams.find((item) => item.stream_key === "dsh-1:session:sess-keep")?.last_error,
    "token expired",
  );
});

test("release accepts the raw stream key and still clears the published pace error", async () => {
  const f = releaseFixture();
  const released = await f.service.releaseStream("dsh-1", "session:sess-1");
  assert.deepEqual(released, { released: true });
  assert.equal(f.connectors.get("dsh-1", "session:sess-1"), undefined);
  assert.equal(
    pullStatus.streams.some((item) => item.stream_key === "dsh-1:session:sess-1"),
    false,
  );
  assert.equal(f.connectors.get("dsh-1", "session:sess-keep")?.source, "dsh-session");
});

test("release rejects a blank stream key and a missing installation before touching streams", async () => {
  const f = releaseFixture();
  await assert.rejects(() => f.service.releaseStream("dsh-1", "  "), {
    code: "invalid_config",
    httpStatus: 400,
    message: "Stream key is required",
  });
  await assert.rejects(() => f.service.releaseStream("missing", "session:sess-1"), {
    code: "not_found",
    httpStatus: 404,
  });
  assert.equal(f.connectors.get("dsh-1", "session:sess-1")?.source, "dsh-session");
  assert.equal(
    pullStatus.streams.find((item) => item.stream_key === "dsh-1:session:sess-1")?.last_error,
    'session "sess-1" not found',
  );
});
