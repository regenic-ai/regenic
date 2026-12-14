import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { ExclusiveQueue, replaceJsonFile } from "../src/plugin-market.service.ts";

describe("plugin manifest writes", () => {
  it("keeps both updates when two writers change the same manifest", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "regenic-manifest-"));
    const file = path.join(dir, "regenic-plugins.json");
    const queue = new ExclusiveQueue();
    await replaceJsonFile(file, { plugins: {}, directories: [] });
    await Promise.all([
      queue.run(async () => {
        const current = JSON.parse(await readFile(file, "utf8")) as { plugins: Record<string, string>; directories: string[] };
        await new Promise((resolve) => setTimeout(resolve, 20));
        current.plugins.insights = "0.1.3";
        await replaceJsonFile(file, current);
      }),
      queue.run(async () => {
        const current = JSON.parse(await readFile(file, "utf8")) as { plugins: Record<string, string>; directories: string[] };
        current.directories.push("/plugins/extra");
        await replaceJsonFile(file, current);
      }),
    ]);
    const saved = JSON.parse(await readFile(file, "utf8")) as { plugins: Record<string, string>; directories: string[] };
    assert.equal(saved.plugins.insights, "0.1.3");
    assert.deepEqual(saved.directories, ["/plugins/extra"]);
    await rm(dir, { recursive: true, force: true });
  });
});
