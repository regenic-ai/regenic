import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { rememberOutgoing } from "../src/main/extension-outbox.ts";

describe("extension outbox", () => {
  it("keeps messages on disk when the app request never arrives", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-outbox-"));
    rememberOutgoing(dataDir, [
      { client_id: "a", text: "第一条", conversation_id: "c-first", executor_id: "dsh", schedule_ref: "daily" },
      { client_id: "b", text: "第二条" },
    ]);
    const lines = (await readFile(join(dataDir, "outgoing.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { client_id: string; text: string });
    assert.deepEqual(lines, [
      { client_id: "a", text: "第一条", conversation_id: "c-first", executor_id: "dsh", schedule_ref: "daily" },
      { client_id: "b", text: "第二条" },
    ]);
  });

  it("does not remove a queue lock held by a live process", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-outbox-lock-"));
    rememberOutgoing(dataDir, [{ client_id: "keep", text: "还在" }]);
    const lock = join(dataDir, "outgoing.lock");
    mkdirSync(lock);
    writeFileSync(join(lock, "owner"), `${process.pid}\n`);
    assert.throws(
      () => rememberOutgoing(dataDir, [{ client_id: "new", text: "新的" }]),
      /队列正在被写入/,
    );
    assert.equal(existsSync(lock), true);
    assert.equal(readFileSync(join(dataDir, "outgoing.jsonl"), "utf8").includes("新的"), false);
  });

  it("does not take a queue lock before its owner pid is published", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-outbox-lock-"));
    const hold = join(dataDir, "hold");
    const source = new URL("../src/main/extension-outbox.ts", import.meta.url).href;
    const child = spawn(process.execPath, [
      "--experimental-strip-types",
      "--input-type=module",
      "-e",
      `
        import { rememberOutgoing } from ${JSON.stringify(source)};
        import { existsSync, writeFileSync } from "node:fs";
        rememberOutgoing(process.env.DATA_DIR, [{ client_id: "hold", text: "持有" }], () => {
          writeFileSync(process.env.HOLD, "1");
          while (existsSync(process.env.HOLD)) {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
          }
        });
      `,
    ], {
      env: { ...process.env, DATA_DIR: dataDir, HOLD: hold },
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    try {
      for (let i = 0; i < 100 && !existsSync(hold); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(existsSync(hold), true, stderr);
      assert.equal(readFileSync(join(dataDir, "outgoing.lock", "owner"), "utf8").trim(), "");
      assert.throws(
        () => rememberOutgoing(dataDir, [{ client_id: "new", text: "新的" }]),
        /队列正在被写入/,
      );
      assert.equal(existsSync(join(dataDir, "outgoing.lock")), true);
      assert.equal(readFileSync(join(dataDir, "outgoing.lock", "owner"), "utf8").trim(), "");
      const queued = existsSync(join(dataDir, "outgoing.jsonl"))
        ? readFileSync(join(dataDir, "outgoing.jsonl"), "utf8")
        : "";
      assert.equal(queued.includes("新的"), false);
    } finally {
      if (existsSync(hold)) rmSync(hold);
    }
    const exit = await new Promise((resolve) => child.once("exit", resolve));
    assert.equal(exit, 0, stderr);
    const saved = await readFile(join(dataDir, "outgoing.jsonl"), "utf8");
    assert.match(saved, /持有/);
    assert.equal(saved.includes("新的"), false);
  });
});
