const readline = require("node:readline");

const SCHEMA = "1.0";
const NOW = "2026-09-21T00:00:00.000Z";
const records = Math.max(1, Number(process.env.REGENIC_BENCH_RECORDS ?? 2));
const pages = Math.max(1, Number(process.env.REGENIC_BENCH_PAGES ?? 1));

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const raw = line.trim();
  if (!raw) return;
  let message;
  try {
    message = JSON.parse(raw);
  } catch {
    return;
  }
  if (message.method === "shutdown") {
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: true })}\n`);
    process.exit(0);
  }
  if (message.method !== "poll") {
    process.stdout.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: message.id,
      error: { code: -32601, message: "Unknown method" },
    })}\n`);
    return;
  }
  process.stdout.write(`${JSON.stringify({
    jsonrpc: "2.0",
    id: message.id,
    result: poll(message.params?.cursor ?? null),
  })}\n`);
});

function poll(cursor) {
  const parsed = parseCursor(cursor);
  const last = parsed.page + 1 >= pages;
  return {
    batch: ingestPage(parsed.stream, parsed.page, records),
    next_cursor: last ? undefined : `${parsed.stream}:${parsed.page + 1}`,
    has_more: !last,
    poll_hint: { live_seeded: true, history_pending: !last },
  };
}

function parseCursor(cursor) {
  const raw = cursor?.value?.trim();
  if (!raw) return { stream: "C0", page: 0 };
  const separator = raw.lastIndexOf(":");
  if (separator <= 0) return { stream: raw, page: 0 };
  const page = Number.parseInt(raw.slice(separator + 1), 10);
  return {
    stream: raw.slice(0, separator),
    page: Number.isFinite(page) && page > 0 ? page : 0,
  };
}

function ingestPage(stream, page, count) {
  return {
    schema_version: SCHEMA,
    connector_id: "bench-poll",
    org_id: "org-1",
    delivery_id: `delivery-${stream}-${page}`,
    received_at: NOW,
    records: Array.from({ length: count }, (_, index) => ({
      operation: "create",
      source: "bench",
      external_id: `${stream}:${page}:${index}`,
      occurred_at: NOW,
      actor: { id: "actor-1" },
      scope: { id: "scope-1" },
      type: "message",
      thread: { id: `slack:${stream}` },
      content: [{ role: "body", media_type: "text/plain", text: "alpha report" }],
    })),
  };
}
