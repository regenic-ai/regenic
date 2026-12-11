import type { SyncCatalogMember } from "@regenic/domain";

const NOW = "2026-09-21T00:00:00.000Z";

export function catalogMember(index: number, now = NOW): SyncCatalogMember {
  return {
    installation_id: "install-1",
    stream_key: `channel:C${index}`,
    thread_id: `slack:C${index}`,
    generation: 1,
    discovered_at: now,
    last_seen_at: now,
  };
}

export function catalogMembers(count: number, now = NOW): SyncCatalogMember[] {
  return Array.from({ length: count }, (_, index) => catalogMember(index, now));
}
