const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { WAL_CHECKPOINT_BYTES, measureWalBlocked } = require("../dist");

describe("sync WAL blocked by a reader", () => {
  it("records wal_blocked_by_reader when a read transaction pins a large WAL", async () => {
    const measured = await measureWalBlocked();
    assert.ok(measured.wal_bytes >= WAL_CHECKPOINT_BYTES);
    assert.ok(measured.wal_blocked_by_reader >= 1);
    assert.equal(measured.control_blocked, 0);
  });
});
