const assert = require("node:assert/strict");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { afterEach, describe, it } = require("node:test");
const Database = require("better-sqlite3");
const {
  CONTEXT_BUNDLE_SCHEMA_VERSION,
  CONTEXT_SNAPSHOT_SCHEMA_VERSION,
  MemoryContextArtifactStore,
  conversationId,
  contextArtifactEvidenceSnapshot,
  hashCanonicalContext,
  hashContextArtifactInputs,
  hashContextBundle,
  hashContextSnapshot,
  hashStandardVersionBody,
} = require("@regenic/domain");
const { createHost } = require("@regenic/plugin-host");
const {
  SqliteAuthorityStore,
  SqliteSplitAuthorityStore,
  sqliteAuthorityPlugin,
} = require("../dist/sqlite");
const { LATEST_SCHEMA_VERSION, MIGRATIONS } = require("../dist/sqlite/migrations");

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

function evidenceReservation(value) {
  const snapshot = contextArtifactEvidenceSnapshot(value);
  return {
    content_hash: snapshot.content_hash,
    media_type: "application/vnd.regenic.context-evidence+json",
    byte_size: Buffer.byteLength(snapshot.json),
  };
}
const roots = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function createRoot() {
  const root = await mkdtemp(join(tmpdir(), "regenic-context-store-"));
  roots.push(root);
  return root;
}

function createVersion45Database(path) {
  const Database = require("better-sqlite3");
  const db = new Database(path);
  db.function("conversation_id", (source, externalId, fallbackId) =>
    conversationId(source, externalId, fallbackId));
  for (const migration of MIGRATIONS.filter(({ version }) => version <= 45)) {
    db.exec(migration.sql);
  }
  db.pragma("user_version = 45");
  return db;
}

function ledger() {
  return {
    profile: "test",
    max_tokens: 10,
    max_items: 1,
    max_raw_evidence: 1,
    requested_tokens: 1,
    selected_tokens: 1,
    reserved_tokens: 0,
    selected_items: 1,
    truncated_items: 0,
    sections: [{
      kind: "evidence",
      requested_tokens: 1,
      selected_tokens: 1,
      reserved_tokens: 0,
      selected_items: 1,
      truncated_items: 0,
    }],
  };
}

function evidence() {
  return {
    event_id: "event-1",
    source: "synthetic",
    external_id: "message-1",
    operation: "create",
    occurred_at: "2026-08-30T00:00:00.000Z",
    content_hash: HASH_A,
  };
}

function artifact(overrides = {}) {
  const value = {
    id: "artifact-1",
    org_id: "example-org",
    kind: "thread_summary",
    schema_version: "1.0",
    algorithm_version: "deterministic-v1",
    generation: "generation-1",
    input_refs: [evidence()],
    input_hash: "",
    body_hash: HASH_B,
    status: "accepted",
    required_scope_ids: ["scope-1"],
    recorded_at: "2026-08-30T00:01:00.000Z",
    ...overrides,
  };
  value.input_hash = hashContextArtifactInputs(value);
  return value;
}

function snapshot(overrides = {}) {
  const value = {
    schema_version: CONTEXT_SNAPSHOT_SCHEMA_VERSION,
    id: "pending",
    org_id: "example-org",
    request_hash: HASH_A,
    principal_policy_hash: HASH_B,
    read_epoch: "authority:42",
    retrieval_profile_version: "deterministic-v1",
    assembly_profile_version: "event-evidence-v1",
    bundle_payload_hash: HASH_A,
    selected: [{
      candidate_id: "event:event-1",
      resource_id: "event-1",
      kind: "event",
      content_hash: HASH_A,
    }],
    budget_ledger: ledger(),
    degradation_flags: ["model_absent"],
    content_hash: "",
    created_at: "2026-08-30T00:02:00.000Z",
    ...overrides,
  };
  value.content_hash = hashContextSnapshot(value);
  value.id = `context-snapshot:${value.content_hash}`;
  return value;
}

function bundle(snapshotValue, overrides = {}) {
  const value = {
    schema_version: CONTEXT_BUNDLE_SCHEMA_VERSION,
    snapshot_id: snapshotValue.id,
    org_id: snapshotValue.org_id,
    principal: { actor_type: "human", actor_id: "person-1" },
    consumer_id: "test-consumer",
    purpose: "answer a synthetic question",
    allowed_uses: ["display"],
    sections: [{
      kind: "evidence",
      items: [{
        candidate_id: "event:event-1",
        resource_id: "event-1",
        kind: "event",
        status: "current",
        text: "Synthetic evidence.",
        content_hash: HASH_A,
        evidence: [evidence()],
        estimated_tokens: 1,
      }],
      tokens: 1,
    }],
    citations: [evidence()],
    conflicts: [],
    redactions: [],
    budget_ledger: ledger(),
    degradation_flags: ["model_absent"],
    content_hash: "",
    ...overrides,
  };
  value.content_hash = hashContextBundle(value);
  return value;
}

function snapshotIndex(snapshotValue, overrides = {}) {
  return {
    org_id: snapshotValue.org_id,
    thread_id: "thread-1",
    snapshot_id: snapshotValue.id,
    principal: { actor_type: "human", actor_id: "person-1" },
    consumer_id: "desktop-context-pilot",
    purpose: "display context",
    allowed_uses: ["display"],
    created_at: snapshotValue.created_at,
    ...overrides,
  };
}

describe("SQLite context artifact store", () => {
  it("persists content-addressed aggregate facts including negative results", async () => {
    const root = await createRoot();
    const path = join(root, "authority.db");
    let store = new SqliteAuthorityStore(path);
    const now = new Date().toISOString();
    await store.putAggregateFactCache([
      {
        org_id: "example-org",
        spec_hash: HASH_A,
        extractor_version: "typed-event-v1",
        event_id: "event-positive",
        content_hash: HASH_B,
        facts: [{
          dedupe_key: "event_id:event-positive",
          group: "all",
          metric: "task_count",
          value: 1,
          event_ids: ["event-positive"],
        }],
        created_at: now,
        updated_at: now,
      },
      {
        org_id: "example-org",
        spec_hash: HASH_A,
        extractor_version: "typed-event-v1",
        event_id: "event-negative",
        content_hash: HASH_B,
        facts: [],
        created_at: now,
        updated_at: now,
      },
    ]);
    store.close();

    store = new SqliteAuthorityStore(path);
    const records = await store.getAggregateFactCache(
      "example-org",
      HASH_A,
      "typed-event-v1",
      ["event-negative", "event-positive", "outside"],
    );
    assert.deepEqual(
      records.map((record) => [record.event_id, record.facts.length]).sort(),
      [["event-negative", 0], ["event-positive", 1]],
    );
    assert.equal(
      (await store.getAggregateFactCache(
        "other-org",
        HASH_A,
        "typed-event-v1",
        ["event-positive"],
      )).length,
      0,
    );
    store.close();
  });

  it("drops aggregate facts that are older than the retention window", async () => {
    const root = await createRoot();
    const path = join(root, "authority.db");
    const store = new SqliteAuthorityStore(path);
    const fresh = new Date().toISOString();
    await store.putAggregateFactCache([
      {
        org_id: "example-org",
        spec_hash: HASH_A,
        extractor_version: "typed-event-v1",
        event_id: "event-stale",
        content_hash: HASH_B,
        facts: [],
        created_at: "2020-01-01T00:00:00.000Z",
        updated_at: "2020-01-01T00:00:00.000Z",
      },
      {
        org_id: "example-org",
        spec_hash: HASH_A,
        extractor_version: "typed-event-v1",
        event_id: "event-fresh",
        content_hash: HASH_B,
        facts: [],
        created_at: fresh,
        updated_at: fresh,
      },
    ]);
    const records = await store.getAggregateFactCache(
      "example-org",
      HASH_A,
      "typed-event-v1",
      ["event-stale", "event-fresh"],
    );
    assert.deepEqual(records.map((record) => record.event_id), ["event-fresh"]);
    store.close();
  });

  it("transitions artifact decisions and atomically supersedes an accepted artifact", async () => {
    const root = await createRoot();
    const path = join(root, "authority.db");
    let store = new SqliteAuthorityStore(path);
    const first = artifact({ id: "summary-1", status: "proposed" });
    const replacement = artifact({
      id: "summary-2",
      status: "proposed",
      supersedes_id: "summary-1",
      body_hash: "c".repeat(64),
    });
    replacement.input_hash = hashContextArtifactInputs(replacement);
    await store.putArtifact(first);
    await store.putArtifact(replacement);
    assert.equal((await store.decideArtifact({
      org_id: "example-org", artifact_id: "summary-1", status: "accepted",
      decided_at: "2026-08-30T00:02:00.000Z",
    })).status, "accepted");
    const result = await store.supersedeArtifact({
      org_id: "example-org", artifact_id: "summary-1", replacement_id: "summary-2",
      decided_at: "2026-08-30T00:03:00.000Z",
    });
    assert.equal(result.superseded.status, "superseded");
    assert.equal(result.accepted.status, "accepted");
    assert.deepEqual(
      (await store.listArtifacts({ org_id: "example-org", statuses: ["accepted"] })).map((value) => value.id),
      ["summary-2"],
    );
    store.close();
    store = new SqliteAuthorityStore(path);
    assert.equal((await store.getArtifact("example-org", "summary-1")).status, "superseded");
    assert.equal((await store.getArtifactState("example-org", "summary-2")).status, "accepted");
    await assert.rejects(store.decideArtifact({
      org_id: "example-org", artifact_id: "summary-1", status: "rejected",
      decided_at: "2026-08-30T00:04:00.000Z",
    }), /not transitionable/);
    store.close();
  });

  it("enqueues committed events atomically and not rolled-back events", async () => {
    const root = await createRoot();
    const store = new SqliteAuthorityStore(join(root, "authority.db"));
    const first = await store.append({
      org_id: "example-org",
      source: "synthetic",
      external_id: "outbox-1",
      content_hash: HASH_A,
      content_media_type: "text/plain",
      content_byte_size: 1,
      occurred_at: "2026-08-30T00:00:00.000Z",
      expected_head_id: null,
    });
    await assert.rejects(store.append({
      org_id: "example-org",
      source: "synthetic",
      external_id: "outbox-1",
      content_hash: HASH_B,
      content_media_type: "text/plain",
      content_byte_size: 1,
      occurred_at: "2026-08-30T00:01:00.000Z",
      expected_head_id: null,
    }));

    const jobs = await store.listContextProjectionJobs("example-org");
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].event_id, first.id);
    assert.equal(jobs[0].status, "pending");
    assert.equal(jobs[0].attempts, 0);
    store.close();
  });

  it("persists event input metadata through direct, restart, and split reads", async () => {
    const root = await createRoot();
    const path = join(root, "authority.db");
    const metadata = {
      direction_tags: ["outbound", "follow_up"],
      weight_hints: { urgency: 0.8, importance: 0.6 },
      attrs: { project: "regenic", participants: ["owner", "reviewer"] },
    };
    let store = new SqliteAuthorityStore(path);
    const event = await store.append({
      org_id: "example-org",
      source: "synthetic",
      external_id: "digest-metadata-1",
      content_hash: HASH_A,
      content_media_type: "text/plain",
      content_byte_size: 1,
      thread_id: "thread-1",
      actor_id: "actor-1",
      required_scope_ids: ["scope-1"],
      ...metadata,
      occurred_at: "2026-08-30T00:00:00.000Z",
      expected_head_id: null,
    });
    assert.deepEqual(await store.getEvent("example-org", event.id), {
      ...event,
      ...metadata,
    });
    assert.deepEqual((await store.openContextRead("example-org")).events[0], {
      ...event,
      ...metadata,
      content_media_type: "text/plain",
    });
    store.close();

    store = new SqliteAuthorityStore(path);
    assert.deepEqual((await store.openContextReadForThread("example-org", "thread-1")).events[0], {
      ...event,
      ...metadata,
      content_media_type: "text/plain",
    });
    store.close();

    const split = await SqliteSplitAuthorityStore.open(path);
    assert.deepEqual((await split.openContextRead("example-org")).events[0], {
      ...event,
      ...metadata,
      content_media_type: "text/plain",
    });
    assert.deepEqual((await split.openContextRead("example-org", {
      filters: { thread_ids: ["not-thread-1"] },
    })).events, []);
    const scoped = await split.openContextRead("example-org", {
      filters: { thread_ids: ["thread-1"] },
    });
    assert.equal(scoped.events.length, 1);
    assert.equal(await split.openContextReadEpoch("example-org"), (await split.openContextRead("example-org")).read_epoch);
    assert.equal(await split.openContextMutationStamp(), await split.openContextMutationStamp());
    assert.equal(split.databasePath(), require("node:path").resolve(path));
    assert.deepEqual(await split.readCurrentHeadsByIds("example-org", [event.id]), [{
      ...event,
      ...metadata,
      content_media_type: "text/plain",
    }]);
    assert.deepEqual(await split.readCurrentHeadsByIds("example-org", ["missing-event"]), []);
    assert.equal(
      await split.openContextReadEpoch("example-org", { filters: { thread_ids: ["thread-1"] } }),
      scoped.read_epoch,
    );
    assert.equal(
      await split.openContextReadEpoch("example-org", { filters: { thread_ids: ["not-thread-1"] } }),
      (await split.openContextRead("example-org", { filters: { thread_ids: ["not-thread-1"] } })).read_epoch,
    );
    await split.close();
  });

  it("reads authority events one sequence page at a time", async () => {
    const root = await createRoot();
    const path = join(root, "authority.db");
    const store = new SqliteAuthorityStore(path);
    const ids = [];
    for (const [index, hash] of [
      ["0", HASH_A],
      ["1", HASH_B],
      ["2", "c".repeat(64)],
    ]) {
      const event = await store.append({
        org_id: "example-org",
        source: "synthetic",
        external_id: `page-${index}`,
        content_hash: hash,
        content_media_type: "text/plain",
        content_byte_size: 1,
        thread_id: "thread-1",
        actor_id: "actor-1",
        required_scope_ids: ["scope-1"],
        occurred_at: "2026-08-30T00:00:00.000Z",
        expected_head_id: null,
      });
      ids.push(event.id);
    }
    const first = await store.openContextEventPage("example-org", { limit: 2 });
    assert.equal(first.done, false);
    assert.deepEqual(first.events.map((event) => event.id), ids.slice(0, 2));
    assert.equal(first.events[0].content_media_type, "text/plain");
    const second = await store.openContextEventPage("example-org", {
      after_event_id: first.events.at(-1).id,
      limit: 2,
    });
    assert.equal(second.done, true);
    assert.deepEqual(second.events.map((event) => event.id), [ids[2]]);
    const missing = await store.openContextEventPage("example-org", {
      after_event_id: "missing-event",
      limit: 2,
    });
    assert.equal(missing.done, false);
    assert.deepEqual(missing.events.map((event) => event.id), ids.slice(0, 2));
    store.close();

    const split = await SqliteSplitAuthorityStore.open(path);
    assert.deepEqual(
      (await split.openContextEventPage("example-org", { limit: 1 })).events.map((event) => event.id),
      [ids[0]],
    );
    const threaded = await split.openContextEventPage("example-org", {
      thread_id: "thread-1",
      limit: 1,
    });
    assert.equal(threaded.done, false);
    assert.deepEqual(threaded.events.map((event) => event.id), [ids[0]]);
    assert.deepEqual(
      (await split.readEventsByIds("example-org", [ids[2], "missing"])).map((event) => event.id),
      [ids[2]],
    );
    const heads = await split.openContextLifecycleHeadPage("example-org", {
      thread_id: "thread-1",
      limit: 10,
    });
    assert.equal(heads.done, true);
    assert.equal(heads.heads.length, 3);
    assert.equal(await split.openThreadRevisionEpoch("example-org", "thread-1"), "thread:3");
    await split.close();
  });

  it("excludes agent sessions from an ordinary app context read", async () => {
    const root = await createRoot();
    const store = new SqliteAuthorityStore(join(root, "authority.db"));
    const base = {
      org_id: "example-org",
      content_hash: HASH_A,
      content_media_type: "text/plain",
      content_byte_size: 1,
      actor_id: "actor-1",
      required_scope_ids: ["scope-1"],
      occurred_at: "2026-08-30T00:00:00.000Z",
      expected_head_id: null,
    };
    await store.append({ ...base, source: "feishu", external_id: "chat-1", thread_id: "feishu:chat-1" });
    await store.append({ ...base, source: "dsh", external_id: "session-1", thread_id: "dsh:session-1", content_hash: HASH_B });
    await store.append({
      ...base,
      source: "server_app",
      external_id: "agent-room",
      thread_id: "server_app:demo:inst-1:room",
      content_hash: HASH_A,
    });
    await store.append({
      ...base,
      source: "server_app",
      external_id: "agent-bare",
      thread_id: "server_app:demo:inst-1",
      content_hash: HASH_A,
    });
    await store.append({
      ...base,
      source: "server_app",
      external_id: "other-install",
      thread_id: "server_app:demo:inst-10:room",
      content_hash: HASH_A,
    });
    const scope = {
      agent_sources: ["dsh"],
      agent_thread_prefixes: ["server_app:demo:inst-1:"],
    };
    const threadsOf = async (appClass) => (await store.openContextRead("example-org", {
      filters: { app_scope: { class: appClass, ...scope } },
    })).events.map((event) => event.thread_id).sort();
    assert.deepEqual(await threadsOf("app"), ["feishu:chat-1", "server_app:demo:inst-10:room"]);
    assert.deepEqual(await threadsOf("agent"), [
      "dsh:session-1",
      "server_app:demo:inst-1",
      "server_app:demo:inst-1:room",
    ]);
    store.close();
  });

  it("persists idempotent digest proposals and enforces submission transitions", async () => {
    const root = await createRoot();
    const path = join(root, "authority.db");
    const proposal = {
      schema_version: "1.0", id: "proposal-1", org_id: "example-org", kind: "hypothesis",
      title: "Review launch timing", summary: "The launch timing needs review.", status: "draft",
      author: { actor_type: "human", actor_id: "person-1" }, rights_level: "coach",
      boundary: "product direction for 2026-08-30", standard_bindings: [],
      single_uncertainty: "Should the launch proceed?",
      evidence: [{ kind: "document", uri_or_ref: "event:event-1" }],
      source_digest_id: "digest-1", source_item_event_id: "event-1",
      created_at: "2026-08-30T01:00:00.000Z", updated_at: "2026-08-30T01:00:00.000Z",
    };
    let store = new SqliteAuthorityStore(path);
    assert.deepEqual(await store.putProposal(proposal), proposal);
    assert.equal((await store.putProposal({ ...proposal, id: "different-id" })).id, proposal.id);
    store.close();

    const split = await SqliteSplitAuthorityStore.open(path);
    const submitted = await split.transitionProposal({
      org_id: "example-org", proposal_id: proposal.id, status: "submitted",
      updated_at: "2026-08-30T02:00:00.000Z",
    });
    assert.equal(submitted.status, "submitted");
    await assert.rejects(split.transitionProposal({
      org_id: "example-org", proposal_id: proposal.id, status: "submitted",
      updated_at: "2026-08-30T03:00:00.000Z",
    }), /Invalid Proposal transition/);
    assert.equal((await split.transitionProposal({
      org_id: "example-org", proposal_id: proposal.id, status: "withdrawn",
      updated_at: "2026-08-30T03:00:00.000Z",
    })).status, "withdrawn");
    assert.equal((await split.listProposals({ org_id: "example-org", status: "withdrawn" }))[0].id, proposal.id);
    await split.close();
  });

  it("atomically accepts an in-review Proposal with one immutable Decision", async () => {
    const root = await createRoot();
    const path = join(root, "authority.db");
    const proposal = {
      schema_version: "1.0", id: "proposal-decision-1", org_id: "example-org", kind: "decision",
      title: "Approve launch", summary: "Approve the bounded launch.", status: "draft",
      author: { actor_type: "human", actor_id: "person-1" }, rights_level: "coach",
      boundary: "product launch", context_snapshot_id: "snapshot-1", standard_bindings: [],
      evidence: [{ kind: "document", uri_or_ref: "event:event-1" }],
      created_at: "2026-09-15T00:00:00.000Z", updated_at: "2026-09-15T00:00:00.000Z",
    };
    const decision = {
      schema_version: "1.0", id: "decision-1", org_id: "example-org",
      proposal_id: proposal.id, summary: "Proceed with the launch.",
      rationale: "The accepted evidence supports this bounded action.",
      decided_by: { actor_type: "human", actor_id: "person-1" }, co_deciders: [],
      rights_level: "coach", context_snapshot_id: "snapshot-1", standard_bindings: [],
      status: "committed", committed_at: "2026-09-15T03:00:00.000Z",
    };
    let store = new SqliteAuthorityStore(path);
    await store.putProposal(proposal);
    await store.transitionProposal({
      org_id: "example-org", proposal_id: proposal.id, status: "submitted",
      updated_at: "2026-09-15T01:00:00.000Z",
    });
    await store.transitionProposal({
      org_id: "example-org", proposal_id: proposal.id, status: "in_review",
      updated_at: "2026-09-15T02:00:00.000Z",
    });
    const committed = await store.commitProposalDecision({
      org_id: "example-org", proposal_id: proposal.id, decision,
    });
    assert.equal(committed.proposal.status, "accepted");
    assert.deepEqual(committed.proposal.outcome_ref, { outcome_kind: "decision", ref_id: decision.id });
    assert.equal((await store.commitProposalDecision({
      org_id: "example-org", proposal_id: proposal.id, decision,
    })).decision.id, decision.id);
    await assert.rejects(store.commitProposalDecision({
      org_id: "example-org", proposal_id: proposal.id,
      decision: { ...decision, rationale: "Changed after commit." },
    }), /Cannot replace immutable Decision/);
    store.close();

    const split = await SqliteSplitAuthorityStore.open(path);
    assert.deepEqual((await split.getProposal("example-org", proposal.id)).outcome_ref, {
      outcome_kind: "decision", ref_id: decision.id,
    });
    assert.equal((await split.getDecision("example-org", decision.id)).summary, decision.summary);
    assert.equal((await split.listDecisions({ org_id: "example-org" })).length, 1);
    await split.close();
  });

  it("persists immutable Decision Reviews across restart", async () => {
    const root = await createRoot();
    const path = join(root, "authority.db");
    const review = {
      schema_version: "1.0", id: "review-1", org_id: "example-org",
      subject_kind: "decision", subject_id: "decision-1", result: "falsified",
      severity: "bad_news", evidence: [{ kind: "data", uri_or_ref: "event:event-2" }],
      context_snapshot_id: "snapshot-1", recommended_action: "revise_standard",
      author: { actor_type: "human", actor_id: "person-2" },
      created_at: "2026-09-16T00:00:00.000Z",
    };
    const store = new SqliteAuthorityStore(path);
    assert.deepEqual(await store.putReview(review), review);
    assert.deepEqual(await store.putReview(review), review);
    await store.putReview({ ...review, id: "review-2", subject_id: "decision-2" });
    await assert.rejects(store.putReview({ ...review, result: "inconclusive" }), /Cannot replace immutable Review/);
    store.close();

    const split = await SqliteSplitAuthorityStore.open(path);
    assert.equal((await split.getReview("example-org", review.id)).recommended_action, "revise_standard");
    assert.deepEqual((await split.listReviews({ org_id: "example-org", subject_id: "decision-1" })).map(({ id }) => id), [review.id]);
    assert.equal((await split.listReviews({ org_id: "other-org" })).length, 0);
    await split.close();
  });

  it("persists explicit Handoff lifecycle transitions across restart", async () => {
    const root = await createRoot();
    const path = join(root, "authority.db");
    const handoff = {
      schema_version: "1.0", id: "handoff-1", org_id: "example-org",
      direction: "human_to_agent",
      from: { actor_type: "human", actor_id: "person-1" },
      to: { actor_type: "agent", actor_id: "agent-1" },
      reason: "set_boundary", decision_id: "decision-1",
      context_snapshot_id: "snapshot-1", standard_bindings: [],
      payload: { boundary: "Release only" }, status: "open",
      created_at: "2026-09-17T00:00:00.000Z",
    };
    const store = new SqliteAuthorityStore(path);
    assert.deepEqual(await store.putHandoff(handoff), handoff);
    assert.deepEqual(await store.putHandoff(handoff), handoff);
    assert.deepEqual(await store.putHandoff({
      ...handoff, created_at: "2026-09-17T00:00:01.000Z",
    }), handoff);
    await assert.rejects(store.putHandoff({
      ...handoff, payload: { boundary: "Changed after creation" },
    }), /Cannot replace immutable Handoff/);
    await assert.rejects(store.transitionHandoff({
      org_id: "example-org", handoff_id: handoff.id, status: "resolved",
      transitioned_at: "2026-09-17T01:00:00.000Z",
    }), /Invalid Handoff transition/);
    assert.equal((await store.transitionHandoff({
      org_id: "example-org", handoff_id: handoff.id, status: "acked",
      transitioned_at: "2026-09-17T01:00:00.000Z",
    })).status, "acked");
    store.close();

    const split = await SqliteSplitAuthorityStore.open(path);
    assert.equal((await split.getHandoff("example-org", handoff.id)).status, "acked");
    const resolved = await split.transitionHandoff({
      org_id: "example-org", handoff_id: handoff.id, status: "resolved",
      transitioned_at: "2026-09-17T02:00:00.000Z",
    });
    assert.equal(resolved.resolved_at, "2026-09-17T02:00:00.000Z");
    assert.equal((await split.putHandoff(handoff)).status, "resolved");
    assert.equal((await split.listHandoffs({
      org_id: "example-org", status: "resolved", direction: "human_to_agent",
    })).length, 1);
    assert.equal((await split.listHandoffs({ org_id: "other-org" })).length, 0);
    await assert.rejects(split.transitionHandoff({
      org_id: "example-org", handoff_id: handoff.id, status: "cancelled",
      transitioned_at: "2026-09-17T03:00:00.000Z",
    }), /Invalid Handoff transition/);
    await split.close();
  });

  it("commits Standard Proposals and advances pinned versions through lifecycle", async () => {
    const root = await createRoot();
    const path = join(root, "authority.db");
    const uncertainty = "Can this release process prevent regressions?";
    const proposal = {
      schema_version: "1.0", id: "proposal-standard-1", org_id: "example-org",
      kind: "new_standard", title: "Create release safety standard",
      summary: "Create a bounded release safety standard.", status: "draft",
      author: { actor_type: "human", actor_id: "person-1" }, rights_level: "coach",
      boundary: "Release governance only", context_snapshot_id: "snapshot-1",
      standard_bindings: [], single_uncertainty: uncertainty,
      evidence: [{ kind: "document", uri_or_ref: "event:event-1" }],
      created_at: "2026-09-18T00:00:00.000Z", updated_at: "2026-09-18T00:00:00.000Z",
    };
    const standard = {
      schema_version: "1.0", id: "standard-1", org_id: "example-org",
      slug: "release-safety", title: "Release safety", layer: "adjacent",
      scope: { org_id: "example-org", team_ids: [], roles: [], decision_kinds: ["release"] },
      created_at: "2026-09-18T03:00:00.000Z", created_by: proposal.author,
      citation_count: 0,
    };
    const gate = {
      single_uncertainty: uncertainty, target_user_tier: "early_adopter",
      consensus_hypothesis: "Teams need a bounded release check.",
      value_metric: "Escaped regressions per release", cost_budget: "Two engineer-days",
      validation_window: "14 days", stop_condition: "Stop after one severe regression.",
      stable_core_preserved: true, compat_and_rollback: "Keep the previous path available.",
      learning_output: "new_standard",
    };
    const body = {
      condition: "A release changes production behavior.",
      action: "Run the bounded release check.",
      acceptance: "No severe regression escapes during the validation window.",
      boundary: "Escalate when rollback is unavailable.",
      revision_trigger: "A severe regression escapes the check.",
    };
    const version = {
      schema_version: "1.0", id: "standard-version-1", org_id: "example-org",
      standard_id: standard.id, proposal_id: proposal.id, version: "1.0.0", status: "draft",
      ...body, gate,
      trial: {
        audience: { org_id: "example-org", team_ids: ["team-1"], roles: [], decision_kinds: ["release"] },
        starts_at: "2026-09-19T00:00:00.000Z", ends_at: "2026-10-03T00:00:00.000Z",
        success_metric: "Zero severe escaped regressions", stop_condition: "Stop after one severe regression.",
      },
      body_hash: hashStandardVersionBody(body), created_at: "2026-09-18T03:00:00.000Z",
    };
    const upgradeEvidence = {
      core_value_revalidated: true, delivery_standardized: true,
      unit_economics_or_roi_ok: true, next_tier_behavioral_evidence: true,
      rollback_safe: true,
    };
    const store = new SqliteAuthorityStore(path);
    await store.putProposal(proposal);
    await store.transitionProposal({ org_id: "example-org", proposal_id: proposal.id, status: "submitted", updated_at: "2026-09-18T01:00:00.000Z" });
    await store.transitionProposal({ org_id: "example-org", proposal_id: proposal.id, status: "in_review", updated_at: "2026-09-18T02:00:00.000Z" });
    const committed = await store.commitProposalStandardVersion({ org_id: "example-org", proposal_id: proposal.id, standard, version });
    assert.equal(committed.proposal.status, "accepted");
    assert.deepEqual(committed.proposal.outcome_ref, { outcome_kind: "standard_version", ref_id: version.id });
    assert.equal(committed.version.status, "draft");
    assert.equal((await store.commitProposalStandardVersion({
      org_id: "example-org", proposal_id: proposal.id,
      standard: { ...standard, created_at: "2026-09-18T03:00:01.000Z" },
      version: { ...version, created_at: "2026-09-18T03:00:01.000Z" },
    })).version.id, version.id);
    await assert.rejects(store.commitProposalStandardVersion({
      org_id: "example-org", proposal_id: proposal.id, standard,
      version: { ...version, action: "Changed after commit.", body_hash: hashStandardVersionBody({ ...body, action: "Changed after commit." }) },
    }), /Cannot replace immutable StandardVersion/);
    const nextProposal = {
      ...proposal, id: "proposal-standard-page-2", title: "Create second standard",
      status: "draft", created_at: "2026-09-18T04:00:00.000Z", updated_at: "2026-09-18T04:00:00.000Z",
    };
    const nextStandard = {
      ...standard, id: "standard-page-2", slug: "release-safety-page-2",
      created_at: "2026-09-18T04:00:00.000Z",
    };
    const nextVersion = {
      ...version, id: "standard-version-page-2", proposal_id: nextProposal.id,
      standard_id: nextStandard.id, created_at: "2026-09-18T04:00:00.000Z",
    };
    await store.putProposal(nextProposal);
    await store.transitionProposal({ org_id: "example-org", proposal_id: nextProposal.id, status: "submitted", updated_at: "2026-09-18T04:01:00.000Z" });
    await store.transitionProposal({ org_id: "example-org", proposal_id: nextProposal.id, status: "in_review", updated_at: "2026-09-18T04:02:00.000Z" });
    await store.commitProposalStandardVersion({ org_id: "example-org", proposal_id: nextProposal.id, standard: nextStandard, version: nextVersion });
    const [firstStandard] = await store.listStandards({ org_id: "example-org", limit: 1 });
    assert.equal(firstStandard.id, standard.id);
    assert.deepEqual(
      (await store.listStandards({ org_id: "example-org", limit: 1, after_created_at: firstStandard.created_at, after_id: firstStandard.id })).map(({ id }) => id),
      [nextStandard.id],
    );
    store.close();

    const split = await SqliteSplitAuthorityStore.open(path);
    assert.equal((await split.transitionStandardVersion({
      org_id: "example-org", version_id: version.id, status: "trial",
      actor: proposal.author, transitioned_at: "2026-09-19T00:00:00.000Z",
    })).status, "trial");
    assert.equal((await split.getStandard("example-org", standard.id)).current_version_id, version.id);
    assert.equal((await split.transitionStandardVersion({
      org_id: "example-org", version_id: version.id, status: "active",
      actor: proposal.author, transitioned_at: "2026-10-03T00:00:00.000Z",
      upgrade_evidence: upgradeEvidence,
    })).status, "active");

    const revisionProposal = {
      ...proposal, id: "proposal-standard-2", kind: "revise_standard",
      title: "Revise release safety standard", summary: "Revise the release safety action.",
      status: "draft", standard_bindings: [{ standard_id: standard.id, version_id: version.id }],
      created_at: "2026-10-04T00:00:00.000Z", updated_at: "2026-10-04T00:00:00.000Z",
    };
    await split.putProposal(revisionProposal);
    await split.transitionProposal({ org_id: "example-org", proposal_id: revisionProposal.id, status: "submitted", updated_at: "2026-10-04T01:00:00.000Z" });
    await split.transitionProposal({ org_id: "example-org", proposal_id: revisionProposal.id, status: "in_review", updated_at: "2026-10-04T02:00:00.000Z" });
    const revisedBody = { ...body, action: "Run the bounded release check and publish its result." };
    const revision = {
      ...version, id: "standard-version-2", proposal_id: revisionProposal.id,
      version: "1.1.0", ...revisedBody,
      gate: { ...gate, learning_output: "revision" }, trial: undefined,
      supersedes_version_id: version.id, body_hash: hashStandardVersionBody(revisedBody),
      created_at: "2026-10-04T03:00:00.000Z",
    };
    assert.equal((await split.commitProposalStandardVersion({
      org_id: "example-org", proposal_id: revisionProposal.id, version: revision,
    })).proposal.status, "accepted");
    assert.equal((await split.transitionStandardVersion({
      org_id: "example-org", version_id: revision.id, status: "active",
      actor: proposal.author, transitioned_at: "2026-10-04T04:00:00.000Z",
      upgrade_evidence: upgradeEvidence,
    })).status, "active");
    const staleProposal = {
      ...revisionProposal, id: "proposal-standard-stale", title: "Stale revision",
      created_at: "2026-10-04T04:10:00.000Z", updated_at: "2026-10-04T04:10:00.000Z",
    };
    await split.putProposal(staleProposal);
    await split.transitionProposal({ org_id: "example-org", proposal_id: staleProposal.id, status: "submitted", updated_at: "2026-10-04T04:11:00.000Z" });
    await split.transitionProposal({ org_id: "example-org", proposal_id: staleProposal.id, status: "in_review", updated_at: "2026-10-04T04:12:00.000Z" });
    await assert.rejects(split.commitProposalStandardVersion({
      org_id: "example-org", proposal_id: staleProposal.id,
      version: {
        ...revision, id: "standard-version-stale", proposal_id: staleProposal.id,
        version: "1.0.1", created_at: "2026-10-04T04:13:00.000Z",
      },
    }), /Invalid revised Standard Proposal outcome/);
    const deprecated = await split.transitionStandardVersion({
      org_id: "example-org", version_id: version.id, status: "deprecated",
      actor: proposal.author, transitioned_at: "2026-10-04T05:00:00.000Z",
      superseded_by_version_id: revision.id,
    });
    assert.equal(deprecated.superseded_by_version_id, revision.id);
    assert.equal((await split.getStandardBySlug("example-org", standard.slug)).current_version_id, revision.id);
    assert.deepEqual((await split.listStandardVersions({ org_id: "example-org", standard_id: standard.id })).map(({ status }) => status), ["deprecated", "active"]);
    const usageRun = {
      schema_version: "1.0", id: "standard-usage-run-1", org_id: "example-org",
      agent: { actor_type: "agent", actor_id: "agent-1" },
      intent: "Apply the active release standard.", status: "queued",
      context_snapshot_id: "snapshot-usage-1",
      standard_bindings: [{ standard_id: standard.id, version_id: revision.id }],
      input: { release_id: "release-usage-1" }, created_at: "2026-10-04T06:00:00.000Z",
    };
    await split.putAgentRun(usageRun);
    const [usage] = await split.projectStandardUsage({
      org_id: "example-org", source_kind: "agent_run", source_id: usageRun.id,
    });
    assert.equal(usage.version_id, revision.id);
    assert.equal((await split.projectStandardUsage({
      org_id: "example-org", source_kind: "agent_run", source_id: usageRun.id,
    })).length, 1);
    assert.equal((await split.getStandard("example-org", standard.id)).citation_count, 1);
    assert.deepEqual((await split.listStandardUsage({
      org_id: "example-org", standard_id: standard.id, version_id: revision.id,
      source_kind: "agent_run",
    })).map(({ source_id }) => source_id), [usageRun.id]);
    const usageDecisionProposal = {
      schema_version: "1.0", id: "standard-usage-decision-proposal", org_id: "example-org",
      kind: "decision", title: "Approve release under standard",
      summary: "Approve one release under the active StandardVersion.", status: "draft",
      author: proposal.author, rights_level: "coach", boundary: "Release decision only",
      context_snapshot_id: "snapshot-usage-2",
      standard_bindings: [{ standard_id: standard.id, version_id: revision.id }],
      evidence: [{ kind: "document", uri_or_ref: "event:event-1" }],
      created_at: "2026-10-04T07:00:00.000Z", updated_at: "2026-10-04T07:00:00.000Z",
    };
    await split.putProposal(usageDecisionProposal);
    await split.transitionProposal({ org_id: "example-org", proposal_id: usageDecisionProposal.id, status: "submitted", updated_at: "2026-10-04T07:01:00.000Z" });
    await split.transitionProposal({ org_id: "example-org", proposal_id: usageDecisionProposal.id, status: "in_review", updated_at: "2026-10-04T07:02:00.000Z" });
    const usageDecision = {
      schema_version: "1.0", id: "standard-usage-decision-1", org_id: "example-org",
      proposal_id: usageDecisionProposal.id, summary: "Proceed with the release.",
      rationale: "The pinned evidence supports the bounded release.",
      decided_by: proposal.author, co_deciders: [], rights_level: "coach",
      context_snapshot_id: usageDecisionProposal.context_snapshot_id,
      standard_bindings: usageDecisionProposal.standard_bindings,
      status: "committed", committed_at: "2026-10-04T07:03:00.000Z",
    };
    await split.commitProposalDecision({
      org_id: "example-org", proposal_id: usageDecisionProposal.id, decision: usageDecision,
    });
    assert.equal((await split.projectStandardUsage({
      org_id: "example-org", source_kind: "decision", source_id: usageDecision.id,
    }))[0].source_id, usageDecision.id);
    assert.equal((await split.getStandard("example-org", standard.id)).citation_count, 2);
    assert.equal(await split.countStandardUsage({
      org_id: "example-org", standard_id: standard.id,
    }), 2);
    assert.equal(await split.countStandardUsage({
      org_id: "example-org", standard_id: standard.id, version_id: revision.id,
    }), 2);
    assert.deepEqual((await split.listStandardUsage({
      org_id: "example-org", standard_id: standard.id, source_kind: "decision",
    })).map(({ source_id }) => source_id), [usageDecision.id]);
    assert.deepEqual((await split.listStandardUsage({
      org_id: "example-org", standard_id: standard.id, newest_first: true, limit: 1,
    })).map(({ source_id }) => source_id), [usageDecision.id]);
    assert.equal((await split.listStandardUsage({ org_id: "other-org" })).length, 0);
    await split.close();
  });

  it("converts one immutable StandardGap into one draft Proposal", async () => {
    const root = await createRoot();
    const path = join(root, "authority.db");
    const gap = {
      schema_version: "1.0", id: "standard-gap-1", org_id: "example-org",
      summary: "Release safety is not covered.", source_kind: "review", source_ref: "review-1",
      proposed_uncertainty: "Can this release process prevent regressions?", status: "open",
      created_by: { actor_type: "human", actor_id: "person-1" },
      created_at: "2026-09-20T00:00:00.000Z", updated_at: "2026-09-20T00:00:00.000Z",
    };
    const proposal = {
      schema_version: "1.0", id: "proposal-from-gap-1", org_id: "example-org",
      kind: "new_standard", title: "Create release safety standard",
      summary: "Create a bounded release safety standard.", status: "draft",
      author: gap.created_by, rights_level: "coach", boundary: "Release governance only",
      context_snapshot_id: "snapshot-1", standard_bindings: [],
      single_uncertainty: gap.proposed_uncertainty,
      evidence: [{ kind: "document", uri_or_ref: "review:review-1" }], gap_id: gap.id,
      created_at: "2026-09-20T01:00:00.000Z", updated_at: "2026-09-20T01:00:00.000Z",
    };
    const store = new SqliteAuthorityStore(path);
    assert.deepEqual(await store.putStandardGap(gap), gap);
    assert.equal((await store.putStandardGap({
      ...gap, id: "different-id", created_at: "2026-09-20T00:00:01.000Z",
      updated_at: "2026-09-20T00:00:01.000Z",
    })).id, gap.id);
    await assert.rejects(store.putStandardGap({ ...gap, summary: "Changed intake." }), /Cannot replace immutable StandardGap/);
    const converted = await store.convertStandardGap({ org_id: "example-org", gap_id: gap.id, proposal });
    assert.equal(converted.gap.status, "converted");
    assert.equal(converted.gap.converted_proposal_id, proposal.id);
    assert.equal(converted.proposal.status, "draft");
    await store.transitionProposal({
      org_id: "example-org", proposal_id: proposal.id, status: "submitted",
      updated_at: "2026-09-20T02:00:00.000Z",
    });
    assert.equal((await store.convertStandardGap({
      org_id: "example-org", gap_id: gap.id,
      proposal: { ...proposal, created_at: "2026-09-20T01:00:01.000Z", updated_at: "2026-09-20T01:00:01.000Z" },
    })).proposal.status, "submitted");
    await assert.rejects(store.dismissStandardGap({
      org_id: "example-org", gap_id: gap.id, dismissed_at: "2026-09-20T03:00:00.000Z",
    }), /cannot be dismissed/);
    await store.putStandardGap({
      ...gap, id: "standard-gap-2", source_kind: "manual", source_ref: "manual-1",
    });
    assert.equal((await store.dismissStandardGap({
      org_id: "example-org", gap_id: "standard-gap-2", dismissed_at: "2026-09-20T03:00:00.000Z",
    })).status, "dismissed");
    store.close();

    const split = await SqliteSplitAuthorityStore.open(path);
    assert.equal((await split.getStandardGap("example-org", gap.id)).converted_proposal_id, proposal.id);
    assert.deepEqual((await split.listStandardGaps({ org_id: "example-org", status: "converted" })).map(({ id }) => id), [gap.id]);
    assert.equal((await split.dismissStandardGap({
      org_id: "example-org", gap_id: "standard-gap-2", dismissed_at: "2026-09-20T04:00:00.000Z",
    })).updated_at, "2026-09-20T03:00:00.000Z");
    assert.equal((await split.listStandardGaps({ org_id: "other-org" })).length, 0);
    await split.close();
  });

  it("persists AgentRun outcomes and atomically hands off a running agent", async () => {
    const root = await createRoot();
    const path = join(root, "authority.db");
    const run = {
      schema_version: "1.0", id: "agent-run-1", org_id: "example-org",
      agent: { actor_type: "agent", actor_id: "agent-1" },
      on_behalf_of: { actor_type: "human", actor_id: "person-1" },
      intent: "Apply the release standard.", status: "queued",
      context_snapshot_id: "snapshot-1",
      standard_bindings: [{ standard_id: "standard-1", version_id: "version-1" }],
      input: { release_id: "release-1" }, created_at: "2026-09-21T00:00:00.000Z",
    };
    const output = {
      summary: "The release check passed.", artifacts: [{ kind: "report", ref: "artifact-1" }],
      applied_standard_version_ids: ["version-1"], context_snapshot_id: "snapshot-1",
      acceptance_check: "pass", exceptions: [], confidence: 0.9,
    };
    const store = new SqliteAuthorityStore(path);
    assert.deepEqual(await store.putAgentRun(run), run);
    assert.equal((await store.putAgentRun({ ...run, created_at: "2026-09-21T00:00:01.000Z" })).created_at, run.created_at);
    await assert.rejects(store.putAgentRun({ ...run, intent: "Changed after queue." }), /Cannot replace immutable AgentRun/);
    assert.equal((await store.startAgentRun({
      org_id: "example-org", run_id: run.id, started_at: "2026-09-21T01:00:00.000Z",
    })).status, "running");
    assert.equal((await store.startAgentRun({
      org_id: "example-org", run_id: run.id, started_at: "2026-09-21T01:01:00.000Z",
    })).started_at, "2026-09-21T01:00:00.000Z");
    const succeeded = await store.settleAgentRun({
      org_id: "example-org", run_id: run.id, status: "succeeded", output,
      finished_at: "2026-09-21T02:00:00.000Z",
    });
    assert.equal(succeeded.status, "succeeded");
    assert.equal((await store.settleAgentRun({
      org_id: "example-org", run_id: run.id, status: "succeeded", output,
      finished_at: "2026-09-21T02:01:00.000Z",
    })).finished_at, succeeded.finished_at);
    await assert.rejects(store.settleAgentRun({
      org_id: "example-org", run_id: run.id, status: "failed",
      output: { ...output, acceptance_check: "fail" }, finished_at: "2026-09-21T03:00:00.000Z",
    }), /Invalid AgentRun settlement/);
    const cancelledRun = { ...run, id: "agent-run-cancelled", input: { release_id: "release-2" } };
    await store.putAgentRun(cancelledRun);
    assert.equal((await store.cancelAgentRun({
      org_id: "example-org", run_id: cancelledRun.id, cancelled_at: "2026-09-21T00:30:00.000Z",
    })).status, "cancelled");
    for (const [id, finishedAt] of [
      ["agent-run-failed-old", "2026-09-21T03:00:00.000Z"],
      ["agent-run-failed-new", "2026-09-22T03:00:00.000Z"],
    ]) {
      const failedRun = { ...run, id, input: { release_id: id } };
      await store.putAgentRun(failedRun);
      await store.startAgentRun({
        org_id: "example-org", run_id: id, started_at: "2026-09-21T01:00:00.000Z",
      });
      await store.settleAgentRun({
        org_id: "example-org", run_id: id, status: "failed",
        output: { ...output, summary: "The release check failed.", acceptance_check: "fail" },
        finished_at: finishedAt,
      });
    }
    assert.deepEqual((await store.listAgentRuns({
      org_id: "example-org", status: "failed", newest_first: true, limit: 1,
    })).map(({ id }) => id), ["agent-run-failed-new"]);
    store.close();

    const split = await SqliteSplitAuthorityStore.open(path);
    const handedOffRun = { ...run, id: "agent-run-handoff", input: { release_id: "release-3" } };
    await split.putAgentRun(handedOffRun);
    await split.startAgentRun({
      org_id: "example-org", run_id: handedOffRun.id, started_at: "2026-09-21T01:00:00.000Z",
    });
    const handoff = {
      schema_version: "1.0", id: "agent-run-handoff-1", org_id: "example-org",
      direction: "agent_to_human", from: handedOffRun.agent,
      to: { actor_type: "human", actor_id: "person-1" }, reason: "evidence_conflict",
      agent_run_id: handedOffRun.id, context_snapshot_id: handedOffRun.context_snapshot_id,
      standard_bindings: handedOffRun.standard_bindings,
      payload: { summary: "Two claims disagree." }, status: "open",
      created_at: "2026-09-21T02:00:00.000Z",
    };
    const handedOff = await split.handoffAgentRun({
      org_id: "example-org", run_id: handedOffRun.id, handoff,
      handed_off_at: handoff.created_at,
    });
    assert.equal(handedOff.run.status, "handed_off");
    assert.equal(handedOff.run.handoff_id, handoff.id);
    assert.equal((await split.getHandoff("example-org", handoff.id)).agent_run_id, handedOffRun.id);
    assert.equal((await split.handoffAgentRun({
      org_id: "example-org", run_id: handedOffRun.id,
      handoff: { ...handoff, created_at: "2026-09-21T02:01:00.000Z" },
      handed_off_at: "2026-09-21T02:01:00.000Z",
    })).handoff.created_at, handoff.created_at);
    assert.deepEqual((await split.listAgentRuns({ org_id: "example-org", status: "handed_off" })).map(({ id }) => id), [handedOffRun.id]);
    assert.equal((await split.listAgentRuns({ org_id: "other-org" })).length, 0);
    await split.close();
  });

  it("leases, retries, reclaims, and completes projection jobs across restart", async () => {
    const root = await createRoot();
    const path = join(root, "authority.db");
    let store = new SqliteAuthorityStore(path);
    await store.append({
      org_id: "example-org",
      source: "synthetic",
      external_id: "lease-1",
      content_hash: HASH_A,
      content_media_type: "text/plain",
      content_byte_size: 1,
      occurred_at: "2026-08-30T00:00:00.000Z",
      expected_head_id: null,
    });
    const [claimed] = await store.claimContextProjectionJobs({
      owner: "worker-1",
      now: "2026-08-30T00:01:00.000Z",
      lease_ms: 60_000,
      limit: 10,
    });
    assert.equal(claimed.attempts, 1);
    assert.equal((await store.claimContextProjectionJobs({
      owner: "worker-2",
      now: "2026-08-30T00:01:30.000Z",
      lease_ms: 60_000,
      limit: 10,
    })).length, 0);
    assert.equal(await store.renewContextProjectionJob({
      id: claimed.id,
      owner: "worker-2",
      now: "2026-08-30T00:01:30.000Z",
      lease_ms: 60_000,
    }), false);
    assert.equal(await store.renewContextProjectionJob({
      id: claimed.id,
      owner: "worker-1",
      now: "2026-08-30T00:01:30.000Z",
      lease_ms: 60_000,
    }), true);
    assert.equal(await store.completeContextProjectionJob({
      id: claimed.id,
      owner: "worker-2",
      completed_at: "2026-08-30T00:01:30.000Z",
    }), false);
    assert.equal(await store.failContextProjectionJob({
      id: claimed.id,
      owner: "worker-1",
      failed_at: "2026-08-30T00:01:40.000Z",
      next_retry_at: "2026-08-30T00:02:00.000Z",
      error_code: "projection_failed",
    }), true);
    store.close();

    store = new SqliteAuthorityStore(path);
    assert.equal((await store.claimContextProjectionJobs({
      owner: "worker-2",
      now: "2026-08-30T00:01:59.000Z",
      lease_ms: 60_000,
      limit: 10,
    })).length, 0);
    const [retried] = await store.claimContextProjectionJobs({
      owner: "worker-2",
      now: "2026-08-30T00:02:00.000Z",
      lease_ms: 60_000,
      limit: 10,
    });
    assert.equal(retried.attempts, 2);
    assert.equal(await store.completeContextProjectionJob({
      id: retried.id,
      owner: "worker-2",
      completed_at: "2026-08-30T00:02:01.000Z",
    }), true);
    assert.equal((await store.listContextProjectionJobs("example-org"))[0].status, "succeeded");
    store.close();
  });



  it("requeues a completed projection when compacted content changes its hash", async () => {
    const root = await createRoot();
    const store = new SqliteAuthorityStore(join(root, "authority.db"));
    const event = await store.append({
      org_id: "example-org",
      source: "synthetic",
      external_id: "repoint-1",
      content_hash: HASH_A,
      content_media_type: "text/plain",
      content_byte_size: 1,
      occurred_at: "2026-08-30T00:00:00.000Z",
      expected_head_id: null,
    });
    const [claimed] = await store.claimContextProjectionJobs({
      owner: "worker-1",
      now: "2026-08-30T00:01:00.000Z",
      lease_ms: 60_000,
      limit: 1,
    });
    await store.completeContextProjectionJob({
      id: claimed.id,
      owner: "worker-1",
      completed_at: "2026-08-30T00:01:01.000Z",
    });

    assert.equal(await store.repointContentHash({
      old_content_hash: HASH_A,
      new_content_hash: HASH_B,
      content_media_type: "text/plain",
      content_byte_size: 1,
    }), 1);

    const [job] = await store.listContextProjectionJobs("example-org");
    assert.equal(job.status, "pending");
    assert.equal(job.attempts, 0);
    assert.equal((await store.getEvent("example-org", event.id)).content_hash, HASH_B);
    store.close();
  });

  it("does not let an expired lease settle before another worker reclaims it", async () => {
    const root = await createRoot();
    const store = new SqliteAuthorityStore(join(root, "authority.db"));
    await store.append({
      org_id: "example-org",
      source: "synthetic",
      external_id: "expired-lease-1",
      content_hash: HASH_A,
      content_media_type: "text/plain",
      content_byte_size: 1,
      occurred_at: "2026-08-30T00:00:00.000Z",
      expected_head_id: null,
    });
    const [claimed] = await store.claimContextProjectionJobs({
      owner: "worker-expired",
      now: "2026-08-30T00:01:00.000Z",
      lease_ms: 1_000,
      limit: 1,
    });

    assert.equal(await store.completeContextProjectionJob({
      id: claimed.id,
      owner: "worker-expired",
      completed_at: "2026-08-30T00:01:02.000Z",
    }), false);
    assert.equal(await store.failContextProjectionJob({
      id: claimed.id,
      owner: "worker-expired",
      failed_at: "2026-08-30T00:01:02.000Z",
      next_retry_at: "2026-08-30T00:01:03.000Z",
      error_code: "too_late",
    }), false);
    const [reclaimed] = await store.claimContextProjectionJobs({
      owner: "worker-next",
      now: "2026-08-30T00:01:02.000Z",
      lease_ms: 1_000,
      limit: 1,
    });
    assert.equal(reclaimed.attempts, 2);
    assert.equal(reclaimed.lease_owner, "worker-next");
    store.close();
  });

  it("serves projection outbox claims through split RPC", async () => {
    const root = await createRoot();
    const store = await SqliteSplitAuthorityStore.open(join(root, "authority.db"));
    await store.append({
      org_id: "example-org",
      source: "synthetic",
      external_id: "split-outbox-1",
      content_hash: HASH_A,
      content_media_type: "text/plain",
      content_byte_size: 1,
      occurred_at: "2026-08-30T00:00:00.000Z",
      expected_head_id: null,
    });
    const jobs = await store.claimContextProjectionJobs({
      owner: "split-worker",
      now: "2026-08-30T00:01:00.000Z",
      lease_ms: 60_000,
      limit: 1,
    });
    assert.equal(jobs.length, 1);
    assert.equal(await store.renewContextProjectionJob({
      id: jobs[0].id,
      owner: "split-worker",
      now: "2026-08-30T00:01:30.000Z",
      lease_ms: 60_000,
    }), true);
    assert.equal((await store.listContextProjectionJobs("example-org"))[0].lease_owner, "split-worker");
    await store.close();
  });

  it("persists immutable artifacts, snapshots, and bundles across restart", async () => {
    const root = await createRoot();
    const path = join(root, "authority.db");
    const artifactValue = artifact();
    const snapshotValue = snapshot();
    const bundleValue = bundle(snapshotValue);
    const indexValue = snapshotIndex(snapshotValue);

    let store = new SqliteAuthorityStore(path);
    await store.putArtifact(artifactValue);
    await store.putSnapshot(snapshotValue);
    await store.putBundle(bundleValue);
    await store.putSnapshotIndex(indexValue);
    store.close();

    store = new SqliteAuthorityStore(path);
    assert.deepEqual(await store.getArtifact("example-org", "artifact-1"), artifactValue);
    assert.deepEqual(await store.getSnapshot("example-org", snapshotValue.id), snapshotValue);
    assert.deepEqual(await store.listSnapshotIndex({
      org_id: "example-org",
      thread_id: "thread-1",
      principal: indexValue.principal,
      consumer_id: indexValue.consumer_id,
    }), [indexValue]);
    assert.deepEqual(await store.getBundle({
      org_id: "example-org",
      snapshot_id: snapshotValue.id,
      principal: { actor_type: "human", actor_id: "person-1" },
      consumer_id: "test-consumer",
    }), bundleValue);
    await store.putArtifact(artifactValue);
    await assert.rejects(
      store.putArtifact(artifact({ status: "rejected" })),
      /Cannot replace immutable context artifact/,
    );
    store.close();

    const split = await SqliteSplitAuthorityStore.open(path);
    assert.deepEqual(await split.listSnapshotIndex({
      org_id: "example-org",
      thread_id: "thread-1",
      principal: indexValue.principal,
      consumer_id: indexValue.consumer_id,
    }), [indexValue]);
    await split.putSnapshotIndex(indexValue);
    await assert.rejects(
      split.putSnapshotIndex({ ...indexValue, purpose: "changed purpose" }),
      /Cannot replace immutable context snapshot index entry/,
    );
    await split.close();
  });

  it("registers external artifact bodies as blob references in the artifact transaction", async () => {
    const root = await createRoot();
    const path = join(root, "authority.db");
    const store = new SqliteAuthorityStore(path);
    const inspect = new Database(path);
    const attrs = { summary: "durable artifact body" };
    const value = artifact({
      id: "artifact-blob-body",
      attrs,
      body_hash: hashCanonicalContext(attrs),
    });
    try {
      await store.putArtifact(value);
      assert.deepEqual(
        inspect.prepare(
          `SELECT owner_org_id, owner_type, owner_id, reference_kind, content_hash
           FROM blob_references WHERE owner_type = 'context_artifact' AND owner_id = ?
           ORDER BY reference_kind`,
        ).all(value.id),
        [
          {
            owner_org_id: value.org_id,
            owner_type: "context_artifact",
            owner_id: value.id,
            reference_kind: "artifact_body",
            content_hash: value.body_hash,
          },
          {
            owner_org_id: value.org_id,
            owner_type: "context_artifact",
            owner_id: value.id,
            reference_kind: "evidence",
            content_hash: contextArtifactEvidenceSnapshot(value).content_hash,
          },
        ],
      );
      assert.equal(
        inspect.prepare(`SELECT state FROM blobs WHERE content_hash = ?`).get(value.body_hash).state,
        "protected",
      );
    } finally {
      inspect.close();
      store.close();
    }
  });

  it("fences context artifact body writes and commits their references with the owner", async () => {
    const root = await createRoot();
    const path = join(root, "authority.db");
    const store = new SqliteAuthorityStore(path);
    const inspect = new Database(path);
    const attrs = { summary: "reserved artifact body" };
    const value = artifact({
      id: "artifact-reserved-body",
      attrs,
      body_hash: hashCanonicalContext(attrs),
    });
    const input = {
      owner_id: "artifact-writer",
      lease_duration_ms: 60_000,
      blobs: [
        { content_hash: value.body_hash, media_type: "application/vnd.regenic.context-artifact+json", byte_size: Buffer.byteLength(JSON.stringify(attrs)) },
        evidenceReservation(value),
      ],
    };
    try {
      await store.putArtifact(artifact({ id: "artifact-evidence-seed", body_hash: undefined }));
      const stale = await store.reserveBlobWrites(input);
      await store.releaseBlobReservations(stale);
      const current = await store.reserveBlobWrites(input);

      await assert.rejects(store.putArtifact(value, stale), /Blob reservation/);
      await store.putArtifact(value, current);
      assert.equal(
        inspect.prepare(`SELECT state FROM blobs WHERE content_hash = ?`).get(value.body_hash).state,
        "available",
      );
      assert.equal(
        inspect.prepare(`SELECT state FROM blobs WHERE content_hash = ?`).get(contextArtifactEvidenceSnapshot(value).content_hash).state,
        "protected",
      );
      assert.equal(
        inspect.prepare(
          `SELECT COUNT(*) AS count FROM blob_references
           WHERE owner_type = 'context_artifact' AND owner_id = ?`,
        ).get(value.id).count,
        2,
      );
    } finally {
      inspect.close();
      store.close();
    }
  });

  it("passes context artifact reservations through split authority RPC", async () => {
    const root = await createRoot();
    const path = join(root, "authority.db");
    const split = await SqliteSplitAuthorityStore.open(path);
    const inspect = new Database(path);
    const attrs = { summary: "split reserved artifact body" };
    const value = artifact({
      id: "split-artifact-reserved-body",
      attrs,
      body_hash: hashCanonicalContext(attrs),
    });
    try {
      const reservations = await split.reserveBlobWrites({
        owner_id: "split-artifact-writer",
        lease_duration_ms: 60_000,
        blobs: [
          { content_hash: value.body_hash, media_type: "application/vnd.regenic.context-artifact+json", byte_size: Buffer.byteLength(JSON.stringify(attrs)) },
          evidenceReservation(value),
        ],
      });
      await split.putArtifact(value, reservations);
      assert.equal(
        inspect.prepare(`SELECT state FROM blobs WHERE content_hash = ?`).get(value.body_hash).state,
        "available",
      );
      assert.equal(
        inspect.prepare(
          `SELECT COUNT(*) AS count FROM blob_references
           WHERE owner_type = 'context_artifact' AND owner_id = ?`,
        ).get(value.id).count,
        2,
      );
    } finally {
      inspect.close();
      await split.close();
    }
  });

  it("filters artifacts deterministically", async () => {
    const root = await createRoot();
    const store = new SqliteAuthorityStore(join(root, "authority.db"));
    await store.putArtifact(artifact({ id: "artifact-b", recorded_at: "2026-08-30T00:02:00.000Z" }));
    await store.putArtifact(artifact({ id: "artifact-a", recorded_at: "2026-08-30T00:01:00.000Z" }));
    await store.putArtifact(artifact({ id: "artifact-other", org_id: "other-org" }));

    const values = await store.listArtifacts({
      org_id: "example-org",
      kinds: ["thread_summary"],
      statuses: ["accepted"],
      generation: "generation-1",
      limit: 1,
    });
    assert.deepEqual(values.map((value) => value.id), ["artifact-a"]);
    store.close();
  });

  it("matches memory query ordering and rejects malformed limits", async () => {
    const root = await createRoot();
    const sqlite = new SqliteAuthorityStore(join(root, "authority.db"));
    const memory = new MemoryContextArtifactStore();
    const values = [
      artifact({ id: "\u{10000}", recorded_at: "2026-08-30T00:01:00.000Z" }),
      artifact({ id: "\uE000", recorded_at: "2026-08-30T00:01:00.000Z" }),
    ];
    for (const value of values) {
      await sqlite.putArtifact(value);
      await memory.putArtifact(value);
    }
    const query = { org_id: "example-org", limit: 1 };
    const firstPage = await sqlite.listArtifacts(query);
    assert.deepEqual(firstPage, await memory.listArtifacts(query));
    const secondPageQuery = {
      org_id: "example-org",
      after_recorded_at: firstPage[0].recorded_at,
      after_id: firstPage[0].id,
    };
    assert.deepEqual(await sqlite.listArtifacts(secondPageQuery), await memory.listArtifacts(secondPageQuery));
    assert.deepEqual(await sqlite.listArtifactIndexes(query), await memory.listArtifactIndexes(query));
    await assert.rejects(sqlite.listArtifacts({ org_id: "example-org", limit: -1 }), /Invalid context artifact query/);
    await assert.rejects(memory.listArtifacts({ org_id: "example-org", limit: -1 }), /Invalid context artifact query/);
    await assert.rejects(sqlite.listArtifactIndexes({ org_id: "example-org", limit: -1 }), /Invalid context artifact query/);
    sqlite.close();
  });

  it("opens a pre-merge sync database that already has preview_json", async () => {
    const root = await createRoot();
    const path = join(root, "authority.db");
    const Database = require("better-sqlite3");
    const legacy = createVersion45Database(path);
    legacy.exec("ALTER TABLE context_artifacts ADD COLUMN preview_json TEXT NOT NULL DEFAULT ''");
    legacy.exec("DROP TABLE context_snapshot_index");
    legacy.exec("DROP INDEX IF EXISTS events_org_occurred_idx");
    legacy.exec("DROP TABLE outbound_attempts");
    legacy.exec(MIGRATIONS.find((migration) => migration.version === 23).sql);
    legacy.close();

    const reopened = new SqliteAuthorityStore(path);
    assert.equal(reopened.schemaVersion, LATEST_SCHEMA_VERSION);
    assert.equal(await reopened.claimOutboundAttempt({
      org_id: "local-owner", client_request_id: "after-legacy-repair",
      thread_id: "feishu:oc_1", recovery_hash: HASH_A,
      now: "2026-08-30T00:00:00.000Z",
    }), true);
    await reopened.putOutboundAttempt({
      org_id: "local-owner", client_request_id: "repaired-rejection", thread_id: "feishu:oc_1",
      status: "rejected", now: "2026-08-30T00:00:00.000Z",
    });
    assert.equal(await reopened.claimOutboundAttempt({
      org_id: "local-owner", client_request_id: "repaired-rejection", thread_id: "feishu:oc_1",
      now: "2026-08-30T00:00:01.000Z",
    }), true);
    reopened.close();
    const checked = new Database(path);
    try {
      const names = checked
        .prepare("SELECT name FROM sqlite_master WHERE name IN ('context_snapshot_index', 'events_org_occurred_idx', 'search_answers')")
        .all()
        .map((row) => row.name)
        .sort();
      assert.deepEqual(names, ["context_snapshot_index", "events_org_occurred_idx", "search_answers"]);
      const preview = checked.prepare("PRAGMA table_info(context_artifacts)").all();
      assert.ok(preview.some((column) => column.name === "preview_json"));
      assert.ok(checked.prepare("PRAGMA table_info(recipes)").all()
        .some((column) => column.name === "write_back_thread_id"));
    } finally {
      checked.close();
    }
  });

  it("lists context summaries from a preview and backfills older rows", async () => {
    const root = await createRoot();
    const path = join(root, "authority.db");
    const legacy = createVersion45Database(path);
    const payload = JSON.stringify({
      id: "legacy-summary",
      kind: "thread_summary",
      recorded_at: "2026-08-30T00:01:00.000Z",
      attrs: {
        thread_id: "chat-legacy",
        message_count: 2,
        messages: [
          { text: "time-newest", occurred_at: "2026-08-30T02:00:00.000Z" },
          { text: "  stored last  ", occurred_at: "2026-08-30T01:00:00.000Z" },
        ],
      },
    });
    legacy.prepare(`
      INSERT INTO context_artifacts (
        org_id, id, kind, status, generation, recorded_at, payload_json
      ) VALUES (?, ?, 'thread_summary', 'proposed', 'generation-1', ?, ?)
    `).run("example-org", "legacy-summary", "2026-08-30T00:01:00.000Z", payload);
    legacy.prepare(`
      INSERT INTO context_artifact_states (org_id, artifact_id, status, decided_at)
      VALUES (?, ?, 'proposed', ?)
    `).run("example-org", "legacy-summary", "2026-08-30T00:01:00.000Z");
    legacy.prepare(`
      INSERT INTO context_artifacts (
        org_id, id, kind, status, generation, recorded_at, payload_json
      ) VALUES (?, 'legacy-digest', 'daily_digest', 'proposed', 'generation-1', ?, '{}')
    `).run("example-org", "2026-08-30T00:02:00.000Z");
    legacy.prepare(`
      INSERT INTO context_artifact_states (org_id, artifact_id, status, decided_at)
      VALUES (?, 'legacy-digest', 'proposed', ?)
    `).run("example-org", "2026-08-30T00:02:00.000Z");
    legacy.close();

    const store = new SqliteAuthorityStore(path);
    const legacyIndexes = await store.listArtifactIndexes({ org_id: "example-org" });
    assert.deepEqual(legacyIndexes.map((index) => index.id), ["legacy-summary"]);
    assert.equal(await store.getArtifactState("example-org", "legacy-digest"), null);
    const legacyIndex = legacyIndexes[0];
    assert.equal(legacyIndex.preview.last_text, "time-newest");
    assert.equal(legacyIndex.preview.readable_count, 2);
    assert.equal(legacyIndex.preview.thread_id, "chat-legacy");
    assert.equal(JSON.stringify(legacyIndex.preview).includes("stored last"), false);

    const summary = artifact({
      id: "summary-1",
      recorded_at: "2026-08-30T00:03:00.000Z",
      attrs: {
        thread_id: "chat-1",
        messages: [{ text: "summary line", occurred_at: "2026-08-30T00:00:00.000Z" }],
      },
    });
    const memory = new MemoryContextArtifactStore();
    await store.putArtifact(summary);
    await memory.putArtifact(summary);
    const query = { org_id: "example-org", kinds: ["thread_summary"], statuses: ["accepted"] };
    assert.deepEqual(
      (await store.listArtifactIndexes(query)).filter((index) => index.id === "summary-1"),
      await memory.listArtifactIndexes(query),
    );
    assert.equal(
      (await store.listArtifactIndexes(query)).find((index) => index.id === "summary-1").preview.last_text,
      "summary line",
    );
    store.close();
  });

  it("keeps delimiter-bearing bundle identities isolated", async () => {
    const root = await createRoot();
    const store = new SqliteAuthorityStore(join(root, "authority.db"));
    const snapshotValue = snapshot();
    const stored = bundle(snapshotValue, {
      principal: { actor_type: "human", actor_id: "a\u0000b" },
      consumer_id: "c",
    });
    await store.putSnapshot(snapshotValue);
    await store.putBundle(stored);

    assert.ok(await store.getBundle({
      org_id: "example-org",
      snapshot_id: snapshotValue.id,
      principal: { actor_type: "human", actor_id: "a\u0000b" },
      consumer_id: "c",
    }));
    assert.equal(await store.getBundle({
      org_id: "example-org",
      snapshot_id: snapshotValue.id,
      principal: { actor_type: "human", actor_id: "a" },
      consumer_id: "b\u0000c",
    }), null);
    const changed = structuredClone(stored);
    changed.sections[0].items[0].text = "Changed synthetic evidence.";
    changed.content_hash = hashContextBundle(changed);
    await assert.rejects(
      store.putBundle(changed),
      /Cannot replace immutable context bundle/,
    );
    store.close();
  });

  it("advances checkpoints monotonically and persists them", async () => {
    const root = await createRoot();
    const path = join(root, "authority.db");
    const first = {
      org_id: "example-org",
      projector_id: "projector-1",
      algorithm_version: "v1",
      generation: "generation-1",
      watermark: "event-1",
      sequence: 1,
      updated_at: "2026-08-30T00:01:00.000Z",
    };
    const second = { ...first, watermark: "event-2", sequence: 2, updated_at: "2026-08-30T00:02:00.000Z" };

    let store = new SqliteAuthorityStore(path);
    await store.putCheckpoint(first);
    await store.putCheckpoint(second);
    await assert.rejects(store.putCheckpoint(first), /cannot move backwards/i);
    await assert.rejects(
      store.putCheckpoint({ ...second, watermark: "changed-at-same-sequence" }),
      /cannot regress at the same sequence/i,
    );
    const compacted = {
      ...second,
      watermark: "authority:compacted",
      updated_at: "2026-08-30T00:03:00.000Z",
    };
    await store.putCheckpoint(compacted);
    await assert.rejects(
      store.putCheckpoint({ ...second, algorithm_version: "v2", sequence: 3 }),
      /algorithm cannot change/i,
    );
    store.close();

    store = new SqliteAuthorityStore(path);
    assert.deepEqual(
      await store.getCheckpoint("example-org", "projector-1", "generation-1"),
      compacted,
    );
    store.close();
  });

  it("rejects malformed checkpoints before direct or split persistence", async () => {
    const root = await createRoot();
    const path = join(root, "authority.db");
    const malformed = [
      {
        org_id: "example-org",
        projector_id: "malformed",
        algorithm_version: "v1",
        generation: "generation-1",
        sequence: 1,
        watermark: "event-1",
        updated_at: 0,
      },
      {
        org_id: "example-org",
        projector_id: "malformed",
        algorithm_version: "v1",
        generation: "generation-1",
        sequence: 1,
        watermark: "event-1",
        updated_at: "not-a-timestamp",
      },
      {
        org_id: "example-org",
        projector_id: "malformed",
        algorithm_version: "v1",
        generation: "generation-1",
        sequence: 1,
        watermark: "event-1",
        updated_at: "2026-08-30T00:01:00.000Z",
        unexpected: { secret: "must-not-persist" },
      },
      null,
    ];

    const direct = new SqliteAuthorityStore(path);
    for (const checkpoint of malformed) {
      await assert.rejects(
        direct.putCheckpoint(checkpoint),
        /Invalid context projection checkpoint/,
      );
    }
    direct.close();

    const split = await SqliteSplitAuthorityStore.open(path);
    for (const checkpoint of malformed) {
      await assert.rejects(
        split.putCheckpoint(checkpoint),
        /Invalid context projection checkpoint/,
      );
    }
    assert.equal(
      await split.getCheckpoint("example-org", "malformed", "generation-1"),
      null,
    );
    await split.close();
  });

  it("serves the context store through the split RPC and SQLite plugin", async () => {
    const root = await createRoot();
    const path = join(root, "authority.db");
    const artifactValue = artifact();

    let split = await SqliteSplitAuthorityStore.open(path);
    await split.putArtifact(artifactValue);
    assert.deepEqual(await split.getArtifact("example-org", "artifact-1"), artifactValue);
    assert.equal(
      (await split.listArtifactIndexes({ org_id: "example-org" }))[0].preview.readable_count,
      0,
    );
    await split.close();

    const host = await createHost();
    const handle = await host.plugin(sqliteAuthorityPlugin, { path });
    assert.equal(host.get("authority"), host.get("context-artifacts"));
    assert.equal(host.get("authority"), host.get("reviews"));
    assert.equal(host.get("authority"), host.get("handoffs"));
    assert.equal(host.get("authority"), host.get("standards"));
    assert.equal(host.get("authority"), host.get("standard-gaps"));
    assert.equal(host.get("authority"), host.get("agent-runs"));
    assert.equal(host.get("authority"), host.get("standard-usage"));
    assert.deepEqual(
      await host.get("context-artifacts").getArtifact("example-org", "artifact-1"),
      artifactValue,
    );
    await handle.dispose();
    assert.throws(() => host.get("authority"), /Service is not available/);
    assert.throws(() => host.get("context-artifacts"), /Service is not available/);
    assert.throws(() => host.get("reviews"), /Service is not available/);
    assert.throws(() => host.get("handoffs"), /Service is not available/);
    assert.throws(() => host.get("standards"), /Service is not available/);
    assert.throws(() => host.get("standard-gaps"), /Service is not available/);
    assert.throws(() => host.get("agent-runs"), /Service is not available/);
    assert.throws(() => host.get("standard-usage"), /Service is not available/);
    await host.dispose();
  });

  it("clears all context data for an organization and stays empty after restart", async () => {
    const root = await createRoot();
    const path = join(root, "authority.db");
    const artifactValue = artifact();
    const snapshotValue = snapshot();
    const bundleValue = bundle(snapshotValue);
    const checkpoint = {
      org_id: "example-org",
      projector_id: "projector-1",
      algorithm_version: "v1",
      generation: "generation-1",
      watermark: "event-1",
      sequence: 1,
      updated_at: "2026-08-30T00:01:00.000Z",
    };

    let store = new SqliteAuthorityStore(path);
    await store.putArtifact(artifactValue);
    await store.putSnapshot(snapshotValue);
    await store.putBundle(bundleValue);
    await store.putSnapshotIndex(snapshotIndex(snapshotValue));
    await store.putCheckpoint(checkpoint);
    const searchItemId = "search-answer-work-item";
    const now = "2026-08-30T00:01:00.000Z";
    const recipe = {
      id: "search-answer-recipe", org_id: "example-org", name: "Search answer",
      match: { record_class: "utterance" }, trigger: { kind: "push" },
      executor_type: "session", executor_config: {}, include_context: false,
      can_write_back: false, enabled: true, created_at: now, updated_at: now,
    };
    await store.putRecipe(recipe);
    const savedRecipe = await store.getRecipe("example-org", recipe.id);
    const createdItem = await store.createWorkItem({
      item: {
        id: searchItemId, org_id: "example-org", recipe_id: recipe.id,
        thread_id: "system:search-answer:search-answer-work-item", unit_key: searchItemId,
        record_class: "utterance", thread_facet: "agent", status: "open",
        created_at: now, updated_at: now,
      },
      recipe: savedRecipe,
      expected_recipe: savedRecipe,
    });
    assert.equal(createdItem.outcome, "applied");
    await store.putSearchAnswer({
      id: "search-answer",
      org_id: "example-org",
      work_item_id: searchItemId,
      query: "Who was selected?",
      event_ids: ["event-1"],
      created_at: now,
      updated_at: now,
    });
    const before = await store.summarizeStore("example-org");
    assert.deepEqual({
      artifacts: before.context_artifacts,
      snapshots: before.context_snapshots,
      index: before.context_snapshot_index,
      bundles: before.context_bundles,
      checkpoints: before.context_checkpoints,
    }, { artifacts: 1, snapshots: 1, index: 1, bundles: 1, checkpoints: 1 });

    const result = await store.clearOperationalData(
      "example-org",
      "2026-08-30T01:00:00.000Z",
    );
    assert.deepEqual({
      artifacts: result.cleared.context_artifacts,
      snapshots: result.cleared.context_snapshots,
      index: result.cleared.context_snapshot_index,
      bundles: result.cleared.context_bundles,
      checkpoints: result.cleared.context_checkpoints,
    }, { artifacts: 1, snapshots: 1, index: 1, bundles: 1, checkpoints: 1 });
    store.close();

    store = new SqliteAuthorityStore(path);
    const after = await store.summarizeStore("example-org");
    assert.deepEqual({
      artifacts: after.context_artifacts,
      snapshots: after.context_snapshots,
      index: after.context_snapshot_index,
      bundles: after.context_bundles,
      checkpoints: after.context_checkpoints,
    }, { artifacts: 0, snapshots: 0, index: 0, bundles: 0, checkpoints: 0 });
    assert.equal(await store.getArtifact("example-org", artifactValue.id), null);
    assert.equal(await store.getSnapshot("example-org", snapshotValue.id), null);
    assert.equal(await store.getBundle({
      org_id: "example-org",
      snapshot_id: snapshotValue.id,
      principal: bundleValue.principal,
      consumer_id: bundleValue.consumer_id,
    }), null);
    assert.equal(await store.getSearchAnswer("example-org", "search-answer"), null);
    assert.equal(await store.getCheckpoint(
      "example-org",
      checkpoint.projector_id,
      checkpoint.generation,
    ), null);
    store.close();
  });
});
