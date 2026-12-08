import { runUsage, type RunCheckpoint, type RunUsage } from "@regenic/connector-contract";

/**
 * Session projections are cumulative and belong to a run, not to history sync.
 * The plugin registers the channel's existing client. The executor reads it at
 * the start of a run and again when the run exits. A failed read leaves the
 * run without a count and does not block the conversation.
 */
const readers = new Map<string, { reads: Array<() => Promise<RunUsage | undefined>> }>();
const baselines = new Map<string, RunUsage>();
const reported = new Map<string, RunUsage>();
const settled = new Set<string>();
const unmeasured = new Set<string>();
const ledgers = new Map<string, { owner?: string; waiting: string[] }>();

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
 * Capture the session total for this run. One session has one open measurement.
 * A second run waits, then starts from the total left by the run that finishes
 * first. A later status keeps that total unless `refresh` starts the run again.
 * A failed read leaves the previous total.
 */
export async function rememberDshUsageBaseline(
  sessionId: string,
  runId: string,
  options?: { refresh?: boolean },
): Promise<void> {
  const slot = runSlot(sessionId, runId);
  if (options?.refresh) {
    reported.delete(slot);
    settled.delete(slot);
    unmeasured.delete(slot);
  } else if (baselines.has(slot) || unmeasured.has(slot) || settled.has(slot)) {
    return;
  }
  const ledger = ledgerFor(sessionId);
  if (ledger.owner && ledger.owner !== runId) {
    if (!ledger.waiting.includes(runId)) ledger.waiting.push(runId);
    return;
  }
  const totals = await readTotals(sessionId);
  if (!totals) return;
  ledger.owner = runId;
  baselines.set(slot, totals);
}

/**
 * Increase since this run's baseline. Repeated completion polls return the
 * same increase. A run that ends before it owns the session counter is left
 * uncounted. A run first seen after it ended is left uncounted, so a later
 * poll cannot turn the session total into this run. A failed read before the
 * first report means this run has no count.
 */
export async function takeDshRunUsage(
  sessionId: string,
  runId: string,
): Promise<RunUsage | undefined> {
  const slot = runSlot(sessionId, runId);
  if (unmeasured.has(slot)) return undefined;
  const already = reported.get(slot);
  if (already) return already;
  if (settled.has(slot)) return undefined;
  const ledger = ledgers.get(sessionId);
  // A run that finishes while another run owns the counter cannot be measured
  // later: its interval would overlap the owner's. Drop its waiting slot so it
  // cannot become a stale owner after the current run releases the counter.
  if (ledger?.owner && ledger.owner !== runId) {
    unmeasured.add(slot);
    baselines.delete(slot);
    ledger.waiting = ledger.waiting.filter((id) => id !== runId);
    return undefined;
  }
  const previous = baselines.get(slot);
  if (!previous) {
    const totals = await readTotals(sessionId);
    if (!totals) return undefined;
    unmeasured.add(slot);
    releaseIfOwner(sessionId, runId, totals);
    return undefined;
  }
  const totals = await readTotals(sessionId);
  if (!totals) return undefined;
  const delta = usageSince(previous, totals);
  settled.add(slot);
  if (delta) reported.set(slot, delta);
  releaseIfOwner(sessionId, runId, totals);
  return delta;
}

/** Start line for this run. The kernel stores it and does not interpret it. */
export function dshUsageCheckpoint(sessionId: string, runId: string): RunCheckpoint | undefined {
  const baseline = baselines.get(runSlot(sessionId, runId));
  if (!baseline) return undefined;
  return {
    usage_baseline: {
      uncached_input_tokens: baseline.uncached_input_tokens ?? 0,
      cache_read_tokens: baseline.cache_read_tokens ?? 0,
      cache_write_tokens: baseline.cache_write_tokens ?? 0,
      output_tokens: baseline.output_tokens ?? 0,
    },
  };
}

/**
 * Install a baseline the kernel saved for this run. A missing checkpoint does
 * not read the live total, so a restarted process cannot report a suffix.
 */
export function restoreDshUsageBaseline(
  sessionId: string,
  runId: string,
  checkpoint: RunCheckpoint | undefined,
): void {
  const slot = runSlot(sessionId, runId);
  if (baselines.has(slot) || unmeasured.has(slot) || settled.has(slot)) return;
  const baseline = runUsage(checkpoint?.usage_baseline);
  if (!baseline) return;
  const ledger = ledgerFor(sessionId);
  // Another run already holds the counter. Wait for it. Installing this
  // checkpoint now would count that run's tokens again when we finish.
  if (ledger.owner && ledger.owner !== runId) {
    if (!ledger.waiting.includes(runId)) ledger.waiting.push(runId);
    return;
  }
  baselines.set(slot, absoluteUsage(baseline));
  ledger.owner = runId;
}

function ledgerFor(sessionId: string): { owner?: string; waiting: string[] } {
  const current = ledgers.get(sessionId);
  if (current) return current;
  const created = { waiting: [] as string[] };
  ledgers.set(sessionId, created);
  return created;
}

function releaseIfOwner(sessionId: string, runId: string, totals: RunUsage): void {
  const ledger = ledgers.get(sessionId);
  if (!ledger) return;
  ledger.waiting = ledger.waiting.filter((id) => id !== runId);
  if (ledger.owner !== runId) return;
  while (ledger.waiting.length > 0) {
    const next = ledger.waiting.shift();
    if (!next || unmeasured.has(runSlot(sessionId, next))) continue;
    ledger.owner = next;
    baselines.set(runSlot(sessionId, next), totals);
    return;
  }
  ledger.owner = undefined;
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
  for (const slot of settled) {
    if (slot.startsWith(prefix)) settled.delete(slot);
  }
  for (const slot of unmeasured) {
    if (slot.startsWith(prefix)) unmeasured.delete(slot);
  }
  ledgers.delete(sessionId);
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
    // A smaller total is a reset, not this run's share of the session.
    if (diff > 0) delta[key] = diff;
  }
  return runUsage(delta);
}
