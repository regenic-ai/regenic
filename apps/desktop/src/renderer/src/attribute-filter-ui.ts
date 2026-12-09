import type {
  ConversationAttributeFilterNode,
  ConversationAttributeOperator,
  ConversationFieldOptionDefinition,
  ConversationFieldType,
} from "./types";

export const ATTRIBUTE_FILTER_MAX_DEPTH = 3;
export const ATTRIBUTE_FILTER_MAX_PREDICATES = 32;
export const ATTRIBUTE_FILTER_MAX_IN_VALUES = 100;
export const ATTRIBUTE_FILTER_VALUE_LIMIT = 200;

export type AttributePredicate = Extract<ConversationAttributeFilterNode, { kind: "predicate" }>;

export const ATTRIBUTE_OPERATORS: Record<ConversationFieldType, ConversationAttributeOperator[]> = {
  text: ["eq", "ne", "in", "contains", "not_contains", "empty", "not_empty"],
  enum: ["eq", "ne", "in", "empty", "not_empty"],
  number: ["eq", "ne", "gt", "gte", "lt", "lte", "between", "in", "empty", "not_empty"],
  date: ["eq", "ne", "gt", "gte", "lt", "lte", "between", "in", "empty", "not_empty"],
  datetime: ["gt", "gte", "lt", "lte", "between", "eq", "ne", "in", "empty", "not_empty"],
};

export function attributeFieldType(field: Pick<ConversationFieldOptionDefinition, "type">): ConversationFieldType {
  return field.type ?? "text";
}

export function operatorTakesNoValue(operator: ConversationAttributeOperator): boolean {
  return operator === "empty" || operator === "not_empty";
}

/** Mirrors the API's typed comparison so the editor rejects what a save would. */
export function isAttributeValueValid(type: ConversationFieldType, raw: string): boolean {
  const value = raw.trim();
  if (!value || value.length > ATTRIBUTE_FILTER_VALUE_LIMIT) return false;
  if (type === "text" || type === "enum") return true;
  if (type === "number") {
    return /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value) && Number.isFinite(Number(value));
  }
  if (type === "date") {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    if (!match) return false;
    const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
  }
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value) && Number.isFinite(Date.parse(value));
}

function comparable(type: ConversationFieldType, raw: string): number | undefined {
  if (!isAttributeValueValid(type, raw)) return undefined;
  if (type === "number") return Number(raw);
  if (type === "date" || type === "datetime") return Date.parse(type === "date" ? `${raw}T00:00:00Z` : raw);
  return undefined;
}

const pad = (value: number) => String(value).padStart(2, "0");

/** `<input type="datetime-local">` value for a stored UTC instant. */
export function datetimeToLocalInput(iso: string | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function localInputToDatetime(local: string): string {
  if (!local) return "";
  const date = new Date(local);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

/** Blocks saving: the API would reject the condition. */
export type AttributeValueProblem =
  | { kind: "need_value" }
  | { kind: "invalid_value"; value: string }
  | { kind: "range_reversed" }
  | { kind: "too_many_values" };

/**
 * Warns only: the saved type snapshot keeps evaluating against the index,
 * but the condition may no longer mean what the user picked.
 */
export type AttributeCatalogProblem =
  | { kind: "field_removed" }
  | { kind: "type_changed"; from: ConversationFieldType; to: ConversationFieldType }
  | { kind: "options_removed"; values: string[] }
  | { kind: "catalog_changed" };

export function attributeValueProblem(node: AttributePredicate): AttributeValueProblem | null {
  if (operatorTakesNoValue(node.operator)) return null;
  if (node.operator === "in") {
    const values = node.values ?? [];
    if (values.length === 0) return { kind: "need_value" };
    if (values.length > ATTRIBUTE_FILTER_MAX_IN_VALUES) return { kind: "too_many_values" };
    const invalid = values.find((value) => !isAttributeValueValid(node.field_type, value));
    return invalid === undefined ? null : { kind: "invalid_value", value: invalid };
  }
  if (node.operator === "between") {
    const min = node.min?.trim() ?? "";
    const max = node.max?.trim() ?? "";
    if (!min && !max) return { kind: "need_value" };
    for (const value of [min, max]) {
      if (value && !isAttributeValueValid(node.field_type, value)) return { kind: "invalid_value", value };
    }
    const low = min ? comparable(node.field_type, min) : undefined;
    const high = max ? comparable(node.field_type, max) : undefined;
    return low !== undefined && high !== undefined && low > high ? { kind: "range_reversed" } : null;
  }
  const value = node.value?.trim() ?? "";
  if (!value) return { kind: "need_value" };
  return isAttributeValueValid(node.field_type, value) ? null : { kind: "invalid_value", value };
}

/** Enum values saved on the condition that the current catalog no longer lists. */
export function attributeUnknownOptionValues(
  node: AttributePredicate,
  field: ConversationFieldOptionDefinition | undefined,
): string[] {
  if (node.field_type !== "enum" || !field?.options?.length || operatorTakesNoValue(node.operator)) return [];
  const known = new Set(field.options.map((option) => option.value));
  const picked = node.operator === "in" ? node.values ?? [] : node.value ? [node.value] : [];
  return picked.filter((value) => !known.has(value));
}

/** Pass `fields` only once the source catalog has loaded; an empty list means unknown. */
export function attributeCatalogProblem(
  node: AttributePredicate,
  fields: ConversationFieldOptionDefinition[],
): AttributeCatalogProblem | null {
  if (fields.length === 0) return null;
  const field = fields.find((entry) => entry.key === node.key);
  if (!field) return { kind: "field_removed" };
  const currentType = attributeFieldType(field);
  if (currentType !== node.field_type) {
    return { kind: "type_changed", from: node.field_type, to: currentType };
  }
  const removed = attributeUnknownOptionValues(node, field);
  if (removed.length) return { kind: "options_removed", values: removed };
  return node.catalog_version && field.catalog_version && node.catalog_version !== field.catalog_version
    ? { kind: "catalog_changed" }
    : null;
}

export function attributePredicateCount(node: ConversationAttributeFilterNode | undefined): number {
  if (!node) return 0;
  return node.kind === "predicate"
    ? 1
    : node.children.reduce((total, child) => total + attributePredicateCount(child), 0);
}

export function attributeFilterIncompleteCount(node: ConversationAttributeFilterNode | undefined): number {
  if (!node) return 0;
  if (node.kind === "group") {
    return node.children.reduce((total, child) => total + attributeFilterIncompleteCount(child), 0);
  }
  return attributeValueProblem(node) ? 1 : 0;
}

/** Depth counts the root group as 1, matching the API's limit of 3. */
export function canNestAttributeGroup(groupDepth: number): boolean {
  return groupDepth + 2 <= ATTRIBUTE_FILTER_MAX_DEPTH;
}

/** Carries the picked value across operators so switching "is" to "is one of" keeps it. */
export function withAttributeOperator(
  node: AttributePredicate,
  operator: ConversationAttributeOperator,
): AttributePredicate {
  const first = node.operator === "in" ? node.values?.[0] : node.operator === "between" ? node.min ?? node.max : node.value;
  const base: AttributePredicate = {
    kind: "predicate",
    key: node.key,
    field_type: node.field_type,
    operator,
    ...(node.catalog_version ? { catalog_version: node.catalog_version } : {}),
  };
  if (operatorTakesNoValue(operator)) return base;
  if (operator === "in") {
    const values = node.operator === "in" ? node.values ?? [] : first ? [first] : [];
    return { ...base, values };
  }
  if (operator === "between") {
    if (node.operator === "between") {
      return { ...base, ...(node.min ? { min: node.min } : {}), ...(node.max ? { max: node.max } : {}) };
    }
    return first ? { ...base, min: first } : base;
  }
  return { ...base, value: first ?? "" };
}

export interface AttributeSummaryText {
  operator: (operator: ConversationAttributeOperator, type: ConversationFieldType) => string;
  and: string;
  or: string;
  list: string;
  range: (min: string, max: string) => string;
}

export function formatAttributeValue(
  type: ConversationFieldType,
  raw: string,
  field: ConversationFieldOptionDefinition | undefined,
  locale?: string,
): string {
  if (type === "enum") return field?.options?.find((option) => option.value === raw)?.label ?? raw;
  if (type === "number" && isAttributeValueValid("number", raw)) {
    const decimals = raw.split(".")[1]?.length ?? 0;
    return Number(raw).toLocaleString(locale, { maximumFractionDigits: decimals });
  }
  if (type === "datetime" && isAttributeValueValid("datetime", raw)) {
    return new Date(raw).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" });
  }
  return raw;
}

/** One sentence for the whole tree, or null until every condition is complete. */
export function summarizeAttributeFilter(
  root: ConversationAttributeFilterNode | undefined,
  fields: ConversationFieldOptionDefinition[],
  text: AttributeSummaryText,
  locale?: string,
): string | null {
  if (!root || attributeFilterIncompleteCount(root) > 0) return null;
  const visit = (node: ConversationAttributeFilterNode, nested: boolean): string => {
    if (node.kind === "group") {
      const parts = node.children.map((child) => visit(child, true));
      const joined = parts.join(node.operator === "and" ? text.and : text.or);
      return nested && parts.length > 1 ? `(${joined})` : joined;
    }
    const field = fields.find((entry) => entry.key === node.key);
    const label = field?.label ?? node.key;
    const show = (raw: string) => formatAttributeValue(node.field_type, raw, field, locale);
    const op = (operator: ConversationAttributeOperator) => text.operator(operator, node.field_type);
    if (operatorTakesNoValue(node.operator)) return `${label} ${op(node.operator)}`;
    if (node.operator === "in") {
      return `${label} ${op("in")} ${(node.values ?? []).map(show).join(text.list)}`;
    }
    if (node.operator === "between") {
      const min = node.min?.trim();
      const max = node.max?.trim();
      if (min && max) return `${label} ${text.range(show(min), show(max))}`;
      return min ? `${label} ${op("gte")} ${show(min)}` : `${label} ${op("lte")} ${show(max ?? "")}`;
    }
    return `${label} ${op(node.operator)} ${show(node.value ?? "")}`;
  };
  return visit(root, false);
}
