import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildRecipeBundle,
  parseRecipeBundle,
  recipeToTransferItem,
  stringifyRecipeBundle,
} from "../src/renderer/src/recipe-transfer.ts";
import type { RecipeView } from "../src/renderer/src/types.ts";

const sample: RecipeView = {
  id: "r1",
  org_id: "local",
  name: "Feishu tasks",
  match: { record_class: "task", source: "feishu" },
  trigger: { kind: "push", coalesce: true },
  executor_type: "dsh",
  executor_config: { prompt: "Triage", skill: "ops" },
  can_write_back: true,
  include_context: false,
  hide_on_success: false,
  max_concurrent: 2,
  enabled: true,
  created_at: "2026-01-01T00:00:00.000Z",
  updated_at: "2026-01-01T00:00:00.000Z",
};

describe("recipe transfer", () => {
  it("round-trips both text filters without trimming literal whitespace", () => {
    const recipe = { ...sample, match: { ...sample.match, text_contains: " approve ", text_excludes: "draft" } };
    const parsed = parseRecipeBundle(stringifyRecipeBundle(buildRecipeBundle([recipe])));
    assert.deepEqual(parsed.recipes[0]?.match, recipe.match);
  });

  it("round-trips the shared and legacy task-instruction config keys", () => {
    const recipe = {
      ...sample,
      executor_config: { prompt: "New instruction", skill: "review" },
    };
    const [exported] = parseRecipeBundle(
      stringifyRecipeBundle(buildRecipeBundle([recipe])),
    ).recipes;
    assert.deepEqual(exported?.executor_config, recipe.executor_config);

    const legacy = { ...recipe, executor_config: { instruction: "Old instruction" } };
    const [legacyExport] = parseRecipeBundle(
      stringifyRecipeBundle(buildRecipeBundle([legacy])),
    ).recipes;
    assert.deepEqual(legacyExport?.executor_config, legacy.executor_config);
  });

  it("rejects malformed text filters rather than importing an unfiltered rule", () => {
    for (const key of ["text_contains", "text_excludes", "title_contains", "title_excludes"]) {
      for (const value of [42, null, [], {}, true, "", "   "]) {
        const flow = buildRecipeBundle([sample]).flows[0];
        assert.throws(() => parseRecipeBundle(JSON.stringify({
          version: 2,
          flows: [{
            ...flow,
            config: { ...flow?.config, scope: { kind: "new_messages", match: { ...sample.match, [key]: value } } },
          }],
        })), /invalid_recipe/);
      }
    }
  });

  it("preserves inactive filters and trigger kind through pull/manual import and export", () => {
    for (const kind of ["pull", "manual"] as const) {
      const recipe = {
        ...sample,
        trigger: { kind, ...(kind === "pull" ? { interval_ms: 60_000 } : {}) },
        match: { thread_id: "feishu:chat-1", text_contains: "Report", text_excludes: "draft" },
      };
      const [parsed] = parseRecipeBundle(stringifyRecipeBundle(buildRecipeBundle([recipe]))).recipes;
      assert.deepEqual(parsed?.match, recipe.match);
      assert.equal(parsed?.trigger?.kind, kind);
    }
  });

  it("preserves the result destination through export and import", () => {
    const recipe = { ...sample, write_back_thread_id: "feishu:results" };
    const parsed = parseRecipeBundle(stringifyRecipeBundle(buildRecipeBundle([recipe])));
    assert.equal(parsed.recipes[0]?.write_back_thread_id, "feishu:results");
    assert.equal(parsed.recipes[0]?.can_write_back, true);
  });

  it("round-trips the per-rule unattended choice and treats a missing flag as on", () => {
    for (const unattended of [false, true]) {
      const recipe = { ...sample, unattended };
      const [parsed] = parseRecipeBundle(
        stringifyRecipeBundle(buildRecipeBundle([recipe])),
      ).recipes;
      assert.equal(parsed?.unattended, unattended);
    }
    const bundle = buildRecipeBundle([sample]);
    delete bundle.flows[0].config.unattended;
    const [legacy] = parseRecipeBundle(stringifyRecipeBundle(bundle)).recipes;
    assert.equal(legacy?.unattended, true);
  });

  it("round-trips the per-rule hide-on-success choice", () => {
    for (const hide_on_success of [false, true]) {
      const recipe = { ...sample, hide_on_success };
      const [parsed] = parseRecipeBundle(
        stringifyRecipeBundle(buildRecipeBundle([recipe])),
      ).recipes;
      assert.equal(parsed?.hide_on_success, hide_on_success);
    }
    assert.throws(() => parseRecipeBundle(JSON.stringify({
      version: 1,
      recipes: [recipeToTransferItem(sample)],
    })), /unsupported_version/);
  });

  it("preserves unavailable destination intent, including while keeping results local", () => {
    for (const can_write_back of [true, false]) {
      const recipe = { ...sample, can_write_back, write_back_thread_id: "removed:old-room" };
      const [parsed] = parseRecipeBundle(stringifyRecipeBundle(buildRecipeBundle([recipe]))).recipes;
      assert.equal(parsed?.write_back_thread_id, recipe.write_back_thread_id);
      assert.equal(parsed?.can_write_back, can_write_back);
    }
  });

  it("rejects malformed destinations instead of silently reverting to the source", () => {
    for (const destination of [42, null, "", "   "]) {
      const flow = buildRecipeBundle([sample]).flows[0];
      assert.throws(() => parseRecipeBundle(JSON.stringify({
        version: 2,
        flows: [{
          ...flow,
          config: {
            ...flow?.config,
            destination: { kind: "reply", thread: destination, confirm: false, send: true },
          },
        }],
      })), /invalid_recipe/);
    }
  });

  it("round-trips a recipe bundle without ids", () => {
    const bundle = buildRecipeBundle([sample], "2026-09-05T12:00:00.000Z");
    assert.equal(bundle.version, 3);
    assert.equal(bundle.flows.length, 1);
    assert.equal("id" in recipeToTransferItem(sample), false);
    const raw = stringifyRecipeBundle(bundle);
    const parsed = parseRecipeBundle(raw);
    assert.equal(parsed.recipes[0]?.name, "Feishu tasks");
    assert.equal(parsed.recipes[0]?.executor_type, "dsh");
    assert.equal(parsed.recipes[0]?.max_concurrent, 2);
    assert.deepEqual(parsed.recipes[0]?.match, {
      record_class: "task",
      source: "feishu",
    });
  });

  it("rejects empty or broken bundles", () => {
    assert.throws(() => parseRecipeBundle("{"), /invalid_json/);
    assert.throws(
      () => parseRecipeBundle(JSON.stringify({ version: 2, flows: [] })),
      /empty_recipes/,
    );
    assert.throws(
      () =>
        parseRecipeBundle(
          JSON.stringify({
            version: 2,
            flows: [{ name: "x", config: { handler: { kind: "agent", executor_type: "dsh" } } }],
          }),
        ),
      /invalid_recipe/,
    );
  });
});
