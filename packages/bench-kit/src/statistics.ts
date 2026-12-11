export interface LatencyStats {
  samples: number;
  mean_ms: number;
  p50_ms: number;
  p95_ms: number;
  p99_ms: number;
  max_ms: number;
  /** Median absolute deviation from p50. */
  mad_ms: number;
  /** Population standard deviation divided by the mean. */
  cv: number;
}

export function latencyStats(values: number[]): LatencyStats {
  if (values.length === 0) throw new Error("Latency sample set is empty");
  const sorted = [...values].sort((left, right) => left - right);
  const percentile = (fraction: number): number =>
    sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)] ?? 0;
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const center = percentile(0.5);
  const deviations = values.map((value) => Math.abs(value - center)).sort((left, right) => left - right);
  const mad = deviations[Math.min(deviations.length - 1, Math.ceil(deviations.length * 0.5) - 1)] ?? 0;
  const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;
  const cv = mean === 0 ? 0 : Math.sqrt(variance) / Math.abs(mean);
  return {
    samples: values.length,
    mean_ms: roundMs(mean),
    p50_ms: roundMs(center),
    p95_ms: roundMs(percentile(0.95)),
    p99_ms: roundMs(percentile(0.99)),
    max_ms: roundMs(sorted[sorted.length - 1] ?? 0),
    mad_ms: roundMs(mad),
    cv: roundMs(cv),
  };
}

export function latencyRatio(scoped: LatencyStats, unscoped: LatencyStats): number {
  return roundMs(scoped.p50_ms / Math.max(unscoped.p50_ms, 0.001));
}

/** Operations completed per second from a wall-clock interval. */
export function throughputPerSecond(operations: number, elapsedMs: number): number {
  if (!Number.isFinite(operations) || operations < 0) {
    throw new Error("Throughput needs a non-negative operation count");
  }
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) {
    throw new Error("Throughput needs a non-negative elapsed time");
  }
  return Number(((operations / Math.max(elapsedMs, 0.001)) * 1000).toFixed(3));
}

export function roundMs(value: number): number {
  return Number(value.toFixed(3));
}
