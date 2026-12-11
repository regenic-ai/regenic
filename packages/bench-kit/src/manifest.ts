import type { TrackedStat } from "./report";

export const MANIFEST_FILENAME = "bench.manifest.json";

export interface BenchManifestEntry {
  id: string;
  script: string;
  tolerance?: number;
  baseline?: string;
  /** Nightly sample count. Unstable benches use fewer samples and a confirmation rerun. */
  samples?: number;
  /** 2 means a measurement failure is rerun once and blocks only if it fails again. */
  confirm?: number;
  track?: TrackedStat[];
}

export interface BenchManifest {
  package: string;
  benches: BenchManifestEntry[];
}

export function parseBenchManifest(value: unknown): BenchManifest {
  if (!isRecord(value)) {
    throw new Error("Benchmark manifest must be an object");
  }
  const pkg = value.package;
  if (typeof pkg !== "string" || !pkg.startsWith("@regenic/")) {
    throw new Error("Benchmark manifest needs a @regenic/ package name");
  }
  if (!Array.isArray(value.benches) || value.benches.length === 0) {
    throw new Error("Benchmark manifest needs at least one bench");
  }
  return {
    package: pkg,
    benches: value.benches.map((entry, index) => parseEntry(entry, index)),
  };
}

function parseEntry(value: unknown, index: number): BenchManifestEntry {
  if (!isRecord(value)) {
    throw new Error(`Benchmark manifest entry ${index} must be an object`);
  }
  if (typeof value.id !== "string" || !value.id.trim()) {
    throw new Error(`Benchmark manifest entry ${index} needs an id`);
  }
  if (typeof value.script !== "string" || !value.script.trim()) {
    throw new Error(`Benchmark ${value.id} needs a script`);
  }
  const entry: BenchManifestEntry = {
    id: value.id.trim(),
    script: value.script.trim(),
  };
  if (value.tolerance !== undefined) {
    if (typeof value.tolerance !== "number" || !Number.isFinite(value.tolerance) || value.tolerance < 0) {
      throw new Error(`Benchmark ${entry.id} has an invalid tolerance`);
    }
    entry.tolerance = value.tolerance;
  }
  if (value.baseline !== undefined) {
    if (typeof value.baseline !== "string" || !value.baseline.trim()) {
      throw new Error(`Benchmark ${entry.id} has an invalid baseline path`);
    }
    entry.baseline = value.baseline.trim();
  }
  if (value.samples !== undefined) {
    const samples = value.samples;
    if (typeof samples !== "number" || !Number.isSafeInteger(samples) || samples < 1) {
      throw new Error(`Benchmark ${entry.id} has an invalid sample count`);
    }
    entry.samples = samples;
  }
  if (value.confirm !== undefined) {
    if (value.confirm !== 1 && value.confirm !== 2) {
      throw new Error(`Benchmark ${entry.id} confirm must be 1 or 2`);
    }
    entry.confirm = value.confirm;
  }
  if (value.track !== undefined) {
    if (!Array.isArray(value.track)) {
      throw new Error(`Benchmark ${entry.id} track must be an array`);
    }
    entry.track = value.track.map((stat, statIndex) => parseTrack(stat, entry.id, statIndex));
  }
  return entry;
}

function parseTrack(value: unknown, id: string, index: number): TrackedStat {
  if (!isRecord(value) || typeof value.path !== "string" || !value.path.trim()) {
    throw new Error(`Benchmark ${id} track ${index} needs a path`);
  }
  const kinds = ["latency", "throughput", "ratio", "max", "min", "exact", "curve"];
  if (typeof value.kind !== "string" || !kinds.includes(value.kind)) {
    throw new Error(`Benchmark ${id} track ${index} kind must be ${kinds.join(", ")}`);
  }
  const stat: TrackedStat = { path: value.path.trim(), kind: value.kind as TrackedStat["kind"] };
  if (value.limit !== undefined) {
    if (typeof value.limit !== "number" || !Number.isFinite(value.limit)) {
      throw new Error(`Benchmark ${id} track ${index} has an invalid limit`);
    }
    stat.limit = value.limit;
  }
  if (value.latency !== undefined) {
    if (typeof value.latency !== "string" || !value.latency.trim()) {
      throw new Error(`Benchmark ${id} track ${index} has an invalid latency path`);
    }
    stat.latency = value.latency.trim();
  }
  if (value.size !== undefined) {
    if (typeof value.size !== "string" || !value.size.trim()) {
      throw new Error(`Benchmark ${id} track ${index} has an invalid size field`);
    }
    stat.size = value.size.trim();
  }
  if ((stat.kind === "max" || stat.kind === "min" || stat.kind === "exact") && stat.limit === undefined) {
    throw new Error(`Benchmark ${id} track ${index} needs a limit`);
  }
  if (stat.kind === "curve" && (!stat.latency || !stat.size || stat.limit === undefined || stat.limit <= 0)) {
    throw new Error(`Benchmark ${id} track ${index} curve needs latency, size, and a positive limit`);
  }
  return stat;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
