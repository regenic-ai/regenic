import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

/** One JSON object per line: {"client_id":"...","text":"..."}. A line is durable after fsync. */
const FILE_NAME = "outgoing.jsonl";
const LOCK_NAME = "outgoing.lock";
const ALIVE_WAITS = 20;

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

function withOutgoingLock<T>(dataDir: string, work: () => T): T {
  mkdirSync(dataDir, { recursive: true });
  let missingOwner = 0;
  for (let attempt = 0; attempt < ALIVE_WAITS; attempt += 1) {
    if (acquireOutgoing(dataDir)) {
      try {
        return work();
      } finally {
        rmSync(join(dataDir, LOCK_NAME), { recursive: true, force: true });
      }
    }
    const state = outgoingOwner(dataDir);
    if (state === "dead" || (state === "starting" && missingOwner >= 4)) {
      rmSync(join(dataDir, LOCK_NAME), { recursive: true, force: true });
      missingOwner = 0;
      continue;
    }
    if (state === "starting") missingOwner += 1;
    else missingOwner = 0;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  throw new Error("队列正在被写入");
}

function acquireOutgoing(dataDir: string): boolean {
  const lock = join(dataDir, LOCK_NAME);
  try {
    mkdirSync(lock);
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error;
    return false;
  }
  const fd = openSync(join(lock, "owner"), "w");
  try {
    writeSync(fd, `${process.pid}\n`);
    fsyncSync(fd);
  } catch (error) {
    rmSync(lock, { recursive: true, force: true });
    throw error;
  } finally {
    closeSync(fd);
  }
  return true;
}

/** A live pid keeps the lock. A missing owner file is an acquire still in progress. */
function outgoingOwner(dataDir: string): "alive" | "starting" | "dead" {
  const owner = join(dataDir, LOCK_NAME, "owner");
  if (!existsSync(owner)) return "starting";
  let pid = Number.NaN;
  try {
    pid = Number(readFileSync(owner, "utf8").trim());
  } catch {
    return "starting";
  }
  if (!Number.isInteger(pid) || pid <= 0) return "dead";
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
