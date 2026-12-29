import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildShellStatus } from "../src/renderer/src/shell-status.ts";
import type { PersonalEngineView } from "../src/renderer/src/types.ts";

function engine(lag: number): PersonalEngineView {
  return {
    kernel: "running",
    org_id: "org",
    database_path: null,
    inbox_count: 0,
    inbox_hidden_count: 0,
    installations: [],
    catalog: [],
    executor_installations: [],
    executor_catalog: [],
    pressure: {
      level: "ok",
      interactive_ready: true,
      throttle_history: false,
      throttle_media: false,
      event_loop_lag_ms: lag,
    },
  };
}

describe("shell status", () => {
  it("keeps event-loop diagnostics in technical details", () => {
    const quiet = buildShellStatus(engine(12), null, "running", []);
    const row = quiet.meta.find((item) => item.value === "12 ms");
    assert.equal(row?.tone, undefined);
    const stalled = buildShellStatus(engine(500), null, "running", []);
    const stalledRow = stalled.meta.find((item) => item.value === "500 ms");
    assert.equal(stalledRow?.tone, "risk");
  });

  it("puts connector timing and database peaks in the details", () => {
    const view = engine(12);
    view.installations = [{
      id: "install",
      connector_type: "feishu-chat",
      status: "enabled",
      label: "Feishu",
      detail: null,
      syncable: true,
      can_reply: true,
      can_create: false,
      channel: "feishu",
      channel_label: "Feishu",
      last_attempt: null,
    }];
    view.observation = {
      connector_timing: [{ source: "feishu", slot_wait_max_ms: 8, subprocess_max_ms: 20 }],
      connection_wait: { max_ms: 15, connection: "background", operation: "listEvents" },
      exec: { max_ms: 40, connection: "background", operation: "openContextRead" },
      wal_blocked: { max_ms: 7, lane: "background", operation: "openContextRead" },
    };
    const status = buildShellStatus(view, null, "running", []);
    assert.equal(status.rows.some((row) => row.label === "Feishu"), false);
    assert.equal(
      status.meta.find((row) => row.label === "Feishu")?.value,
      "wait 8 ms · subprocess 20 ms",
    );
    assert.equal(
      status.meta.find((row) => row.label === "Connection wait")?.value,
      "background · listEvents · 15 ms",
    );
    assert.equal(
      status.meta.find((row) => row.label === "Read time")?.value,
      "background · openContextRead · 40 ms",
    );
    assert.equal(
      status.meta.find((row) => row.label === "Checkpoint held")?.value,
      "background · openContextRead · 7 ms",
    );
  });

  it("warns when the kernel has paused automations for disk space", () => {
    const view = engine(12);
    view.workspace = { automations: "paused" };
    const status = buildShellStatus(view, null, "running", []);
    assert.equal(status.tone, "warn");
    assert.equal(
      status.hints.includes(
        "Disk space is low, so automations are paused. They resume once space is freed.",
      ),
      true,
    );
  });
});
