import { arch, cpus, platform, totalmem } from "node:os";

export interface BenchEnvironment {
  platform: string;
  arch: string;
  node: string;
  cpu: string | undefined;
  logical_cpus: number;
  total_memory_bytes: number;
}

export function benchEnvironment(): BenchEnvironment {
  return {
    platform: platform(),
    arch: arch(),
    node: process.version,
    cpu: cpus()[0]?.model,
    logical_cpus: cpus().length,
    total_memory_bytes: totalmem(),
  };
}

export function peakRss(current: number): number {
  return Math.max(current, process.memoryUsage().rss);
}
