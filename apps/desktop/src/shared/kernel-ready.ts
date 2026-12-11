export type KernelProbe = "personal" | "other" | "none";

/** Kernel answered /health with `status: booting`; `progress` changes as plugins migrate. */
export interface KernelBooting {
  booting: string;
}

export const KERNEL_READY_TIMEOUT_MS = 30_000;
export const KERNEL_PROBE_TIMEOUT_MS = 1_500;
export const KERNEL_PROBE_INTERVAL_MS = 200;
/** Longer than the kernel watchdog's 30s, so the stuck plugin is on disk before we stop it. */
export const KERNEL_SILENT_LIMIT_MS = 60_000;
export const KERNEL_BOOTING_STALL_MS = 10 * 60_000;

export function bootingProgress(body: { status?: unknown; phase?: unknown; plugin?: unknown; progress?: unknown }): KernelBooting | null {
  if (body.status !== "booting") {
    return null;
  }
  return { booting: [body.phase, body.plugin, body.progress].map((item) => String(item ?? "")).join("|") };
}

export async function probeKernelMode(
  origin: string,
  timeoutMs = KERNEL_PROBE_TIMEOUT_MS,
): Promise<KernelProbe | KernelBooting> {
  try {
    const response = await fetch(`${origin}/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = (await response.json()) as { mode?: string; status?: string };
    return bootingProgress(body) ?? (body.mode === "personal" ? "personal" : "other");
  } catch {
    return "none";
  }
}

/**
 * Waits for a personal kernel. A kernel that keeps answering `booting` is
 * never timed out by the 30s ready limit; only silence longer than
 * KERNEL_SILENT_LIMIT_MS, or booting with no progress for
 * KERNEL_BOOTING_STALL_MS, gives up. The caller restarts the kernel; whether
 * that counts as a boot failure is decided by the kernel, not here.
 */
export async function waitForPersonalKernel(options: {
  origin: string;
  timeoutMs?: number;
  silentLimitMs?: number;
  bootingStallMs?: number;
  probeTimeoutMs?: number;
  intervalMs?: number;
  isAlive?: () => boolean;
  probe?: (origin: string, timeoutMs: number) => Promise<KernelProbe | KernelBooting>;
  onBooting?: (progress: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<void> {
  const timeoutMs = options.timeoutMs ?? KERNEL_READY_TIMEOUT_MS;
  const silentLimitMs = options.silentLimitMs ?? KERNEL_SILENT_LIMIT_MS;
  const bootingStallMs = options.bootingStallMs ?? KERNEL_BOOTING_STALL_MS;
  const probeTimeoutMs = options.probeTimeoutMs ?? KERNEL_PROBE_TIMEOUT_MS;
  const intervalMs = options.intervalMs ?? KERNEL_PROBE_INTERVAL_MS;
  const probe = options.probe ?? probeKernelMode;
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const started = now();
  let lastAnswer = started;
  let sawBooting = false;
  let progress: string | null = null;
  let progressAt = started;
  let last: KernelProbe | "booting" = "none";

  for (;;) {
    if (options.isAlive && !options.isAlive()) {
      throw new Error("Personal kernel exited before it became ready");
    }
    const answer = await probe(options.origin, probeTimeoutMs);
    const at = now();
    if (answer === "personal") {
      return;
    }
    if (typeof answer === "object") {
      last = "booting";
      sawBooting = true;
      lastAnswer = at;
      if (answer.booting !== progress) {
        progress = answer.booting;
        progressAt = at;
        options.onBooting?.(answer.booting);
      }
      if (at - progressAt >= bootingStallMs) {
        throw new Error("Personal kernel stayed booting without progress");
      }
    } else {
      last = answer;
      if (answer === "other") {
        lastAnswer = at;
        if (!sawBooting && at - started >= timeoutMs) break;
      } else if (at - lastAnswer >= silentLimitMs) {
        break;
      }
    }
    await sleep(intervalMs);
  }

  throw new Error(`Personal kernel did not become ready (last probe: ${last})`);
}
