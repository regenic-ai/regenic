const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const {
  attentionOf,
  compareAttention,
  currentJobOnSession,
  WORK_EVIDENCE_CHAR_LIMIT,
  WORK_EVIDENCE_OMITTED,
  WORK_EVIDENCE_THREAD_LIMIT,
  budgetThreadEvidence,
  composeWorkConversation,
  composeWorkEvidenceText,
  composeWorkspaceInstructionFiles,
  composeWorkspaceTaskEvidence,
  WORK_AGENTS_FILENAME,
  WORK_AGENTS_INLINE_LIMIT,
  WORK_CONVERSATION_FILENAME,
  WORK_FILE_THREAD_LIMIT,
  formatThreadContext,
  formatWorkEvidence,
  isExecutorSysoutBody,
  packThreadEvidence,
  selectThreadEvidenceLines,
  hiddenExecutorThreadIds,
  matchRecipe,
  recipeConversationTitle,
  recipeCoversConversation,
  recipeSweepPolicy,
  recipeSweepWaits,
  rememberedTaskStamp,
  recipeMatches,
  recipeTextMatches,
  recipeTitleMatches,
  recipesCanShareSubject,
  MemoryExecutorRegistry,
  MemoryWorkStore,
  sameReportTarget,
  normalizeInboxSort,
  openOrUpdateWorkItem,
  projectThreadFacet,
  recordClassFromType,
  pullPeriodKey,
  pullUnitKey,
  isPullDue,
  advancePullNextRun,
  advanceRecipePull,
  initialPullNextRun,
  scheduledPullNextRun,
  isPullIntervalMs,
  normalizeRecipeTrigger,
  pullScheduleColumns,
  pullScheduleFromColumns,
  shouldKeepPullSchedule,
  writeBackIdempotencyKey,
  recipeAllowsAutoStart,
  recipeAllowsPullDispatch,
  recipeAllowsPushDispatch,
  recipeHasStartCapacity,
  recipeStartInflight,
  occupiedRecipeSlots,
  normalizeRecipeMaxConcurrent,
  shouldAcceptPushRecord,
  failedStartRetriesRemain,
  shouldRetryFailedPush,
  recipeSpecificity,
  recipePreemptedBy,
  selectRecipeForSubject,
  shouldOpenWorkItem,
  shouldRefreshActiveRun,
  matchWriteBackPrompt,
  isInboxSpeech,
  isInboxThreadStatus,
  pickAbsenteeInboxRows,
  shouldWriteBackHandle,
  transcriptFromAbsenteeLive,
  waitFromAbsentee,
  waitFromTranscript,
  workFaceOf,
  workStatusFromRun,
  workSubjectFromEvent,
  cancelWorkRun,
  enqueueWriteBack,
  deliveryClaimSend,
  deliveryRecordReceipt,
  deliveryAcked,
  deliveryWriteBackFailed,
  deliveryRetryNow,
  deliverySendTimedOut,
  deliveryAbandoned,
  reclaimDeliveryLease,
  shouldFlushDelivery,
  isDeadLetter,
  deliveryNeedsAttention,
  deliveryFaceOf,
  WORK_DELIVERY_MAX_ATTEMPTS,
} = require("../dist");

describe("recordClassFromType", () => {
  it("maps known types into the closed set", () => {
    assert.equal(recordClassFromType("message"), "utterance");
    assert.equal(recordClassFromType("thread_reply"), "utterance");
    assert.equal(recordClassFromType("task"), "task");
    assert.equal(recordClassFromType("thread_status"), "status");
    assert.equal(recordClassFromType("activity"), "activity");
    assert.equal(recordClassFromType("prompt"), "prompt");
    assert.equal(recordClassFromType("unknown-native"), undefined);
    assert.equal(recordClassFromType(undefined), "utterance");
  });
});

describe("projectThreadFacet", () => {
  it("does not classify from connector capability", () => {
    assert.equal(projectThreadFacet({ type: "message" }), "chat");
    assert.equal(projectThreadFacet({ type: "task" }), "ticket");
    assert.equal(projectThreadFacet({ type: "message", await_reply: true }), "chat");
    assert.equal(projectThreadFacet({ type: "message", hint: "ticket" }), "ticket");
    assert.equal(projectThreadFacet({ type: "message", prompts: true }), "agent");
  });
});

describe("recipe match", () => {
  const subject = {
    record_class: "utterance",
    thread_facet: "chat",
    source: "chat-src",
    thread_id: "chat-src:t1",
  };

  it("follows the form scope and ignores a stored record class on an app or chat", () => {
    const message = {
      ...subject,
      source: "crm",
      unit_kind: "crm.delivery",
      thread_id: "crm:order-1",
    };
    const app = { source: "crm", record_class: "task", unit_kind: "crm.delivery" };
    assert.equal(recipeMatches(app, message), true);
    assert.equal(recipeMatches(app, { ...message, record_class: "task", thread_facet: "ticket" }), true);
    assert.equal(recipeMatches(app, { ...message, unit_kind: "crm.other" }), false);
    assert.equal(recipeMatches({ source: "crm", record_class: "task" }, message), true);
    assert.equal(recipeMatches({ source: "crm", record_class: "task" }, { ...message, source: "other" }), false);
    assert.equal(recipeMatches({ thread_id: "crm:order-1", record_class: "task" }, message), true);
    assert.equal(recipeMatches({ record_class: "task", unit_kind: "crm.delivery" }, message), false);
    assert.equal(recipeMatches({ record_class: "task" }, message), false);
    assert.equal(recipeMatches(
      { record_class: "task", thread_facet: "ticket", unit_kind: "crm.delivery" },
      { ...message, record_class: "task", thread_facet: "chat" },
    ), true);
    assert.equal(recipeMatches({ record_class: "utterance", thread_facet: "chat" }, message), false);
    assert.equal(
      recipeSpecificity({ record_class: "task", thread_facet: "ticket" }),
      recipeSpecificity({ record_class: "task" }),
    );
  });

  it("requires both literal body filters and preserves legacy scope-only behavior", () => {
    const match = { thread_id: subject.thread_id, text_contains: "approve", text_excludes: "draft" };
    assert.equal(recipeMatches(match, { ...subject, body_text: "approve release" }), true);
    assert.equal(recipeMatches(match, { ...subject, body_text: "approve draft" }), false);
    assert.equal(recipeMatches(match, { ...subject, body_text: "release" }), false);
    assert.equal(recipeMatches(match, subject), false);
    assert.equal(recipeMatches({ thread_id: subject.thread_id }, subject), true);
    assert.equal(recipeTextMatches({ text_excludes: "draft" }, undefined), false);
    assert.equal(recipeTextMatches({ text_excludes: "draft" }, ""), true);
    assert.equal(recipeTextMatches({ text_contains: "a.b" }, "a-b"), false);
    assert.equal(recipeTextMatches({ text_contains: "a.b" }, "a.b"), true);
    assert.equal(recipeTextMatches({ text_contains: "Report" }, "weekly REPORT"), true);
    assert.equal(recipeTextMatches({ text_excludes: "Draft" }, "DRAFT report"), false);
    assert.equal(recipeTextMatches({ text_contains: "报告" }, "本周报告"), true);
    assert.equal(recipeSpecificity(match), recipeSpecificity({ thread_id: subject.thread_id }));
    assert.equal(recipeMatches({ text_contains: "approve" }, { ...subject, body_text: "approve" }), false);
  });

  it("filters an app rule by conversation title for every trigger kind", () => {
    const match = {
      source: subject.source,
      record_class: "task",
      title_contains: "Design",
      title_excludes: "draft",
    };
    const task = { ...subject, record_class: "task", title: "Weekly Design sync" };
    assert.equal(recipeConversationTitle({ customTitle: "  Design   review ", conversationLabel: "Other" }), "Design review");
    assert.equal(recipeConversationTitle({ conversationLabel: "  Weekly Design sync  " }), "Weekly Design sync");
    assert.equal(recipeTitleMatches(match, "weekly DESIGN sync"), true);
    assert.equal(recipeTitleMatches(match, "Design draft"), false);
    assert.equal(recipeTitleMatches(match, undefined), false);
    assert.equal(recipeTitleMatches({}, undefined), true);
    for (const kind of ["push", "manual", "pull"]) {
      assert.equal(recipeMatches(match, task, kind), true);
      assert.equal(recipeMatches(match, { ...task, title: "Design draft" }, kind), false);
      assert.equal(recipeMatches(match, { ...task, title: undefined }, kind), false);
    }
    assert.ok(recipeSpecificity(match) > recipeSpecificity({ source: subject.source, record_class: "task" }));
    assert.ok(recipeSpecificity({ thread_id: task.thread_id }) > recipeSpecificity(match));
    const broad = makeRecipe("broad", { source: subject.source, record_class: "task" });
    const named = makeRecipe("named", match);
    const thread = makeRecipe("thread", { thread_id: task.thread_id });
    assert.equal(matchRecipe([broad, named], task)?.id, "named");
    assert.equal(matchRecipe([named, thread], task)?.id, "thread");
    assert.equal(recipesCanShareSubject(
      { ...match, title_contains: "Design draft" },
      { ...match, title_excludes: "draft" },
      "manual",
      "push",
    ), false);
  });

  it("falls back to the next eligible rule when a more-specific filter fails", () => {
    const specific = makeRecipe("specific", { thread_id: subject.thread_id, text_contains: "approve" });
    const fallback = makeRecipe("fallback", { record_class: "task" });
    const task = { ...subject, record_class: "task", body_text: "release" };
    assert.equal(selectRecipeForSubject([specific, fallback], task)?.id, fallback.id);
    assert.equal(matchRecipe([specific, fallback], { ...task, body_text: "approve" })?.id, specific.id);
    assert.equal(recipesCanShareSubject(
      { thread_id: subject.thread_id, text_contains: "approve DRAFT" },
      { thread_id: subject.thread_id, text_excludes: "Draft" },
    ), false);
  });

  it("ignores stored message filters for manual selection and scheduled matching", () => {
    const match = { thread_id: subject.thread_id, text_contains: "approve", text_excludes: "draft" };
    const rejected = { ...subject, body_text: "draft" };
    const manual = { ...makeRecipe("manual", match), trigger: { kind: "manual" } };
    const push = makeRecipe("push", match);
    for (const kind of ["pull", "manual"]) {
      assert.equal(recipeMatches(match, rejected, kind), true);
      assert.equal(recipeMatches(match, subject, kind), true);
      assert.equal(recipeMatches(match, { ...subject, thread_id: "other" }, kind), false);
    }
    assert.equal(selectRecipeForSubject([push, manual], rejected)?.id, manual.id);
    assert.equal(matchRecipe([manual], subject)?.id, manual.id);
    const exclusion = { thread_id: subject.thread_id, text_excludes: "approve" };
    assert.equal(recipesCanShareSubject(match, exclusion), false);
    assert.equal(recipesCanShareSubject(match, exclusion, "push", "manual"), true);
    assert.equal(recipesCanShareSubject(match, exclusion, "manual", "push"), true);
    const narrow = { ...manual, id: "a", match: exclusion };
    assert.equal(recipePreemptedBy(push, [push, narrow])?.id, narrow.id);
  });

  it("prefers the most specific enabled recipe", () => {
    const recipes = [
      makeRecipe("broad", { record_class: "utterance" }),
      makeRecipe("source", { record_class: "utterance", source: "chat-src" }),
      makeRecipe("thread", { thread_id: "chat-src:t1" }),
    ];
    assert.equal(matchRecipe(recipes, subject).id, "thread");
    assert.ok(recipeSpecificity({ thread_id: "x" }) > recipeSpecificity({ source: "chat-src" }));
    assert.equal(matchRecipe([makeRecipe("empty", {})], subject), undefined);
    const general = makeRecipe("general", { record_class: "task" });
    const specific = makeRecipe("specific", {
      record_class: "task",
      source: "chat-src",
    });
    assert.equal(recipePreemptedBy(general, [general, specific])?.id, "specific");
    assert.equal(recipePreemptedBy(specific, [general, specific]), undefined);
  });

  it("equality-matches unit_kind and ranks it above source", () => {
    const ticket = {
      record_class: "task",
      thread_facet: "ticket",
      source: "crm",
      thread_id: "crm:order-1",
      unit_kind: "crm.order_review",
    };
    const byKind = makeRecipe("kind", {
      record_class: "task",
      source: "crm",
      unit_kind: "crm.order_review",
    });
    const bySource = makeRecipe("source", { record_class: "task", source: "crm" });
    const otherKind = makeRecipe("other", {
      record_class: "task",
      source: "crm",
      unit_kind: "crm.lead_followup",
    });
    assert.equal(matchRecipe([bySource, byKind, otherKind], ticket).id, "kind");
    assert.equal(
      matchRecipe([bySource, otherKind], ticket).id,
      "source",
    );
    assert.ok(
      recipeSpecificity({ thread_id: "crm:order-1" }) >
        recipeSpecificity({ unit_kind: "crm.order_review" }),
    );
    assert.ok(
      recipeSpecificity({ unit_kind: "crm.order_review" }) >
        recipeSpecificity({ source: "crm" }),
    );
    assert.equal(recipePreemptedBy(bySource, [bySource, byKind])?.id, "kind");
  });
});

describe("recipe auto-start specification", () => {
  it("rejects broadcast triggers", () => {
    assert.equal(recipeAllowsAutoStart({}), false);
    assert.equal(recipeAllowsAutoStart({ source: "chat-src" }), true);
    assert.equal(recipeAllowsAutoStart({ record_class: "utterance" }), false);
    assert.equal(recipeAllowsAutoStart({ thread_facet: "agent" }), false);
    assert.equal(recipeAllowsAutoStart({ record_class: "task" }), true);
    assert.equal(recipeAllowsAutoStart({ unit_kind: "crm.order_review" }), true);
    assert.equal(recipeAllowsAutoStart({ thread_id: "chat-src:t1" }), true);
    assert.equal(
      recipeAllowsAutoStart({ source: "chat-src", record_class: "status" }),
      true,
    );
  });

  it("dispatches push and pull separately", () => {
    const push = makeRecipe("push", { thread_id: "chat-src:t1" });
    const pull = makeRecipe("pull", { thread_id: "chat-src:t1" }, {
      kind: "pull",
      interval_ms: 60 * 60 * 1000,
    });
    const manual = makeRecipe("manual", { thread_id: "chat-src:t1" }, { kind: "manual" });
    const subject = {
      record_class: "utterance",
      thread_facet: "chat",
      source: "chat-src",
      thread_id: "chat-src:t1",
    };
    assert.equal(recipeAllowsPushDispatch(push), true);
    assert.equal(recipeAllowsPushDispatch(pull), false);
    assert.equal(recipeAllowsPullDispatch(pull), true);
    assert.equal(recipeAllowsPullDispatch(makeRecipe("wide", { record_class: "task" }, {
      kind: "pull",
      interval_ms: 60 * 60 * 1000,
    })), true);
    assert.equal(recipeAllowsPullDispatch(makeRecipe("app", { source: "chat-src" }, {
      kind: "pull",
      interval_ms: 60 * 60 * 1000,
    })), true);
    for (const status of ["done", "failed", "open", "running", "waiting_human"]) {
      assert.equal(
        recipeCoversConversation({ trigger: "pull", matched: true }),
        true,
        status,
      );
    }
    assert.equal(recipeCoversConversation({
      trigger: "pull", dismissed: true, matched: true,
    }), false);
    assert.equal(recipeCoversConversation({
      trigger: "pull", matched: true, closed: true,
    }), false);
    assert.deepEqual(recipeSweepPolicy([
      { status: "open" },
      { status: "done", recipe_id: "rule" },
    ]), { active_recipe_ids: [] });
    assert.deepEqual(recipeSweepPolicy([
      { status: "running", recipe_id: "rule" },
      { status: "skipped", recipe_id: "other" },
    ]), { active_recipe_ids: ["rule"] });
    assert.equal(recipeSweepWaits("running"), true);
    assert.equal(recipeSweepWaits("done"), false);
    assert.deepEqual(rememberedTaskStamp([
      {
        direction: "inbound",
        type: "task",
        unit_kind: "crm.order",
        conversation_label: "交付订单",
        occurred_at: "2026-01-01T00:00:00.000Z",
      },
      {
        direction: "outbound",
        type: "message",
        occurred_at: "2026-01-01T01:00:00.000Z",
      },
    ]), {
      unit_kind: "crm.order",
      type: "task",
      conversation_label: "交付订单",
    });
    assert.equal(recipeCoversConversation({
      trigger: "pull", matched: false,
    }), false);
    assert.equal(recipeCoversConversation({
      trigger: "push", dismissed: true, matched: true,
    }), true);
    assert.equal(recipeCoversConversation({
      trigger: "pull", matched: true,
    }), true);
    assert.equal(selectRecipeForSubject([pull, manual, push], subject).id, "push");
    assert.equal(selectRecipeForSubject([pull, manual], subject).id, "manual");
  });

  it("caps auto start without blocking ingest", () => {
    assert.equal(normalizeRecipeMaxConcurrent(undefined), undefined);
    assert.equal(normalizeRecipeMaxConcurrent(""), undefined);
    assert.equal(normalizeRecipeMaxConcurrent(0), undefined);
    assert.equal(normalizeRecipeMaxConcurrent(3), 3);
    assert.equal(normalizeRecipeMaxConcurrent("2"), 2);
    const recipe = { ...makeRecipe("cap", { record_class: "task" }), max_concurrent: 1 };
    const items = [
      {
        id: "w1",
        recipe_id: "cap",
        status: "running",
      },
      {
        id: "w2",
        recipe_id: "cap",
        status: "open",
      },
    ];
    assert.equal(occupiedRecipeSlots(items, "cap"), 1);
    assert.equal(recipeHasStartCapacity({ recipe, items, exceptItemId: "w2" }), false);
    assert.equal(
      recipeHasStartCapacity({
        recipe: makeRecipe("open", { record_class: "task" }),
        items,
      }),
      true,
    );
    assert.equal(
      recipeHasStartCapacity({
        recipe,
        items: [{ id: "w1", recipe_id: "cap", status: "done" }],
      }),
      true,
    );
    assert.equal(
      recipeStartInflight({
        recipeId: "cap",
        starting: [
          { item_id: "w1", recipe_id: "cap" },
          { item_id: "w2", recipe_id: "cap" },
          { item_id: "w3", recipe_id: "other" },
        ],
        occupiedItemIds: ["w1"],
        exceptItemId: "w9",
      }),
      1,
    );
  });

  it("ignores outbound and assistant echoes for push", () => {
    assert.equal(shouldAcceptPushRecord({ direction: "inbound", kind: "user" }), true);
    assert.equal(shouldAcceptPushRecord({ direction: "outbound", kind: "user" }), false);
    assert.equal(shouldAcceptPushRecord({ direction: "inbound", kind: "assistant" }), false);
    assert.equal(shouldAcceptPushRecord({ direction: "inbound", kind: "system" }), false);
    assert.equal(
      shouldAcceptPushRecord({ direction: "inbound", kind: "user", external_id: "feishu:out:1" }),
      false,
    );
  });

  it("accepts inbound task tickets even when kind is system", () => {
    assert.equal(
      shouldAcceptPushRecord({
        direction: "inbound",
        kind: "system",
        type: "task",
      }),
      true,
    );
    assert.equal(
      shouldAcceptPushRecord({
        direction: "inbound",
        kind: "assistant",
        type: "task",
      }),
      true,
    );
    assert.equal(
      shouldAcceptPushRecord({
        direction: "outbound",
        kind: "system",
        type: "task",
      }),
      false,
    );
  });

  it("keeps pull periods stable and retries failed push with backoff", () => {
    const hour = 60 * 60 * 1000;
    const period = pullPeriodKey(Date.parse("2026-08-27T10:20:00.000Z"), hour);
    assert.equal(period, pullPeriodKey(Date.parse("2026-08-27T10:40:00.000Z"), hour));
    assert.equal(pullUnitKey("r1", period), `pull:r1:${period}`);
    const due = makeRecipe("due", { thread_id: "chat-src:t1" }, {
      kind: "pull",
      interval_ms: hour,
    });
    due.next_run_at = "2026-08-27T10:00:00.000Z";
    assert.equal(isPullDue(due, "2026-08-27T10:00:00.000Z"), true);
    due.next_run_at = "2026-08-27T11:00:00.000Z";
    assert.equal(isPullDue(due, "2026-08-27T10:59:59.000Z"), false);
    assert.equal(
      advancePullNextRun("2026-08-27T10:00:00.000Z", hour, "2026-08-27T13:10:00.000Z"),
      "2026-08-27T14:00:00.000Z",
    );
    const scheduled = makeRecipe("due", { thread_id: "chat-src:t1" }, {
      kind: "pull",
      interval_ms: hour,
    });
    assert.equal(
      shouldKeepPullSchedule(scheduled, {
        match: { thread_id: "chat-src:t1" },
        trigger: { kind: "pull", interval_ms: hour },
      }),
      true,
    );
    assert.equal(
      shouldKeepPullSchedule(scheduled, {
        match: { thread_id: "chat-src:other" },
        trigger: { kind: "pull", interval_ms: hour },
      }),
      false,
    );
    assert.equal(
      shouldRetryFailedPush({
        status: "failed",
        updated_at: "2026-08-27T10:00:00.000Z",
        attempts: 0,
        now: "2026-08-27T10:00:29.000Z",
      }),
      false,
    );
    assert.equal(
      shouldRetryFailedPush({
        status: "failed",
        updated_at: "2026-08-27T10:00:00.000Z",
        attempts: 0,
        now: "2026-08-27T10:00:30.000Z",
      }),
      true,
    );
    assert.equal(
      shouldRetryFailedPush({
        status: "failed",
        updated_at: "2026-08-27T10:00:00.000Z",
        attempts: 3,
        now: "2026-08-27T12:00:00.000Z",
      }),
      false,
    );
    assert.equal(failedStartRetriesRemain(0), true);
    assert.equal(failedStartRetriesRemain(2), true);
    assert.equal(failedStartRetriesRemain(3), false);
  });

  it("advances pull schedules only against the recipe snapshot it observed", async () => {
    const store = new MemoryWorkStore();
    const initial = makeRecipe("pull-cas", { thread_id: "chat-src:t1" }, {
      kind: "pull",
      interval_ms: 60 * 60 * 1000,
    });
    initial.next_run_at = "2026-08-27T10:00:00.000Z";
    await store.putRecipe(initial);
    const expected = await store.getRecipe(initial.org_id, initial.id);
    const edited = { ...expected, name: "Edited", updated_at: "2026-08-27T10:05:00.000Z" };
    await store.putRecipe(edited);

    assert.equal(await store.advanceRecipePullSchedule({
      expected_recipe: expected,
      next_run_at: "2026-08-27T11:00:00.000Z",
      updated_at: "2026-08-27T10:06:00.000Z",
    }), false);
    assert.deepEqual(await store.getRecipe(initial.org_id, initial.id), edited);

    assert.equal(await store.advanceRecipePullSchedule({
      expected_recipe: edited,
      next_run_at: "2026-08-27T11:00:00.000Z",
      updated_at: "2026-08-27T10:06:00.000Z",
    }), true);
    const advanced = await store.getRecipe(initial.org_id, initial.id);
    assert.equal(advanced.name, "Edited");
    assert.equal(advanced.next_run_at, "2026-08-27T11:00:00.000Z");
  });

  it("writes recipes only against the expected complete snapshot", async () => {
    const store = new MemoryWorkStore();
    const initial = makeRecipe("recipe-cas", { thread_id: "chat-src:t1" });
    const created = await store.putRecipeIfUnchanged({
      recipe: initial,
      expected_recipe: null,
    });
    assert.equal(created.outcome, "applied");
    assert.deepEqual(await store.putRecipeIfUnchanged({
      recipe: { ...initial, name: "Duplicate create" },
      expected_recipe: null,
    }), { outcome: "conflict" });

    const expected = await store.getRecipe(initial.org_id, initial.id);
    const edited = { ...expected, name: "Concurrent edit", updated_at: "2026-08-27T00:01:00.000Z" };
    await store.putRecipe(edited);
    assert.deepEqual(await store.putRecipeIfUnchanged({
      recipe: { ...expected, name: "Stale edit" },
      expected_recipe: expected,
    }), { outcome: "conflict" });
    assert.deepEqual(await store.getRecipe(initial.org_id, initial.id), edited);

    const saved = await store.putRecipeIfUnchanged({
      recipe: { ...edited, name: "Current edit", updated_at: "2026-08-27T00:02:00.000Z" },
      expected_recipe: edited,
    });
    assert.equal(saved.outcome, "applied");
    assert.equal(saved.recipe.name, "Current edit");
  });

  it("does not repeat the first memory history page for an unknown cursor", async () => {
    const store = new MemoryWorkStore();
    store.runs.set("history-run", {
      id: "history-run",
      org_id: "local-owner",
      recipe_id: "history-recipe",
      created_at: "2026-08-27T00:00:00.000Z",
    });
    assert.deepEqual(
      await store.listRecipeRuns("local-owner", "history-recipe", 10, "missing-run"),
      [],
    );
  });

  it("treats request_id as part of the report address", () => {
    const origin = { app_id: "regenic.agent", session_id: "origin-1", request_id: "req" };
    assert.equal(sameReportTarget(origin, { ...origin, request_id: " req " }), true);
    assert.equal(sameReportTarget(origin, { ...origin, request_id: "other-request" }), false);
    assert.equal(sameReportTarget(
      { app_id: "regenic.agent", session_id: "origin-1" },
      { app_id: "regenic.agent", session_id: "origin-1", request_id: "  " },
    ), true);
    assert.equal(sameReportTarget(origin, { app_id: "regenic.agent", session_id: "origin-1" }), false);
    assert.equal(sameReportTarget(null, null), true);
    assert.equal(sameReportTarget(origin, null), false);
  });

  it("retargets only the report address and keeps pause and name", async () => {
    const store = new MemoryWorkStore();
    const origin = { app_id: "regenic.agent", session_id: "origin-1" };
    const dest = { app_id: "regenic.agent", session_id: "dest-1" };
    const initial = {
      ...makeRecipe("recipe-report", { thread_id: "chat-src:t1" }),
      report_to: origin,
    };
    await store.putRecipe(initial);
    await store.putRecipe({
      ...initial,
      name: "Paused rename",
      enabled: false,
      updated_at: "2026-08-27T00:01:00.000Z",
    });
    const saved = await store.putRecipeReportTarget({
      org_id: initial.org_id,
      id: initial.id,
      expected_report_to: origin,
      report_to: dest,
      updated_at: "2026-08-27T00:02:00.000Z",
    });
    assert.equal(saved.outcome, "applied");
    assert.equal(saved.recipe.name, "Paused rename");
    assert.equal(saved.recipe.enabled, false);
    assert.deepEqual(saved.recipe.report_to, dest);
    assert.deepEqual(await store.putRecipeReportTarget({
      org_id: initial.org_id,
      id: initial.id,
      expected_report_to: origin,
      report_to: { app_id: "regenic.agent", session_id: "other-1" },
      updated_at: "2026-08-27T00:03:00.000Z",
    }), { outcome: "conflict" });
    await store.putRecipe({
      ...saved.recipe,
      report_to: { ...dest, request_id: "changed-request" },
      updated_at: "2026-08-27T00:04:00.000Z",
    });
    assert.deepEqual(await store.putRecipeReportTarget({
      org_id: initial.org_id,
      id: initial.id,
      expected_report_to: dest,
      report_to: { app_id: "regenic.agent", session_id: "other-2" },
      updated_at: "2026-08-27T00:05:00.000Z",
    }), { outcome: "conflict" });
  });

  it("accepts a custom interval and aligns daily and weekly clocks", () => {
    assert.equal(isPullIntervalMs(5 * 60 * 1000), true);
    assert.equal(isPullIntervalMs(90 * 60 * 1000), true);
    assert.equal(isPullIntervalMs(7 * 24 * 60 * 60 * 1000), true);
    assert.equal(isPullIntervalMs(30 * 1000), false);
    assert.equal(isPullIntervalMs(8 * 24 * 60 * 60 * 1000), false);

    const custom = normalizeRecipeTrigger(
      { kind: "pull", interval_ms: 90 * 60 * 1000 },
      { thread_id: "chat" },
    );
    assert.equal(custom.interval_ms, 90 * 60 * 1000);
    assert.equal(custom.at_minute, undefined);

    const dropped = normalizeRecipeTrigger(
      {
        kind: "pull",
        interval_ms: 15 * 60 * 1000,
        at_minute: 60,
        timezone: "Mars/Phobos",
      },
      { thread_id: "chat" },
    );
    assert.equal(dropped.interval_ms, 15 * 60 * 1000);
    assert.equal(dropped.at_minute, undefined);

    const daily = normalizeRecipeTrigger(
      {
        kind: "pull",
        interval_ms: 60 * 60 * 1000,
        at_minute: 9 * 60,
        timezone: "Asia/Shanghai",
      },
      { thread_id: "chat" },
    );
    assert.equal(daily.at_minute, 9 * 60);
    assert.equal(daily.timezone, "Asia/Shanghai");
    assert.equal(daily.weekdays, undefined);
    assert.equal(
      initialPullNextRun(daily, "2026-08-27T00:30:00.000Z"),
      "2026-08-27T01:00:00.000Z",
    );
    assert.equal(
      initialPullNextRun(daily, "2026-08-27T01:00:00.000Z"),
      "2026-08-28T01:00:00.000Z",
    );
    assert.equal(
      advanceRecipePull(daily, "2026-08-27T01:00:00.000Z", "2026-08-27T01:00:05.000Z"),
      "2026-08-28T01:00:00.000Z",
    );

    const weekly = normalizeRecipeTrigger(
      {
        kind: "pull",
        at_minute: 9 * 60,
        timezone: "Asia/Shanghai",
        weekdays: [5, 1, 3],
      },
      { thread_id: "chat" },
    );
    assert.deepEqual(weekly.weekdays, [1, 3, 5]);
    assert.equal(
      initialPullNextRun(weekly, "2026-08-27T00:30:00.000Z"),
      "2026-08-28T01:00:00.000Z",
    );
    assert.equal(
      initialPullNextRun(
        normalizeRecipeTrigger(
          {
            kind: "pull",
            at_minute: 9 * 60,
            timezone: "America/New_York",
          },
          { thread_id: "chat" },
        ),
        "2026-07-15T12:00:00.000Z",
      ),
      "2026-07-15T13:00:00.000Z",
    );

    const saved = makeRecipe("due", { thread_id: "chat" }, daily);
    assert.equal(
      shouldKeepPullSchedule(saved, {
        match: { thread_id: "chat" },
        trigger: { ...daily, at_minute: 10 * 60 },
      }),
      false,
    );
    assert.equal(
      shouldKeepPullSchedule(saved, {
        match: { thread_id: "chat" },
        trigger: daily,
      }),
      true,
    );

    const columns = pullScheduleColumns(weekly);
    assert.equal(columns.weekdays, "1,3,5");
    assert.equal(columns.monthdays, null);
    assert.deepEqual(
      pullScheduleFromColumns({
        trigger_interval_ms: columns.interval_ms,
        trigger_at_minute: columns.at_minute,
        trigger_weekdays: columns.weekdays,
        trigger_timezone: columns.timezone,
      }).weekdays,
      [1, 3, 5],
    );

    const monthly = normalizeRecipeTrigger(
      {
        kind: "pull",
        at_minute: 9 * 60,
        timezone: "Asia/Shanghai",
        weekdays: [1, 2, 3, 4, 5],
        monthdays: [15, 1, 31],
      },
      { thread_id: "chat" },
    );
    assert.deepEqual(monthly.monthdays, [1, 15, 31]);
    assert.equal(monthly.weekdays, undefined);
    assert.equal(
      initialPullNextRun(monthly, "2026-08-27T00:30:00.000Z"),
      "2026-08-31T01:00:00.000Z",
    );
    assert.equal(
      advanceRecipePull(monthly, "2026-08-31T01:00:00.000Z", "2026-08-31T01:00:00.000Z"),
      "2026-09-01T01:00:00.000Z",
    );
    assert.equal(
      advanceRecipePull(monthly, "2026-09-01T01:00:00.000Z", "2026-09-01T01:00:00.000Z"),
      "2026-09-15T01:00:00.000Z",
    );
    assert.equal(
      initialPullNextRun(
        normalizeRecipeTrigger(
          { kind: "pull", at_minute: 9 * 60, timezone: "Asia/Shanghai", monthdays: [31] },
          { thread_id: "chat" },
        ),
        "2026-01-31T01:00:05.000Z",
      ),
      "2026-03-31T01:00:00.000Z",
    );
    assert.equal(
      initialPullNextRun(
        normalizeRecipeTrigger(
          { kind: "pull", at_minute: 9 * 60, timezone: "Asia/Shanghai", monthdays: [29] },
          { thread_id: "chat" },
        ),
        "2024-01-30T01:00:05.000Z",
      ),
      "2024-02-29T01:00:00.000Z",
    );
    const monthColumns = pullScheduleColumns(monthly);
    assert.equal(monthColumns.monthdays, "1,15,31");
    assert.equal(monthColumns.weekdays, null);
    assert.deepEqual(
      pullScheduleFromColumns({
        trigger_interval_ms: monthColumns.interval_ms,
        trigger_at_minute: monthColumns.at_minute,
        trigger_monthdays: monthColumns.monthdays,
        trigger_timezone: monthColumns.timezone,
      }).monthdays,
      [1, 15, 31],
    );
    assert.equal(
      shouldKeepPullSchedule(makeRecipe("due", { thread_id: "chat" }, monthly), {
        match: { thread_id: "chat" },
        trigger: { ...monthly, monthdays: [1] },
      }),
      false,
    );
  });

  it("waits a full period on save and skips missed pulls while a rule is off", () => {
    const hour = 60 * 60 * 1000;
    const now = "2026-08-27T10:20:00.000Z";
    const interval = normalizeRecipeTrigger(
      { kind: "pull", interval_ms: hour },
      { thread_id: "chat" },
    );
    assert.equal(initialPullNextRun(interval, now), "2026-08-27T11:20:00.000Z");

    const paused = makeRecipe("paused", { thread_id: "chat" }, interval);
    paused.enabled = false;
    paused.next_run_at = "2026-08-27T09:00:00.000Z";
    assert.equal(
      scheduledPullNextRun(
        paused,
        { match: paused.match, trigger: interval, enabled: true },
        now,
      ),
      "2026-08-27T11:20:00.000Z",
    );

    const waiting = makeRecipe("waiting", { thread_id: "chat" }, interval);
    waiting.enabled = false;
    waiting.next_run_at = "2026-08-27T12:00:00.000Z";
    assert.equal(
      scheduledPullNextRun(
        waiting,
        { match: waiting.match, trigger: interval, enabled: true },
        now,
      ),
      "2026-08-27T12:00:00.000Z",
    );

    const owed = makeRecipe("owed", { thread_id: "chat" }, interval);
    owed.next_run_at = "2026-08-27T10:00:00.000Z";
    assert.equal(
      scheduledPullNextRun(
        owed,
        { match: owed.match, trigger: interval, enabled: true },
        now,
      ),
      "2026-08-27T10:00:00.000Z",
    );
    assert.equal(
      scheduledPullNextRun(
        owed,
        {
          match: owed.match,
          trigger: normalizeRecipeTrigger(
            { kind: "pull", interval_ms: 15 * 60 * 1000 },
            { thread_id: "chat" },
          ),
          enabled: true,
        },
        now,
      ),
      "2026-08-27T10:35:00.000Z",
    );
  });
});

describe("work policy", () => {
  it("opens a work item for tasks or specific recipes", () => {
    assert.equal(shouldOpenWorkItem({ record_class: "task" }), true);
    assert.equal(shouldOpenWorkItem({ record_class: "utterance" }), false);
    const recipe = makeRecipe("r1", { thread_id: "chat-src:t1" });
    const subject = workSubjectFromEvent({
      type: "message",
      source: "chat-src",
      thread_id: "chat-src:t1",
    });
    assert.ok(subject);
    assert.equal(
      workSubjectFromEvent({
        type: "task",
        source: "crm",
        thread_id: "crm:order-1",
        unit_kind: "crm.order_review",
      })?.unit_kind,
      "crm.order_review",
    );
    assert.equal(selectRecipeForSubject([recipe], subject).id, "r1");
    assert.equal(
      selectRecipeForSubject([makeRecipe("broad", { source: "chat-src" })], subject)?.id,
      "broad",
    );
    assert.equal(
      workSubjectFromEvent({
        type: "unknown-native",
        source: "chat-src",
        thread_id: "chat-src:t1",
      }),
      undefined,
    );
    const opened = openOrUpdateWorkItem({
      org_id: "local-owner",
      subject,
      recipe,
      now: "2026-08-25T00:00:00.000Z",
    });
    assert.equal(opened.status, "open");
    assert.equal(opened.thread_facet, "chat");
    assert.ok(opened.unit_key);
    const running = { ...opened, status: "running", head_event_id: "evt-1" };
    const held = openOrUpdateWorkItem({
      existing: running,
      org_id: "local-owner",
      subject,
      recipe,
      head_event_id: "evt-2",
      now: "2026-08-25T00:01:00.000Z",
    });
    assert.equal(held.id, running.id);
    assert.equal(held.head_event_id, "evt-1");
    const split = openOrUpdateWorkItem({
      existing: running,
      org_id: "local-owner",
      subject,
      recipe: makeRecipe("r1", { thread_id: "chat-src:t1" }, { kind: "push", coalesce: false }),
      head_event_id: "evt-2",
      now: "2026-08-25T00:02:00.000Z",
    });
    assert.notEqual(split.id, running.id);
    assert.equal(split.head_event_id, "evt-2");
    assert.equal(split.unit_key, "evt-2");
  });
});

describe("attention", () => {
  it("ranks waiting humans above running machines", () => {
    assert.equal(attentionOf({ prompts: 1 }), "waiting_you");
    assert.equal(attentionOf({ work_status: "running" }), "running");
    assert.equal(attentionOf({ unread: true }), "unread");
    assert.ok(compareAttention("waiting_you", "running") < 0);
    assert.equal(normalizeInboxSort("attention"), "attention");
    assert.equal(normalizeInboxSort("nope"), "normal");
  });
});

describe("session job face and wait status", () => {
  it("opens a new job on a new head instead of reviving the old one", () => {
    const recipe = makeRecipe("r1", { record_class: "task" });
    const first = openOrUpdateWorkItem({
      org_id: "local-owner",
      subject: {
        record_class: "task",
        thread_facet: "ticket",
        source: "chat-src",
        thread_id: "chat-src:t1",
      },
      recipe,
      head_event_id: "evt-1",
      now: "2026-08-25T00:00:00.000Z",
    });
    const done = { ...first, status: "done" };
    const sameHead = openOrUpdateWorkItem({
      existing: done,
      org_id: "local-owner",
      subject: {
        record_class: "task",
        thread_facet: "ticket",
        source: "chat-src",
        thread_id: "chat-src:t1",
      },
      recipe,
      head_event_id: "evt-1",
      now: "2026-08-25T01:00:00.000Z",
    });
    assert.equal(sameHead.status, "done");
    assert.equal(sameHead.id, first.id);
    const nextJob = openOrUpdateWorkItem({
      existing: done,
      org_id: "local-owner",
      subject: {
        record_class: "task",
        thread_facet: "ticket",
        source: "chat-src",
        thread_id: "chat-src:t1",
      },
      recipe,
      head_event_id: "evt-2",
      now: "2026-08-25T01:00:00.000Z",
    });
    assert.equal(nextJob.status, "open");
    assert.notEqual(nextJob.id, first.id);
    assert.equal(nextJob.unit_key, "evt-2");
    const face = currentJobOnSession([done, nextJob], "chat-src:t1");
    assert.equal(face.id, nextJob.id);
    const olderRunning = {
      ...done,
      id: "work-old",
      status: "running",
      created_at: "2026-08-25T00:00:00.000Z",
      updated_at: "2026-08-25T02:00:00.000Z",
    };
    const newerOpen = {
      ...nextJob,
      id: "work-new",
      status: "open",
      created_at: "2026-08-25T01:00:00.000Z",
      updated_at: "2026-08-25T01:00:00.000Z",
    };
    assert.equal(
      currentJobOnSession([olderRunning, newerOpen], "chat-src:t1").id,
      "work-new",
    );
  });

  it("never treats transcript speech as wait exit", () => {
    const wait = waitFromTranscript({
      prompts: [],
      transcript: { kind: "assistant", text: "done" },
    });
    assert.equal(wait.state, "running");
    assert.equal(wait.transcript.text, "done");
  });

  it("prefers thread_status over later speech for absentee live", () => {
    const ended = {
      event: { id: "status", operation: "create" },
      decision: { reason_codes: ["thread_status"] },
    };
    const spoken = {
      event: { id: "say", operation: "create" },
      decision: { reason_codes: ["assistant_not_current_work"] },
    };
    const picked = pickAbsenteeInboxRows([ended, spoken]);
    assert.equal(picked.live, ended);
    assert.equal(picked.visible, spoken);
  });

  it("classifies speech and thread status from record_class when reason codes are missing", () => {
    const status = {
      event: { id: "status", operation: "create", record_class: "status" },
      decision: { reason_codes: [] },
    };
    const tool = {
      event: { id: "tool", operation: "create", record_class: "activity" },
      decision: { reason_codes: [] },
    };
    const spoken = {
      event: { id: "say", operation: "create", record_class: "utterance" },
      decision: { reason_codes: [] },
    };
    assert.equal(isInboxThreadStatus(status), true);
    assert.equal(isInboxSpeech(status), false);
    assert.equal(isInboxSpeech(tool), false);
    assert.equal(isInboxSpeech(spoken), true);
    const picked = pickAbsenteeInboxRows([spoken, status, tool]);
    assert.equal(picked.live, status);
    assert.equal(picked.visible, spoken);
  });

  it("does not treat an activity fact as speech or as the live status", () => {
    const tool = {
      event: { id: "tool", operation: "create" },
      decision: { reason_codes: ["activity"] },
    };
    const spoken = {
      event: { id: "say", operation: "create" },
      decision: { reason_codes: ["assistant_not_current_work"] },
    };
    const picked = pickAbsenteeInboxRows([spoken, tool]);
    assert.equal(picked.live, spoken);
    assert.equal(picked.visible, spoken);
    const onlyTool = pickAbsenteeInboxRows([tool]);
    assert.equal(onlyTool.live, undefined);
    assert.equal(onlyTool.visible, undefined);
  });

  it("maps DSH turn/end to absentee exit, not an assistant face", () => {
    const working = waitFromAbsentee({
      prompts: [],
      transcript: { kind: "assistant", text: "done", activity: "working" },
    });
    assert.equal(working.state, "running");

    const openTurn = waitFromAbsentee({
      prompts: [],
      transcript: {
        kind: "assistant",
        text: "Looking now.",
        turn: { state: "open" },
      },
    });
    assert.equal(openTurn.state, "running");

    const spoken = waitFromAbsentee({
      prompts: [],
      transcript: { kind: "assistant", text: "The travel request is approved." },
    });
    assert.equal(spoken.state, "running");

    const ended = waitFromAbsentee({
      prompts: [],
      transcript: {
        kind: "assistant",
        text: "The travel request is approved.",
        turn: { state: "ended", ok: true, reason: "completed" },
        usage: { output_tokens: 9 },
      },
    });
    assert.equal(ended.state, "exited");
    assert.equal(ended.ok, true);
    assert.equal(ended.result.summary, "The travel request is approved.");
    assert.equal(ended.result.usage, undefined);

    const failed = waitFromAbsentee({
      prompts: [],
      transcript: {
        kind: "assistant",
        text: "provider down",
        turn: { state: "ended", ok: false, reason: "error" },
      },
    });
    assert.equal(failed.state, "exited");
    assert.equal(failed.ok, false);
    assert.deepEqual(failed.result, { summary: "provider down", kind: "error", reason: "provider down" });

    const onlyOurAsk = waitFromAbsentee({
      prompts: [],
      transcript: { kind: "user", text: "please handle" },
    });
    assert.equal(onlyOurAsk.state, "running");

    const followUp = waitFromAbsentee({
      prompts: [],
      transcript: {
        kind: "user",
        text: "客户端工具已经返回结果。",
        turn: { state: "ended", ok: true },
      },
    });
    assert.equal(followUp.state, "exited");
    assert.equal(followUp.result, undefined);

    const waiting = waitFromAbsentee({
      prompts: [{ prompt_id: "p1", presentation: "choice", questions: [] }],
      transcript: { kind: "assistant", text: "Need a choice." },
    });
    assert.equal(waiting.state, "waiting_human");

    const dead = waitFromAbsentee({
      prompts: [],
      transcript: { kind: "user", text: "please handle" },
      alive: false,
    });
    assert.equal(dead.state, "exited");
    assert.equal(dead.ok, false);
    assert.equal(dead.result, undefined);

    const promptAsFailure = waitFromAbsentee({
      prompts: [],
      transcript: {
        kind: "user",
        text: "帮我跟进下研发群",
        turn: { state: "ended", ok: false, reason: "the stall detector cut the stream: no activity for 90000 ms" },
      },
    });
    assert.equal(promptAsFailure.result.reason, "the stall detector cut the stream: no activity for 90000 ms");
    assert.equal(promptAsFailure.result.summary, "the stall detector cut the stream: no activity for 90000 ms");
  });

  it("hides bound absentee sysout that is not the source session", () => {
    const hidden = hiddenExecutorThreadIds(
      [{ thread_id: "chat-src:t1" }],
      [{ agent_thread_id: "exec:session-9" }, { agent_thread_id: "chat-src:t1" }],
    );
    assert.equal(hidden.has("exec:session-9"), true);
    assert.equal(hidden.has("chat-src:t1"), false);
  });
});

describe("work face", () => {
  it("exposes startup uncertainty and clears it on dismissal", () => {
    const run = {
      executor_type: "session", status: "waiting_human", start_state: "uncertain",
      updated_at: "2026-08-24T00:00:00.000Z",
    };
    const item = { id: "w1", status: "waiting_human" };
    assert.equal(workFaceOf(item, undefined, run).start_state, "uncertain");
    assert.equal(workFaceOf(item).version, 0);
    assert.equal(workFaceOf({ ...item, status: "skipped" }, undefined,
      cancelWorkRun(run, "2026-08-24T00:01:00.000Z")).start_state, undefined);
  });

  it("atomically reserves memory starts and refuses stale or occupied claims", async () => {
    const store = new MemoryWorkStore();
    const now = "2026-08-24T00:00:00.000Z";
    const recipe = { ...makeRecipe("r1", { record_class: "task" }), org_id: "local-owner" };
    await store.putRecipe(recipe);
    const item = {
      id: "w1", org_id: recipe.org_id, recipe_id: recipe.id, thread_id: "feishu:oc_1",
      unit_key: "task-1", record_class: "task", thread_facet: "ticket", status: "open",
      created_at: now, updated_at: now,
    };
    assert.equal((await store.createWorkItem({
      item, recipe, expected_recipe: null,
    })).outcome, "applied");
    const input = {
      run: {
        id: "run-1", org_id: recipe.org_id, recipe_id: recipe.id, work_item_id: item.id,
        executor_type: "session", status: "running", start_state: "pending",
        created_at: now, updated_at: now,
      },
      max_concurrent: 1,
    };
    const claims = await Promise.all(Array.from({ length: 10 }, (_, index) =>
      store.claimWorkRunStart({ ...input, run: { ...input.run, id: `run-${index}` } })));
    assert.equal(claims.filter(Boolean).length, 1);
    assert.equal((await store.getWorkItem(item.org_id, item.id)).status, "running");
    assert.equal((await store.getActiveWorkRun(item.org_id, item.id)).start_state, "pending");
    const savedRecipe = await store.getRecipe(recipe.org_id, recipe.id);
    assert.equal((await store.createWorkItem({
      item: { ...item, id: "w2", unit_key: "task-2" },
      recipe: savedRecipe, expected_recipe: savedRecipe,
    })).outcome, "applied");
    assert.equal(await store.claimWorkRunStart({
      ...input, run: { ...input.run, id: "run-2-new", work_item_id: "w2" },
    }), false);
    assert.equal((await store.getWorkItem(item.org_id, "w2")).status, "open");
    const secondItem = await store.getWorkItem(item.org_id, "w2");
    const command = {
      org_id: item.org_id, work_item_id: secondItem.id, expected_version: secondItem.version,
      command_id: "manual-start-1", issued_at: now,
    };
    const commandRun = {
      ...input.run, id: "run-command", work_item_id: secondItem.id,
    };
    assert.equal(await store.claimWorkRunStart({
      run: commandRun, expected_item: secondItem, expected_version: secondItem.version,
      command_id: command.command_id, issued_at: command.issued_at,
    }), true);
    assert.equal((await store.getWorkRunStartReplay(command)).run.id, commandRun.id);
    assert.equal(await store.claimWorkRunStart({
      run: { ...commandRun, id: "run-command-retry" },
      expected_item: secondItem, expected_version: secondItem.version,
      command_id: command.command_id, issued_at: command.issued_at,
    }), false);
    assert.equal((await store.getWorkRunStartReplay({
      ...command, expected_version: command.expected_version + 1,
    })).outcome, "conflict");
  });

  it("refuses a start prepared from a stale recipe snapshot", async () => {
    const store = new MemoryWorkStore();
    const now = "2026-08-24T00:00:00.000Z";
    const recipe = { ...makeRecipe("r1", { record_class: "task" }), org_id: "local-owner" };
    const item = {
      id: "w1", org_id: recipe.org_id, recipe_id: recipe.id, thread_id: "feishu:oc_1",
      unit_key: "task-1", record_class: "task", thread_facet: "ticket", status: "open",
      created_at: now, updated_at: now,
    };
    const run = {
      id: "run-1", org_id: recipe.org_id, recipe_id: recipe.id, work_item_id: item.id,
      executor_type: "session", status: "running", start_state: "pending",
      created_at: now, updated_at: now,
    };
    assert.equal((await store.createWorkItem({
      item, recipe, expected_recipe: null,
    })).outcome, "applied");
    await store.putRecipe({ ...recipe, name: "Updated recipe", updated_at: "2026-08-25T00:00:00.000Z" });

    assert.equal(await store.claimWorkRunStart({ run, expected_recipe: recipe }), false);
    assert.equal(await store.getWorkItem(item.org_id, item.id).then((saved) => saved.status), "open");
    assert.equal(await store.getActiveWorkRun(item.org_id, item.id), null);
  });

  it("keeps the reserved run configuration after recipe edits", async () => {
    const store = new MemoryWorkStore();
    const now = "2026-08-24T00:00:00.000Z";
    const recipe = {
      ...makeRecipe("r1", { record_class: "task" }),
      org_id: "local-owner",
      executor_config: { prompt: "Original", limits: { retries: 2 } },
    };
    const item = {
      id: "w1", org_id: recipe.org_id, recipe_id: recipe.id, thread_id: "feishu:oc_1",
      unit_key: "task-1", record_class: "task", thread_facet: "ticket", status: "open",
      created_at: now, updated_at: now,
    };
    const run = {
      id: "run-1", org_id: recipe.org_id, recipe_id: recipe.id, work_item_id: item.id,
      executor_type: "session", executor_config: recipe.executor_config, include_context: true,
      status: "running", start_state: "pending", created_at: now, updated_at: now,
    };
    assert.equal((await store.createWorkItem({
      item, recipe, expected_recipe: null,
    })).outcome, "applied");
    assert.equal(await store.claimWorkRunStart({ run, expected_recipe: recipe }), true);
    await store.putRecipe({
      ...recipe, executor_config: { prompt: "Changed", limits: { retries: 1 } },
      include_context: false, updated_at: "2026-08-25T00:00:00.000Z",
    });

    const savedRun = await store.getWorkRun(recipe.org_id, run.id);
    assert.deepEqual(savedRun.executor_config, recipe.executor_config);
    assert.equal(savedRun.include_context, true);
    const bound = await store.checkpointWorkRunStart({
      expected_item: await store.getWorkItem(item.org_id, item.id),
      expected_run: savedRun,
      kind: "bound",
      external_run_id: "executor-run-1",
      agent_thread_id: "executor:thread-1",
      now: "2026-08-25T00:00:00.000Z",
    });
    assert.equal(bound.outcome, "applied");
    assert.deepEqual(bound.run.executor_config, recipe.executor_config);
    assert.equal(bound.run.include_context, true);
    assert.deepEqual(await store.getWorkRun(recipe.org_id, run.id), bound.run);
  });

  it("exposes the run summary on the inbox face", () => {
    const face = workFaceOf(
      {
        id: "work-1",
        org_id: "local-owner",
        thread_id: "crm:order:1",
        unit_key: "job:1",
        record_class: "task",
        thread_facet: "ticket",
        status: "done",
        recipe_id: "recipe-1",
        created_at: "2026-08-27T00:00:00.000Z",
        updated_at: "2026-08-27T00:00:00.000Z",
      },
      { can_write_back: true, executor_type: "dsh" },
      {
        executor_type: "dsh",
        agent_thread_id: "dsh:session-1",
        result: { summary: "  审核不通过：地区不符  " },
      },
    );
    assert.equal(face.has_result, true);
    assert.equal(face.result_summary, "审核不通过：地区不符");
    assert.equal(face.can_write_back, true);
  });

  it("exposes the delivery ledger on the inbox face", () => {
    const delivery = enqueueWriteBack({
      org_id: "local-owner",
      work_item_id: "work-1",
      recipe_id: "recipe-1",
      kind: "push",
      unit_key: "job:1",
      payload: { summary: "审核不通过：地区不符" },
      now: "2026-08-27T00:00:00.000Z",
    });
    const face = workFaceOf(
      {
        id: "work-1",
        org_id: "local-owner",
        thread_id: "crm:order:1",
        unit_key: "job:1",
        record_class: "task",
        thread_facet: "ticket",
        status: "open",
        recipe_id: "recipe-1",
        created_at: "2026-08-27T00:00:00.000Z",
        updated_at: "2026-08-27T00:00:00.000Z",
      },
      { can_write_back: true, executor_type: "dsh" },
      null,
      delivery,
    );
    assert.equal(face.delivery?.status, "queued");
    assert.equal(face.delivery?.write_back, "pending");
  });
});

describe("work delivery", () => {
  const now = "2026-08-27T00:00:00.000Z";

  function queued() {
    return enqueueWriteBack({
      org_id: "local-owner",
      work_item_id: "work-1",
      recipe_id: "recipe-1",
      kind: "push",
      unit_key: "evt-1",
      event_id: "evt-1",
      payload: { summary: "审核不通过：地区不符" },
      now,
    });
  }

  function seedTestWorkItem(store, item) {
    store.items.set(item.id, structuredClone(item));
    return structuredClone(item);
  }

  function seedTestWorkDelivery(store, delivery) {
    const saved = { ...delivery, version: delivery.version ?? 0 };
    store.deliveries.set(saved.id, structuredClone(saved));
    return structuredClone(saved);
  }

  it("reuses one outbox row and snapshots the payload", () => {
    const first = queued();
    const again = enqueueWriteBack({
      org_id: first.org_id,
      work_item_id: first.work_item_id,
      recipe_id: first.recipe_id,
      kind: "push",
      unit_key: first.unit_key,
      payload: { summary: "second" },
      now,
      existing: first,
    });
    assert.equal(again.id, first.id);
    assert.equal(again.payload.summary, "second");
    assert.equal(shouldFlushDelivery(first, now), true);
    assert.equal(
      first.idempotency_key,
      writeBackIdempotencyKey(first.work_item_id, first.payload),
    );
    assert.equal(
      writeBackIdempotencyKey(first.work_item_id, first.payload),
      writeBackIdempotencyKey(first.work_item_id, {
        summary: first.payload.summary,
      }),
    );
    assert.notEqual(again.idempotency_key, first.idempotency_key);
    const sent = deliveryRecordReceipt(
      deliveryClaimSend(queued(), now),
      { accepted: true, rpc_id: "rpc-1" },
      now,
    );
    const same = enqueueWriteBack({
      org_id: sent.org_id,
      work_item_id: sent.work_item_id,
      recipe_id: sent.recipe_id,
      kind: "push",
      unit_key: sent.unit_key,
      payload: sent.payload,
      now: "2026-08-27T10:00:01.000Z",
      existing: sent,
    });
    assert.equal(same.status, "write_back");
    assert.equal(same.attempts, 1);
    assert.deepEqual(same.channel_receipt, { accepted: true, rpc_id: "rpc-1" });
    assert.equal(same.idempotency_key, sent.idempotency_key);
    const claimed = deliveryClaimSend(queued(), now);
    const timedOut = deliverySendTimedOut(claimed, now);
    assert.equal(timedOut.attempts, 1);
    assert.equal(timedOut.status, "uncertain");
    assert.equal(timedOut.lease_expires_at, undefined);
    assert.equal(shouldFlushDelivery(timedOut, now), false);
    assert.throws(() => deliveryRetryNow(timedOut, now), /reconciliation/);
  });

  it("increments delivery versions when dismissing work", async () => {
    const store = new MemoryWorkStore();
    const recipe = makeRecipe("dismiss-work-recipe", { record_class: "task" });
    const item = {
      id: "dismiss-work",
      org_id: "local-owner",
      recipe_id: recipe.id,
      thread_id: "source:room",
      unit_key: "evt-dismiss",
      record_class: "task",
      thread_facet: "ticket",
      status: "open",
      created_at: now,
      updated_at: now,
    };
    const created = await store.createWorkItem({ item, recipe, expected_recipe: null });
    assert.equal(created.outcome, "applied");
    const run = {
      id: "dismiss-run",
      org_id: item.org_id,
      work_item_id: item.id,
      recipe_id: recipe.id,
      executor_type: "exec",
      status: "running",
      start_state: "pending",
      write_back_required: true,
      write_back_target: { installation_id: "sender-1", source: "source", target: "results" },
      trigger_kind: "push",
      created_at: now,
      updated_at: now,
    };
    assert.equal(await store.claimWorkRunStart({ run, expected_recipe: recipe }), true);
    const started = await store.checkpointWorkRunStart({
      expected_item: await store.getWorkItem(item.org_id, item.id),
      expected_run: await store.getWorkRun(item.org_id, run.id),
      kind: "submitted",
      external_run_id: "dismiss-executor-run",
      now,
    });
    assert.equal(started.outcome, "applied");
    const completed = await store.commitWorkObservation({
      expected_item: started.item,
      expected_run: started.run,
      handle: {
        external_run_id: "dismiss-executor-run",
        status: "completed",
        result: { summary: "Completed result" },
      },
      can_write_back: true,
      trigger_kind: "push",
      now: "2026-08-27T00:00:01.000Z",
    });
    assert.equal(completed.outcome, "applied");
    const delivery = await store.getWorkDeliveryByItem(item.org_id, item.id);
    assert.ok(delivery);

    const result = await store.dismissWorkItem({
      expected_item: completed.transition.item,
      now: "2026-08-27T00:01:00.000Z",
    });

    assert.equal(result.outcome, "applied");
    assert.equal(result.deliveries[0].version, delivery.version + 1);
    assert.equal((await store.getWorkDelivery(item.org_id, delivery.id)).version, delivery.version + 1);
  });

  it("increments delivery versions when an observation updates a legacy delivery", async () => {
    const store = new MemoryWorkStore();
    const recipe = makeRecipe("delivery-observation", { record_class: "task" });
    const item = {
      id: "observed-work",
      org_id: recipe.org_id,
      recipe_id: recipe.id,
      thread_id: "source:observed-room",
      unit_key: "evt-observed",
      record_class: "task",
      thread_facet: "ticket",
      status: "open",
      created_at: now,
      updated_at: now,
    };
    assert.equal((await store.createWorkItem({
      item, recipe, expected_recipe: null,
    })).outcome, "applied");
    const run = {
      id: "observed-run",
      org_id: recipe.org_id,
      recipe_id: recipe.id,
      work_item_id: item.id,
      executor_type: "exec",
      status: "running",
      start_state: "pending",
      created_at: now,
      updated_at: now,
    };
    assert.equal(await store.claimWorkRunStart({ run }), true);
    const submitted = await store.checkpointWorkRunStart({
      expected_item: await store.getWorkItem(item.org_id, item.id),
      expected_run: await store.getWorkRun(item.org_id, run.id),
      kind: "submitted",
      external_run_id: "executor-run",
      now,
    });
    assert.equal(submitted.outcome, "applied");
    const delivery = seedTestWorkDelivery(store, {
      ...queued(),
      work_item_id: item.id,
      recipe_id: recipe.id,
      unit_key: item.unit_key,
    });

    const result = await store.commitWorkObservation({
      expected_item: submitted.item,
      expected_run: submitted.run,
      handle: {
        external_run_id: "executor-run",
        status: "completed",
        result: { summary: "Completed" },
      },
      can_write_back: true,
      trigger_kind: "push",
      now: "2026-08-27T00:01:00.000Z",
    });

    assert.equal(result.outcome, "applied");
    assert.equal((await store.getWorkDelivery(item.org_id, delivery.id)).version, delivery.version + 1);
  });

  it("replays an audited memory delivery retry without reapplying it", async () => {
    const store = new MemoryWorkStore();
    const item = {
      id: "work-1",
      org_id: "local-owner",
      thread_id: "source:room",
      unit_key: "evt-1",
      record_class: "task",
      thread_facet: "ticket",
      status: "done",
      version: 4,
      created_at: now,
      updated_at: now,
    };
    seedTestWorkItem(store, item);
    const failed = { ...queued(), status: "dead", write_back: "failed", attempts: 3 };
    seedTestWorkDelivery(store, failed);
    const command = {
      org_id: item.org_id,
      delivery_id: failed.id,
      kind: "retry",
      expected_delivery: {
        id: failed.id,
        version: failed.version ?? 0,
        status: failed.status,
        write_back: failed.write_back,
        attempts: failed.attempts,
      },
      expected_item_version: item.version,
      command_id: "retry-command-1",
      issued_at: now,
      now,
    };

    const applied = await store.transitionWorkDelivery(command);
    assert.equal(applied.outcome, "applied");
    assert.equal(applied.delivery.status, "queued");
    assert.equal(applied.delivery.version, (failed.version ?? 0) + 1);
    const replay = await store.transitionWorkDelivery(command);
    assert.equal(replay.outcome, "replayed");
    assert.equal(replay.delivery.id, failed.id);
    assert.equal(replay.delivery.status, "queued");
    assert.equal(replay.delivery.version, applied.delivery.version);
    assert.equal((await store.getWorkDelivery(item.org_id, failed.id)).version, applied.delivery.version);
    const conflict = await store.transitionWorkDelivery({
      ...command,
      expected_item_version: item.version + 1,
    });
    assert.equal(conflict.outcome, "conflict");
  });

  it("audits manual delivery reconciliation without inventing receipts or reviving dismissed work", async () => {
    const store = new MemoryWorkStore();
    const item = (id, status = "done") => ({
      id,
      org_id: "local-owner",
      thread_id: `source:${id}`,
      unit_key: id,
      record_class: "task",
      thread_facet: "ticket",
      status,
      version: 4,
      created_at: now,
      updated_at: now,
    });
    const uncertain = (workItem) => ({
      ...enqueueWriteBack({
        org_id: workItem.org_id,
        work_item_id: workItem.id,
        recipe_id: "recipe-1",
        kind: "push",
        unit_key: workItem.unit_key,
        payload: { summary: "Completed result" },
        now,
      }),
      status: "uncertain",
      last_error: "acceptance unknown",
    });
    const sentItem = item("work-sent");
    const sentDelivery = uncertain(sentItem);
    seedTestWorkItem(store, sentItem);
    seedTestWorkDelivery(store, sentDelivery);
    const sentCommand = {
      org_id: sentItem.org_id,
      delivery_id: sentDelivery.id,
      kind: "reconcile",
      resolution: "sent",
      expected_delivery: {
        id: sentDelivery.id,
        version: sentDelivery.version ?? 0,
        status: "uncertain",
        write_back: "pending",
        attempts: sentDelivery.attempts,
      },
      expected_item_version: sentItem.version,
      command_id: "reconcile-sent",
      issued_at: now,
      now,
    };
    const sent = await store.transitionWorkDelivery(sentCommand);
    assert.equal(sent.outcome, "applied");
    assert.equal(sent.delivery.status, "acked");
    assert.equal(sent.delivery.write_back, "sent");
    assert.equal(sent.delivery.channel_receipt, undefined);
    assert.equal((await store.transitionWorkDelivery(sentCommand)).outcome, "replayed");
    assert.equal((await store.transitionWorkDelivery({
      ...sentCommand,
      resolution: "not_sent",
    })).outcome, "conflict");

    const retryItem = item("work-retry");
    const retryDelivery = uncertain(retryItem);
    seedTestWorkItem(store, retryItem);
    seedTestWorkDelivery(store, retryDelivery);
    const notSent = await store.transitionWorkDelivery({
      ...sentCommand,
      delivery_id: retryDelivery.id,
      expected_delivery: {
        id: retryDelivery.id,
        version: retryDelivery.version ?? 0,
        status: "uncertain",
        write_back: "pending",
        attempts: retryDelivery.attempts,
      },
      resolution: "not_sent",
      command_id: "reconcile-not-sent",
    });
    assert.equal(notSent.outcome, "applied");
    assert.equal(notSent.delivery.status, "queued");
    assert.equal(notSent.delivery.idempotency_key, retryDelivery.idempotency_key);

    const dismissedItem = item("work-dismissed", "skipped");
    const dismissedDelivery = uncertain(dismissedItem);
    seedTestWorkItem(store, dismissedItem);
    seedTestWorkDelivery(store, dismissedDelivery);
    const dismissed = await store.transitionWorkDelivery({
      ...sentCommand,
      delivery_id: dismissedDelivery.id,
      expected_delivery: {
        id: dismissedDelivery.id,
        version: dismissedDelivery.version ?? 0,
        status: "uncertain",
        write_back: "pending",
        attempts: dismissedDelivery.attempts,
      },
      resolution: "not_sent",
      command_id: "reconcile-dismissed",
    });
    assert.equal(dismissed.outcome, "applied");
    assert.equal(dismissed.delivery.status, "acked");
    assert.equal(dismissed.delivery.write_back, "skipped");

    const receiptItem = item("work-receipt");
    const receiptDelivery = {
      ...uncertain(receiptItem),
      channel_receipt: { accepted: true, rpc_id: "receipt-1" },
    };
    seedTestWorkItem(store, receiptItem);
    seedTestWorkDelivery(store, receiptDelivery);
    const receiptConflict = await store.transitionWorkDelivery({
      ...sentCommand,
      delivery_id: receiptDelivery.id,
      expected_delivery: {
        id: receiptDelivery.id,
        version: receiptDelivery.version ?? 0,
        status: "uncertain",
        write_back: "pending",
        attempts: receiptDelivery.attempts,
      },
      command_id: "reconcile-receipt",
    });
    assert.equal(receiptConflict.outcome, "conflict");
  });

  it("marks expired sends uncertain instead of requeuing an unknown external request", () => {
    let delivery = deliveryClaimSend(queued(), now);
    assert.equal(delivery.status, "write_back");
    assert.equal(shouldFlushDelivery(delivery, now), false);
    const later = new Date(Date.parse(delivery.lease_expires_at) + 1).toISOString();
    const reclaimed = reclaimDeliveryLease(delivery, later);
    assert.equal(reclaimed.status, "uncertain");
    assert.equal(shouldFlushDelivery(delivery, later), false);
  });

  it("acks a sent write-back and dead-letters after three send failures", () => {
    let delivery = deliveryClaimSend(queued(), now);
    delivery = deliveryAcked(delivery, "sent", now);
    assert.equal(delivery.status, "acked");
    assert.equal(delivery.write_back, "sent");
    assert.equal(shouldFlushDelivery(delivery, now), false);

    delivery = deliveryClaimSend(queued(), now);
    delivery = deliveryWriteBackFailed(delivery, "no prompt", now);
    assert.equal(delivery.status, "write_back");
    assert.equal(delivery.write_back, "failed");
    assert.equal(deliveryNeedsAttention(delivery), true);
    assert.equal(shouldFlushDelivery(delivery, now), false);
    assert.equal(shouldFlushDelivery(delivery, delivery.next_retry_at), true);

    delivery = deliveryClaimSend(deliveryRetryNow(delivery, "2026-08-27T00:01:00.000Z"), "2026-08-27T00:01:00.000Z");
    delivery = deliveryWriteBackFailed(delivery, "no prompt", "2026-08-27T00:01:00.000Z");
    delivery = deliveryClaimSend(deliveryRetryNow(delivery, "2026-08-27T00:10:00.000Z"), "2026-08-27T00:10:00.000Z");
    delivery = deliveryWriteBackFailed(delivery, "no prompt", "2026-08-27T00:10:00.000Z");
    assert.equal(delivery.attempts, WORK_DELIVERY_MAX_ATTEMPTS);
    assert.equal(delivery.status, "dead");
    assert.equal(isDeadLetter(delivery), true);
    assert.equal(deliveryFaceOf(delivery)?.status, "dead");
    assert.equal(deliveryAbandoned(delivery, now).write_back, "skipped");
  });
});

describe("dismiss vs handle commit", () => {
  it("does not treat a leftover thread_status as working", () => {
    const leftover = transcriptFromAbsenteeLive({
      liveKind: "system",
      visibleKind: "assistant",
      visibleText: "Approved.",
    });
    assert.equal(leftover.activity, undefined);
    assert.equal(leftover.text, "Approved.");
    assert.equal(
      waitFromAbsentee({ prompts: [], transcript: leftover }).state,
      "running",
    );

    const working = transcriptFromAbsenteeLive({
      liveKind: "system",
      liveActivity: "working",
      visibleKind: "assistant",
      visibleText: "Looking.",
    });
    assert.equal(working.activity, "working");
    assert.equal(working.turn.state, "open");
  });

  it("keeps running when a user line was sent after the last turn end", () => {
    const resumed = transcriptFromAbsenteeLive({
      liveKind: "system",
      liveTurn: { state: "ended", ok: true },
      liveAt: "2026-12-26T01:55:00.000Z",
      visibleKind: "user",
      visibleText: "客户端工具已经返回结果。",
      visibleAt: "2026-12-26T01:55:05.000Z",
    });
    assert.equal(resumed.turn, undefined);
    assert.equal(waitFromAbsentee({ prompts: [], transcript: resumed }).state, "running");

    const silent = transcriptFromAbsenteeLive({
      liveKind: "system",
      liveTurn: { state: "ended", ok: true },
      liveAt: "2026-12-26T01:55:10.000Z",
      visibleKind: "user",
      visibleText: "客户端工具已经返回结果。",
      visibleAt: "2026-12-26T01:55:05.000Z",
    });
    const ended = waitFromAbsentee({ prompts: [], transcript: silent });
    assert.equal(ended.state, "exited");
    assert.equal(ended.result, undefined);
  });

  it("cancels an inferior without mapping it to failed", () => {
    const now = "2026-08-25T02:00:00.000Z";
    const cancelled = cancelWorkRun(
      { id: "run-1", status: "running", updated_at: "2026-08-25T01:00:00.000Z" },
      now,
    );
    assert.equal(cancelled.status, "cancelled");
    assert.equal(cancelled.updated_at, now);
    assert.equal(workStatusFromRun("cancelled"), "skipped");
    assert.equal(shouldRefreshActiveRun("skipped"), false);
    assert.equal(shouldRefreshActiveRun("running"), true);
    assert.equal(
      shouldWriteBackHandle({ status: "completed", result: { summary: "ok" } }, true),
      true,
    );
    assert.equal(
      shouldWriteBackHandle({ status: "completed", result: { summary: "ok" } }, false),
      false,
    );
    assert.equal(shouldWriteBackHandle({ status: "completed" }, true), true);
  });
});

describe("write-back prompt match", () => {
  const orderPrompt = {
    prompt_id: "crm:audit:1",
    presentation: "approval",
    questions: [
      {
        id: "decision",
        prompt: "review",
        options: [{ label: "APPROVED" }, { label: "REJECTED" }],
      },
    ],
  };

  it("maps an exact option label or first-line conclusion", () => {
    assert.deepEqual(matchWriteBackPrompt([orderPrompt], "REJECTED"), {
      prompt_id: "crm:audit:1",
      answers: [{ id: "decision", selected: ["REJECTED"] }],
    });
    assert.deepEqual(matchWriteBackPrompt([orderPrompt], "REJECTED\n地区不符"), {
      prompt_id: "crm:audit:1",
      answers: [{ id: "decision", selected: ["REJECTED"] }],
      comment: "地区不符",
    });
    assert.equal(
      matchWriteBackPrompt(
        [orderPrompt],
        "不通过\n地区不符",
        (label) => (label === "REJECTED" ? ["REJECTED", "不通过"] : [label]),
      ).answers[0].selected[0],
      "REJECTED",
    );
  });

  it("puts the why line on comment without replacing the selected option", () => {
    const opsPrompt = {
      prompt_id: "crm:ops:task-1",
      presentation: "choice",
      questions: [
        {
          id: "decision",
          prompt: "scene",
          options: [{ label: "REAL_HUMAN" }, { label: "NEED_QUOTE_BRIEF" }],
        },
      ],
    };
    assert.deepEqual(
      matchWriteBackPrompt(
        [opsPrompt],
        "REAL_HUMAN\nwhy: 报价在附件，正文无数，核不出。",
      ),
      {
        prompt_id: "crm:ops:task-1",
        answers: [{ id: "decision", selected: ["REAL_HUMAN"] }],
        comment: "报价在附件，正文无数，核不出。",
      },
    );
  });

  it("does not infer a conclusion from narrative text", () => {
    assert.equal(matchWriteBackPrompt([orderPrompt], "通过"), undefined);
    assert.equal(matchWriteBackPrompt([orderPrompt], "不通过\n地区不符"), undefined);
    assert.equal(
      matchWriteBackPrompt([orderPrompt], "审核结果：**不通过**\n地区不符"),
      undefined,
    );
    assert.equal(
      matchWriteBackPrompt([orderPrompt], "达人通过了粉丝门槛，但语种不通过"),
      undefined,
    );
    assert.equal(matchWriteBackPrompt([orderPrompt], "重新审查后审核通过"), undefined);
    assert.equal(matchWriteBackPrompt([orderPrompt], "未通过"), undefined);
    assert.equal(matchWriteBackPrompt([orderPrompt], "不建议通过"), undefined);
    assert.equal(matchWriteBackPrompt([{
      ...orderPrompt,
      questions: [{ ...orderPrompt.questions[0], read_only: true }],
    }], "REJECTED"), undefined);
    assert.equal(matchWriteBackPrompt([{
      ...orderPrompt,
      questions: [{ prompt: "review", options: orderPrompt.questions[0].options }],
    }], "REJECTED"), undefined);
  });
});

describe("executor registry", () => {
  it("registers catalog without channel names in the kernel", () => {
    const registry = new MemoryExecutorRegistry();
    registry.register({
      executor_type: "exec",
      capabilities: () => ({ start: true, resume: true, status: true }),
      catalog: () => ({ executor_type: "exec", label: "Exec", fields: [] }),
      start: async () => ({ external_run_id: "1", status: "running" }),
      resume: async () => ({ external_run_id: "1", status: "completed" }),
      status: async () => ({ external_run_id: "1", status: "running" }),
    });
    assert.equal(registry.catalog()[0].executor_type, "exec");
    const evidence = formatWorkEvidence({
      thread_id: "chat-src:t1",
      record_class: "utterance",
      thread_facet: "chat",
      source: "chat-src",
      text: "please handle",
    });
    assert.match(evidence, /please handle/);
    assert.equal(isExecutorSysoutBody(evidence), true);
    assert.equal(
      isExecutorSysoutBody(
        "我是CEO，请站在我的角度去回复对方消息。\n\nWORK\nWork item feishu:oc_1\nrecord_class=utterance",
      ),
      true,
    );
    assert.equal(isExecutorSysoutBody("只用一句话回复：pong"), false);
    assert.equal(
      formatThreadContext([
        { speaker: "熊峰", text: "先看上周的单" },
        { speaker: "user", text: "按上次说的办" },
      ]),
      "熊峰: 先看上周的单\n\nuser: 按上次说的办",
    );
    assert.deepEqual(
      selectThreadEvidenceLines([
        { speaker: "A", text: "hello" },
        { tombstone: true, text: "gone" },
        { status: true, text: "working" },
        { working: true, text: "Looking" },
        { speaker: "B", text: "  " },
        { speaker: "B", text: "please handle" },
      ]),
      [
        { speaker: "A", text: "hello" },
        { speaker: "B", text: "please handle" },
      ],
    );
    const capped = selectThreadEvidenceLines(
      Array.from({ length: WORK_EVIDENCE_THREAD_LIMIT + 5 }, (_, index) => ({
        speaker: "user",
        text: `m${index}`,
      })),
    );
    assert.equal(capped.length, WORK_EVIDENCE_THREAD_LIMIT);
    assert.equal(capped[0].text, "m5");
    assert.equal(capped[capped.length - 1].text, `m${WORK_EVIDENCE_THREAD_LIMIT + 4}`);
    assert.equal(
      composeWorkEvidenceText({
        include_context: false,
        trigger_text: "latest ticket",
        head_text: "older head",
        thread_lines: [{ speaker: "A", text: "history" }],
      }),
      "latest ticket",
    );
    const split = composeWorkEvidenceText({
      include_context: true,
      trigger_text: "latest ticket",
      thread_lines: [
        { speaker: "A", text: "history" },
        { speaker: "B", text: "latest ticket" },
      ],
    });
    assert.match(split, /Treat <background> as established context/);
    assert.match(split, /<background>\nA: history\n<\/background>/);
    assert.match(split, /<current>\nB: latest ticket\n<\/current>/);
    assert.equal(split.includes("B: latest ticket\n\n"), false);
    const packed = packThreadEvidence({
      lines: [
        { speaker: "A", text: "old" },
        { speaker: "B", text: "new" },
      ],
      overflow: true,
    });
    assert.equal(packed.omitted, true);
    assert.match(packed.text, new RegExp(WORK_EVIDENCE_OMITTED.replace(/[[\]]/g, "\\$&")));
    assert.match(packed.text, /B: new/);
    const tight = budgetThreadEvidence(
      [
        { speaker: "A", text: "aaaa" },
        { speaker: "B", text: "bbbb" },
      ],
      12,
    );
    assert.equal(tight.omitted, 1);
    assert.deepEqual(tight.lines, [{ speaker: "B", text: "bbbb" }]);
    const oneHuge = budgetThreadEvidence(
      [{ speaker: "user", text: "x".repeat(WORK_EVIDENCE_CHAR_LIMIT + 50) }],
      20,
    );
    assert.equal(oneHuge.lines.length, 1);
    assert.ok(oneHuge.lines[0].text.length < 20);
    const overflowed = composeWorkEvidenceText({
      include_context: true,
      head_text: "the ticket",
      thread_overflow: true,
      thread_lines: [{ speaker: "A", text: "recent" }],
    });
    assert.match(overflowed, new RegExp(WORK_EVIDENCE_OMITTED.replace(/[[\]]/g, "\\$&")));
    assert.match(overflowed, /<background>[\s\S]*A: recent/);
    assert.match(overflowed, /<current>\nuser: the ticket\n<\/current>$/);
    assert.match(
      composeWorkEvidenceText({
        include_context: true,
        head_text: "the ticket",
        thread_lines: [{ speaker: "A", text: "recent" }],
      }),
      /<current>\nuser: the ticket\n<\/current>$/,
    );
    assert.equal(
      composeWorkEvidenceText({
        include_context: true,
        thread_lines: [
          { speaker: "A", text: "history" },
          { speaker: "B", text: "later" },
        ],
      }),
      "A: history\n\nB: later",
    );
    const filePack = composeWorkConversation({
      include_context: true,
      trigger_text: "latest ticket",
      thread_lines: [
        { speaker: "A", text: "history" },
        { speaker: "B", text: "latest ticket" },
      ],
    });
    assert.equal(filePack.background, "A: history");
    assert.equal(filePack.current_line, "B: latest ticket");
    assert.equal(filePack.omitted, false);
    const omittedRe = new RegExp(WORK_EVIDENCE_OMITTED.replace(/[[\]]/g, "\\$&"));
    const midHistory = Array.from(
      { length: WORK_EVIDENCE_THREAD_LIMIT + 5 },
      (_, index) => ({ speaker: "user", text: `older-${index}` }),
    );
    const mid = composeWorkConversation({
      include_context: true,
      trigger_text: "do it",
      thread_lines: [...midHistory, { speaker: "user", text: "do it" }],
    });
    assert.equal(mid.omitted, false);
    assert.equal(mid.background.includes(WORK_EVIDENCE_OMITTED), false);
    assert.match(mid.inline_text, omittedRe);
    const midFiles = composeWorkspaceInstructionFiles({
      background: mid.background,
      omitted: mid.omitted,
    });
    assert.equal(
      (midFiles[WORK_CONVERSATION_FILENAME] ?? midFiles[WORK_AGENTS_FILENAME] ?? "").includes(
        WORK_EVIDENCE_OMITTED,
      ),
      false,
    );
    const fileOmitted = composeWorkConversation({
      include_context: true,
      trigger_text: "do it",
      thread_overflow: true,
      thread_lines: [
        { speaker: "A", text: `kept ${"y".repeat(WORK_AGENTS_INLINE_LIMIT)}` },
        { speaker: "user", text: "do it" },
      ],
    });
    assert.equal(fileOmitted.omitted, true);
    assert.match(fileOmitted.background, omittedRe);
    const overflowFiles = composeWorkspaceInstructionFiles({
      background: fileOmitted.background,
      omitted: fileOmitted.omitted,
    });
    const stamped =
      overflowFiles[WORK_CONVERSATION_FILENAME] ?? overflowFiles[WORK_AGENTS_FILENAME] ?? "";
    assert.equal(stamped.split(WORK_EVIDENCE_OMITTED).length - 1, 1);
    assert.equal(WORK_FILE_THREAD_LIMIT > WORK_EVIDENCE_THREAD_LIMIT, true);
    const small = composeWorkspaceInstructionFiles({
      background: "A: history",
    });
    assert.equal(small[WORK_CONVERSATION_FILENAME], undefined);
    assert.match(small[WORK_AGENTS_FILENAME], /## Prior turns/);
    assert.match(small[WORK_AGENTS_FILENAME], /A: history/);
    const large = composeWorkspaceInstructionFiles({
      background: "x".repeat(WORK_AGENTS_INLINE_LIMIT + 1),
    });
    assert.ok(large[WORK_CONVERSATION_FILENAME]);
    assert.match(large[WORK_AGENTS_FILENAME], /conversation\.md/);
    assert.equal(large[WORK_AGENTS_FILENAME].includes("xxxx"), false);
    assert.equal(
      composeWorkspaceTaskEvidence({ current_line: "B: latest ticket" }),
      "<current>\nB: latest ticket\n</current>",
    );
    assert.equal(WORK_CONVERSATION_FILENAME, "conversation.md");
  });
});

describe("bound prompt threads", () => {
  it("does not fall back to an older Agent while a newer open job is foreground", async () => {
    const store = new MemoryWorkStore();
    const recipe = makeRecipe("prompt-recipe", { record_class: "task" });
    await store.putRecipe(recipe);
    const threadId = "feishu:oc_1";
    const first = {
      id: "work-old", org_id: recipe.org_id, recipe_id: recipe.id, thread_id: threadId,
      unit_key: "task-old", record_class: "task", thread_facet: "ticket", status: "open",
      created_at: "2026-08-01T00:00:00.000Z", updated_at: "2026-08-01T00:00:00.000Z",
    };
    assert.equal((await store.createWorkItem({
      item: first, recipe, expected_recipe: null,
    })).outcome, "applied");
    const oldRun = {
      id: "run-old", org_id: recipe.org_id, recipe_id: recipe.id, work_item_id: first.id,
      executor_type: "session", status: "running", start_state: "pending",
      created_at: first.created_at, updated_at: first.updated_at,
    };
    assert.equal(await store.claimWorkRunStart({ run: oldRun, expected_recipe: recipe }), true);
    const bound = await store.checkpointWorkRunStart({
      expected_item: await store.getWorkItem(recipe.org_id, first.id),
      expected_run: await store.getWorkRun(recipe.org_id, oldRun.id),
      kind: "submitted",
      external_run_id: "external-old",
      agent_thread_id: "dsh:old",
      now: "2026-08-01T00:01:00.000Z",
    });
    assert.equal(bound.outcome, "applied");
    const second = {
      ...first,
      id: "work-new",
      unit_key: "task-new",
      created_at: "2026-08-02T00:00:00.000Z",
      updated_at: "2026-08-02T00:00:00.000Z",
    };
    assert.equal((await store.createWorkItem({
      item: second, recipe, expected_recipe: recipe,
    })).outcome, "applied");
    assert.deepEqual(await store.listBoundPromptThreads(recipe.org_id), []);
    const newRun = {
      ...oldRun,
      id: "run-new",
      work_item_id: second.id,
      created_at: second.created_at,
      updated_at: second.updated_at,
    };
    assert.equal(await store.claimWorkRunStart({ run: newRun, expected_recipe: recipe }), true);
    const current = await store.checkpointWorkRunStart({
      expected_item: await store.getWorkItem(recipe.org_id, second.id),
      expected_run: await store.getWorkRun(recipe.org_id, newRun.id),
      kind: "submitted",
      external_run_id: "external-new",
      agent_thread_id: "dsh:new",
      now: "2026-08-02T00:01:00.000Z",
    });
    assert.equal(current.outcome, "applied");
    assert.deepEqual(await store.listBoundPromptThreads(recipe.org_id), [
      { thread_id: threadId, agent_thread_id: "dsh:new" },
    ]);
  });
});

function makeRecipe(id, match, trigger = { kind: "push", coalesce: true }) {
  return {
    id,
    org_id: "local-owner",
    name: id,
    match,
    trigger,
    executor_type: "exec",
    executor_config: {},
    can_write_back: false,
    include_context: false,
    enabled: true,
    created_at: "2026-08-25T00:00:00.000Z",
    updated_at: "2026-08-25T00:00:00.000Z",
  };
}
