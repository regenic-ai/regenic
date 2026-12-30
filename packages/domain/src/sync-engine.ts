import {
  syncCatalogMemberSeen,
  syncCatalogPageGeneration,
  syncCatalogSnapshotAfterPage,
  catalogLaneOpen,
  emptySyncCatalog,
  noteSyncCatalogStream,
  syncStateNotedWith,
} from "./sync-catalog";
import type {
  SyncCatalogHead,
  SyncCatalogMember,
  SyncCatalogSnapshot,
  SyncCatalogView,
  SyncPageOutcome,
  SyncPhaseHead,
  SyncSource,
  SyncStore,
  SyncStreamState,
  SyncWorkItem,
} from "./sync-contracts";
import { CATALOG_RESCAN_MS, SYNC_CATALOG_STREAM } from "./sync-contracts";
import { yieldToEventLoop } from "./sync-budget";
import {
  lastHistoryWorkKey,
  lastSeedWorkKey,
  planSyncWork,
  syncLaneLimits,
  type SyncBootstrapScheduleInput,
  type SyncSteadyScheduleInput,
} from "./sync-scheduler";
import { planSyncTick, type SyncTickPlan } from "./sync-orchestrator";
import { SyncLiveRing } from "./sync-ring";
import { advanceSyncState, syncStateFromCursor } from "./sync-phase";

export interface SyncEngineOptions {
  now?: () => string;
  catalogRescanMs?: number;
}

export interface SyncPlanInput {
  installation_id: string;
  preferredThreadId?: string | null;
  humanIdle: boolean;
  rotateFrom?: string;
  rotateSeedFrom?: string;
  pages?: number;
  /** When set, limits scheduling to mounted/selected streams. */
  members?: readonly SyncCatalogMember[];
  fallbackMembers?: readonly SyncCatalogMember[];
  cursorStates?: ReadonlyMap<string, string | undefined>;
}

export interface SyncPlanSplitInput extends SyncPlanInput {
  liveRing?: SyncLiveRing;
  bootstrapLimits?: SyncBootstrapScheduleInput["limits"];
  steadyLimits?: SyncSteadyScheduleInput["limits"];
}

export interface SyncRefreshCatalogInput {
  installation_id: string;
  source: SyncSource;
  pages?: number;
  force?: boolean;
}

export class SyncEngine {
  private readonly now: () => string;
  private readonly catalogRescanMs: number;

  constructor(
    private readonly store: SyncStore,
    options: SyncEngineOptions = {},
  ) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.catalogRescanMs = options.catalogRescanMs ?? CATALOG_RESCAN_MS;
  }

  async catalog(installationId: string): Promise<SyncCatalogView> {
    return this.store.getSyncCatalog(installationId);
  }

  async refreshCatalog(input: SyncRefreshCatalogInput): Promise<SyncCatalogView> {
    if (!input.source.listDirectory) {
      return this.store.getSyncCatalog(input.installation_id);
    }
    const view = await this.store.getSyncCatalog(input.installation_id);
    const pages =
      input.pages === 0 ? 0 : Math.max(1, input.pages ?? 1);
    if (pages === 0) {
      return view;
    }
    if (!input.force && this.catalogFresh(view)) {
      return view;
    }
    // Only the page token carries over between pages. Reading the whole member
    // list back after every page makes a full census quadratic in its size.
    let snapshot = view.catalog;
    for (let page = 0; page < pages; page += 1) {
      const cursor = snapshot?.complete ? null : (snapshot?.cursor ?? null);
      const listed = await input.source.listDirectory(cursor);
      snapshot = await this.store.applySyncCatalogPage({
        installation_id: input.installation_id,
        members: listed.members,
        now: this.now(),
        next_cursor: listed.next_cursor,
        complete: listed.complete,
        replaces: listed.replaces,
      });
      if (listed.complete || !listed.next_cursor) {
        break;
      }
      await yieldToEventLoop();
    }
    return this.store.getSyncCatalog(input.installation_id);
  }

  async plan(input: SyncPlanInput): Promise<SyncWorkItem[]> {
    const view = await this.store.getSyncCatalog(input.installation_id);
    const storedStates = await this.store.listSyncStates(input.installation_id);
    const states = new Map(
      storedStates.map((state) => [state.stream_key, state] as const),
    );
    const members =
      input.members && input.members.length > 0
        ? [...input.members]
        : view.members.length > 0
          ? view.members
          : [...(input.fallbackMembers ?? [])];
    const now = this.now();
    if (input.cursorStates) {
      for (const [streamKey, state] of states) {
        if (state.phase !== "live" && state.phase !== "steady") {
          continue;
        }
        // Only heal streams we actually mounted this tick. A missing map key
        // is not the same as an empty cursor — orphans would false-unseed.
        if (!input.cursorStates.has(streamKey)) {
          continue;
        }
        const runtimeCursor = input.cursorStates.get(streamKey);
        // Only heal wiped operational cursors. Non-empty wire shapes are opaque;
        // the next poll_hint corrects phase without core parsing encodings.
        if (runtimeCursor?.trim()) {
          continue;
        }
        const derived = syncStateFromCursor({
          installation_id: input.installation_id,
          stream_key: streamKey,
          cursor: runtimeCursor,
          now,
          generation: state.generation,
        });
        // Store clear resets poll cursors but used to leave sync_state at "live".
        if (derived.phase !== "unseeded") {
          continue;
        }
        states.set(streamKey, derived);
        await this.store.putSyncState(derived);
      }
    }
    for (const member of members) {
      if (states.has(member.stream_key)) {
        continue;
      }
      const cursor = input.cursorStates?.get(member.stream_key);
      states.set(
        member.stream_key,
        syncStateFromCursor({
          installation_id: input.installation_id,
          stream_key: member.stream_key,
          cursor,
          now,
        }),
      );
    }
    const catalogIncomplete = catalogLaneOpen({
      memberCount: view.members.length,
      catalog: view.catalog,
    });
    return planSyncWork({
      members,
      states,
      preferredThreadId: input.preferredThreadId,
      humanIdle: input.humanIdle,
      catalogIncomplete,
      rotateFrom: input.rotateFrom,
      rotateSeedFrom: input.rotateSeedFrom,
      now,
      pages: input.pages,
      limits: syncLaneLimits(input.humanIdle, catalogIncomplete),
    });
  }

  async planSplit(input: SyncPlanSplitInput): Promise<SyncTickPlan> {
    const view = await this.store.getSyncCatalog(input.installation_id);
    const storedStates = await this.store.listSyncStates(input.installation_id);
    const states = new Map(
      storedStates.map((state) => [state.stream_key, state] as const),
    );
    const members =
      input.members && input.members.length > 0
        ? [...input.members]
        : view.members.length > 0
          ? view.members
          : [...(input.fallbackMembers ?? [])];
    const now = this.now();
    if (input.cursorStates) {
      for (const [streamKey, state] of states) {
        if (state.phase !== "live" && state.phase !== "steady") {
          continue;
        }
        if (!input.cursorStates.has(streamKey)) {
          continue;
        }
        const runtimeCursor = input.cursorStates.get(streamKey);
        if (runtimeCursor?.trim()) {
          continue;
        }
        const derived = syncStateFromCursor({
          installation_id: input.installation_id,
          stream_key: streamKey,
          cursor: runtimeCursor,
          now,
          generation: state.generation,
        });
        if (derived.phase !== "unseeded") {
          continue;
        }
        states.set(streamKey, derived);
        await this.store.putSyncState(derived);
      }
    }
    for (const member of members) {
      if (states.has(member.stream_key)) {
        continue;
      }
      const cursor = input.cursorStates?.get(member.stream_key);
      states.set(
        member.stream_key,
        syncStateFromCursor({
          installation_id: input.installation_id,
          stream_key: member.stream_key,
          cursor,
          now,
        }),
      );
    }
    const catalogIncomplete = catalogLaneOpen({
      memberCount: view.members.length,
      catalog: view.catalog,
    });
    return planSyncTick({
      members,
      states,
      preferredThreadId: input.preferredThreadId,
      humanIdle: input.humanIdle,
      catalogIncomplete,
      rotateFrom: input.rotateFrom,
      rotateSeedFrom: input.rotateSeedFrom,
      now,
      pages: input.pages,
      liveRing: input.liveRing,
      bootstrapLimits: input.bootstrapLimits,
      steadyLimits: input.steadyLimits,
    });
  }

  async rememberResult(outcome: SyncPageOutcome): Promise<SyncStreamState> {
    const current = await this.store.getSyncState(
      outcome.installation_id,
      outcome.stream_key,
    );
    return this.store.putSyncState(advanceSyncState(current, outcome));
  }

  lastHistoryKey(items: readonly SyncWorkItem[]): string | undefined {
    return lastHistoryWorkKey(items);
  }

  lastSeedKey(items: readonly SyncWorkItem[]): string | undefined {
    return lastSeedWorkKey(items);
  }

  /**
   * Directory refresh when the cursor is missing or stale.
   * A fresh cursor does not load catalog members.
   */
  async refreshCatalogIfStale(input: SyncRefreshCatalogInput): Promise<void> {
    if (!input.force && input.source.listDirectory) {
      const head = await this.store.getSyncCatalogHead(input.installation_id);
      if (this.catalogHeadFresh(head)) {
        return;
      }
    }
    await this.refreshCatalog(input);
  }

  catalogFresh(view: SyncCatalogView, now = this.now()): boolean {
    return this.cursorFresh(view.catalog, now);
  }

  private catalogHeadFresh(head: SyncCatalogHead, now = this.now()): boolean {
    if (!head.has_cursor) {
      return false;
    }
    return this.cursorFresh(
      { complete: head.complete, updated_at: head.updated_at ?? "" },
      now,
    );
  }

  private cursorFresh(
    cursor: { complete: boolean; updated_at?: string } | null | undefined,
    now: string,
  ): boolean {
    if (!cursor?.complete || !cursor.updated_at) {
      return false;
    }
    const updated = Date.parse(cursor.updated_at);
    const current = Date.parse(now);
    if (!Number.isFinite(updated) || !Number.isFinite(current)) {
      return false;
    }
    return current - updated < this.catalogRescanMs;
  }
}

interface StoredCatalog {
  members: Map<string, SyncCatalogMember>;
  catalog: SyncCatalogSnapshot | null;
}

function storedCatalogView(stored: StoredCatalog | undefined): SyncCatalogView {
  if (!stored) {
    return emptySyncCatalog("");
  }
  return { members: [...stored.members.values()], catalog: stored.catalog };
}

export class MemorySyncStore implements SyncStore {
  private readonly catalogs = new Map<string, StoredCatalog>();
  private readonly states = new Map<string, SyncStreamState>();

  async getSyncCatalog(installationId: string): Promise<SyncCatalogView> {
    const stored = this.catalogs.get(installationId);
    return stored ? cloneCatalog(storedCatalogView(stored)) : emptySyncCatalog(installationId);
  }

  async getSyncCatalogHead(installationId: string): Promise<SyncCatalogHead> {
    const view = await this.getSyncCatalog(installationId);
    return {
      member_count: view.members.filter(
        (member) =>
          member.stream_key && member.stream_key !== SYNC_CATALOG_STREAM,
      ).length,
      has_cursor: view.catalog != null,
      page_cursor: Boolean(view.catalog?.cursor?.trim()),
      complete: view.catalog?.complete === true,
      generation: view.catalog?.generation ?? 1,
      ...(view.catalog?.updated_at
        ? { updated_at: view.catalog.updated_at }
        : {}),
    };
  }

  async applySyncCatalogPage(
    input: Parameters<SyncStore["applySyncCatalogPage"]>[0],
  ): Promise<SyncCatalogSnapshot | null> {
    const stored = this.catalogs.get(input.installation_id)
      ?? { members: new Map<string, SyncCatalogMember>(), catalog: null };
    // Stored members are never handed out or edited in place, so a page only
    // touches the members it lists. Rewriting the whole census on every page
    // made a full directory walk quadratic.
    const { generation } = syncCatalogPageGeneration(stored.catalog, input);
    for (const incoming of input.members) {
      const streamKey = incoming.stream_key.trim();
      if (!streamKey) {
        continue;
      }
      stored.members.set(
        streamKey,
        syncCatalogMemberSeen(stored.members.get(streamKey), incoming, input, generation),
      );
    }
    if (input.complete) {
      for (const [streamKey, member] of stored.members) {
        if (member.generation !== generation) {
          stored.members.delete(streamKey);
        }
      }
    }
    stored.catalog = syncCatalogSnapshotAfterPage(input, generation);
    this.catalogs.set(input.installation_id, stored);
    return stored.catalog ? { ...stored.catalog } : null;
  }

  async noteSyncCatalogStream(
    input: Parameters<SyncStore["noteSyncCatalogStream"]>[0],
  ): Promise<void> {
    const current = storedCatalogView(this.catalogs.get(input.installation_id));
    const next = noteSyncCatalogStream(current, input);
    this.catalogs.set(input.installation_id, {
      members: new Map(next.members.map((member) => [member.stream_key, member])),
      catalog: next.catalog,
    });
    const syncState = syncStateNotedWith(input);
    if (syncState) {
      await this.putSyncState(syncState);
    }
  }

  async listSyncStates(installationId: string): Promise<SyncStreamState[]> {
    return [...this.states.values()]
      .filter((state) => state.installation_id === installationId)
      .map((state) => ({ ...state }));
  }

  async listSyncPhaseHeads(installationId: string): Promise<SyncPhaseHead[]> {
    return [...this.states.values()]
      .filter((state) => state.installation_id === installationId)
      .map((state) => ({
        stream_key: state.stream_key,
        phase: state.phase,
        media_pending: state.media_pending,
        generation: state.generation,
        idle_until: state.idle_until,
      }));
  }

  async latestSyncTouchAt(installationId: string): Promise<string | null> {
    let latest: string | null = null;
    for (const state of this.states.values()) {
      if (state.installation_id !== installationId) {
        continue;
      }
      if (latest == null || state.updated_at > latest) {
        latest = state.updated_at;
      }
    }
    return latest;
  }

  async getSyncState(
    installationId: string,
    streamKey: string,
  ): Promise<SyncStreamState | null> {
    const state = this.states.get(stateKey(installationId, streamKey));
    return state ? { ...state } : null;
  }

  async putSyncState(state: SyncStreamState): Promise<SyncStreamState> {
    const next = { ...state };
    this.states.set(stateKey(state.installation_id, state.stream_key), next);
    return { ...next };
  }

  dropSyncState(installationId: string, streamKey: string): void {
    this.states.delete(stateKey(installationId, streamKey));
  }

  omitCatalogMember(installationId: string, streamKey: string): void {
    const current = this.catalogs.get(installationId);
    if (!current) {
      return;
    }
    const members = new Map(current.members);
    members.delete(streamKey);
    this.catalogs.set(installationId, {
      members,
      catalog: current.catalog ? { ...current.catalog } : null,
    });
  }

  clear(installationId?: string): void {
    if (!installationId) {
      this.catalogs.clear();
      this.states.clear();
      return;
    }
    this.catalogs.delete(installationId);
    for (const key of [...this.states.keys()]) {
      if (key.startsWith(`${installationId}\u0000`)) {
        this.states.delete(key);
      }
    }
  }
}

function stateKey(installationId: string, streamKey: string): string {
  return `${installationId}\u0000${streamKey}`;
}

function cloneCatalog(view: SyncCatalogView): SyncCatalogView {
  return {
    members: view.members.map((member) => ({ ...member })),
    catalog: view.catalog ? { ...view.catalog } : null,
  };
}
