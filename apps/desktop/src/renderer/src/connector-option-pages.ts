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

/** Empty name searches keep going on their own. A person should not have to page through a directory that has not answered yet. */
export const CONNECTOR_SEARCH_FOLLOW_LIMIT = 4;

export function connectorSearchContinuation(
  query: string,
  optionCount: number,
  cursor: string | undefined,
  nextCursor: string | undefined,
  followed: number,
): string | undefined {
  const next = nextCursor?.trim();
  if (!query.trim() || optionCount > 0 || !next || next === cursor || followed >= CONNECTOR_SEARCH_FOLLOW_LIMIT) {
    return undefined;
  }
  return next;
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
