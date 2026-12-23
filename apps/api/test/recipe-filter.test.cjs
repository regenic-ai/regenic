const assert = require("node:assert/strict");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { describe, it } = require("node:test");
const { SqliteAuthorityStore } = require("@regenic/authority-store/sqlite");
const { FsBlobStore } = require("@regenic/blob-store");
const { INGEST_SCHEMA_VERSION, IngestionService, WORK_UNATTENDED_RULES, channelRecord } = require("@regenic/domain");
const { normalizeRecipe } = require("../dist/personal-work-recipe");
const { PersonalWorkDispatch } = require("../dist/personal-work-dispatch");
const { PersonalWorkService } = require("../dist/personal-work.service");
const { PersonalConnectorError } = require("../dist/personal-errors");

const ORG = "local-owner";

async function dispatchRound(f) {
  await f.dispatch.dispatchPullRecipes();
  await f.dispatch.fillOpenSlots();
  await f.service.pauseForMaintenance();
  f.service.resumeAfterMaintenance();
}

async function fixture(t, options = {}) {
  const writeBack = options.writeBack;
  const recipeOptions = { ...options };
  delete recipeOptions.writeBack;
  const root = await mkdtemp(join(tmpdir(), "regenic-recipe-filter-"));
  const authority = new SqliteAuthorityStore(join(root, "authority.db"));
  const blobs = new FsBlobStore(join(root, "blobs"));
  t.after(async () => {
    authority.close();
    await rm(root, { recursive: true, force: true });
  });
  const now = new Date().toISOString();
  const recipe = normalizeRecipe({
    id: "filtered", name: "Filtered rule",
    match: { thread_id: "test-chat:room", text_contains: "approve", text_excludes: "draft" },
    executor_type: "test", include_context: false, can_write_back: false,
    ...recipeOptions,
  }, ORG, now);
  if (recipe.trigger.kind === "pull") {
    // Saving a pull schedules the next occurrence after now. These tests
    // observe a pull that is already due, so the fixture arms that cursor.
    recipe.next_run_at = now;
  }
  await authority.putRecipe(recipe);
  let starts = 0;
  let lastTaskInstruction;
  let lastEvidence = "";
  let lastAttributeChange;
  const executor = {
    executor_type: "test",
    capabilities: () => ({}),
    async start(input) {
      starts++;
      lastTaskInstruction = input.task_instruction;
      lastEvidence = input.evidence_text ?? "";
      lastAttributeChange = input.attribute_change;
      return { status: "running", external_run_id: `execution-${starts}` };
    },
  };
  const runtime = {
    isReady: () => true,
    orgId: () => ORG,
    requireHost: () => ({ get: (name) => ({
      authority, blobs, executors: { get: () => executor },
    })[name] }),
  };
  const dispatch = new PersonalWorkDispatch(runtime, {
    contextFor: () => ({ org_id: ORG }),
    evidenceText: async () => "formatted evidence",
    threadContextLines: async () => ({ lines: [], overflow: false }),
    freezeWriteBackTarget: async (threadId) => {
      if (writeBack?.freeze) {
        return writeBack.freeze(threadId);
      }
      throw new Error("write-back was not expected");
    },
  }, {
    applyHandle: async () => {},
    allowsWriteBack: () => writeBack?.allows === true,
  }, { attach() {} });
  let sequence = 0;
  const ingest = async (text, options = {}) => {
    sequence++;
    const scopeId = options.scopeId ?? "room";
    const result = await new IngestionService(blobs, authority).ingest({
      schema_version: INGEST_SCHEMA_VERSION,
      connector_id: "fixture", org_id: ORG, delivery_id: `delivery-${sequence}`,
      received_at: now,
      records: [channelRecord({
        channel: "test-chat",
        kind: options.kind ?? "user",
        direction: options.direction ?? "inbound",
        external_id: `${scopeId}:message-${sequence}`, scope_id: scopeId,
        ...(options.unit_kind ? { unit_kind: options.unit_kind } : {}),
        ...(options.scopeName ? { scope_name: options.scopeName } : {}),
        ...(options.conversationAttributes !== undefined
          ? { conversation_attributes: options.conversationAttributes }
          : {}),
        occurred_at: new Date(Date.parse(now) + sequence * 1000).toISOString(),
        actor_id: "person", type: options.type ?? "task", text,
      })],
    });
    return result.records[0].event_id;
  };
  const service = new PersonalWorkService(
    runtime, {}, { ensureMounted: async () => {} }, { touchInboxDigest() {} }, {}, {},
  );
  service.dispatch = dispatch;
  return {
    executor,
    authority,
    recipe,
    dispatch,
    service,
    ingest,
    starts: () => starts,
    taskInstruction: () => lastTaskInstruction,
    evidence: () => lastEvidence,
    attributeChange: () => lastAttributeChange,
    now,
  };
}

describe("recipe text filters", () => {
  it("defaults new rules to visible results and does not invent hiding when the field is missing", () => {
    const created = normalizeRecipe({
      name: "Keep visible", executor_type: "test",
      match: { thread_id: "test-chat:room" },
    }, ORG, "now");
    assert.equal(created.hide_on_success, false);
    assert.equal(created.unattended, true);
    assert.equal(normalizeRecipe({ unattended: false }, ORG, "later", created).unattended, false);
    const legacyUnattended = { ...created };
    delete legacyUnattended.unattended;
    assert.equal(normalizeRecipe({ name: "Keep unattended" }, ORG, "later", legacyUnattended).unattended, true);
    assert.equal(normalizeRecipe({ name: "Renamed" }, ORG, "later", created).hide_on_success, false);
    assert.equal(normalizeRecipe({ hide_on_success: true }, ORG, "later", created).hide_on_success, true);

    const legacy = { ...created };
    delete legacy.hide_on_success;
    assert.equal(normalizeRecipe({ name: "Legacy edit" }, ORG, "later", legacy).hide_on_success, false);
    assert.throws(() => normalizeRecipe({
      name: "Invalid", executor_type: "test",
      match: { thread_id: "test-chat:room" },
      hide_on_success: "yes",
    }, ORG, "now"), (error) => error.code === "invalid_config");
    assert.throws(() => normalizeRecipe({
      name: "Invalid unattended", executor_type: "test",
      match: { thread_id: "test-chat:room" },
      unattended: "yes",
    }, ORG, "now"), (error) => error.code === "invalid_config");
  });

  it("schedules a pull after now, and keeps an owed run only while the rule stays on", () => {
    const now = "2026-08-27T10:00:00.000Z";
    const later = "2026-08-27T10:05:00.000Z";
    const created = normalizeRecipe({
      name: "Digest",
      executor_type: "test",
      match: { thread_id: "test-chat:room" },
      trigger: { kind: "pull", interval_ms: 60 * 60 * 1000 },
      enabled: false,
    }, ORG, now);
    assert.equal(created.next_run_at, "2026-08-27T11:00:00.000Z");
    assert.equal(
      normalizeRecipe({ enabled: true }, ORG, later, created).next_run_at,
      "2026-08-27T11:00:00.000Z",
    );

    const stale = { ...created, next_run_at: "2026-08-27T09:00:00.000Z" };
    const resumed = normalizeRecipe({ enabled: true }, ORG, later, stale);
    assert.equal(resumed.next_run_at, "2026-08-27T11:05:00.000Z");

    const owed = { ...resumed, next_run_at: "2026-08-27T10:00:00.000Z" };
    assert.equal(
      normalizeRecipe({ name: "Renamed" }, ORG, later, owed).next_run_at,
      "2026-08-27T10:00:00.000Z",
    );
    assert.equal(
      normalizeRecipe({
        trigger: { kind: "pull", interval_ms: 15 * 60 * 1000 },
      }, ORG, later, owed).next_run_at,
      "2026-08-27T10:20:00.000Z",
    );
  });

  it("validates filters, preserves exact strings and allows clearing them", () => {
    const input = {
      name: "Filter", executor_type: "test",
      match: { record_class: "task", text_contains: " approve ", text_excludes: "draft" },
    };
    const saved = normalizeRecipe(input, ORG, "now");
    assert.deepEqual(saved.match, input.match);
    assert.deepEqual(normalizeRecipe({ name: "Renamed" }, ORG, "later", saved).match, input.match);
    assert.deepEqual(normalizeRecipe({ match: { record_class: "task" } }, ORG, "later", saved).match,
      { record_class: "task" });
    const titled = {
      ...input,
      match: { ...input.match, title_contains: " 周报 ", title_excludes: "草稿", thread_facet: "ticket" },
    };
    assert.deepEqual(normalizeRecipe(titled, ORG, "now").match, input.match);
    const app = {
      name: "App", executor_type: "test",
      match: {
        source: "feishu", record_class: "task", thread_facet: "ticket",
        unit_kind: "feishu.approval", title_contains: " 周报 ", title_excludes: "草稿",
      },
    };
    assert.deepEqual(normalizeRecipe(app, ORG, "now").match, {
      source: "feishu", unit_kind: "feishu.approval",
      title_contains: " 周报 ", title_excludes: "草稿",
    });
    const chat = {
      name: "Chat", executor_type: "test",
      match: {
        thread_id: "feishu:oc", source: "feishu", record_class: "task",
        unit_kind: "feishu.approval", thread_facet: "ticket", text_contains: "approve",
      },
    };
    assert.deepEqual(normalizeRecipe(chat, ORG, "now").match, {
      thread_id: "feishu:oc", text_contains: "approve",
    });
    for (const key of ["text_contains", "text_excludes", "title_contains", "title_excludes"]) {
      for (const value of [null, 42, true, [], {}, "", "   "]) {
        assert.throws(() => normalizeRecipe({
          ...input, match: { record_class: "task", [key]: value },
        }, ORG, "now"), (error) => error.code === "invalid_config");
      }
    }
    assert.throws(() => normalizeRecipe({
      ...input, match: { text_contains: "approve" },
    }, ORG, "now"), (error) => error.code === "invalid_config");
  });

  it("round-trips both filters in the authority store", async (t) => {
    const f = await fixture(t);
    assert.deepEqual((await f.authority.getRecipe(ORG, f.recipe.id)).match, f.recipe.match);
    assert.deepEqual((await f.authority.listRecipes(ORG))[0].match, f.recipe.match);
  });

  it("starts only matching push events while still ingesting rejected tasks", async (t) => {
    const f = await fixture(t);
    await f.ingest("please APPROVE this DRAFT");
    await f.dispatch.fillOpenSlots();
    assert.equal(f.starts(), 0);
    assert.equal((await f.authority.listWorkItems(ORG)).length, 1);
    await f.ingest("please APPROVE this release");
    await f.dispatch.fillOpenSlots();
    assert.equal(f.starts(), 1);
    const runs = await f.authority.listWorkRuns(ORG);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].recipe_id, f.recipe.id);
  });

  it("does not start an existing work item after its trigger leaves current work", async (t) => {
    const f = await fixture(t);
    const eventId = await f.ingest("please approve this release");
    const event = await f.authority.getEvent(ORG, eventId);
    const observed = await f.authority.getWorkItemByUnitKey(ORG, event.thread_id, event.id);
    assert.ok(observed);
    const decision = await f.authority.getDisposition(event.id);
    assert.ok(decision);
    const decidedAt = new Date(Date.parse(event.ingested_at) + 1).toISOString();
    const updatedDecision = {
      ...decision,
      disposition: "outside_current_work",
      reason_codes: ["manual_triage"],
      score: 0,
      decided_at: decidedAt,
    };
    const transition = await f.authority.transitionDisposition({
      expected: decision,
      decision: updatedDecision,
      command: {
        org_id: ORG,
        event_id: event.id,
        action: "triage",
        disposition: updatedDecision.disposition,
        command_id: "recipe-filter-triage",
        issued_at: decidedAt,
      },
    });
    assert.equal(transition.outcome, "applied");

    await f.dispatch.fillOpenSlots();

    assert.equal(f.starts(), 0);
    assert.deepEqual(
      await f.authority.getWorkItem(ORG, observed.id),
      observed,
    );
  });

  it("does not bypass changed filters through fill-open-slots or manual starts", async (t) => {
    const f = await fixture(t);
    const eventId = await f.ingest("please approve this draft");
    const item = await f.authority.getWorkItemByUnitKey(ORG, "test-chat:room", eventId);
    assert.ok(item);
    await f.dispatch.fillOpenSlots();
    assert.equal(f.starts(), 0);
    await assert.rejects(f.dispatch.startItem(item, f.recipe, "approve", "manual"),
      (error) => error.code === "invalid_config");
    assert.equal(f.starts(), 0);
    assert.equal((await f.authority.listWorkRuns(ORG)).length, 0);
  });

  it("does not retroactively bind a rule to work observed before the rule existed", async (t) => {
    const f = await fixture(t);
    await f.authority.deleteRecipe(ORG, f.recipe.id);
    await f.ingest("approve release");
    await f.dispatch.fillOpenSlots();
    const before = (await f.authority.listWorkItems(ORG))[0];
    assert.equal(before.recipe_id, undefined);
    assert.equal(f.starts(), 0);
    await f.authority.putRecipe(f.recipe);
    await f.dispatch.fillOpenSlots();
    assert.equal(f.starts(), 0);
    const saved = await f.authority.getWorkItem(ORG, before.id);
    assert.deepEqual(saved, before);
  });

  it("does not bind a matching filtered rule before its start has capacity", async (t) => {
    const f = await fixture(t, { max_concurrent: 1 });
    await f.authority.deleteRecipe(ORG, f.recipe.id);
    await f.ingest("approve release");
    await f.dispatch.fillOpenSlots();
    const before = (await f.authority.listWorkItems(ORG))[0];
    await f.authority.putRecipe(f.recipe);
    const occupiedItem = {
      id: "occupied",
      org_id: ORG,
      thread_id: "test-chat:occupied",
      unit_key: "occupied",
      record_class: "task",
      thread_facet: "ticket",
      recipe_id: f.recipe.id,
      status: "open",
      created_at: f.now,
      updated_at: f.now,
    };
    const created = await f.authority.createWorkItem({
      item: occupiedItem,
      recipe: f.recipe,
      expected_recipe: f.recipe,
    });
    assert.equal(created.outcome, "applied");
    assert.equal(await f.authority.claimWorkRunStart({
      run: {
        id: "occupied-run",
        org_id: ORG,
        work_item_id: occupiedItem.id,
        recipe_id: f.recipe.id,
        executor_type: f.recipe.executor_type,
        status: "running",
        start_state: "pending",
        created_at: f.now,
        updated_at: f.now,
      },
      expected_item: created.item,
      expected_recipe: f.recipe,
      max_concurrent: 1,
    }), true);
    await f.dispatch.fillOpenSlots();
    assert.equal(f.starts(), 0);
    assert.deepEqual(await f.authority.getWorkItem(ORG, before.id), before);
  });

  it("does not bind or revive a filtered sample ignored during automatic reservation", async (t) => {
    const f = await fixture(t);
    await f.authority.deleteRecipe(ORG, f.recipe.id);
    await f.ingest("approve release");
    await f.dispatch.fillOpenSlots();
    const before = (await f.authority.listWorkItems(ORG))[0];
    await f.authority.putRecipe(f.recipe);
    await f.dispatch.fillOpenSlots();
    assert.equal(f.starts(), 0);
    assert.deepEqual(await f.authority.getWorkItem(ORG, before.id), before);
    assert.equal((await f.authority.listWorkRuns(ORG)).length, 0);
  });

  it("ignores a rejected follow-up while a matching run is active", async (t) => {
    const f = await fixture(t);
    const acceptedId = await f.ingest("approve release");
    await f.dispatch.fillOpenSlots();
    assert.equal(f.starts(), 1);
    await f.ingest("approve draft");
    await f.dispatch.fillOpenSlots();
    const running = (await f.authority.listWorkItems(ORG)).find((item) => item.status === "running");
    assert.equal(running.head_event_id, acceptedId);
    assert.equal(f.starts(), 1);
  });

  it("does not use a newer matching message to start a rejected older work unit", async (t) => {
    const f = await fixture(t);
    const eventId = await f.ingest("approve draft");
    await f.ingest("approve release");
    const item = await f.authority.getWorkItemByUnitKey(ORG, "test-chat:room", eventId);
    assert.ok(item);
    await f.dispatch.startItem(item, f.recipe);
    assert.equal(f.starts(), 0);
  });

  it("rejects a nonmatching try and anchors a matching try to the latest message", async (t) => {
    const f = await fixture(t);
    const rejectedId = await f.ingest("approve draft");
    const old = await f.authority.getWorkItemByUnitKey(ORG, "test-chat:room", rejectedId);
    assert.ok(old);
    await assert.rejects(f.service.tryRecipe(f.recipe.id, {}),
      (error) => error.code === "invalid_config");
    assert.equal((await f.authority.getWorkItem(ORG, old.id)).status, "open");
    const latestId = await f.ingest("approve release");
    const result = await f.service.tryRecipe(f.recipe.id, {});
    assert.notEqual(result.work_item.id, old.id);
    assert.equal(result.work_item.head_event_id, latestId);
    assert.equal(result.work_item.recipe_id, f.recipe.id);
  });

  it("starts scheduled work regardless of stored text conditions and advances the schedule", async (t) => {
    const f = await fixture(t, { trigger: { kind: "pull", interval_ms: 60_000 } });
    await f.ingest("approve draft");
    await dispatchRound(f);
    assert.equal(f.starts(), 1);
    const items = await f.authority.listWorkItems(ORG);
    assert.equal(items.length, 2);
    assert.equal(items.filter((item) => item.recipe_id === f.recipe.id).length, 1);
    assert.ok((await f.authority.getRecipe(ORG, f.recipe.id)).next_run_at > f.now);
    assert.deepEqual((await f.authority.getRecipe(ORG, f.recipe.id)).match, f.recipe.match);
  });

  it("does not start or advance a scheduled occurrence when atomic creation conflicts", async (t) => {
    const f = await fixture(t, { trigger: { kind: "pull", interval_ms: 60_000 } });
    const before = await f.authority.getRecipe(ORG, f.recipe.id);
    const create = t.mock.method(f.authority, "createWorkItem", async () => ({
      outcome: "conflict", reason: "stale_recipe",
    }));
    await dispatchRound(f);
    assert.equal(create.mock.callCount(), 1);
    assert.equal(create.mock.calls[0].arguments[0].expected_recipe.id, f.recipe.id);
    assert.equal(f.starts(), 0);
    assert.deepEqual(await f.authority.listWorkItems(ORG), []);
    assert.deepEqual(await f.authority.getRecipe(ORG, f.recipe.id), before);
  });

  it("resumes a queued scheduled occurrence when the latest message stops matching", async (t) => {
    const f = await fixture(t, { trigger: { kind: "pull", interval_ms: 60_000 } });
    await f.ingest("approve release");
    const queued = t.mock.method(f.dispatch, "startItem", async () => undefined);
    await dispatchRound(f);
    assert.equal(f.starts(), 0);
    const item = (await f.authority.listWorkItems(ORG)).find((candidate) =>
      candidate.recipe_id === f.recipe.id);
    assert.ok(item);
    assert.equal(item.status, "open");
    assert.equal(item.head_event_id, undefined);
    queued.mock.restore();
    await f.ingest("approve draft");
    // The active occurrence prevents opening a second one; the queue must still drain.
    await dispatchRound(f);
    await f.dispatch.fillOpenSlots();
    assert.equal(f.starts(), 1);
    assert.equal((await f.authority.getWorkItem(ORG, item.id)).status, "running");
    assert.equal((await f.authority.listWorkItems(ORG)).length, 3);
    await f.dispatch.fillOpenSlots();
    assert.equal(f.starts(), 1);
  });

  it("advances the clock before starts and keeps dispatching push work during slow pulls", async (t) => {
    const f = await fixture(t, {
      match: { record_class: "task", source: "test-chat" },
      trigger: { kind: "pull", interval_ms: 60_000 },
    });
    for (let i = 0; i < 7; i++) await f.ingest("scheduled", { scopeId: `room-${i}` });
    const gate = Promise.withResolvers();
    const entered = Promise.withResolvers();
    const attempts = [];
    const start = f.executor.start.bind(f.executor);
    f.executor.start = async (input) => {
      if (input.recipe.id === f.recipe.id) {
        attempts.push(input.work_item.id);
        if (attempts.length === 2) entered.resolve();
        await gate.promise;
      }
      return start(input);
    };
    try {
      await f.service.tickDispatch();
      assert.ok((await f.authority.getRecipe(ORG, f.recipe.id)).next_run_at > f.now);
      const queued = (await f.authority.listWorkItems(ORG)).filter((i) => i.recipe_id === f.recipe.id);
      assert.equal(queued.length, 7);
      assert.ok(queued.every((i) => i.status === "open"));
      await f.service.tickDispatch();
      await entered.promise;
      await f.authority.putRecipe(normalizeRecipe({
        id: "push", name: "Push", executor_type: "test",
        match: { thread_id: "test-chat:urgent" },
        include_context: false, can_write_back: false,
      }, ORG, f.now));
      await f.ingest("urgent", { scopeId: "urgent" });
      await f.service.tickDispatch();
      assert.equal(f.starts(), 1);
      assert.equal(attempts.length, 2);
      await assert.rejects(f.service.pauseForMaintenance(-1), { code: "disabled" });
    } finally {
      gate.resolve();
      await f.service.pauseForMaintenance();
      f.service.resumeAfterMaintenance();
    }
    for (let tick = 0; tick < 3; tick++) await dispatchRound(f);
    assert.equal(attempts.length, 7);
    assert.equal(new Set(attempts).size, 7);
  });

  it("bounds pending pull starts across rules and releases slots after preflight errors", async (t) => {
    const f = await fixture(t, { trigger: { kind: "pull", interval_ms: 60_000 } });
    for (let i = 1; i < 6; i++) {
      await f.authority.putRecipe({
        ...f.recipe, id: `scheduled-${i}`, match: { thread_id: `test-chat:room-${i}` },
      });
    }
    await f.dispatch.dispatchPullRecipes();
    const gate = Promise.withResolvers();
    const seen = new Set();
    t.mock.method(f.dispatch, "startItem", async (item) => {
      seen.add(item.id);
      await gate.promise;
      throw new Error("test preflight failure");
    });
    const errors = t.mock.method(console, "error", () => {});
    try {
      await f.dispatch.fillOpenSlots();
      await f.dispatch.fillOpenSlots();
    } finally {
      gate.resolve();
      await f.service.pauseForMaintenance();
      f.service.resumeAfterMaintenance();
    }
    assert.equal(errors.mock.callCount(), 4);
    assert.equal(seen.size, 4);
    await dispatchRound(f);
    assert.equal(seen.size, 6);
  });

  it("fans a scheduled rule out across matching conversations and caps starts", async (t) => {
    const f = await fixture(t, {
      match: { record_class: "task", source: "test-chat" },
      trigger: { kind: "pull", interval_ms: 60_000 },
      max_concurrent: 1,
      can_write_back: false,
      include_context: false,
    });
    await f.ingest("review one", { scopeId: "room" });
    await f.ingest("review two", { scopeId: "other" });
    await dispatchRound(f);
    const opened = (await f.authority.listWorkItems(ORG)).filter(
      (item) => item.recipe_id === f.recipe.id,
    );
    assert.equal(opened.length, 2);
    assert.equal(f.starts(), 1);
    assert.ok((await f.authority.getRecipe(ORG, f.recipe.id)).next_run_at > f.now);
  });

  it("sweeps a task conversation after a later message", async (t) => {
    const f = await fixture(t, {
      match: { record_class: "task", source: "test-chat" },
      trigger: { kind: "pull", interval_ms: 60_000 },
      can_write_back: false,
      include_context: false,
    });
    await f.ingest("review the task", { scopeId: "room" });
    await f.ingest("following up", { scopeId: "room", type: "message" });
    await dispatchRound(f);
    const opened = (await f.authority.listWorkItems(ORG)).filter(
      (item) => item.recipe_id === f.recipe.id,
    );
    assert.equal(opened.length, 1);
    assert.equal(opened[0].record_class, "task");
    assert.equal(f.starts(), 1);
  });

  it("continues a sweep when one conversation cannot take a reply", async (t) => {
    const f = await fixture(t, {
      match: { record_class: "task", source: "test-chat" },
      trigger: { kind: "pull", interval_ms: 60_000 },
      can_write_back: true,
      include_context: false,
      writeBack: {
        allows: true,
        freeze: async (threadId) => {
          if (threadId.endsWith(":quiet")) {
            throw new PersonalConnectorError(
              "no_sender",
              "Write-back destination is unavailable",
              409,
            );
          }
          return { installation_id: "inst", source: "test-chat", target: "room" };
        },
      },
    });
    await f.ingest("review one", { scopeId: "quiet" });
    await f.ingest("review two", { scopeId: "room" });
    await dispatchRound(f);
    const opened = (await f.authority.listWorkItems(ORG)).filter(
      (item) => item.recipe_id === f.recipe.id,
    );
    assert.equal(opened.length, 1);
    assert.equal(opened[0].thread_id.endsWith(":room"), true);
    assert.equal(opened[0].status, "running");
    assert.equal(f.starts(), 1);
    const scheduled = await f.authority.getRecipe(ORG, f.recipe.id);
    assert.ok(scheduled.next_run_at > f.now);
    await f.authority.putRecipe({
      ...scheduled,
      next_run_at: new Date(Date.parse(f.now) - 1000).toISOString(),
      updated_at: new Date().toISOString(),
    });
    await dispatchRound(f);
    const again = (await f.authority.listWorkItems(ORG)).filter(
      (item) => item.recipe_id === f.recipe.id,
    );
    assert.equal(again.length, 1);
    assert.equal(f.starts(), 1);
  });

  it("waits out a failed start before opening the next scheduled beat", async (t) => {
    const f = await fixture(t, {
      match: { thread_id: "test-chat:room" },
      trigger: { kind: "pull", interval_ms: 60_000 },
      can_write_back: false,
    });
    await dispatchRound(f);
    assert.equal(f.starts(), 1);
    let [item] = (await f.authority.listWorkItems(ORG)).filter(
      (row) => row.recipe_id === f.recipe.id,
    );
    const run = await f.authority.getActiveWorkRun(ORG, item.id);
    const failed = await f.authority.commitWorkObservation({
      expected_item: item,
      expected_run: run,
      handle: {
        external_run_id: run.external_run_id,
        status: "failed",
        result: { summary: "Failed run" },
      },
      can_write_back: false,
      trigger_kind: "pull",
      now: new Date().toISOString(),
    });
    assert.equal(failed.outcome, "applied");
    const scheduled = await f.authority.getRecipe(ORG, f.recipe.id);
    await f.authority.putRecipe({
      ...scheduled,
      next_run_at: new Date(Date.parse(f.now) - 1000).toISOString(),
      updated_at: new Date().toISOString(),
    });
    await dispatchRound(f);
    const held = (await f.authority.listWorkItems(ORG)).filter(
      (row) => row.recipe_id === f.recipe.id,
    );
    assert.equal(held.length, 1);
    assert.equal(f.starts(), 1);
    assert.ok((await f.authority.getRecipe(ORG, f.recipe.id)).next_run_at > f.now);

    item = await f.authority.getWorkItem(ORG, item.id);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const now = new Date().toISOString();
      const recorded = await f.authority.recordWorkRunStartFailure({
        expected_item: item,
        run: {
          id: `preflight-${attempt}`,
          org_id: ORG,
          work_item_id: item.id,
          recipe_id: f.recipe.id,
          executor_type: f.recipe.executor_type,
          status: "failed",
          result: { summary: "Unknown executor" },
          write_back_required: false,
          trigger_kind: "pull",
          created_at: now,
          updated_at: now,
        },
        mode: "automatic",
      });
      assert.equal(recorded.outcome, "applied");
      item = recorded.item;
    }
    const due = await f.authority.getRecipe(ORG, f.recipe.id);
    await f.authority.putRecipe({
      ...due,
      next_run_at: new Date(Date.parse(f.now) - 1000).toISOString(),
      updated_at: new Date().toISOString(),
    });
    await dispatchRound(f);
    const opened = (await f.authority.listWorkItems(ORG)).filter(
      (row) => row.recipe_id === f.recipe.id,
    );
    assert.equal(opened.length, 2);
    assert.equal(f.starts(), 2);
  });

  it("queues a syncing conversation without holding the rest of the schedule", async (t) => {
    const f = await fixture(t, {
      match: { record_class: "task", source: "test-chat" },
      trigger: { kind: "pull", interval_ms: 60_000 },
      can_write_back: false,
      include_context: false,
    });
    const { clearOrgSyncPhaseIndex } = require("../dist/personal-sync-phase");
    clearOrgSyncPhaseIndex();
    t.after(() => clearOrgSyncPhaseIndex());
    const listInstallations = f.authority.listInstallations.bind(f.authority);
    const getSyncCatalog = f.authority.getSyncCatalog.bind(f.authority);
    const listSyncPhaseHeads = f.authority.listSyncPhaseHeads.bind(f.authority);
    f.authority.listInstallations = async () => [{ id: "inst", status: "enabled" }];
    f.authority.getSyncCatalog = async () => ({
      members: [{
        installation_id: "inst",
        stream_key: "lagging",
        thread_id: "test-chat:lagging",
        generation: 1,
        discovered_at: f.now,
        last_seen_at: f.now,
      }],
    });
    f.authority.listSyncPhaseHeads = async () => [{
      stream_key: "lagging",
      phase: "history",
    }];
    await f.ingest("review one", { scopeId: "lagging" });
    await f.ingest("review two", { scopeId: "room" });
    await dispatchRound(f);
    const opened = (await f.authority.listWorkItems(ORG)).filter(
      (item) => item.recipe_id === f.recipe.id,
    );
    const lagging = opened.find((item) => item.thread_id.endsWith(":lagging"));
    const room = opened.find((item) => item.thread_id.endsWith(":room"));
    assert.equal(opened.length, 2);
    assert.equal(lagging.status, "open");
    assert.equal(room.status, "running");
    assert.equal(f.starts(), 1);
    assert.ok((await f.authority.getRecipe(ORG, f.recipe.id)).next_run_at > f.now);
    f.authority.listInstallations = listInstallations;
    f.authority.getSyncCatalog = getSyncCatalog;
    f.authority.listSyncPhaseHeads = listSyncPhaseHeads;
    clearOrgSyncPhaseIndex();
    await f.dispatch.fillOpenSlots();
    await f.service.pauseForMaintenance();
    f.service.resumeAfterMaintenance();
    assert.equal(f.starts(), 2);
    assert.equal((await f.authority.getWorkItem(ORG, lagging.id)).status, "running");
  });

  it("sweeps a named order after its messages leave current work", async (t) => {
    const f = await fixture(t, {
      match: { source: "test-chat", title_contains: "交付订单" },
      trigger: { kind: "pull", interval_ms: 60_000 },
      can_write_back: false,
      include_context: false,
    });
    const eventId = await f.ingest("跟进这张订单", {
      scopeId: "order",
      type: "task",
      unit_kind: "crm.order",
    });
    const event = await f.authority.getEvent(ORG, eventId);
    await f.authority.rememberConversationNames(ORG, [{
      thread_id: event.thread_id,
      display_name: "交付订单-Tiara",
      kind: "conversation",
    }]);
    const decision = await f.authority.getDisposition(event.id);
    assert.ok(decision);
    const decidedAt = new Date().toISOString();
    const transition = await f.authority.transitionDisposition({
      expected: decision,
      decision: {
        ...decision,
        disposition: "outside_current_work",
        reason_codes: ["manual_triage"],
        score: 0,
        decided_at: decidedAt,
      },
      command: {
        org_id: ORG,
        event_id: event.id,
        action: "triage",
        disposition: "outside_current_work",
        command_id: "named-order-aside",
        issued_at: decidedAt,
      },
    });
    assert.equal(transition.outcome, "applied");
    const named = await f.authority.searchConversationDirectory(ORG, {
      thread_id: event.thread_id,
    });
    assert.equal(named[0].has_current_work, false);
    assert.equal(named[0].display_name, "交付订单-Tiara");
    await dispatchRound(f);
    const opened = (await f.authority.listWorkItems(ORG)).filter(
      (item) => item.recipe_id === f.recipe.id && item.thread_id === event.thread_id,
    );
    assert.equal(opened.length, 1);
    assert.ok(f.starts() >= 1);
  });

  it("sweeps an order again after the reply leaves current work", async (t) => {
    const f = await fixture(t, {
      match: { source: "test-chat", unit_kind: "crm.order" },
      trigger: { kind: "pull", interval_ms: 60_000 },
      can_write_back: false,
      include_context: false,
    });
    const inbound = await f.ingest("交付订单", {
      scopeId: "order",
      type: "task",
      unit_kind: "crm.order",
    });
    const outbound = await f.ingest("已回复", {
      scopeId: "order",
      type: "message",
      direction: "outbound",
    });
    for (const [eventId, commandId] of [[inbound, "sweep-inbound"], [outbound, "sweep-outbound"]]) {
      const event = await f.authority.getEvent(ORG, eventId);
      const decision = await f.authority.getDisposition(event.id);
      assert.ok(decision);
      const decidedAt = new Date().toISOString();
      const transition = await f.authority.transitionDisposition({
        expected: decision,
        decision: {
          ...decision,
          disposition: "outside_current_work",
          reason_codes: ["manual_triage"],
          score: 0,
          decided_at: decidedAt,
        },
        command: {
          org_id: ORG,
          event_id: event.id,
          action: "triage",
          disposition: "outside_current_work",
          command_id: commandId,
          issued_at: decidedAt,
        },
      });
      assert.equal(transition.outcome, "applied");
    }
    await dispatchRound(f);
    const opened = (await f.authority.listWorkItems(ORG)).filter(
      (item) => item.recipe_id === f.recipe.id && item.thread_id.endsWith(":order"),
    );
    assert.equal(opened.length, 1);
    assert.ok(f.starts() >= 1);
  });

  it("sweeps a finished order again after it is set aside", async (t) => {
    const f = await fixture(t, {
      match: { record_class: "task", source: "test-chat" },
      trigger: { kind: "pull", interval_ms: 60_000 },
      can_write_back: false,
      include_context: false,
    });
    await f.ingest("交付订单", { scopeId: "order" });
    const pullItems = async () => (await f.authority.listWorkItems(ORG)).filter(
      (item) => item.recipe_id === f.recipe.id,
    );
    const finish = async (item) => {
      const run = await f.authority.getActiveWorkRun(ORG, item.id);
      const observed = await f.authority.commitWorkObservation({
        expected_item: item,
        expected_run: run,
        handle: {
          external_run_id: run.external_run_id,
          status: "completed",
          result: { summary: "Done" },
        },
        can_write_back: false,
        trigger_kind: "pull",
        now: new Date().toISOString(),
      });
      assert.equal(observed.outcome, "applied");
    };
    const again = async (offsetMs = 1000) => {
      const scheduled = await f.authority.getRecipe(ORG, f.recipe.id);
      await f.authority.putRecipe({
        ...scheduled,
        next_run_at: new Date(Date.parse(f.now) - offsetMs).toISOString(),
        updated_at: new Date().toISOString(),
      });
      await dispatchRound(f);
    };
    await dispatchRound(f);
    let opened = await pullItems();
    assert.equal(opened.length, 1);
    await finish(opened[0]);
    await again();
    opened = await pullItems();
    assert.equal(opened.length, 2);
    await finish(opened.find((item) => item.status !== "done"));
    const intake = (await f.authority.listWorkItems(ORG)).find((item) =>
      item.thread_id.endsWith(":order") && item.recipe_id !== f.recipe.id);
    assert.ok(intake);
    const dismissed = await f.authority.dismissWorkItem({
      expected_item: intake,
      now: new Date().toISOString(),
    });
    assert.equal(dismissed.outcome, "applied");
    await again(2000);
    assert.equal((await pullItems()).length, 3);
  });

  it("still sweeps a task that was set aside", async (t) => {
    const f = await fixture(t, {
      match: { record_class: "task", source: "test-chat" },
      trigger: { kind: "pull", interval_ms: 60_000 },
      can_write_back: false,
      include_context: false,
    });
    await f.ingest("done already", { scopeId: "closed" });
    await f.ingest("still open", { scopeId: "open" });
    const closed = (await f.authority.listWorkItems(ORG)).find((item) =>
      item.thread_id.endsWith(":closed"));
    const dismissed = await f.authority.dismissWorkItem({
      expected_item: closed,
      now: f.now,
    });
    assert.equal(dismissed.outcome, "applied");
    await dispatchRound(f);
    const opened = (await f.authority.listWorkItems(ORG)).filter(
      (item) => item.recipe_id === f.recipe.id,
    );
    assert.equal(opened.length, 2);
    assert.equal(opened.some((item) => item.thread_id.endsWith(":open")), true);
    assert.equal(opened.some((item) => item.thread_id.endsWith(":closed")), true);
    assert.equal(f.starts(), 2);
    assert.ok((await f.authority.getRecipe(ORG, f.recipe.id)).next_run_at > f.now);
  });

  it("stops following one conversation until that rule resumes it", async (t) => {
    const f = await fixture(t, {
      match: { record_class: "task", source: "test-chat" },
      trigger: { kind: "pull", interval_ms: 60_000 },
      can_write_back: false,
      include_context: false,
    });
    await f.ingest("one", { scopeId: "room" });
    await f.ingest("two", { scopeId: "other" });
    const room = (await f.authority.listWorkItems(ORG)).find((item) =>
      item.thread_id.endsWith(":room"));
    assert.ok(room);
    await f.authority.stopRecipeThread({
      org_id: ORG,
      recipe_id: f.recipe.id,
      thread_id: room.thread_id,
      now: f.now,
    });
    await dispatchRound(f);
    const first = (await f.authority.listWorkItems(ORG)).filter(
      (item) => item.recipe_id === f.recipe.id,
    );
    assert.equal(first.length, 1);
    assert.equal(first[0].thread_id.endsWith(":other"), true);
    await f.authority.resumeRecipeThread(ORG, f.recipe.id, room.thread_id);
    const scheduled = await f.authority.getRecipe(ORG, f.recipe.id);
    await f.authority.putRecipe({
      ...scheduled,
      next_run_at: new Date(Date.parse(f.now) - 1000).toISOString(),
      updated_at: new Date().toISOString(),
    });
    await dispatchRound(f);
    const opened = (await f.authority.listWorkItems(ORG)).filter(
      (item) => item.recipe_id === f.recipe.id,
    );
    assert.equal(opened.length, 2);
    assert.equal(opened.some((item) => item.thread_id.endsWith(":room")), true);
  });

  it("skips a saved chat this rule stopped following and still moves the clock", async (t) => {
    const f = await fixture(t, {
      match: { thread_id: "test-chat:room" },
      trigger: { kind: "pull", interval_ms: 60_000 },
      can_write_back: false,
      include_context: false,
    });
    await f.authority.stopRecipeThread({
      org_id: ORG,
      recipe_id: f.recipe.id,
      thread_id: "test-chat:room",
      now: f.now,
    });
    await dispatchRound(f);
    const opened = (await f.authority.listWorkItems(ORG)).filter(
      (item) => item.recipe_id === f.recipe.id,
    );
    assert.equal(opened.length, 0);
    assert.equal(f.starts(), 0);
    const scheduled = await f.authority.getRecipe(ORG, f.recipe.id);
    assert.ok(scheduled.next_run_at > f.now);
    await f.authority.resumeRecipeThread(ORG, f.recipe.id, "test-chat:room");
    await f.authority.putRecipe({
      ...scheduled,
      next_run_at: new Date(Date.parse(f.now) - 1000).toISOString(),
      updated_at: new Date().toISOString(),
    });
    await dispatchRound(f);
    assert.equal(f.starts(), 1);
  });

  it("advances a scheduled rule when nothing matches", async (t) => {
    const f = await fixture(t, {
      match: { record_class: "task", source: "missing-app" },
      trigger: { kind: "pull", interval_ms: 60_000 },
      can_write_back: false,
    });
    await dispatchRound(f);
    assert.equal(f.starts(), 0);
    assert.ok((await f.authority.getRecipe(ORG, f.recipe.id)).next_run_at > f.now);
  });

  it("runs a scheduled rule with stored conditions even without any message", async (t) => {
    const f = await fixture(t, {
      match: { thread_id: "test-chat:room", text_excludes: "draft" },
      trigger: { kind: "pull", interval_ms: 60_000 },
    });
    await dispatchRound(f);
    assert.equal(f.starts(), 1);
  });

  for (const kind of ["pull", "manual"]) {
    it(`preserves inactive conditions on API edits and allows ${kind} trials with a rejected message`, async (t) => {
      const f = await fixture(t, {
        executor_config: { prompt: "Handle this as a trial." },
        trigger: { kind, ...(kind === "pull" ? { interval_ms: 60_000 } : {}) },
      });
      const edited = normalizeRecipe({ name: "Renamed" }, ORG, f.now, f.recipe);
      assert.deepEqual(edited.match, f.recipe.match);
      await f.authority.putRecipe(edited);
      const eventId = await f.ingest("approve draft");
      const result = await f.service.tryRecipe(f.recipe.id, {});
      assert.equal(result.work_item.head_event_id, eventId);
      assert.equal(result.work_item.status, "running");
      assert.equal(f.starts(), 1);
      assert.equal(f.taskInstruction(), `Handle this as a trial.\n\n${WORK_UNATTENDED_RULES}`);
    });
  }

  it("binds a manual rule despite its inactive filters, but does not auto-start it", async (t) => {
    const f = await fixture(t, { trigger: { kind: "manual" } });
    const eventId = await f.ingest("approve draft");
    await f.dispatch.fillOpenSlots();
    const [item] = await f.authority.listWorkItems(ORG);
    assert.equal(item.recipe_id, f.recipe.id);
    assert.equal(item.head_event_id, eventId);
    assert.equal(f.starts(), 0);
    await f.dispatch.startItem(item, f.recipe, undefined, "manual");
    assert.equal(f.starts(), 1);
  });

  it("rechecks current push filters before retrying a failed run", async (t) => {
    const f = await fixture(t);
    const eventId = await f.ingest("approve release");
    await f.dispatch.fillOpenSlots();
    assert.equal(f.starts(), 1);
    const event = await f.authority.getEvent(ORG, eventId);
    const item = await f.authority.getWorkItemByUnitKey(ORG, event.thread_id, event.id);
    const run = await f.authority.getActiveWorkRun(ORG, item.id);
    const failed = await f.authority.commitWorkObservation({
      expected_item: item,
      expected_run: run,
      handle: {
        external_run_id: run.external_run_id,
        status: "failed",
        result: { summary: "Failed run" },
      },
      can_write_back: false,
      trigger_kind: "push",
      now: new Date().toISOString(),
    });
    assert.equal(failed.outcome, "applied");
    await f.authority.putRecipe({
      ...f.recipe,
      match: { ...f.recipe.match, text_excludes: "release" },
      updated_at: new Date(Date.parse(f.now) + 10_000).toISOString(),
    });
    await f.dispatch.fillOpenSlots();
    assert.equal(f.starts(), 1);
  });

  it("starts an app rule only when the conversation title matches", async (t) => {
    const f = await fixture(t, {
      match: {
        record_class: "task",
        source: "test-chat",
        title_contains: "Design",
        title_excludes: "draft",
      },
    });
    await f.ingest("hello", { scopeName: "Other room" });
    await f.dispatch.fillOpenSlots();
    assert.equal(f.starts(), 0);
    const renamedIn = await f.ingest("hello", { scopeName: "Weekly Design sync" });
    await f.dispatch.fillOpenSlots();
    assert.equal(f.starts(), 1);
    const anchored = (await f.authority.listWorkItems(ORG)).find((item) => item.head_event_id === renamedIn);
    assert.equal(anchored?.recipe_id, "filtered");

    await f.ingest("hello", { scopeId: "moving", scopeName: "Weekly Design sync" });
    await f.ingest("hello", { scopeId: "moving", scopeName: "Other room" });
    await f.dispatch.fillOpenSlots();
    assert.equal(f.starts(), 1);

    await f.ingest("hello", { scopeId: "design", scopeName: "Weekly Design sync" });
    await f.dispatch.fillOpenSlots();
    assert.equal(f.starts(), 2);

    await f.ingest("hello", { scopeId: "drafts", scopeName: "Design draft notes" });
    await f.dispatch.fillOpenSlots();
    assert.equal(f.starts(), 2);

    await f.authority.putConversationPref({
      org_id: ORG,
      thread_id: "test-chat:renamed",
      title: "Design review",
      updated_at: f.now,
    });
    await f.ingest("hello", { scopeId: "renamed", scopeName: "Other room" });
    await f.dispatch.fillOpenSlots();
    assert.equal(f.starts(), 3);
  });

  it("refuses a start without its triggering event", async (t) => {
    const f = await fixture(t);
    const eventId = await f.ingest("approve release");
    const event = await f.authority.getEvent(ORG, eventId);
    const item = await f.authority.getWorkItemByUnitKey(ORG, event.thread_id, event.id);
    await f.dispatch.startItem({ ...item, head_event_id: undefined }, f.recipe);
    assert.equal(f.starts(), 0);
    assert.equal((await f.authority.listWorkRuns(ORG)).length, 0);
  });
});

describe("conversation attribute change recipes", () => {
  it("previews the complete recipe match, not only its column condition", async (t) => {
    const filter = {
      version: 1,
      root: {
        kind: "predicate",
        key: "status",
        field_type: "enum",
        operator: "eq",
        value: "open",
      },
    };
    const f = await fixture(t);
    await f.ingest("one", {
      scopeId: "design",
      scopeName: "Design review",
      conversationAttributes: { status: "open" },
    });
    await f.ingest("two", {
      scopeId: "sales",
      scopeName: "Sales review",
      conversationAttributes: { status: "open" },
    });
    const preview = await f.service.previewConversationAttributeMatch({
      match: {
        source: "test-chat",
        title_contains: "Design",
        attribute_filter: filter,
      },
      trigger_kind: "attribute_change",
    });
    assert.equal(preview.count, 1);
    assert.deepEqual(preview.sample_ids, ["test-chat:design"]);
    assert.equal(preview.thread_ids_complete, true);
    assert.deepEqual(preview.thread_ids, ["test-chat:design"]);
  });

  it("reads each sweep page from its oldest row", async (t) => {
    const filter = {
      version: 1,
      root: {
        kind: "predicate",
        key: "status",
        field_type: "enum",
        operator: "eq",
        value: "open",
      },
    };
    const f = await fixture(t);
    await f.ingest("one", {
      scopeId: "alpha",
      scopeName: "Alpha review",
      conversationAttributes: { status: "open" },
    });
    await f.ingest("two", {
      scopeId: "beta",
      scopeName: "Beta review",
      conversationAttributes: { status: "open" },
    });
    await f.ingest("three", {
      scopeId: "gamma",
      scopeName: "Gamma review",
      conversationAttributes: { status: "open" },
    });
    let pages = 0;
    const listInboxSweep = f.authority.listInboxSweep.bind(f.authority);
    f.authority.listInboxSweep = async (orgId, query) => {
      pages += 1;
      return listInboxSweep(orgId, query);
    };
    const preview = await f.service.previewConversationAttributeMatch({
      match: { source: "test-chat", attribute_filter: filter },
      trigger_kind: "attribute_change",
    }, { pageSize: 2 });
    assert.equal(preview.count, 3);
    assert.equal(preview.thread_ids.length, 3);
    assert.equal(new Set(preview.thread_ids).size, 3);
    assert.equal(preview.thread_ids_complete, true);
    assert.equal(pages, 0);
    const capped = await f.authority.listInboxSweepIds("local-owner", {
      heads: true,
      sweep: true,
      source: "test-chat",
      attribute_filter: filter,
    }, 2);
    assert.equal(capped.ids.length, 2);
    assert.equal(capped.total, 3);

    pages = 0;
    const titled = await f.service.previewConversationAttributeMatch({
      match: {
        source: "test-chat",
        title_contains: "review",
        attribute_filter: filter,
      },
      trigger_kind: "attribute_change",
    }, { pageSize: 2 });
    assert.equal(titled.count, 3);
    assert.equal(titled.thread_ids.length, 3);
    assert.equal(titled.thread_ids_complete, true);
    assert.equal(pages, 2);
  });

  it("counts a repeated sweep row once", async (t) => {
    const filter = {
      version: 1,
      root: {
        kind: "predicate",
        key: "status",
        field_type: "enum",
        operator: "eq",
        value: "open",
      },
    };
    const f = await fixture(t);
    await f.ingest("one", {
      scopeId: "design",
      scopeName: "Design review",
      conversationAttributes: { status: "open" },
    });
    const [head] = await f.authority.listInboxSweep(ORG, {
      heads: true,
      sweep: true,
      source: "test-chat",
    });
    f.authority.listInboxSweep = async () => [head, head];
    const preview = await f.service.previewConversationAttributeMatch({
      match: {
        source: "test-chat",
        title_contains: "Design",
        attribute_filter: filter,
      },
    }, { pageSize: 5 });
    assert.equal(preview.count, 1);
    assert.deepEqual(preview.thread_ids, [head.event.thread_id]);
    assert.equal(preview.thread_ids_complete, true);
  });

  it("stops a sweep that repeats its oldest cursor", async (t) => {
    const filter = {
      version: 1,
      root: {
        kind: "predicate",
        key: "status",
        field_type: "enum",
        operator: "eq",
        value: "open",
      },
    };
    const f = await fixture(t);
    await f.ingest("one", {
      scopeId: "alpha",
      conversationAttributes: { status: "open" },
    });
    await f.ingest("two", {
      scopeId: "beta",
      conversationAttributes: { status: "open" },
    });
    const page = await f.authority.listInboxSweep(ORG, {
      heads: true,
      sweep: true,
      source: "test-chat",
    });
    assert.equal(page.length, 2);
    f.authority.listInboxSweep = async () => page;
    await assert.rejects(
      () => f.service.previewConversationAttributeMatch({
        match: {
          source: "test-chat",
          title_contains: "review",
          attribute_filter: filter,
        },
      }, { pageSize: 2 }),
      /did not advance/,
    );
  });

  it("tries a chat whose columns match and refuses one whose columns do not", async (t) => {
    const filter = {
      version: 1,
      root: {
        kind: "predicate",
        key: "delivery_status",
        field_type: "enum",
        operator: "in",
        values: ["FOLLOWING", "NEGOTIATING", "BARGAINING"],
      },
    };
    const f = await fixture(t, {
      match: { source: "test-chat", attribute_filter: filter },
      trigger: { kind: "pull", interval_ms: 60_000 },
    });
    await f.ingest("following", { conversationAttributes: { delivery_status: "FOLLOWING" } });
    await f.ingest("closed", {
      scopeId: "closed",
      conversationAttributes: { delivery_status: "DONE" },
    });
    await assert.rejects(
      f.service.tryRecipe(f.recipe.id, { thread_id: "test-chat:closed" }),
      (error) => error instanceof PersonalConnectorError && error.code === "invalid_config",
    );
    const result = await f.service.tryRecipe(f.recipe.id, { thread_id: "test-chat:room" });
    assert.equal(result.thread_id, "test-chat:room");
    assert.equal(result.work_item.recipe_id, f.recipe.id);
    assert.equal(f.starts(), 1);
  });

  it("keeps column conditions when a scheduled chat already has finished work", async (t) => {
    const filter = {
      version: 1,
      root: {
        kind: "predicate",
        key: "delivery_status",
        field_type: "enum",
        operator: "eq",
        value: "FOLLOWING",
      },
    };
    const f = await fixture(t, {
      match: { source: "test-chat", attribute_filter: filter },
      trigger: { kind: "pull", interval_ms: 60_000 },
    });
    await f.ingest("following", { conversationAttributes: { delivery_status: "FOLLOWING" } });
    const created = await f.authority.createWorkItem({
      item: {
        id: "work-finished",
        org_id: ORG,
        thread_id: "test-chat:room",
        unit_key: "previous",
        record_class: "task",
        thread_facet: "ticket",
        recipe_id: f.recipe.id,
        status: "open",
        created_at: f.now,
        updated_at: f.now,
      },
      recipe: f.recipe,
      expected_recipe: f.recipe,
    });
    assert.equal(created.outcome, "applied");
    f.authority.database.prepare(
      "UPDATE work_items SET status = 'done' WHERE org_id = ? AND id = ?",
    ).run(ORG, created.item.id);
    await dispatchRound(f);
    assert.equal(f.starts(), 1);
  });

  it("triggers on every relevant matching change and carries a monotonic ordinal", async (t) => {
    const filter = {
      version: 1,
      root: {
        kind: "predicate",
        key: "status",
        field_type: "enum",
        operator: "eq",
        value: "open",
      },
    };
    const f = await fixture(t, {
      match: { source: "test-chat", attribute_filter: filter },
      trigger: { kind: "attribute_change" },
    });

    await f.ingest("pending", { conversationAttributes: { status: "pending" } });
    await f.dispatch.fillOpenSlots();
    assert.equal(f.starts(), 0);

    await f.ingest("opened", { conversationAttributes: { status: "open" } });
    await f.dispatch.fillOpenSlots();
    assert.equal(f.starts(), 1);
    let items = await f.authority.listWorkItems(ORG);
    assert.equal(items.find((item) => item.trigger_context)?.trigger_context.ordinal, 1);
    assert.match(f.evidence(), /Column change 1/);
    assert.match(f.evidence(), /status: open/);
    assert.equal(f.attributeChange().ordinal, 1);
    assert.deepEqual(f.attributeChange().after, { status: "open" });

    await f.ingest("pending again", { conversationAttributes: { status: "pending" } });
    await f.dispatch.fillOpenSlots();
    await f.ingest("opened again", { conversationAttributes: { status: "open" } });
    await f.dispatch.fillOpenSlots();
    assert.equal(f.starts(), 2);
    items = await f.authority.listWorkItems(ORG);
    assert.deepEqual(
      items.flatMap((item) => item.trigger_context ? [item.trigger_context.ordinal] : []).sort(),
      [1, 2],
    );
  });

  it("evaluates queued changes against each event snapshot", async (t) => {
    const f = await fixture(t, {
      match: {
        source: "test-chat",
        attribute_filter: {
          version: 1,
          root: {
            kind: "predicate",
            key: "status",
            field_type: "enum",
            operator: "eq",
            value: "open",
          },
        },
      },
      trigger: { kind: "attribute_change" },
    });
    await f.ingest("pending", { conversationAttributes: { status: "pending" } });
    await f.dispatch.fillOpenSlots();
    await f.ingest("opened", { conversationAttributes: { status: "open" } });
    await f.ingest("closed before dispatch", {
      conversationAttributes: { status: "closed" },
    });
    await f.dispatch.fillOpenSlots();
    assert.equal(f.starts(), 1);
    const item = (await f.authority.listWorkItems(ORG))
      .find((candidate) => candidate.trigger_context);
    assert.deepEqual(item.trigger_context.after, { status: "open" });
  });

  it("does not replay changes collected while automation is disabled", async (t) => {
    const f = await fixture(t, {
      match: {
        source: "test-chat",
        attribute_filter: {
          version: 1,
          root: {
            kind: "predicate",
            key: "status",
            field_type: "enum",
            operator: "eq",
            value: "open",
          },
        },
      },
      trigger: { kind: "attribute_change" },
    });
    await f.ingest("baseline", { conversationAttributes: { status: "pending" } });
    const previous = process.env.REGENIC_ATTRIBUTE_AUTOMATION;
    process.env.REGENIC_ATTRIBUTE_AUTOMATION = "0";
    t.after(() => {
      if (previous === undefined) delete process.env.REGENIC_ATTRIBUTE_AUTOMATION;
      else process.env.REGENIC_ATTRIBUTE_AUTOMATION = previous;
    });
    await f.ingest("opened while disabled", {
      conversationAttributes: { status: "open" },
    });
    await f.dispatch.fillOpenSlots();
    delete process.env.REGENIC_ATTRIBUTE_AUTOMATION;
    await f.dispatch.fillOpenSlots();
    assert.equal(f.starts(), 0);
    assert.deepEqual(await f.authority.listPendingConversationAttributeChanges(ORG), []);
  });

  it("runs every matching column-change rule once for the same change", async (t) => {
    const filter = {
      version: 1,
      root: {
        kind: "predicate",
        key: "status",
        field_type: "enum",
        operator: "eq",
        value: "open",
      },
    };
    const f = await fixture(t, {
      match: { source: "test-chat", attribute_filter: filter },
      trigger: { kind: "attribute_change" },
    });
    await f.authority.putRecipe(normalizeRecipe({
      id: "narrower",
      name: "Narrower",
      match: {
        source: "test-chat",
        thread_id: "test-chat:room",
        attribute_filter: filter,
      },
      trigger: { kind: "attribute_change" },
      executor_type: "test",
    }, ORG, f.now));
    await f.ingest("baseline", { conversationAttributes: { status: "pending" } });
    await f.ingest("opened", { conversationAttributes: { status: "open" } });
    await f.dispatch.fillOpenSlots();
    assert.equal(f.starts(), 2);
    const items = (await f.authority.listWorkItems(ORG))
      .filter((item) => item.trigger_context);
    assert.deepEqual(items.map((item) => item.recipe_id).sort(), ["filtered", "narrower"]);
    assert.deepEqual(
      items.map((item) => item.trigger_context.ordinal).sort(),
      [1, 1],
    );
    await f.dispatch.fillOpenSlots();
    assert.equal(f.starts(), 2);
  });
});
