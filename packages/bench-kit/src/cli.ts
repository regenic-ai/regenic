export function parseFlagArgs(argv: readonly string[]): Record<string, string> {
  const values: Record<string, string> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--") {
      continue;
    }
    if (!token || !token.startsWith("--")) {
      throw new Error(`Unexpected argument ${token ?? ""}`);
    }
    const key = token.slice(2);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`Missing value for --${key}`);
    }
    values[key] = value;
    index += 1;
  }
  return values;
}

export function integerOption(
  values: Record<string, string>,
  name: string,
  fallback: number,
  min = 1,
): number {
  if (values[name] === undefined) {
    return fallback;
  }
  const value = Number(values[name]);
  if (!Number.isSafeInteger(value) || value < min) {
    throw new Error(`Invalid --${name}`);
  }
  return value;
}

export function integerList(
  value: string | undefined,
  fallback: readonly number[],
  min = 1,
  max = 1_000_000,
): number[] {
  if (value === undefined) {
    return [...fallback];
  }
  const numbers = value.split(",").map((item) => Number(item));
  if (numbers.some((item) => !Number.isSafeInteger(item) || item < min || item > max)) {
    throw new Error("Invalid integer list");
  }
  return numbers;
}

export function benchProfile(values: Record<string, string> = {}): "ci" | "nightly" {
  const raw = values.profile ?? process.env.REGENIC_BENCH_PROFILE ?? "ci";
  if (raw !== "ci" && raw !== "nightly") {
    throw new Error("REGENIC_BENCH_PROFILE must be ci or nightly");
  }
  return raw;
}
