import { existsSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type { ContextLexicalIndex } from "@regenic/domain";
import type { SqliteContextLexicalIndexOptions } from "./sqlite-context-lexical-index";

interface WorkerError {
  message: string;
  name: string;
}

interface WorkerResponse {
  id?: number;
  type?: string;
  ok?: boolean;
  result?: unknown;
  error?: WorkerError;
}

/**
 * One lexical file, one worker, one connection.
 * Ranked search stages tables on that connection, so reads stay with the writer.
 * Calls return to the API thread; the database work does not.
 */
export interface SqliteContextLexicalIndex extends ContextLexicalIndex {}

export class SqliteContextLexicalIndex {
  private readonly worker: Worker;
  private readonly opened: Promise<void>;
  private readonly pending = new Map<number, {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
  }>();
  private nextId = 1;
  private failed: Error | undefined;
  private closing: Promise<void> | undefined;

  constructor(path: string, options?: SqliteContextLexicalIndexOptions) {
    this.worker = new Worker(workerPath(), {
      workerData: { path, options },
    });
    this.worker.on("message", (message: WorkerResponse) => {
      if (!message || typeof message.id !== "number") {
        return;
      }
      const pending = this.pending.get(message.id);
      if (!pending) {
        return;
      }
      this.pending.delete(message.id);
      if (message.ok) {
        pending.resolve(message.result);
        return;
      }
      pending.reject(revive(message.error));
    });
    this.worker.on("error", (error) => {
      this.failAll(error);
    });
    this.worker.on("exit", (code) => {
      if (this.pending.size === 0) {
        return;
      }
      this.failAll(new Error(`Lexical index worker exited (${code})`));
    });
    this.opened = waitForReady(this.worker).catch((error: Error) => {
      this.failed = error;
      throw error;
    });
  }

  ready(): Promise<void> {
    return this.opened;
  }

  close(): Promise<void> {
    if (this.closing) {
      return this.closing;
    }
    const finish = () => {
      void this.worker.terminate();
    };
    if (this.failed) {
      finish();
      this.closing = Promise.resolve();
      return this.closing;
    }
    this.closing = this.invoke("close").then(() => undefined, () => undefined).finally(finish);
    return this.closing;
  }

  invoke(method: string, args: unknown[] = []): Promise<unknown> {
    return this.opened.then(() => new Promise((resolve, reject) => {
      if (this.failed) {
        reject(this.failed);
        return;
      }
      const id = this.nextId;
      this.nextId += 1;
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, method, args });
    }));
  }

  private failAll(error: Error): void {
    this.failed = error;
    for (const pending of this.pending.values()) {
      pending.reject(error);
    }
    this.pending.clear();
  }
}

function workerPath(): string {
  const path = join(__dirname, "sqlite-lexical-worker.js");
  if (!existsSync(path)) {
    throw new Error("Lexical index worker is not built");
  }
  return path;
}

function waitForReady(worker: Worker): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      worker.off("message", onMessage);
      worker.off("error", onError);
      worker.off("exit", onExit);
      settle();
    };
    const onMessage = (message: WorkerResponse) => {
      if (message?.type === "ready") {
        finish(() => resolve());
        return;
      }
      if (message?.type === "fatal") {
        finish(() => reject(revive(message.error)));
      }
    };
    const onError = (error: Error) => finish(() => reject(error));
    const onExit = (code: number) => {
      finish(() => reject(new Error(`Lexical index worker exited before ready (${code})`)));
    };
    worker.on("message", onMessage);
    worker.on("error", onError);
    worker.on("exit", onExit);
  });
}

function revive(error: WorkerError | undefined): Error {
  return new Error(error?.message?.trim() || "Lexical index worker failed");
}

const clientMethods = [
  "getStatus",
  "replaceOrganization",
  "upsertDocuments",
  "matchAuthorized",
  "matchRanked",
  "prepareRanked",
  "ensureGeneration",
  "rebuildCursor",
  "noteRebuildCursor",
  "needsTextRebuild",
  "clearOrganization",
] as const;

for (const method of clientMethods) {
  Object.defineProperty(SqliteContextLexicalIndex.prototype, method, {
    value(this: SqliteContextLexicalIndex, ...args: unknown[]) {
      return this.invoke(method, args);
    },
  });
}
