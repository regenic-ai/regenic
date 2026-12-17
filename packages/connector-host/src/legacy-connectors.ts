import { createRequire } from "node:module";

let nodeRequire: NodeRequire = createRequire(__filename);

/** Resolve legacy @regenicapi/* packages from the kernel app (e.g. apps/api/package.json). */
export function configureLegacyConnectorResolution(kernelEntryPath: string): void {
  nodeRequire = createRequire(kernelEntryPath);
}

export function legacyConnectorModule(
  spec: string,
): Record<string, unknown> | null {
  try {
    return nodeRequire(spec) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function legacyExport<T>(spec: string, exportName: string): T | null {
  const mod = legacyConnectorModule(spec);
  if (!mod) {
    return null;
  }
  const value = mod[exportName];
  return value == null ? null : (value as T);
}