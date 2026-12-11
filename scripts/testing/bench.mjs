import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { evidence, pnpm, provenance, repo, run } from "./lib.mjs";

const BASELINE_KINDS = new Set(["latency", "throughput", "ratio"]);

const require = createRequire(import.meta.url);

export function discoverManifests(packagesDir = join(repo, "packages")) {
  return readdirSync(packagesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(packagesDir, entry.name, "bench.manifest.json"))
    .filter((file) => existsSync(file))
    .sort();
}

export function loadKit() {
  const kit = join(repo, "packages/bench-kit/dist/index.js");
  if (!existsSync(kit)) {
    throw new Error("Build @regenic/bench-kit before running benchmarks");
  }
  return require(kit);
}

export function measurementArgs(script) {
  const marker = "&& node ";
  const index = script.lastIndexOf(marker);
  const command = index === -1 ? script : script.slice(index + marker.length);
  const trimmed = command.trim();
  if (index === -1 && !trimmed.startsWith("node ")) {
    throw new Error(`Benchmark script must run node: ${script}`);
  }
  const args = (index === -1 ? trimmed.slice("node ".length) : trimmed).trim().split(/\s+/);
  if (args.length === 0 || args.some((arg) => !arg)) {
    throw new Error(`Benchmark script must run node: ${script}`);
  }
  return args;
}

export function nightlySampleArgs(profile, bench, env = process.env) {
  if (profile !== "nightly") return [];
  const samples = env.REGENIC_BENCH_SAMPLES
    ?? String(bench.samples ?? (bench.confirm === 2 ? 8 : 10));
  const warmup = env.REGENIC_BENCH_WARMUP ?? String(bench.warmup ?? 2);
  return ["--samples", samples, "--warmup", warmup];
}

export function shouldRerun(entry, comparison) {
  return entry?.confirm === 2
    && comparison
    && comparison.ok === false
    && (comparison.regressions?.length ?? 0) > 0;
}

export function compareBenchFile(kit, manifestPath, entry, report, options = {}) {
  if (!entry.track?.length) {
    return { ok: true, skipped: "no tracked stats" };
  }
  const relative = entry.track.filter((stat) => BASELINE_KINDS.has(stat.kind));
  const intrinsic = entry.track.filter((stat) => !BASELINE_KINDS.has(stat.kind));
  let baseline;
  let baselineProblem;
  if (relative.length > 0) {
    if (!entry.baseline) {
      baselineProblem = "no baseline";
    } else {
      const baselinePath = resolve(dirname(manifestPath), entry.baseline);
      if (!existsSync(baselinePath)) {
        baselineProblem = "baseline file missing";
      } else {
        baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
      }
    }
  }
  const tracked = [
    ...(baseline ? relative : []),
    ...intrinsic,
  ];
  const comparison = tracked.length > 0
    ? kit.compareTracked(report, baseline ?? {}, tracked, entry.tolerance ?? 0.2)
    : { ok: true, regressions: [] };
  if (baselineProblem && options.requireBaseline === true) {
    return {
      ok: false,
      mismatch: baselineProblem === "no baseline" ? "baseline required" : baselineProblem,
      regressions: comparison.regressions ?? [],
    };
  }
  if (baselineProblem && intrinsic.length === 0) {
    return { ok: true, skipped: baselineProblem };
  }
  return comparison;
}

async function main() {
  const profile = process.env.REGENIC_BENCH_PROFILE ?? "ci";
  if (profile !== "ci" && profile !== "nightly") {
    throw new Error("REGENIC_BENCH_PROFILE must be ci or nightly");
  }
  const selected = process.env.REGENIC_BENCH_PACKAGE;
  if (selected && !selected.startsWith("@regenic/")) {
    throw new Error("REGENIC_BENCH_PACKAGE must be a @regenic package");
  }
  const filter = selected ? `${selected}...` : "./packages/*-perf...";
  run(pnpm, ["--filter", filter, "build"], { env: process.env });
  const outputDir = resolve(process.env.REGENIC_TEST_OUTPUT ?? join(repo, "coverage/test-evidence"));
  mkdirSync(outputDir, { recursive: true });
  const kit = loadKit();
  const requireBaseline = profile === "nightly";
  const results = [];
  let failed = false;
  let selectedSeen = false;
  for (const manifestPath of discoverManifests()) {
    const manifest = kit.parseBenchManifest(JSON.parse(readFileSync(manifestPath, "utf8")));
    if (selected && manifest.package !== selected) continue;
    selectedSeen = true;
    const packageDir = dirname(manifestPath);
    const packageJson = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
    for (const bench of manifest.benches) {
      const script = packageJson.scripts?.[bench.script];
      const output = join(outputDir, `bench-${bench.id}.json`);
      try {
        if (typeof script !== "string") {
          throw new Error(`Missing script ${bench.script}`);
        }
        const runBench = () => {
          run(process.execPath, [
            ...measurementArgs(script),
            "--output", output,
            "--profile", profile,
            ...nightlySampleArgs(profile, bench),
          ], { cwd: packageDir, env: process.env });
          return JSON.parse(readFileSync(output, "utf8"));
        };
        let report = runBench();
        let comparison = compareBenchFile(kit, manifestPath, bench, report, { requireBaseline });
        let attempts = 1;
        if (shouldRerun(bench, comparison)) {
          report = runBench();
          comparison = compareBenchFile(kit, manifestPath, bench, report, { requireBaseline });
          attempts = 2;
        }
        const dispersion = kit.latencyDispersion(report);
        results.push({
          id: bench.id,
          package: manifest.package,
          status: comparison.ok ? "passed" : "failed",
          gated: !comparison.skipped,
          attempts,
          noisy: dispersion.noisy,
          max_cv: dispersion.max_cv,
          max_mad_ms: dispersion.max_mad_ms,
          skipped: comparison.skipped,
          mismatch: comparison.mismatch,
          regressions: comparison.regressions ?? [],
        });
        if (!comparison.ok) {
          failed = true;
          console.error(`${bench.id} failed${comparison.mismatch ? `: ${comparison.mismatch}` : ""}`);
        }
      } catch (error) {
        results.push({
          id: bench.id,
          package: manifest.package,
          status: "failed",
          gated: true,
          error: error instanceof Error ? error.message : String(error),
        });
        failed = true;
      }
    }
  }
  if (selected && !selectedSeen) {
    throw new Error(`No benchmarks for ${selected}`);
  }
  const baselineRequired = results.filter((row) =>
    row.mismatch === "baseline required" || row.mismatch === "baseline file missing"
  ).length;
  const measurementFailures = results.filter((row) =>
    row.status === "failed" && (
      row.error
      || (row.regressions?.length ?? 0) > 0
      || (row.mismatch !== "baseline required" && row.mismatch !== "baseline file missing")
    )
  ).length;
  evidence("lane-bench-summary", {
    ...provenance(),
    profile,
    package: selected,
    baseline_required: baselineRequired,
    measurement_failures: measurementFailures,
    results,
    status: failed ? "failed" : "passed",
  });
  if (failed) {
    throw new Error("Benchmark lane failed");
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
