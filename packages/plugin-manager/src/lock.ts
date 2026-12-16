import { createHash } from "node:crypto";
import { unlink } from "node:fs/promises";
import { createConnection, createServer, type Server } from "node:net";
import { join } from "node:path";

export class LockHeldError extends Error {
  constructor(readonly lockName: string, readonly holder: string) {
    super(`${lockName} is held by ${holder}`);
    this.name = "LockHeldError";
  }
}

export interface HeldLock {
  holder: string;
  release(): Promise<void>;
  /** Process died without an unlock call. The socket file is left behind. */
  drop(): Promise<void>;
}

/**
 * A listening socket is the lock. The kernel exits and the socket stops
 * accepting; a leftover socket file fails to connect and is removed.
 * This does not use process ids, so a recycled pid cannot look alive.
 */
export async function acquireLock(name: string, holder: string): Promise<HeldLock> {
  const file = socketPath(name);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const server = createServer((socket) => {
        socket.end(`${holder}\n`);
      });
      await listen(server, file);
      server.unref();
      return {
        holder,
        async release() {
          await new Promise<void>((resolve) => server.close(() => resolve()));
        },
        async drop() {
          await new Promise<void>((resolve) => server.close(() => resolve()));
        },
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EADDRINUSE") {
        throw error;
      }
      const probe = await probeLock(file);
      if (probe.holder !== null) throw new LockHeldError(name, probe.holder);
      if (probe.stale && process.platform !== "win32") await reclaimSocket(name, file);
    }
  }
  throw new LockHeldError(name, "unknown");
}

export async function readLockHolder(name: string): Promise<string | null> {
  return (await probeLock(socketPath(name))).holder;
}

export function lockKey(directory: string, kind: "kernel" | "commit" | "apply"): string {
  const digest = createHash("sha256").update(directory).digest("hex").slice(0, 24);
  return `regenic-${kind}-${digest}`;
}

function socketPath(name: string): string {
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\${name}`;
  }
  return join("/tmp", `${name}.sock`);
}

function listen(server: Server, file: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const fail = (error: Error) => {
      server.close();
      reject(error);
    };
    server.once("error", fail);
    server.listen(file, () => {
      server.off("error", fail);
      resolve();
    });
  });
}

async function reclaimSocket(name: string, file: string): Promise<void> {
  // SQLite uses an OS-backed file lock. A crashed reclaimer releases it automatically.
  const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
  const guard = new DatabaseSync(`${file}.reclaim.sqlite`);
  try {
    try {
      guard.exec("BEGIN IMMEDIATE");
    } catch (error) {
      if ((error as { errcode?: number }).errcode !== 5) throw error;
      throw new LockHeldError(name, "socket recovery");
    }

    // The socket may have changed since the initial probe.
    const probe = await probeLock(file);
    if (probe.holder !== null) throw new LockHeldError(name, probe.holder);
    if (probe.stale) await unlink(file);
  } finally {
    guard.close();
  }
}

type LockProbe =
  | { holder: string; stale: false }
  | { holder: null; stale: boolean };

function probeLock(file: string): Promise<LockProbe> {
  return new Promise((resolve) => {
    const socket = createConnection(file);
    let data = "";
    let connected = false;
    const timer = setTimeout(() => {
      socket.destroy();
      resolve({ holder: "unknown", stale: false });
    }, 300);
    socket.once("connect", () => {
      connected = true;
    });
    socket.on("data", (chunk) => {
      data += chunk.toString();
    });
    socket.once("end", () => {
      clearTimeout(timer);
      resolve({ holder: data.trim() || "unknown", stale: false });
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (!connected && error.code === "ECONNREFUSED") {
        resolve({ holder: null, stale: true });
      } else if (!connected && error.code === "ENOENT") {
        resolve({ holder: null, stale: false });
      } else {
        resolve({ holder: "unknown", stale: false });
      }
    });
  });
}
