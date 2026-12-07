/** Opaque work-unit type stamped by a connector. Kernel equality-matches only. */

import type { CopyRef } from "./copy";
import {
  CONVERSATION_ATTRIBUTE_LIMIT,
  CONVERSATION_ATTRIBUTE_VALUE_LIMIT,
  CONVERSATION_FIELD_OPTION_LIMIT,
  isConversationAttributeKey,
  normalizeUnitKind,
  type ConversationFieldEntry,
  type ConversationFieldOption,
  type ConversationFieldType,
  type SubjectCatalog,
  type UnitKindEntry,
} from "@regenic/connector-contract";

export { normalizeUnitKind };
export type { ConversationFieldEntry, ConversationFieldOption, ConversationFieldType, SubjectCatalog, UnitKindEntry };

export function labelForUnitKind(
  catalogs: ReadonlyArray<{
    source?: string;
    kinds: ReadonlyArray<{ id: string; label: string }>;
  }>,
  source: string | undefined,
  unitKind: string | undefined,
): string | undefined {
  const id = normalizeUnitKind(unitKind);
  if (!id) {
    return undefined;
  }
  const fromSource = catalogs
    .find((catalog) => catalog.source === source)
    ?.kinds.find((kind) => kind.id === id);
  if (fromSource) {
    return fromSource.label;
  }
  for (const catalog of catalogs) {
    const found = catalog.kinds.find((kind) => kind.id === id);
    if (found) {
      return found.label;
    }
  }
  return id;
}

export function readSubjectCatalog(
  input?: { kinds?: unknown; conversation_fields?: unknown } | null,
): SubjectCatalog {
  const raw = Array.isArray(input?.kinds) ? input.kinds : [];
  const seen = new Set<string>();
  const kinds: UnitKindEntry[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") {
      continue;
    }
    const record = entry as { id?: unknown; label?: unknown };
    const id = normalizeUnitKind(record.id);
    const label = readCopyRef(record.label) ?? id;
    if (!id || !label || seen.has(id)) {
      continue;
    }
    seen.add(id);
    kinds.push({ id, label });
  }
  const fields = readConversationFields(input?.conversation_fields);
  return fields.length > 0 ? { kinds, conversation_fields: fields } : { kinds };
}

function readConversationFields(value: unknown): ConversationFieldEntry[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const seen = new Set<string>();
  const fields: ConversationFieldEntry[] = [];
  for (const entry of value) {
    if (fields.length >= CONVERSATION_ATTRIBUTE_LIMIT) break;
    if (!entry || typeof entry !== "object") continue;
    const record = entry as { key?: unknown; label?: unknown; type?: unknown; options?: unknown };
    if (!isConversationAttributeKey(record.key) || seen.has(record.key)) continue;
    const label = readCopyRef(record.label);
    if (!label) continue;
    seen.add(record.key);
    if (record.type === "number" || record.type === "date" || record.type === "datetime") {
      fields.push({ key: record.key, label, type: record.type });
      continue;
    }
    const options = record.type === "enum" ? readFieldOptions(record.options) : [];
    // An enum without one usable option is compared as text.
    fields.push(options.length > 0 ? { key: record.key, label, type: "enum", options } : { key: record.key, label });
  }
  return fields;
}

function readFieldOptions(value: unknown): ConversationFieldOption[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const options: ConversationFieldOption[] = [];
  for (const entry of value) {
    if (options.length >= CONVERSATION_FIELD_OPTION_LIMIT) break;
    if (!entry || typeof entry !== "object") continue;
    const record = entry as { value?: unknown; label?: unknown };
    const code = typeof record.value === "string" ? record.value.trim() : "";
    if (!code || code.length > CONVERSATION_ATTRIBUTE_VALUE_LIMIT || seen.has(code)) continue;
    const label = readCopyRef(record.label);
    if (!label) continue;
    seen.add(code);
    options.push({ value: code, label });
  }
  return options;
}

function readCopyRef(value: unknown): CopyRef | undefined {
  if (typeof value === "string") {
    const text = value.replace(/\s+/g, " ").trim();
    return text || undefined;
  }
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const record = value as { key?: unknown; literal?: unknown; params?: unknown };
  if (typeof record.literal === "string") {
    const text = record.literal.replace(/\s+/g, " ").trim();
    return text ? { literal: text } : undefined;
  }
  if (typeof record.key === "string" && record.key.replace(/\s+/g, " ").trim()) {
    const key = record.key.replace(/\s+/g, " ").trim();
    return typeof record.params === "object" && record.params
      ? { key, params: record.params as Record<string, string | number> }
      : key;
  }
  return undefined;
}
