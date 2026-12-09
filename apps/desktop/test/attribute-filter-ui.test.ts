import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  attributeCatalogProblem,
  attributeFilterIncompleteCount,
  attributeUnknownOptionValues,
  attributeValueProblem,
  canNestAttributeGroup,
  datetimeToLocalInput,
  isAttributeValueValid,
  localInputToDatetime,
  summarizeAttributeFilter,
  withAttributeOperator,
  type AttributePredicate,
  type AttributeSummaryText,
} from "../src/renderer/src/attribute-filter-ui.ts";
import type {
  ConversationAttributeFilterNode,
  ConversationFieldOptionDefinition,
} from "../src/renderer/src/types.ts";

const fields: ConversationFieldOptionDefinition[] = [
  {
    key: "stage",
    label: "Stage",
    type: "enum",
    options: [{ value: "quote", label: "Quote" }, { value: "won", label: "Won" }],
    catalog_version: "v2",
  },
  { key: "amount", label: "Amount", type: "number", catalog_version: "v2" },
  { key: "due", label: "Due", type: "date" },
  { key: "owner", label: "Owner" },
];

const text: AttributeSummaryText = {
  operator: (operator, type) => `${type === "date" ? "date:" : ""}${operator}`,
  and: " AND ",
  or: " OR ",
  list: "|",
  range: (min, max) => `from ${min} to ${max}`,
};

function predicate(input: Omit<AttributePredicate, "kind">): AttributePredicate {
  return { kind: "predicate", ...input };
}

describe("attribute filter editor model", () => {
  it("validates values the same way the API compares them", () => {
    assert.equal(isAttributeValueValid("number", "50000"), true);
    assert.equal(isAttributeValueValid("number", "12.5"), true);
    assert.equal(isAttributeValueValid("number", "1e5"), false);
    assert.equal(isAttributeValueValid("number", "007"), false);
    assert.equal(isAttributeValueValid("date", "2026-02-29"), false);
    assert.equal(isAttributeValueValid("date", "2028-02-29"), true);
    assert.equal(isAttributeValueValid("datetime", "2026-12-09T08:00:00.000Z"), true);
    assert.equal(isAttributeValueValid("datetime", "2026-12-09T08:00"), false);
    assert.equal(isAttributeValueValid("text", "x".repeat(201)), false);
  });

  it("reports value problems that would block a save", () => {
    assert.deepEqual(
      attributeValueProblem(predicate({ key: "stage", field_type: "enum", operator: "in", values: [] })),
      { kind: "need_value" },
    );
    assert.deepEqual(
      attributeValueProblem(predicate({ key: "amount", field_type: "number", operator: "gte", value: "lots" })),
      { kind: "invalid_value", value: "lots" },
    );
    assert.deepEqual(
      attributeValueProblem(predicate({ key: "due", field_type: "date", operator: "between", min: "2026-12-31", max: "2026-01-01" })),
      { kind: "range_reversed" },
    );
    assert.equal(
      attributeValueProblem(predicate({ key: "amount", field_type: "number", operator: "between", max: "10" })),
      null,
    );
    assert.equal(attributeValueProblem(predicate({ key: "owner", field_type: "text", operator: "empty" })), null);
  });

  it("treats catalog drift as a warning and skips it before the catalog loads", () => {
    const stale = predicate({ key: "stage", field_type: "enum", operator: "in", values: ["lost"], catalog_version: "v1" });
    assert.deepEqual(attributeCatalogProblem(stale, fields), { kind: "options_removed", values: ["lost"] });
    assert.equal(attributeCatalogProblem(stale, []), null);
    assert.deepEqual(
      attributeCatalogProblem(predicate({ key: "amount", field_type: "text", operator: "eq", value: "1" }), fields),
      { kind: "type_changed", from: "text", to: "number" },
    );
    assert.deepEqual(
      attributeCatalogProblem(predicate({ key: "gone", field_type: "text", operator: "eq", value: "x" }), fields),
      { kind: "field_removed" },
    );
    assert.deepEqual(
      attributeCatalogProblem(predicate({ key: "amount", field_type: "number", operator: "gte", value: "1", catalog_version: "v1" }), fields),
      { kind: "catalog_changed" },
    );
    const root: ConversationAttributeFilterNode = { kind: "group", operator: "and", children: [stale] };
    assert.equal(attributeFilterIncompleteCount(root), 0);
    assert.deepEqual(attributeUnknownOptionValues(stale, fields[0]), ["lost"]);
    assert.deepEqual(attributeUnknownOptionValues(stale, undefined), []);
  });

  it("keeps the picked value when switching operators and never stores empty bounds", () => {
    const eq = predicate({ key: "amount", field_type: "number", operator: "eq", value: "5", catalog_version: "v2" });
    assert.deepEqual(withAttributeOperator(eq, "in"), {
      kind: "predicate", key: "amount", field_type: "number", operator: "in", values: ["5"], catalog_version: "v2",
    });
    assert.deepEqual(withAttributeOperator(eq, "between"), {
      kind: "predicate", key: "amount", field_type: "number", operator: "between", min: "5", catalog_version: "v2",
    });
    const empty = withAttributeOperator({ ...eq, value: "" }, "between");
    assert.equal("min" in empty, false);
    assert.deepEqual(withAttributeOperator(eq, "not_empty"), {
      kind: "predicate", key: "amount", field_type: "number", operator: "not_empty", catalog_version: "v2",
    });
  });

  it("allows a nested group only while its conditions stay within three levels", () => {
    assert.equal(canNestAttributeGroup(1), true);
    assert.equal(canNestAttributeGroup(2), false);
  });

  it("summarizes the whole tree in one sentence once every condition is complete", () => {
    const root: ConversationAttributeFilterNode = {
      kind: "group",
      operator: "and",
      children: [
        predicate({ key: "stage", field_type: "enum", operator: "in", values: ["quote", "won"] }),
        {
          kind: "group",
          operator: "or",
          children: [
            predicate({ key: "amount", field_type: "number", operator: "between", min: "1000", max: "50000" }),
            predicate({ key: "due", field_type: "date", operator: "lt", value: "2026-12-31" }),
          ],
        },
      ],
    };
    assert.equal(
      summarizeAttributeFilter(root, fields, text, "en-US"),
      "Stage in Quote|Won AND (Amount from 1,000 to 50,000 OR Due date:lt 2026-12-31)",
    );
    const pending: ConversationAttributeFilterNode = {
      kind: "group",
      operator: "and",
      children: [predicate({ key: "amount", field_type: "number", operator: "gte", value: "" })],
    };
    assert.equal(summarizeAttributeFilter(pending, fields, text), null);
  });

  it("round-trips datetime inputs through UTC", () => {
    const iso = localInputToDatetime("2026-12-09T08:30");
    assert.match(iso, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.equal(datetimeToLocalInput(iso), "2026-12-09T08:30");
    assert.equal(localInputToDatetime(""), "");
    assert.equal(datetimeToLocalInput("not a time"), "");
  });
});
