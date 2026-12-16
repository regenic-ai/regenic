import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { AgentError, type PersonalAgent } from "./agent";
import { KernelRequestError } from "./kernel";
import { agentPageHtml } from "./page";
import type { QuestionAnswer } from "./questions";

export function startAgentServer(options: {
  agent: PersonalAgent;
  pageSecret: string;
  port?: number;
  pollMs?: number;
}): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((request, response) => {
    void handle(options.agent, options.pageSecret, request, response);
  });
  const timer = setInterval(() => {
    void options.agent.poll().catch((error) => {
      console.error("agent poll failed", error);
    });
  }, options.pollMs ?? 2_000);
  timer.unref?.();
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => {
      const address = server.address();
      const port = address && typeof address === "object" ? address.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((done, fail) => {
          clearInterval(timer);
          server.close((error) => error ? fail(error) : done());
        }),
      });
    });
  });
}

async function handle(
  agent: PersonalAgent,
  pageSecret: string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (request.headers["x-regenic-page-secret"] !== pageSecret) {
    send(response, 401, { error: { code: "unauthorized", message: "Page secret is required" } });
    return;
  }
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  try {
    if (request.method === "GET" && url.pathname === "/health") {
      send(response, 200, { ok: true });
      return;
    }
    if (request.method === "GET" && url.pathname === "/") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(agentPageHtml());
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/state") {
      send(response, 200, agent.snapshot());
      return;
    }
    const body = request.method === "POST" ? await readJson(request) : {};
    const card = url.pathname.match(/^\/api\/cards\/([^/]+)\/(answer|confirm|cancel)$/);
    if (request.method === "POST" && url.pathname === "/api/messages") {
      await agent.acceptMessages(messageList(body));
      send(response, 201, agent.snapshot());
      return;
    }
    if (request.method === "POST" && card?.[2] === "answer") {
      await agent.answer(decodeURIComponent(card[1] ?? ""), answersOf(body.answers));
      send(response, 200, agent.snapshot());
      return;
    }
    if (request.method === "POST" && card?.[2] === "confirm") {
      await agent.confirmSend(decodeURIComponent(card[1] ?? ""));
      send(response, 200, agent.snapshot());
      return;
    }
    if (request.method === "POST" && card?.[2] === "cancel") {
      await agent.cancelSend(decodeURIComponent(card[1] ?? ""));
      send(response, 200, agent.snapshot());
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/executor") {
      await agent.switchExecutor(stringField(body.executor_id));
      send(response, 200, agent.snapshot());
      return;
    }
    const task = url.pathname.match(/^\/api\/tasks\/([^/]+)\/stop$/);
    if (request.method === "POST" && task?.[1]) {
      await agent.stopTask(decodeURIComponent(task[1]));
      send(response, 200, agent.snapshot());
      return;
    }
    send(response, 404, { error: { code: "not_found", message: "Not found" } });
  } catch (error) {
    if (error instanceof AgentError) {
      send(response, 400, { error: { code: "invalid", message: error.message } });
      return;
    }
    if (error instanceof KernelRequestError) {
      send(response, error.httpStatus >= 500 ? 502 : error.httpStatus, {
        error: { code: error.code, message: error.message },
      });
      return;
    }
    send(response, 500, { error: { code: "internal", message: "Agent request failed" } });
  }
}

function answersOf(value: unknown): QuestionAnswer[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const record = item && typeof item === "object" ? item as Record<string, unknown> : {};
    const id = stringField(record.id);
    if (!id) return [];
    const selected = Array.isArray(record.selected)
      ? record.selected.filter((label): label is string => typeof label === "string" && label.trim().length > 0)
      : [];
    const custom = stringField(record.custom);
    return [{ id, selected, ...(custom ? { custom } : {}) }];
  });
}

function stringField(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function messageList(body: Record<string, unknown>): Array<{ text: string; clientId: string }> {
  if (Array.isArray(body.messages)) {
    return body.messages.flatMap((item) => {
      const record = item && typeof item === "object" ? item as Record<string, unknown> : {};
      return [{ text: stringField(record.text), clientId: stringField(record.client_id) }];
    });
  }
  return [{ text: stringField(body.text), clientId: stringField(body.client_id) }];
}

function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text) {
        resolve({});
        return;
      }
      try {
        const body = JSON.parse(text) as unknown;
        resolve(body && typeof body === "object" && !Array.isArray(body)
          ? body as Record<string, unknown>
          : {});
      } catch (error) {
        reject(error);
      }
    });
    request.on("error", reject);
  });
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}
