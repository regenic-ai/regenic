const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { ChannelDriverRegistry } = require("@regenic/domain");
const { ExtensionRegistry } = require("../dist/extension-registry");
const { ExtensionSourcesController } = require("../dist/extension-sources.controller");

function drivers() {
  return new ChannelDriverRegistry().register({
    connector_type: "extra-review",
    source: "extra",
    capabilities: () => ({ sync: false, reply: false, create: false }),
    matchesThread: () => false,
    ownsThread: () => false,
    locales: () => [{ locale: "zh", messages: { "field.status": "状态", "catalog.label": "额外" } }],
    installCatalog: () => ({
      title: "Extra",
      description: "Loaded plugin.",
      credential_hint: "none",
      channel_label: "catalog.label",
    }),
    subjectCatalog: () => ({
      kinds: [],
      conversation_fields: [{ key: "status", label: "field.status" }],
    }),
  });
}

function controller(subscribe) {
  const registry = new ExtensionRegistry();
  registry.put("bioby.insights", { id: "bioby.insights", subscribe, token: "secret-token" });
  return new ExtensionSourcesController(registry, drivers());
}

describe("extension sources", () => {
  it("gives a conversation subscriber the names a connector declared", () => {
    assert.deepEqual(controller(["conversation"]).list("Bearer secret-token", "zh"), {
      sources: [{
        source: "extra",
        label: "额外",
        conversation_fields: [{ key: "status", label: "状态" }],
      }],
    });
  });

  it("keeps field names from an extension that cannot read conversations", () => {
    assert.deepEqual(controller(["message"]).list("Bearer secret-token", "zh").sources[0].conversation_fields, []);
  });

  it("rejects a token that is not registered", () => {
    assert.throws(() => controller(["conversation"]).list("Bearer other", "zh"), (error) => error.getStatus() === 401);
  });
});
