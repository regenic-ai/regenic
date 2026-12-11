import { createServer, request as httpRequest, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { measureSamples, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import type { SearchTiming } from "@regenic/domain";
import { openSearchCorpus, type SearchCorpus } from "./corpus";
import { hybridSearch } from "./hybrid";

export interface SearchE2eMeasurement {
  events: number;
  request: LatencyStats;
  matched: number;
  control_matched: number;
  control: LatencyStats;
  stages: SearchTiming["stages"];
  bytes: number;
}

export async function measureSearchE2e(
  events: number,
  options: SampleOptions & { dimensions?: number; threadEvents?: number; limit?: number },
): Promise<SearchE2eMeasurement> {
  if (!Number.isSafeInteger(events) || events < 4) {
    throw new Error("Search e2e measurement needs at least four events");
  }
  const dimensions = options.dimensions ?? 64;
  const threadEvents = options.threadEvents ?? Math.max(1, Math.floor(events / 4));
  const limit = options.limit ?? 10;
  const directory = await mkdtemp(join(tmpdir(), "regenic-search-perf-e2e-"));
  const corpus = await openSearchCorpus({
    directory,
    events,
    dimensions,
    threadEvents,
  });
  let server: { port: number; close: () => Promise<void> } | undefined;
  try {
    const serverHandle = await startSearchServer(corpus, limit);
    server = serverHandle;
    const request = await measureSamples(
      () => requestSearch(serverHandle.port, "alpha"),
      options,
    );
    const control = await measureSamples(
      () => requestSearch(serverHandle.port, ""),
      options,
    );
    return {
      events,
      request: request.latency,
      matched: request.last.matched,
      control_matched: control.last.matched,
      control: control.latency,
      stages: request.last.stages,
      bytes: request.last.bytes,
    };
  } finally {
    await server?.close();
    await corpus.close();
    await rm(directory, { recursive: true, force: true });
  }
}

interface SearchPayload {
  matched: number;
  bytes: number;
  stages: SearchTiming["stages"];
}

function requestSearch(port: number, query: string): Promise<SearchPayload> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: "127.0.0.1",
      port,
      path: `/v1/search?q=${encodeURIComponent(query)}`,
      method: "GET",
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk as Buffer));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        if ((res.statusCode ?? 500) >= 400) {
          reject(new Error(`Search e2e HTTP ${res.statusCode}: ${text.slice(0, 500)}`));
          return;
        }
        try {
          const body = JSON.parse(text) as { matched: string[]; timing: SearchTiming };
          resolve({
            matched: Array.isArray(body.matched) ? body.matched.length : 0,
            bytes: Buffer.byteLength(text),
            stages: body.timing?.stages ?? [],
          });
        } catch (error) {
          reject(error);
        }
      });
    });
    req.on("error", reject);
    req.end();
  });
}

async function startSearchServer(
  corpus: SearchCorpus,
  limit: number,
): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    void handleSearch(req.url ?? "/", corpus, limit).then((payload) => {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.setHeader("connection", "close");
      res.end(payload);
    }, (error: unknown) => {
      res.statusCode = 500;
      res.setHeader("content-type", "text/plain");
      res.setHeader("connection", "close");
      res.end(error instanceof Error ? error.stack ?? error.message : String(error));
    });
  });
  const port = await listen(server);
  return {
    port,
    close: () => new Promise((resolve, reject) => {
      server.closeAllConnections();
      server.close((error) => (error ? reject(error) : resolve()));
    }),
  };
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Search e2e server has no port");
  }
  return address.port;
}

async function handleSearch(url: string, corpus: SearchCorpus, limit: number): Promise<string> {
  const query = new URL(url, "http://127.0.0.1").searchParams.get("q") ?? "";
  const result = await hybridSearch(corpus, query, limit);
  return JSON.stringify({
    query,
    matched: result.matched,
    timing: result.timing,
  });
}
