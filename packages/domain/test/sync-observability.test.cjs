const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const {
  SyncMetricsRegistry,
  clearConnectorTiming,
  connectorTimingAggregates,
  engineObservation,
  noteConnectorTiming,
  recordPollFreshness,
  recordPushLag,
  recordWorkQueueLag,
  syncMetricDeltas,
} = require("../dist");

describe("sync observability", () => {
  it("bounds metric series cardinality", () => {
    const metrics = new SyncMetricsRegistry(2);
    for (const stream_key of ["s1", "s2", "s3"]) {
      metrics.record({
        name: "source_poll_ms",
        value: 1,
        labels: { stream_key },
      });
    }
    assert.deepEqual(
      metrics.snapshot().map((row) => row.labels.stream_key),
      ["s2", "s3"],
    );
  });

  it("aggregates metrics by stable labels", () => {
    const metrics = new SyncMetricsRegistry();
    metrics.record({
      name: "source_poll_ms",
      value: 12,
      labels: { stream_key: "s1", installation_id: "i1" },
    });
    metrics.record({
      name: "source_poll_ms",
      value: 20,
      labels: { installation_id: "i1", stream_key: "s1" },
    });

    const [aggregate] = metrics.snapshot();
    assert.equal(aggregate.count, 2);
    assert.equal(aggregate.sum, 32);
    assert.equal(aggregate.max, 20);
    assert.equal(aggregate.last, 20);
    assert.equal(aggregate.p50, 20);
    assert.equal(aggregate.p95, 20);
  });

  it("exposes histogram percentiles only on duration series", () => {
    const metrics = new SyncMetricsRegistry();
    for (let index = 0; index < 4; index += 1) {
      metrics.record({ name: "source_poll_ms", value: 1 });
    }
    metrics.record({ name: "source_poll_ms", value: 500 });
    metrics.record({ name: "accepted_records", value: 3 });
    const duration = metrics.snapshot().find((row) => row.name === "source_poll_ms");
    const counter = metrics.snapshot().find((row) => row.name === "accepted_records");
    assert.equal(duration.p50, 1);
    assert.equal(duration.p95, 500);
    assert.equal(duration.p99, 500);
    assert.equal(counter.p50, undefined);
    assert.equal(counter.p95, undefined);
  });

  it("drops non-finite values", () => {
    const metrics = new SyncMetricsRegistry();
    metrics.record({ name: "wal_bytes", value: Number.NaN });
    assert.deepEqual(metrics.snapshot(), []);
  });

  it("records work-queue lag from next_due_at without a stream_key label", () => {
    const metrics = new SyncMetricsRegistry();
    recordWorkQueueLag(
      metrics,
      "2026-09-21T00:00:00.000Z",
      { installation_id: "install-1", lane: "live" },
      Date.parse("2026-09-21T00:00:05.000Z"),
    );
    const [aggregate] = metrics.snapshot();
    assert.equal(aggregate.name, "work_queue_lag_ms");
    assert.equal(aggregate.last, 5_000);
    assert.equal(aggregate.labels.stream_key, undefined);
    assert.equal(aggregate.labels.lane, "live");
  });

  it("records poll-only freshness without a stream_key label", () => {
    const metrics = new SyncMetricsRegistry();
    recordPollFreshness(metrics, 3_600_000, {
      installation_id: "install-1",
      lane: "live",
      status: "cold",
    });
    const [aggregate] = metrics.snapshot();
    assert.equal(aggregate.name, "freshness_ms");
    assert.equal(aggregate.last, 3_600_000);
    assert.equal(aggregate.labels.stream_key, undefined);
    assert.equal(aggregate.labels.status, "cold");
  });

  it("records push lag from last_ack_at without inventing a sample", () => {
    const metrics = new SyncMetricsRegistry();
    recordPushLag(
      metrics,
      "2026-09-21T00:00:00.000Z",
      { installation_id: "install-1", operation: "push" },
      Date.parse("2026-09-21T00:00:08.000Z"),
    );
    recordPushLag(metrics, undefined, { installation_id: "install-1" });
    const [aggregate] = metrics.snapshot();
    assert.equal(aggregate.name, "push_lag_ms");
    assert.equal(aggregate.last, 8_000);
    assert.equal(aggregate.labels.operation, "push");
  });

  it("returns only samples recorded between two snapshots", () => {
    const metrics = new SyncMetricsRegistry();
    metrics.record({
      name: "database_transaction_ms",
      value: 4,
      labels: { operation: "commit_sync_page" },
    });
    const before = metrics.snapshot();
    metrics.record({
      name: "database_transaction_ms",
      value: 9,
      labels: { operation: "commit_sync_page" },
    });
    metrics.record({
      name: "writer_wait_ms",
      value: 2,
      labels: { operation: "commitSyncPage" },
    });
    const points = syncMetricDeltas(before, metrics.snapshot());
    assert.deepEqual(
      points.map((point) => [point.name, point.value, point.labels.operation]),
      [
        ["database_transaction_ms", 9, "commit_sync_page"],
        ["writer_wait_ms", 2, "commitSyncPage"],
      ],
    );
  });

  it("replaces a connector timing snapshot instead of adding it again", () => {
    clearConnectorTiming();
    try {
      noteConnectorTiming("feishu", [
        { series: "slot_wait", lane: "history", count: 2, sum_ms: 30, max_ms: 20, last_ms: 10 },
        { series: "subprocess", lane: "history", count: 2, sum_ms: 80, max_ms: 50, last_ms: 40 },
      ]);
      noteConnectorTiming("feishu", [
        { series: "slot_wait", lane: "history", count: 3, sum_ms: 34, max_ms: 20, last_ms: 4 },
        { series: "subprocess", lane: "live", count: 1, sum_ms: 9, max_ms: 9, last_ms: 9 },
      ]);
      noteConnectorTiming("dsh", [
        { series: "slot_wait", lane: "live", count: 1, sum_ms: 5, max_ms: 5, last_ms: 5 },
        { series: "nope", count: 1, sum_ms: 1, max_ms: 1, last_ms: 1 },
      ]);
      const rows = connectorTimingAggregates("2026-12-05T00:00:00.000Z");
      assert.deepEqual(
        rows.map((row) => [row.name, row.labels.source, row.labels.lane, row.count, row.max]),
        [
          ["connector_slot_wait_ms", "dsh", "live", 1, 5],
          ["connector_slot_wait_ms", "feishu", "history", 3, 20],
          ["connector_subprocess_ms", "feishu", "live", 1, 9],
        ],
      );
      assert.equal(rows[1].sum, 34);
      const observation = engineObservation([
        { name: "connection_wait_ms", labels: { connection: "interactive-0", operation: "heartbeat" }, count: 1, sum: 2, max: 2, last: 2, recorded_at: "t" },
        { name: "connection_wait_ms", labels: { connection: "background", operation: "listEvents" }, count: 4, sum: 40, max: 15, last: 15, recorded_at: "t" },
        { name: "exec_ms", labels: { connection: "background", operation: "openContextRead" }, count: 1, sum: 40, max: 40, last: 40, recorded_at: "t" },
        { name: "wal_blocked_by_reader", labels: { lane: "background", operation: "openContextRead" }, count: 1, sum: 7, max: 7, last: 7, recorded_at: "t" },
        { name: "exec_ms", labels: { operation: "idle" }, count: 1, sum: 0, max: 0, last: 0, recorded_at: "t" },
      ]);
      assert.deepEqual(observation.connector_timing, [
        { source: "dsh", slot_wait_max_ms: 5, subprocess_max_ms: 0 },
        { source: "feishu", slot_wait_max_ms: 20, subprocess_max_ms: 9 },
      ]);
      assert.deepEqual(observation.connection_wait, {
        max_ms: 15,
        connection: "background",
        operation: "listEvents",
      });
      assert.equal(observation.exec.operation, "openContextRead");
      assert.equal(observation.wal_blocked.lane, "background");
      noteConnectorTiming("feishu", []);
      assert.deepEqual(
        connectorTimingAggregates().map((row) => row.labels.source),
        ["dsh"],
      );
    } finally {
      clearConnectorTiming();
    }
  });
});
