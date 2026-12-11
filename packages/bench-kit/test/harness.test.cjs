const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { mkdtemp, readFile, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const {
  benchProfile,
  benchReport,
  compareTracked,
  latencyDispersion,
  integerList,
  integerOption,
  measureSamples,
  memoryClock,
  parseBenchManifest,
  parseFlagArgs,
  valueAtPath,
  writeBenchReport,
} = require("../dist");

describe("measureSamples", () => {
  it("warms up then records the requested samples", async () => {
    let calls = 0;
    const measured = await measureSamples(() => {
      calls += 1;
      return calls;
    }, { warmup: 2, samples: 3 });
    assert.equal(calls, 5);
    assert.equal(measured.last, 5);
    assert.equal(measured.latency.samples, 3);
  });

  it("awaits async work and rejects invalid counts", async () => {
    const measured = await measureSamples(async () => "ok", { warmup: 1, samples: 1 });
    assert.equal(measured.last, "ok");
    await assert.rejects(
      () => measureSamples(() => 1, { warmup: 0, samples: 1 }),
      /at least 1/,
    );
  });
});

describe("memoryClock", () => {
  it("advances without reading the system clock", () => {
    const clock = memoryClock(Date.parse("2026-09-21T00:00:00.000Z"));
    assert.equal(clock.nowIso(), "2026-09-21T00:00:00.000Z");
    clock.advance(1_500);
    assert.equal(clock.nowMs(), Date.parse("2026-09-21T00:00:01.500Z"));
  });
});

describe("cli", () => {
  it("parses flag pairs and integer lists", () => {
    const values = parseFlagArgs(["--", "--events", "10,20", "--samples", "3"]);
    assert.deepEqual(integerList(values.events, [1]), [10, 20]);
    assert.equal(integerOption(values, "samples", 1), 3);
    assert.equal(integerOption(values, "warmup", 2), 2);
    assert.equal(integerOption({ "throttle-every": "0" }, "throttle-every", 1, 0), 0);
  });

  it("rejects missing flag values and invalid integers", () => {
    assert.throws(() => parseFlagArgs(["--events"]), /Missing value/);
    assert.throws(() => parseFlagArgs(["10"]), /Unexpected argument/);
    assert.throws(() => integerOption({ samples: "1.5" }, "samples", 1), /Invalid --samples/);
    assert.throws(() => integerList("0", [1]), /Invalid integer list/);
  });

  it("defaults the profile to ci", () => {
    const previous = process.env.REGENIC_BENCH_PROFILE;
    delete process.env.REGENIC_BENCH_PROFILE;
    try {
      assert.equal(benchProfile({}), "ci");
      assert.equal(benchProfile({ profile: "nightly" }), "nightly");
      assert.throws(() => benchProfile({ profile: "manual" }), /ci or nightly/);
    } finally {
      if (previous === undefined) delete process.env.REGENIC_BENCH_PROFILE;
      else process.env.REGENIC_BENCH_PROFILE = previous;
    }
  });
});

describe("report comparison", () => {
  it("flags latency growth beyond tolerance and throughput drops", () => {
    const current = benchReport({
      benchmark: "demo",
      workload: { n: 2 },
      measurements: { plan: { p95_ms: 12 }, rate: 80 },
      limitations: [],
    });
    const baseline = {
      measurements: { plan: { p95_ms: 10 }, rate: 100 },
    };
    const result = compareTracked(current, baseline, [
      { path: "measurements.plan.p95_ms", kind: "latency" },
      { path: "measurements.rate", kind: "throughput" },
    ], 0.1);
    assert.equal(result.ok, false);
    assert.deepEqual(result.regressions.map((row) => row.path), [
      "measurements.plan.p95_ms",
      "measurements.rate",
    ]);
    assert.equal(valueAtPath(current, "measurements.plan.p95_ms"), 12);
  });

  it("accepts changes inside tolerance", () => {
    const result = compareTracked(
      { measurements: { p95_ms: 11 } },
      { measurements: { p95_ms: 10 } },
      [{ path: "measurements.p95_ms", kind: "latency" }],
      0.2,
    );
    assert.equal(result.ok, true);
    assert.deepEqual(result.regressions, []);
  });

  it("treats a missing tracked number as a regression", () => {
    const result = compareTracked(
      { measurements: {} },
      { measurements: { p95_ms: 10 } },
      [{ path: "measurements.p95_ms", kind: "latency" }],
      0.2,
    );
    assert.equal(result.ok, false);
    assert.equal(result.regressions[0].path, "measurements.p95_ms");
    assert.ok(Number.isNaN(result.regressions[0].ratio));
  });

  it("rejects a negative tolerance", () => {
    assert.throws(
      () => compareTracked({ a: 1 }, { a: 1 }, [{ path: "a", kind: "latency" }], -0.1),
      /non-negative/,
    );
  });

  it("gates exact, max, and ratio without treating a ratio as throughput", () => {
    const failed = compareTracked(
      { measurements: { cursor: 1, growth: 5, ratio: 3 } },
      { measurements: { ratio: 2 } },
      [
        { path: "measurements.cursor", kind: "exact", limit: 0 },
        { path: "measurements.growth", kind: "max", limit: 4 },
        { path: "measurements.ratio", kind: "ratio" },
      ],
      0.2,
    );
    assert.equal(failed.ok, false);
    assert.deepEqual(failed.regressions.map((row) => row.kind), ["exact", "max", "ratio"]);
    const passed = compareTracked(
      { measurements: { cursor: 0, growth: 4, settled: 2 } },
      {},
      [
        { path: "measurements.cursor", kind: "exact", limit: 0 },
        { path: "measurements.growth", kind: "max", limit: 4 },
        { path: "measurements.settled", kind: "min", limit: 1 },
      ],
      0.2,
    );
    assert.equal(passed.ok, true);
  });

  it("checks adjacent curve slope and ignores a single point", () => {
    const flat = compareTracked({
      measurements: { points: [{ streams: 10, plan: { p50_ms: 2 } }] },
    }, {}, [{
      path: "measurements.points", kind: "curve", latency: "plan.p50_ms", size: "streams", limit: 2,
    }], 0.2);
    assert.equal(flat.ok, true);
    const steep = compareTracked({
      measurements: {
        points: [
          { streams: 10, plan: { p50_ms: 2 } },
          { streams: 20, plan: { p50_ms: 20 } },
        ],
      },
    }, {}, [{
      path: "measurements.points", kind: "curve", latency: "plan.p50_ms", size: "streams", limit: 2,
    }], 0.2);
    assert.equal(steep.ok, false);
    assert.equal(steep.regressions[0].kind, "curve");
  });

  it("refuses a baseline from another workload, platform, or node major", () => {
    const current = {
      benchmark: "sync-planner",
      workload: { streams: [1000], profile: "nightly" },
      environment: { platform: "linux", arch: "x64", node: "v24.12.0" },
      measurements: { plan_p50_growth: 2 },
    };
    const sameMajor = compareTracked(current, {
      ...current,
      environment: { ...current.environment, node: "v24.1.0" },
    }, [{ path: "measurements.plan_p50_growth", kind: "latency" }], 0.2);
    assert.equal(sameMajor.ok, true);
    const otherWorkload = compareTracked(current, {
      ...current,
      workload: { streams: [1000], profile: "ci" },
    }, [{ path: "measurements.plan_p50_growth", kind: "latency" }], 0.2);
    assert.equal(otherWorkload.ok, false);
    assert.equal(otherWorkload.mismatch, "workload");
    assert.deepEqual(otherWorkload.regressions, []);
  });
});

describe("writeBenchReport", () => {
  it("writes the envelope to a file", async () => {
    const directory = await mkdtemp(join(tmpdir(), "regenic-bench-kit-"));
    const path = join(directory, "report.json");
    try {
      writeBenchReport(benchReport({
        benchmark: "demo",
        workload: { n: 1 },
        measurements: { p50_ms: 2 },
        limitations: ["control"],
      }), path);
      const saved = JSON.parse(await readFile(path, "utf8"));
      assert.equal(saved.schema_version, "1.0");
      assert.equal(saved.benchmark, "demo");
      assert.equal(saved.measurements.p50_ms, 2);
      assert.deepEqual(saved.limitations, ["control"]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("parseBenchManifest", () => {
  it("accepts a valid manifest", () => {
    const manifest = parseBenchManifest({
      package: "@regenic/sync-perf",
      benches: [{
        id: "sync-planner",
        script: "bench:planner",
        tolerance: 0.2,
        baseline: "baselines/sync-planner.json",
        track: [{ path: "measurements.plan.p95_ms", kind: "latency" }],
      }],
    });
    assert.equal(manifest.package, "@regenic/sync-perf");
    assert.equal(manifest.benches[0].id, "sync-planner");
  });

  it("rejects a production package name that is not scoped", () => {
    assert.throws(() => parseBenchManifest({ package: "sync-perf", benches: [{ id: "a", script: "b" }] }), /@regenic/);
  });

  it("records dispersion and marks a scattered series noisy", () => {
    const quiet = latencyDispersion({
      measurements: { plan: { samples: 4, mean_ms: 10, mad_ms: 0.2, cv: 0.1, p50_ms: 10 } },
    });
    assert.equal(quiet.noisy, false);
    const noisy = latencyDispersion({
      measurements: { plan: { samples: 4, mean_ms: 10, mad_ms: 4, cv: 0.8, p50_ms: 10 } },
    });
    assert.equal(noisy.noisy, true);
    assert.equal(noisy.max_cv, 0.8);
    assert.equal(noisy.max_mad_ms, 4);
  });

  it("rejects empty benches and invalid track kinds", () => {
    assert.throws(
      () => parseBenchManifest({ package: "@regenic/sync-perf", benches: [] }),
      /at least one bench/,
    );
    assert.throws(
      () => parseBenchManifest({
        package: "@regenic/sync-perf",
        benches: [{ id: "a", script: "bench:a", track: [{ path: "x", kind: "rss" }] }],
      }),
      /kind must be/,
    );
  });
});
