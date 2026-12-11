import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import {
  compareBenchFile,
  discoverManifests,
  measurementArgs,
  nightlySampleArgs,
  shouldRerun,
} from "../bench.mjs";

test("discovers one manifest per performance package without a central registry", () => {
  const files = discoverManifests();
  const packages = files.map((file) => basename(dirname(file))).sort();
  assert.deepEqual(packages, [
    "automation-perf",
    "plugin-perf",
    "search-perf",
    "sync-perf",
  ]);
});

test("skips comparison when a baseline is absent or the file is missing", () => {
  const kit = {};
  assert.equal(
    compareBenchFile(kit, "unused.json", { id: "a", script: "bench:a", track: [] }, {}).skipped,
    "no tracked stats",
  );
  assert.equal(
    compareBenchFile(kit, "unused.json", {
      id: "a",
      script: "bench:a",
      track: [{ path: "measurements.p50_ms", kind: "latency" }],
    }, {}).skipped,
    "no baseline",
  );
  assert.equal(
    compareBenchFile(kit, join(tmpdir(), "missing-manifest.json"), {
      id: "a",
      script: "bench:a",
      baseline: "baselines/gone.json",
      track: [{ path: "measurements.p50_ms", kind: "latency" }],
    }, {}).skipped,
    "baseline file missing",
  );
});

test("uses fewer nightly samples for benches that confirm a second run", () => {
  const env = {};
  assert.deepEqual(nightlySampleArgs("ci", { confirm: 2 }, env), []);
  assert.deepEqual(nightlySampleArgs("nightly", {}, env), ["--samples", "10", "--warmup", "2"]);
  assert.deepEqual(
    nightlySampleArgs("nightly", { confirm: 2, samples: 8 }, env),
    ["--samples", "8", "--warmup", "2"],
  );
  assert.equal(shouldRerun({ confirm: 2 }, { ok: false, regressions: [{ path: "curve" }] }), true);
  assert.equal(shouldRerun({ confirm: 2 }, { ok: false, mismatch: "baseline required", regressions: [] }), false);
  assert.equal(shouldRerun({}, { ok: false, regressions: [{ path: "curve" }] }), false);
});

test("extracts the node entry from a package bench script", () => {
  assert.deepEqual(
    measurementArgs("pnpm --filter @regenic/sync-perf... build && node bench/planner.bench.cjs"),
    ["bench/planner.bench.cjs"],
  );
  assert.throws(() => measurementArgs("pnpm run build"), /must run node/);
});

test("nightly requires a baseline for latency tracks and still scores intrinsic gates", () => {
  const calls = [];
  const kit = {
    compareTracked(...args) {
      calls.push(args[2]);
      return { ok: true, regressions: [] };
    },
  };
  const entry = {
    id: "sync-recovery",
    script: "bench:recovery",
    track: [
      { path: "measurements.reclaim_p50_growth", kind: "latency" },
      { path: "measurements.cursor_advances_without_settle", kind: "exact", limit: 0 },
    ],
  };
  const required = compareBenchFile(kit, "unused.json", entry, { measurements: {} }, {
    requireBaseline: true,
  });
  assert.equal(required.ok, false);
  assert.equal(required.mismatch, "baseline required");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], [entry.track[1]]);
  const ci = compareBenchFile(kit, "unused.json", entry, { measurements: {} });
  assert.equal(ci.ok, true);
  assert.equal(ci.skipped, undefined);
});

test("passes the stored baseline into compareTracked", async () => {
  const seen = [];
  const kit = {
    compareTracked(...args) {
      seen.push(args);
      return { ok: false, regressions: [{ path: args[2][0].path }] };
    },
  };
  const directory = await mkdtemp(join(tmpdir(), "regenic-bench-compare-"));
  const manifestPath = join(directory, "bench.manifest.json");
  try {
    await writeFile(join(directory, "baseline.json"), JSON.stringify({ measurements: { p50_ms: 10 } }));
    const report = { measurements: { p50_ms: 13 } };
    const result = compareBenchFile(kit, manifestPath, {
      id: "demo",
      script: "bench:demo",
      baseline: "baseline.json",
      tolerance: 0.1,
      track: [{ path: "measurements.p50_ms", kind: "latency" }],
    }, report);
    assert.equal(result.ok, false);
    assert.equal(seen.length, 1);
    assert.equal(seen[0][0], report);
    assert.deepEqual(seen[0][1], { measurements: { p50_ms: 10 } });
    assert.equal(seen[0][3], 0.1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
