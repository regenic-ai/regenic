import {
  DEFAULT_CATALOG_OPTIONS_TIMEOUT_MS,
  ChannelDriverError,
  type CopyRef,
} from "@regenic/connector-contract";
import {
  FeishuApiError,
  LarkCliClient,
  resetFeishuChatListCache,
  resetFeishuUserNameCache,
  spawnLarkProcess,
  type FeishuChat,
  type FeishuChatMode,
  type FeishuChatPage,
  type FeishuSpawn,
} from "./feishu-cli-client";
import {
  createLarkUserTokenSource,
  type FeishuUserTokenSource,
} from "./feishu-user-token";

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
/** Interactive callers stop waiting for a shared verify; they do not shorten it. */
const CATALOG_TOKEN_REFRESH_MS = 2_000;
const OPTION_CURSOR_LIMIT = 500;

type CatalogClientOptions = {
  command?: string;
  env?: NodeJS.ProcessEnv;
  spawn?: FeishuSpawn;
  now?: () => number;
  userToken?: FeishuUserTokenSource;
  fetch?: typeof fetch;
};

export async function listFeishuCatalogChats(options: CatalogClientOptions & {
  budget_ms?: number;
  strict?: boolean;
} = {}): Promise<FeishuChat[]> {
  try {
    const source = catalogTokenSource(options);
    if (!(await catalogSignedIn(source))) {
      if (options.strict) throw catalogAuthError();
      return [];
    }
    const timeoutMs = Math.min(
      30_000,
      Math.max(500, options.budget_ms ?? CATALOG_PAGE_BUDGET_MS),
    );
    const page = await catalogLarkClient(options, source, timeoutMs).listChats({
      page_size: 50,
    });
    return page.items;
  } catch (error) {
    if (isCatalogUnauthenticated(error)) {
      if (options.strict) throw catalogAuthError();
      return [];
    }
    if (options.strict) throw error;
    return [];
  }
}

/**
 * One install-picker request. Browse is a list page. A name is a native
 * group search plus a p2p contact search, not a walk of GET /chats.
 */
export async function listFeishuCatalogChatPage(options: CatalogClientOptions & {
  query?: string;
  cursor?: string;
  limit?: number;
  kinds?: FeishuChatMode[];
  strict?: boolean;
} = {}): Promise<{ chats: FeishuChat[]; next_cursor?: string }> {
  const limit = clampPageLimit(options.limit);
  const kinds = options.kinds?.length ? options.kinds : undefined;
  const query = options.query?.trim() ?? "";
  const source = catalogTokenSource(options);
  if (!(await catalogSignedIn(source))) {
    if (options.strict) throw catalogAuthError();
    return { chats: [] };
  }
  const client = catalogLarkClient(
    options,
    source,
    Math.min(30_000, Math.max(500, CATALOG_PAGE_BUDGET_MS)),
  );
  try {
    if (query) {
      return await searchCatalogChats(client, {
        query,
        cursor: catalogSearchCursor(options.cursor),
        limit,
        kinds,
      });
    }
    const token = browsePageToken(options.cursor);
    const page = await client.listChats({
      page_size: limit,
      page_token: token,
      types: kinds,
    });
    const next =
      page.has_more && page.page_token ? `p:${page.page_token}` : undefined;
    return {
      chats: page.items.slice(0, limit),
      next_cursor: next && next !== options.cursor ? fitCursor(next) : undefined,
    };
  } catch (error) {
    if (isCatalogUnauthenticated(error)) {
      if (options.strict) throw catalogAuthError();
      return { chats: [] };
    }
    throw error;
  }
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

function catalogTokenSource(options: CatalogClientOptions): FeishuUserTokenSource {
  if (options.userToken) {
    return options.userToken;
  }
  const command = options.command ?? options.env?.REGENIC_LARK_CLI;
  return createLarkUserTokenSource({
    command,
    env: options.env,
    spawn: options.spawn ?? spawnLarkProcess,
    refreshWaitMs: CATALOG_TOKEN_REFRESH_MS,
    now: options.now,
  });
}

async function catalogSignedIn(source: FeishuUserTokenSource): Promise<boolean> {
  const identity = await source.identity();
  if (!identity) {
    return false;
  }
  return Boolean(await source.token());
}

function catalogAuthError(): ChannelDriverError {
  return new ChannelDriverError(
    "missing_credentials",
    "Sign in with lark-cli to load conversations",
  );
}

function isCatalogUnauthenticated(error: unknown): boolean {
  return (
    error instanceof FeishuApiError &&
    error.message.includes("user token is unavailable")
  );
}

function catalogLarkClient(
  options: CatalogClientOptions,
  userToken: FeishuUserTokenSource,
  timeoutMs: number,
): LarkCliClient {
  return new LarkCliClient({
    command: options.command ?? options.env?.REGENIC_LARK_CLI,
    env: options.env,
    spawn: options.spawn,
    timeout_ms: timeoutMs,
    userToken,
    fetch: options.fetch,
    httpOnly: true,
  });
}

async function searchCatalogChats(
  client: LarkCliClient,
  input: {
    query: string;
    cursor?: string;
    limit: number;
    kinds?: FeishuChatMode[];
  },
): Promise<{ chats: FeishuChat[]; next_cursor?: string }> {
  const wantsGroup = !input.kinds || input.kinds.includes("group");
  const wantsP2p = !input.kinds || input.kinds.includes("p2p");
  const position = parseFindCursor(input.cursor);
  const needGroup = wantsGroup && (input.cursor ? position.group : true);
  const needP2p = wantsP2p && (input.cursor ? position.p2p : true);
  const sizes = searchPageSizes({
    limit: input.limit,
    group: needGroup,
    p2p: needP2p,
  });
  const groupWork: Promise<FeishuChatPage> = sizes.group > 0
    ? client.searchJoinedChats({
        query: input.query,
        page_size: sizes.group,
        page_token: position.group_token,
      })
    : Promise.resolve({ items: [], has_more: false });
  const p2pWork: Promise<FeishuChat[]> = sizes.p2p > 0
    ? client.searchP2pChats({
        query: input.query,
        page_size: sizes.p2p,
      })
    : Promise.resolve([]);
  const [groupResult, p2pResult] = await Promise.allSettled([groupWork, p2pWork]);
  const chats: FeishuChat[] = [];
  const seen = new Set<string>();
  let groupMore = false;
  let groupToken: string | undefined;
  let retryGroup = false;
  let retryP2p = false;
  let groupError: unknown;
  let p2pError: unknown;
  if (groupResult.status === "fulfilled") {
    for (const chat of groupResult.value.items) {
      if (seen.has(chat.chat_id)) {
        continue;
      }
      seen.add(chat.chat_id);
      chats.push(chat);
    }
    groupMore = Boolean(
      groupResult.value.has_more && groupResult.value.page_token,
    );
    groupToken = groupResult.value.page_token;
  } else {
    groupError = groupResult.reason;
    retryGroup = needGroup;
  }
  if (p2pResult.status === "fulfilled") {
    for (const chat of p2pResult.value) {
      if (seen.has(chat.chat_id)) {
        continue;
      }
      seen.add(chat.chat_id);
      chats.push(chat);
    }
  } else {
    p2pError = p2pResult.reason;
    retryP2p = needP2p;
  }
  if (chats.length === 0 && (groupError || p2pError)) {
    throw groupError ?? p2pError;
  }
  return {
    chats: chats.slice(0, input.limit),
    next_cursor: encodeFindCursor({
      group: groupMore || retryGroup,
      group_token: groupMore
        ? groupToken
        : retryGroup
          ? position.group_token
          : undefined,
      p2p: retryP2p,
    }),
  };
}

function searchPageSizes(input: {
  limit: number;
  group: boolean;
  p2p: boolean;
}): { group: number; p2p: number } {
  if (input.group && input.p2p) {
    const p2p = Math.min(30, Math.max(1, Math.floor(input.limit / 2)));
    const group = input.limit - p2p;
    if (group < 1) {
      return { group: input.limit, p2p: 0 };
    }
    return { group, p2p };
  }
  return {
    group: input.group ? input.limit : 0,
    p2p: input.p2p ? Math.min(input.limit, 30) : 0,
  };
}

function catalogSearchCursor(cursor: string | undefined): string | undefined {
  if (!cursor || cursor.startsWith("f:")) {
    return cursor;
  }
  return undefined;
}

function browsePageToken(cursor: string | undefined): string | undefined {
  if (cursor?.startsWith("p:")) {
    return cursor.slice(2) || undefined;
  }
  return undefined;
}

function parseFindCursor(cursor: string | undefined): {
  group: boolean;
  p2p: boolean;
  group_token?: string;
} {
  if (!cursor?.startsWith("f:")) {
    return { group: true, p2p: true };
  }
  let group = false;
  let p2p = false;
  let group_token: string | undefined;
  for (const part of cursor.slice(2).split("|")) {
    if (part === "u") {
      p2p = true;
      continue;
    }
    if (part === "g" || part.startsWith("g:")) {
      group = true;
      if (part.startsWith("g:")) {
        try {
          group_token = decodeURIComponent(part.slice(2)) || undefined;
        } catch {
          group_token = undefined;
        }
      }
    }
  }
  return { group, p2p, group_token };
}

function encodeFindCursor(input: {
  group?: boolean;
  p2p?: boolean;
  group_token?: string;
}): string | undefined {
  const parts: string[] = [];
  if (input.group) {
    parts.push(`g:${encodeURIComponent(input.group_token ?? "")}`);
  }
  if (input.p2p) {
    parts.push("u");
  }
  return fitCursor(parts.length > 0 ? `f:${parts.join("|")}` : undefined);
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
