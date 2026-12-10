const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const {
  catalogDueWork,
  dueWorkCoverageLanes,
  firstSeedHeadFromEnv,
  firstSeedStaggerDelayMs,
  membersMissingBootstrapSeed,
  membersMissingLane,
  membersMissingLatestWork,
  needsCatalogDueWork,
  fairSelectSyncWork,
  historyClaimIsFirstPage,
  selectHistoryClaim,
  owedSyncLanes,
  mediaPendingAfterPush,
  phaseAfterPush,
  planDueSyncWork,
  planSyncWorkGaps,
  shouldReleaseInteractiveWork,
  selectQuickStartStreamKeys,
  syncWorkEnsurePlan,
  selectSyncRunWakeKeys,
  SYNC_CATALOG_STREAM,
  syncRunWorkLanes,
  syncRunWorkPlane,
  UNSEEN_SEED_PER_TICK,
  uncoveredCatalogMembers,
} = require("../dist");

function member(streamKey, extras = {}) {
  return {
    installation_id: "install-1",
    stream_key: streamKey,
    generation: extras.generation ?? 1,
    discovered_at: "2026-09-21T00:00:00.000Z",
    last_seen_at: "2026-09-21T00:00:00.000Z",
    ...extras,
  };
}

function state(streamKey, extras = {}) {
  return [
    streamKey,
    {
      installation_id: "install-1",
      stream_key: streamKey,
      phase: extras.phase ?? "steady",
      media_pending: extras.media_pending ?? false,
      generation: extras.generation ?? 1,
      updated_at: "2026-09-21T00:00:00.000Z",
      ...extras,
    },
  ];
}

describe("due-work planner", () => {
  it("enqueues live work and defers idle streams", () => {
    const planned = planDueSyncWork({
      installation_id: "install-1",
      now: "2026-09-21T00:00:00.000Z",
      plane: "steady",
      preferredThreadId: "slack:C-hot",
      members: [
        member("__skip__", { stream_key: SYNC_CATALOG_STREAM }),
        member("hot", { thread_id: "slack:C-hot" }),
        member("cold", { thread_id: "slack:C-cold" }),
        member("quiet", { thread_id: "slack:C-quiet" }),
        member("old", { thread_id: "slack:C-old" }),
      ],
      states: new Map([
        state("hot", { phase: "live" }),
        state("cold", {
          phase: "steady",
          idle_until: "2026-09-21T00:03:00.000Z",
        }),
        state("quiet", { phase: "steady" }),
        state("old", { phase: "history" }),
      ]),
    });
    assert.deepEqual(
      planned.map((item) => [item.lane, item.stream_key, item.next_due_at]),
      [
        ["interactive", "hot", "2026-09-21T00:00:00.000Z"],
        ["live", "cold", "2026-09-21T00:03:00.000Z"],
        ["live", "quiet", "2026-09-21T01:00:00.000Z"],
      ],
    );
    assert.ok(planned[0].priority > planned[1].priority);
  });

  it("keeps a history chat off the latest queue and still drains media", () => {
    const planned = planDueSyncWork({
      installation_id: "install-1",
      now: "2026-09-21T00:00:00.000Z",
      plane: "steady",
      members: [member("backfill", { thread_id: "slack:C-backfill" })],
      states: new Map([
        state("backfill", { phase: "history", media_pending: true }),
      ]),
    });
    assert.deepEqual(
      planned.map((item) => [item.lane, item.stream_key, item.next_due_at]),
      [["media", "backfill", "2026-09-21T00:00:00.000Z"]],
    );
    const missing = membersMissingLatestWork(
      [member("backfill"), member("caught-up"), member("bare")],
      [
        { stream_key: "backfill", generation: 1, lane: "media" },
        { stream_key: "backfill", generation: 1, lane: "history" },
        { stream_key: "caught-up", generation: 1, lane: "live" },
      ],
    );
    assert.deepEqual(
      missing.map((item) => item.stream_key),
      ["bare"],
    );
    const owingHistory = membersMissingLane(
      [member("backfill"), member("caught-up"), member("media-only")],
      [
        { stream_key: "backfill", generation: 1, lane: "live" },
        { stream_key: "caught-up", generation: 1, lane: "history" },
        { stream_key: "media-only", generation: 1, lane: "media" },
      ],
      "history",
    );
    assert.deepEqual(
      owingHistory.map((item) => item.stream_key),
      ["backfill", "media-only"],
    );
    assert.deepEqual(
      membersMissingBootstrapSeed(
        [member("backfill"), member("media-only"), member("fresh")],
        [
          { stream_key: "backfill", generation: 1, lane: "live" },
          { stream_key: "media-only", generation: 1, lane: "media" },
        ],
      ).map((item) => item.stream_key),
      ["media-only", "fresh"],
    );
  });

  it("schedules history backfill beside the open thread's latest row", () => {
    const planned = planDueSyncWork({
      installation_id: "install-1",
      now: "2026-09-21T00:00:00.000Z",
      plane: "bootstrap",
      preferredThreadId: "slack:C-backfill",
      members: [member("backfill", { thread_id: "slack:C-backfill" })],
      states: new Map([state("backfill", { phase: "history" })]),
    });
    assert.deepEqual(
      planned.map((item) => [item.lane, item.stream_key]),
      [["history", "backfill"]],
    );
  });

  it("schedules bootstrap history without touching idle live streams", () => {
    const planned = planDueSyncWork({
      installation_id: "install-1",
      now: "2026-09-21T00:00:00.000Z",
      plane: "bootstrap",
      members: [member("seed"), member("backfill"), member("ready")],
      states: new Map([
        state("seed", { phase: "unseeded" }),
        state("backfill", { phase: "history" }),
        state("ready", { phase: "steady" }),
      ]),
    });
    assert.deepEqual(
      planned.map((item) => [item.lane, item.stream_key, item.next_due_at]),
      [
        ["live", "seed", "2026-09-21T00:00:00.000Z"],
        ["history", "backfill", "2026-09-21T00:00:00.000Z"],
      ],
    );
  });

  it("reads first-seed head size from env and spreads leftover delays", () => {
    assert.equal(firstSeedHeadFromEnv({}), UNSEEN_SEED_PER_TICK);
    assert.equal(firstSeedHeadFromEnv({ REGENIC_SYNC_FIRST_SEED_HEAD: "8" }), 8);
    assert.equal(
      firstSeedStaggerDelayMs({ index: 0, count: 2, windowMs: 3_600_000 }),
      1_800_000,
    );
    assert.equal(
      firstSeedStaggerDelayMs({ index: 1, count: 2, windowMs: 3_600_000 }),
      3_600_000,
    );
  });

  it("enqueues catalog discovery instead of implying a full stream scan", () => {
    assert.equal(
      needsCatalogDueWork({ members: [], catalog: null }),
      true,
    );
    assert.equal(
      needsCatalogDueWork({
        members: [member("hot")],
        catalog: { complete: true },
      }),
      false,
    );
    assert.equal(
      needsCatalogDueWork({
        members: [member("hot")],
        catalog: { complete: false },
      }),
      false,
    );
    assert.equal(
      needsCatalogDueWork({
        members: [member("hot")],
        catalog: { complete: false, cursor: "p2" },
      }),
      true,
    );
    assert.equal(
      needsCatalogDueWork({
        member_count: 4,
        catalog: null,
      }),
      false,
    );
    assert.equal(
      needsCatalogDueWork({
        member_count: 4,
        catalog: { complete: true },
      }),
      false,
    );
    assert.equal(
      needsCatalogDueWork({ member_count: 0, catalog: { complete: true } }),
      true,
    );
    const item = catalogDueWork({
      installation_id: "install-1",
      now: "2026-09-21T00:00:00.000Z",
      generation: 2,
    });
    assert.equal(item.lane, "catalog");
    assert.equal(item.stream_key, SYNC_CATALOG_STREAM);
    assert.equal(item.id, "due:install-1:catalog:2:__catalog__");
  });

  it("skips members that already have unassigned work at this generation", () => {
    assert.deepEqual(dueWorkCoverageLanes("steady"), ["media"]);
    assert.deepEqual(dueWorkCoverageLanes("bootstrap"), ["history"]);
    const uncovered = uncoveredCatalogMembers(
      [
        member("channel:new"),
        member("channel:old"),
        member("__skip__", { stream_key: SYNC_CATALOG_STREAM }),
      ],
      [
        { stream_key: "channel:old", generation: 1 },
        { stream_key: SYNC_CATALOG_STREAM, generation: 1 },
      ],
    );
    assert.deepEqual(
      uncovered.map((item) => item.stream_key),
      ["channel:new"],
    );
  });

  it("plans 10_000 members without a per-tick cursor scan", () => {
    const now = "2026-09-21T00:00:00.000Z";
    const members = Array.from({ length: 10_000 }, (_, index) =>
      member(`channel:C${index}`, { thread_id: `slack:C${index}` }),
    );
    const states = new Map(
      members.map((item, index) =>
        state(item.stream_key, {
          phase: index % 20 === 0 ? "history" : "steady",
          idle_until:
            index % 7 === 0 ? "2026-09-21T00:05:00.000Z" : undefined,
        }),
      ),
    );
    const started = Date.now();
    const planned = planDueSyncWork({
      installation_id: "install-1",
      now,
      plane: "steady",
      preferredThreadId: "slack:C1",
      members,
      states,
    });
    const elapsed = Date.now() - started;
    const historyCount = members.filter(
      (_, index) => index % 20 === 0,
    ).length;
    assert.equal(planned.length, 10_000 - historyCount);
    assert.ok(planned.every((item) => item.lane !== "history"));
    assert.equal(planned[0].lane, "interactive");
    assert.equal(planned[0].stream_key, "channel:C1");
    assert.equal(planned[0].next_due_at, now);
    const dueNow = planned.filter((item) => item.next_due_at === now);
    assert.equal(dueNow.length, 1);
    assert.ok(
      dueNow.every(
        (item) =>
          item.lane === "interactive" ||
          members.findIndex((member) => member.stream_key === item.stream_key) %
            20 ===
            0,
      ),
    );
    const quiet = planned.find((item) => item.stream_key === "channel:C2");
    assert.equal(quiet.next_due_at, "2026-09-21T04:00:00.000Z");
    assert.ok(
      planned.filter((item) => item.next_due_at > now).length > 8_000,
    );
    assert.ok(
      elapsed < 500,
      `planDueSyncWork(10k) took ${elapsed}ms`,
    );
  });

  it("seeds a recent unseeded head and staggers the rest", () => {
    const now = "2026-09-21T00:00:00.000Z";
    const planned = planDueSyncWork({
      installation_id: "install-1",
      now,
      plane: "steady",
      preferredThreadId: "slack:C-hot",
      firstSeedLimit: 2,
      coldIdleMs: 3_600_000,
      members: [
        member("hot", {
          thread_id: "slack:C-hot",
          last_seen_at: "2026-09-21T00:00:00.000Z",
        }),
        member("recent-b", {
          thread_id: "slack:C-b",
          last_seen_at: "2026-09-21T00:00:30.000Z",
        }),
        member("recent-a", {
          thread_id: "slack:C-a",
          last_seen_at: "2026-09-21T00:00:40.000Z",
        }),
        member("tail-1", {
          thread_id: "slack:C-1",
          last_seen_at: "2026-09-20T00:00:00.000Z",
        }),
        member("tail-2", {
          thread_id: "slack:C-2",
          last_seen_at: "2026-09-19T00:00:00.000Z",
        }),
      ],
      states: new Map(),
    });
    const dueNow = planned.filter((item) => item.next_due_at === now);
    assert.deepEqual(
      dueNow.map((item) => [item.lane, item.stream_key]),
      [
        ["interactive", "hot"],
        ["live", "recent-a"],
        ["live", "recent-b"],
      ],
    );
    const deferred = planned.filter((item) => item.next_due_at !== now);
    assert.deepEqual(
      deferred.map((item) => item.stream_key),
      ["tail-1", "tail-2"],
    );
    assert.ok(deferred[0].next_due_at > now);
    assert.ok(deferred[1].next_due_at > deferred[0].next_due_at);
    assert.ok(deferred[1].next_due_at <= "2026-09-21T01:00:00.000Z");
  });

  it("does not due-now 10_000 unseeded streams", () => {
    const now = "2026-09-21T00:00:00.000Z";
    const members = Array.from({ length: 10_000 }, (_, index) =>
      member(`channel:C${index}`, {
        thread_id: `slack:C${index}`,
        last_seen_at: "2026-09-21T00:00:00.000Z",
      }),
    );
    const started = Date.now();
    const planned = planDueSyncWork({
      installation_id: "install-1",
      now,
      plane: "bootstrap",
      preferredThreadId: "slack:C1",
      members,
      states: new Map(),
    });
    const elapsed = Date.now() - started;
    const dueNow = planned.filter((item) => item.next_due_at === now);
    assert.equal(planned.length, 10_000);
    assert.equal(dueNow.length, 17);
    assert.equal(dueNow[0].lane, "interactive");
    assert.equal(dueNow[0].stream_key, "channel:C1");
    assert.ok(dueNow.slice(1).every((item) => item.lane === "live"));
    assert.ok(
      planned.filter((item) => item.next_due_at > now).length > 9_900,
    );
    const dueTimes = new Set(
      planned
        .filter((item) => item.next_due_at !== now)
        .map((item) => item.next_due_at),
    );
    assert.ok(dueTimes.size > 1_000);
    assert.ok(
      elapsed < 500,
      `planDueSyncWork(10k unseeded) took ${elapsed}ms`,
    );
  });
});

describe("sync run due-work selection", () => {
  it("maps modes onto claim lanes without a full catalog scan", () => {
    assert.equal(syncRunWorkPlane("quick_start"), "bootstrap");
    assert.equal(syncRunWorkPlane("archive"), "bootstrap");
    assert.equal(syncRunWorkPlane("continuous"), "steady");
    assert.deepEqual(syncRunWorkLanes("quick_start"), [
      "interactive",
      "live",
      "catalog",
    ]);
    assert.deepEqual(syncRunWorkLanes("continuous"), [
      "interactive",
      "live",
      "catalog",
      "media",
    ]);
    assert.deepEqual(syncRunWorkLanes("archive"), ["history"]);
  });

  it("wakes the open thread plus a recent head, including already-seeded streams", () => {
    const keys = selectQuickStartStreamKeys({
      preferredThreadId: "slack:C-open",
      limit: 2,
      members: [
        member(SYNC_CATALOG_STREAM),
        member("old", {
          thread_id: "slack:C-old",
          last_seen_at: "2026-09-20T00:00:00.000Z",
        }),
        member("seeded-recent", {
          thread_id: "slack:C-seeded",
          last_seen_at: "2026-09-21T12:00:00.000Z",
        }),
        member("open", {
          thread_id: "slack:C-open",
          last_seen_at: "2026-09-19T00:00:00.000Z",
        }),
        member("fresh", {
          thread_id: "slack:C-fresh",
          last_seen_at: "2026-09-21T11:00:00.000Z",
        }),
      ],
    });
    assert.deepEqual(keys, ["open", "seeded-recent", "fresh"]);
  });

  it("does not wake 10_000 streams for a quick start", () => {
    const members = Array.from({ length: 10_000 }, (_, index) =>
      member(`channel:C${index}`, {
        thread_id: `slack:C${index}`,
        last_seen_at: `2026-09-21T00:00:${String(index % 60).padStart(2, "0")}.000Z`,
      }),
    );
    const started = Date.now();
    const keys = selectSyncRunWakeKeys({
      mode: "quick_start",
      preferredThreadId: "slack:C1",
      members,
    });
    assert.equal(keys[0], "channel:C1");
    assert.equal(keys.length, 1 + UNSEEN_SEED_PER_TICK);
    assert.equal(
      selectSyncRunWakeKeys({ mode: "continuous", members }).length,
      0,
    );
    assert.deepEqual(
      selectSyncRunWakeKeys({
        mode: "archive",
        members,
        streamKeys: ["channel:C9", "channel:C9", ""],
      }),
      ["channel:C9"],
    );
    assert.ok(
      Date.now() - started < 250,
      "selecting wake keys should not scan-sleep 10k members",
    );
  });
});

describe("owed sync lanes", () => {
  it("owes history during backfill and never owes latest polling", () => {
    assert.deepEqual(
      owedSyncLanes({ phase: "history", media_pending: true }),
      ["history", "media"],
    );
    assert.deepEqual(owedSyncLanes({ phase: "steady", media_pending: false }), []);
  });

  it("keeps a pending due time and lets interactive cover latest", () => {
    const pending = syncWorkEnsurePlan({
      state: { phase: "history", media_pending: true },
      existing: [
        { lane: "live", status: "pending", run_id: null },
        { lane: "history", status: "running", run_id: null },
      ],
    });
    assert.deepEqual(pending, { enqueue: ["media"], cancel: ["live"] });

    const covered = syncWorkEnsurePlan({
      state: { phase: "steady", media_pending: false },
      existing: [{ lane: "interactive", status: "pending", run_id: null }],
    });
    assert.deepEqual(covered, { enqueue: [], cancel: ["interactive"] });

    const stale = syncWorkEnsurePlan({
      state: { phase: "live", media_pending: false },
      existing: [{ lane: "interactive", status: "pending", run_id: null }],
      preferred: false,
    });
    assert.deepEqual(stale, { enqueue: [], cancel: ["interactive"] });
    assert.equal(
      shouldReleaseInteractiveWork({
        lane: "interactive",
        threadId: "dsh:done",
        preferredThreadId: null,
      }),
      true,
    );
    assert.equal(
      shouldReleaseInteractiveWork({
        lane: "interactive",
        threadId: "dsh:open",
        preferredThreadId: "dsh:open",
      }),
      false,
    );
  });

  it("cancels pending history and media once the phase no longer owes them", () => {
    assert.deepEqual(
      syncWorkEnsurePlan({
        state: { phase: "steady", media_pending: false },
        existing: [
          { lane: "live", status: "pending", run_id: null },
          { lane: "history", status: "pending", run_id: null },
          { lane: "history", status: "running", run_id: null },
          { lane: "media", status: "pending", run_id: null },
        ],
      }),
      { enqueue: [], cancel: ["history", "live", "media"] },
    );
  });

  it("skips live for every install and seeds unseeded through history", () => {
    assert.deepEqual(
      owedSyncLanes({ phase: "steady", media_pending: true }, "backfill"),
      ["media"],
    );
    assert.deepEqual(
      syncWorkEnsurePlan({
        state: { phase: "live", media_pending: false },
        existing: [
          { lane: "live", status: "pending", run_id: null },
          { lane: "interactive", status: "pending", run_id: null },
        ],
      }),
      { enqueue: [], cancel: ["live", "interactive"] },
    );
    assert.deepEqual(dueWorkCoverageLanes("steady"), ["media"]);
    const planned = planSyncWorkGaps({
      installation_id: "push-1",
      now: "2026-11-16T00:00:00.000Z",
      policy: "backfill",
      gaps: [
        {
          stream_key: "chat:old",
          phase: "live",
          media_pending: false,
          generation: 1,
          missing_lane: "live",
        },
        {
          stream_key: "chat:new",
          phase: "unseeded",
          media_pending: false,
          generation: 1,
          missing_lane: "live",
        },
      ],
    });
    assert.deepEqual(planned.map((item) => [item.stream_key, item.lane]), [
      ["chat:new", "history"],
    ]);
  });

  it("opens history on the first push only when the driver can backfill", () => {
    assert.equal(phaseAfterPush({ polls: true }), "history");
    assert.equal(phaseAfterPush({ prior: "unseeded", polls: true }), "history");
    assert.equal(phaseAfterPush({ polls: true, policy: "incremental" }), "live");
    assert.equal(phaseAfterPush({ polls: false }), "live");
    assert.equal(phaseAfterPush({ prior: "history", polls: true }), null);
    assert.equal(phaseAfterPush({ prior: "live", polls: true }), null);
    assert.equal(mediaPendingAfterPush({ reported: true, polls: true }), true);
    assert.equal(mediaPendingAfterPush({ reported: false, polls: true }), false);
    assert.equal(mediaPendingAfterPush({ polls: true }), null);
    assert.equal(mediaPendingAfterPush({ reported: true, polls: false }), null);
  });

  it("keeps half a history claim for chats that have not imported a page", () => {
    const firstPage = [
      { id: "new-1" },
      { id: "new-2" },
      { id: "new-3" },
      { id: "new-4" },
    ];
    const backfill = [
      { id: "old-1" },
      { id: "old-2" },
      { id: "old-3" },
      { id: "old-4" },
    ];
    assert.deepEqual(
      selectHistoryClaim({ firstPage, backfill }, 4).map((item) => item.id),
      ["new-1", "new-2", "old-1", "old-2"],
    );
    assert.deepEqual(
      selectHistoryClaim({ firstPage: [], backfill }, 4).map((item) => item.id),
      ["old-1", "old-2", "old-3", "old-4"],
    );
    assert.deepEqual(
      selectHistoryClaim({ firstPage, backfill: [] }, 4).map((item) => item.id),
      ["new-1", "new-2", "new-3", "new-4"],
    );
    assert.equal(historyClaimIsFirstPage(null), true);
    assert.equal(historyClaimIsFirstPage({ phase: "unseeded" }), true);
    assert.equal(
      historyClaimIsFirstPage({ phase: "history", history_cursor: "older" }),
      false,
    );
    assert.equal(
      historyClaimIsFirstPage({ phase: "history" }),
      true,
    );
  });

  it("fairly rotates claimed history across installations", () => {
    const claimed = [
      { id: "a1", installation_id: "a" },
      { id: "a2", installation_id: "a" },
      { id: "a3", installation_id: "a" },
      { id: "b1", installation_id: "b" },
      { id: "c1", installation_id: "c" },
    ];
    assert.deepEqual(
      fairSelectSyncWork(claimed, 3).map((item) => item.id),
      ["a1", "b1", "c1"],
    );
  });

  it("plans a gap repair without a cursor", () => {
    const [item] = planSyncWorkGaps({
      installation_id: "install-1",
      now: "2026-09-21T00:00:05.000Z",
      gaps: [
        {
          stream_key: "chat:1",
          phase: "history",
          media_pending: false,
          generation: 2,
          missing_lane: "history",
        },
      ],
    });
    assert.equal(item.lane, "history");
    assert.equal(item.next_due_at, "2026-09-21T00:00:05.000Z");
    assert.equal(item.id, "due:install-1:history:2:chat:1");
    assert.equal("live_cursor" in item, false);
  });

  it("does not plan a latest poll for a steady or history gap", () => {
    const planned = planSyncWorkGaps({
      installation_id: "install-1",
      now: "2026-09-21T00:00:05.000Z",
      coldIdleMs: 3_600_000,
      preferredThreadId: "thread-open",
      gaps: [
        {
          stream_key: "chat:cold",
          phase: "steady",
          media_pending: false,
          idle_until: "2026-09-21T01:00:00.000Z",
          generation: 1,
          missing_lane: "live",
        },
        {
          stream_key: "chat:open",
          phase: "steady",
          media_pending: false,
          generation: 1,
          missing_lane: "interactive",
          thread_id: "thread-open",
        },
        {
          stream_key: "chat:history",
          phase: "history",
          media_pending: false,
          generation: 1,
          missing_lane: "live",
        },
      ],
    });
    assert.deepEqual(planned, []);
  });
});
