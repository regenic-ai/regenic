import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  matchingConversations,
  overlappingPriorityGroup,
  trySampleConversations,
  previewRecipeMatch,
  recipeMatches,
  recipesCanShareSubject,
  recipeTextMatches,
  recipeTitleMatches,
  shouldConfirmRecipeSave,
  subjectFromConversation,
} from "../src/renderer/src/recipe-preview.ts";
import type { RecipeConversationOption, RecipeView } from "../src/renderer/src/types.ts";

const chat: RecipeConversationOption = {
  id: "feishu:chat-1",
  label: "Design review",
  source: "feishu",
  record_class: "utterance",
  thread_facet: "chat",
};

const task: RecipeConversationOption = {
  id: "feishu:task-1",
  label: "Invoice approval",
  source: "feishu",
  record_class: "task",
  thread_facet: "ticket",
  unit_kind: "approval",
  has_work: true,
};

const otherChannel: RecipeConversationOption = {
  id: "slack:task-2",
  label: "Slack ticket",
  source: "slack",
  record_class: "task",
  thread_facet: "ticket",
};

describe("recipe match preview", () => {
  it("uses the same literal AND semantics in the local text tester and coverage preview", () => {
    const match = { text_contains: "Report", text_excludes: "Draft" };
    assert.equal(recipeTextMatches(match, "weekly REPORT"), true);
    assert.equal(recipeTextMatches(match, "weekly REPORT DRAFT"), false);
    assert.equal(recipeTextMatches(match, "weekly update"), false);
    assert.equal(recipeTextMatches(match, undefined), false);
    assert.equal(recipeTextMatches({ text_excludes: "Draft" }, ""), true);
    assert.equal(recipeTextMatches({ text_contains: "a.b" }, "a-b"), false);
    assert.equal(recipeTextMatches({ text_contains: "a.b" }, "a.b"), true);
    assert.equal(recipeTextMatches({ text_contains: "报告" }, "周报告"), true);
    assert.equal(recipeTextMatches({}, undefined), true);
    assert.equal(recipeTitleMatches({ title_contains: "Design", title_excludes: "draft" }, "Weekly DESIGN sync"), true);
    assert.equal(recipeTitleMatches({ title_contains: "Design", title_excludes: "draft" }, "Design draft"), false);
    assert.equal(recipeTitleMatches({ title_excludes: "draft" }, undefined), false);
  });

  it("previews an app rule against conversation names, not display fallbacks", () => {
    const match = {
      record_class: "task" as const,
      source: "feishu",
      title_contains: "Invoice",
      title_excludes: "draft",
    };
    const named = { ...task, conversation_name: "Invoice approval" };
    const preview = previewRecipeMatch({
      match,
      recipes: [],
      conversations: [
        named,
        { ...task, id: "draft", label: "Invoice draft", conversation_name: "Invoice draft" },
        { ...task, id: "excerpt", label: "Invoice approval" },
        { ...otherChannel, label: "Invoice approval", conversation_name: "Invoice approval" },
      ],
    });
    assert.deepEqual(preview.sample_ids, [named.id]);
    const broad = {
      id: "broad", org_id: "local", name: "All Feishu", enabled: true,
      match: { record_class: "task" as const, source: "feishu" },
      trigger: { kind: "push" as const }, executor_type: "agent", executor_config: {},
      can_write_back: false, include_context: false, created_at: "", updated_at: "",
    };
    assert.equal(previewRecipeMatch({
      match, draftId: "named", recipes: [broad], conversations: [named],
    }).preempted_by, undefined);
    assert.equal(recipesCanShareSubject(
      match,
      { ...match, title_excludes: "Invoice" },
      "manual",
      "push",
    ), false);
  });

  it("counts chat messages of a chosen task type as in range", () => {
    const match = {
      record_class: "task" as const,
      source: "crm",
      unit_kind: "crm.delivery",
    };
    const message = {
      ...chat,
      id: "crm:order-1",
      source: "crm",
      unit_kind: "crm.delivery",
      record_class: "utterance" as const,
    };
    assert.equal(recipeMatches(match, subjectFromConversation(message)!), true);
    assert.equal(
      recipeMatches({ record_class: "task", source: "crm" }, subjectFromConversation(message)!),
      true,
    );
    assert.equal(
      recipeMatches(
        { record_class: "task", unit_kind: "crm.delivery" },
        subjectFromConversation(message)!,
      ),
      false,
    );
    assert.equal(
      recipeMatches(
        { record_class: "task", thread_facet: "ticket" },
        subjectFromConversation({ ...task, thread_facet: "chat" })!,
      ),
      true,
    );
  });

  it("previews both filters against message bodies, not conversation names", () => {
    const match = { record_class: "task" as const, text_contains: "approve", text_excludes: "draft" };
    const preview = previewRecipeMatch({
      match,
      recipes: [],
      conversations: [
        { ...task, id: "ok", body_text: "please APPROVE release" },
        { ...task, id: "draft", body_text: "please APPROVE DRAFT" },
        { ...task, id: "missing", label: "approve release" },
        { ...task, id: "other", body_text: "release" },
      ],
    });
    assert.deepEqual(preview.sample_ids, ["ok"]);
    assert.equal(preview.count, 1);
    assert.equal(recipeMatches({ record_class: "task", text_excludes: "draft" },
      subjectFromConversation(task)!), false);
  });

  it("matches a bound chat by thread id", () => {
    const subject = subjectFromConversation(chat);
    assert.ok(subject);
    assert.equal(
      recipeMatches({ thread_id: "feishu:chat-1" }, subject),
      true,
    );
    assert.equal(
      recipeMatches({ thread_id: "feishu:other" }, subject),
      false,
    );
  });

  it("ignores retained body conditions in pull/manual coverage and sample choices", () => {
    const match = { thread_id: task.id, text_contains: "approve", text_excludes: "draft" };
    for (const triggerKind of ["pull", "manual"] as const) {
      const conversations = [{ ...task, body_text: "draft" }, chat];
      assert.deepEqual(previewRecipeMatch({
        match, triggerKind, conversations, recipes: [],
      }).sample_ids, [task.id]);
      assert.deepEqual(matchingConversations(match, conversations, triggerKind)?.map(item => item.id), [task.id]);
      assert.equal(recipeMatches(match, subjectFromConversation(task)!, triggerKind), true);
    }
    assert.equal(previewRecipeMatch({
      match, triggerKind: "push", conversations: [task], recipes: [],
    }).count, 0);
    const conflicting = { thread_id: task.id, text_excludes: "approve" };
    assert.equal(recipesCanShareSubject(match, conflicting), false);
    assert.equal(recipesCanShareSubject(match, conflicting, "push", "manual"), true);
    assert.equal(recipesCanShareSubject(match, conflicting, "manual", "push"), true);
  });

  it("counts Current-work tasks for an all-tasks rule", () => {
    const preview = previewRecipeMatch({
      match: { record_class: "task" },
      conversations: [chat, task, otherChannel],
      recipes: [],
    });
    assert.equal(preview.ready, true);
    assert.equal(preview.count, 2);
    assert.deepEqual(preview.samples, ["Invoice approval", "Slack ticket"]);
  });

  it("filters by channel and reports a more-specific conflict", () => {
    const specific: RecipeView = {
      id: "r-specific",
      org_id: "local",
      name: "Approvals only",
      match: { record_class: "task", source: "feishu", unit_kind: "approval" },
      trigger: { kind: "push", coalesce: true },
      executor_type: "dsh",
      executor_config: {},
      can_write_back: true,
      include_context: false,
      enabled: true,
      created_at: "",
      updated_at: "",
    };
    const preview = previewRecipeMatch({
      match: { record_class: "task", source: "feishu" },
      conversations: [chat, task, otherChannel],
      recipes: [specific],
    });
    assert.equal(preview.count, 2);
    assert.deepEqual(preview.samples, ["Design review", "Invoice approval"]);
    assert.equal(preview.preempted_by, "Approvals only");
  });

  it("stays not-ready until a chat is chosen for thread scope", () => {
    const preview = previewRecipeMatch({
      match: {},
      conversations: [task],
      recipes: [],
    });
    assert.equal(preview.ready, false);
    assert.equal(preview.count, 0);
  });

  it("asks to confirm broad or high-blast saves", () => {
    assert.equal(
      shouldConfirmRecipeSave({
        isNew: true,
        triggerKind: "push",
        scope: "tasks",
        canWriteBack: false,
        preview: { ready: true, count: 0, samples: [], sample_ids: [] },
      }),
      true,
    );
    assert.equal(
      shouldConfirmRecipeSave({
        isNew: true,
        triggerKind: "push",
        scope: "thread",
        canWriteBack: true,
        preview: { ready: true, count: 1, samples: ["A"], sample_ids: ["a"] },
      }),
      false,
    );
    assert.equal(
      shouldConfirmRecipeSave({
        isNew: true,
        triggerKind: "push",
        scope: "source",
        canWriteBack: true,
        preview: { ready: true, count: 2, samples: ["A", "B"], sample_ids: ["a", "b"] },
      }),
      true,
    );
    assert.equal(
      shouldConfirmRecipeSave({
        isNew: true,
        triggerKind: "pull",
        scope: "source",
        canWriteBack: true,
        preview: { ready: true, count: 2, samples: ["A", "B"], sample_ids: ["a", "b"] },
      }),
      true,
    );
    assert.equal(
      shouldConfirmRecipeSave({
        isNew: false,
        triggerKind: "manual",
        scope: "tasks",
        canWriteBack: true,
        preview: { ready: true, count: 9, samples: [], sample_ids: [] },
      }),
      false,
    );
  });

  it("orders overlapping rules by specificity", () => {
    const broad: RecipeView = {
      id: "broad",
      org_id: "local",
      name: "All tasks",
      match: { record_class: "task" },
      trigger: { kind: "push", coalesce: true },
      executor_type: "dsh",
      executor_config: {},
      can_write_back: false,
      include_context: false,
      enabled: true,
      created_at: "",
      updated_at: "",
    };
    const narrow: RecipeView = {
      ...broad,
      id: "narrow",
      name: "Feishu approvals",
      match: { record_class: "task", source: "feishu", unit_kind: "approval" },
    };
    const rows = overlappingPriorityGroup(broad, [broad, narrow]);
    assert.equal(rows[0]?.id, "narrow");
    assert.equal(rows[0]?.rank, 1);
    assert.equal(rows[1]?.id, "broad");
    assert.equal(rows[1]?.rank, 2);
    assert.equal(rows[1]?.is_self, true);
  });

  it("a schedule keeps finished tasks and leaves stopped ones out", () => {
    const finished = {
      ...task,
      id: "feishu:done",
      work_status: "done" as const,
      sweep_active_recipe_ids: [],
    };
    const running = {
      ...task,
      id: "feishu:open",
      work_status: "running" as const,
      sweep_active_recipe_ids: ["rule"],
    };
    const intake = {
      ...task,
      id: "feishu:intake",
      work_status: "open" as const,
      sweep_active_recipe_ids: [],
    };
    const stopped = {
      ...task,
      id: "feishu:stopped",
      work_status: "done" as const,
      sweep_stopped: true,
    };
    assert.deepEqual(
      matchingConversations(
        { record_class: "task" },
        [finished, running, intake, stopped, chat],
        "pull",
      )?.map((item) => item.id),
      ["feishu:done", "feishu:open", "feishu:intake"],
    );
    const preview = previewRecipeMatch({
      match: { record_class: "task" },
      draftId: "rule",
      triggerKind: "pull",
      conversations: [finished, running, intake, stopped],
      recipes: [],
    });
    assert.equal(preview.count, 2);
    assert.equal(preview.busy, 1);
    assert.equal(preview.stopped, 1);
    assert.deepEqual(preview.sample_ids, ["feishu:done", "feishu:intake"]);
    assert.equal(
      matchingConversations(
        { record_class: "task" },
        [{ ...task, id: "feishu:legacy", work_status: "skipped" }],
        "pull",
      )?.length,
      1,
    );
    assert.deepEqual(
      matchingConversations({ record_class: "task" }, [finished, running], "push")?.map(
        (item) => item.id,
      ),
      ["feishu:done", "feishu:open"],
    );
  });

  it("lists every matching chat as a try sample", () => {
    assert.deepEqual(
      matchingConversations({ record_class: "task" }, [chat, task, otherChannel])?.map(
        (item) => item.id,
      ),
      ["feishu:task-1", "slack:task-2"],
    );
    assert.equal(matchingConversations({}, [chat]), null);
    assert.equal(matchingConversations({ source: " " }, [chat]), null);
  });

  it("offers a try sample only after the kernel names the chats whose columns match", () => {
    const following = { ...chat, id: "crm:following", label: "Following", source: "crm" };
    const done = { ...chat, id: "crm:done", label: "Done", source: "crm" };
    const match = {
      source: "crm",
      attribute_filter: {
        version: 1 as const,
        root: {
          kind: "predicate" as const,
          key: "delivery_status",
          field_type: "enum" as const,
          operator: "in" as const,
          values: ["FOLLOWING"],
        },
      },
    };
    assert.deepEqual(trySampleConversations({ match, conversations: [following, done], columnMatch: null }), []);
    assert.deepEqual(
      trySampleConversations({
        match,
        conversations: [following, done],
        columnMatch: { ids: ["crm:following"] },
      }).map((item) => item.id),
      ["crm:following"],
    );
    assert.deepEqual(
      trySampleConversations({
        match,
        conversations: [following, done],
        columnMatch: "open",
      }).map((item) => item.id),
      ["crm:following", "crm:done"],
    );
    assert.deepEqual(
      trySampleConversations({
        match: { thread_id: "crm:following", attribute_filter: match.attribute_filter },
        conversations: [following],
        boundLabel: "Following",
        columnMatch: null,
      }).map((item) => item.id),
      ["crm:following"],
    );
  });

  it("ranks like dispatch: scheduled rules never compete", () => {
    const base: RecipeView = {
      id: "a-push",
      org_id: "local",
      name: "On message",
      match: { thread_id: "feishu:chat-1" },
      trigger: { kind: "push", coalesce: true },
      executor_type: "dsh",
      executor_config: {},
      can_write_back: false,
      include_context: false,
      enabled: true,
      created_at: "",
      updated_at: "",
    };
    const scheduled: RecipeView = {
      ...base,
      id: "0-pull",
      name: "Scheduled",
      trigger: { kind: "pull", interval_ms: 3_600_000 },
    };
    const manual: RecipeView = {
      ...base,
      id: "0-manual",
      name: "Manual",
      trigger: { kind: "manual" },
    };
    const preview = previewRecipeMatch({
      match: base.match,
      draftId: base.id,
      triggerKind: "push",
      conversations: [chat],
      recipes: [base, scheduled],
    });
    assert.equal(preview.preempted_by, undefined);
    assert.deepEqual(overlappingPriorityGroup(scheduled, [base, scheduled]), []);
    const column: RecipeView = {
      ...base,
      id: "0-column",
      name: "Column",
      trigger: { kind: "attribute_change" },
    };
    assert.deepEqual(overlappingPriorityGroup(column, [base, column]), []);
    const rows = overlappingPriorityGroup(manual, [base, scheduled, manual]);
    assert.deepEqual(
      rows.map((row) => row.id),
      ["a-push", "0-manual"],
    );
  });

  it("ranks the unsaved draft, not the saved copy", () => {
    const saved: RecipeView = {
      id: "r1",
      org_id: "local",
      name: "Saved",
      match: { record_class: "task" },
      trigger: { kind: "push", coalesce: true },
      executor_type: "dsh",
      executor_config: {},
      can_write_back: false,
      include_context: false,
      enabled: true,
      created_at: "",
      updated_at: "",
    };
    const other: RecipeView = {
      ...saved,
      id: "r2",
      name: "Feishu tasks",
      match: { record_class: "task", source: "feishu" },
    };
    const rows = overlappingPriorityGroup(
      {
        id: "r1",
        name: "Draft",
        match: { record_class: "task", source: "feishu", unit_kind: "approval" },
        enabled: true,
        trigger: { kind: "push" },
      },
      [saved, other],
    );
    assert.equal(rows[0]?.id, "r1");
    assert.equal(rows[0]?.name, "Draft");
  });
});
