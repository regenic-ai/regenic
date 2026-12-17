const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { isolatedHost } = require("./support/isolated-host.cjs");

describe("kernel app host", () => {
  it("reports host=kernel on a local kernel", async (t) => {
    const { app } = await isolatedHost(t);
    const origin = await app.getUrl();
    const response = await fetch(`${origin}/v1/me/extensions`, {
      headers: { "x-regenic-personal-key": "synthetic-key" },
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.host, "kernel");
    assert.deepEqual(body.apps, []);
    const missing = await fetch(`${origin}/v1/me/extensions/regenic.agent/outgoing`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-regenic-personal-key": "synthetic-key",
      },
      body: JSON.stringify({ messages: [{ client_id: "c1", text: "你好" }] }),
    });
    assert.equal(missing.status, 404);
    const invalid = await fetch(`${origin}/v1/me/extensions/regenic.agent/outgoing`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-regenic-personal-key": "synthetic-key",
      },
      body: JSON.stringify({ data_dir: "/tmp/extensions/regenic.agent" }),
    });
    assert.equal(invalid.status, 400);
  });
});
