export interface Clock {
  nowMs(): number;
  nowIso(): string;
}

export function systemClock(): Clock {
  return {
    nowMs: () => Date.now(),
    nowIso: () => new Date().toISOString(),
  };
}

export interface MemoryClock extends Clock {
  advance(ms: number): void;
}

export function memoryClock(startMs = Date.parse("2026-09-21T00:00:00.000Z")): MemoryClock {
  if (!Number.isFinite(startMs)) {
    throw new Error("Memory clock needs a finite start time");
  }
  let current = startMs;
  return {
    nowMs: () => current,
    nowIso: () => new Date(current).toISOString(),
    advance(ms: number) {
      if (!Number.isFinite(ms) || ms < 0) {
        throw new Error("Memory clock can only advance by a non-negative amount");
      }
      current += ms;
    },
  };
}
