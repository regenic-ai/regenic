import Module, { createRequire } from "node:module";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";

/**
 * Modules the kernel lends to installed plugins. A plugin that lists one of
 * these under `peerDependencies` gets the kernel's own copy, so classes such
 * as ChannelDriverError keep their identity across the plugin boundary.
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
const peersByPackageDir = new Map<string, Set<string> | null>();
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
    if (host && from && peersOf(from)?.has(host)) {
      return kernelRequire.resolve(request);
    }
    return original.call(this, request, parent, isMain, options);
  };
}

function hostModuleOf(request: string): string | undefined {
  return HOST_MODULES.find((name) => request === name || request.startsWith(`${name}/`));
}

/** Peer host modules declared by the installed plugin that owns `file`, if any. */
function peersOf(file: string): Set<string> | null {
  const real = canonical(file);
  if (![...roots].some((root) => real.startsWith(`${root}${path.sep}`))) {
    return null;
  }
  let dir = path.dirname(real);
  while (true) {
    const cached = peersByPackageDir.get(dir);
    if (cached !== undefined) {
      return cached;
    }
    const manifest = readManifest(dir);
    if (manifest) {
      const peers = manifest.regenic?.plugin === true
        ? new Set(Object.keys(manifest.peerDependencies ?? {}).filter((name) => hostModuleOf(name) === name))
        : null;
      peersByPackageDir.set(dir, peers);
      if (peers || manifest.regenic?.plugin === true) {
        return peers;
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir || ![...roots].some((root) => parent.startsWith(root))) {
      return null;
    }
    dir = parent;
  }
}

function readManifest(dir: string): {
  peerDependencies?: Record<string, string>;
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
