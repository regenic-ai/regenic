import { join } from "node:path";
import {
  evidence, isolatedEnvironment, pnpm, provenance, removeRoot, repo,
  requireRuntime, run, temporaryRoot,
} from "./lib.mjs";

requireRuntime();
const lane = process.argv[2];
if (!["pr", "host", "soak", "desktop", "bench"].includes(lane)) {
  throw new Error("Usage: node scripts/testing/run.mjs pr|host|soak|desktop|bench");
}
const root = temporaryRoot(lane);
const env = isolatedEnvironment(root);
if (process.env.REGENIC_TEST_OUTPUT) env.REGENIC_TEST_OUTPUT = process.env.REGENIC_TEST_OUTPUT;
const metadata = { ...provenance(), lane, status: "failed" };
const command = (args, options = {}) => run(pnpm, args, { env, ...options });
const host = () => run(process.execPath, ["--test",
  "test/host-executor-integration.test.cjs",
  "test/connector-installation-lifecycle.test.cjs",
  "test/local-executor-cancellation.test.cjs",
  "test/personal-reply-recovery.test.cjs",
], { cwd: join(repo, "apps/api"), env });
try {
  if (lane === "pr") {
    run(process.execPath, ["scripts/connectors/check-official-market-index.mjs"], { env });
    command(["release:verify"]);
    command(["test:tooling"]);
    command(["check:boundaries"]);
    command(["build"]);
    command(["typecheck"]);
    // The full sequential workspace suite can exceed the default 20 minutes on
    // Node 22 CI runners. Keep a bounded timeout within the 40-minute job.
    command(["test"], { timeout: 30 * 60_000 });
    command(["test:consumer"]);
  } else if (lane === "desktop") {
    command(["--filter", "@regenic/api...", "build"]);
    command(["--filter", "@regenic/desktop", "test"]);
    command(["--filter", "@regenic/desktop", "build"]);
    run(pnpm, ["--filter", "@regenic/desktop", "test:semantic:electron"], { env });
    command(["--filter", "@regenic/desktop", "test:database-settings:electron"]);
  } else if (lane === "bench") {
    env.REGENIC_BENCH_PROFILE = process.env.REGENIC_BENCH_PROFILE ?? "ci";
    if (process.env.REGENIC_BENCH_PACKAGE) {
      env.REGENIC_BENCH_PACKAGE = process.env.REGENIC_BENCH_PACKAGE;
    }
    if (process.env.REGENIC_BENCH_SAMPLES) env.REGENIC_BENCH_SAMPLES = process.env.REGENIC_BENCH_SAMPLES;
    if (process.env.REGENIC_BENCH_WARMUP) env.REGENIC_BENCH_WARMUP = process.env.REGENIC_BENCH_WARMUP;
    env.REGENIC_SOURCE_SHA = metadata.source_sha;
    run(process.execPath, ["scripts/testing/bench.mjs"], { env });
    metadata.profile = env.REGENIC_BENCH_PROFILE;
  } else {
    command(["--filter", "@regenic/api...", "build"]);
    const iterations = lane === "soak" ? Number(process.env.REGENIC_SOAK_ITERATIONS ?? 10) : 1;
    if (!Number.isInteger(iterations) || iterations < 1 || iterations > 100) {
      throw new Error("REGENIC_SOAK_ITERATIONS must be an integer from 1 to 100");
    }
    for (let iteration = 0; iteration < iterations; iteration++) host();
    metadata.iterations = iterations;
  }
  metadata.status = "passed";
} finally {
  removeRoot(root);
  evidence(`lane-${lane}`, metadata);
}
