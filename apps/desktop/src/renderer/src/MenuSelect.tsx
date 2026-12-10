import { useEffect, useId, useMemo, useRef, useState } from "react";
import { ChevronIcon } from "./Icons";
import { useLocale } from "./LocaleContext";

export interface MenuSelectOption {
  value: string;
  label: string;
  /** Secondary text kept beside the label, such as which connector a chat belongs to. */
  detail?: string;
}

function ChoiceLabel({ label, detail }: { label: string; detail?: string }) {
  return (
    <span className="menu-select-choice">
      <span className="menu-select-choice-name">{label}</span>
      {detail ? <span className="menu-select-choice-detail">{detail}</span> : null}
    </span>
  );
}

export function MenuSelect({
  value,
  options,
  placeholder,
  valueLabel,
  valueDetail,
  disabled,
  searchable,
  className,
  ariaLabel,
  onChange,
  onLoad,
  onSearch,
  resultsReady = true,
  resultsCapped = false,
}: {
  value: string;
  options: MenuSelectOption[];
  placeholder?: string;
  valueLabel?: string;
  /** Shown beside `valueLabel` when the selected option is not in `options` yet. */
  valueDetail?: string;
  disabled?: boolean;
  searchable?: boolean;
  className?: string;
  ariaLabel?: string;
  onChange: (value: string) => void;
  onLoad?: (signal: AbortSignal) => Promise<void>;
  /** Debounced name lookup. Results are merged into `options` by the caller. */
  onSearch?: (query: string, signal: AbortSignal) => Promise<void>;
  /** False until the first page of `options` is stored. Later searches keep that page visible. */
  resultsReady?: boolean;
  /** The name lookup returned more rows than the menu shows. */
  resultsCapped?: boolean;
}) {
  const { t } = useLocale();
  const listId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [placement, setPlacement] = useState<"above" | "below">("below");
  const [popupMaxHeight, setPopupMaxHeight] = useState(280);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const selected = options.find((item) => item.value === value);
  const shownLabel = selected?.label || valueLabel || placeholder || "";
  const shownDetail = selected || valueLabel
    ? selected?.detail || valueDetail
    : undefined;
  const filtered = useMemo(() => {
    if (onLoad && options.length === 0 && (loadError || !resultsReady || loading)) return [];
    const needle = query.trim().toLowerCase();
    if (!needle) {
      return options;
    }
    return options.filter((item) =>
      item.label.toLowerCase().includes(needle) ||
      Boolean(item.detail?.toLowerCase().includes(needle)) ||
      Boolean(onLoad && item.value.toLowerCase().includes(needle)),
    );
  }, [options, query, onLoad, loading, loadError, resultsReady]);
  const [active, setActive] = useState(0);
  const onLoadRef = useRef(onLoad);
  onLoadRef.current = onLoad;
  const onSearchRef = useRef(onSearch);
  onSearchRef.current = onSearch;

  useEffect(() => {
    const load = onLoadRef.current;
    if (!open || !load) return;
    const controller = new AbortController();
    setLoading(true);
    setLoadError(null);
    void load(controller.signal).then(
      () => {
        if (!controller.signal.aborted) setLoading(false);
      },
      (error: unknown) => {
        if (!controller.signal.aborted) {
          setLoading(false);
          setLoadError(error instanceof Error ? error.message : String(error));
        }
      },
    );
    return () => {
      controller.abort();
    };
  }, [open, retry]);

  useEffect(() => {
    const search = onSearchRef.current;
    const needle = query.trim();
    if (!open || !search || !needle) {
      setSearching(false);
      setSearchError(false);
      return;
    }
    setSearching(true);
    setSearchError(false);
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setSearching(true);
      void search(needle, controller.signal).then(
        () => {
          if (!controller.signal.aborted) setSearching(false);
        },
        () => {
          if (!controller.signal.aborted) {
            setSearching(false);
            setSearchError(true);
          }
        },
      );
    }, 250);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [open, query, retry]);

  const openMenu = () => {
    const root = rootRef.current;
    if (root) {
      const bounds = root.getBoundingClientRect();
      let clipTop = 0;
      let clipBottom = window.innerHeight;
      for (
        let parent = root.parentElement;
        parent && parent !== document.body;
        parent = parent.parentElement
      ) {
        const overflowY = getComputedStyle(parent).overflowY;
        if (overflowY === "auto" || overflowY === "scroll") {
          const clip = parent.getBoundingClientRect();
          clipTop = Math.max(clipTop, clip.top);
          clipBottom = Math.min(clipBottom, clip.bottom);
          break;
        }
      }
      const above = Math.max(0, bounds.top - clipTop - 8);
      const below = Math.max(0, clipBottom - bounds.bottom - 8);
      const placeAbove = below < 280 && above > below;
      setPlacement(placeAbove ? "above" : "below");
      setPopupMaxHeight(Math.max(100, placeAbove ? above : below));
    }
    setOpen(true);
  };

  const toggleMenu = () => {
    if (open) {
      setOpen(false);
    } else {
      openMenu();
    }
  };

  useEffect(() => {
    if (!open) {
      return;
    }
    const onDoc = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [open]);

  useEffect(() => {
    if (!open) {
      setQuery("");
      return;
    }
    setActive(Math.max(0, filtered.findIndex((item) => item.value === value)));
    searchRef.current?.focus();
  }, [open]);

  const pick = (next: string) => {
    onChange(next);
    setOpen(false);
  };

  const move = (delta: number) => {
    if (filtered.length === 0) {
      return;
    }
    setActive((current) => {
      const next = current + delta;
      if (next < 0) {
        return filtered.length - 1;
      }
      if (next >= filtered.length) {
        return 0;
      }
      return next;
    });
  };

  return (
    <div className={`menu-select${className ? ` ${className}` : ""}`} ref={rootRef}>
      <button
        type="button"
        className={`menu-select-btn${selected || valueLabel ? "" : " is-placeholder"}${open ? " is-open" : ""}`}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        disabled={disabled || (!onLoad && options.length === 0)}
        onMouseDown={(event) => {
          event.preventDefault();
        }}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          toggleMenu();
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape" && open) {
            event.preventDefault();
            setOpen(false);
            return;
          }
          if (event.key === "ArrowDown") {
            event.preventDefault();
            if (!open) {
              openMenu();
              return;
            }
            move(1);
            return;
          }
          if (event.key === "ArrowUp") {
            event.preventDefault();
            if (!open) {
              openMenu();
              return;
            }
            move(-1);
            return;
          }
          if ((event.key === "Enter" || event.key === " ") && open) {
            event.preventDefault();
            const next = filtered[active];
            if (next) {
              pick(next.value);
            }
          }
        }}
      >
        <ChoiceLabel label={shownLabel} detail={shownDetail} />
        <ChevronIcon />
      </button>
      {open ? (
        <div
          className={`menu-select-pop${placement === "above" ? " is-above" : ""}`}
          style={{ maxHeight: `${popupMaxHeight}px` }}
          onMouseDown={(event) => event.preventDefault()}
        >
          {searchable ? (
            <input
              ref={searchRef}
              type="search"
              name="conversation-filter"
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              className="menu-select-search"
              value={query}
              placeholder={placeholder}
              onChange={(event) => {
                setQuery(event.target.value);
                setActive(0);
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  setOpen(false);
                  return;
                }
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  move(1);
                  return;
                }
                if (event.key === "ArrowUp") {
                  event.preventDefault();
                  move(-1);
                  return;
                }
                if (event.key === "Enter") {
                  event.preventDefault();
                  const next = filtered[active];
                  if (next) {
                    pick(next.value);
                  }
                }
              }}
              aria-label={placeholder}
            />
          ) : null}
          {(loading || searching || (onLoad && !resultsReady)) && !loadError && filtered.length === 0 ? <p className="muted" role="status">{t("menuSelect.loading")}</p> : null}
          {onLoad && loadError ? (
            <div role="alert">
              <p className="action-error">{t("menuSelect.loadError", { error: loadError })}</p>
              <button type="button" className="ghost" onClick={() => setRetry((current) => current + 1)}>
                {t("menuSelect.retry")}
              </button>
            </div>
          ) : null}
          {onSearch && searchError && !loading && !searching && !loadError && filtered.length === 0 ? (
            <div role="alert">
              <p className="action-error">{t("inbox.searchIncompleteTitle")}</p>
              <p className="muted">{t("inbox.searchIncomplete")}</p>
              <button type="button" className="ghost" onClick={() => setRetry((current) => current + 1)}>
                {t("menuSelect.retry")}
              </button>
            </div>
          ) : null}
          {(onLoad || onSearch) && !loading && !searching && resultsReady && !loadError && !searchError && filtered.length === 0
            ? <p className="muted" role="status">{t("menuSelect.empty")}</p> : null}
          <ul id={listId} className="menu-select-menu" role="listbox" aria-busy={onLoad ? loading || !resultsReady : undefined}>
            {filtered.map((option, index) => (
              <li key={option.value || `empty-${index}`}>
                <button
                  type="button"
                  role="option"
                  aria-selected={option.value === value}
                  className={`menu-select-option${option.value === value ? " is-on" : ""}${
                    index === active ? " is-active" : ""
                  }`}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                  }}
                  onClick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    pick(option.value);
                  }}
                >
                  <ChoiceLabel label={option.label} detail={option.detail} />
                </button>
              </li>
            ))}
          </ul>
          {onSearch && !query.trim() && !loading && resultsReady && !loadError && options.length > 0
            ? <p className="muted">{t("inbox.searchRecent")}</p> : null}
          {resultsCapped && query.trim() && !searching && !searchError
            ? <p className="muted">{t("inbox.searchLimited")}</p> : null}
        </div>
      ) : null}
    </div>
  );
}
