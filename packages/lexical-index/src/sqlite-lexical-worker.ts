import { parentPort, workerData } from "node:worker_threads";
import { SqliteContextLexicalEngine } from "./sqlite-context-lexical-index";

const port = parentPort;
if (!port) {
  throw new Error("Lexical index worker has no parent port");
}

let engine: SqliteContextLexicalEngine;
try {
  engine = new SqliteContextLexicalEngine(workerData.path, workerData.options ?? {});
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
      throw new Error(`Unsupported lexical index method: ${message.method}`);
    }
    const result = await method.apply(engine, message.args ?? []);
    port!.postMessage({ id: message.id, ok: true, result });
  } catch (error) {
    port!.postMessage({ id: message.id, ok: false, error: describeError(error) });
  }
}

function describeError(error: unknown): { message: string; name: string } {
  if (error instanceof Error) {
    return { message: error.message, name: error.name };
  }
  return { message: String(error), name: "Error" };
}
