import {
  DEFAULT_CATALOG_OPTIONS_TIMEOUT_MS,
  ChannelDriverError,
  type CopyRef,
} from "@regenic/connector-contract";
import {
  FeishuApiError,
  LarkCliClient,
  feishuChatOptionLabel,
  resetFeishuChatListCache,
  resetFeishuUserNameCache,
  spawnLarkProcess,
  type FeishuChat,
  type FeishuChatMode,
  type FeishuSpawn,
} from "./feishu-cli-client";
import { createLarkUserTokenSource } from "./feishu-user-token";

const PROBE_TTL_MS = 20_000;

export const LARK_CLI_INSTALL_HINT =
  "Not installed. Run: npx @larksuite/cli@latest install. Docs: https://github.com/larksuite/cli";

export const LARK_CLI_LOGIN_HINT =
  "Installed, not signed in. Run: lark-cli config init && lark-cli auth login --recommend. Tokens stay in the OS keychain.";

export const LARK_CLI_READY_HINT = "Signed in as a Feishu user.";

export interface LarkCliProbe {
  installed: boolean;
  authenticated: boolean;
}

let cache: { at: number; probe: LarkCliProbe } | null = null;

export async function probeLarkCli(options: {
  command?: string;
  env?: NodeJS.ProcessEnv;
  spawn?: FeishuSpawn;
  now?: () => number;
} = {}): Promise<LarkCliProbe> {
  const now = options.now?.() ?? Date.now();
  if (cache && now - cache.at < PROBE_TTL_MS) {
    return cache.probe;
  }
  const probe = await runLarkCliProbe(options);
  cache = { at: now, probe };
  return probe;
}

export async function probeLarkCliAuth(options: {
  command?: string;
  env?: NodeJS.ProcessEnv;
  spawn?: FeishuSpawn;
  now?: () => number;
} = {}): Promise<boolean> {
  return larkCliReady(await probeLarkCli(options));
}

export function larkCliReady(probe: LarkCliProbe): boolean {
  return probe.installed && probe.authenticated;
}

export function larkCliCatalogHint(probe: LarkCliProbe): CopyRef {
  if (!probe.installed) {
    return "probe.notInstalled";
  }
  if (!probe.authenticated) {
    return "probe.notSignedIn";
  }
  return "probe.ready";
}

export function isLarkCliMissing(error: unknown): boolean {
  return error instanceof FeishuApiError && error.message.includes("Unable to start lark-cli");
}

export const CATALOG_CHAT_PAGES = 40;
/** Leave headroom under the kernel deadline so this call resolves with a page. */
const CATALOG_PAGE_BUDGET_MS = DEFAULT_CATALOG_OPTIONS_TIMEOUT_MS - 1_500;
const CATALOG_PAGE_TIMEOUT_MS = 2_500;
/** Interactive install must not wait out a sync-length token refresh. */
const CATALOG_TOKEN_REFRESH_MS = 2_000;
const OPTION_CURSOR_LIMIT = 500;

export async function listFeishuCatalogChats(options: {
  command?: string;
  env?: NodeJS.ProcessEnv;
  spawn?: FeishuSpawn;
  now?: () => number;
  budget_ms?: number;
  strict?: boolean;
} = {}): Promise<FeishuChat[]> {
  const budget =
    options.budget_ms ?? DEFAULT_CATALOG_OPTIONS_TIMEOUT_MS - 250;
  // The API deadline starts with this call, including the login probe.
  // Finish inside that window so a late page is not thrown away.
  const deadline = budget > 0 ? Date.now() + budget : undefined;
  const probe = await probeLarkCli(options);
  if (!larkCliReady(probe)) {
    if (options.strict) throw new ChannelDriverError("missing_credentials", "Sign in with lark-cli to load conversations");
    return [];
  }
  if (deadline !== undefined && Date.now() >= deadline) {
    if (options.strict) throw new ChannelDriverError("sync_failed", "Conversation options timed out");
    return [];
  }
  try {
    const remaining = deadline
      ? Math.max(500, deadline - Date.now())
      : 30_000;
    const client = catalogLarkClient(options, Math.min(30_000, remaining));
    return await client.listAllChats(CATALOG_CHAT_PAGES, undefined, {
      deadline,
    });
  } catch (error) {
    if (options.strict) throw error;
    return [];
  }
}

/**
 * One install-picker request. A fresh complete directory is sliced in memory.
 * Browsing fetches one source page. A name search keeps walking only while
 * this pass still has no match, and stops when a page has something to show,
 * the source ends, or the budget runs out. The 40-page census stays off this path.
 */
export async function listFeishuCatalogChatPage(options: {
  command?: string;
  env?: NodeJS.ProcessEnv;
  spawn?: FeishuSpawn;
  now?: () => number;
  query?: string;
  cursor?: string;
  limit?: number;
  kinds?: FeishuChatMode[];
  strict?: boolean;
} = {}): Promise<{ chats: FeishuChat[]; next_cursor?: string }> {
  const limit = clampPageLimit(options.limit);
  const kinds = options.kinds?.length ? options.kinds : undefined;
  const query = options.query?.trim().toLowerCase() ?? "";
  const deadline = Date.now() + CATALOG_PAGE_BUDGET_MS;
  const probe = await probeLarkCli(options);
  if (!larkCliReady(probe)) {
    if (options.strict) {
      throw new ChannelDriverError("missing_credentials", "Sign in with lark-cli to load conversations");
    }
    return { chats: [] };
  }
  const client = catalogLarkClient(
    options,
    Math.min(30_000, Math.max(500, deadline - Date.now())),
  );
  const cached = client.peekCachedChats(CATALOG_CHAT_PAGES, kinds);
  if (cached && (options.cursor === undefined || options.cursor.startsWith("c:"))) {
    return pageCachedChats(cached, query, options.cursor, limit);
  }
  if (options.cursor?.startsWith("c:")) {
    return { chats: [] };
  }
  if (!query) {
    const token = options.cursor?.startsWith("p:") ? options.cursor.slice(2) : undefined;
    const page = await client.listChats({
      page_size: limit,
      page_token: token,
      types: kinds,
      names: !kinds || kinds.includes("p2p"),
    });
    const next = page.has_more && page.page_token ? `p:${page.page_token}` : undefined;
    return {
      chats: page.items,
      next_cursor: next && next !== options.cursor ? fitCursor(next) : undefined,
    };
  }
  return scanCatalogChats(
    catalogLarkClient(options, Math.min(Math.max(500, deadline - Date.now()), CATALOG_PAGE_TIMEOUT_MS)),
    { query, cursor: options.cursor, limit, kinds, deadline },
  );
}

export function resetLarkCliProbeCache(): void {
  cache = null;
  resetFeishuChatListCache();
  resetFeishuUserNameCache();
}

async function runLarkCliProbe(options: {
  command?: string;
  env?: NodeJS.ProcessEnv;
  spawn?: FeishuSpawn;
}): Promise<LarkCliProbe> {
  try {
    const client = new LarkCliClient({
      command: options.command ?? options.env?.REGENIC_LARK_CLI,
      env: options.env,
      spawn: options.spawn,
      timeout_ms: 2_000,
    });
    const authenticated = await client.authStatus();
    return { installed: true, authenticated };
  } catch (error) {
    if (isLarkCliMissing(error)) {
      return { installed: false, authenticated: false };
    }
    return { installed: true, authenticated: false };
  }
}

function catalogLarkClient(
  options: {
    command?: string;
    env?: NodeJS.ProcessEnv;
    spawn?: FeishuSpawn;
  },
  timeoutMs: number,
): LarkCliClient {
  const command = options.command ?? options.env?.REGENIC_LARK_CLI;
  return new LarkCliClient({
    command,
    env: options.env,
    spawn: options.spawn,
    timeout_ms: timeoutMs,
    // Tests inject spawn and stay on the CLI. The install picker uses the
    // same user-token HTTP path as message sync, without a long token refresh.
    userToken: options.spawn
      ? undefined
      : createLarkUserTokenSource({
          command,
          env: options.env,
          spawn: spawnLarkProcess,
          refreshTimeoutMs: CATALOG_TOKEN_REFRESH_MS,
        }),
  });
}

function pageCachedChats(
  chats: FeishuChat[],
  query: string,
  cursor: string | undefined,
  limit: number,
): { chats: FeishuChat[]; next_cursor?: string } {
  const matched = query ? chats.filter((chat) => chatMatchesQuery(chat, query)) : chats;
  const offset = cacheOffset(cursor);
  const page = matched.slice(offset, offset + limit);
  const next = offset + limit;
  return {
    chats: page,
    next_cursor: next < matched.length ? fitCursor(`c:${next}`) : undefined,
  };
}

async function scanCatalogChats(
  client: LarkCliClient,
  input: {
    query: string;
    cursor?: string;
    limit: number;
    kinds?: FeishuChatMode[];
    deadline: number;
  },
): Promise<{ chats: FeishuChat[]; next_cursor?: string }> {
  const position = searchPosition(input.cursor);
  let token = position.token;
  let skip = position.skip;
  const matches: FeishuChat[] = [];
  const seen = new Set<string>();
  for (let page = 0; page < CATALOG_CHAT_PAGES && matches.length < input.limit; page += 1) {
    if (page > 0 && Date.now() >= input.deadline) {
      break;
    }
    let listed;
    try {
      listed = await client.listChats({
        page_size: 100,
        page_token: token,
        types: input.kinds,
        names: !input.kinds || input.kinds.includes("p2p"),
      });
    } catch (error) {
      if (matches.length > 0) {
        break;
      }
      throw error;
    }
    const found = listed.items.filter((chat) => chatMatchesQuery(chat, input.query));
    let index = skip;
    while (index < found.length && matches.length < input.limit) {
      const chat = found[index];
      index += 1;
      if (seen.has(chat.chat_id)) {
        continue;
      }
      seen.add(chat.chat_id);
      matches.push(chat);
    }
    if (index < found.length) {
      return {
        chats: matches,
        next_cursor: cursorAfter(input.cursor, encodeSearch(token, index)),
      };
    }
    if (!listed.has_more || !listed.page_token) {
      return { chats: matches };
    }
    // A match is enough to answer this pause. Later pages wait for another request.
    if (matches.length > 0) {
      return {
        chats: matches,
        next_cursor: cursorAfter(input.cursor, encodeSearch(listed.page_token, 0)),
      };
    }
    token = listed.page_token;
    skip = 0;
  }
  return {
    chats: matches,
    next_cursor: cursorAfter(input.cursor, token ? encodeSearch(token, skip) : undefined),
  };
}

function chatMatchesQuery(chat: FeishuChat, query: string): boolean {
  if (!query) {
    return true;
  }
  return (
    chat.chat_id.toLowerCase().includes(query) ||
    (chat.name ?? "").toLowerCase().includes(query) ||
    feishuChatOptionLabel(chat).toLowerCase().includes(query)
  );
}

function cacheOffset(cursor: string | undefined): number {
  if (!cursor?.startsWith("c:")) {
    return 0;
  }
  const offset = Number(cursor.slice(2));
  return Number.isInteger(offset) && offset >= 0 ? offset : 0;
}

function searchPosition(cursor: string | undefined): { token?: string; skip: number } {
  if (!cursor?.startsWith("s:")) {
    const token = cursor?.startsWith("p:") ? cursor.slice(2) : undefined;
    return { token, skip: 0 };
  }
  const rest = cursor.slice(2);
  const split = rest.indexOf(":");
  if (split < 0) {
    return { skip: 0 };
  }
  const skip = Number(rest.slice(0, split));
  let token = "";
  try {
    token = decodeURIComponent(rest.slice(split + 1));
  } catch {
    token = "";
  }
  return {
    token: token || undefined,
    skip: Number.isInteger(skip) && skip >= 0 ? skip : 0,
  };
}

function encodeSearch(token: string | undefined, skip: number): string {
  return `s:${skip}:${encodeURIComponent(token ?? "")}`;
}

function cursorAfter(current: string | undefined, next: string | undefined): string | undefined {
  const fitted = fitCursor(next);
  return fitted && fitted !== current ? fitted : undefined;
}

function fitCursor(cursor: string | undefined): string | undefined {
  if (!cursor || cursor.length > OPTION_CURSOR_LIMIT) {
    return undefined;
  }
  return cursor;
}

function clampPageLimit(limit: number | undefined): number {
  if (!limit || !Number.isInteger(limit)) {
    return 50;
  }
  return Math.min(100, Math.max(1, limit));
}
