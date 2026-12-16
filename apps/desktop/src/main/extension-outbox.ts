import { closeSync, fsyncSync, mkdirSync, openSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";

/**
 * Durable queue beside the app database.
 * One JSON object per line: {"client_id":"...","text":"..."}. The call returns after fsync.
 * The app reads the same file and drops lines it has stored.
 */
const FILE_NAME = "outgoing.jsonl";
const LOCK_NAME = "outgoing.lock";

export interface OutgoingEntry {
  client_id: string;
  text: string;
}

export function rememberOutgoing(dataDir: string, entries: OutgoingEntry[]): void {
  const items = entries.flatMap((item) => {
    const clientId = item.client_id.trim();
    const text = item.text.trim();
    return clientId && text ? [{ client_id: clientId, text }] : [];
  });
  if (items.length === 0) return;
  mkdirSync(dataDir, { recursive: true });
  const lock = join(dataDir, LOCK_NAME);
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      mkdirSync(lock);
      try {
        append(dataDir, items);
        return;
      } finally {
        rmSync(lock, { recursive: true, force: true });
      }
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? error.code : "";
      if (code !== "EEXIST") throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  rmSync(lock, { recursive: true, force: true });
  mkdirSync(lock);
  try {
    append(dataDir, items);
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

function append(dataDir: string, items: OutgoingEntry[]): void {
  const fd = openSync(join(dataDir, FILE_NAME), "a");
  try {
    for (const item of items) writeSync(fd, `${JSON.stringify({ client_id: item.client_id, text: item.text })}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
