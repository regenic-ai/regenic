import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

/** One JSON object per line: {"client_id":"...","text":"..."}. A line is durable after fsync. */
const FILE_NAME = "outgoing.jsonl";
const LOCK_NAME = "outgoing.lock";
const ALIVE_WAITS = 20;
/** An owner file with no pid yet is still being published. Only an old one is reclaimed. */
const OWNER_STALE_MS = 5_000;

export interface OutgoingMessage {
  clientId: string;
  text: string;
}

/**
 * Append the messages and wait until the file is on disk.
 * `beforeOwnerWrite` runs after the owner file exists and before its pid is published.
 */
export function rememberOutgoing(
  dataDir: string,
  entries: OutgoingMessage[],
  beforeOwnerWrite?: () => void,
): void {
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
  }, beforeOwnerWrite);
}

/** Messages still in the journal, in the order they were first saved. */
export function readOutgoing(dataDir: string): OutgoingMessage[] {
  return withOutgoingLock(dataDir, () => readOutgoingUnlocked(dataDir));
}

/**
 * Remove lines whose messages are already in the app database.
 * The replacement is synced, then renamed over the live file.
 * `beforeReplace` runs after that sync and before the rename, so a crash there leaves the live file intact.
 */
export function dropStoredOutgoing(
  dataDir: string,
  isStored: (clientId: string) => boolean,
  beforeReplace?: () => void,
): void {
  withOutgoingLock(dataDir, () => {
    const keep = readOutgoingUnlocked(dataDir).filter((item) => !isStored(item.clientId));
    const lines = keep.map((item) => `${JSON.stringify({ client_id: item.clientId, text: item.text })}\n`).join("");
    const temp = join(dataDir, `${FILE_NAME}.next`);
    const fd = openSync(temp, "w");
    try {
      if (lines) writeSync(fd, lines);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    beforeReplace?.();
    renameSync(temp, outgoingFile(dataDir));
    const dir = openSync(dataDir, "r");
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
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

function withOutgoingLock<T>(dataDir: string, work: () => T, beforeOwnerWrite?: () => void): T {
  mkdirSync(dataDir, { recursive: true });
  for (let attempt = 0; attempt < ALIVE_WAITS; attempt += 1) {
    if (acquireOutgoing(dataDir, beforeOwnerWrite)) {
      try {
        return work();
      } finally {
        rmSync(join(dataDir, LOCK_NAME), { recursive: true, force: true });
      }
    }
    if (outgoingOwner(dataDir) === "dead") {
      rmSync(join(dataDir, LOCK_NAME), { recursive: true, force: true });
      continue;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  throw new Error("队列正在被写入");
}

function acquireOutgoing(dataDir: string, beforeOwnerWrite?: () => void): boolean {
  const lock = join(dataDir, LOCK_NAME);
  try {
    mkdirSync(lock);
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error;
    return false;
  }
  const owner = join(lock, "owner");
  const created = openSync(owner, "w");
  closeSync(created);
  try {
    beforeOwnerWrite?.();
    const next = join(lock, "owner.next");
    const fd = openSync(next, "w");
    try {
      writeSync(fd, `${process.pid}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(next, owner);
    const dir = openSync(lock, "r");
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
  } catch (error) {
    rmSync(lock, { recursive: true, force: true });
    throw error;
  }
  return true;
}

/**
 * A published pid keeps the lock while that process is alive.
 * An empty or missing owner file is not a dead holder: the pid is published by replacing that file.
 */
function outgoingOwner(dataDir: string): "alive" | "starting" | "dead" {
  const lock = join(dataDir, LOCK_NAME);
  const owner = join(lock, "owner");
  let text = "";
  let publishedAt = Number.NaN;
  try {
    publishedAt = statSync(owner).mtimeMs;
    text = readFileSync(owner, "utf8").trim();
  } catch {
    try {
      publishedAt = statSync(lock).mtimeMs;
    } catch {
      return "dead";
    }
    return Date.now() - publishedAt > OWNER_STALE_MS ? "dead" : "starting";
  }
  const pid = Number(text);
  if (!Number.isInteger(pid) || pid <= 0) {
    return Date.now() - publishedAt > OWNER_STALE_MS ? "dead" : "starting";
  }
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (error) {
    return errorCode(error) === "EPERM" ? "alive" : "dead";
  }
}

function errorCode(error: unknown): string {
  return error && typeof error === "object" && "code" in error ? String(error.code) : "";
}
