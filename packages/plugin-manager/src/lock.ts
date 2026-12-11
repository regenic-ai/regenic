import { createHash } from "node:crypto";
import { unlink } from "node:fs/promises";
import { createConnection, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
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
          await unlink(file).catch(() => undefined);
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
      const current = await readHolder(file);
      if (current) {
        throw new LockHeldError(name, current);
      }
      await unlink(file).catch(() => undefined);
    }
  }
  throw new LockHeldError(name, "unknown");
}

export async function readLockHolder(name: string): Promise<string | null> {
  return readHolder(socketPath(name));
}

export function lockKey(directory: string, kind: "kernel" | "commit"): string {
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

function readHolder(file: string): Promise<string | null> {
  return new Promise((resolve) => {
    const socket = createConnection(file);
    let data = "";
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(null);
    }, 300);
    socket.on("data", (chunk) => {
      data += chunk.toString();
    });
    socket.on("end", () => {
      clearTimeout(timer);
      resolve(data.trim() || "unknown");
    });
    socket.on("error", () => {
      clearTimeout(timer);
      resolve(null);
    });
  });
}
