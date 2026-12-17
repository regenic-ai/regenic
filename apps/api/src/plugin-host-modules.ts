import Module, { createRequire } from "node:module";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";

/**
 * Modules the kernel lends to every installed Regenic plugin. They are the
 * host boundary: classes such as ChannelDriverError must keep one identity,
 * and the contract the plugin calls must be the kernel's. An older package
 * may still bundle its own copy; loading that copy would freeze a stale API.
 */
export const HOST_MODULES = ["@regenic/connector-contract", "@regenic/plugin-host"] as const;

type ResolveFilename = (
  request: string,
  parent: { filename?: string | null } | null | undefined,
  isMain: boolean,
  options?: unknown,
) => string;

const kernelRequire = createRequire(__filename);
const roots = new Set<string>();
const lentByPackageDir = new Map<string, Set<string> | null>();
let installed = false;

/** Lends HOST_MODULES to plugins under `pluginDir`. Safe to call more than once. */
export function shareHostModules(pluginDir: string | null | undefined): void {
  if (!pluginDir) {
    return;
  }
  roots.add(canonical(pluginDir));
  if (installed) {
    return;
  }
  installed = true;
  const moduleWithResolve = Module as unknown as { _resolveFilename: ResolveFilename };
  const original = moduleWithResolve._resolveFilename;
  moduleWithResolve._resolveFilename = function resolveFilename(request, parent, isMain, options) {
    const host = hostModuleOf(request);
    const from = parent?.filename;
    if (host && from && lentTo(from)?.has(host)) {
      return kernelRequire.resolve(request);
    }
    return original.call(this, request, parent, isMain, options);
  };
}

function hostModuleOf(request: string): string | undefined {
  return HOST_MODULES.find((name) => request === name || request.startsWith(`${name}/`));
}

/** Host modules lent to the Regenic plugin that owns `file`, if it is one. */
function lentTo(file: string): Set<string> | null {
  const real = canonical(file);
  if (![...roots].some((root) => real.startsWith(`${root}${path.sep}`))) {
    return null;
  }
  let dir = path.dirname(real);
  while (true) {
    const cached = lentByPackageDir.get(dir);
    if (cached !== undefined) {
      return cached;
    }
    const manifest = readManifest(dir);
    if (manifest?.regenic?.plugin === true) {
      const lent = new Set<string>(HOST_MODULES);
      lentByPackageDir.set(dir, lent);
      return lent;
    }
    const parent = path.dirname(dir);
    if (parent === dir || ![...roots].some((root) => parent.startsWith(root))) {
      return null;
    }
    dir = parent;
  }
}

function readManifest(dir: string): {
  regenic?: { plugin?: boolean };
} | null {
  try {
    return JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  } catch {
    return null;
  }
}

function canonical(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

const kernelVersions = new Map<string, string>();

/** Versions of HOST_MODULES resolved from the kernel, not from a plugin. */
export function kernelHostVersions(): Record<string, string> {
  const versions: Record<string, string> = {};
  for (const name of HOST_MODULES) {
    let version = kernelVersions.get(name);
    if (!version) {
      version = packageVersion(name);
      kernelVersions.set(name, version);
    }
    versions[name] = version;
  }
  return versions;
}

/**
 * The contract package does not export `./package.json`. Resolve its entry,
 * then walk up to the manifest that owns that file.
 */
function packageVersion(name: string): string {
  let dir = path.dirname(kernelRequire.resolve(name));
  while (true) {
    const manifest = readManifestFile(dir);
    if (manifest?.name === name) return manifest.version ?? "0.0.0";
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new Error(`Kernel host module ${name} has no package version`);
    }
    dir = parent;
  }
}

function readManifestFile(dir: string): { name?: string; version?: string } | null {
  try {
    return JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as {
      name?: string;
      version?: string;
    };
  } catch {
    return null;
  }
}

/**
 * Peer range the plugin declared for a host module, or its dependency range
 * when an older package still lists the module there. Empty when undeclared.
 */
export function unmetHostRange(
  declared: {
    peerDependencies?: Record<string, string>;
    dependencies?: Record<string, string>;
  } | null | undefined,
  versions: Readonly<Record<string, string>>,
): string | undefined {
  if (!declared) return undefined;
  for (const name of HOST_MODULES) {
    const range = declared.peerDependencies?.[name] ?? declared.dependencies?.[name];
    if (!range?.trim()) continue;
    const version = versions[name];
    if (!version) return `${name} is not provided by the kernel`;
    if (!hostRangeSatisfied(version, range)) {
      return `${name}@${version} does not satisfy ${range}`;
    }
  }
  return undefined;
}

/** True when `version` satisfies an npm range the plugin can declare. */
export function hostRangeSatisfied(version: string, range: string): boolean {
  const trimmed = range.trim();
  if (
    trimmed === "" || trimmed === "*" || trimmed === "x" ||
    /^(workspace|file|link|portal):/.test(trimmed)
  ) {
    return true;
  }
  return trimmed.split("||").some((part) =>
    part.trim().split(/\s+/).filter(Boolean).every((comparator) =>
      comparatorSatisfied(version, comparator)));
}

type VersionParts = [number, number, number, string];

function comparatorSatisfied(version: string, comparator: string): boolean {
  if (comparator === "*" || comparator === "x") return true;
  const actual = parseVersion(version);
  if (!actual) return false;
  const caret = /^\^v?(\d+)\.(\d+)\.(\d+)/.exec(comparator);
  if (caret) {
    const base: VersionParts = [Number(caret[1]), Number(caret[2]), Number(caret[3]), ""];
    if (compareVersions(actual, base) < 0) return false;
    const upper: VersionParts = caret[1] !== "0"
      ? [Number(caret[1]) + 1, 0, 0, ""]
      : caret[2] !== "0"
        ? [0, Number(caret[2]) + 1, 0, ""]
        : [0, 0, Number(caret[3]) + 1, ""];
    return compareVersions(actual, upper) < 0;
  }
  const tilde = /^~v?(\d+)\.(\d+)\.(\d+)/.exec(comparator);
  if (tilde) {
    const base: VersionParts = [Number(tilde[1]), Number(tilde[2]), Number(tilde[3]), ""];
    const upper: VersionParts = [Number(tilde[1]), Number(tilde[2]) + 1, 0, ""];
    return compareVersions(actual, base) >= 0 && compareVersions(actual, upper) < 0;
  }
  const op = /^(>=|<=|>|<|=)?v?(\d+)\.(\d+)\.(\d+)/.exec(comparator);
  if (!op) return false;
  const base: VersionParts = [Number(op[2]), Number(op[3]), Number(op[4]), ""];
  const order = compareVersions(actual, base);
  switch (op[1] ?? "=") {
    case ">": return order > 0;
    case ">=": return order >= 0;
    case "<": return order < 0;
    case "<=": return order <= 0;
    default: return order === 0;
  }
}

function parseVersion(input: string): VersionParts | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(input.trim());
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3]), match[4] ?? ""];
}

function compareVersions(left: VersionParts, right: VersionParts): number {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1;
  }
  if (left[3] === right[3]) return 0;
  if (!left[3]) return 1;
  if (!right[3]) return -1;
  return left[3] < right[3] ? -1 : 1;
}
