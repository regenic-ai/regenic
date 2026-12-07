import { runUsage, type RunUsage } from "@regenic/connector-contract";

/**
 * Session projections are cumulative and belong to a run, not to history sync.
 * The plugin registers the channel's existing client. The executor reads it at
 * the start of a run and again when the run exits. A failed read leaves the
 * run without a count and does not block the conversation.
 */
const readers = new Map<string, { reads: Array<() => Promise<RunUsage | undefined>> }>();
const baselines = new Map<string, RunUsage>();
const reported = new Map<string, RunUsage>();
const unmeasured = new Set<string>();

const USAGE_KEYS = [
  "uncached_input_tokens",
  "cache_read_tokens",
  "cache_write_tokens",
  "output_tokens",
] as const;

export function bindDshSessionUsage(
  sessionId: string,
  read: () => Promise<RunUsage | undefined>,
): () => void {
  const entry = readers.get(sessionId) ?? { reads: [] };
  entry.reads.push(read);
  readers.set(sessionId, entry);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = readers.get(sessionId);
    if (!current) return;
    const index = current.reads.lastIndexOf(read);
    if (index >= 0) current.reads.splice(index, 1);
    if (current.reads.length > 0) return;
    readers.delete(sessionId);
    dropRunSlots(sessionId);
  };
}

/**
 * Capture the session total for this run. A later status keeps that total
 * unless `refresh` starts the run again. A failed read leaves the previous total.
 */
export async function rememberDshUsageBaseline(
  sessionId: string,
  runId: string,
  options?: { refresh?: boolean },
): Promise<void> {
  const slot = runSlot(sessionId, runId);
  if (options?.refresh) {
    reported.delete(slot);
    unmeasured.delete(slot);
  } else if (baselines.has(slot)) {
    return;
  }
  const totals = await readTotals(sessionId);
  if (!totals) return;
  baselines.set(slot, totals);
}

/**
 * Increase since this run's baseline. Repeated completion polls return the
 * same increase. A run first seen after it ended is left uncounted, so a
 * later poll cannot turn the session total into this run. A failed read
 * before the first report means this run has no count.
 */
export async function takeDshRunUsage(
  sessionId: string,
  runId: string,
): Promise<RunUsage | undefined> {
  const slot = runSlot(sessionId, runId);
  if (unmeasured.has(slot)) return undefined;
  const already = reported.get(slot);
  if (already) return already;
  const totals = await readTotals(sessionId);
  if (!totals) return undefined;
  const previous = baselines.get(slot);
  if (!previous) {
    baselines.set(slot, totals);
    unmeasured.add(slot);
    return undefined;
  }
  const delta = usageSince(previous, totals);
  if (delta) reported.set(slot, delta);
  baselines.set(slot, totals);
  return delta;
}

function runSlot(sessionId: string, runId: string): string {
  return `${sessionId}\0${runId}`;
}

function dropRunSlots(sessionId: string): void {
  const prefix = `${sessionId}\0`;
  for (const slot of baselines.keys()) {
    if (slot.startsWith(prefix)) baselines.delete(slot);
  }
  for (const slot of reported.keys()) {
    if (slot.startsWith(prefix)) reported.delete(slot);
  }
  for (const slot of unmeasured) {
    if (slot.startsWith(prefix)) unmeasured.delete(slot);
  }
}

async function readTotals(sessionId: string): Promise<RunUsage | undefined> {
  const read = readers.get(sessionId)?.reads.at(-1);
  if (!read) return undefined;
  try {
    const usage = await read();
    return usage ? absoluteUsage(usage) : undefined;
  } catch {
    return undefined;
  }
}

function absoluteUsage(usage: RunUsage): RunUsage {
  return {
    uncached_input_tokens: usage.uncached_input_tokens ?? 0,
    cache_read_tokens: usage.cache_read_tokens ?? 0,
    cache_write_tokens: usage.cache_write_tokens ?? 0,
    output_tokens: usage.output_tokens ?? 0,
  };
}

function usageSince(baseline: RunUsage, next: RunUsage): RunUsage | undefined {
  const delta: RunUsage = {};
  for (const key of USAGE_KEYS) {
    const after = next[key] ?? 0;
    const before = baseline[key] ?? 0;
    const diff = after - before;
    if (diff > 0) delta[key] = diff;
    else if (diff < 0) delta[key] = after;
  }
  return runUsage(delta);
}
