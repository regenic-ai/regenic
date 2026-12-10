const SHELLS = new Set(["sh", "bash", "zsh", "cmd", "command", "powershell", "pwsh"]);

export interface RequirementResult {
  id: string;
  ok: boolean;
  status: "met" | "unmet" | "uncheckable" | "rejected";
  hint?: string;
}

export interface CommandExecutor {
  (file: string, args: string[]): Promise<{ code: number | null; stdout: string }>;
}

export interface RegisteredCheck {
  command: string;
  args: string[];
}

export function validateRequirements(requirements: unknown): string | null {
  if (requirements === undefined) {
    return null;
  }
  if (!Array.isArray(requirements)) {
    return "requirements must be an array";
  }
  for (const item of requirements) {
    if (!item || typeof item !== "object") {
      return "requirement must be an object";
    }
    const record = item as Record<string, unknown>;
    if ("check" in record) {
      return "plugins cannot supply command arguments";
    }
    if (record.type === "command") {
      const name = record.name;
      if (typeof name !== "string" || !commandNameAllowed(name)) {
        return "command name is not allowed";
      }
    }
  }
  return null;
}

export async function runRequirements(
  requirements: unknown,
  executor: CommandExecutor,
  registered: Record<string, RegisteredCheck>,
  options: { timeoutMs?: number; nodeVersion?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<RequirementResult[]> {
  const invalid = validateRequirements(requirements);
  if (invalid) {
    return [{ id: "manifest", ok: false, status: "rejected", hint: invalid }];
  }
  if (!Array.isArray(requirements)) {
    return [];
  }
  const results: RequirementResult[] = [];
  for (const item of requirements) {
    const record = item as Record<string, unknown>;
    const hint = typeof record.hint === "string" ? record.hint : undefined;
    if (record.type === "node") {
      const actual = options.nodeVersion ?? process.versions.node;
      const met = versionMatches(actual, record.version);
      results.push({ id: "node", ok: met, status: met ? "met" : "unmet", hint });
      continue;
    }
    if (record.type === "command" && typeof record.name === "string") {
      if (!commandNameAllowed(record.name)) {
        results.push({ id: record.name, ok: false, status: "rejected", hint });
        continue;
      }
      const ran = await runWithTimeout(
        executor(record.name, ["--version"]),
        options.timeoutMs ?? 5_000,
      );
      if (!ran) {
        results.push({ id: record.name, ok: false, status: "unmet", hint });
        continue;
      }
      const found = firstSemver(ran.stdout);
      const met = ran.code === 0 && found !== null && versionMatches(found, record.version);
      results.push({ id: record.name, ok: met, status: met ? "met" : "unmet", hint });
      continue;
    }
    if (record.type === "check" && typeof record.id === "string") {
      const known = registered[record.id];
      if (!known) {
        results.push({ id: record.id, ok: false, status: "uncheckable", hint });
        continue;
      }
      const ran = await executor(known.command, known.args);
      results.push({
        id: record.id,
        ok: ran.code === 0,
        status: ran.code === 0 ? "met" : "unmet",
        hint,
      });
      continue;
    }
    results.push({
      id: String(record.type ?? "unknown"),
      ok: false,
      status: "uncheckable",
      hint,
    });
  }
  return results;
}

async function runWithTimeout(
  work: Promise<{ code: number | null; stdout: string }>,
  timeoutMs: number,
): Promise<{ code: number | null; stdout: string } | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  const result = await Promise.race([work.then((value) => value), timeout]);
  if (timer) {
    clearTimeout(timer);
  }
  return result;
}

function commandNameAllowed(name: string): boolean {
  return !name.includes("/") && !name.includes("\\") && !name.includes("..") && !SHELLS.has(name);
}

function firstSemver(text: string): string | null {
  return text.match(/\d+\.\d+\.\d+/)?.[0] ?? null;
}

function versionMatches(actual: string, expected: unknown): boolean {
  if (typeof expected !== "string" || expected.trim() === "") {
    return true;
  }
  const match = expected.trim().match(/^>=\s*(\d+\.\d+\.\d+)$/);
  if (!match?.[1]) {
    return actual === expected.trim();
  }
  return compareSemver(actual, match[1]) >= 0;
}

function compareSemver(left: string, right: string): number {
  const a = left.split(".").map((part) => Number(part));
  const b = right.split(".").map((part) => Number(part));
  for (let index = 0; index < 3; index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff !== 0) {
      return diff;
    }
  }
  return 0;
}
