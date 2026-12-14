const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const {
  escapeLikeLiteral,
  formatInboxDigest,
  headsByThread,
  inboxDigest,
  inboxDigestEventOrPrefChanged,
  parseInboxDigest,
  normalizeInboxLimit,
  oldestInboxCursor,
  selectInboxItems,
  summarizeInboxItems,
  takeRecentInboxItems,
  threadExternalIdLike,
  MemoryAuthorityStore,
  isPushInboxDecision,
} = require("../dist");

describe("inbox digest parse", () => {
  it("round-trips ISO timestamps that contain colons", () => {
    const digest = formatInboxDigest({
      count: 3,
      latest_at: "2026-08-23T00:00:01.000Z",
      latest_id: "e2",
      pref_count: 1,
      pref_updated_at: "2026-08-23T00:01:00.000Z",
      work_updated_at: "2026-08-23T00:02:00.000Z",
      surface_generation: "dsh:inst-1:3",
    });
    assert.deepEqual(parseInboxDigest(digest), {
      count: 3,
      latest_at: "2026-08-23T00:00:01.000Z",
      latest_id: "e2",
      pref_count: 1,
      pref_updated_at: "2026-08-23T00:01:00.000Z",
      work_updated_at: "2026-08-23T00:02:00.000Z",
      surface_generation: "dsh:inst-1:3",
    });
    assert.deepEqual(parseInboxDigest("0:::0:"), {
      count: 0,
      latest_at: "",
      latest_id: "",
      pref_count: 0,
      pref_updated_at: "",
      work_updated_at: "",
      surface_generation: "",
    });
  });

  it("treats a new ingest as an event change, not a surface-only bump", () => {
    const previous = parseInboxDigest(
      formatInboxDigest({
        count: 1,
        latest_at: "2026-08-23T00:00:00.000Z",
        latest_id: "e1",
        pref_count: 0,
        pref_updated_at: "",
      }),
    );
    const next = parseInboxDigest(
      formatInboxDigest({
        count: 1,
        latest_at: "2026-08-23T00:00:01.000Z",
        latest_id: "e2",
        pref_count: 0,
        pref_updated_at: "",
        surface_generation: "dsh:1",
      }),
    );
    assert.equal(inboxDigestEventOrPrefChanged(previous, next), true);
    const surfaceOnly = parseInboxDigest(`${formatInboxDigest({
      count: 1,
      latest_at: "2026-08-23T00:00:00.000Z",
      latest_id: "e1",
      pref_count: 0,
      pref_updated_at: "",
    })}&s=dsh:2`);
    assert.equal(inboxDigestEventOrPrefChanged(previous, surfaceOnly), false);
  });
});

describe("inbox query helpers", () => {
  it("uses the same push eligibility for memory event scans, including policy folds and human holds", async () => {
    const store = new MemoryAuthorityStore();
    const at = "2026-08-23T00:00:00.000Z";
    const variants = [
      ["current_work", [], "room"],
      ["pending", ["needs_review"], "room"],
      ["pending", ["policy_default_personal_attention"], "folded"],
      ["pending", ["needs_review", "human_triage"], "room"],
      ["outside_current_work", [], "room"],
      ["current_work", ["task"], "room"],
      ["current_work", [], "hidden"],
    ];
    for (const [i, [disposition, reason_codes, target]] of variants.entries()) {
      const event = await store.append({
        id: `e${i}`, org_id: "org", source: "chat", external_id: `${target}:${i}`,
        thread_id: `chat:${target}`, occurred_at: at, actor_id: "person",
        required_scope_ids: [], content_hash: "a".repeat(64),
        content_media_type: "text/plain", content_byte_size: 1, expected_head_id: null,
      });
      const decision = {
        event_id: event.id, org_id: "org", disposition, reason_codes,
        layer: "L1_event", score: 1, decided_at: at,
      };
      await store.putDispositionIfAbsent(decision);
      assert.equal(isPushInboxDecision(decision), [0, 1, 2, 5, 6].includes(i));
    }
    for (const [target, hidden_reason] of [["folded", "policy"], ["hidden", "human"]]) {
      const visibility = hidden_reason === "policy"
        ? await store.setConversationPolicyVisibility({
          org_id: "org", thread_id: `chat:${target}`, hidden: true,
          expected_visibility_version: 0, updated_at: at,
        })
        : await store.setConversationVisibility({
          org_id: "org", thread_id: `chat:${target}`, hidden: true,
          expected_version: 0, command_id: `hide-${target}`, issued_at: at, updated_at: at,
        });
      assert.equal(visibility.outcome, "applied");
    }
    const query = { tasks: false, push_candidates: true, limit: 2 };
    const recent = await store.listInbox("org", query);
    assert.deepEqual(recent.map((row) => row.event.id), ["e1", "e2"]);
    assert.deepEqual((await store.listInbox("org", {
      ...query, before: at, before_id: "e1",
    })).map((row) => row.event.id), ["e0"]);
    assert.deepEqual((await store.listInbox("org", { tasks: false })).map((row) => row.event.id), ["e0"]);
  });

  it("counts current work by conversation, not every event", () => {
    const items = [
      {
        decision: { disposition: "current_work" },
        event: {
          id: "e1",
          source: "dsh",
          external_id: "session-x:1",
          ingested_at: "2026-08-23T00:00:00.000Z",
        },
      },
      {
        decision: { disposition: "current_work" },
        event: {
          id: "e2",
          source: "dsh",
          external_id: "session-x:2",
          ingested_at: "2026-08-23T00:00:01.000Z",
        },
      },
    ];
    const summary = summarizeInboxItems(items);
    assert.equal(summary.count, 1);
    assert.equal(
      summary.digest,
      formatInboxDigest({
        count: 1,
        latest_at: "2026-08-23T00:00:01.000Z",
        latest_id: "e2",
        pref_count: 0,
        pref_updated_at: "",
      }),
    );
  });

  it("changes the digest when a conversation pref is saved", () => {
    const items = [
      {
        event: {
          id: "e1",
          source: "dsh",
          external_id: "session-x:1",
          ingested_at: "2026-08-23T00:00:00.000Z",
        },
      },
    ];
    const before = inboxDigest(items);
    const after = inboxDigest(items, [{ updated_at: "2026-08-23T00:01:00.000Z" }]);
    assert.notEqual(before, after);
    assert.match(after, /:1:2026-08-23T00:01:00.000Z$/);
  });

  it("changes the digest when work or write-back updates", () => {
    const before = formatInboxDigest({
      count: 1,
      latest_at: "2026-08-23T00:00:00.000Z",
      latest_id: "e1",
      pref_count: 0,
      pref_updated_at: "",
    });
    const after = formatInboxDigest({
      count: 1,
      latest_at: "2026-08-23T00:00:00.000Z",
      latest_id: "e1",
      pref_count: 0,
      pref_updated_at: "",
      work_updated_at: "2026-08-23T00:02:00.000Z",
    });
    assert.notEqual(before, after);
    assert.match(after, /&w=2026-08-23T00:02:00.000Z$/);
  });

  it("escapes LIKE wildcards in a thread target prefix", () => {
    assert.equal(escapeLikeLiteral("a_b%c\\d"), "a\\_b\\%c\\\\d");
    assert.equal(threadExternalIdLike("a_b"), "a\\_b:%");
  });

  it("keeps the last visible message as the head and drops a newer working marker", () => {
    const visible = {
      decision: {
        disposition: "current_work",
        reason_codes: ["actionable"],
      },
      event: {
        id: "e1",
        source: "dsh",
        external_id: "session-x:1",
        occurred_at: "2026-08-22T10:43:00.000Z",
        ingested_at: "2026-08-22T10:43:00.000Z",
      },
    };
    const working = {
      decision: {
        disposition: "current_work",
        reason_codes: ["thread_status"],
      },
      event: {
        id: "e2",
        source: "dsh",
        external_id: "session-x:2",
        occurred_at: "2026-08-22T10:44:00.000Z",
        ingested_at: "2026-08-22T10:44:00.000Z",
      },
    };
    const other = {
      decision: {
        disposition: "current_work",
        reason_codes: ["actionable"],
      },
      event: {
        id: "e3",
        source: "dsh",
        external_id: "session-z:1",
        occurred_at: "2026-08-22T12:00:00.000Z",
        ingested_at: "2026-08-22T12:00:00.000Z",
      },
    };
    const heads = headsByThread([visible, working, other]);
    assert.deepEqual(
      heads.map((item) => item.event.id).sort(),
      ["e1", "e3"],
    );
    const selected = selectInboxItems([visible, working, other], { heads: true });
    assert.deepEqual(
      selected.map((item) => item.event.id).sort(),
      ["e1", "e3"],
    );
  });

  it("uses a sibling outside current work as the list face", () => {
    const noise = {
      decision: {
        disposition: "outside_current_work",
        reason_codes: ["noise"],
      },
      event: {
        id: "e1",
        source: "dsh",
        external_id: "session-x:1",
        occurred_at: "2026-08-22T10:43:00.000Z",
        ingested_at: "2026-08-22T10:43:00.000Z",
      },
    };
    const working = {
      decision: {
        disposition: "current_work",
        reason_codes: ["thread_status"],
      },
      event: {
        id: "e2",
        source: "dsh",
        external_id: "session-x:2",
        occurred_at: "2026-08-22T10:44:00.000Z",
        ingested_at: "2026-08-22T10:44:00.000Z",
      },
    };
    const heads = selectInboxItems([noise, working], { heads: true });
    assert.deepEqual(
      heads.map((item) => item.event.id),
      ["e1"],
    );
  });

  it("does not list a conversation that is only a working marker", () => {
    const working = {
      decision: {
        disposition: "current_work",
        reason_codes: ["thread_status"],
      },
      event: {
        id: "e2",
        source: "dsh",
        external_id: "session-empty:2",
        occurred_at: "2026-08-22T10:43:00.000Z",
        ingested_at: "2026-08-22T10:43:00.000Z",
      },
    };
    assert.deepEqual(headsByThread([working]), []);
    assert.deepEqual(selectInboxItems([working], { heads: true }), []);
    assert.equal(summarizeInboxItems([working]).count, 0);
  });

  it("lists the last visible message when the list view is hidden", () => {
    const visible = {
      decision: {
        disposition: "outside_current_work",
        reason_codes: ["task"],
      },
      event: {
        id: "e1",
        operation: "create",
        source: "crm",
        external_id: "order-9:1",
        occurred_at: "2026-08-22T10:43:00.000Z",
        ingested_at: "2026-08-22T10:43:00.000Z",
      },
    };
    const gone = {
      decision: {
        disposition: "outside_current_work",
        reason_codes: ["tombstoned"],
      },
      event: {
        id: "e2",
        operation: "tombstone",
        source: "crm",
        external_id: "order-9:1",
        occurred_at: "2026-08-22T10:44:00.000Z",
        ingested_at: "2026-08-22T10:44:00.000Z",
      },
    };
    assert.deepEqual(
      selectInboxItems([visible, gone], { heads: true }).map((item) => item.event.id),
      [],
    );
    assert.deepEqual(
      selectInboxItems([visible, gone], { heads: true, list: "hidden" }).map(
        (item) => item.event.id,
      ),
      ["e1"],
    );
  });

  it("takes the latest page and then the page before that cursor", () => {
    const items = [1, 2, 3, 4].map((n) => ({
      decision: { disposition: "current_work" },
      event: {
        id: `e${n}`,
        org_id: "org",
        source: "feishu",
        external_id: `oc_1:om_${n}`,
        occurred_at: `2026-08-23T00:0${n}:00.000Z`,
        ingested_at: `2026-08-23T00:0${n}:00.000Z`,
      },
    }));
    const recent = selectInboxItems(items, { limit: 2 });
    assert.deepEqual(
      recent.map((item) => item.event.id),
      ["e3", "e4"],
    );
    const older = selectInboxItems(items, {
      before: recent[0].event.occurred_at,
      before_id: recent[0].event.id,
      limit: 2,
    });
    assert.deepEqual(
      older.map((item) => item.event.id),
      ["e1", "e2"],
    );
    assert.deepEqual(
      takeRecentInboxItems([items[3], items[0], items[2], items[1]], { limit: 2 }).map(
        (item) => item.event.id,
      ),
      ["e3", "e4"],
    );
    assert.equal(normalizeInboxLimit(500), 200);
    assert.equal(normalizeInboxLimit("12"), 12);
    assert.equal(normalizeInboxLimit("nope"), undefined);
    assert.deepEqual(
      selectInboxItems(items, { heads: true, limit: 1 }).map((item) => item.event.id),
      ["e4"],
    );
  });

  it("pages list heads by the face time, not every event", () => {
    const items = [1, 2, 3].map((n) => ({
      decision: { disposition: "current_work" },
      event: {
        id: `e${n}`,
        org_id: "org",
        source: "crm",
        external_id: `order-${n}:1`,
        occurred_at: `2026-08-23T00:0${n}:00.000Z`,
        ingested_at: `2026-08-23T00:0${n}:00.000Z`,
      },
    }));
    const recent = selectInboxItems(items, { heads: true, limit: 2 });
    assert.deepEqual(
      recent.map((item) => item.event.id),
      ["e2", "e3"],
    );
    const older = selectInboxItems(items, {
      heads: true,
      before: recent[0].event.occurred_at,
      before_id: recent[0].event.id,
      limit: 2,
    });
    assert.deepEqual(
      older.map((item) => item.event.id),
      ["e1"],
    );
  });

  it("does not keep a newer thread in an older heads page by using a stale sibling", () => {
    const first = {
      decision: { disposition: "current_work" },
      event: {
        id: "e1",
        org_id: "org",
        source: "crm",
        external_id: "order-1:1",
        occurred_at: "2026-08-23T00:01:00.000Z",
        ingested_at: "2026-08-23T00:01:00.000Z",
      },
    };
    const later = {
      decision: { disposition: "current_work" },
      event: {
        id: "e2",
        org_id: "org",
        source: "crm",
        external_id: "order-1:2",
        occurred_at: "2026-08-23T00:03:00.000Z",
        ingested_at: "2026-08-23T00:03:00.000Z",
      },
    };
    const other = {
      decision: { disposition: "current_work" },
      event: {
        id: "e3",
        org_id: "org",
        source: "crm",
        external_id: "order-2:1",
        occurred_at: "2026-08-23T00:02:00.000Z",
        ingested_at: "2026-08-23T00:02:00.000Z",
      },
    };
    const recent = selectInboxItems([first, later, other], { heads: true, limit: 1 });
    assert.deepEqual(
      recent.map((item) => item.event.id),
      ["e2"],
    );
    const older = selectInboxItems([first, later, other], {
      heads: true,
      before: recent[0].event.occurred_at,
      before_id: recent[0].event.id,
      limit: 1,
    });
    assert.deepEqual(
      older.map((item) => item.event.id),
      ["e3"],
    );
  });
});

describe("oldest inbox cursor", () => {
  it("selects the oldest row from either end of the page", () => {
    const older = { event: { occurred_at: "2026-01-01T00:00:00.000Z", id: "a" } };
    const newer = { event: { occurred_at: "2026-01-02T00:00:00.000Z", id: "b" } };
    const cursor = { before: older.event.occurred_at, before_id: "a" };
    assert.deepEqual(oldestInboxCursor([newer, older]), cursor);
    assert.deepEqual(oldestInboxCursor([older, newer]), cursor);
    assert.equal(oldestInboxCursor([]), null);
    assert.equal(
      oldestInboxCursor([
        { event: { occurred_at: older.event.occurred_at, id: "b" } },
        older,
      ])?.before_id,
      "a",
    );
  });
});
