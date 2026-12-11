import { writeFileSync } from "node:fs";
import { benchEnvironment, type BenchEnvironment } from "./environment";

export const BENCH_SCHEMA_VERSION = "1.0" as const;

export interface BenchReport<
  W extends Record<string, unknown> = Record<string, unknown>,
  M extends Record<string, unknown> = Record<string, unknown>,
> {
  schema_version: typeof BENCH_SCHEMA_VERSION;
  benchmark: string;
  source_sha?: string;
  environment: BenchEnvironment;
  workload: W;
  measurements: M;
  limitations: string[];
}

export type TrackedKind =
  | "latency"
  | "throughput"
  | "ratio"
  | "max"
  | "min"
  | "exact"
  | "curve";

export interface TrackedStat {
  path: string;
  kind: TrackedKind;
  /** Cap for `max`, floor for `min`, required value for `exact`, size slack for `curve`. */
  limit?: number;
  /** Dot path of latency inside each curve point. */
  latency?: string;
  /** Field on each curve point that holds the workload size. */
  size?: string;
}

export interface Regression {
  path: string;
  kind: TrackedKind;
  baseline: number;
  current: number;
  ratio: number;
}

export interface CompareResult {
  ok: boolean;
  skipped?: string;
  mismatch?: string;
  regressions: Regression[];
}

export function benchReport<
  W extends Record<string, unknown>,
  M extends Record<string, unknown>,
>(input: {
  benchmark: string;
  workload: W;
  measurements: M;
  limitations: string[];
  environment?: BenchEnvironment;
  source_sha?: string;
}): BenchReport<W, M> {
  const sourceSha = input.source_sha ?? process.env.REGENIC_SOURCE_SHA;
  return {
    schema_version: BENCH_SCHEMA_VERSION,
    benchmark: input.benchmark,
    ...(sourceSha ? { source_sha: sourceSha } : {}),
    environment: input.environment ?? benchEnvironment(),
    workload: input.workload,
    measurements: input.measurements,
    limitations: input.limitations,
  };
}

export function writeBenchReport(report: BenchReport, outputPath?: string): string {
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (outputPath) {
    writeFileSync(outputPath, text);
  } else {
    process.stdout.write(text);
  }
  return text;
}

export interface LatencyDispersion {
  max_cv: number;
  max_mad_ms: number;
  /** True when some series is both relatively and absolutely scattered. */
  noisy: boolean;
}

export function latencyDispersion(report: unknown): LatencyDispersion {
  let maxCv = 0;
  let maxMad = 0;
  walkDispersion(report, (cv, mad) => {
    if (cv > maxCv) maxCv = cv;
    if (mad > maxMad) maxMad = mad;
  });
  return {
    max_cv: Number(maxCv.toFixed(3)),
    max_mad_ms: Number(maxMad.toFixed(3)),
    noisy: maxCv >= 0.5 && maxMad >= 1,
  };
}

function walkDispersion(value: unknown, visit: (cv: number, mad: number) => void): void {
  if (value === null || typeof value !== "object") return;
  if (isLatencySpread(value)) {
    visit(value.cv, value.mad_ms);
  }
  for (const child of Object.values(value)) {
    walkDispersion(child, visit);
  }
}

function isLatencySpread(value: object): value is { cv: number; mad_ms: number } {
  const record = value as { samples?: unknown; cv?: unknown; mad_ms?: unknown };
  return typeof record.samples === "number"
    && typeof record.cv === "number"
    && Number.isFinite(record.cv)
    && typeof record.mad_ms === "number"
    && Number.isFinite(record.mad_ms);
}

export function valueAtPath(value: unknown, path: string): unknown {
  if (!path.trim()) {
    throw new Error("Tracked path is empty");
  }
  let current = value;
  for (const segment of path.split(".")) {
    if (current === null || current === undefined || typeof current !== "object") {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

const BASELINE_KINDS = new Set<TrackedKind>(["latency", "throughput", "ratio"]);

export function benchIdentityMismatch(current: unknown, baseline: unknown): string | undefined {
  if (!hasBenchIdentity(current) || !hasBenchIdentity(baseline)) {
    return undefined;
  }
  if (current.benchmark !== baseline.benchmark) {
    return `benchmark ${String(baseline.benchmark)} vs ${String(current.benchmark)}`;
  }
  if (canonicalJson(current.workload) !== canonicalJson(baseline.workload)) {
    return "workload";
  }
  const left = current.environment;
  const right = baseline.environment;
  if (left.platform !== right.platform || left.arch !== right.arch) {
    return "platform";
  }
  if (nodeMajor(left.node) !== nodeMajor(right.node)) {
    return "node";
  }
  return undefined;
}

export function compareTracked(
  current: unknown,
  baseline: unknown,
  track: readonly TrackedStat[],
  tolerance: number,
): CompareResult {
  if (!Number.isFinite(tolerance) || tolerance < 0) {
    throw new Error("Compare tolerance must be a non-negative number");
  }
  const mismatch = benchIdentityMismatch(current, baseline);
  if (mismatch) {
    return { ok: false, mismatch, regressions: [] };
  }
  const regressions: Regression[] = [];
  for (const stat of track) {
    const regression = BASELINE_KINDS.has(stat.kind)
      ? baselineRegression(current, baseline, stat, tolerance)
      : intrinsicRegression(current, stat);
    if (regression) regressions.push(regression);
  }
  return { ok: regressions.length === 0, regressions };
}

function baselineRegression(
  current: unknown,
  baseline: unknown,
  stat: TrackedStat,
  tolerance: number,
): Regression | undefined {
  const left = valueAtPath(current, stat.path);
  const right = valueAtPath(baseline, stat.path);
  if (!isFiniteNumber(left) || !isFiniteNumber(right)) {
    return missingRegression(stat, left, right);
  }
  const ratio = left / Math.max(right, 0.001);
  const failed = stat.kind === "throughput"
    ? left < right * (1 - tolerance)
    : left > right * (1 + tolerance);
  if (!failed) return undefined;
  return {
    path: stat.path,
    kind: stat.kind,
    baseline: right,
    current: left,
    ratio: Number(ratio.toFixed(3)),
  };
}

function intrinsicRegression(current: unknown, stat: TrackedStat): Regression | undefined {
  if (stat.kind === "curve") {
    return curveRegression(current, stat);
  }
  const left = valueAtPath(current, stat.path);
  if (!isFiniteNumber(left) || !isFiniteNumber(stat.limit)) {
    return missingRegression(stat, left, stat.limit);
  }
  const failed = stat.kind === "exact"
    ? left !== stat.limit
    : stat.kind === "max"
      ? left > stat.limit
      : left < stat.limit;
  if (!failed) return undefined;
  return {
    path: stat.path,
    kind: stat.kind,
    baseline: stat.limit,
    current: left,
    ratio: Number((left / Math.max(Math.abs(stat.limit), 0.001)).toFixed(3)),
  };
}

function curveRegression(current: unknown, stat: TrackedStat): Regression | undefined {
  const points = valueAtPath(current, stat.path);
  if (!Array.isArray(points) || !stat.latency || !stat.size || !isFiniteNumber(stat.limit) || stat.limit <= 0) {
    return missingRegression(stat, points, stat.limit);
  }
  if (points.length < 2) return undefined;
  for (let index = 0; index < points.length - 1; index += 1) {
    const leftSize = valueAtPath(points[index], stat.size);
    const rightSize = valueAtPath(points[index + 1], stat.size);
    const leftLatency = valueAtPath(points[index], stat.latency);
    const rightLatency = valueAtPath(points[index + 1], stat.latency);
    if (!isFiniteNumber(leftSize) || !isFiniteNumber(rightSize) || leftSize <= 0 || rightSize <= 0
      || !isFiniteNumber(leftLatency) || !isFiniteNumber(rightLatency)) {
      return missingRegression(stat, rightLatency, leftLatency);
    }
    const sizeRatio = rightSize / leftSize;
    const latencyRatio = rightLatency / Math.max(leftLatency, 0.001);
    const allowed = sizeRatio * stat.limit;
    if (latencyRatio > allowed) {
      return {
        path: stat.path,
        kind: "curve",
        baseline: Number(allowed.toFixed(3)),
        current: Number(latencyRatio.toFixed(3)),
        ratio: Number((latencyRatio / Math.max(allowed, 0.001)).toFixed(3)),
      };
    }
  }
  return undefined;
}

function missingRegression(stat: TrackedStat, current: unknown, baseline: unknown): Regression {
  return {
    path: stat.path,
    kind: stat.kind,
    baseline: typeof baseline === "number" ? baseline : Number.NaN,
    current: typeof current === "number" ? current : Number.NaN,
    ratio: Number.NaN,
  };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function hasBenchIdentity(value: unknown): value is {
  benchmark: string;
  workload: unknown;
  environment: { platform: string; arch: string; node: string };
} {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const environment = record.environment;
  return typeof record.benchmark === "string"
    && record.workload !== null
    && typeof record.workload === "object"
    && environment !== null
    && typeof environment === "object"
    && !Array.isArray(environment)
    && typeof (environment as { platform?: unknown }).platform === "string"
    && typeof (environment as { arch?: unknown }).arch === "string"
    && typeof (environment as { node?: unknown }).node === "string";
}

function nodeMajor(version: string): string {
  return /^v(\d+)/.exec(version)?.[1] ?? version;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>).sort().map((key) => [
        key,
        canonicalize((value as Record<string, unknown>)[key]),
      ]),
    );
  }
  return value;
}
