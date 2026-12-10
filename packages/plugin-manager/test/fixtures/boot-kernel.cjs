// Boot fixture: the kernel's plugin boot sequence (protectBoot) in its own process.
//   node boot-kernel.cjs <pluginDir> <dataRoot> <databasePath>
// FIXTURE_MIGRATE=slow|crash   how `up` behaves
// FIXTURE_STUCK_MS             watchdog threshold
// FIXTURE_EXIT_AFTER_READY=1   exit right after boot without a stop signal
const { writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { PluginSystem, protectBoot } = require("../../dist/index.js");

const [pluginDir, dataRoot, databasePath] = process.argv.slice(2);
const say = (line) => process.stdout.write(`${line}\n`);

const system = new PluginSystem({
  pluginDir,
  dataRoot,
  databasePath,
  stableMs: Number(process.env.FIXTURE_STABLE_MS ?? 60_000),
  async load(id, directory) {
    say(`LOADING ${id}`);
    const exported = require(directory);
    if (exported && typeof exported.then === "function") {
      await exported;
    }
  },
  async migrate(id, _from, to, dataDir) {
    say(`MIGRATING ${id}`);
    writeFileSync(join(dataDir, "value.txt"), process.env.FIXTURE_MIGRATE === "crash" ? "half" : `v${to}`);
    if (process.env.FIXTURE_MIGRATE === "crash") {
      process.kill(process.pid, "SIGKILL");
    }
    if (process.env.FIXTURE_MIGRATE === "slow") {
      await new Promise((resolve) => setTimeout(resolve, 30_000));
    }
  },
});

protectBoot(system, {
  stuckMs: Number(process.env.FIXTURE_STUCK_MS ?? 30_000),
  beatMs: 100,
}).then(() => {
  say("READY");
  if (process.env.FIXTURE_EXIT_AFTER_READY === "1") {
    process.exit(0);
  }
  process.once("SIGTERM", () => {
    void system.requestStop("ready").finally(() => process.exit(0));
  });
  setInterval(() => undefined, 1_000);
}, (error) => {
  say(`FAILED ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
