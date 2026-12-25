import type { WorkProgress } from "@regenic/connector-contract";

export type { WorkProgress };

/** No real event, and no tool in flight. */
export const DEFAULT_WORK_IDLE_STALL_MS = 3 * 60 * 1000;
/**
 * A tool call may stay silent while it runs. This is longer than the idle
 * window, and still short enough to close a tool that never completes.
 */
export const DEFAULT_WORK_TOOL_STALL_MS = 5 * 60 * 1000;

export interface WorkStallDecision {
  stalled: boolean;
  reason?: string;
}

export function workIdleStallMs(env: NodeJS.ProcessEnv = process.env): number {
  return stallWindow(env.REGENIC_WORK_IDLE_STALL_MS, DEFAULT_WORK_IDLE_STALL_MS);
}

export function workToolStallMs(env: NodeJS.ProcessEnv = process.env): number {
  return stallWindow(env.REGENIC_WORK_TOOL_STALL_MS, DEFAULT_WORK_TOOL_STALL_MS);
}

/** How long the kernel waits for an executor cancel before failing the run anyway. */
export const DEFAULT_WORK_CANCEL_MS = 8_000;

export function workCancelMs(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.REGENIC_WORK_CANCEL_MS);
  if (Number.isFinite(value) && value >= 200) return Math.floor(value);
  return DEFAULT_WORK_CANCEL_MS;
}

/**
 * Wait for a cancel, but do not let a hung executor hold the watchdog.
 * A failure that arrives after the budget is ignored.
 */
export function finishWithin<T>(
  work: Promise<T>,
  ms: number,
): Promise<{ done: true; value: T } | { done: false }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ done: false });
    }, ms);
    work.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ done: true, value });
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * Decide whether a running observation has stopped making progress.
 * Missing progress is not a stall: an executor that cannot report it keeps
 * the previous reap rules.
 */
export function workStallDecision(input: {
  now: number;
  progress?: WorkProgress | null;
  idleMs?: number;
  toolMs?: number;
}): WorkStallDecision {
  const progress = input.progress;
  if (!progress) return { stalled: false };
  if (progress.owner_alive === false) {
    return { stalled: true, reason: "执行进程已退出，这一轮没有完成。" };
  }
  const tool = progress.current_tool?.trim();
  const toolStarted = parseTime(progress.tool_started_at);
  const toolMs = input.toolMs ?? DEFAULT_WORK_TOOL_STALL_MS;
  if (tool && toolStarted !== undefined && input.now - toolStarted >= toolMs) {
    return {
      stalled: true,
      reason: `工具 ${tool} 超过 ${Math.round(toolMs / 60000)} 分钟没有完成。`,
    };
  }
  if (tool) return { stalled: false };
  const last = parseTime(progress.last_progress_at);
  const idleMs = input.idleMs ?? DEFAULT_WORK_IDLE_STALL_MS;
  if (last !== undefined && input.now - last >= idleMs) {
    return {
      stalled: true,
      reason: `超过 ${Math.round(idleMs / 60000)} 分钟没有新进展。`,
    };
  }
  return { stalled: false };
}

function stallWindow(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  if (Number.isFinite(value) && value >= 30_000) return Math.floor(value);
  return fallback;
}

function parseTime(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : undefined;
}
