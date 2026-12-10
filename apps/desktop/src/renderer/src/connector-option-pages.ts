import type { ConnectorFieldOption } from "./types.ts";

export interface ConnectorOptionsPage {
  options: ConnectorFieldOption[];
  next_cursor?: string;
}

export interface ConnectorOptionPages {
  requestKey: string;
  cursor?: string;
  page: ConnectorOptionsPage;
}

/**
 * Rows in the choice list. Browsing keeps a saved choice that is not on this
 * page. A name search lists matches only, including a saved choice whose
 * name matches, so an unrelated selection does not look like a hit.
 */
export function connectorListedOptions(
  query: string,
  matches: readonly ConnectorFieldOption[],
  selectedMissing: readonly ConnectorFieldOption[],
): ConnectorFieldOption[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...selectedMissing, ...matches];
  const known = selectedMissing.filter((option) =>
    `${option.label} ${option.value}`.toLowerCase().includes(needle));
  return [...known, ...matches];
}

/** One search pause is over, nothing is on screen, and the directory is not finished. */
export function connectorSearchUnfinished(
  query: string,
  listedCount: number,
  nextCursor: string | undefined,
  busy: boolean,
  error: boolean,
): boolean {
  return Boolean(query.trim() && listedCount === 0 && nextCursor?.trim() && !busy && !error);
}

export interface ConnectorOptionsChrome {
  status?: "searching" | "loading";
  notice?: "unfinished" | "noMatches" | "noOptions";
  continueLabel?: "keepSearching" | "moreOptions";
}

/** What the choice list says after one request. A search does not start the next pass by itself. */
export function connectorOptionsChrome(input: {
  query: string;
  listedCount: number;
  nextCursor?: string;
  pending: boolean;
  loading: boolean;
  error: boolean;
}): ConnectorOptionsChrome {
  const query = input.query.trim();
  const busy = (input.pending || input.loading) && !input.error;
  const more = Boolean(input.nextCursor?.trim());
  const unfinished = connectorSearchUnfinished(query, input.listedCount, input.nextCursor, busy, input.error);
  let notice: ConnectorOptionsChrome["notice"];
  if (unfinished) notice = "unfinished";
  else if (input.listedCount === 0 && !busy && !input.error) notice = query ? "noMatches" : "noOptions";
  const continueLabel = more && !input.error && (!query || input.listedCount > 0 || !busy)
    ? (query ? "keepSearching" : "moreOptions")
    : undefined;
  return {
    ...(busy ? { status: query ? "searching" : "loading" } : {}),
    ...(notice ? { notice } : {}),
    ...(continueLabel ? { continueLabel } : {}),
  };
}

/** Ask for the next slice again even when a failed request already sits on that cursor. */
export function connectorOptionsLoadMore<T extends ConnectorOptionPages & {
  pending: boolean;
  error: boolean;
  attempt: number;
}>(state: T, enabled: boolean): T {
  if (!enabled || state.pending || !state.page.next_cursor) return state;
  return {
    ...state,
    cursor: state.page.next_cursor,
    pending: true,
    error: false,
    attempt: state.attempt + 1,
  };
}

/** Retry the request that failed. Keep the cursor and the rows already shown. */
export function connectorOptionsRetry<T extends {
  error: boolean;
  pending: boolean;
  attempt: number;
}>(state: T): T {
  return { ...state, error: false, pending: true, attempt: state.attempt + 1 };
}

/** A later page must not lock choices already on screen. */
export function connectorChoicesLocked(
  pending: boolean,
  optionCount: number,
  enabled: boolean,
): boolean {
  return !enabled || (pending && optionCount === 0);
}

export function connectorOptionPagesForRequest(
  state: ConnectorOptionPages,
  requestKey: string,
): ConnectorOptionPages {
  return state.requestKey === requestKey ? state : { requestKey, page: { options: [] } };
}

export function appendConnectorOptionsPage(
  state: ConnectorOptionPages,
  requestKey: string,
  cursor: string | undefined,
  page: ConnectorOptionsPage,
): ConnectorOptionPages {
  if (state.requestKey !== requestKey || state.cursor !== cursor) return state;
  const options = cursor ? [...state.page.options, ...page.options] : page.options;
  return {
    ...state,
    page: { ...page, options: [...new Map(options.map((option) => [option.value, option])).values()] },
  };
}
