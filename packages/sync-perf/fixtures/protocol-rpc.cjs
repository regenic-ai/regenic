const readline = require("node:readline");
const { assertConnectorRequestEnvelope } = require("@regenic/connector-contract");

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
    process.stdout.write(`${JSON.stringify({ id: message.id, result: true })}\n`);
    process.exit(0);
  }
  if (message.method === "hang") {
    const delay = Number(message.params?.delay_ms ?? 250);
    setTimeout(() => {
      process.stdout.write(`${JSON.stringify({ id: message.id, result: { hung: true } })}\n`);
    }, Number.isFinite(delay) && delay > 0 ? delay : 250);
    return;
  }
  if (message.method !== "check") {
    process.stdout.write(`${JSON.stringify({
      id: message.id,
      error: { message: "Unknown method" },
    })}\n`);
    return;
  }
  try {
    assertConnectorRequestEnvelope(message.params);
    process.stdout.write(`${JSON.stringify({ id: message.id, result: { ok: true } })}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({
      id: message.id,
      result: { ok: false, message: error instanceof Error ? error.message : String(error) },
    })}\n`);
  }
});
