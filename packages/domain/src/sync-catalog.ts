import type {
  ApplySyncCatalogPageInput,
  NoteSyncCatalogStreamInput,
  SyncCatalogMember,
  SyncCatalogSnapshot,
  SyncCatalogView,
  SyncDirectoryMember,
  SyncStreamState,
} from "./sync-contracts";
import { SYNC_CATALOG_STREAM } from "./sync-contracts";

export function emptySyncCatalog(installationId: string): SyncCatalogView {
  return { members: [], catalog: null };
}

/**
 * Apply one directory page.
 * `complete` ends the round. A page that is not the whole directory only
 * upserts. A new census starts when `replaces` marks a full snapshot, or
 * when an idle catalog receives an unfinished page. Members from the
 * previous generation stay until that census completes, then they are pruned.
 */
export function applySyncCatalogMembers(
  current: SyncCatalogView,
  input: ApplySyncCatalogPageInput,
  options: {
    /**
     * Keep unchanged member objects instead of copying them. Only for a caller
     * that never edits or hands out the objects in `current`.
     */
    reuse?: boolean;
  } = {},
): SyncCatalogView {
  const { starting, generation } = syncCatalogPageGeneration(current.catalog, input);
  const byKey = new Map<string, SyncCatalogMember>();
  for (const member of current.members) {
    byKey.set(member.stream_key, options.reuse ? member : { ...member });
  }
  for (const incoming of input.members) {
    const streamKey = incoming.stream_key.trim();
    if (!streamKey) {
      continue;
    }
    byKey.set(streamKey, syncCatalogMemberSeen(byKey.get(streamKey), incoming, input, generation));
  }
  let members = [...byKey.values()];
  if (input.complete) {
    members = members.filter((member) => member.generation === generation);
  }
  return { members, catalog: syncCatalogSnapshotAfterPage(input, generation) };
}

/** The census generation one directory page writes into. */
export function syncCatalogPageGeneration(
  catalog: SyncCatalogSnapshot | null | undefined,
  input: Pick<ApplySyncCatalogPageInput, "replaces" | "complete">,
): { starting: boolean; generation: number } {
  const starting =
    input.replaces === true ||
    (!catalog?.cursor && input.complete !== true);
  const generation = starting
    ? (catalog?.generation ?? 0) + 1
    : catalog?.generation ?? 1;
  return { starting, generation };
}

/** The stored snapshot after one directory page. */
export function syncCatalogSnapshotAfterPage(
  input: ApplySyncCatalogPageInput,
  generation: number,
): SyncCatalogSnapshot {
  return {
    installation_id: input.installation_id,
    ...(input.complete || !input.next_cursor
      ? {}
      : { cursor: input.next_cursor }),
    complete: input.complete === true,
    generation,
    updated_at: input.now,
  };
}

/** One stored member after a directory page lists it again. */
export function syncCatalogMemberSeen(
  prev: SyncCatalogMember | undefined,
  incoming: SyncDirectoryMember,
  input: Pick<ApplySyncCatalogPageInput, "installation_id" | "now">,
  generation: number,
): SyncCatalogMember {
  return {
    installation_id: input.installation_id,
    stream_key: incoming.stream_key.trim(),
    thread_id: incoming.thread_id ?? prev?.thread_id,
    label: incoming.label ?? prev?.label,
    kind: incoming.kind ?? prev?.kind,
    generation,
    discovered_at: prev?.discovered_at ?? input.now,
    last_seen_at: input.now,
  };
}

/**
 * Remember one push stream on the current generation.
 * A finished directory stays finished, and other members stay put.
 * A missing snapshot stays missing. Creating `{ complete: false }` here
 * would open a census with no page token, and that walk can never resume.
 */
export function noteSyncCatalogStream(
  current: SyncCatalogView,
  input: NoteSyncCatalogStreamInput,
): SyncCatalogView {
  const streamKey = input.stream_key.trim();
  if (!streamKey || streamKey === SYNC_CATALOG_STREAM) {
    return current;
  }
  // No snapshot yet sits at generation 0. The first census starts at 1 and
  // drops chats the directory never listed. Sharing generation 1 with that
  // walk would keep a push-only chat after the census finished.
  const generation = current.catalog?.generation ?? 0;
  const prev = current.members.find((member) => member.stream_key === streamKey);
  const nextMember: SyncCatalogMember = {
    installation_id: input.installation_id,
    stream_key: streamKey,
    thread_id: input.thread_id ?? prev?.thread_id,
    label: input.label ?? prev?.label,
    kind: prev?.kind,
    generation: prev?.generation ?? generation,
    discovered_at: prev?.discovered_at ?? input.now,
    last_seen_at: input.now,
  };
  const members = prev
    ? current.members.map((member) => member.stream_key === streamKey ? nextMember : member)
    : [...current.members, nextMember];
  return { members, catalog: current.catalog };
}

/**
 * A directory walk left a page token, so the next census page can resume.
 * Push registration and a snapshot with an empty cursor cannot.
 */
export function catalogCursorOutstanding(
  catalog?: { complete: boolean; cursor?: string | null } | null,
): boolean {
  if (!catalog || catalog.complete === true) {
    return false;
  }
  return Boolean(catalog.cursor?.trim());
}

/**
 * Whether another catalog claim should be queued.
 * An empty directory still needs a walk, including a finished census that
 * found nothing. Known conversations with no page token do not: that row
 * cannot resume, and leaving it due keeps the installation "scanning".
 */
export function catalogScanDue(input: {
  memberCount: number;
  catalog?: { complete: boolean; cursor?: string | null } | null;
}): boolean {
  if (input.memberCount === 0) {
    return true;
  }
  return catalogCursorOutstanding(input.catalog);
}

/**
 * Reserve a catalog lane only while a walk can still make progress.
 * A finished census does not, even when it found no conversations.
 */
export function catalogLaneOpen(input: {
  memberCount: number;
  catalog?: { complete: boolean; cursor?: string | null } | null;
}): boolean {
  if (input.catalog?.complete === true) {
    return false;
  }
  if (input.memberCount === 0) {
    return true;
  }
  return catalogCursorOutstanding(input.catalog);
}

/**
 * Sync state that belongs in the same write as this catalog note.
 * A different installation or stream is ignored so the two rows cannot split.
 */
export function syncStateNotedWith(
  input: NoteSyncCatalogStreamInput,
): SyncStreamState | undefined {
  const streamKey = input.stream_key.trim();
  const state = input.sync_state;
  if (
    !state ||
    !streamKey ||
    streamKey === SYNC_CATALOG_STREAM ||
    state.installation_id !== input.installation_id ||
    state.stream_key.trim() !== streamKey
  ) {
    return undefined;
  }
  return { ...state, stream_key: streamKey };
}

/** Stream keys a completed directory page removed. Incomplete pages keep them. */
export function catalogStreamKeysLeft(
  current: SyncCatalogView,
  next: SyncCatalogView,
): string[] {
  const kept = new Set(next.members.map((member) => member.stream_key));
  const seen = new Set<string>();
  const left: string[] = [];
  for (const member of current.members) {
    const key = member.stream_key;
    if (!key || key === SYNC_CATALOG_STREAM || kept.has(key) || seen.has(key)) {
      continue;
    }
    seen.add(key);
    left.push(key);
  }
  return left;
}

export function mergeDirectoryMembers(
  known: readonly SyncDirectoryMember[],
  extra: readonly SyncDirectoryMember[],
): SyncDirectoryMember[] {
  const byKey = new Map<string, SyncDirectoryMember>();
  for (const member of [...known, ...extra]) {
    const streamKey = member.stream_key.trim();
    if (!streamKey) {
      continue;
    }
    const prev = byKey.get(streamKey);
    byKey.set(streamKey, {
      stream_key: streamKey,
      thread_id: member.thread_id ?? prev?.thread_id,
      label: member.label ?? prev?.label,
      kind: member.kind ?? prev?.kind,
    });
  }
  return [...byKey.values()];
}

export function catalogMemberOf(
  installationId: string,
  member: SyncDirectoryMember,
  now: string,
  generation = 1,
): SyncCatalogMember {
  return {
    installation_id: installationId,
    stream_key: member.stream_key,
    thread_id: member.thread_id,
    label: member.label,
    kind: member.kind,
    generation,
    discovered_at: now,
    last_seen_at: now,
  };
}
