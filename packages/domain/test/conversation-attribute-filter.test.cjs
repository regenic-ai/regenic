const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const {
  conversationAttributeFilterKeys,
  conversationAttributeFilterMatches,
  conversationAttributeFiltersCanOverlap,
  normalizeConversationAttributeFilter,
  recipeMatches,
  typedAttributeValue,
} = require("../dist/index.js");

const predicate = (key, field_type, operator, extra = {}) => ({
  kind: "predicate",
  key,
  field_type,
  operator,
  ...extra,
});

describe("conversation attribute filters", () => {
  it("normalizes and evaluates nested and/or groups", () => {
    const filter = normalizeConversationAttributeFilter({
      version: 1,
      root: {
        kind: "group",
        operator: "and",
        children: [
          predicate("status", "enum", "in", { values: ["open", "waiting"] }),
          {
            kind: "group",
            operator: "or",
            children: [
              predicate("score", "number", "gte", { value: "10" }),
              predicate("priority", "text", "contains", { value: "urgent" }),
            ],
          },
        ],
      },
    });

    assert.deepEqual(conversationAttributeFilterKeys(filter), ["priority", "score", "status"]);
    assert.equal(conversationAttributeFilterMatches(filter, { status: "open", score: "10" }), true);
    assert.equal(
      conversationAttributeFilterMatches(filter, { status: "waiting", priority: "Very Urgent" }),
      true,
    );
    assert.equal(conversationAttributeFilterMatches(filter, { status: "closed", score: "99" }), false);
  });

  it("only lets missing values satisfy empty", () => {
    const empty = normalizeConversationAttributeFilter({
      version: 1,
      root: predicate("owner", "text", "empty"),
    });
    const notEqual = normalizeConversationAttributeFilter({
      version: 1,
      root: predicate("owner", "text", "ne", { value: "alice" }),
    });
    assert.equal(conversationAttributeFilterMatches(empty, {}), true);
    assert.equal(conversationAttributeFilterMatches(notEqual, {}), false);
  });

  it("rejects malformed typed values and trees", () => {
    assert.equal(typedAttributeValue("date", "2026-02-29"), undefined);
    assert.equal(typedAttributeValue("datetime", "2026-01-01T00:00:00+08:00"), undefined);
    assert.throws(() => normalizeConversationAttributeFilter({
      version: 1,
      root: predicate("score", "number", "gte", { value: "ten" }),
    }), /valid number/);
    assert.throws(() => normalizeConversationAttributeFilter({
      version: 1,
      root: {
        kind: "group",
        operator: "and",
        children: [{
          kind: "group",
          operator: "and",
          children: [{
            kind: "group",
            operator: "and",
            children: [predicate("status", "text", "eq", { value: "open" })],
          }],
        }],
      },
    }), /maximum depth/);
  });

  it("integrates with recipe matching and detects disjoint equality scopes", () => {
    const open = normalizeConversationAttributeFilter({
      version: 1,
      root: predicate("status", "enum", "eq", { value: "open" }),
    });
    const closed = normalizeConversationAttributeFilter({
      version: 1,
      root: predicate("status", "enum", "eq", { value: "closed" }),
    });
    assert.equal(conversationAttributeFiltersCanOverlap(open, closed), false);
    assert.equal(recipeMatches(
      { source: "crm", attribute_filter: open },
      {
        record_class: "utterance",
        thread_facet: "active",
        source: "crm",
        thread_id: "crm:1",
        attributes: { status: "open" },
      },
      "attribute_change",
    ), true);
  });
});
