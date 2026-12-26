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

/**
 * Durable queue beside the app database.
 * One JSON object per line: {"client_id":"...","text":"..."}. The call returns after fsync.
 * The app reads the same file. The lock records the holder's pid and is removed only when that process is gone.
 * An empty owner file is still being published; it is not treated as a dead holder.
 * The directory is private to the host that created it. Callers do not receive it.
 */
const FILE_NAME = "outgoing.jsonl";
const LOCK_NAME = "outgoing.lock";
const ALIVE_WAITS = 20;
const OWNER_STALE_MS = 5_000;

export interface OutgoingEntry {
  client_id: string;
  text: string;
  conversation_id?: string;
  executor_id?: string;
  schedule_ref?: string;
}

export function rememberOutgoing(
  dataDir: string,
  entries: OutgoingEntry[],
  beforeOwnerWrite?: () => void,
): void {
  const items = entries.flatMap((item) => {
    const clientId = item.client_id.trim();
    const text = item.text.trim();
    return clientId && text ? [{ client_id: clientId, text,
      conversation_id: item.conversation_id,
      executor_id: item.executor_id,
      schedule_ref: item.schedule_ref,
    }] : [];
  });
  if (items.length === 0) return;
  withOutgoingLock(dataDir, () => {
    const fd = openSync(join(dataDir, FILE_NAME), "a");
    try {
      for (const item of items) writeSync(fd, `${JSON.stringify(item)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }, beforeOwnerWrite);
}

function withOutgoingLock(dataDir: string, work: () => void, beforeOwnerWrite?: () => void): void {
  mkdirSync(dataDir, { recursive: true });
  for (let attempt = 0; attempt < ALIVE_WAITS; attempt += 1) {
    if (acquireOutgoing(dataDir, beforeOwnerWrite)) {
      try {
        work();
        return;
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
