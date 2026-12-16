import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

/**
 * Durable queue beside the app database.
 * One JSON object per line: {"client_id":"...","text":"..."}. The call returns after fsync.
 * The app reads the same file. The lock records the holder's pid and is removed only when that process is gone.
 */
const FILE_NAME = "outgoing.jsonl";
const LOCK_NAME = "outgoing.lock";
const ALIVE_WAITS = 20;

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
  withOutgoingLock(dataDir, () => {
    const fd = openSync(join(dataDir, FILE_NAME), "a");
    try {
      for (const item of items) writeSync(fd, `${JSON.stringify({ client_id: item.client_id, text: item.text })}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  });
}

function withOutgoingLock(dataDir: string, work: () => void): void {
  mkdirSync(dataDir, { recursive: true });
  let missingOwner = 0;
  for (let attempt = 0; attempt < ALIVE_WAITS; attempt += 1) {
    if (acquireOutgoing(dataDir)) {
      try {
        work();
        return;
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
