const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const {
  MemorySyncStore,
  SyncEngine,
  SyncSlotPool,
  applySyncCatalogMembers,
  noteSyncCatalogStream,
  currentSyncLane,
  deriveSyncPhase,
  emptySyncCatalog,
  lastHistoryWorkKey,
  planSyncWork,
  publishedSyncProgress,
  runInSyncLane,
  streamCursorUnseeded,
  summarizeSyncProgress,
  aggregateSyncProgress,
  scopeSyncCatalogMembers,
  syncLaneLimits,
  syncStateFromCursor,
} = require("../dist");

function member(streamKey, threadId, generation = 1) {
  return {
    installation_id: "feishu-1",
    stream_key: streamKey,
    thread_id: threadId,
    generation,
    discovered_at: "2026-08-31T00:00:00.000Z",
    last_seen_at: "2026-08-31T00:00:00.000Z",
  };
}

function stateMap(entries) {
  return new Map(
    entries.map(([key, phase]) => [
      key,
      {
        installation_id: "feishu-1",
        stream_key: key,
        phase,
        media_pending: false,
        generation: 1,
        updated_at: "2026-08-31T00:00:00.000Z",
        live_cursor: phase === "unseeded" ? undefined : JSON.stringify({ recent_seeded: true }),
        history_cursor:
          phase === "history"
            ? JSON.stringify({ recent_seeded: true, history_token: "h1" })
            : JSON.stringify({ recent_seeded: true }),
      },
    ]),
  );
}

describe("push catalog notes", () => {
  it("drops a push-only chat when the first census leaves it out", () => {
    const noted = noteSyncCatalogStream(emptySyncCatalog("feishu-1"), {
      installation_id: "feishu-1",
      stream_key: "room-9",
      thread_id: "feishu:room-9",
      now: "2026-11-16T00:00:00.000Z",
    });
    assert.equal(noted.members[0].generation, 0);
    const page = applySyncCatalogMembers(noted, {
      installation_id: "feishu-1",
      members: [{ stream_key: "chat:kept", thread_id: "feishu:kept" }],
      now: "2026-11-16T00:01:00.000Z",
      next_cursor: "p2",
      complete: false,
    });
    assert.equal(
      page.members.find((item) => item.stream_key === "room-9").generation,
      0,
    );
    const done = applySyncCatalogMembers(page, {
      installation_id: "feishu-1",
      members: [{ stream_key: "chat:kept", thread_id: "feishu:kept" }],
      now: "2026-11-16T00:02:00.000Z",
      complete: true,
    });
    assert.deepEqual(
      done.members.map((item) => item.stream_key),
      ["chat:kept"],
    );
  });

  it("does not open an incomplete census for the first push", () => {
    const noted = noteSyncCatalogStream(emptySyncCatalog("feishu-1"), {
      installation_id: "feishu-1",
      stream_key: "room-9",
      thread_id: "feishu:room-9",
      now: "2026-11-16T00:00:00.000Z",
    });
    assert.equal(noted.catalog, null);
    assert.deepEqual(
      noted.members.map((item) => item.stream_key),
      ["room-9"],
    );
  });

  it("adds a stream without opening a new census or dropping members", () => {
    const finished = applySyncCatalogMembers(emptySyncCatalog("feishu-1"), {
      installation_id: "feishu-1",
      members: [{ stream_key: "chat:old", thread_id: "feishu:old" }],
      now: "2026-11-16T00:00:00.000Z",
      complete: true,
    });
    const noted = noteSyncCatalogStream(finished, {
      installation_id: "feishu-1",
      stream_key: "room-9",
      thread_id: "feishu:room-9",
      now: "2026-11-16T00:01:00.000Z",
    });
    assert.equal(noted.catalog?.complete, true);
    assert.equal(noted.catalog?.generation, finished.catalog?.generation);
    assert.deepEqual(
      noted.members.map((item) => item.stream_key),
      ["chat:old", "room-9"],
    );
    const again = noteSyncCatalogStream(noted, {
      installation_id: "feishu-1",
      stream_key: "room-9",
      now: "2026-11-16T00:02:00.000Z",
    });
    assert.equal(again.members.find((item) => item.stream_key === "room-9")?.thread_id, "feishu:room-9");
    assert.equal(
      again.members.find((item) => item.stream_key === "room-9")?.discovered_at,
      "2026-11-16T00:01:00.000Z",
    );
  });

  it("stores sync state with the catalog note and ignores a different stream", async () => {
    const store = new MemorySyncStore();
    await store.applySyncCatalogPage({
      installation_id: "feishu-1",
      members: [{ stream_key: "chat:old", thread_id: "feishu:old" }],
      now: "2026-11-16T00:00:00.000Z",
      complete: true,
    });
    await store.noteSyncCatalogStream({
      installation_id: "feishu-1",
      stream_key: "room-9",
      now: "2026-11-16T00:01:00.000Z",
      sync_state: {
        installation_id: "feishu-1",
        stream_key: "room-9",
        phase: "history",
        media_pending: false,
        generation: 1,
        updated_at: "2026-11-16T00:01:00.000Z",
      },
    });
    assert.equal((await store.getSyncState("feishu-1", "room-9"))?.phase, "history");
    await store.noteSyncCatalogStream({
      installation_id: "feishu-1",
      stream_key: "room-8",
      now: "2026-11-16T00:02:00.000Z",
      sync_state: {
        installation_id: "other",
        stream_key: "room-8",
        phase: "live",
        media_pending: false,
        generation: 1,
        updated_at: "2026-11-16T00:02:00.000Z",
      },
    });
    assert.equal(await store.getSyncState("feishu-1", "room-8"), null);
    const catalog = await store.getSyncCatalog("feishu-1");
    assert.equal(
      catalog.members.some((item) => item.stream_key === "room-8"),
      true,
    );
  });
});

describe("sync catalog apply", () => {
  it("does not prune the previous generation until a census completes", () => {
    const first = applySyncCatalogMembers(emptySyncCatalog("feishu-1"), {
      installation_id: "feishu-1",
      members: [{ stream_key: "chat:old", thread_id: "feishu:old" }],
      now: "2026-08-31T00:00:00.000Z",
      next_cursor: "p2",
      complete: false,
    });
    assert.equal(first.members.length, 1);
    assert.equal(first.catalog.complete, false);
    assert.equal(first.catalog.generation, 1);

    const second = applySyncCatalogMembers(first, {
      installation_id: "feishu-1",
      members: [{ stream_key: "chat:new", thread_id: "feishu:new" }],
      now: "2026-08-31T00:01:00.000Z",
      complete: true,
    });
    assert.deepEqual(
      second.members.map((item) => item.stream_key).sort(),
      ["chat:new", "chat:old"],
    );

    const recensus = applySyncCatalogMembers(second, {
      installation_id: "feishu-1",
      members: [{ stream_key: "chat:hot", thread_id: "feishu:hot" }],
      now: "2026-08-31T00:06:00.000Z",
      next_cursor: "p2",
      complete: false,
    });
    assert.equal(recensus.catalog.generation, 2);
    assert.equal(recensus.members.length, 3);

    const done = applySyncCatalogMembers(recensus, {
      installation_id: "feishu-1",
      members: [{ stream_key: "chat:hot", thread_id: "feishu:hot" }],
      now: "2026-08-31T00:07:00.000Z",
      complete: true,
    });
    assert.deepEqual(
      done.members.map((item) => item.stream_key),
      ["chat:hot"],
    );
    assert.equal(done.catalog.complete, true);
  });

  it("drops an in-progress census when a directory page replaces it", () => {
    const census = applySyncCatalogMembers(emptySyncCatalog("feishu-1"), {
      installation_id: "feishu-1",
      members: [
        { stream_key: "chat:a", thread_id: "feishu:a" },
        { stream_key: "chat:b", thread_id: "feishu:b" },
      ],
      now: "2026-08-31T00:00:00.000Z",
      next_cursor: "p2",
      complete: false,
    });
    const picked = applySyncCatalogMembers(census, {
      installation_id: "feishu-1",
      members: [{ stream_key: "chat:a", thread_id: "feishu:a" }],
      now: "2026-08-31T00:01:00.000Z",
      complete: true,
      replaces: true,
    });
    assert.deepEqual(
      picked.members.map((item) => item.stream_key),
      ["chat:a"],
    );
    assert.equal(picked.catalog.complete, true);
    assert.equal(picked.catalog.cursor, undefined);
  });

  it("keeps earlier chats when a finished page is not the whole directory", () => {
    const seeded = applySyncCatalogMembers(emptySyncCatalog("feishu-1"), {
      installation_id: "feishu-1",
      members: [{ stream_key: "chat:quiet", thread_id: "feishu:quiet" }],
      now: "2026-08-31T00:00:00.000Z",
      complete: true,
    });
    const again = applySyncCatalogMembers(seeded, {
      installation_id: "feishu-1",
      members: [{ stream_key: "chat:hot", thread_id: "feishu:hot", label: "Hot" }],
      now: "2026-08-31T00:05:00.000Z",
      complete: true,
    });
    assert.equal(again.catalog.generation, seeded.catalog.generation);
    assert.deepEqual(
      again.members.map((item) => item.stream_key).sort(),
      ["chat:hot", "chat:quiet"],
    );
    const missed = applySyncCatalogMembers(again, {
      installation_id: "feishu-1",
      members: [],
      now: "2026-08-31T00:10:00.000Z",
      complete: true,
    });
    assert.equal(missed.members.length, 2);
  });
});

describe("sync phase", () => {
  it("treats a missing cursor as unseeded without parsing wire encodings", () => {
    assert.equal(streamCursorUnseeded(undefined), true);
    assert.equal(streamCursorUnseeded(""), true);
    assert.equal(streamCursorUnseeded("{}"), false);
    assert.equal(streamCursorUnseeded("-1:2"), false);
    assert.equal(
      deriveSyncPhase({ live_cursor: undefined }),
      "unseeded",
    );
    assert.equal(
      deriveSyncPhase({ live_cursor: JSON.stringify({ recent_seeded: true, history_token: "h" }) }),
      "unseeded",
    );
    assert.equal(
      deriveSyncPhase({
        live_cursor: "opaque",
        fallback_phase: "live",
      }),
      "live",
    );
    assert.equal(
      deriveSyncPhase({
        live_cursor: "opaque",
        poll_hint: { live_seeded: true, history_pending: true },
      }),
      "history",
    );
    assert.equal(
      syncStateFromCursor({
        installation_id: "feishu-1",
        stream_key: "chat:1",
        now: "2026-08-31T00:00:00.000Z",
      }).phase,
      "unseeded",
    );
  });

  it("uses poll_hint for DSH-style resume without peeking the cursor string", () => {
    assert.equal(
      deriveSyncPhase({
        live_cursor: "-1:2",
        poll_hint: { live_seeded: false },
      }),
      "unseeded",
    );
    assert.equal(
      deriveSyncPhase({
        live_cursor: "6441",
        poll_hint: { live_seeded: true, history_pending: false },
      }),
      "live",
    );
  });
});

describe("sync engine heal", () => {
  it("reopens falsely live streams after operational clear wiped cursors", async () => {
    const store = new MemorySyncStore();
    await store.putSyncState({
      installation_id: "dsh-1",
      stream_key: "session:a",
      phase: "live",
      live_cursor: "10",
      history_cursor: "10",
      media_pending: false,
      generation: 1,
      updated_at: "2026-08-31T00:00:00.000Z",
    });
    await store.putSyncState({
      installation_id: "dsh-1",
      stream_key: "session:b",
      phase: "live",
      live_cursor: "-1:4",
      history_cursor: "-1:4",
      media_pending: false,
      generation: 1,
      updated_at: "2026-08-31T00:00:00.000Z",
    });
    const engine = new SyncEngine(store, {
      now: () => "2026-08-31T00:01:00.000Z",
    });
    const work = await engine.plan({
      installation_id: "dsh-1",
      humanIdle: false,
      cursorStates: new Map([
        ["session:a", undefined],
        ["session:b", "-1:4"],
      ]),
      fallbackMembers: [
        member("session:a", "dsh:a"),
        member("session:b", "dsh:b"),
      ].map((item) => ({ ...item, installation_id: "dsh-1" })),
    });
    assert.deepEqual(
      (await store.listSyncStates("dsh-1"))
        .map((state) => [state.stream_key, state.phase])
        .sort(),
      [
        ["session:a", "unseeded"],
        // Non-empty wire cursor is opaque — next poll_hint corrects phase.
        ["session:b", "live"],
      ],
    );
    assert.deepEqual(
      work
        .filter((item) => item.lane === "live")
        .map((item) => item.stream_key)
        .sort(),
      ["session:a", "session:b"],
    );
  });

  it("does not heal live streams that were not mounted this tick", async () => {
    const store = new MemorySyncStore();
    await store.putSyncState({
      installation_id: "dsh-1",
      stream_key: "session:orphan",
      phase: "live",
      live_cursor: "99",
      history_cursor: "99",
      media_pending: false,
      generation: 1,
      updated_at: "2026-08-31T00:00:00.000Z",
    });
    await store.putSyncState({
      installation_id: "dsh-1",
      stream_key: "session:mounted",
      phase: "live",
      live_cursor: "10",
      history_cursor: "10",
      media_pending: false,
      generation: 1,
      updated_at: "2026-08-31T00:00:00.000Z",
    });
    const engine = new SyncEngine(store, {
      now: () => "2026-08-31T00:01:00.000Z",
    });
    await engine.plan({
      installation_id: "dsh-1",
      humanIdle: true,
      cursorStates: new Map([["session:mounted", undefined]]),
      fallbackMembers: [
        {
          ...member("session:mounted", "dsh:mounted"),
          installation_id: "dsh-1",
        },
      ],
    });
    assert.equal(
      (await store.getSyncState("dsh-1", "session:orphan"))?.phase,
      "live",
    );
    assert.equal(
      (await store.getSyncState("dsh-1", "session:mounted"))?.phase,
      "unseeded",
    );
  });
});

describe("sync scheduler", () => {
  it("keeps catalog moving while the human is present and never history-polls the open thread", () => {
    const selected = planSyncWork({
      members: [
        member("chat:open", "feishu:open"),
        member("chat:a", "feishu:a"),
        member("chat:b", "feishu:b"),
      ],
      states: stateMap([
        ["chat:open", "history"],
        ["chat:a", "history"],
        ["chat:b", "live"],
      ]),
      preferredThreadId: "feishu:open",
      humanIdle: false,
      catalogIncomplete: true,
      now: "2026-08-31T00:00:00.000Z",
    });
    assert.deepEqual(
      selected.map((item) => `${item.lane}:${item.stream_key}:${item.older ? "older" : "live"}`),
      [
        "interactive:chat:open:live",
        "live:chat:b:live",
        "catalog:__catalog__:live",
        "history:chat:a:older",
      ],
    );
    assert.equal(syncLaneLimits(false, true).history, 1);
  });

  it("backfills other threads when idle and rotates history", () => {
    const selected = planSyncWork({
      members: [
        member("chat:open", "feishu:open"),
        member("chat:a", "feishu:a"),
        member("chat:b", "feishu:b"),
      ],
      states: stateMap([
        ["chat:open", "live"],
        ["chat:a", "history"],
        ["chat:b", "history"],
      ]),
      preferredThreadId: "feishu:open",
      humanIdle: true,
      catalogIncomplete: false,
      rotateFrom: "chat:a",
      now: "2026-08-31T00:00:00.000Z",
    });
    assert.deepEqual(
      selected.map((item) => `${item.lane}:${item.stream_key}:${item.older ? "older" : "live"}`),
      ["interactive:chat:open:live", "history:chat:b:older", "history:chat:a:older"],
    );
    assert.equal(lastHistoryWorkKey(selected), "chat:a");
  });

  it("seeds unseen streams on the live lane before history", () => {
    const selected = planSyncWork({
      members: [member("chat:new", "feishu:new"), member("chat:old", "feishu:old")],
      states: stateMap([
        ["chat:new", "unseeded"],
        ["chat:old", "history"],
      ]),
      humanIdle: true,
      catalogIncomplete: false,
      now: "2026-08-31T00:00:00.000Z",
    });
    assert.equal(selected[0].lane, "live");
    assert.equal(selected[0].stream_key, "chat:new");
    assert.equal(selected[0].older, false);
    assert.equal(selected[0].media, false);
  });

  it("rotates sticky unseeded streams so empty sessions cannot monopolize", () => {
    const states = stateMap([
      ["chat:a", "unseeded"],
      ["chat:b", "unseeded"],
      ["chat:c", "unseeded"],
    ]);
    const first = planSyncWork({
      members: [
        member("chat:a", "feishu:a"),
        member("chat:b", "feishu:b"),
        member("chat:c", "feishu:c"),
      ],
      states,
      humanIdle: false,
      catalogIncomplete: false,
      now: "2026-08-31T00:00:00.000Z",
    });
    assert.deepEqual(
      first.filter((item) => item.lane === "live").map((item) => item.stream_key),
      ["chat:a", "chat:b"],
    );
    const second = planSyncWork({
      members: [
        member("chat:a", "feishu:a"),
        member("chat:b", "feishu:b"),
        member("chat:c", "feishu:c"),
      ],
      states,
      humanIdle: false,
      catalogIncomplete: false,
      rotateSeedFrom: "chat:b",
      now: "2026-08-31T00:00:01.000Z",
    });
    assert.deepEqual(
      second.filter((item) => item.lane === "live").map((item) => item.stream_key),
      ["chat:c", "chat:a"],
    );
  });

  it("schedules media on its own lane after text pages", () => {
    const states = stateMap([
      ["chat:open", "live"],
      ["chat:other", "live"],
      ["chat:pic", "live"],
    ]);
    states.get("chat:pic").media_pending = true;
    const selected = planSyncWork({
      members: [
        member("chat:open", "feishu:open"),
        member("chat:other", "feishu:other"),
        member("chat:pic", "feishu:pic"),
      ],
      states,
      preferredThreadId: "feishu:open",
      humanIdle: true,
      catalogIncomplete: false,
      now: "2026-08-31T00:00:00.000Z",
    });
    assert.deepEqual(
      selected.map((item) => `${item.lane}:${item.stream_key}:${item.media ? "media" : "text"}`),
      ["interactive:chat:open:text", "live:chat:other:text", "media:chat:pic:media"],
    );
  });

  it("drains media for the open thread after its text page", () => {
    const states = stateMap([
      ["chat:open", "live"],
      ["chat:other", "live"],
    ]);
    states.get("chat:open").media_pending = true;
    states.get("chat:other").media_pending = true;
    const selected = planSyncWork({
      members: [
        member("chat:open", "feishu:open"),
        member("chat:other", "feishu:other"),
      ],
      states,
      preferredThreadId: "feishu:open",
      humanIdle: false,
      catalogIncomplete: false,
      now: "2026-08-31T00:00:00.000Z",
      limits: { media: 2 },
    });
    assert.deepEqual(
      selected.map((item) => `${item.lane}:${item.stream_key}:${item.media ? "media" : "text"}`),
      [
        "interactive:chat:open:text",
        "live:chat:other:text",
        "media:chat:open:media",
        "media:chat:other:media",
      ],
    );
  });
});

describe("sync slot pool", () => {
  it("reserves an interactive slot that backfill cannot take", async () => {
    const pool = new SyncSlotPool({ total: 2, reserved: { interactive: 1 } });
    assert.equal(pool.tryAcquire("live"), true);
    assert.equal(pool.tryAcquire("history"), false);
    assert.equal(pool.tryAcquire("interactive"), true);
    pool.release("interactive");
    assert.equal(pool.tryAcquire("history"), false);
    pool.release("live");
    assert.equal(pool.tryAcquire("history"), true);
    pool.reset();
  });

  it("does not let a reserved lane spend another lane's slot", () => {
    const pool = new SyncSlotPool({
      total: 4,
      reserved: { interactive: 1, live: 2, history: 1 },
    });
    assert.equal(pool.tryAcquire("live"), true);
    assert.equal(pool.tryAcquire("live"), true);
    assert.equal(pool.tryAcquire("live"), false);
    assert.equal(pool.tryAcquire("interactive"), true);
    assert.equal(pool.tryAcquire("history"), true);
    pool.reset();
  });

  it("keeps an interactive slot beside 8 latest and 4 history", () => {
    const pool = new SyncSlotPool({
      total: 13,
      reserved: { interactive: 1, live: 8, history: 4 },
    });
    for (let i = 0; i < 8; i += 1) {
      assert.equal(pool.tryAcquire("live"), true);
    }
    assert.equal(pool.tryAcquire("live"), false);
    for (let i = 0; i < 4; i += 1) {
      assert.equal(pool.tryAcquire("history"), true);
    }
    assert.equal(pool.tryAcquire("history"), false);
    assert.equal(pool.tryAcquire("interactive"), true);
    pool.reset();
  });

  it("propagates the current lane through async context", async () => {
    assert.equal(currentSyncLane(), "live");
    await runInSyncLane("interactive", async () => {
      assert.equal(currentSyncLane(), "interactive");
    });
    assert.equal(currentSyncLane(), "live");
  });
});

describe("sync engine", () => {
  it("does not keep a catalog lane when known chats have no page cursor", async () => {
    const store = new MemorySyncStore();
    await store.noteSyncCatalogStream({
      installation_id: "feishu-1",
      stream_key: "room-9",
      thread_id: "feishu:room-9",
      now: "2026-11-16T00:00:00.000Z",
    });
    const engine = new SyncEngine(store, {
      now: () => "2026-11-16T00:00:00.000Z",
    });
    const planned = await engine.plan({
      installation_id: "feishu-1",
      humanIdle: true,
    });
    assert.equal(planned.some((item) => item.lane === "catalog"), false);
  });

  it("keeps a catalog lane while a directory page cursor is outstanding", async () => {
    const store = new MemorySyncStore();
    await store.applySyncCatalogPage({
      installation_id: "feishu-1",
      members: [{ stream_key: "room-9", thread_id: "feishu:room-9" }],
      now: "2026-11-16T00:00:00.000Z",
      next_cursor: "p2",
      complete: false,
    });
    const engine = new SyncEngine(store, {
      now: () => "2026-11-16T00:00:00.000Z",
    });
    const planned = await engine.plan({
      installation_id: "feishu-1",
      humanIdle: true,
    });
    assert.equal(planned.some((item) => item.lane === "catalog"), true);
  });

  it("pages a directory without dropping known members mid-census", async () => {
    const store = new MemorySyncStore();
    const engine = new SyncEngine(store, {
      now: () => "2026-08-31T00:00:00.000Z",
    });
    const pages = [
      {
        members: [{ stream_key: "chat:1", thread_id: "feishu:1" }],
        next_cursor: "p2",
        complete: false,
      },
      {
        members: [{ stream_key: "chat:2", thread_id: "feishu:2" }],
        complete: true,
      },
    ];
    let index = 0;
    const source = {
      async listDirectory() {
        return pages[index++] ?? pages[pages.length - 1];
      },
    };
    const first = await engine.refreshCatalog({
      installation_id: "feishu-1",
      source,
      pages: 1,
    });
    assert.equal(first.members.length, 1);
    assert.equal(first.catalog.complete, false);
    const second = await engine.refreshCatalog({
      installation_id: "feishu-1",
      source,
      pages: 1,
    });
    assert.deepEqual(
      second.members.map((item) => item.stream_key),
      ["chat:1", "chat:2"],
    );
    assert.equal(second.catalog.complete, true);

    const planned = await engine.plan({
      installation_id: "feishu-1",
      humanIdle: false,
      preferredThreadId: "feishu:2",
    });
    assert.equal(
      planned.some((item) => item.lane === "catalog"),
      false,
    );
    assert.equal(planned[0].lane, "interactive");
    assert.equal(planned[0].stream_key, "chat:2");
  });

  it("skips the directory census when pages is 0", async () => {
    const store = new MemorySyncStore();
    const engine = new SyncEngine(store);
    let listed = 0;
    const source = {
      async listDirectory() {
        listed += 1;
        return { members: [{ stream_key: "chat:1" }], complete: true };
      },
    };
    const view = await engine.refreshCatalog({
      installation_id: "feishu-1",
      source,
      pages: 0,
    });
    assert.equal(listed, 0);
    assert.equal(view.members.length, 0);
  });

  it("plans only mounted members when an explicit scope is provided", async () => {
    const store = new MemorySyncStore();
    const engine = new SyncEngine(store);
    await store.applySyncCatalogPage({
      installation_id: "feishu-1",
      members: [
        member("chat:1", "feishu:1"),
        member("chat:2", "feishu:2"),
        member("chat:3", "feishu:3"),
      ],
      now: "2026-08-31T00:00:00.000Z",
      complete: true,
    });
    const scoped = [
      member("chat:1", "feishu:1"),
      member("chat:2", "feishu:2"),
    ];
    const planned = await engine.plan({
      installation_id: "feishu-1",
      humanIdle: false,
      members: scoped,
    });
    const liveKeys = planned
      .filter((item) => item.lane === "live" || item.lane === "interactive")
      .map((item) => item.stream_key);
    assert.ok(liveKeys.every((key) => key === "chat:1" || key === "chat:2"));
    assert.equal(liveKeys.includes("chat:3"), false);
  });
});

describe("sync progress", () => {
  it("scopes catalog members to mounted streams", () => {
    const catalog = [
      member("chat:1", "feishu:1"),
      member("chat:2", "feishu:2"),
      member("chat:3", "feishu:3"),
    ];
    const scoped = scopeSyncCatalogMembers(
      catalog,
      new Set(["chat:1", "chat:2"]),
      [member("chat:9", "feishu:9")],
    );
    assert.deepEqual(
      scoped.map((item) => item.stream_key),
      ["chat:1", "chat:2"],
    );
    const fallback = scopeSyncCatalogMembers(
      catalog,
      new Set(["chat:missing"]),
      [member("chat:9", "feishu:9")],
    );
    assert.deepEqual(
      fallback.map((item) => item.stream_key),
      ["chat:9"],
    );
  });

  it("counts catalog members and does not treat missing state as seeded", () => {
    const progress = summarizeSyncProgress(
      {
        members: [
          member("chat:1", "feishu:1"),
          member("chat:2", "feishu:2"),
          member("chat:3", "feishu:3"),
        ],
        catalog: {
          installation_id: "feishu-1",
          complete: false,
          generation: 1,
          updated_at: "2026-08-31T00:00:00.000Z",
        },
      },
      [
        {
          installation_id: "feishu-1",
          stream_key: "chat:1",
          phase: "live",
          media_pending: false,
          generation: 1,
          updated_at: "2026-08-31T00:00:00.000Z",
        },
        {
          installation_id: "feishu-1",
          stream_key: "chat:2",
          phase: "history",
          media_pending: true,
          generation: 1,
          updated_at: "2026-08-31T00:00:00.000Z",
        },
      ],
    );
    assert.deepEqual(progress, {
      discovered: 3,
      seeded: 2,
      unseeded: 1,
      backfilling: 1,
      media_pending: 1,
      catalog_complete: false,
      catalog_scanning: false,
      bootstrap_pending: 2,
      steady: 1,
    });
    const walking = summarizeSyncProgress(
      {
        members: [member("chat:1", "feishu:1")],
        catalog: {
          installation_id: "feishu-1",
          complete: false,
          cursor: "p2",
          generation: 1,
          updated_at: "2026-08-31T00:00:00.000Z",
        },
      },
      [],
    );
    assert.equal(walking.catalog_complete, false);
    assert.equal(walking.catalog_scanning, true);
    const finished = summarizeSyncProgress(
      {
        members: [member("chat:1", "feishu:1")],
        catalog: {
          installation_id: "feishu-1",
          complete: true,
          generation: 1,
          updated_at: "2026-08-31T00:00:00.000Z",
        },
      },
      [],
    );
    assert.equal(finished.catalog_complete, true);
    assert.equal(finished.catalog_scanning, false);
  });

  it("hides coverage until a catalog page has been stored", () => {
    assert.equal(
      publishedSyncProgress(emptySyncCatalog("feishu-1"), []),
      null,
    );
  });

  it("aggregates only installs that have started discovering", () => {
    const total = aggregateSyncProgress([
      {
        discovered: 0,
        seeded: 0,
        unseeded: 0,
        backfilling: 0,
        media_pending: 0,
        catalog_complete: false,
        bootstrap_pending: 0,
        steady: 0,
      },
      {
        discovered: 10,
        seeded: 8,
        unseeded: 2,
        backfilling: 1,
        media_pending: 0,
        catalog_complete: true,
        bootstrap_pending: 3,
        steady: 7,
      },
      {
        discovered: 5,
        seeded: 5,
        unseeded: 0,
        backfilling: 0,
        media_pending: 2,
        catalog_complete: true,
        bootstrap_pending: 0,
        steady: 5,
      },
    ]);
    assert.equal(total.discovered, 15);
    assert.equal(total.seeded, 13);
    assert.equal(total.backfilling, 1);
    assert.equal(total.bootstrap_pending, 3);
    assert.equal(total.steady, 12);
    assert.equal(total.catalog_complete, true);
  });
});
