const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { SyncPlaneGate, syncPlaneLockKey } = require("../dist/sync-plane");

describe("sync planes", () => {
  it("gives history, media, and an open conversation different lock keys", () => {
    const history = syncPlaneLockKey("history", "install", "chat:1");
    const media = syncPlaneLockKey("media", "install", "chat:1");
    const open = syncPlaneLockKey("open", "install", "chat:1");
    assert.notEqual(history, media);
    assert.notEqual(history, open);
    assert.equal(history, "history:install:chat:1");
  });

  it("does not make an open conversation wait for history", async () => {
    const gate = new SyncPlaneGate();
    let releaseHistory;
    const historyHeld = new Promise((resolve) => {
      releaseHistory = resolve;
    });
    const history = gate.run("history", "install", "chat:1", () => historyHeld);
    let opened = false;
    await gate.run("open", "install", "chat:1", async () => {
      opened = true;
    });
    assert.equal(opened, true);
    let skipped = false;
    const second = gate.run("history", "install", "chat:1", async () => {
      skipped = true;
    }, { skipIfBusy: true });
    assert.equal(await second, undefined);
    assert.equal(skipped, false);
    releaseHistory();
    await history;
  });
});
