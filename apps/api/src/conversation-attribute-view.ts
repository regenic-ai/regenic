export interface ConversationAttributeFieldView {
  key: string;
  label: string;
  type: "text" | "number" | "date" | "datetime" | "enum";
  value: string;
  display: string;
  known_option: boolean;
}

export interface ConversationAttributePanel {
  thread_id: string;
  source: string;
  source_label: string;
  observed_at: string | null;
  fields: ConversationAttributeFieldView[];
}

const FIELD_TYPES = new Set(["text", "number", "date", "datetime", "enum"]);

export function conversationAttributePanel(input: {
  threadId: string;
  source: string;
  sourceLabel: string;
  observedAt: string | null;
  attributes: Record<string, string>;
  fields: ReadonlyArray<{
    key: string;
    label: string;
    type?: string;
    options?: ReadonlyArray<{ value: string; label: string }>;
  }>;
}): ConversationAttributePanel {
  const declared = new Map(input.fields.map((field) => [field.key, field]));
  const ordered = [
    ...input.fields.map((field) => field.key),
    ...Object.keys(input.attributes).filter((key) => !declared.has(key)).sort(),
  ];
  const fields: ConversationAttributeFieldView[] = [];
  for (const key of ordered) {
    const value = input.attributes[key];
    if (value === undefined) continue;
    const field = declared.get(key);
    const type = field?.type && FIELD_TYPES.has(field.type) ? field.type : "text";
    const option = type === "enum"
      ? field?.options?.find((item) => item.value === value)
      : undefined;
    fields.push({
      key,
      label: field?.label || key,
      type: type as ConversationAttributeFieldView["type"],
      value,
      display: option?.label || value,
      known_option: type !== "enum" || Boolean(option),
    });
  }
  return {
    thread_id: input.threadId,
    source: input.source,
    source_label: input.sourceLabel,
    observed_at: input.observedAt,
    fields,
  };
}
