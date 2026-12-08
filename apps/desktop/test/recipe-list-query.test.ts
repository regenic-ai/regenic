import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  EMPTY_RECIPE_LIST_QUERY,
  RECIPE_LIST_PAGE_SIZE,
  filterRecipes,
  mergeRecipeOrder,
  paginateRecipes,
  sortRecipesByRecency,
  pruneRecipeListQuery,
  recipeListFacets,
  recipeListQueryActive,
  recipeSourceKey,
} from "../src/renderer/src/recipe-list-query.ts";
import type { RecipeView } from "../src/renderer/src/types.ts";

function flow(patch: Partial<RecipeView> & Pick<RecipeView, "id" | "name">): RecipeView {
  return {
    org_id: "local",
    match: {},
    trigger: { kind: "push" },
    executor_type: "agent",
    executor_config: {},
    can_write_back: false,
    include_context: false,
    enabled: true,
    created_at: "",
    updated_at: "",
    ...patch,
  };
}

const conversations = [
  { id: "feishu:eval", source: "feishu" },
  { id: "slack:growth", source: "slack" },
];

function sourceKey(recipe: RecipeView): string {
  return recipeSourceKey(recipe, conversations);
}

describe("recipe list query", () => {
  const rules = [
    flow({ id: "brief", name: "Weekly brief", executor_type: "dsh", trigger: { kind: "pull" } }),
    flow({
      id: "eval",
      name: "Creator review",
      enabled: false,
      match: { thread_id: "feishu:eval" },
    }),
    flow({
      id: "mail",
      name: "Inbox digest",
      executor_type: "mailer",
      match: { source: "gmail" },
      trigger: { kind: "manual" },
    }),
    flow({ id: "slack", name: "Growth ping", match: { thread_id: "slack:growth" } }),
  ];

  it("keeps the loaded order and requires every word", () => {
    const haystack = (recipe: RecipeView) =>
      recipe.id === "brief" ? "Weekly brief On a schedule DSH" : recipe.name;
    const matched = filterRecipes(rules, { ...EMPTY_RECIPE_LIST_QUERY, text: "  WEEKLY   brief " }, {
      haystack,
      sourceKey,
    });
    assert.deepEqual(matched.map((item) => item.id), ["brief"]);
    const loose = filterRecipes(rules, { ...EMPTY_RECIPE_LIST_QUERY, text: "brief missing" }, {
      haystack,
      sourceKey,
    });
    assert.deepEqual(loose, []);
    const untouched = filterRecipes(rules, EMPTY_RECIPE_LIST_QUERY, { haystack, sourceKey });
    assert.deepEqual(untouched.map((item) => item.id), ["brief", "eval", "mail", "slack"]);
  });

  it("combines status, trigger, source, and agent", () => {
    const haystack = (recipe: RecipeView) => recipe.name;
    assert.deepEqual(
      filterRecipes(rules, { ...EMPTY_RECIPE_LIST_QUERY, enabled: "off" }, { haystack, sourceKey })
        .map((item) => item.id),
      ["eval"],
    );
    assert.deepEqual(
      filterRecipes(rules, { ...EMPTY_RECIPE_LIST_QUERY, trigger: "pull" }, { haystack, sourceKey })
        .map((item) => item.id),
      ["brief"],
    );
    assert.deepEqual(
      filterRecipes(rules, { ...EMPTY_RECIPE_LIST_QUERY, source: "feishu" }, { haystack, sourceKey })
        .map((item) => item.id),
      ["eval"],
    );
    assert.deepEqual(
      filterRecipes(rules, { ...EMPTY_RECIPE_LIST_QUERY, executor: "mailer" }, { haystack, sourceKey })
        .map((item) => item.id),
      ["mail"],
    );
    assert.deepEqual(
      filterRecipes(
        rules,
        { ...EMPTY_RECIPE_LIST_QUERY, enabled: "on", source: "slack", text: "growth" },
        { haystack, sourceKey },
      ).map((item) => item.id),
      ["slack"],
    );
  });

  it("reads a channel from the conversation when the rule only names a thread", () => {
    assert.equal(sourceKey(rules[1]), "feishu");
    assert.equal(sourceKey(rules[2]), "gmail");
    assert.equal(recipeSourceKey(flow({ id: "open", name: "Open" }), conversations), "");
    assert.equal(
      recipeSourceKey(
        flow({ id: "quiet", name: "Quiet", match: { thread_id: "feishu:quiet-chat" } }),
        [],
      ),
      "feishu",
    );
    assert.equal(
      recipeSourceKey(flow({ id: "bad", name: "Bad", match: { thread_id: "nocolon" } }), []),
      "",
    );
  });

  it("counts only values that can narrow the list, in a stable order", () => {
    const facets = recipeListFacets(rules, sourceKey);
    assert.equal(facets.on, 3);
    assert.equal(facets.off, 1);
    assert.deepEqual(facets.triggers.map((item) => item.id), ["push", "pull", "manual"]);
    assert.deepEqual(facets.sources.map((item) => item.id), ["feishu", "gmail", "slack"]);
    assert.deepEqual(facets.executors.map((item) => [item.id, item.count]), [
      ["agent", 2],
      ["dsh", 1],
      ["mailer", 1],
    ]);
    assert.equal(recipeListQueryActive(EMPTY_RECIPE_LIST_QUERY), false);
    assert.equal(recipeListQueryActive({ ...EMPTY_RECIPE_LIST_QUERY, text: " " }), false);
    assert.equal(recipeListQueryActive({ ...EMPTY_RECIPE_LIST_QUERY, source: "feishu" }), true);
  });

  it("drops a filter whose value is no longer in the list", () => {
    const facets = recipeListFacets(rules.slice(0, 1), sourceKey);
    const pruned = pruneRecipeListQuery(
      { text: "weekly", enabled: "off", trigger: "manual", source: "gmail", executor: "mailer" },
      facets,
    );
    assert.deepEqual(pruned, {
      text: "weekly",
      enabled: "all",
      trigger: "all",
      source: "",
      executor: "",
    });
    assert.equal(pruneRecipeListQuery(EMPTY_RECIPE_LIST_QUERY, facets), EMPTY_RECIPE_LIST_QUERY);
  });
});

describe("recipe list page", () => {
  it("slices a window and clamps the page", () => {
    const items = ["a", "b", "c", "d", "e"];
    assert.equal(RECIPE_LIST_PAGE_SIZE, 20);
    assert.deepEqual(paginateRecipes(items, 1, 2), {
      page: 1,
      pages: 3,
      start: 1,
      end: 2,
      items: ["a", "b"],
    });
    assert.deepEqual(paginateRecipes(items, 3, 2), {
      page: 3,
      pages: 3,
      start: 5,
      end: 5,
      items: ["e"],
    });
    assert.equal(paginateRecipes(items, 9, 2).page, 3);
    assert.equal(paginateRecipes(items, 0, 2).page, 1);
    assert.deepEqual(paginateRecipes([], 4, 2), {
      page: 1,
      pages: 1,
      start: 0,
      end: 0,
      items: [],
    });
  });

  it("sorts a cached list the way the server lists recipes", () => {
    assert.deepEqual(
      sortRecipesByRecency([
        { id: "b", updated_at: "2026-12-01T00:00:00.000Z" },
        { id: "c", updated_at: "2026-12-08T00:00:00.000Z" },
        { id: "a", updated_at: "2026-12-08T00:00:00.000Z" },
        { id: "d" },
      ]).map((item) => item.id),
      ["a", "c", "b", "d"],
    );
  });

  it("keeps the visit order, refreshes rows, and puts new rows first", () => {
    const merged = mergeRecipeOrder(
      [
        { id: "a", name: "A" },
        { id: "b", name: "B" },
        { id: "c", name: "C" },
      ],
      [
        { id: "d", name: "D" },
        { id: "b", name: "B2" },
        { id: "a", name: "A2" },
      ],
    );
    assert.deepEqual(merged, [
      { id: "d", name: "D" },
      { id: "a", name: "A2" },
      { id: "b", name: "B2" },
    ]);
  });
});
