const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { mkdtemp, mkdir, readFile, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { describe, it } = require("node:test");
const { PluginSystem } = require("../dist/index.js");

const { writeJson } = require("../dist/json-file.js");

it("publishes overlapping boot writes in call order", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "regenic-boot-write-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "boot.json");
  const writes = Array.from({ length: 16 }, (_, sequence) =>
    writeJson(file, { phase: "loading", sequence }),
  );
  writes.push(writeJson(file, { phase: "ready", sequence: 16 }));
  await Promise.all(writes);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { phase: "ready", sequence: 16 });
});

const FIXTURE = join(__dirname, "fixtures", "boot-kernel.cjs");

const CODE = {
  ok: "module.exports = {};\n",
  hang: "if (process.env.FIXTURE_HANG === '1') { for (;;) {} }\nmodule.exports = {};\n",
  crash: (name) =>
    `if ((process.env.FIXTURE_CRASH || '').split(',').includes(${JSON.stringify(name)})) process.kill(process.pid, 'SIGKILL');\nmodule.exports = {};\n`,
  slow: "module.exports = process.env.FIXTURE_SLOW === '1' ? new Promise((resolve) => setTimeout(resolve, 20000)) : {};\n",
};

async function tree(root, name, version, regenic = {}, code = CODE.ok) {
  const dir = join(root, "src", `${name.replace("/", "__")}-${version}`);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "package.json"), JSON.stringify({
    name,
    version,
    main: "index.js",
    regenic: { manifest_version: 2, kind: "connector", data_version: 1, rollback: "safe", ...regenic },
  }));
  await writeFile(join(dir, "index.js"), code);
  return dir;
}

async function workspace() {
  const root = await mkdtemp(join(tmpdir(), "regenic-boot-"));
  const ctx = {
    root,
    pluginDir: join(root, "plugins"),
    dataRoot: join(root, "data"),
    databasePath: join(root, "versions.sqlite"),
  };
  await mkdir(ctx.pluginDir);
  await mkdir(ctx.dataRoot);
  return ctx;
}

function system(ctx, options = {}) {
  return new PluginSystem({
    pluginDir: ctx.pluginDir,
    dataRoot: ctx.dataRoot,
    databasePath: ctx.databasePath,
    ...options,
  });
}

/** Installs and runs once to a stable, cleanly stopped kernel. */
async function baseline(ctx, install) {
  const sys = system(ctx);
  await install(sys);
  await sys.start();
  await sys.noteStable();
  await sys.requestStop("ready");
  sys.close();
}

async function offline(ctx, action) {
  const sys = system(ctx);
  try {
    return await action(sys);
  } finally {
    sys.close();
  }
}

function launch(ctx, env = {}) {
  const child = spawn(process.execPath, ["--experimental-sqlite", "--no-warnings", FIXTURE, ctx.pluginDir, ctx.dataRoot, ctx.databasePath], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  const listeners = new Set();
  child.stdout.on("data", (chunk) => {
    out += chunk;
    for (const listener of listeners) listener();
  });
  child.stderr.on("data", (chunk) => { err += chunk; });
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  return {
    child,
    exited,
    output: () => out,
    waitFor(text, timeoutMs = 15_000) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          listeners.delete(check);
          reject(new Error(`timed out waiting for ${text}\nstdout:\n${out}\nstderr:\n${err}`));
        }, timeoutMs);
        const check = () => {
          if (out.includes(text)) {
            clearTimeout(timer);
            listeners.delete(check);
            resolve();
          }
        };
        listeners.add(check);
        void exited.then(() => {
          if (!out.includes(text)) {
            clearTimeout(timer);
            listeners.delete(check);
            reject(new Error(`exited before ${text}\nstdout:\n${out}\nstderr:\n${err}`));
          }
        });
        check();
      });
    },
  };
}

async function runReady(ctx, env = {}) {
  const kernel = launch(ctx, env);
  await kernel.waitFor("READY");
  return kernel;
}

async function stop(kernel) {
  kernel.child.kill("SIGTERM");
  return kernel.exited;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const json = async (file) => JSON.parse(await readFile(file, "utf8"));
const bootOf = (ctx) => json(join(ctx.pluginDir, "boot.json"));
const listOf = (ctx) => offline(ctx, (sys) => sys.list());
const currentOf = async (ctx, id) => (await json(join(ctx.pluginDir, id.replace("/", "__"), "current.json"))).version;
const dataFile = (ctx, id) => join(ctx.dataRoot, id.replace("/", "__"), "value.txt");

async function seedData(ctx, id, value) {
  await mkdir(join(ctx.dataRoot, id.replace("/", "__")), { recursive: true });
  await writeFile(dataFile(ctx, id), value);
}

describe("plugin boot protection", () => {
  it("M1-6.03 启动夹具在稳定期前退出，再次启动", async () => {
    const ctx = await workspace();
    await baseline(ctx, async (sys) => {
      await sys.installFromDirectory(await tree(ctx.root, "@acme/a", "1.0.0"), "copy");
      await sys.installFromDirectory(await tree(ctx.root, "@acme/b", "1.0.0"), "copy");
    });
    await offline(ctx, async (sys) => {
      await sys.installFromDirectory(await tree(ctx.root, "@acme/a", "1.1.0"), "copy");
      await sys.installFromDirectory(await tree(ctx.root, "@acme/b", "1.1.0"), "copy");
    });
    const first = launch(ctx, { FIXTURE_EXIT_AFTER_READY: "1" });
    await first.waitFor("READY");
    await first.exited;
    assert.equal((await bootOf(ctx)).attempt_open, true);
    const second = await runReady(ctx);
    await stop(second);
    const listed = await listOf(ctx);
    for (const id of ["@acme/a", "@acme/b"]) {
      assert.equal(listed[id].version, "1.0.0");
      assert.equal(listed[id].pending, undefined);
      assert.equal(await currentOf(ctx, id), "1.0.0");
    }
  });

  it("M1-6.04 boot.json 有未清除的记录且这是第 2 次尝试", async () => {
    const ctx = await workspace();
    const sys = system(ctx);
    await sys.installFromDirectory(await tree(ctx.root, "@acme/a", "1.0.0"), "copy");
    await sys.installFromDirectory(await tree(ctx.root, "@acme/b", "1.0.0"), "copy");
    await sys.start();
    await sys.noteStable();
    await sys.abandon();
    await sys.installFromDirectory(await tree(ctx.root, "@acme/a", "1.1.0"), "copy");
    await sys.installFromDirectory(await tree(ctx.root, "@acme/b", "1.1.0"), "copy");
    await sys.start();
    await sys.abandon();
    assert.equal((await bootOf(ctx)).attempt_open, true);
    await sys.start();
    const listed = await sys.list();
    assert.equal(listed["@acme/a"].version, "1.0.0");
    assert.equal(listed["@acme/b"].version, "1.0.0");
    assert.equal(listed["@acme/a"].pending, undefined);
    assert.equal(listed["@acme/b"].pending, undefined);
    sys.close();
  });

  it("M1-6.08 应用插件更新生效后，进程在稳定期内退出", async () => {
    const ctx = await workspace();
    const sys = system(ctx);
    await sys.installFromDirectory(await tree(ctx.root, "@acme/app", "1.0.0", { kind: "app" }), "copy");
    await sys.start();
    await sys.noteStable();
    await sys.installFromDirectory(await tree(ctx.root, "@acme/app", "1.1.0", { kind: "app" }), "copy");
    const boot = await bootOf(ctx);
    assert.deepEqual(boot.recent, [{ id: "@acme/app", from: "1.0.0", to: "1.1.0" }]);
    await sys.abandon();
    await sys.start();
    const entry = (await sys.list())["@acme/app"];
    assert.equal(entry.version, "1.0.0");
    assert.equal(entry.pending, undefined);
    assert.equal(entry.status, "已退回上一版本");
    sys.close();
  });

  it("M1-6.09 热加载变更稳定 60 秒", async () => {
    const ctx = await workspace();
    const sys = system(ctx);
    await sys.start();
    await sys.installFromDirectory(await tree(ctx.root, "@acme/hot", "1.0.0"), "copy");
    assert.deepEqual((await bootOf(ctx)).recent.map((item) => item.id), ["@acme/hot"]);
    await sys.tick(Date.now() + 59_000);
    assert.equal((await bootOf(ctx)).recent.length, 1);
    await sys.tick(Date.now() + 61_000);
    assert.deepEqual((await bootOf(ctx)).recent, []);
    sys.close();
  });

  it("M1-6.11 〔真实进程〕在 migrated 之后退出，再启动", async () => {
    const ctx = await workspace();
    await baseline(ctx, async (sys) => {
      await sys.installFromDirectory(await tree(ctx.root, "@acme/demo", "1.0.0", { data_version: 1 }), "copy");
    });
    await seedData(ctx, "@acme/demo", "old");
    await offline(ctx, async (sys) => {
      await sys.installFromDirectory(await tree(ctx.root, "@acme/demo", "2.0.0", { data_version: 2 }, CODE.crash("@acme/demo")), "copy");
    });
    const crashed = launch(ctx, { FIXTURE_CRASH: "@acme/demo" });
    assert.equal((await crashed.exited).signal, "SIGKILL");
    assert.equal((await json(join(ctx.pluginDir, "journal", `${encodeURIComponent("@acme/demo")}.json`))).phase, "migrated");
    assert.equal(await readFile(dataFile(ctx, "@acme/demo"), "utf8"), "v2");
    await stop(await runReady(ctx));
    assert.equal(await readFile(dataFile(ctx, "@acme/demo"), "utf8"), "old");
    assert.equal(await currentOf(ctx, "@acme/demo"), "1.0.0");
    assert.equal((await listOf(ctx))["@acme/demo"].version, "1.0.0");
  });

  it("M1-6.12 〔真实进程〕在 loaded 之后退出，再启动", async () => {
    const ctx = await workspace();
    await baseline(ctx, async (sys) => {
      await sys.installFromDirectory(await tree(ctx.root, "@acme/demo", "1.0.0", { data_version: 1 }), "copy");
    });
    await seedData(ctx, "@acme/demo", "old");
    await offline(ctx, async (sys) => {
      await sys.installFromDirectory(await tree(ctx.root, "@acme/demo", "2.0.0", { data_version: 2 }), "copy");
    });
    const first = await runReady(ctx);
    assert.equal((await json(join(ctx.pluginDir, "journal", `${encodeURIComponent("@acme/demo")}.json`))).phase, "loaded");
    first.child.kill("SIGKILL");
    await first.exited;
    const second = await runReady(ctx);
    assert.equal((await bootOf(ctx)).consecutive_failures, 1);
    await stop(second);
    assert.equal(await readFile(dataFile(ctx, "@acme/demo"), "utf8"), "old");
    assert.equal((await listOf(ctx))["@acme/demo"].version, "1.0.0");
  });

  it("M1-6.15 目标版本 rollback: blocked，稳定前崩溃，第 2 次尝试", async () => {
    const ctx = await workspace();
    const loads = [];
    const sys = system(ctx, {
      load(id, directory) { loads.push(`${id}@${directory.split("/").pop()}`); },
      async migrate(id, _from, _to, dataDir) {
        await writeFile(join(dataDir, "value.txt"), "migrated");
      },
    });
    await sys.installFromDirectory(await tree(ctx.root, "@acme/demo", "1.0.0", { data_version: 1 }), "copy");
    await sys.installFromDirectory(await tree(ctx.root, "@acme/ok", "1.0.0"), "copy");
    await sys.start();
    await sys.noteStable();
    await seedData(ctx, "@acme/demo", "old");
    await sys.installFromDirectory(await tree(ctx.root, "@acme/demo", "2.0.0", { data_version: 2, rollback: "blocked" }), "copy");
    await sys.abandon();
    await sys.start();
    await sys.abandon();
    loads.length = 0;
    await sys.start();
    const listed = await sys.list();
    assert.equal(listed["@acme/demo"].enabled, false);
    assert.equal(listed["@acme/demo"].status, "已隔离：新版本启动失败且不可回滚");
    assert.equal(await readFile(dataFile(ctx, "@acme/demo"), "utf8"), "migrated");
    assert.equal(loads.some((item) => item.startsWith("@acme/demo")), false);
    assert.equal(listed["@acme/ok"].enabled, true);
    assert.ok(loads.includes("@acme/ok@1.0.0"));
    sys.close();
  });

  it("M1-6.16 connector-sender 更新后在稳定期内发出一条消息，随后崩溃回退", async () => {
    const ctx = await workspace();
    const endpoint = [];
    const outbound = join(ctx.dataRoot, "@acme__sender", "outbound.json");
    const sys = system(ctx, {
      async load(id) {
        if (id !== "@acme/sender") return;
        const box = await json(outbound);
        for (const message of box.messages) {
          if (message.status === "queued") {
            endpoint.push(message.id);
            message.status = "sent";
          }
        }
        await writeFile(outbound, JSON.stringify(box));
      },
    });
    await mkdir(join(ctx.dataRoot, "@acme__sender"), { recursive: true });
    await writeFile(outbound, JSON.stringify({ messages: [] }));
    await sys.installFromDirectory(await tree(ctx.root, "@acme/sender", "1.0.0", { data_version: 1 }), "copy");
    await sys.start();
    await sys.noteStable();
    await sys.installFromDirectory(await tree(ctx.root, "@acme/sender", "2.0.0", { data_version: 2 }), "copy");
    await sys.abandon();
    await sys.start();
    endpoint.push("m1");
    await writeFile(outbound, JSON.stringify({ messages: [{ id: "m1", status: "sent" }] }));
    await sys.abandon();
    await sys.start();
    assert.equal((await sys.list())["@acme/sender"].version, "1.0.0");
    assert.deepEqual(endpoint, ["m1"]);
    assert.deepEqual((await json(outbound)).messages, [{ id: "m1", status: "sent" }]);
    sys.close();
  });

  it("M1-6.17 快照之后新入队、尚未发出的消息，回退后", async () => {
    const ctx = await workspace();
    const endpoint = [];
    const outbound = join(ctx.dataRoot, "@acme__sender", "outbound.json");
    const sys = system(ctx, {
      async load(id, directory) {
        if (id !== "@acme/sender") return;
        const box = await json(outbound);
        for (const message of box.messages) {
          if (message.status === "queued") {
            endpoint.push(`${message.id}@${directory.split("/").pop()}`);
            message.status = "sent";
          }
        }
        await writeFile(outbound, JSON.stringify(box));
      },
    });
    await mkdir(join(ctx.dataRoot, "@acme__sender"), { recursive: true });
    await writeFile(outbound, JSON.stringify({ messages: [] }));
    await sys.installFromDirectory(await tree(ctx.root, "@acme/sender", "1.0.0", { data_version: 1 }), "copy");
    await sys.start();
    await sys.noteStable();
    await sys.installFromDirectory(await tree(ctx.root, "@acme/sender", "2.0.0", { data_version: 2 }), "copy");
    await sys.abandon();
    await sys.start();
    await writeFile(outbound, JSON.stringify({ messages: [{ id: "m2", status: "queued" }] }));
    await sys.abandon();
    await sys.start();
    assert.deepEqual(endpoint, ["m2@1.0.0"]);
    assert.deepEqual((await json(outbound)).messages, [{ id: "m2", status: "sent" }]);
    sys.close();
  });

  it("M1-6.18 〔真实进程〕连接器更新生效后 20 秒向内核发 SIGTERM，再启动", async () => {
    const ctx = await workspace();
    await baseline(ctx, async (sys) => {
      await sys.installFromDirectory(await tree(ctx.root, "@acme/demo", "1.0.0"), "copy");
    });
    await offline(ctx, async (sys) => {
      await sys.installFromDirectory(await tree(ctx.root, "@acme/demo", "1.1.0"), "copy");
    });
    const first = await runReady(ctx);
    const firstReady = (await bootOf(ctx)).ready_at_ms;
    await sleep(200);
    await stop(first);
    const stopped = await bootOf(ctx);
    assert.deepEqual(stopped.stop, { phase: "ready" });
    assert.equal(stopped.consecutive_failures, 0);
    const second = await runReady(ctx);
    const boot = await bootOf(ctx);
    assert.equal(boot.consecutive_failures, 0);
    assert.ok(boot.ready_at_ms > firstReady);
    await stop(second);
    const entry = (await listOf(ctx))["@acme/demo"];
    assert.equal(entry.pending.to, "1.1.0");
    assert.notEqual(entry.status, "已退回上一版本");
    assert.equal((await json(join(ctx.pluginDir, "journal", `${encodeURIComponent("@acme/demo")}.json`))).phase, "loaded");
  });

  it("M1-6.19 〔真实进程〕同上但发 SIGKILL", async () => {
    const ctx = await workspace();
    await baseline(ctx, async (sys) => {
      await sys.installFromDirectory(await tree(ctx.root, "@acme/demo", "1.0.0"), "copy");
    });
    await offline(ctx, async (sys) => {
      await sys.installFromDirectory(await tree(ctx.root, "@acme/demo", "1.1.0"), "copy");
    });
    const first = await runReady(ctx);
    await sleep(200);
    first.child.kill("SIGKILL");
    await first.exited;
    const second = await runReady(ctx);
    assert.equal((await bootOf(ctx)).consecutive_failures, 1);
    await stop(second);
    const entry = (await listOf(ctx))["@acme/demo"];
    assert.equal(entry.version, "1.0.0");
    assert.equal(entry.pending, undefined);
    assert.equal(entry.status, "已退回上一版本");
  });

  it("M1-6.25 〔真实进程〕启动保护迁移期间收到 SIGTERM，再启动", async () => {
    const ctx = await workspace();
    await baseline(ctx, async (sys) => {
      await sys.installFromDirectory(await tree(ctx.root, "@acme/demo", "1.0.0", { data_version: 1 }), "copy");
    });
    await seedData(ctx, "@acme/demo", "old");
    await offline(ctx, async (sys) => {
      await sys.installFromDirectory(await tree(ctx.root, "@acme/demo", "2.0.0", { data_version: 2 }), "copy");
    });
    const first = launch(ctx, { FIXTURE_MIGRATE: "slow" });
    await first.waitFor("MIGRATING @acme/demo");
    await stop(first);
    assert.equal(await readFile(dataFile(ctx, "@acme/demo"), "utf8"), "old");
    assert.equal((await bootOf(ctx)).consecutive_failures, 0);
    const second = await runReady(ctx);
    assert.match(second.output(), /MIGRATING @acme\/demo/);
    assert.equal((await bootOf(ctx)).consecutive_failures, 0);
    await stop(second);
    assert.equal(await readFile(dataFile(ctx, "@acme/demo"), "utf8"), "v2");
  });

  it("M1-6.29 〔真实进程〕connector-hang 加载时同步卡住超过 30 秒，然后收到 SIGTERM", async () => {
    const ctx = await workspace();
    await baseline(ctx, async (sys) => {
      await sys.installFromDirectory(await tree(ctx.root, "@acme/hang", "1.0.0"), "copy");
      await sys.installFromDirectory(await tree(ctx.root, "@acme/ok", "1.0.0"), "copy");
    });
    await offline(ctx, async (sys) => {
      await sys.installFromDirectory(await tree(ctx.root, "@acme/hang", "1.1.0", {}, CODE.hang), "copy");
    });
    const first = launch(ctx, { FIXTURE_HANG: "1", FIXTURE_STUCK_MS: "300" });
    await first.waitFor("LOADING @acme/hang");
    await sleep(2_500);
    first.child.kill("SIGTERM");
    await sleep(500);
    assert.equal(first.child.exitCode, null);
    first.child.kill("SIGKILL");
    await first.exited;
    assert.equal((await bootOf(ctx)).stuck, "@acme/hang");
    const second = await runReady(ctx);
    assert.equal((await bootOf(ctx)).consecutive_failures, 1);
    await stop(second);
    const listed = await listOf(ctx);
    assert.equal(listed["@acme/hang"].version, "1.0.0");
    assert.equal(listed["@acme/hang"].status, "已退回上一版本");
    assert.equal(listed["@acme/ok"].enabled, true);
    assert.equal(listed["@acme/ok"].status, undefined);
  });

  it("M1-6.30 〔真实进程〕正常启动的加载阶段（没有卡住）收到 SIGTERM，没有待生效变更", async () => {
    const ctx = await workspace();
    await baseline(ctx, async (sys) => {
      await sys.installFromDirectory(await tree(ctx.root, "@acme/slow", "1.0.0", {}, CODE.slow), "copy");
      await sys.installFromDirectory(await tree(ctx.root, "@acme/ok", "1.0.0"), "copy");
      await sys.recordEnvPlugin(await tree(ctx.root, "@acme/env", "1.0.0"));
    });
    const first = launch(ctx, { FIXTURE_SLOW: "1" });
    await first.waitFor("LOADING @acme/slow");
    await stop(first);
    const stopped = await bootOf(ctx);
    assert.deepEqual(stopped.stop, { phase: "loading" });
    assert.equal(stopped.stuck, null);
    const second = await runReady(ctx);
    assert.equal((await bootOf(ctx)).consecutive_failures, 0);
    assert.match(second.output(), /LOADING @acme\/env/);
    await stop(second);
    const listed = await listOf(ctx);
    for (const id of ["@acme/slow", "@acme/ok", "@acme/env"]) {
      assert.equal(listed[id].enabled, true);
    }
  });

  it("M1-6.31 同上，但这一轮有待生效变更", async () => {
    const ctx = await workspace();
    await baseline(ctx, async (sys) => {
      await sys.installFromDirectory(await tree(ctx.root, "@acme/slow", "1.0.0", {}, CODE.slow), "copy");
      await sys.installFromDirectory(await tree(ctx.root, "@acme/ok", "1.0.0"), "copy");
    });
    await offline(ctx, async (sys) => {
      await sys.installFromDirectory(await tree(ctx.root, "@acme/ok", "1.1.0"), "copy");
    });
    const first = launch(ctx, { FIXTURE_SLOW: "1" });
    await first.waitFor("LOADING @acme/slow");
    await stop(first);
    const second = await runReady(ctx);
    assert.equal((await bootOf(ctx)).consecutive_failures, 0);
    await stop(second);
    const entry = (await listOf(ctx))["@acme/ok"];
    assert.equal(entry.pending.to, "1.1.0");
    assert.notEqual(entry.status, "已退回上一版本");
  });

  it("M1-6.33 〔真实进程〕加载某个插件时进程崩溃（加载标记还在）", async () => {
    const ctx = await workspace();
    await baseline(ctx, async (sys) => {
      await sys.installFromDirectory(await tree(ctx.root, "@acme/crash", "1.0.0"), "copy");
      await sys.installFromDirectory(await tree(ctx.root, "@acme/ok", "1.0.0"), "copy");
    });
    await offline(ctx, async (sys) => {
      await sys.installFromDirectory(await tree(ctx.root, "@acme/crash", "1.1.0", {}, CODE.crash("@acme/crash")), "copy");
      await sys.installFromDirectory(await tree(ctx.root, "@acme/ok", "1.1.0"), "copy");
    });
    const crashed = launch(ctx, { FIXTURE_CRASH: "@acme/crash" });
    await crashed.exited;
    assert.equal((await bootOf(ctx)).loading, "@acme/crash");
    await stop(await runReady(ctx));
    const listed = await listOf(ctx);
    assert.equal(listed["@acme/crash"].version, "1.0.0");
    assert.equal(listed["@acme/crash"].status, "已退回上一版本");
    assert.equal(listed["@acme/ok"].enabled, true);
    assert.equal(listed["@acme/ok"].pending.to, "1.1.0");
  });

  it("M1-6.37 能归因的失败连续出现 3 次（每次归到不同插件）", async () => {
    const ctx = await workspace();
    await baseline(ctx, async (sys) => {
      await sys.recordBuiltin("@regenic/builtin");
      for (const name of ["@acme/a", "@acme/b", "@acme/c"]) {
        await sys.installFromDirectory(await tree(ctx.root, name, "1.0.0", {}, CODE.crash(name)), "copy");
      }
    });
    const env = { FIXTURE_CRASH: "@acme/a,@acme/b,@acme/c" };
    await launch(ctx, env).exited;
    await launch(ctx, env).exited;
    let listed = await listOf(ctx);
    assert.equal(listed["@acme/a"].status, "启动时卡住或崩溃，已停用");
    assert.equal(listed["@acme/b"].enabled, true);
    assert.equal(listed["@acme/c"].enabled, true);
    await launch(ctx, env).exited;
    listed = await listOf(ctx);
    assert.equal(listed["@acme/b"].status, "启动时卡住或崩溃，已停用");
    assert.equal(listed["@acme/c"].enabled, true);
    await stop(await runReady(ctx, env));
    listed = await listOf(ctx);
    assert.equal(listed["@acme/c"].status, "安全模式");
    assert.equal(listed["@acme/c"].enabled, false);
    assert.equal(listed["@regenic/builtin"].enabled, true);
  });

  it("M1-6.40 第 2 次失败归到插件 X，X 之外有一个插件停在 loaded 阶段", async () => {
    const ctx = await workspace();
    await baseline(ctx, async (sys) => {
      await sys.installFromDirectory(await tree(ctx.root, "@acme/y", "1.0.0", { data_version: 1 }), "copy");
      await sys.installFromDirectory(await tree(ctx.root, "@acme/x", "1.0.0", {}, CODE.crash("@acme/x")), "copy");
    });
    await seedData(ctx, "@acme/y", "old");
    await offline(ctx, async (sys) => {
      await sys.installFromDirectory(await tree(ctx.root, "@acme/y", "2.0.0", { data_version: 2 }), "copy");
      await sys.installFromDirectory(await tree(ctx.root, "@acme/x", "1.1.0", {}, CODE.crash("@acme/x")), "copy");
    });
    const env = { FIXTURE_CRASH: "@acme/x" };
    await launch(ctx, env).exited;
    await launch(ctx, env).exited;
    assert.equal((await bootOf(ctx)).consecutive_failures, 1);
    assert.equal((await bootOf(ctx)).loading, "@acme/x");
    const third = await runReady(ctx);
    const boot = await bootOf(ctx);
    assert.equal(boot.consecutive_failures, 2);
    assert.ok(boot.ready_at_ms > 0);
    assert.match(third.output(), /LOADING @acme\/y/);
    await stop(third);
    const listed = await listOf(ctx);
    assert.equal(listed["@acme/x"].enabled, false);
    assert.equal(listed["@acme/y"].pending.to, "2.0.0");
    assert.equal(await readFile(dataFile(ctx, "@acme/y"), "utf8"), "v2");
    assert.equal((await json(join(ctx.pluginDir, "journal", `${encodeURIComponent("@acme/y")}.json`))).phase, "loaded");
  });
});
