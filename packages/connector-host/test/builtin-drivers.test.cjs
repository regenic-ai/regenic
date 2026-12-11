const assert = require("node:assert/strict");
const { describe, it } = require("node:test");

function loaded(id) {
  return Object.keys(require.cache).some((file) => file.includes(id));
}

describe("connector-host builtins", () => {
  it("does not load Feishu, Cursor, or Server App until builtinChannelDrivers runs", () => {
    assert.equal(loaded("/feishu-connector/"), false);
    assert.equal(loaded("/cursor-connector/"), false);
    assert.equal(loaded("/server-app-connector/"), false);
    const { builtinChannelDrivers, builtinDriverBindings } = require("../dist");
    assert.equal(loaded("/feishu-connector/"), false);
    assert.equal(loaded("/cursor-connector/"), false);
    assert.equal(loaded("/server-app-connector/"), false);
    const drivers = builtinChannelDrivers();
    assert.ok(drivers.some((item) => item.connector_type === "dsh-session"));
    const bindings = builtinDriverBindings();
    assert.equal(bindings.find((item) => item.spec === "@regenicapi/dsh-connector")?.driver.connector_type, "dsh-session");
    assert.equal(
      bindings.find((item) => item.spec === "@regenicapi/feishu-connector")?.driver.connector_type,
      "feishu-chat",
    );
    assert.ok(loaded("/feishu-connector/"));
    assert.ok(loaded("/cursor-connector/"));
    assert.ok(loaded("/server-app-connector/"));
  });
});
