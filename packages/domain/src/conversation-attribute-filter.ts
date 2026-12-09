import {
  CONVERSATION_ATTRIBUTE_LIMIT,
  CONVERSATION_ATTRIBUTE_VALUE_LIMIT,
  isConversationAttributeKey,
  type ConversationFieldType,
} from "@regenic/connector-contract";

export const ATTRIBUTE_FILTER_VERSION = 1 as const;
export const ATTRIBUTE_FILTER_MAX_DEPTH = 3;
export const ATTRIBUTE_FILTER_MAX_PREDICATES = 32;
export const ATTRIBUTE_FILTER_MAX_IN_VALUES = 100;

export type ConversationAttributeOperator =
  | "eq"
  | "ne"
  | "in"
  | "contains"
  | "not_contains"
  | "between"
  | "lt"
  | "lte"
  | "gt"
  | "gte"
  | "empty"
  | "not_empty";

export interface ConversationAttributePredicate {
  kind: "predicate";
  key: string;
  field_type: ConversationFieldType;
  operator: ConversationAttributeOperator;
  value?: string;
  values?: string[];
  min?: string;
  max?: string;
  /** Field catalog version captured when the recipe was saved. */
  catalog_version?: string;
}

export interface ConversationAttributeFilterGroup {
  kind: "group";
  operator: "and" | "or";
  children: ConversationAttributeFilterNode[];
}

export type ConversationAttributeFilterNode =
  | ConversationAttributePredicate
  | ConversationAttributeFilterGroup;

export interface ConversationAttributeFilter {
  version: typeof ATTRIBUTE_FILTER_VERSION;
  root: ConversationAttributeFilterNode;
}

export class ConversationAttributeFilterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConversationAttributeFilterError";
  }
}

const TEXT_OPERATORS = new Set<ConversationAttributeOperator>([
  "eq", "ne", "in", "contains", "not_contains", "empty", "not_empty",
]);
const ENUM_OPERATORS = new Set<ConversationAttributeOperator>([
  "eq", "ne", "in", "empty", "not_empty",
]);
const ORDERED_OPERATORS = new Set<ConversationAttributeOperator>([
  "eq", "ne", "in", "between", "lt", "lte", "gt", "gte", "empty", "not_empty",
]);

export function normalizeConversationAttributeFilter(
  input: unknown,
): ConversationAttributeFilter | undefined {
  if (input === undefined || input === null) return undefined;
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ConversationAttributeFilterError("attribute_filter must be an object");
  }
  const record = input as { version?: unknown; root?: unknown };
  if (record.version !== ATTRIBUTE_FILTER_VERSION) {
    throw new ConversationAttributeFilterError(
      `attribute_filter.version must be ${ATTRIBUTE_FILTER_VERSION}`,
    );
  }
  const state = { predicates: 0 };
  const root = normalizeNode(record.root, 1, state);
  if (state.predicates === 0) {
    throw new ConversationAttributeFilterError("attribute_filter needs at least one condition");
  }
  return { version: ATTRIBUTE_FILTER_VERSION, root };
}

function normalizeNode(
  input: unknown,
  depth: number,
  state: { predicates: number },
): ConversationAttributeFilterNode {
  if (depth > ATTRIBUTE_FILTER_MAX_DEPTH) {
    throw new ConversationAttributeFilterError(
      `attribute_filter exceeds maximum depth ${ATTRIBUTE_FILTER_MAX_DEPTH}`,
    );
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ConversationAttributeFilterError("attribute_filter node must be an object");
  }
  const record = input as Record<string, unknown>;
  if (record.kind === "group") {
    if (record.operator !== "and" && record.operator !== "or") {
      throw new ConversationAttributeFilterError("attribute_filter group operator must be and or or");
    }
    if (!Array.isArray(record.children) || record.children.length === 0) {
      throw new ConversationAttributeFilterError("attribute_filter group must have children");
    }
    return {
      kind: "group",
      operator: record.operator,
      children: record.children.map((child) => normalizeNode(child, depth + 1, state)),
    };
  }
  if (record.kind !== "predicate") {
    throw new ConversationAttributeFilterError("attribute_filter node kind is invalid");
  }
  state.predicates += 1;
  if (state.predicates > ATTRIBUTE_FILTER_MAX_PREDICATES) {
    throw new ConversationAttributeFilterError(
      `attribute_filter exceeds ${ATTRIBUTE_FILTER_MAX_PREDICATES} conditions`,
    );
  }
  if (!isConversationAttributeKey(record.key)) {
    throw new ConversationAttributeFilterError("attribute_filter key is invalid");
  }
  const fieldType = readFieldType(record.field_type);
  const operator = readOperator(record.operator);
  const allowed = fieldType === "text"
    ? TEXT_OPERATORS
    : fieldType === "enum"
      ? ENUM_OPERATORS
      : ORDERED_OPERATORS;
  if (!allowed.has(operator)) {
    throw new ConversationAttributeFilterError(
      `${operator} is not valid for ${fieldType}`,
    );
  }
  const base: ConversationAttributePredicate = {
    kind: "predicate",
    key: record.key,
    field_type: fieldType,
    operator,
    ...(typeof record.catalog_version === "string" && record.catalog_version.trim()
      ? { catalog_version: record.catalog_version.trim() }
      : {}),
  };
  if (operator === "empty" || operator === "not_empty") return base;
  if (operator === "in") {
    if (!Array.isArray(record.values) || record.values.length === 0) {
      throw new ConversationAttributeFilterError("in needs at least one value");
    }
    const values = [...new Set(record.values.map(readFilterValue))];
    if (values.length > ATTRIBUTE_FILTER_MAX_IN_VALUES) {
      throw new ConversationAttributeFilterError(
        `in exceeds ${ATTRIBUTE_FILTER_MAX_IN_VALUES} values`,
      );
    }
    values.forEach((value) => assertComparableValue(fieldType, value));
    return { ...base, values };
  }
  if (operator === "between") {
    const min = record.min === undefined ? undefined : readFilterValue(record.min);
    const max = record.max === undefined ? undefined : readFilterValue(record.max);
    if (min === undefined && max === undefined) {
      throw new ConversationAttributeFilterError("between needs min or max");
    }
    if (min !== undefined) assertComparableValue(fieldType, min);
    if (max !== undefined) assertComparableValue(fieldType, max);
    return { ...base, ...(min !== undefined ? { min } : {}), ...(max !== undefined ? { max } : {}) };
  }
  const value = readFilterValue(record.value);
  assertComparableValue(fieldType, value);
  return { ...base, value };
}

function readFieldType(value: unknown): ConversationFieldType {
  if (value === "text" || value === "number" || value === "date" || value === "datetime" || value === "enum") {
    return value;
  }
  throw new ConversationAttributeFilterError("attribute_filter field_type is invalid");
}

function readOperator(value: unknown): ConversationAttributeOperator {
  const operators: readonly ConversationAttributeOperator[] = [
    "eq", "ne", "in", "contains", "not_contains", "between",
    "lt", "lte", "gt", "gte", "empty", "not_empty",
  ];
  if (typeof value === "string" && operators.includes(value as ConversationAttributeOperator)) {
    return value as ConversationAttributeOperator;
  }
  throw new ConversationAttributeFilterError("attribute_filter operator is invalid");
}

function readFilterValue(value: unknown): string {
  if (typeof value !== "string") {
    throw new ConversationAttributeFilterError("attribute_filter value must be a string");
  }
  const text = value.trim();
  if (!text || text.length > CONVERSATION_ATTRIBUTE_VALUE_LIMIT) {
    throw new ConversationAttributeFilterError(
      `attribute_filter value must contain 1-${CONVERSATION_ATTRIBUTE_VALUE_LIMIT} characters`,
    );
  }
  return text;
}

function assertComparableValue(type: ConversationFieldType, value: string): void {
  if (type !== "text" && type !== "enum" && typedAttributeValue(type, value) === undefined) {
    throw new ConversationAttributeFilterError(`${value} is not a valid ${type}`);
  }
}

export function conversationAttributeFilterMatches(
  filter: ConversationAttributeFilter | undefined,
  attributes: Readonly<Record<string, string>> | null | undefined,
): boolean {
  if (!filter) return true;
  return nodeMatches(filter.root, attributes ?? {});
}

function nodeMatches(
  node: ConversationAttributeFilterNode,
  attributes: Readonly<Record<string, string>>,
): boolean {
  if (node.kind === "group") {
    return node.operator === "and"
      ? node.children.every((child) => nodeMatches(child, attributes))
      : node.children.some((child) => nodeMatches(child, attributes));
  }
  return predicateMatches(node, attributes[node.key]);
}

function predicateMatches(
  predicate: ConversationAttributePredicate,
  raw: string | undefined,
): boolean {
  if (predicate.operator === "empty") return raw === undefined || raw === "";
  if (predicate.operator === "not_empty") return raw !== undefined && raw !== "";
  if (raw === undefined || raw === "") return false;
  if (predicate.operator === "contains" || predicate.operator === "not_contains") {
    const has = raw.toLocaleLowerCase().includes((predicate.value ?? "").toLocaleLowerCase());
    return predicate.operator === "contains" ? has : !has;
  }
  const left = typedAttributeValue(predicate.field_type, raw);
  if (left === undefined) return false;
  if (predicate.operator === "in") {
    return (predicate.values ?? []).some((value) => compareTyped(
      left,
      typedAttributeValue(predicate.field_type, value),
    ) === 0);
  }
  if (predicate.operator === "between") {
    const min = predicate.min === undefined
      ? undefined
      : typedAttributeValue(predicate.field_type, predicate.min);
    const max = predicate.max === undefined
      ? undefined
      : typedAttributeValue(predicate.field_type, predicate.max);
    return (min === undefined || compareTyped(left, min) >= 0)
      && (max === undefined || compareTyped(left, max) <= 0);
  }
  const right = predicate.value === undefined
    ? undefined
    : typedAttributeValue(predicate.field_type, predicate.value);
  if (right === undefined) return false;
  const comparison = compareTyped(left, right);
  if (predicate.operator === "eq") return comparison === 0;
  if (predicate.operator === "ne") return comparison !== 0;
  if (predicate.operator === "lt") return comparison < 0;
  if (predicate.operator === "lte") return comparison <= 0;
  if (predicate.operator === "gt") return comparison > 0;
  return comparison >= 0;
}

type TypedAttributeValue = string | number;

export function typedAttributeValue(
  type: ConversationFieldType,
  raw: string,
): TypedAttributeValue | undefined {
  if (type === "text") return raw.toLocaleLowerCase();
  if (type === "enum") return raw;
  if (type === "number") {
    if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(raw)) return undefined;
    const value = Number(raw);
    return Number.isFinite(value) ? value : undefined;
  }
  if (type === "date") {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
    if (!match) return undefined;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const millis = Date.UTC(year, month - 1, day);
    const date = new Date(millis);
    return date.getUTCFullYear() === year
      && date.getUTCMonth() === month - 1
      && date.getUTCDate() === day
      ? Math.floor(millis / 86_400_000)
      : undefined;
  }
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(raw)) return undefined;
  const millis = Date.parse(raw);
  return Number.isFinite(millis) ? millis : undefined;
}

function compareTyped(left: TypedAttributeValue, right: TypedAttributeValue | undefined): number {
  if (right === undefined) return Number.NaN;
  return left < right ? -1 : left > right ? 1 : 0;
}

export function conversationAttributeFilterKeys(
  filter: ConversationAttributeFilter | undefined,
): string[] {
  if (!filter) return [];
  const keys = new Set<string>();
  visitPredicates(filter.root, (predicate) => keys.add(predicate.key));
  return [...keys].sort();
}

export function conversationAttributePredicateCount(
  filter: ConversationAttributeFilter | undefined,
): number {
  let count = 0;
  if (filter) visitPredicates(filter.root, () => { count += 1; });
  return count;
}

function visitPredicates(
  node: ConversationAttributeFilterNode,
  visit: (predicate: ConversationAttributePredicate) => void,
): void {
  if (node.kind === "predicate") {
    visit(node);
    return;
  }
  node.children.forEach((child) => visitPredicates(child, visit));
}

/** Conservative overlap check. OR trees are treated as possibly overlapping. */
export function conversationAttributeFiltersCanOverlap(
  left: ConversationAttributeFilter | undefined,
  right: ConversationAttributeFilter | undefined,
): boolean {
  if (!left || !right) return true;
  const leftEqualities = topLevelAndEqualities(left.root);
  const rightEqualities = topLevelAndEqualities(right.root);
  if (!leftEqualities || !rightEqualities) return true;
  for (const [key, leftValues] of leftEqualities) {
    const rightValues = rightEqualities.get(key);
    if (rightValues && ![...leftValues].some((value) => rightValues.has(value))) return false;
  }
  return true;
}

function topLevelAndEqualities(
  node: ConversationAttributeFilterNode,
): Map<string, Set<string>> | undefined {
  const predicates = node.kind === "group"
    ? node.operator === "and"
      ? node.children
      : undefined
    : [node];
  if (!predicates) return undefined;
  const result = new Map<string, Set<string>>();
  for (const child of predicates) {
    if (child.kind !== "predicate" || (child.operator !== "eq" && child.operator !== "in")) continue;
    const values = child.operator === "eq"
      ? new Set([child.value ?? ""])
      : new Set(child.values ?? []);
    const current = result.get(child.key);
    result.set(
      child.key,
      current ? new Set([...current].filter((value) => values.has(value))) : values,
    );
  }
  return result;
}

export interface IndexedConversationAttribute {
  key: string;
  raw_value: string;
  text_value: string | null;
  enum_value: string | null;
  number_value: number | null;
  date_value: number | null;
  datetime_value: number | null;
}

/** Build the rebuildable cell index from the canonical string bag. */
export function indexConversationAttributes(
  attributes: Readonly<Record<string, string>>,
  _types: Readonly<Record<string, ConversationFieldType>> = {},
): IndexedConversationAttribute[] {
  return Object.entries(attributes)
    .slice(0, CONVERSATION_ATTRIBUTE_LIMIT)
    .map(([key, raw_value]) => {
      const number = typedAttributeValue("number", raw_value);
      const date = typedAttributeValue("date", raw_value);
      const datetime = typedAttributeValue("datetime", raw_value);
      return {
        key,
        raw_value,
        // Keep every projection so a saved recipe's type snapshot stays queryable
        // even while its connector catalog is unavailable or has since changed.
        text_value: raw_value.toLocaleLowerCase(),
        enum_value: raw_value,
        number_value: typeof number === "number" ? number : null,
        date_value: typeof date === "number" ? date : null,
        datetime_value: typeof datetime === "number" ? datetime : null,
      };
    });
}
