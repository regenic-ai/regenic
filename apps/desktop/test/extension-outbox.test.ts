import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { rememberOutgoing } from "../src/main/extension-outbox.ts";

describe("extension outbox", () => {
  it("keeps messages on disk when the app request never arrives", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-outbox-"));
    rememberOutgoing(dataDir, [
      { client_id: "a", text: "第一条" },
      { client_id: "b", text: "第二条" },
    ]);
    const lines = (await readFile(join(dataDir, "outgoing.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { client_id: string; text: string });
    assert.deepEqual(lines, [
      { client_id: "a", text: "第一条" },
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
});
