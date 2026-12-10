import { parentPort, workerData } from "node:worker_threads";
import { SqliteContextVectorEngine } from "./index";

const port = parentPort;
if (!port) {
  throw new Error("Vector index worker has no parent port");
}

let engine: SqliteContextVectorEngine;
try {
  engine = new SqliteContextVectorEngine(workerData.path, {
    ...(workerData.options ?? {}),
    readonly: workerData.readonly === true,
  });
  port.postMessage({ type: "ready" });
} catch (error) {
  port.postMessage({ type: "fatal", error: describeError(error) });
  throw error;
}

let chain = Promise.resolve();
port.on("message", (message: { id: number; method: string; args?: unknown[] }) => {
  chain = chain.then(() => dispatch(message), () => dispatch(message));
});

async function dispatch(message: { id: number; method: string; args?: unknown[] }): Promise<void> {
  try {
    if (message.method === "close") {
      engine.close();
      port!.postMessage({ id: message.id, ok: true });
      return;
    }
    const method = Reflect.get(engine, message.method);
    if (typeof method !== "function") {
      throw new Error(`Unsupported vector index method: ${message.method}`);
    }
    const result = await method.apply(engine, message.args ?? []);
    port!.postMessage({
      id: message.id,
      ok: true,
      result,
      trace: workerData.traceSql ? engine.takeSqlTrace() : undefined,
    });
  } catch (error) {
    if (workerData.traceSql) engine.takeSqlTrace();
    port!.postMessage({ id: message.id, ok: false, error: describeError(error) });
  }
}

function describeError(error: unknown): {
  message: string;
  name: string;
  reason?: string;
  code?: string;
} {
  const record = error && typeof error === "object"
    ? error as { message?: unknown; name?: unknown; reason?: unknown; code?: unknown }
    : undefined;
  return {
    message: error instanceof Error
      ? error.message
      : typeof record?.message === "string" ? record.message : String(error),
    name: typeof record?.name === "string" ? record.name : "Error",
    ...(typeof record?.reason === "string" ? { reason: record.reason } : {}),
    ...(typeof record?.code === "string" ? { code: record.code } : {}),
  };
}
