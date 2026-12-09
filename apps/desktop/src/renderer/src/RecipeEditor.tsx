import { MenuSelect } from "./MenuSelect";
import { RecipeRow } from "./RecipeRow";
import { InfoTip } from "./InfoTip";
import {
  unitKindsForSource,
  withSuggestedName,
  type RecipeDraft,
  type Translate,
} from "./recipe-draft";
import { overlappingPriorityGroup, previewRecipeMatch, recipeTextMatches, recipeTitleMatches } from "./recipe-preview";
import type {
  ConversationAttributeFilterNode,
  ConversationAttributeOperator,
  ConversationFieldOptionDefinition,
  RecipeSourceOption,
} from "./types";
import { useId, useRef, useState, type Dispatch, type SetStateAction } from "react";

type FilterKey = "text_contains" | "text_excludes" | "title_contains" | "title_excludes";
const TEXT_FILTER_KEYS: FilterKey[] = ["text_contains", "text_excludes"];
const TITLE_FILTER_KEYS: FilterKey[] = ["title_contains", "title_excludes"];

function activeFilterKeys(draft: RecipeDraft): FilterKey[] {
  return [
    ...(draft.trigger_kind === "push" ? TEXT_FILTER_KEYS : []),
    ...(draft.scope === "source" ? TITLE_FILTER_KEYS : []),
  ];
}

function isFilterKey(key: string): key is FilterKey {
  return (TEXT_FILTER_KEYS as string[]).includes(key) || (TITLE_FILTER_KEYS as string[]).includes(key);
}

function filterFieldKey(key: FilterKey): "recipes.filterBody" | "recipes.filterTitle" {
  return key.startsWith("title_") ? "recipes.filterTitle" : "recipes.filterBody";
}

function filterAddKey(key: FilterKey): "recipes.filterContains" | "recipes.filterExcludes" | "recipes.filterTitleContains" | "recipes.filterTitleExcludes" {
  if (key === "title_contains") return "recipes.filterTitleContains";
  if (key === "title_excludes") return "recipes.filterTitleExcludes";
  return key === "text_contains" ? "recipes.filterContains" : "recipes.filterExcludes";
}

function filterRemoveKey(key: FilterKey): "recipes.filterRemoveContains" | "recipes.filterRemoveExcludes" | "recipes.filterRemoveTitleContains" | "recipes.filterRemoveTitleExcludes" {
  if (key === "title_contains") return "recipes.filterRemoveTitleContains";
  if (key === "title_excludes") return "recipes.filterRemoveTitleExcludes";
  return key === "text_contains" ? "recipes.filterRemoveContains" : "recipes.filterRemoveExcludes";
}

export function TextFilterConditions({
  draft,
  setDraft,
  t,
}: {
  draft: RecipeDraft;
  setDraft: Dispatch<SetStateAction<RecipeDraft>>;
  t: Translate;
}) {
  const [added, setAdded] = useState<FilterKey[]>([]);
  const [testText, setTestText] = useState("");
  const [testTitle, setTestTitle] = useState("");
  const [testOpen, setTestOpen] = useState(false);
  const inputs = useRef<Partial<Record<FilterKey, HTMLInputElement | null>>>({});
  const addControl = useRef<HTMLDivElement>(null);
  const nextFocus = useRef<FilterKey | null>(null);
  const id = useId();
  const keys = activeFilterKeys(draft);
  const shown = keys.filter((key) => draft[key] !== "" || added.includes(key));
  const available = keys.filter((key) => !shown.includes(key));
  const textShown = shown.some((key) => key.startsWith("text_"));
  const titleShown = shown.some((key) => key.startsWith("title_"));
  const complete = shown.length > 0 && shown.every((key) => draft[key].trim());
  const samplesReady = (!textShown || testText !== "") && (!titleShown || testTitle !== "");
  const textPassed = !textShown || recipeTextMatches(
    { text_contains: draft.text_contains, text_excludes: draft.text_excludes },
    testText,
  );
  const titlePassed = !titleShown || recipeTitleMatches(
    { title_contains: draft.title_contains, title_excludes: draft.title_excludes },
    testTitle,
  );
  const passed = complete && samplesReady && textPassed && titlePassed;

  const addCondition = (key: string) => {
    if (!isFilterKey(key) || !keys.includes(key)) return;
    nextFocus.current = key;
    setAdded((current) => current.includes(key) ? current : [...current, key]);
  };
  const removeCondition = (key: FilterKey) => {
    setDraft((current) => ({ ...current, [key]: "" }));
    setAdded((current) => current.filter((entry) => entry !== key));
    const remaining = shown.find((entry) => entry !== key);
    if (remaining) inputs.current[remaining]?.focus();
    else {
      setTestOpen(false);
      setTestText("");
      setTestTitle("");
      requestAnimationFrame(() => addControl.current?.querySelector("button")?.focus());
    }
  };
  if (keys.length === 0) {
    return null;
  }
  const idleKey = textShown && titleShown
    ? "recipes.filterTestIdleBoth"
    : titleShown
      ? "recipes.filterTitleTestIdle"
      : "recipes.filterTestIdle";
  return (
    <RecipeRow label={t("recipes.filterConditions")} descriptionId={`${id}-hint`}
      hint={<>
        {draft.trigger_kind === "push" ? <><p>{t("recipes.filterEmpty")}</p><p>{t("recipes.filterShortHint")}</p><p>{t("recipes.filterHint")}</p></> : null}
        {draft.scope === "source" ? <><p>{t("recipes.filterTitleHint")}</p><p>{t("recipes.filterTitleShortHint")}</p></> : null}
      </>}>
      <div className={`recipe-conditions${shown.length ? " has-conditions" : ""}`}>
        {shown.length > 0 ? (
          <>
            <div className="recipe-conditions-heading">
              <span>{t("recipes.filterOnlyIf")}</span>
              <span className="recipe-conditions-all">{t("recipes.filterAll")}</span>
            </div>
            <div className="recipe-condition-list">
              {shown.map((key, index) => (
                <div className="recipe-condition-entry" key={key}>
                  {index > 0 ? <span className="recipe-condition-and">{t("recipes.filterAnd")}</span> : null}
                  <div className="recipe-condition">
                    <span className="recipe-condition-field">{t(filterFieldKey(key))}</span>
                    <label className="recipe-condition-operator" htmlFor={`${id}-${key}`}>
                      {t(key.endsWith("_excludes") ? "recipes.filterOperatorExcludes" : "recipes.filterOperatorContains")}
                    </label>
                    <input
                      id={`${id}-${key}`}
                      ref={(node) => {
                        inputs.current[key] = node;
                        node?.setCustomValidity(draft[key] && !draft[key].trim() ? t("recipes.filterNeedValue") : "");
                        if (node && nextFocus.current === key) {
                          node.focus();
                          nextFocus.current = null;
                        }
                      }}
                      aria-label={t(filterAddKey(key))}
                      aria-describedby={`${id}-hint`}
                      value={draft[key]}
                      required
                      placeholder={t("recipes.filterValuePlaceholder")}
                      onChange={(event) => {
                        const value = event.target.value;
                        event.target.setCustomValidity(value && !value.trim() ? t("recipes.filterNeedValue") : "");
                        setDraft((current) => ({ ...current, [key]: value }));
                      }}
                    />
                    <button
                      type="button"
                      className="recipe-condition-remove"
                      aria-label={t(filterRemoveKey(key))}
                      title={t("recipes.filterRemove")}
                      onClick={() => removeCondition(key)}
                    >
                      <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
                        <path d="m4 4 8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                      </svg>
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </>
        ) : null}
        <div className="recipe-conditions-actions">
          {available.length ? (
            <div ref={addControl}>
              <MenuSelect
                className="recipe-condition-add"
                value=""
                ariaLabel={t("recipes.filterAdd")}
                placeholder={`+ ${t("recipes.filterAdd")}`}
                options={available.map((key) => ({
                  value: key,
                  label: t(filterAddKey(key)),
                }))}
                onChange={addCondition}
              />
            </div>
          ) : null}
          {shown.length ? (
            <button type="button" className="recipe-condition-test-toggle" aria-expanded={testOpen}
              aria-controls={`${id}-test`} onClick={() => setTestOpen((current) => !current)}>
              {t("recipes.filterTest")}
            </button>
          ) : null}
        </div>
        {testOpen && shown.length ? (
          <div className="recipe-condition-test" id={`${id}-test`}>
            {textShown ? (
              <>
                <label htmlFor={`${id}-sample`}>{t("recipes.filterTestLabel")}</label>
                <textarea id={`${id}-sample`} value={testText}
                  placeholder={t("recipes.filterTestPlaceholder")}
                  onChange={(event) => setTestText(event.target.value)} />
              </>
            ) : null}
            {titleShown ? (
              <>
                <label htmlFor={`${id}-title`}>{t("recipes.filterTitleTestLabel")}</label>
                <input id={`${id}-title`} value={testTitle}
                  placeholder={t("recipes.filterTitleTestPlaceholder")}
                  onChange={(event) => setTestTitle(event.target.value)} />
              </>
            ) : null}
            <p className="recipe-condition-result" role="status" data-result={!complete || !samplesReady ? "idle" : passed ? "pass" : "fail"}>
              {complete && samplesReady ? (
                <span className="recipe-condition-result-icon" aria-hidden="true">{passed ? "\u2713" : "\u00d7"}</span>
              ) : null}
              {t(!complete ? "recipes.filterTestIncomplete" : !samplesReady ? idleKey : passed ? "recipes.filterTestPass" : "recipes.filterTestFail")}
            </p>
            {complete && samplesReady && textShown && !textPassed ? (
              <p className="recipe-hint">
                {!recipeTextMatches({ text_contains: draft.text_contains }, testText)
                  ? t("recipes.filterTestMissing", { text: draft.text_contains })
                  : t("recipes.filterTestExcluded", { text: draft.text_excludes })}
              </p>
            ) : null}
            {complete && samplesReady && titleShown && !titlePassed ? (
              <p className="recipe-hint">
                {!recipeTitleMatches({ title_contains: draft.title_contains }, testTitle)
                  ? t("recipes.filterTestTitleMissing", { text: draft.title_contains })
                  : t("recipes.filterTestTitleExcluded", { text: draft.title_excludes })}
              </p>
            ) : null}
            <span className="recipe-hint">{t("recipes.filterTestSafe")}</span>
          </div>
        ) : null}
      </div>
    </RecipeRow>
  );
}

const ATTRIBUTE_OPERATORS: Record<string, ConversationAttributeOperator[]> = {
  text: ["eq", "ne", "in", "contains", "not_contains", "empty", "not_empty"],
  enum: ["eq", "ne", "in", "empty", "not_empty"],
  number: ["eq", "ne", "in", "between", "lt", "lte", "gt", "gte", "empty", "not_empty"],
  date: ["eq", "ne", "in", "between", "lt", "lte", "gt", "gte", "empty", "not_empty"],
  datetime: ["eq", "ne", "in", "between", "lt", "lte", "gt", "gte", "empty", "not_empty"],
};

function attributeFieldType(field: ConversationFieldOptionDefinition) {
  return field.type ?? "text";
}

function newAttributePredicate(field: ConversationFieldOptionDefinition): ConversationAttributeFilterNode {
  return {
    kind: "predicate",
    key: field.key,
    field_type: attributeFieldType(field),
    operator: "eq",
    value: field.type === "enum" ? field.options?.[0]?.value ?? "" : "",
    ...(field.catalog_version ? { catalog_version: field.catalog_version } : {}),
  };
}

function replaceAttributeNode(
  node: ConversationAttributeFilterNode,
  path: number[],
  replacement: ConversationAttributeFilterNode | null,
): ConversationAttributeFilterNode | null {
  if (path.length === 0) return replacement;
  if (node.kind !== "group") return node;
  const [index, ...rest] = path;
  const child = node.children[index];
  if (!child) return node;
  const next = replaceAttributeNode(child, rest, replacement);
  const children = next === null
    ? node.children.filter((_, childIndex) => childIndex !== index)
    : node.children.map((entry, childIndex) => childIndex === index ? next : entry);
  return children.length === 0 ? null : { ...node, children };
}

export function AttributeFilterConditions({
  draft,
  setDraft,
  sources,
  t,
}: {
  draft: RecipeDraft;
  setDraft: Dispatch<SetStateAction<RecipeDraft>>;
  sources: RecipeSourceOption[];
  t: Translate;
}) {
  const fields = sources.find((source) => source.id === draft.source)?.conversation_fields ?? [];
  const root = draft.attribute_filter?.root;
  const setRoot = (next: ConversationAttributeFilterNode | null) => {
    setDraft((current) => ({
      ...current,
      attribute_filter: next ? { version: 1, root: next } : undefined,
    }));
  };
  const updateAt = (path: number[], next: ConversationAttributeFilterNode | null) => {
    if (!root) return;
    setRoot(replaceAttributeNode(root, path, next));
  };
  const addFirst = () => {
    const field = fields[0];
    if (!field) return;
    setRoot({ kind: "group", operator: "and", children: [newAttributePredicate(field)] });
  };
  if (draft.scope !== "source" && draft.scope !== "thread") return null;
  return (
    <RecipeRow
      label={t("recipes.attributeConditions")}
      hint={t("recipes.attributeConditionsHint")}
    >
      <div className="recipe-conditions">
        {!root ? (
          <button type="button" className="secondary" disabled={fields.length === 0} onClick={addFirst}>
            {fields.length ? t("recipes.attributeAdd") : t("recipes.attributeNone")}
          </button>
        ) : (
          <AttributeNodeEditor
            node={root}
            path={[]}
            depth={1}
            fields={fields}
            updateAt={updateAt}
            t={t}
          />
        )}
        {draft.trigger_kind === "attribute_change" ? (
          <p className="recipe-field-hint">{t("recipes.attributeOrdinalHint")}</p>
        ) : null}
      </div>
    </RecipeRow>
  );
}

function AttributeNodeEditor({
  node,
  path,
  depth,
  fields,
  updateAt,
  t,
}: {
  node: ConversationAttributeFilterNode;
  path: number[];
  depth: number;
  fields: ConversationFieldOptionDefinition[];
  updateAt: (path: number[], next: ConversationAttributeFilterNode | null) => void;
  t: Translate;
}) {
  if (node.kind === "group") {
    return (
      <div className="recipe-condition-list">
        <div className="recipe-conditions-heading">
          <span>{t("recipes.attributeGroup")}</span>
          <select
            aria-label={t("recipes.attributeGroup")}
            value={node.operator}
            onChange={(event) => updateAt(path, {
              ...node,
              operator: event.target.value as "and" | "or",
            })}
          >
            <option value="and">{t("recipes.filterAll")}</option>
            <option value="or">{t("recipes.attributeAny")}</option>
          </select>
        </div>
        {node.children.map((child, index) => (
          <AttributeNodeEditor
            key={`${path.join(".")}:${index}`}
            node={child}
            path={[...path, index]}
            depth={depth + 1}
            fields={fields}
            updateAt={updateAt}
            t={t}
          />
        ))}
        <div className="recipe-condition-actions">
          <button
            type="button"
            className="secondary"
            disabled={fields.length === 0}
            onClick={() => updateAt(path, {
              ...node,
              children: [...node.children, newAttributePredicate(fields[0]!)],
            })}
          >
            {t("recipes.attributeAdd")}
          </button>
          {depth < 3 ? (
            <button
              type="button"
              className="secondary"
              disabled={fields.length === 0}
              onClick={() => updateAt(path, {
                ...node,
                children: [...node.children, {
                  kind: "group",
                  operator: "and",
                  children: [newAttributePredicate(fields[0]!)],
                }],
              })}
            >
              {t("recipes.attributeAddGroup")}
            </button>
          ) : null}
          {path.length > 0 ? (
            <button type="button" className="quiet danger" onClick={() => updateAt(path, null)}>
              {t("recipes.attributeRemove")}
            </button>
          ) : null}
        </div>
      </div>
    );
  }
  const field = fields.find((entry) => entry.key === node.key) ?? {
    key: node.key,
    label: node.key,
    type: node.field_type === "text" ? undefined : node.field_type,
  };
  const operators = ATTRIBUTE_OPERATORS[node.field_type] ?? ATTRIBUTE_OPERATORS.text;
  const noValue = node.operator === "empty" || node.operator === "not_empty";
  const catalogChanged = Boolean(
    node.catalog_version &&
    field.catalog_version &&
    node.catalog_version !== field.catalog_version
  );
  return (
    <div className="recipe-condition">
      {catalogChanged ? (
        <p className="recipe-field-hint">{t("recipes.attributeCatalogChanged")}</p>
      ) : null}
      <select
        aria-label={t("recipes.attributeField")}
        value={node.key}
        onChange={(event) => {
          const nextField = fields.find((entry) => entry.key === event.target.value);
          if (nextField) updateAt(path, newAttributePredicate(nextField));
        }}
      >
        {!fields.some((entry) => entry.key === field.key) ? (
          <option value={field.key}>{field.label}</option>
        ) : null}
        {fields.map((entry) => <option key={entry.key} value={entry.key}>{entry.label}</option>)}
      </select>
      <select
        aria-label={t("recipes.attributeOperator")}
        value={node.operator}
        onChange={(event) => updateAt(path, {
          ...node,
          operator: event.target.value as ConversationAttributeOperator,
          value: "",
          values: undefined,
          min: undefined,
          max: undefined,
        })}
      >
        {operators.map((operator) => (
          <option key={operator} value={operator}>{t(`recipes.attributeOp.${operator}` as Parameters<Translate>[0])}</option>
        ))}
      </select>
      {!noValue && node.operator === "between" ? (
        <>
          <input
            aria-label={t("recipes.attributeMin")}
            value={node.min ?? ""}
            onChange={(event) => updateAt(path, { ...node, min: event.target.value })}
          />
          <input
            aria-label={t("recipes.attributeMax")}
            value={node.max ?? ""}
            onChange={(event) => updateAt(path, { ...node, max: event.target.value })}
          />
        </>
      ) : !noValue && node.operator === "in" ? (
        <input
          aria-label={t("recipes.attributeValues")}
          value={(node.values ?? []).join(", ")}
          onChange={(event) => updateAt(path, {
            ...node,
            values: event.target.value.split(",").map((value) => value.trim()).filter(Boolean),
          })}
        />
      ) : !noValue && node.field_type === "enum" && field.options?.length ? (
        <select
          aria-label={t("recipes.attributeValue")}
          value={node.value ?? ""}
          onChange={(event) => updateAt(path, { ...node, value: event.target.value })}
        >
          {field.options.map((option) => (
            <option key={option.value} value={option.value}>{option.label}</option>
          ))}
        </select>
      ) : !noValue ? (
        <input
          aria-label={t("recipes.attributeValue")}
          value={node.value ?? ""}
          onChange={(event) => updateAt(path, { ...node, value: event.target.value })}
        />
      ) : null}
      <button type="button" className="quiet danger" onClick={() => updateAt(path, null)}>
        {t("recipes.attributeRemove")}
      </button>
    </div>
  );
}

export function SwitchRow({
  checked,
  onChange,
  children,
  disabled = false,
  label,
  descriptionId,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  children: string;
  disabled?: boolean;
  label?: string;
  descriptionId?: string;
}) {
  return (
    <div className={`switch-row${disabled ? " is-disabled" : ""}`}>
      <span>{children}</span>
      <button
        type="button"
        role="switch"
        aria-label={label ?? children}
        aria-describedby={descriptionId}
        aria-checked={checked}
        disabled={disabled}
        className={`switch${checked ? " is-on" : ""}`}
        onClick={() => onChange(!checked)}
      />
    </div>
  );
}

function previewHintKey(draft: RecipeDraft): "recipes.filterPreviewHint" | "recipes.filterTitlePreviewHint" | "recipes.filterBothPreviewHint" | "recipes.previewPartial" | "recipes.previewPullPartial" {
  if (draft.trigger_kind === "pull" && draft.scope !== "thread") {
    return "recipes.previewPullPartial";
  }
  const text = draft.trigger_kind === "push" && Boolean(draft.text_contains.trim() || draft.text_excludes.trim());
  const title = draft.scope === "source" && Boolean(draft.title_contains.trim() || draft.title_excludes.trim());
  if (text && title) return "recipes.filterBothPreviewHint";
  if (text) return "recipes.filterPreviewHint";
  if (title) return "recipes.filterTitlePreviewHint";
  return "recipes.previewPartial";
}

export function MatchPreview({
  preview,
  draft,
  t,
}: {
  preview: ReturnType<typeof previewRecipeMatch>;
  draft: RecipeDraft;
  t: Translate;
}) {
  const pull = draft.trigger_kind === "pull" && draft.scope !== "thread";
  let body: string;
  if (!preview.ready) {
    if (draft.scope === "thread") {
      body = t("recipes.previewNeedChat");
    } else if (draft.scope === "source" && !draft.source.trim()) {
      body = t("recipes.previewNeedSource");
    } else {
      body = t("recipes.previewIncomplete");
    }
  } else if (preview.count === 0 && (preview.busy ?? 0) > 0) {
    body = t("recipes.previewBusy", { count: preview.busy ?? 0 });
  } else if (preview.count === 0 && pull && (preview.stopped ?? 0) > 0) {
    body = t("recipes.previewStopped", { count: preview.stopped ?? 0 });
  } else if (preview.count === 0) {
    body = t(pull ? "recipes.previewPullNone" : "recipes.previewNone");
  } else if (preview.count === 1) {
    body = t(pull ? "recipes.previewPullOne" : "recipes.previewOne", {
      name: preview.samples[0] ?? "",
    });
  } else {
    body = t(pull ? "recipes.previewPullMany" : "recipes.previewMany", { count: preview.count });
  }
  const samples =
    preview.ready && preview.count > 1 && preview.samples.length > 0
      ? t("recipes.previewSamples", { names: preview.samples.join(" · ") })
      : null;
  return (
    <div className={`recipe-preview${preview.ready ? "" : " is-pending"}`}>
      <p className="recipe-preview-body">{body}
        {preview.ready ? <>{" "}<InfoTip label={t(pull ? "recipes.previewPullTitle" : "recipes.previewTitle")}>
          {t(previewHintKey(draft))}
        </InfoTip></> : null}
      </p>
      {samples ? <p className="recipe-preview-samples">{samples}</p> : null}
      {pull && (preview.stopped ?? 0) > 0 && !(preview.count === 0 && (preview.busy ?? 0) === 0) ? (
        <p className="recipe-preview-samples">
          {t("recipes.previewStopped", { count: preview.stopped ?? 0 })}
        </p>
      ) : null}
      {(preview.busy ?? 0) > 0 && preview.count > 0 ? (
        <p className="recipe-preview-samples">
          {t("recipes.previewBusy", { count: preview.busy ?? 0 })}
        </p>
      ) : null}
      {preview.preempted_by ? (
        <p className="recipe-preview-conflict">
          {t("recipes.previewConflict", { name: preview.preempted_by })}
        </p>
      ) : null}
    </div>
  );
}

export function PriorityPanel({
  rows,
  t,
}: {
  rows: ReturnType<typeof overlappingPriorityGroup>;
  t: Translate;
}) {
  return (
    <div className="recipe-priority">
      <p className="recipe-preview-title settings-label">{t("recipes.priorityTitle")}
        <InfoTip label={t("recipes.priorityTitle")}>{t("recipes.priorityLead")}</InfoTip>
      </p>
      <ol className="recipe-priority-list">
        {rows.map((row) => (
          <li
            key={row.id}
            className={`recipe-priority-row${row.is_self ? " is-self" : ""}${
              row.enabled ? "" : " is-off"
            }`}
          >
            <span className="recipe-priority-rank">
              {row.enabled
                ? t("recipes.priorityBadge", { rank: row.rank })
                : t("recipes.off")}
            </span>
            <span className="recipe-priority-name">
              {row.is_self
                ? t("recipes.prioritySelf", { name: row.name })
                : row.name}
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}

function unitKindOptions(
  draft: RecipeDraft,
  sources: RecipeSourceOption[],
): Array<{ value: string; label: string }> {
  if (draft.scope === "source") {
    return unitKindsForSource(sources, draft.source).map((item) => ({
      value: item.id,
      label: item.label,
    }));
  }
  const options: Array<{ value: string; label: string }> = [];
  const seen = new Set<string>();
  for (const source of sources) {
    for (const kind of source.unit_kinds ?? []) {
      if (seen.has(kind.id)) {
        continue;
      }
      seen.add(kind.id);
      options.push({
        value: kind.id,
        label: source.label ? `${source.label} · ${kind.label}` : kind.label,
      });
    }
  }
  return options;
}

export function unitKindField(
  draft: RecipeDraft,
  sources: RecipeSourceOption[],
  setDraft: Dispatch<SetStateAction<RecipeDraft>>,
  t: Translate,
) {
  const options = unitKindOptions(draft, sources);
  if (options.length === 0 && !draft.unit_kind) {
    return null;
  }
  if (draft.unit_kind && !options.some((item) => item.value === draft.unit_kind)) {
    options.unshift({ value: draft.unit_kind, label: draft.unit_kind });
  }
  return (
    <RecipeRow label={t("recipes.unitKind")} hint={t("recipes.unitKindHint")}>
      <MenuSelect
        value={draft.unit_kind}
        placeholder={t("recipes.unitKindAny")}
        options={[{ value: "", label: t("recipes.unitKindAny") }, ...options]}
        onChange={(unit_kind) =>
          setDraft((current) => withSuggestedName({ ...current, unit_kind }))
        }
      />
    </RecipeRow>
  );
}

export function MoreOptions({
  draft,
  setDraft,
  t,
}: {
  draft: RecipeDraft;
  setDraft: Dispatch<SetStateAction<RecipeDraft>>;
  t: Translate;
}) {
  const id = useId();
  const advancedDirty =
    (draft.trigger_kind === "push" && !draft.coalesce) ||
    Boolean(draft.max_concurrent.trim()) ||
    draft.hide_on_success;
  const [open, setOpen] = useState(advancedDirty);
  return (
    <div className="recipe-more">
      <button
        type="button"
        className="recipe-more-toggle"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
      >
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <path
            d="M3.5 2 6.5 5l-3 3"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
        {t("recipes.advanced")}
      </button>
      {open ? (
      <div className="recipe-more-body">
        <RecipeRow label={t("recipes.hideOnSuccess")} hint={t("recipes.hideOnSuccessHint")}
          descriptionId={`${id}-hide-hint`}>
          <SwitchRow
            label={t("recipes.hideOnSuccess")} descriptionId={`${id}-hide-hint`}
            checked={draft.hide_on_success}
            onChange={(hide_on_success) =>
              setDraft((current) => ({ ...current, hide_on_success }))
            }
          >
            {""}
          </SwitchRow>
        </RecipeRow>
        {draft.trigger_kind === "push" ? (
          <RecipeRow label={t("recipes.coalesceCheck")} hint={t("recipes.coalesceHint")}
            descriptionId={`${id}-coalesce-hint`}>
            <SwitchRow
              label={t("recipes.coalesceCheck")} descriptionId={`${id}-coalesce-hint`}
              checked={draft.coalesce}
              onChange={(coalesce) =>
                setDraft((current) => ({ ...current, coalesce }))
              }
            >
              {""}
            </SwitchRow>
          </RecipeRow>
        ) : null}
        <RecipeRow label={t("recipes.maxConcurrent")} hint={t("recipes.maxConcurrentHint")}
            descriptionId={`${id}-concurrency-hint`}>
            <input
              aria-label={t("recipes.maxConcurrent")} aria-describedby={`${id}-concurrency-hint`}
              type="number"
              min={1}
              inputMode="numeric"
              placeholder={t("recipes.maxConcurrentUnlimited")}
              value={draft.max_concurrent}
              onChange={(event) =>
                setDraft((current) => ({
                  ...current,
                  max_concurrent: event.target.value,
                }))
              }
            />
          </RecipeRow>
        {draft.can_write_back ? (
          <p className="recipe-hint">{t("recipes.writeBackMatchHint")}</p>
        ) : null}
      </div>
      ) : null}
    </div>
  );
}
