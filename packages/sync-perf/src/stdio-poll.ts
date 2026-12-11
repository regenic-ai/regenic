import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface, type Interface } from "node:readline";
import { join } from "node:path";
import type { ConnectorCursor, PollResult } from "@regenic/domain";

const FIXTURE = join(__dirname, "../fixtures/poll-rpc.cjs");

export interface StdioPollClient {
  poll(cursor: ConnectorCursor | null): Promise<PollResult>;
  close(): Promise<void>;
}

export function startStdioPollClient(options: {
  recordsPerPage: number;
  pagesPerStream: number;
}): StdioPollClient {
  const child: ChildProcessWithoutNullStreams = spawn(process.execPath, [FIXTURE], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      REGENIC_BENCH_RECORDS: String(options.recordsPerPage),
      REGENIC_BENCH_PAGES: String(options.pagesPerStream),
    },
  });
  const reader: Interface = createInterface({ input: child.stdout });
  const pending = new Map<number, {
    resolve: (value: PollResult) => void;
    reject: (error: Error) => void;
  }>();
  let nextId = 1;
  let closed = false;

  reader.on("line", (line) => {
    const raw = line.trim();
    if (!raw) return;
    let message: { id?: number; result?: PollResult; error?: { message?: string } };
    try {
      message = JSON.parse(raw) as typeof message;
    } catch {
      return;
    }
    const waiter = typeof message.id === "number" ? pending.get(message.id) : undefined;
    if (!waiter) return;
    pending.delete(message.id as number);
    if (message.error) {
      waiter.reject(new Error(message.error.message ?? "stdio poll failed"));
      return;
    }
    waiter.resolve(message.result as PollResult);
  });
  child.on("exit", (code) => {
    if (closed) return;
    const error = new Error(`stdio poll child exited (${code ?? "null"})`);
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  });

  return {
    poll(cursor) {
      if (closed) {
        return Promise.reject(new Error("stdio poll client is closed"));
      }
      const id = nextId;
      nextId += 1;
      return new Promise<PollResult>((resolve, reject) => {
        pending.set(id, { resolve, reject });
        child.stdin.write(`${JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "poll",
          params: { cursor },
        })}\n`);
      });
    },
    async close() {
      if (closed) return;
      closed = true;
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: nextId, method: "shutdown" })}\n`);
      reader.close();
      child.kill();
      pending.clear();
    },
  };
}
