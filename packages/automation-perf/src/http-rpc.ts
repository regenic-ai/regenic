import { fork, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { measureSamples, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import {
  MemoryExecutorRegistry,
  createHttpTaskExecutor,
  openOrUpdateWorkItem,
  type Recipe,
  type WorkItem,
} from "@regenic/domain";
import { executorRecipe, subject } from "./fixtures";
import { stubExecutorContext } from "./fake-executor";

const NOW = "2026-09-21T00:00:00.000Z";
const FIXTURE = join(__dirname, "../fixtures/http-executor.cjs");
const HTTP_EXECUTOR_TYPE = "bench-http";

export interface HttpRpcMeasurement {
  items: number;
  start: LatencyStats;
  started: number;
}

export async function measureHttpRpc(
  itemCount: number,
  options: SampleOptions,
): Promise<HttpRpcMeasurement> {
  const child = await startHttpChild();
  try {
    const executor = createHttpTaskExecutor({
      executor_type: HTTP_EXECUTOR_TYPE,
      label: "Bench HTTP",
      base_url: `http://127.0.0.1:${child.port}`,
      timeout_ms: 5_000,
    });
    const start = await measureSamples(
      () => startAll(itemCount, executor),
      options,
    );
    return {
      items: itemCount,
      start: start.latency,
      started: start.last,
    };
  } finally {
    await child.close();
  }
}

async function startAll(
  itemCount: number,
  executor: ReturnType<typeof createHttpTaskExecutor>,
): Promise<number> {
  const registry = new MemoryExecutorRegistry();
  registry.register(executor);
  const ctx = stubExecutorContext();
  const recipe = executorRecipe("recipe-http", "bench:thread-0", {
    executor_type: HTTP_EXECUTOR_TYPE,
  });
  let started = 0;
  for (let index = 0; index < itemCount; index += 1) {
    const item = openItem(recipe, index);
    const handle = await registry.get(HTTP_EXECUTOR_TYPE)!.start(
      {
        mode: "unattended",
        work_item: item,
        recipe: { id: recipe.id, executor_config: recipe.executor_config },
        evidence_text: "alpha report",
      },
      ctx,
    );
    if (handle.status === "completed") started += 1;
  }
  return started;
}

function openItem(recipe: Recipe, index: number): WorkItem {
  const item = openOrUpdateWorkItem({
    org_id: recipe.org_id,
    subject: subject(`bench:thread-${index}`),
    recipe,
    head_event_id: `event-${index}`,
    now: NOW,
  });
  if (!item) {
    throw new Error("Expected a work item for the bench recipe");
  }
  return item;
}

function startHttpChild(): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const child: ChildProcess = fork(FIXTURE, [], {
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    const finish = (error: Error) => {
      child.kill();
      reject(error);
    };
    child.once("error", finish);
    child.once("message", (message) => {
      const reported = (message as { port?: number }).port;
      if (!Number.isSafeInteger(reported) || reported === undefined || reported <= 0) {
        finish(new Error("HTTP executor child did not report a port"));
        return;
      }
      const port = reported;
      child.removeListener("error", finish);
      resolve({
        port,
        close: () => new Promise((done) => {
          child.once("exit", () => done());
          if (child.connected) child.send("stop");
          else child.kill();
        }),
      });
    });
  });
}
