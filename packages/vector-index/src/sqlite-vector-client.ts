import { existsSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import {
  ContextVectorUnavailableError,
  EmbeddingGenerationNotReadyError,
  type ContextVectorGenerationStore,
  type ContextVectorIndex,
  type EmbeddingJobStore,
} from "@regenic/domain";

interface WorkerError {
  message: string;
  name: string;
  reason?: string;
  code?: string;
}

interface SqlTrace {
  prepare: string[];
  exec: string[];
}

interface WorkerResponse {
  id?: number;
  type?: string;
  ok?: boolean;
  result?: unknown;
  error?: WorkerError;
  trace?: SqlTrace;
}

const OPEN_FAILURE_NAMES = new Set(["SqliteError", "VectorIndexSchemaError"]);
const OPEN_FAILURE_CODES = new Set(["EACCES", "EPERM", "ENOSPC", "EROFS", "ENOENT"]);

/**
 * One vector file, one worker, one connection.
 * sqlite-vec state and the staged knn tables belong to that connection,
 * so search stays on it instead of opening a second reader.
 * The API thread only waits for the reply.
 */
export interface SqliteContextVectorIndex extends ContextVectorIndex, ContextVectorGenerationStore, EmbeddingJobStore {
  setVisualEnabled(orgId: string, enabled: boolean): Promise<void>;
  ready(): Promise<void>;
}

export class SqliteContextVectorIndex {
  private readonly worker: Worker;
  private readonly opened: Promise<void>;
  private readonly pending = new Map<number, {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
  }>();
  private nextId = 1;
  private failed: Error | undefined;
  private closing: Promise<void> | undefined;
  private lastTrace: SqlTrace = { prepare: [], exec: [] };

  constructor(path: string, options?: { traceSql?: boolean }) {
    this.worker = new Worker(workerPath(), {
      workerData: { path, options, traceSql: options?.traceSql === true },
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
        if (message.trace) this.lastTrace = message.trace;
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
      this.failAll(new Error(`Vector index worker exited (${code})`));
    });
    this.opened = waitForReady(this.worker).catch((error: Error) => {
      this.failed = error;
      throw error;
    });
  }

  ready(): Promise<void> {
    return this.opened;
  }

  /** Statements prepared by the last call. Empty unless the index was opened with traceSql. */
  sqlTrace(): SqlTrace {
    return this.lastTrace;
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

export function isVectorIndexOpenFailure(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const record = error as { name?: unknown; code?: unknown };
  return OPEN_FAILURE_NAMES.has(String(record.name))
    || OPEN_FAILURE_CODES.has(String(record.code));
}

function workerPath(): string {
  const path = join(__dirname, "sqlite-vector-worker.js");
  if (!existsSync(path)) {
    throw new Error("Vector index worker is not built");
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
      finish(() => reject(new Error(`Vector index worker exited before ready (${code})`)));
    };
    worker.on("message", onMessage);
    worker.on("error", onError);
    worker.on("exit", onExit);
  });
}

function revive(error: WorkerError | undefined): Error {
  if (error?.name === "ContextVectorUnavailableError"
    && (error.reason === "unbuilt" || error.reason === "corrupt" || error.reason === "unavailable")) {
    return new ContextVectorUnavailableError(error.reason);
  }
  if (error?.name === "EmbeddingGenerationNotReadyError"
    && (error.reason === "authority_changed" || error.reason === "backfill_incomplete")) {
    return new EmbeddingGenerationNotReadyError(error.reason);
  }
  const revived = new Error(error?.message?.trim() || "Vector index worker failed");
  if (error?.name) {
    revived.name = error.name;
  }
  if (error?.code) {
    (revived as Error & { code?: string }).code = error.code;
  }
  return revived;
}

const clientMethods = [
  "setVisualEnabled",
  "registerGeneration",
  "listGenerations",
  "activeGeneration",
  "activateGeneration",
  "removeGeneration",
  "reconcile",
  "reconcileChanged",
  "claim",
  "renew",
  "loadStagedChunks",
  "stageChunk",
  "noteSlowLane",
  "yieldJob",
  "complete",
  "publish",
  "fail",
  "listJobs",
  "summarizeJobs",
  "retryQuarantined",
  "retryFailed",
  "matchAuthorized",
  "matchAuthorizedText",
  "clearOrganization",
  "matchRanked",
  "prepareRanked",
] as const;

for (const method of clientMethods) {
  Object.defineProperty(SqliteContextVectorIndex.prototype, method, {
    value(this: SqliteContextVectorIndex, ...args: unknown[]) {
      return this.invoke(method, args);
    },
  });
}
