import { catalogScanDue } from "./sync-catalog";
import {
  SYNC_CATALOG_STREAM,
  UNSEEN_SEED_PER_TICK,
  type SyncCatalogMember,
  type SyncLane,
  type SyncPhaseHead,
  type SyncStreamState,
} from "./sync-contracts";
import {
  addIdleMs,
  classifyDueWorkHeat,
  coldIdleMsForCatalogSize,
  DEFAULT_COLD_STREAM_IDLE_MS,
  nextDueAtForDueWork,
  streamIsPreferredThread,
} from "./sync-idle";
import type {
  EnqueueSyncWork,
  SyncRunMode,
  SyncWorkGap,
  SyncWorkIdentity,
} from "./sync-work";
import { syncWorkPriority } from "./sync-work";
import {
  DEFAULT_HISTORY_POLICY,
  messageDuty,
  owedSyncLanes,
  type HistoryPolicy,
} from "./sync-history";

export type DueWorkPlane = "steady" | "bootstrap";

export interface PlanDueSyncWorkInput {
  installation_id: string;
  members: readonly SyncCatalogMember[];
  states: ReadonlyMap<string, SyncPhaseHead>;
  now: string;
  plane: DueWorkPlane;
  preferredThreadId?: string | null;
  /** Full catalog size when `members` is an uncovered delta. */
  catalogSize?: number;
  coldIdleMs?: number;
  /** Unseeded streams due now besides the preferred thread. */
  firstSeedLimit?: number;
}

export interface OpenSyncWorkLane {
  lane: SyncLane;
  status: "pending" | "running" | "succeeded" | "failed" | "cancelled";
  run_id?: string | null;
}

export { owedSyncLanes };

function laneBlocksEnqueue(
  existing: readonly OpenSyncWorkLane[],
  lane: SyncLane,
): boolean {
  return existing.some((item) => {
    if (lane === "live" && item.lane === "interactive") {
      return item.status === "pending" || item.status === "running";
    }
    if (item.lane !== lane) {
      return false;
    }
    return (
      Boolean(item.run_id) ||
      item.status === "pending" ||
      item.status === "running"
    );
  });
}

/**
 * What a phase write should add or drop. Pending and running rows keep their
 * due time. A running lease is left alone. Interactive pending/running covers
 * live only while this stream is still the open / working thread.
 *
 * `preferred: false` drops a leftover interactive row so a finished DSH
 * session cannot occupy the interactive claim forever.
 */
export function syncWorkEnsurePlan(input: {
  state: Pick<SyncStreamState, "phase" | "media_pending">;
  existing: readonly OpenSyncWorkLane[];
  policy?: HistoryPolicy;
  preferred?: boolean;
}): { enqueue: SyncLane[]; cancel: SyncLane[] } {
  const owed = owedSyncLanes(
    input.state,
    input.policy ?? DEFAULT_HISTORY_POLICY,
  );
  const owedSet = new Set(owed);
  const cancel: SyncLane[] = [];
  const pending = (lane: SyncLane) =>
    input.existing.some(
      (item) => !item.run_id && item.lane === lane && item.status === "pending",
    );
  if (input.preferred === false && pending("interactive")) {
    cancel.push("interactive");
  }
  const blocking =
    input.preferred === false
      ? input.existing.filter((item) => item.lane !== "interactive")
      : input.existing;
  const enqueue = owed.filter((lane) => !laneBlocksEnqueue(blocking, lane));
  if (!owedSet.has("history") && pending("history")) {
    cancel.push("history");
  }
  if (!owedSet.has("live")) {
    if (pending("live")) {
      cancel.push("live");
    }
    if (pending("interactive") && !cancel.includes("interactive")) {
      cancel.push("interactive");
    }
  }
  if (!owedSet.has("media") && pending("media")) {
    cancel.push("media");
  }
  return { enqueue, cancel };
}

/** Drop interactive due-work that is no longer the open / working thread. */
export function shouldReleaseInteractiveWork(input: {
  lane: SyncLane;
  threadId?: string | null;
  preferredThreadId?: string | null;
}): boolean {
  return (
    input.lane === "interactive" &&
    !streamIsPreferredThread(input.preferredThreadId, input.threadId)
  );
}

/**
 * Repair rows for lanes the phase write should already have inserted.
 * History and media are due now. Latest rows are never repaired because every
 * connector delivers new messages through push ingest.
 */
export function planSyncWorkGaps(input: {
  installation_id: string;
  gaps: readonly SyncWorkGap[];
  now: string;
  coldIdleMs?: number;
  preferredThreadId?: string | null;
  policy?: HistoryPolicy;
}): EnqueueSyncWork[] {
  const preferred = input.preferredThreadId?.trim() || null;
  const policy = input.policy ?? DEFAULT_HISTORY_POLICY;
  const planned: EnqueueSyncWork[] = [];
  for (const gap of input.gaps) {
    if (
      (gap.missing_lane === "live" || gap.missing_lane === "interactive") &&
      gap.phase !== "unseeded"
    ) {
      continue;
    }
    if (
      policy === "backfill" &&
      gap.phase === "history" &&
      (gap.missing_lane === "live" || gap.missing_lane === "interactive")
    ) {
      continue;
    }
    if (policy === "incremental" && gap.missing_lane === "history") {
      continue;
    }
    const focused = Boolean(preferred) && gap.thread_id === preferred;
    if (focused && gap.missing_lane === "media") {
      continue;
    }
    const seed = seedLaneForGap({ gap, policy });
    if (seed === null) {
      continue;
    }
    const lane =
      focused && seed === "live" ? "interactive" : seed;
    const heat = classifyDueWorkHeat({
      preferred: focused && lane === "interactive",
      eager: syncGapRepairIsEager(gap),
    });
    planned.push({
      id: dueSyncWorkId(
        input.installation_id,
        gap.stream_key,
        lane,
        gap.generation,
      ),
      installation_id: input.installation_id,
      stream_key: gap.stream_key,
      lane,
      priority: syncWorkPriority(lane),
      next_due_at: nextDueAtForDueWork({
        now: input.now,
        idleUntil: gap.idle_until,
        heat,
        coldIdleMs: input.coldIdleMs,
      }),
      generation: gap.generation,
      now: input.now,
    });
  }
  return planned;
}

function syncGapRepairIsEager(
  gap: Pick<SyncWorkGap, "missing_lane" | "phase" | "media_pending">,
): boolean {
  if (
    gap.phase === "history" &&
    (gap.missing_lane === "live" || gap.missing_lane === "interactive")
  ) {
    return false;
  }
  if (gap.missing_lane === "history" || gap.missing_lane === "media") {
    return true;
  }
  return gap.phase === "unseeded" || gap.media_pending;
}

export function dueSyncWorkId(
  installationId: string,
  streamKey: string,
  lane: SyncLane,
  generation: number,
): string {
  return `due:${installationId}:${lane}:${generation}:${streamKey}`;
}

export function catalogDueWork(input: {
  installation_id: string;
  now: string;
  generation?: number;
  next_due_at?: string;
}): EnqueueSyncWork {
  const generation = input.generation ?? 1;
  return {
    id: dueSyncWorkId(
      input.installation_id,
      SYNC_CATALOG_STREAM,
      "catalog",
      generation,
    ),
    installation_id: input.installation_id,
    stream_key: SYNC_CATALOG_STREAM,
    lane: "catalog",
    priority: syncWorkPriority("catalog"),
    next_due_at: input.next_due_at ?? input.now,
    generation,
    now: input.now,
  };
}

export function needsCatalogDueWork(view: {
  members?: readonly Pick<SyncCatalogMember, "stream_key">[];
  member_count?: number;
  catalog?: { complete: boolean; cursor?: string | null } | null;
}): boolean {
  const count =
    view.member_count ??
    (view.members ?? []).filter(
      (member) => member.stream_key && member.stream_key !== SYNC_CATALOG_STREAM,
    ).length;
  return catalogScanDue({ memberCount: count, catalog: view.catalog });
}

/** Lanes that mean this plane already has durable work and must not re-plan. */
export function dueWorkCoverageLanes(
  plane: DueWorkPlane,
): SyncLane[] {
  if (plane === "bootstrap") {
    return ["history"];
  }
  return ["media"];
}

/**
 * Unseeded catalog members seed through history backfill. Incremental
 * installs wait for the connector's first push. Core does not seed with a
 * latest poll.
 */
export function seedLaneForGap(input: {
  gap: Pick<SyncWorkGap, "phase" | "missing_lane">;
  policy?: HistoryPolicy;
}): SyncLane | null {
  if (input.gap.phase !== "unseeded" || input.gap.missing_lane !== "live") {
    return input.gap.missing_lane;
  }
  return (input.policy ?? DEFAULT_HISTORY_POLICY) === "backfill" ? "history" : null;
}

/**
 * A history row whose stream has not stored a page yet.
 * Directory members still in `unseeded` are the common case. A push can also
 * open history before any cursor exists, and that first page shares this pool.
 * A stored live or history cursor means a page is already imported.
 */
export function historyClaimIsFirstPage(
  state?: {
    phase?: string | null;
    live_cursor?: string | null;
    history_cursor?: string | null;
  } | null,
): boolean {
  if (!state || state.phase === "unseeded") {
    return true;
  }
  return !state.live_cursor?.trim() && !state.history_cursor?.trim();
}

/**
 * Work-conserving split of one history claim.
 * Chats that still need a first page keep about half the slots when backfill
 * is also waiting. An empty side gives its slots to the other, so a quiet
 * directory still spends the whole claim on older pages. One slot stays with
 * backfill when both sides are waiting; the first page takes it only when
 * nothing else is due.
 */
export function selectHistoryClaim<T>(
  pools: { firstPage: readonly T[]; backfill: readonly T[] },
  limit: number,
): T[] {
  const slots = Math.max(0, Math.floor(limit));
  if (slots === 0) {
    return [];
  }
  const reserve = Math.min(pools.firstPage.length, Math.floor(slots / 2));
  const backfill = pools.backfill.slice(0, slots - reserve);
  const firstPage = pools.firstPage.slice(0, slots - backfill.length);
  return [...firstPage, ...backfill];
}

/** How many ordered rows to read from each history side before the split. */
export function historyClaimSampleLimit(limit: number): number {
  const slots = Math.max(0, Math.floor(limit));
  return Math.min(Math.max(slots * 2, slots), 128);
}

/**
 * Fair across installations inside each side, then reserve first-page slots.
 * Callers pass each side already ordered by priority, due time, and age.
 */
export function takeHistoryClaim<T extends { installation_id: string }>(
  rows: { firstPage: readonly T[]; backfill: readonly T[] },
  limit: number,
): T[] {
  return selectHistoryClaim(
    {
      firstPage: fairSelectSyncWork(rows.firstPage, limit),
      backfill: fairSelectSyncWork(rows.backfill, limit),
    },
    limit,
  );
}

/**
 * Round-robin across installations so one chatty install cannot monopolize a
 * history claim. Prefer rows that already arrived earliest within each install.
 */
export function fairSelectSyncWork<T extends { installation_id: string }>(
  claimed: readonly T[],
  limit: number,
): T[] {
  const capped = Math.max(0, Math.floor(limit));
  if (claimed.length <= capped) {
    return [...claimed];
  }
  const byInstall = new Map<string, T[]>();
  for (const item of claimed) {
    const group = byInstall.get(item.installation_id) ?? [];
    group.push(item);
    byInstall.set(item.installation_id, group);
  }
  const queues = [...byInstall.values()];
  const selected: T[] = [];
  let index = 0;
  while (selected.length < capped && queues.some((queue) => queue.length > 0)) {
    const queue = queues[index % queues.length];
    index += 1;
    if (!queue || queue.length === 0) {
      continue;
    }
    selected.push(queue.shift()!);
  }
  return selected;
}

export function syncWorkCoverageKey(
  streamKey: string,
  generation: number,
): string {
  return `${generation}:${streamKey}`;
}

/**
 * A history row is the message duty, so it covers the latest queue.
 * A media-only row does not.
 */
export function membersMissingLatestWork(
  members: readonly SyncCatalogMember[],
  existing: readonly Pick<SyncWorkIdentity, "stream_key" | "generation" | "lane">[],
): SyncCatalogMember[] {
  const covered = new Set(
    existing
      .filter(
        (item) =>
          item.stream_key &&
          item.stream_key !== SYNC_CATALOG_STREAM &&
          (item.lane === "live" ||
            item.lane === "interactive" ||
            item.lane === "history"),
      )
      .map((item) => syncWorkCoverageKey(item.stream_key, item.generation)),
  );
  return members.filter((member) => {
    if (!member.stream_key || member.stream_key === SYNC_CATALOG_STREAM) {
      return false;
    }
    return !covered.has(
      syncWorkCoverageKey(member.stream_key, member.generation || 1),
    );
  });
}

function lanesByCoverageKey(
  existing: readonly Pick<SyncWorkIdentity, "stream_key" | "generation" | "lane">[],
): Map<string, Set<SyncLane>> {
  const lanesByKey = new Map<string, Set<SyncLane>>();
  for (const item of existing) {
    if (!item.stream_key || item.stream_key === SYNC_CATALOG_STREAM || !item.lane) {
      continue;
    }
    const key = syncWorkCoverageKey(item.stream_key, item.generation);
    const lanes = lanesByKey.get(key) ?? new Set<SyncLane>();
    lanes.add(item.lane);
    lanesByKey.set(key, lanes);
  }
  return lanesByKey;
}

/** Members with no unassigned row on `lane` at this generation. */
export function membersMissingLane(
  members: readonly SyncCatalogMember[],
  existing: readonly Pick<SyncWorkIdentity, "stream_key" | "generation" | "lane">[],
  lane: SyncLane,
): SyncCatalogMember[] {
  const lanesByKey = lanesByCoverageKey(existing);
  return members.filter((member) => {
    if (!member.stream_key || member.stream_key === SYNC_CATALOG_STREAM) {
      return false;
    }
    const lanes = lanesByKey.get(
      syncWorkCoverageKey(member.stream_key, member.generation || 1),
    );
    return !lanes?.has(lane);
  });
}

/**
 * Bootstrap gap-fill between reconciles. A live or media row is not coverage.
 * Members that already have latest work wait for a phase reconcile.
 */
export function membersMissingBootstrapSeed(
  members: readonly SyncCatalogMember[],
  existing: readonly Pick<SyncWorkIdentity, "stream_key" | "generation" | "lane">[],
): SyncCatalogMember[] {
  const lanesByKey = lanesByCoverageKey(existing);
  return members.filter((member) => {
    if (!member.stream_key || member.stream_key === SYNC_CATALOG_STREAM) {
      return false;
    }
    const lanes = lanesByKey.get(
      syncWorkCoverageKey(member.stream_key, member.generation || 1),
    );
    if (!lanes || lanes.size === 0) {
      return true;
    }
    return (
      !lanes.has("history") && !lanes.has("live") && !lanes.has("interactive")
    );
  });
}

/**
 * Members that do not yet have an unassigned work row at this generation.
 * Catalog refresh uses this so already-scheduled streams keep their due time.
 */
export function uncoveredCatalogMembers(
  members: readonly SyncCatalogMember[],
  existing: readonly Pick<SyncWorkIdentity, "stream_key" | "generation">[],
): SyncCatalogMember[] {
  const covered = new Set(
    existing
      .filter(
        (item) =>
          item.stream_key && item.stream_key !== SYNC_CATALOG_STREAM,
      )
      .map((item) => syncWorkCoverageKey(item.stream_key, item.generation)),
  );
  return members.filter((member) => {
    if (!member.stream_key || member.stream_key === SYNC_CATALOG_STREAM) {
      return false;
    }
    return !covered.has(
      syncWorkCoverageKey(member.stream_key, member.generation || 1),
    );
  });
}

/**
 * Turns catalog members + stored phases into durable due-work rows.
 * The hot tick should claim these by index, not rescan every member.
 */
export function planDueSyncWork(
  input: PlanDueSyncWorkInput,
): EnqueueSyncWork[] {
  const preferred = input.preferredThreadId?.trim() || null;
  const coldIdleMs = coldIdleMsForCatalogSize(
    input.catalogSize ?? input.members.length,
    input.coldIdleMs ?? DEFAULT_COLD_STREAM_IDLE_MS,
  );
  const firstSeedKeys = selectFirstSeedKeys({
    members: input.members,
    states: input.states,
    preferredThreadId: preferred,
    limit: input.firstSeedLimit,
  });
  const coldUnseededIndex = coldUnseededIndexByKey({
    plane: input.plane,
    members: input.members,
    states: input.states,
    preferredThreadId: preferred,
    firstSeedKeys,
  });
  const planned: EnqueueSyncWork[] = [];
  for (const member of input.members) {
    if (!member.stream_key || member.stream_key === SYNC_CATALOG_STREAM) {
      continue;
    }
    const state = input.states.get(member.stream_key);
    const lanes = dueWorkLanes({
      plane: input.plane,
      member,
      state,
      preferredThreadId: preferred,
    });
    if (lanes.length === 0) {
      continue;
    }
    const generation = member.generation || state?.generation || 1;
    const stagger = coldUnseededIndex.get(member.stream_key);
    for (const lane of lanes) {
      const heat = classifyDueWorkHeat({
        preferred: lane === "interactive",
        eager: dueWorkIsEager({
          plane: input.plane,
          state,
          streamKey: member.stream_key,
          firstSeedKeys,
          lane,
        }),
      });
      planned.push({
        id: dueSyncWorkId(
          input.installation_id,
          member.stream_key,
          lane,
          generation,
        ),
        installation_id: input.installation_id,
        stream_key: member.stream_key,
        lane,
        priority: syncWorkPriority(lane),
        next_due_at:
          stagger != null
            ? addIdleMs(
                input.now,
                firstSeedStaggerDelayMs({
                  index: stagger.index,
                  count: stagger.count,
                  windowMs: coldIdleMs,
                }),
              )
            : nextDueAtForDueWork({
                now: input.now,
                idleUntil: state?.idle_until,
                heat,
                coldIdleMs,
              }),
        generation,
        now: input.now,
      });
    }
  }
  return planned.sort(
    (left, right) =>
      (right.priority ?? 0) - (left.priority ?? 0) ||
      left.next_due_at.localeCompare(right.next_due_at) ||
      left.stream_key.localeCompare(right.stream_key),
  );
}

export function firstSeedHeadLimit(limit?: number): number {
  if (limit == null || !Number.isFinite(limit)) {
    return UNSEEN_SEED_PER_TICK;
  }
  return Math.max(0, Math.min(64, Math.floor(limit)));
}

export function firstSeedHeadFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = Number(env.REGENIC_SYNC_FIRST_SEED_HEAD ?? UNSEEN_SEED_PER_TICK);
  if (!Number.isFinite(raw)) {
    return UNSEEN_SEED_PER_TICK;
  }
  return firstSeedHeadLimit(raw);
}

/** Preferred thread is excluded; it is already due now on the interactive lane. */
export function selectFirstSeedKeys(input: {
  members: readonly SyncCatalogMember[];
  states: ReadonlyMap<string, SyncPhaseHead>;
  preferredThreadId?: string | null;
  limit?: number;
}): Set<string> {
  const limit = firstSeedHeadLimit(input.limit);
  if (limit <= 0) {
    return new Set();
  }
  const preferred = input.preferredThreadId?.trim() || null;
  const ranked = input.members
    .filter((member) => isFirstSeedCandidate(member, input.states, preferred))
    .sort(compareFirstSeedMembers);
  return new Set(ranked.slice(0, limit).map((member) => member.stream_key));
}

/** Spread leftover unseeded work across the cold window instead of one due-now flood. */
export function firstSeedStaggerDelayMs(input: {
  index: number;
  count: number;
  windowMs: number;
}): number {
  const count = Math.max(1, Math.floor(input.count));
  const windowMs = Math.max(1, Math.floor(input.windowMs));
  const index = Math.max(0, Math.min(Math.floor(input.index), count - 1));
  return Math.max(1, Math.floor(((index + 1) / count) * windowMs));
}

export function syncRunWorkPlane(mode: SyncRunMode): DueWorkPlane {
  return mode === "continuous" ? "steady" : "bootstrap";
}

export function syncRunWorkLanes(mode: SyncRunMode): SyncLane[] {
  if (mode === "archive") {
    return ["history"];
  }
  if (mode === "continuous") {
    return ["interactive", "live", "catalog", "media"];
  }
  return ["interactive", "live", "catalog"];
}

/**
 * Streams a user SyncRun should pull now. Continuous only claims already-due
 * work. Quick start / archive wake the open thread plus a recent head.
 */
export function selectSyncRunWakeKeys(input: {
  mode: SyncRunMode;
  members: readonly SyncCatalogMember[];
  preferredThreadId?: string | null;
  streamKeys?: readonly string[];
  limit?: number;
}): string[] {
  if (input.streamKeys?.length) {
    return [
      ...new Set(
        input.streamKeys
          .map((key) => key.trim())
          .filter((key) => key && key !== SYNC_CATALOG_STREAM),
      ),
    ];
  }
  if (input.mode === "continuous") {
    return [];
  }
  return selectQuickStartStreamKeys({
    members: input.members,
    preferredThreadId: input.preferredThreadId,
    limit: input.limit,
  });
}

export function selectQuickStartStreamKeys(input: {
  members: readonly SyncCatalogMember[];
  preferredThreadId?: string | null;
  limit?: number;
}): string[] {
  const limit = firstSeedHeadLimit(input.limit);
  const preferred = input.preferredThreadId?.trim() || null;
  const selected: string[] = [];
  const seen = new Set<string>();
  const take = (key?: string): void => {
    if (!key || key === SYNC_CATALOG_STREAM || seen.has(key)) {
      return;
    }
    seen.add(key);
    selected.push(key);
  };
  if (preferred) {
    for (const member of input.members) {
      if (member.thread_id === preferred) {
        take(member.stream_key);
      }
    }
  }
  const ranked = input.members
    .filter(
      (member) =>
        Boolean(member.stream_key) && member.stream_key !== SYNC_CATALOG_STREAM,
    )
    .sort(compareFirstSeedMembers);
  let remaining = limit;
  for (const member of ranked) {
    if (remaining <= 0) {
      break;
    }
    if (seen.has(member.stream_key)) {
      continue;
    }
    take(member.stream_key);
    remaining -= 1;
  }
  return selected;
}

function dueWorkLanes(input: {
  plane: DueWorkPlane;
  member: SyncCatalogMember;
  state?: SyncPhaseHead;
  preferredThreadId: string | null;
}): SyncLane[] {
  const phase = input.state?.phase ?? "unseeded";
  const preferred =
    Boolean(input.preferredThreadId) &&
    input.member.thread_id === input.preferredThreadId;
  if (input.plane === "steady") {
    if (messageDuty(phase) === "history") {
      return input.state?.media_pending && !preferred ? ["media"] : [];
    }
    const lanes: SyncLane[] = [preferred ? "interactive" : "live"];
    if (input.state?.media_pending && !preferred) {
      lanes.push("media");
    }
    return lanes;
  }
  if (messageDuty(phase) === "history") {
    return ["history"];
  }
  if (phase === "unseeded") {
    return [preferred ? "interactive" : "live"];
  }
  return [];
}

function dueWorkIsEager(input: {
  plane: DueWorkPlane;
  state?: SyncPhaseHead;
  streamKey: string;
  firstSeedKeys: ReadonlySet<string>;
  lane: SyncLane;
}): boolean {
  const phase = input.state?.phase ?? "unseeded";
  if (input.lane === "media") {
    return true;
  }
  if (
    (input.lane === "live" || input.lane === "interactive") &&
    input.state?.media_pending === true
  ) {
    return true;
  }
  if (phase === "unseeded") {
    return input.firstSeedKeys.has(input.streamKey);
  }
  return input.plane === "bootstrap" && phase === "history";
}

function isFirstSeedCandidate(
  member: SyncCatalogMember,
  states: ReadonlyMap<string, SyncPhaseHead>,
  preferredThreadId: string | null,
): boolean {
  if (!member.stream_key || member.stream_key === SYNC_CATALOG_STREAM) {
    return false;
  }
  if (preferredThreadId && member.thread_id === preferredThreadId) {
    return false;
  }
  const state = states.get(member.stream_key);
  if (state?.media_pending) {
    return false;
  }
  return (state?.phase ?? "unseeded") === "unseeded";
}

function compareFirstSeedMembers(
  left: SyncCatalogMember,
  right: SyncCatalogMember,
): number {
  const seen = (right.last_seen_at || "").localeCompare(left.last_seen_at || "");
  if (seen !== 0) {
    return seen;
  }
  const discovered = (right.discovered_at || "").localeCompare(
    left.discovered_at || "",
  );
  if (discovered !== 0) {
    return discovered;
  }
  return left.stream_key.localeCompare(right.stream_key);
}

function coldUnseededIndexByKey(input: {
  plane: DueWorkPlane;
  members: readonly SyncCatalogMember[];
  states: ReadonlyMap<string, SyncPhaseHead>;
  preferredThreadId: string | null;
  firstSeedKeys: ReadonlySet<string>;
}): Map<string, { index: number; count: number }> {
  const keys = input.members
    .filter((member) => {
      if (!isFirstSeedCandidate(member, input.states, input.preferredThreadId)) {
        return false;
      }
      if (input.firstSeedKeys.has(member.stream_key)) {
        return false;
      }
      return (
        dueWorkLanes({
          plane: input.plane,
          member,
          state: input.states.get(member.stream_key),
          preferredThreadId: input.preferredThreadId,
        }).length > 0
      );
    })
    .map((member) => member.stream_key)
    .sort((left, right) => left.localeCompare(right));
  const count = keys.length;
  return new Map(keys.map((key, index) => [key, { index, count }]));
}
