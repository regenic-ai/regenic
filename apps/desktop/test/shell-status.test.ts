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
  it("shows event-loop lag and marks a stalled loop", () => {
    const quiet = buildShellStatus(engine(12), null, "running", []);
    const row = quiet.rows.find((item) => item.value === "12 ms");
    assert.equal(row?.tone, undefined);
    const stalled = buildShellStatus(engine(500), null, "running", []);
    const stalledRow = stalled.rows.find((item) => item.value === "500 ms");
    assert.equal(stalledRow?.tone, "risk");
  });
});