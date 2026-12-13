const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { afterEach, describe, it } = require("node:test");
const Database = require("better-sqlite3");
const { SqliteAuthorityStore } = require("../dist/sqlite");

const roots = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("thread window", () => {
  it("reads neighbors around one message and advances the revision without the face", async () => {
    const root = await mkdtemp(join(tmpdir(), "regenic-thread-window-"));
    roots.push(root);
    const path = join(root, "authority.db");
    const store = new SqliteAuthorityStore(path);
    const db = new Database(path);
    const orgId = "local-owner";
    const threadId = "thread-window";
    const ids = ["m1", "m2", "m3", "m4", "m5"];
    try {
      for (const [index, id] of ids.entries()) {
        const occurredAt = `2026-08-0${index + 1}T00:00:00.000Z`;
        await store.commitIngest({
          appends: [{
            id,
            org_id: orgId,
            source: "synthetic",
            external_id: id,
            thread_id: threadId,
            content_hash: "a".repeat(64),
            content_media_type: "text/plain",
            content_byte_size: 1,
            occurred_at: occurredAt,
            expected_head_id: null,
            attrs: index === 4 ? { parent_external_id: "m1" } : undefined,
          }],
          dispositions: [{
            event_id: id,
            org_id: orgId,
            disposition: "outside_current_work",
            layer: "L1_event",
            reason_codes: [],
            score: 1,
            decided_at: occurredAt,
          }],
        });
      }
      const around = await store.readThreadWindow(orgId, threadId, {
        ranges: [
          {
            direction: "before",
            boundary: { occurred_at: "2026-08-03T00:00:00.000Z", event_id: "m3" },
            limit: 2,
          },
          {
            direction: "after",
            boundary: { occurred_at: "2026-08-03T00:00:00.000Z", event_id: "m3" },
            limit: 2,
          },
        ],
        event_ids: ["m3"],
        identities: [{ source: "synthetic", external_id: "m1" }],
        probes: [
          { kind: "before", boundary: { occurred_at: "2026-08-01T00:00:00.000Z", event_id: "m1" } },
          { kind: "after", boundary: { occurred_at: "2026-08-05T00:00:00.000Z", event_id: "m5" } },
          {
            kind: "between",
            boundary: { occurred_at: "2026-08-01T00:00:00.000Z", event_id: "m1" },
            until: { occurred_at: "2026-08-05T00:00:00.000Z", event_id: "m5" },
          },
        ],
      });
      assert.equal(around.read_epoch, "thread:5");
      assert.deepEqual(around.ranges[0].map((event) => event.id), ["m1", "m2"]);
      assert.deepEqual(around.ranges[1].map((event) => event.id), ["m4", "m5"]);
      const lookahead = await store.readThreadWindow(orgId, threadId, {
        ranges: [{
          direction: "before",
          boundary: { occurred_at: "2026-08-03T00:00:00.000Z", event_id: "m3" },
          limit: 1,
        }],
      });
      assert.deepEqual(lookahead.ranges[0].map((event) => event.id), ["m1", "m2"]);
      assert.deepEqual(around.events.map((event) => event.id), ["m3", "m1"]);
      assert.deepEqual(around.probes, [false, false, true]);
      assert.equal(around.ranges[0].length, 2);
      assert.equal(around.ranges[1].length, 2);

      const faceBefore = db.prepare(
        `SELECT face_event_id FROM thread_heads WHERE org_id = ? AND thread_id = ?`,
      ).get(orgId, threadId);
      const installationId = `install-${randomUUID()}`;
      const now = "2026-08-06T00:00:00.000Z";
      await store.createInstallation({
        id: installationId,
        org_id: orgId,
        connector_type: "fake-poll",
        status: "enabled",
        config: {},
        created_at: now,
      });
      const lease = await store.acquireLease({
        installation_id: installationId,
        stream_key: "personal",
        lease_owner: "worker",
        now,
        lease_duration_ms: 30_000,
      });
      const attempt = {
        id: `attempt-${randomUUID()}`,
        org_id: orgId,
        connector_installation_id: installationId,
        stream_key: "personal",
        delivery_id: "page",
        started_at: now,
      };
      await store.commitSyncPage({
        attempt,
        settle: {
          attempt_id: attempt.id,
          installation_id: installationId,
          stream_key: "personal",
          lease_owner: "worker",
          claim_token: lease.claim_token,
          finished_at: now,
          accepted_count: 1,
          duplicate_count: 0,
          quarantined_count: 0,
          retryable_failure_count: 0,
          next_cursor: "next",
          quarantines: [],
        },
        refresh_thread_faces: false,
        ingest: {
          appends: [{
            id: "older",
            org_id: orgId,
            source: "synthetic",
            external_id: "older",
            thread_id: threadId,
            content_hash: "b".repeat(64),
            content_media_type: "text/plain",
            content_byte_size: 1,
            occurred_at: "2026-07-01T00:00:00.000Z",
            expected_head_id: null,
          }],
          dispositions: [{
            event_id: "older",
            org_id: orgId,
            disposition: "outside_current_work",
            layer: "L1_event",
            reason_codes: [],
            score: 1,
            decided_at: "2026-07-01T00:00:00.000Z",
          }],
        },
      });
      const faceAfter = db.prepare(
        `SELECT face_event_id FROM thread_heads WHERE org_id = ? AND thread_id = ?`,
      ).get(orgId, threadId);
      assert.equal(faceAfter.face_event_id, faceBefore.face_event_id);
      const epoch = await store.readThreadWindow(orgId, threadId, {});
      assert.equal(epoch.read_epoch, "thread:6");
    } finally {
      db.close();
      store.close();
    }
  });
});
