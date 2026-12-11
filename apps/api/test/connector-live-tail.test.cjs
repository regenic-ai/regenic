const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { asConnectorHost } = require("@regenic/domain");
const { ensureConnectorLivePush } = require("../dist/personal-connector-push");

describe("connector live tail", () => {
  it("stops a running tail when the connector type is retired", async () => {
    const installation = {
      id: "install-1",
      org_id: "org-one",
      connector_type: "feishu-chat",
      status: "enabled",
      updated_at: "2026-12-11T00:00:00.000Z",
    };
    const stopped = [];
    const started = [];
    const host = {
      get(name) {
        if (name === "authority") {
          return { async findInstallation() { return installation; } };
        }
        if (name === "connectors") return { listStreams() { return []; } };
        throw new Error(name);
      },
      push() {},
      livePush: {
        start() { started.push(installation.id); },
        stop(id) { stopped.push(id); },
        has: () => true,
        generation: () => installation.updated_at,
      },
    };
    const marker = Reflect.ownKeys(asConnectorHost({
      get() { throw new Error("unused"); },
    })).find((key) => typeof key === "symbol");
    Object.defineProperty(host, marker, { value: true });
    await ensureConnectorLivePush({
      ownsLiveRuntime: () => true,
      runtime: {
        orgId: () => "org-one",
        requireHost: () => host,
      },
      drivers: {
        isRetired: (type) => type === "feishu-chat",
        get() { return undefined; },
      },
    }, installation.id);
    assert.deepEqual(stopped, ["install-1"]);
    assert.deepEqual(started, []);
  });
});
