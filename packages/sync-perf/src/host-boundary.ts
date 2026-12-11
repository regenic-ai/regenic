import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface, type Interface } from "node:readline";
import { join } from "node:path";
import { measureSamples, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import {
  asConnectorHost,
  processSyncMetrics,
  stopConnectorLivePush,
  type ConnectorStream,
  type PollResult,
} from "@regenic/domain";
import { ingestPage } from "./source";

const FIXTURE = join(__dirname, "../fixtures/protocol-rpc.cjs");
const HANG_DELAY_MS = 250;
const HANG_DEADLINE_MS = 40;
const TAIL_TIMEOUT_MS = 20;

export interface HostBoundaryMeasurement {
  checks: number;
  round: LatencyStats;
  protocol_accepted: number;
  protocol_rejected: number;
  protocol_missed: number;
  timeouts: number;
  tail_errors: number;
  control_tail_errors: number;
}

export async function measureHostBoundary(
  checks: number,
  options: SampleOptions,
): Promise<HostBoundaryMeasurement> {
  if (!Number.isSafeInteger(checks) || checks < 1) {
    throw new Error("Host boundary needs at least one protocol check");
  }
  const client = startProtocolClient();
  try {
    const round = await measureSamples(() => checkProtocol(client, checks), options);
    const timeouts = await observeHang(client);
    const tail = await observeTail();
    return {
      checks,
      round: round.latency,
      protocol_accepted: round.last.accepted,
      protocol_rejected: round.last.rejected,
      protocol_missed: checks - round.last.accepted,
      timeouts,
      tail_errors: tail.errors,
      control_tail_errors: tail.control,
    };
  } finally {
    await client.close();
  }
}

async function checkProtocol(
  client: ProtocolClient,
  checks: number,
): Promise<{ accepted: number; rejected: number }> {
  let accepted = 0;
  let rejected = 0;
  for (let index = 0; index < checks; index += 1) {
    const result = await client.request("check", envelope(`request-${index}`));
    if (result.ok === true) accepted += 1;
  }
  const mismatch = await client.request("check", envelope("request-mismatch", "9.9"));
  if (mismatch.ok === false && mismatch.message?.includes("Unsupported connector protocol")) {
    rejected += 1;
  }
  return { accepted, rejected };
}

async function observeHang(client: ProtocolClient): Promise<number> {
  const reply = client.request("hang", { delay_ms: HANG_DELAY_MS }).then(
    () => "replied" as const,
    () => "failed" as const,
  );
  const winner = await Promise.race([
    reply,
    delay(HANG_DEADLINE_MS).then(() => "timeout" as const),
  ]);
  return winner === "timeout" ? 1 : 0;
}

async function observeTail(): Promise<{ errors: number; control: number }> {
  const host = asConnectorHost({
    get(name: string): unknown {
      throw new Error(`Service is not available: ${name}`);
    },
    plugin() {
      return Promise.resolve({
        ready: async () => undefined,
        dispose: async () => undefined,
      });
    },
    effect() {},
    on() {
      return () => undefined;
    },
    emit() {},
    async dispose() {},
  } as never);
  const timeoutId = `bench-tail-timeout-${nextId()}`;
  const controlId = `bench-tail-control-${nextId()}`;
  let timedOut = false;
  let controlPolled = false;
  const livePush = host.livePush;
  if (!livePush) {
    throw new Error("Connector host has no live push");
  }
  const before = processSyncMetrics.snapshot();
  try {
    livePush.start({
      installationId: timeoutId,
      intervalMs: 1_000,
      pollTimeoutMs: TAIL_TIMEOUT_MS,
      listStreams: () => [hangingStream()],
      push: async () => undefined,
      onError() {
        timedOut = true;
      },
    });
    livePush.start({
      installationId: controlId,
      intervalMs: 1_000,
      pollTimeoutMs: TAIL_TIMEOUT_MS,
      listStreams: () => [controlStream(() => {
        controlPolled = true;
      })],
      push: async () => undefined,
    });
    await waitFor(() => timedOut && controlPolled, 500);
    const after = processSyncMetrics.snapshot();
    return {
      errors: metricCount(after, timeoutId) - metricCount(before, timeoutId),
      control: metricCount(after, controlId) - metricCount(before, controlId),
    };
  } finally {
    stopConnectorLivePush(timeoutId);
    stopConnectorLivePush(controlId);
  }
}

function hangingStream(): ConnectorStream {
  return {
    stream_key: "bench:tail",
    connector: {
      source: "bench",
      poll(_cursor, options) {
        const signal = options?.signal;
        return new Promise<PollResult>((_resolve, reject) => {
          if (!signal) {
            reject(new Error("tail poll needs a signal"));
            return;
          }
          if (signal.aborted) {
            reject(signal.reason ?? new Error("aborted"));
            return;
          }
          signal.addEventListener("abort", () => {
            reject(signal.reason ?? new Error("aborted"));
          }, { once: true });
        });
      },
    },
  };
}

function controlStream(onPoll: () => void): ConnectorStream {
  return {
    stream_key: "bench:control",
    connector: {
      source: "bench",
      async poll() {
        onPoll();
        return {
          batch: ingestPage("control", 0, 0),
          poll_hint: { live_seeded: true, history_pending: false },
        };
      },
    },
  };
}

function metricCount(
  rows: ReturnType<typeof processSyncMetrics.snapshot>,
  installationId: string,
): number {
  return rows
    .filter((row) =>
      row.name === "push_tail_errors" && row.labels.installation_id === installationId)
    .reduce((sum, row) => sum + row.count, 0);
}

function envelope(requestId: string, protocol = "1.0") {
  return {
    protocol,
    kind: "poll",
    context: {
      request_id: requestId,
      installation_id: "install-1",
      connector_type: "fake",
    },
    payload: {
      stream: { stream_key: "bench:stream" },
    },
  };
}

let installSequence = 0;

function nextId(): number {
  installSequence += 1;
  return installSequence;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitFor(ready: () => boolean, timeoutMs: number): Promise<void> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      if (ready()) {
        clearInterval(timer);
        resolve();
        return;
      }
      if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error("timed out waiting for the connector tail"));
      }
    }, 5);
  });
}

interface ProtocolResult {
  ok?: boolean;
  message?: string;
  hung?: boolean;
}

interface ProtocolClient {
  request(method: string, params: unknown): Promise<ProtocolResult>;
  close(): Promise<void>;
}

function startProtocolClient(): ProtocolClient {
  const child: ChildProcessWithoutNullStreams = spawn(process.execPath, [FIXTURE], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const reader: Interface = createInterface({ input: child.stdout });
  const pending = new Map<number, {
    resolve: (value: ProtocolResult) => void;
    reject: (error: Error) => void;
  }>();
  let next = 1;
  let closed = false;
  reader.on("line", (line) => {
    const raw = line.trim();
    if (!raw) return;
    let message: { id?: number; result?: ProtocolResult; error?: { message?: string } };
    try {
      message = JSON.parse(raw) as typeof message;
    } catch {
      return;
    }
    const waiter = typeof message.id === "number" ? pending.get(message.id) : undefined;
    if (!waiter) return;
    pending.delete(message.id as number);
    if (message.error) {
      waiter.reject(new Error(message.error.message ?? "protocol child failed"));
      return;
    }
    waiter.resolve(message.result ?? {});
  });
  child.on("exit", (code) => {
    if (closed) return;
    const error = new Error(`protocol child exited (${code ?? "null"})`);
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  });
  return {
    request(method, params) {
      if (closed) return Promise.reject(new Error("protocol client is closed"));
      const id = next;
      next += 1;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      });
    },
    async close() {
      if (closed) return;
      closed = true;
      child.stdin.write(`${JSON.stringify({ id: next, method: "shutdown" })}\n`);
      reader.close();
      child.kill();
      pending.clear();
    },
  };
}
