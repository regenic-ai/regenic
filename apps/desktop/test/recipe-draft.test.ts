import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  canAutoStart,
  applyTriggerKind,
  conflictCopy,
  draftFromRecipe,
  draftMatch,
  emptyDraft,
  starterDraft,
  recipeChain,
  recipeToggleInput,
  writeBackAvailable,
  writeBackChoices,
} from "../src/renderer/src/recipe-draft.ts";
import { fieldsFromFlowConfig, flowConfigFromFields } from "../src/renderer/src/flow-wire.ts";
import type { RecipeView } from "../src/renderer/src/types.ts";
import { matchingConversations } from "../src/renderer/src/recipe-preview.ts";

function chainText(recipe: RecipeView, executor: string): string {
  return recipeChain(recipe, [], [], executor, t as never)
    .map((step) => step.label)
    .join(" → ");
}

const t = (key: string, vars?: Record<string, string | number>) =>
  vars ? `${key}:${JSON.stringify(vars)}` : key;

const rule: RecipeView = {
  id: "r1",
  org_id: "local",
  name: "Chat rule",
  match: {
    thread_id: "feishu:chat-1",
    source: "feishu",
    record_class: "utterance",
    unit_kind: "message",
  },
  trigger: { kind: "push", coalesce: true },
  executor_type: "dsh",
  executor_config: {},
  can_write_back: false,
  include_context: false,
  hide_on_success: false,
  enabled: true,
  created_at: "",
  updated_at: "",
};

describe("recipe draft", () => {
  it("does not add task or unit-kind restrictions to a new conversation push rule", () => {
    const conversations = [{ id: "chat:room", label: "Room", source: "chat", can_send: true }];
    const draft = starterDraft("chat", emptyDraft(), [{ id: "chat", label: "Chat" }], conversations);
    assert.deepEqual(draftMatch({ ...draft, text_contains: "[给客户]" }), {
      thread_id: "chat:room", text_contains: "[给客户]",
    });
    assert.equal(canAutoStart(draftMatch(draft), draft), true);
    const channel = starterDraft("channel", emptyDraft(), [{ id: "chat", label: "Chat" }], conversations);
    assert.deepEqual(draftMatch(channel), { source: "chat" });
    const sweep = starterDraft("sweep", emptyDraft(), [{ id: "chat", label: "Chat" }], conversations);
    assert.equal(sweep.trigger_kind, "pull");
    assert.equal(sweep.scope, "source");
    assert.deepEqual(draftMatch(sweep), { source: "chat" });
    assert.equal(canAutoStart(draftMatch(sweep), sweep), true);
    const scheduled = applyTriggerKind(channel, "pull");
    assert.equal(scheduled.scope, "source");
    assert.equal(draftMatch(scheduled).source, "chat");
    assert.equal(draftMatch(scheduled).thread_id, undefined);
  });

  it("preserves filters through editing and scope changes, and clears blank fields", () => {
    const saved = { ...rule, match: { ...rule.match, text_contains: " approve ", text_excludes: "draft" } };
    const draft = draftFromRecipe(saved);
    assert.deepEqual(draftMatch(draft), {
      thread_id: saved.match.thread_id,
      text_contains: " approve ",
      text_excludes: "draft",
    });
    assert.equal(draftMatch({ ...draft, scope: "tasks" }).text_contains, " approve ");
    assert.equal(draftMatch({ ...draft, trigger_kind: "pull" }).text_excludes, "draft");
    const cleared = draftMatch({ ...draft, text_contains: "", text_excludes: "   " });
    assert.equal(cleared.text_contains, undefined);
    assert.equal(cleared.text_excludes, undefined);
    const titled = draftFromRecipe({
      ...rule,
      match: { record_class: "task", source: "feishu", title_contains: " 周报 ", title_excludes: "草稿" },
    });
    assert.equal(titled.scope, "source");
    assert.deepEqual(draftMatch(titled), {
      source: "feishu",
      title_contains: " 周报 ",
      title_excludes: "草稿",
    });
    assert.equal(draftMatch({ ...titled, scope: "tasks" }).title_contains, undefined);
    assert.equal(draftMatch({ ...titled, title_contains: "   " }).title_contains, undefined);
    assert.match(chainText({
      ...rule,
      match: { record_class: "task", source: "feishu", title_contains: "周报" },
    }, "Test"), /filterTitleContainsSummary/);
    assert.match(chainText(saved, "Test"), /filterContainsSummary/);
    assert.match(chainText(saved, "Test"), /filterExcludesSummary/);
  });

  it("enables context for new rules and starters without changing saved rules", () => {
    assert.equal(emptyDraft().include_context, true);
    for (const kind of ["chat", "channel", "schedule", "sweep"] as const) {
      assert.equal(starterDraft(kind, emptyDraft(), [], []).include_context, true);
    }
    assert.equal(draftFromRecipe(rule).include_context, false);
  });

  it("defaults new automations to unattended and keeps a saved off switch", () => {
    assert.equal(emptyDraft().unattended, true);
    assert.equal(draftFromRecipe(rule).unattended, true);
    assert.equal(draftFromRecipe({ ...rule, unattended: false }).unattended, false);
    const legacy = { ...rule };
    delete legacy.unattended;
    assert.equal(draftFromRecipe(legacy).unattended, true);
  });

  it("defaults new rules to keeping conversations visible and does not invent hiding", () => {
    assert.equal(emptyDraft().hide_on_success, false);
    assert.equal(draftFromRecipe(rule).hide_on_success, false);
    assert.equal(draftFromRecipe({ ...rule, hide_on_success: true }).hide_on_success, true);
    const legacy = { ...rule };
    delete legacy.hide_on_success;
    assert.equal(draftFromRecipe(legacy).hide_on_success, false);
  });

  it("keeps inactive conditions through trigger switching, save/edit and list summaries", () => {
    const saved = { ...rule, match: { ...rule.match, text_contains: " approve ", text_excludes: "draft" } };
    let draft = draftFromRecipe(saved);
    for (const kind of ["pull", "manual", "push"] as const) {
      draft = applyTriggerKind(draft, kind);
      assert.equal(draft.text_contains, " approve ");
      assert.equal(draft.text_excludes, "draft");
      const reloaded = { ...saved, trigger: { kind }, match: draftMatch(draft) };
      draft = draftFromRecipe(reloaded);
      const summary = chainText(reloaded, "Test");
      if (kind === "push") {
        assert.match(summary, /filterContainsSummary/);
        assert.doesNotMatch(summary, /filterInactiveSummary/);
      } else {
        assert.doesNotMatch(summary, /filterInactiveSummary|filterContainsSummary|filterExcludesSummary/);
      }
    }
  });

  it("saves only the conversation shown on the form", () => {
    const draft = draftFromRecipe(rule, undefined, [
      { id: "feishu:chat-1", label: "Design review" },
    ]);
    assert.deepEqual(draftMatch(draft), { thread_id: rule.match.thread_id });
    assert.equal(draft.thread_title, "Design review");
  });

  it("keeps old executor config intact when opening an existing recipe", () => {
    const saved: RecipeView = {
      ...rule,
      executor_config: {
        instruction: "Legacy playbook",
        skill: "review",
        retired_option: "keep me",
      },
    };
    const draft = draftFromRecipe(saved, {
      executor_type: "dsh",
      label: "DSH",
      fields: [{ key: "skill", label: "Skill" }],
    });
    assert.deepEqual(draft.config, saved.executor_config);
  });

  it("preserves a selected result destination and checks its sendability", () => {
    const saved: RecipeView = {
      ...rule,
      can_write_back: true,
      write_back_thread_id: "feishu:chat-results",
    };
    const conversations = [
      { id: "feishu:chat-1", label: "Source", can_send: true },
      { id: "feishu:chat-results", label: "Results", can_send: false },
    ];
    const draft = draftFromRecipe(saved, undefined, conversations);

    assert.equal(draft.write_back_thread_id, "feishu:chat-results");
    assert.equal(writeBackAvailable(draft, conversations), false);
    assert.equal(
      writeBackAvailable(
        { ...draft, write_back_thread_id: "" },
        conversations,
      ),
      true,
    );
  });

  it("drops a stored record class when the form scope is one app", () => {
    const sourceRule: RecipeView = {
      ...rule,
      match: { source: "feishu", record_class: "approval" as never },
    };
    const draft = draftFromRecipe(sourceRule);
    assert.deepEqual(draftMatch(draft), { source: "feishu" });
  });

  it("only offers positively sendable destinations without replacing an unavailable saved target", () => {
    const conversations = [
      { id: "feishu:chat-1", label: "Read only", can_send: false },
      { id: "other:results", label: "Writable", can_send: true },
      { id: "other:unknown", label: "Unknown" },
    ];
    const draft = draftFromRecipe({ ...rule, can_write_back: true, write_back_thread_id: "missing:old" });
    assert.deepEqual(writeBackChoices(draft, conversations, t), [
      { value: "other:results", label: "Writable", detail: "other" },
    ]);
    assert.deepEqual(
      writeBackChoices(draft, conversations, t, new Map([["other", "钉钉"]])),
      [{ value: "other:results", label: "Writable", detail: "钉钉" }],
    );
    assert.equal(writeBackAvailable(draft, conversations), false);
    assert.equal(draft.can_write_back, true);
    assert.equal(draft.write_back_thread_id, "missing:old");
    const writable = { ...draft, write_back_thread_id: "other:results" };
    assert.equal(writeBackAvailable(writable, conversations), true);
    assert.equal(writeBackAvailable({ ...writable, write_back_thread_id: "" }, conversations), false);
    assert.deepEqual(writeBackChoices(draft, [], t), []);
    assert.equal(writeBackAvailable(draft, []), false);
  });

  it("checks the trial's original conversation and ignores a hidden scope selection", () => {
    const conversations = [
      { id: "feishu:chat-1", label: "Read only", source: "feishu", record_class: "task" as const, unit_kind: "message", can_send: false },
      { id: "other:results", label: "Writable", source: "other", record_class: "task" as const, unit_kind: "message", can_send: true },
    ];
    const draft = { ...draftFromRecipe(rule), scope: "tasks" as const };
    assert.equal(writeBackAvailable(draft, conversations), true);
    assert.equal(writeBackAvailable(draft, conversations, "feishu:chat-1"), false);
    assert.equal(writeBackAvailable(draft, conversations, "other:results"), true);
    assert.equal(writeBackChoices(draft, conversations, t)[0]?.value, "");
    assert.equal(writeBackAvailable({ ...draft, scope: "source", source: "feishu" }, conversations), false);
  });

  it("keeps the original conversation saveable when the app answers a prompt instead of sending chat", () => {
    const conversations = [
      {
        id: "crm:order:1",
        label: "订单 AI 内审",
        source: "crm",
        record_class: "task" as const,
        unit_kind: "crm.order_review",
        can_send: false,
      },
    ];
    const draft = {
      ...emptyDraft(),
      scope: "source" as const,
      source: "crm",
      unit_kind: "crm.order_review",
      can_write_back: true,
      write_back_thread_id: "",
    };
    const sources = [{ id: "crm", label: "CRM", can_prompt: true }];
    assert.equal(writeBackAvailable(draft, conversations, undefined, sources), true);
    assert.equal(writeBackChoices(draft, conversations, t, new Map(), sources)[0]?.value, "");
    assert.equal(writeBackAvailable(draft, conversations), false);
  });

  it("drops hidden fields once the scope changes", () => {
    const draft = { ...draftFromRecipe(rule), scope: "tasks" as const };
    assert.deepEqual(draftMatch(draft), { record_class: "task", unit_kind: "message" });
  });

  it("keeps dynamic original destinations independent of current message conditions", () => {
    const conversations = [
      { id: "chat:writable", label: "Writable", source: "chat", record_class: "task" as const, can_send: true, body_text: "draft" },
      { id: "chat:readonly", label: "Read only", source: "chat", record_class: "task" as const, can_send: false, body_text: "draft" },
    ];
    for (const scope of ["tasks", "source"] as const) {
      for (const filters of [
        { text_contains: "[customer]", text_excludes: "" },
        { text_contains: "", text_excludes: "draft" },
      ]) {
        const draft = { ...emptyDraft(), scope, source: "chat", ...filters };
        assert.equal(writeBackAvailable(draft, conversations), true);
        assert.equal(writeBackChoices(draft, conversations, t)[0]?.value, "");
        assert.deepEqual(matchingConversations(draftMatch(draft), conversations, "push"), [],
          "Current trial candidates and execution previews still apply body filters");
        assert.equal(writeBackAvailable(draft, conversations, "chat:readonly"), false);
        assert.equal(writeBackAvailable({ ...draft, write_back_thread_id: "chat:readonly" }, conversations), false);
        assert.equal(writeBackAvailable({ ...draft, write_back_thread_id: "missing:target" }, conversations), false);
        assert.equal(writeBackAvailable({ ...draft, write_back_thread_id: "chat:writable" }, conversations), true);
        assert.equal(writeBackAvailable({ ...draft, source: "outside", scope: "source" }, conversations), false,
          "Structural scope must still restrict dynamic destinations");
        assert.equal(writeBackAvailable(draft, conversations.map((item) => ({ ...item, can_send: false }))), false);
      }
    }
  });

  it("refuses a channel rule with no channel picked", () => {
    const draft = {
      ...draftFromRecipe(rule),
      base_match: undefined,
      scope: "source" as const,
      source: "",
    };
    const match = draftMatch(draft);
    assert.deepEqual(match, {});
    assert.equal(canAutoStart(match, draft), false);
  });

  it("does not warn that a scheduled rule preempts a message rule", () => {
    const scheduled: RecipeView = {
      ...rule,
      id: "0-pull",
      name: "Scheduled",
      match: { thread_id: "feishu:chat-1" },
      trigger: { kind: "pull", interval_ms: 3_600_000 },
    };
    const push: RecipeView = { ...rule, match: { thread_id: "feishu:chat-1" } };
    assert.equal(conflictCopy(push, [push, scheduled], t as never), null);
    assert.equal(conflictCopy(scheduled, [push, scheduled], t as never), null);
  });

  it("always says whether results are sent back", () => {
    const keep = chainText(rule, "DSH");
    assert.match(keep, /recipes\.outcomeKeep/);
    const send = chainText({ ...rule, can_write_back: true }, "DSH");
    assert.match(send, /recipes\.outcomeBack/);
    assert.doesNotMatch(send, /recipes\.outcomeBackTo/);
  });

  it("labels a column-change rule and repeats its column condition", () => {
    const recipe: RecipeView = {
      ...rule,
      trigger: { kind: "attribute_change" },
      match: {
        source: "feishu",
        attribute_filter: {
          version: 1,
          root: {
            kind: "group",
            operator: "and",
            children: [
              { kind: "predicate", key: "stage", field_type: "enum", operator: "in", values: ["quote", "won"] },
              { kind: "predicate", key: "amount", field_type: "number", operator: "gte", value: "50000" },
            ],
          },
        },
      },
    };
    const labels = recipeChain(recipe, [{
      id: "feishu",
      label: "Feishu",
      conversation_fields: [
        { key: "stage", label: "Stage", type: "enum", options: [{ value: "quote", label: "Quote" }, { value: "won", label: "Won" }] },
        { key: "amount", label: "Amount", type: "number" },
      ],
    }], [], "DSH", t as never);
    assert.equal(labels.find((step) => step.stage === "trigger")?.label, "recipes.triggerAttributeChange");
    const source = labels.find((step) => step.stage === "source")?.label ?? "";
    assert.match(source, /Stage recipes\.attributeOp\.in Quote/);
    assert.match(source, /Wonrecipes\.attributeSummaryAndAmount/);
  });

  it("names a saved write-back chat on the list", () => {
    const saved: RecipeView = {
      ...rule,
      can_write_back: true,
      write_back_thread_id: "feishu:results",
    };
    const named = recipeChain(
      saved,
      [],
      [{ id: "feishu:results", label: "发回测试群", can_send: true }],
      "DSH",
      t as never,
    ).find((step) => step.stage === "destination")?.label;
    assert.equal(named, 'recipes.outcomeBackTo:{"name":"发回测试群 · feishu"}');
    const fallback = recipeChain(saved, [], [], "DSH", t as never)
      .find((step) => step.stage === "destination")?.label;
    assert.equal(fallback, 'recipes.outcomeBackTo:{"name":"results · feishu"}');
    const labeled = recipeChain(
      saved,
      [{ id: "feishu", label: "飞书" }],
      [{ id: "feishu:results", label: "发回测试群", source: "feishu", can_send: true }],
      "DSH",
      t as never,
    ).find((step) => step.stage === "destination")?.label;
    assert.equal(labeled, 'recipes.outcomeBackTo:{"name":"发回测试群 · 飞书"}');
    const watched = recipeChain(
      rule,
      [{ id: "feishu", label: "飞书" }],
      [{ id: "feishu:chat-1", label: "Design review", source: "feishu" }],
      "DSH",
      t as never,
    ).find((step) => step.stage === "source")?.label;
    assert.equal(watched, 'recipes.whenOnly:{"thread":"Design review · 飞书"}');
  });

  it("keeps the saved write-back chat when the list flips enabled", () => {
    const saved: RecipeView = {
      ...rule,
      can_write_back: true,
      write_back_thread_id: "feishu:results",
      enabled: true,
    };
    const input = recipeToggleInput(saved);
    assert.equal(input.enabled, false);
    assert.equal(input.write_back_thread_id, "feishu:results");
    const config = flowConfigFromFields(input);
    assert.equal(config.destination?.thread, "feishu:results");
    assert.equal(config.destination?.send, true);
    assert.equal(config.enabled, false);
    assert.equal(fieldsFromFlowConfig(config).write_back_thread_id, "feishu:results");
  });
});
