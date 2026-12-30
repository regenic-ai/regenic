import type {
  SyncCatalogMember,
  SyncDirectoryMember,
  SyncDirectoryPage,
  SyncPollHint,
  SyncSource,
} from "@regenic/connector-contract";

export type {
  SyncCatalogMember,
  SyncDirectoryMember,
  SyncDirectoryPage,
  SyncPollHint,
  SyncSource,
} from "@regenic/connector-contract";

/** Opaque connector cursor. Encoding stays in the channel adapter. */
export type SyncCursorValue = string;

export type SyncLane =
  | "interactive"
  | "live"
  | "catalog"
  | "history"
  | "media";

export type SyncPhase = "unseeded" | "live" | "history" | "steady";

export const SYNC_LANES: readonly SyncLane[] = [
  "interactive",
  "live",
  "catalog",
  "history",
  "media",
] as const;

export const SYNC_CATALOG_STREAM = "__catalog__";

export interface SyncCatalogSnapshot {
  installation_id: string;
  cursor?: string;
  complete: boolean;
  generation: number;
  updated_at: string;
}

export interface SyncCatalogView {
  members: SyncCatalogMember[];
  catalog: SyncCatalogSnapshot | null;
}

export interface SyncStreamState {
  installation_id: string;
  stream_key: string;
  phase: SyncPhase;
  live_cursor?: string;
  history_cursor?: string;
  media_pending: boolean;
  idle_until?: string;
  generation: number;
  updated_at: string;
}

export interface SyncWorkItem {
  lane: SyncLane;
  stream_key: string;
  thread_id?: string;
  older: boolean;
  media: boolean;
  pages: number;
}

export interface SyncLaneLimits {
  interactive: number;
  live: number;
  catalog: number;
  history: number;
  media: number;
}

export interface ApplySyncCatalogPageInput {
  installation_id: string;
  members: readonly SyncDirectoryMember[];
  now: string;
  next_cursor?: string;
  complete: boolean;
  replaces?: boolean;
}

/**
 * One stream learned from a push. Does not start a census or change completeness.
 * `sync_state` is written in the same transaction when it names this stream.
 */
export interface NoteSyncCatalogStreamInput {
  installation_id: string;
  stream_key: string;
  thread_id?: string;
  label?: string;
  now: string;
  sync_state?: SyncStreamState;
}

export interface SyncPageOutcome {
  installation_id: string;
  stream_key: string;
  thread_id?: string;
  older: boolean;
  media: boolean;
  accepted_count: number;
  quarantined_count: number;
  has_more: boolean;
  next_live_cursor?: string;
  next_history_cursor?: string;
  media_pending?: boolean;
  idle_ms?: number;
  poll_hint?: SyncPollHint;
  /** Which call produced this page. Scroll does not move phase or cursors. */
  cursor_kind?: "live" | "history" | "scroll";
  /** Installation policy. Connectors never set this. */
  history_policy?: "backfill" | "incremental";
  error?: unknown;
  now: string;
}

/** Phase fields only. Callers that do not need cursors use this. */
export interface SyncPhaseHead {
  stream_key: string;
  phase: SyncPhase;
  media_pending: boolean;
  generation: number;
  idle_until?: string;
}

/** Catalog size and cursor freshness. No member rows and no cursor payload. */
export interface SyncCatalogHead {
  member_count: number;
  /** A catalog snapshot row exists. This is not the directory page token. */
  has_cursor: boolean;
  /** The snapshot stored a page token, so a census can resume. */
  page_cursor: boolean;
  complete: boolean;
  generation: number;
  updated_at?: string;
}

export interface SyncStore {
  getSyncCatalog(installationId: string): Promise<SyncCatalogView>;
  getSyncCatalogHead(installationId: string): Promise<SyncCatalogHead>;
  /**
   * Apply one directory page and return the stored snapshot. The member list is
   * read separately with `getSyncCatalog`, so a census page does not copy every
   * member found so far.
   */
  applySyncCatalogPage(
    input: ApplySyncCatalogPageInput,
  ): Promise<SyncCatalogSnapshot | null>;
  noteSyncCatalogStream(input: NoteSyncCatalogStreamInput): Promise<void>;
  listSyncStates(installationId: string): Promise<SyncStreamState[]>;
  listSyncPhaseHeads(installationId: string): Promise<SyncPhaseHead[]>;
  /** Newest `connector_sync_state.updated_at` for this installation, if any stream has been touched. */
  latestSyncTouchAt(installationId: string): Promise<string | null>;
  getSyncState(
    installationId: string,
    streamKey: string,
  ): Promise<SyncStreamState | null>;
  putSyncState(state: SyncStreamState): Promise<SyncStreamState>;
}

export const CATALOG_RESCAN_MS = 5 * 60_000;
export const PREFER_THREAD_MS = 2 * 60_000;
export const DEFAULT_SYNC_IDLE_MS = 15_000;
export const UNSEEN_SEED_PER_TICK = 16;
