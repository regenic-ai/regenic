/** How often the host asks a starting app for `GET /health`. */
export const APP_HEALTH_INTERVAL_MS = 250;

/**
 * How long a live child may take to answer `GET /health` with 200.
 * A large local store can keep an app busy for tens of seconds; the previous
 * 20 × 250 ms window killed those processes before they listened.
 */
export const APP_HEALTH_START_MS = 60_000;

export type AppHealthResult = "ready" | "exited" | "timeout";

/**
 * Wait until `probe` reports healthy, the child is gone, or the start window ends.
 * The caller kills the child only on `timeout`. An exit is left to the restart path.
 */
export async function waitForAppHealth(options: {
  probe: () => Promise<boolean>;
  alive: () => boolean;
  deadlineMs?: number;
  intervalMs?: number;
  now?: () => number;
  delay?: (ms: number) => Promise<void>;
}): Promise<AppHealthResult> {
  const deadlineMs = options.deadlineMs ?? APP_HEALTH_START_MS;
  const intervalMs = options.intervalMs ?? APP_HEALTH_INTERVAL_MS;
  const now = options.now ?? Date.now;
  const delay = options.delay ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const started = now();
  while (options.alive()) {
    if (await options.probe()) return "ready";
    if (!options.alive()) return "exited";
    if (now() - started >= deadlineMs) return "timeout";
    await delay(intervalMs);
  }
  return "exited";
}
