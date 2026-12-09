const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const {
  INBOX_DIGEST_DEBOUNCE_MS,
  PersonalInboxService,
} = require("../dist/personal-inbox.service");

function service(runtime, published) {
  return new PersonalInboxService(
    runtime,
    { surfaceGeneration() { return ""; } },
    {},
    {},
    { inboxDigest(digest) { published.push(digest); } },
    { inboxSummary: { clear() {}, summary() { return undefined; }, publish() {} } },
  );
}

function harness() {
  const calls = [];
  const published = [];
  const runtime = {
    ready: true,
    isReady() { return this.ready; },
    requireHost() {
      return {
        get(name) {
          calls.push(name);
          if (name !== "authority") throw new Error(`Service is not available: ${name}`);
          return {
            async summarizeInbox() {
              return { count: 1, hidden_count: 0, digest: "digest-1" };
            },
            async listInstallations() {
              return [];
            },
          };
        },
      };
    },
    orgId() { return "org"; },
  };
  return { calls, runtime, published, inbox: service(runtime, published) };
}

describe("inbox digest shutdown", () => {
  it("publishes one coalesced digest while the kernel is up", async () => {
    const { calls, published, inbox } = harness();
    inbox.touchInboxDigest();
    inbox.touchInboxDigest();
    await delay(INBOX_DIGEST_DEBOUNCE_MS + 40);
    assert.deepEqual(calls, ["authority"]);
    assert.deepEqual(published, ["digest-1"]);
  });

  it("publishes an immediate digest without waiting for the debounce", async () => {
    const { published, inbox } = harness();
    inbox.touchInboxDigest({ immediate: true });
    await delay(0);
    assert.deepEqual(published, ["digest-1"]);
  });

  it("drops a pending digest when the inbox closes", async () => {
    const { calls, published, inbox } = harness();
    inbox.touchInboxDigest();
    inbox.onModuleDestroy();
    await delay(INBOX_DIGEST_DEBOUNCE_MS + 40);
    assert.deepEqual(calls, []);
    assert.deepEqual(published, []);
  });

  it("does not emit a digest that finishes after close", async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const published = [];
    const runtime = {
      ready: true,
      isReady() { return this.ready; },
      requireHost() {
        return {
          get() {
            return {
              summarizeInbox: () => gate.then(() => ({ count: 1, hidden_count: 0, digest: "late" })),
              listInstallations: async () => [],
            };
          },
        };
      },
      orgId: () => "org",
    };
    const inbox = service(runtime, published);
    const pending = inbox.publishInboxDigest();
    inbox.onModuleDestroy();
    release();
    await pending;
    assert.deepEqual(published, []);
  });

  it("does not reject when a background refresh finds the host already gone", async () => {
    const { runtime, inbox } = harness();
    runtime.requireHost = () => ({
      get() { throw new Error("Service is not available: authority"); },
    });
    inbox.touchInboxDigest({ immediate: true });
    await delay(0);
  });

  it("still reports a missing host to a caller that is waiting", async () => {
    const { runtime, inbox } = harness();
    runtime.requireHost = () => ({
      get() { throw new Error("Service is not available: authority"); },
    });
    await assert.rejects(inbox.publishInboxDigest(), /Service is not available: authority/);
  });
});
