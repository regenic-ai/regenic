import { createServer, type Server } from "node:http";
import type { PluginSystem } from "./system";
import { startWatchdog } from "./watchdog";

export interface ProtectBootOptions {
  /** Answer /health with `booting` on this address until start() finishes. */
  probe?: { port: number; host: string };
  beatMs?: number;
  tickMs?: number;
  stuckMs?: number;
  /** Exit code after a stop signal during boot. Defaults to process.exit. */
  exit?: (code: number) => void;
}

/**
 * The kernel boot sequence from §10.6: heartbeat, watchdog thread, stop
 * signals recorded in boot.json, and a stable-window timer once ready.
 * Throws whatever `system.start()` throws; the caller decides whether the
 * kernel continues without managed plugins.
 */
export async function protectBoot(system: PluginSystem, options: ProtectBootOptions = {}): Promise<void> {
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const probe = options.probe ? await listenBootProbe(system, options.probe.port, options.probe.host) : null;
  const watchdog = startWatchdog(system.pluginDir, { stuckMs: options.stuckMs });
  const beat = setInterval(() => {
    void system.beat().catch(() => undefined);
  }, options.beatMs ?? 1_000);
  const onSignal = (signal: NodeJS.Signals) => {
    void system.requestStop().finally(() => exit(signal === "SIGINT" ? 130 : 143));
  };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  try {
    await system.start("kernel");
  } finally {
    clearInterval(beat);
    process.removeListener("SIGTERM", onSignal);
    process.removeListener("SIGINT", onSignal);
    await watchdog.terminate();
    await closeServer(probe);
  }
  setInterval(() => {
    void system.tick().catch((error: unknown) => {
      console.warn("regenic plugins: stable commit failed", error);
    });
  }, options.tickMs ?? 5_000).unref();
}

/** /health answers `booting`; every other route is 503 until the kernel is up. */
export async function listenBootProbe(system: PluginSystem, port: number, host: string): Promise<Server | null> {
  const server = createServer((request, response) => {
    const path = (request.url ?? "/").split("?")[0];
    response.setHeader("content-type", "application/json");
    if (path === "/health") {
      response.statusCode = 200;
      response.end(JSON.stringify({ service: "api", ...system.health(), status: "booting" }));
      return;
    }
    response.statusCode = 503;
    response.end(JSON.stringify({ error: { code: "booting", message: "Regenic is starting plugins." } }));
  });
  return new Promise((resolve) => {
    server.once("error", () => resolve(null));
    server.listen(port, host, () => resolve(server));
  });
}

function closeServer(server: Server | null): Promise<void> {
  if (!server) {
    return Promise.resolve();
  }
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(() => resolve()));
}
