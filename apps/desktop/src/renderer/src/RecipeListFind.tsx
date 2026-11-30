import { SearchIcon } from "./Icons";
import { useLocale } from "./LocaleContext";
import { MenuSelect } from "./MenuSelect";
import {
  recipeListQueryActive,
  type RecipeListFacet,
  type RecipeListFacets,
  type RecipeListQuery,
} from "./recipe-list-query";

const CHIP_LIMIT = 4;

export function RecipeListFind({
  query,
  onChange,
  onClear,
  facets,
  sourceLabels,
  executorLabels,
  shown,
  total,
}: {
  query: RecipeListQuery;
  onChange: (patch: Partial<RecipeListQuery>) => void;
  onClear: () => void;
  facets: RecipeListFacets;
  sourceLabels: ReadonlyMap<string, string>;
  executorLabels: ReadonlyMap<string, string>;
  shown: number;
  total: number;
}) {
  const { t } = useLocale();
  const active = recipeListQueryActive(query);
  const triggerOptions = facets.triggers.map((item) => ({
    id: item.id,
    label:
      item.id === "push"
        ? t("recipes.findTriggerPush")
        : item.id === "pull"
          ? t("recipes.findTriggerPull")
          : item.id === "manual"
            ? t("recipes.findTriggerManual")
            : item.id,
  }));
  const sourceOptions = labeled(facets.sources, sourceLabels);
  const executorOptions = labeled(facets.executors, executorLabels);
  const showStatus = facets.on > 0 && facets.off > 0;
  const showTrigger = triggerOptions.length > 1;
  const showSource = sourceOptions.length > 1;
  const showExecutor = executorOptions.length > 1;
  const showFilters = showStatus || showTrigger || showSource || showExecutor;

  return (
    <div className="recipe-find">
      <div className="recipe-find-bar">
        <div className="recipe-find-search">
          <SearchIcon />
          <input
            type="search"
            value={query.text}
            placeholder={t("recipes.find")}
            aria-label={t("recipes.find")}
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            onChange={(event) => onChange({ text: event.target.value })}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || !query.text) return;
              event.preventDefault();
              onChange({ text: "" });
            }}
          />
          {query.text ? (
            <button
              type="button"
              className="recipe-find-dismiss"
              aria-label={t("recipes.findClearSearch")}
              onClick={() => onChange({ text: "" })}
            >
              ×
            </button>
          ) : null}
        </div>
        {active ? (
          <span className="recipe-find-count" aria-live="polite">
            {t("recipes.findCount", { shown, total })}
          </span>
        ) : null}
      </div>
      {showFilters ? (
        <div className="recipe-find-filters">
          {showStatus ? (
            <FindChips
              label={t("recipes.findStatus")}
              value={query.enabled}
              options={[
                { id: "all", label: t("recipes.findAny") },
                { id: "on", label: t("recipes.on") },
                { id: "off", label: t("recipes.off") },
              ]}
              onChange={(enabled) =>
                onChange({ enabled: enabled as RecipeListQuery["enabled"] })
              }
            />
          ) : null}
          {showTrigger ? (
            <FindChips
              label={t("recipes.findTrigger")}
              value={query.trigger}
              options={[{ id: "all", label: t("recipes.findAny") }, ...triggerOptions]}
              onChange={(trigger) =>
                onChange({ trigger: trigger as RecipeListQuery["trigger"] })
              }
            />
          ) : null}
          {showSource ? (
            <FindChoices
              label={t("recipes.findSource")}
              value={query.source || "all"}
              options={sourceOptions}
              onChange={(source) => onChange({ source: source === "all" ? "" : source })}
            />
          ) : null}
          {showExecutor ? (
            <FindChoices
              label={t("recipes.findExecutor")}
              value={query.executor || "all"}
              options={executorOptions}
              onChange={(executor) =>
                onChange({ executor: executor === "all" ? "" : executor })
              }
            />
          ) : null}
          {active && shown > 0 ? (
            <button
              type="button"
              className="list-refine-clear recipe-find-clear"
              onClick={onClear}
            >
              {t("recipes.findClear")}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function FindChips({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string;
  options: Array<{ id: string; label: string }>;
  onChange: (id: string) => void;
}) {
  return (
    <div className="recipe-find-field">
      <span className="recipe-find-label">{label}</span>
      <div className="filter-row" role="group" aria-label={label}>
        {options.map((option) => (
          <button
            key={option.id}
            type="button"
            className={`filter-chip${value === option.id ? " active" : ""}`}
            aria-pressed={value === option.id}
            onClick={() => onChange(option.id)}
          >
            {option.label}
          </button>
        ))}
      </div>
    </div>
  );
}

function FindChoices({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string;
  options: Array<{ id: string; label: string }>;
  onChange: (id: string) => void;
}) {
  const { t } = useLocale();
  const choices = [{ id: "all", label: t("recipes.findAny") }, ...options];
  if (options.length > CHIP_LIMIT) {
    return (
      <div className="recipe-find-field">
        <span className="recipe-find-label">{label}</span>
        <MenuSelect
          className={`list-refine-select${value !== "all" ? " is-filtered" : ""}`}
          ariaLabel={label}
          value={value}
          options={choices.map((item) => ({ value: item.id, label: item.label }))}
          placeholder={t("recipes.findAny")}
          searchable={options.length > 6}
          onChange={onChange}
        />
      </div>
    );
  }
  return (
    <FindChips label={label} value={value} options={choices} onChange={onChange} />
  );
}

function labeled(
  facets: readonly RecipeListFacet[],
  labels: ReadonlyMap<string, string>,
): Array<{ id: string; label: string }> {
  return facets.map((item) => ({ id: item.id, label: labels.get(item.id) ?? item.id }));
}
