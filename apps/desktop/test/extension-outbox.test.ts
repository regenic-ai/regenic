import assert from "node:assert/strict";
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
});
