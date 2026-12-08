export interface LatencyStats {
  samples: number;
  mean_ms: number;
  p50_ms: number;
  p95_ms: number;
  p99_ms: number;
  max_ms: number;
}

export function latencyStats(values: number[]): LatencyStats {
  if (values.length === 0) throw new Error("Latency sample set is empty");
  const sorted = [...values].sort((left, right) => left - right);
  const percentile = (fraction: number): number =>
    sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)] ?? 0;
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  return {
    samples: values.length,
    mean_ms: roundMs(mean),
    p50_ms: roundMs(percentile(0.5)),
    p95_ms: roundMs(percentile(0.95)),
    p99_ms: roundMs(percentile(0.99)),
    max_ms: roundMs(sorted[sorted.length - 1] ?? 0),
  };
}

export function latencyRatio(scoped: LatencyStats, unscoped: LatencyStats): number {
  return roundMs(scoped.p50_ms / Math.max(unscoped.p50_ms, 0.001));
}

function roundMs(value: number): number {
  return Number(value.toFixed(3));
}
