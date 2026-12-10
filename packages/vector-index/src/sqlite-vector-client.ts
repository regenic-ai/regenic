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
 * One vector file. The writer owns migrations and embedding publish.
 * Search reads the last committed index on a second worker, so a publish
 * transaction does not sit in front of a query. The API thread only waits
 * for the reply.
 */
const READ_METHODS = new Set([
  "activeGeneration",
  "listGenerations",
  "matchRanked",
]);

export interface SqliteContextVectorIndex extends ContextVectorIndex, ContextVectorGenerationStore, EmbeddingJobStore {
  setVisualEnabled(orgId: string, enabled: boolean): Promise<void>;
  ready(): Promise<void>;
}

export class SqliteContextVectorIndex {
  private readonly worker: Worker;
  private reader: Worker | undefined;
  private readonly opened: Promise<void>;
  private readonly pending = new Map<number, {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    reader: boolean;
  }>();
  private nextId = 1;
  private failed: Error | undefined;
  private readerFailed = false;
  private closing: Promise<void> | undefined;
  private lastTrace: SqlTrace = { prepare: [], exec: [] };

  constructor(path: string, options?: { traceSql?: boolean }) {
    this.worker = new Worker(workerPath(), {
      workerData: { path, options, traceSql: options?.traceSql === true },
    });
    this.bind(this.worker, false);
    this.opened = waitForReady(this.worker).then(() => this.openReader(path, options)).catch((error: Error) => {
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
      if (this.reader) void this.reader.terminate();
    };
    if (this.failed) {
      finish();
      this.closing = Promise.resolve();
      return this.closing;
    }
    this.closing = this.opened.then(() => Promise.all([
      this.post(this.worker, "close", [], false).then(() => undefined, () => undefined),
      this.reader && !this.readerFailed
        ? this.post(this.reader, "close", [], true).then(() => undefined, () => undefined)
        : Promise.resolve(),
    ]), () => undefined).then(() => undefined).finally(finish);
    return this.closing;
  }

  invoke(method: string, args: unknown[] = []): Promise<unknown> {
    return this.opened.then(() => {
      if (this.failed) return Promise.reject(this.failed);
      if (READ_METHODS.has(method) && this.reader && !this.readerFailed) {
        return this.post(this.reader, method, args, true).catch((error: Error) => {
          if (error?.name === "VectorIndexWriteRequiredError" || this.readerFailed) {
            return this.post(this.worker, method, args, false);
          }
          throw error;
        });
      }
      return this.post(this.worker, method, args, false);
    });
  }

  private async openReader(path: string, options?: { traceSql?: boolean }): Promise<void> {
    let reader: Worker | undefined;
    try {
      reader = new Worker(workerPath(), {
        workerData: {
          path,
          options,
          readonly: true,
          traceSql: options?.traceSql === true,
        },
      });
      this.bind(reader, true);
      await waitForReady(reader);
      this.reader = reader;
    } catch (error) {
      this.readerFailed = true;
      if (reader) void reader.terminate();
      const detail = error instanceof Error ? error.message : String(error);
      process.emitWarning(
        `Vector search reader failed to open; search will share the writer: ${detail}`,
        { code: "REGENIC_VECTOR_READER_UNAVAILABLE" },
      );
    }
  }

  private bind(worker: Worker, reader: boolean): void {
    worker.on("message", (message: WorkerResponse) => {
      if (!message || typeof message.id !== "number") return;
      const pending = this.pending.get(message.id);
      if (!pending || pending.reader !== reader) return;
      this.pending.delete(message.id);
      if (message.ok) {
        if (message.trace) this.lastTrace = message.trace;
        pending.resolve(message.result);
        return;
      }
      pending.reject(revive(message.error));
    });
    worker.on("error", (error) => {
      if (reader) this.failReader(error);
      else this.failAll(error);
    });
    worker.on("exit", (code) => {
      if (reader) {
        this.failReader(new Error(`Vector index reader exited (${code})`));
        return;
      }
      if ([...this.pending.values()].some((pending) => !pending.reader)) {
        this.failAll(new Error(`Vector index worker exited (${code})`));
      }
    });
  }

  private post(worker: Worker, method: string, args: unknown[], reader: boolean): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (!reader && this.failed) {
        reject(this.failed);
        return;
      }
      if (reader && this.readerFailed) {
        reject(new Error("Vector index reader is unavailable"));
        return;
      }
      const id = this.nextId;
      this.nextId += 1;
      this.pending.set(id, { resolve, reject, reader });
      try {
        worker.postMessage({ id, method, args });
      } catch (error) {
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private failAll(error: Error): void {
    this.failed = error;
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }

  private failReader(error: Error): void {
    this.readerFailed = true;
    for (const [id, pending] of this.pending) {
      if (!pending.reader) continue;
      pending.reject(error);
      this.pending.delete(id);
    }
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
