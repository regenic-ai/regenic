import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";

/** One JSON object per line: {"client_id":"...","text":"..."}. A line is durable after fsync. */
const FILE_NAME = "outgoing.jsonl";
const LOCK_NAME = "outgoing.lock";

export interface OutgoingMessage {
  clientId: string;
  text: string;
}

/** Append the messages and wait until the file is on disk. */
export function rememberOutgoing(dataDir: string, entries: OutgoingMessage[]): void {
  const items = normalize(entries);
  if (items.length === 0) return;
  withOutgoingLock(dataDir, () => {
    const fd = openSync(outgoingFile(dataDir), "a");
    try {
      for (const item of items) writeSync(fd, `${JSON.stringify({ client_id: item.clientId, text: item.text })}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  });
}

/** Messages still in the journal, in the order they were first saved. */
export function readOutgoing(dataDir: string): OutgoingMessage[] {
  return withOutgoingLock(dataDir, () => readOutgoingUnlocked(dataDir));
}

/** Remove lines whose messages are already in the app database. Keep anything newer. */
export function dropStoredOutgoing(dataDir: string, isStored: (clientId: string) => boolean): void {
  withOutgoingLock(dataDir, () => {
    const keep = readOutgoingUnlocked(dataDir).filter((item) => !isStored(item.clientId));
    const fd = openSync(outgoingFile(dataDir), "w");
    try {
      for (const item of keep) writeSync(fd, `${JSON.stringify({ client_id: item.clientId, text: item.text })}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  });
}

function outgoingFile(dataDir: string): string {
  return join(dataDir, FILE_NAME);
}

function normalize(entries: OutgoingMessage[]): OutgoingMessage[] {
  return entries.flatMap((item) => {
    const clientId = item.clientId.trim();
    const text = item.text.trim();
    return clientId && text ? [{ clientId, text }] : [];
  });
}

function readOutgoingUnlocked(dataDir: string): OutgoingMessage[] {
  let raw = "";
  try {
    raw = readFileSync(outgoingFile(dataDir), "utf8");
  } catch {
    return [];
  }
  const seen = new Set<string>();
  const items: OutgoingMessage[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as { client_id?: unknown; text?: unknown };
      const clientId = typeof parsed.client_id === "string" ? parsed.client_id.trim() : "";
      const text = typeof parsed.text === "string" ? parsed.text.trim() : "";
      if (!clientId || !text || seen.has(clientId)) continue;
      seen.add(clientId);
      items.push({ clientId, text });
    } catch {
      // A torn line is written again by the next save.
    }
  }
  return items;
}

function withOutgoingLock<T>(dataDir: string, work: () => T): T {
  mkdirSync(dataDir, { recursive: true });
  const lock = join(dataDir, LOCK_NAME);
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      mkdirSync(lock);
      try {
        return work();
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
    return work();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}
