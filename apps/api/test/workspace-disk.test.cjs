const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const {
  WORKSPACE_CRITICAL_FREE_BYTES,
  WorkspaceDiskHold,
  workspaceDiskCritical,
} = require("../dist/workspace-disk");

const GB = 1024 * 1024 * 1024;

describe("workspace disk hold", () => {
  it("treats only the critical line as full", () => {
    assert.equal(workspaceDiskCritical({ total_bytes: 500 * GB, free_bytes: 80 * GB }), false);
    assert.equal(workspaceDiskCritical({ total_bytes: 20 * GB, free_bytes: 3 * GB }), false);
    assert.equal(workspaceDiskCritical({ total_bytes: 20 * GB, free_bytes: 800 * 1024 * 1024 }), true);
    assert.equal(workspaceDiskCritical({ total_bytes: 500 * GB, free_bytes: 20 * GB }), true);
    assert.equal(workspaceDiskCritical({ total_bytes: 0, free_bytes: 0 }), false);
    assert.equal(WORKSPACE_CRITICAL_FREE_BYTES, GB);
  });

  it("clears a recorded full disk only after a readable volume is above the line", async () => {
    let samples = [{ total_bytes: 20 * GB, free_bytes: 800 * 1024 * 1024 }];
    const hold = new WorkspaceDiskHold(async () => samples);
    assert.equal(await hold.paused(), true);
    samples = [{ total_bytes: 500 * GB, free_bytes: 80 * GB }];
    assert.equal(await hold.paused(), false);

    hold.noteFull();
    assert.equal(await hold.paused(), false);

    hold.noteFull();
    samples = [{ total_bytes: 0, free_bytes: 0 }];
    assert.equal(await hold.paused(), true);
    samples = [];
    assert.equal(await hold.paused(), true);
    samples = [{ total_bytes: 20 * GB, free_bytes: 3 * GB }];
    assert.equal(await hold.paused(), false);
  });
});
