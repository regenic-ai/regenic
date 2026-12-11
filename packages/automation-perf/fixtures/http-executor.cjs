const { createServer } = require("node:http");
const { randomUUID } = require("node:crypto");

const runs = new Map();
const server = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  response.setHeader("content-type", "application/json");
  const url = request.url ?? "/";
  if (request.method === "POST" && url === "/v1/runs") {
    const handle = {
      external_run_id: `bench-http-${process.pid}-${randomUUID()}`,
      status: "completed",
      result: { summary: "ok" },
    };
    runs.set(handle.external_run_id, handle);
    response.end(JSON.stringify(handle));
    return;
  }
  const cancel = url.match(/^\/v1\/runs\/([^/]+)\/cancel$/);
  const resume = url.match(/^\/v1\/runs\/([^/]+)\/resume$/);
  const status = url.match(/^\/v1\/runs\/([^/]+)$/);
  const id = decodeURIComponent((cancel ?? resume ?? status)?.[1] ?? "");
  const run = runs.get(id);
  if (!run) {
    response.writeHead(404);
    response.end(JSON.stringify({ error: "missing run" }));
    return;
  }
  if (cancel) run.status = "cancelled";
  if (resume) run.status = "completed";
  response.end(JSON.stringify(run));
});
server.listen(0, "127.0.0.1", () => {
  process.send({ port: server.address().port });
});
process.on("message", (message) => {
  if (message === "stop") close();
});
process.on("disconnect", close);

function close() {
  server.closeAllConnections();
  server.close(() => process.exit(0));
}
