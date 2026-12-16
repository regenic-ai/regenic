import { createHash } from "node:crypto";
import type { PluginEntry } from "./types";

export interface PluginSnapshotEntry {
  version: string;
  enabled: boolean;
  source: string;
}

export type PluginSnapshot = Record<string, PluginSnapshotEntry>;

function snapshotValues(entry: PluginSnapshotEntry): [string, boolean, string] {
  return [entry.version, entry.enabled, entry.source];
}

/** Project desired configuration by default, or the state before pending changes. */
export function pluginSnapshot(entries: Record<string, PluginEntry>, desired = true): PluginSnapshot {
  return Object.fromEntries(Object.keys(entries).sort().flatMap((id) => {
    const entry = entries[id];
    if (entry.uninstalled || (desired && entry.pending?.action === "uninstall")) return [];
    const source = desired ? entry.source : entry.pending?.previous_source ?? entry.source;
    const orderedSource = Object.fromEntries(Object.keys(source).sort().map((key) => [
      key, source[key as keyof typeof source],
    ]));
    return [[id, {
      version: desired ? entry.pending?.to ?? entry.version : entry.version,
      enabled: entry.enabled,
      source: JSON.stringify(orderedSource),
    }]];
  }));
}

export function pluginRevision(snapshot: PluginSnapshot): string {
  const values = Object.keys(snapshot).sort().map((id) => [id, ...snapshotValues(snapshot[id])]);
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

export function changedPlugins(before: PluginSnapshot, after: PluginSnapshot): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].sort().filter((id) => {
    if (!Object.hasOwn(before, id) || !Object.hasOwn(after, id)) return true;
    const left = before[id];
    const right = after[id];
    return left.version !== right.version || left.enabled !== right.enabled || left.source !== right.source;
  });
}
