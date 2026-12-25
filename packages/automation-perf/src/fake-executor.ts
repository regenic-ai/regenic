import { randomUUID } from "node:crypto";
import type {
  ExecutorContext,
  ExecutorRunHandle,
  TaskExecutor,
  WorkRun,
} from "@regenic/domain";

export const BENCH_EXECUTOR_TYPE = "bench";

export interface FakeExecutor extends TaskExecutor {
  started: number;
  cancelled: number;
}

export function stubExecutorContext(signal?: AbortSignal): ExecutorContext {
  return {
    org_id: "automation-perf",
    env: process.env,
    signal,
    async spawnSysout() {
      throw new Error("Bench executor does not spawn a sysout");
    },
    async writeStdin() {
      throw new Error("Bench executor does not write stdin");
    },
    async listPrompts() {
      return [];
    },
    async readTranscript() {
      return null;
    },
  };
}

/** Completes in the start() call. Model time is not included. */
export function immediateExecutor(): FakeExecutor {
  return countableExecutor(async () => ({
    external_run_id: randomUUID(),
    status: "completed",
    result: { summary: "ok", kind: "message" },
  }));
}

/** Completes after a fixed delay. Model time is still not included. */
export function delayedExecutor(delayMs: number): FakeExecutor {
  const wait = Math.max(0, delayMs);
  return countableExecutor(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, wait));
    return {
      external_run_id: randomUUID(),
      status: "completed",
      result: { summary: "ok", kind: "message" },
    };
  });
}

/** Immediate executor whose catalog.source is the pinned connector lookup key. */
export function sourcedImmediateExecutor(source: string): FakeExecutor {
  const executor = immediateExecutor();
  const catalog = executor.catalog;
  executor.catalog = () => ({ ...catalog(), source });
  return executor;
}

/** Stays running until cancel() is called. */
export function runningExecutor(): FakeExecutor {
  return countableExecutor(
    async () => ({
      external_run_id: randomUUID(),
      status: "running",
    }),
    async (run) => ({
      external_run_id: run.external_run_id ?? run.id,
      status: "cancelled",
    }),
  );
}

function countableExecutor(
  start: FakeExecutor["start"],
  cancel?: (run: WorkRun, ctx: ExecutorContext) => Promise<ExecutorRunHandle>,
): FakeExecutor {
  const executor: FakeExecutor = {
    executor_type: BENCH_EXECUTOR_TYPE,
    started: 0,
    cancelled: 0,
    capabilities: () => ({ start: true, resume: true, status: true }),
    catalog: () => ({
      executor_type: BENCH_EXECUTOR_TYPE,
      label: "Bench",
      fields: [],
    }),
    async start(input, ctx) {
      executor.started += 1;
      return start(input, ctx);
    },
    async resume(input) {
      return {
        external_run_id: input.run.external_run_id ?? input.run.id,
        status: "completed",
        result: { summary: "ok", kind: "message" },
      };
    },
    async status(run) {
      return {
        external_run_id: run.external_run_id ?? run.id,
        status: run.status,
      };
    },
    async cancel(run, ctx) {
      executor.cancelled += 1;
      if (cancel) {
        return cancel(run, ctx);
      }
      return {
        external_run_id: run.external_run_id ?? run.id,
        status: "cancelled",
      };
    },
  };
  return executor;
}
