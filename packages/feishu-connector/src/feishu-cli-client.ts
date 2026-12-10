import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { sniffMediaType } from "./feishu-message";
import type { FeishuMention } from "./feishu-message";
import {
  FeishuApiError,
  callFeishuOpenApi,
  callFeishuOpenApiBytes,
  feishuOpenApiBaseUrl,
  isFeishuTokenError,
  type FeishuOpenApiParams,
  type FeishuSortType,
} from "./feishu-openapi";
import type { FeishuUserTokenSource } from "./feishu-user-token";
import { parseFeishuReadStatus } from "./feishu-attention";

export { FeishuApiError, type FeishuSortType } from "./feishu-openapi";

export interface FeishuSpawnResult {
  stdout: string;
  stderr: string;
  exit_code: number;
}

export type FeishuSpawn = (input: {
  command: string[];
  env?: NodeJS.ProcessEnv;
  timeout_ms: number;
  cwd?: string;
}) => Promise<FeishuSpawnResult>;

export interface FeishuUploadFile {
  filename: string;
  media_type: string;
  bytes: Uint8Array;
}

export interface FeishuDownloadResource {
  message_id: string;
  file_key: string;
  type: "image" | "file";
}

export interface FeishuDownloadedFile {
  bytes: Uint8Array;
  media_type: string;
  filename?: string;
}

export interface FeishuChatMember {
  id: string;
  name: string;
}

export interface FeishuChatMemberList {
  items: FeishuChatMember[];
  /** False when later pages were not read. Those lists must not resolve `@名字`. */
  complete: boolean;
}

export interface FeishuSendMessageInput {
  chat_id: string;
  msg_type: string;
  content: Record<string, unknown>;
  uuid?: string;
}

export interface FeishuHistoryItem {
  message_id: string;
  msg_type: string;
  create_time?: string;
  deleted?: boolean;
  chat_id?: string;
  root_id?: string;
  parent_id?: string;
  sender?: {
    id?: string;
    sender_type?: string;
    name?: string;
  };
  body?: {
    content?: string;
  };
  mentions?: FeishuMention[];
}

export interface FeishuHistoryPage {
  items: FeishuHistoryItem[];
  has_more: boolean;
  page_token?: string;
}

export interface FeishuListInput {
  chat_id: string;
  page_size: number;
  page_token?: string;
  start_time?: string;
  end_time?: string;
  sort_type?: FeishuSortType;
  timeout_ms?: number;
}

export type FeishuChatMode = "group" | "p2p";

export interface FeishuChat {
  chat_id: string;
  name?: string;
  chat_mode?: FeishuChatMode;
  p2p_target_id?: string;
  /** Set when Feishu reports `topic`. Sync still treats that chat as a group. */
  conversation_mode?: "topic";
  description?: string;
  external?: boolean;
  chat_tag?: string;
  /** Canonical integer string, such as `12`. */
  user_count?: string;
}

export interface FeishuChatPage {
  items: FeishuChat[];
  has_more: boolean;
  page_token?: string;
}

export interface FeishuImClient {
  listMessages(input: FeishuListInput): Promise<FeishuHistoryPage>;
  listChats?(input: {
    page_size: number;
    page_token?: string;
    types?: FeishuChatMode[];
    names?: boolean;
  }): Promise<FeishuChatPage>;
  getChat?(chatId: string, options?: { maxAgeMs?: number }): Promise<FeishuChat | null>;
  sendText(input: {
    chat_id: string;
    text: string;
    uuid?: string;
  }): Promise<{ message_id: string }>;
  sendMessage?(input: FeishuSendMessageInput): Promise<{ message_id: string }>;
  listChatMembers?(chatId: string): Promise<FeishuChatMemberList>;
  uploadImage?(input: FeishuUploadFile): Promise<{ image_key: string }>;
  uploadFile?(input: FeishuUploadFile): Promise<{ file_key: string }>;
  downloadResource?(input: FeishuDownloadResource): Promise<FeishuDownloadedFile>;
  resolveUserNames?(ids: string[]): Promise<Map<string, string>>;
  readMessageStatus?(messageIds: string[]): Promise<Map<string, boolean>>;
  readMessageUsers?(messageId: string): Promise<unknown>;
  selfUserId?(): Promise<string | undefined>;
}

export interface LarkCliClientOptions {
  command?: string;
  env?: NodeJS.ProcessEnv;
  spawn?: FeishuSpawn;
  timeout_ms?: number;
  userToken?: FeishuUserTokenSource;
  fetch?: typeof fetch;
  /** Catalog paths fail closed instead of occupying a CLI slot. */
  httpOnly?: boolean;
}

/** One deadline for a message list, retries included. */
export const LARK_LIST_MESSAGES_DEADLINE_MS = 20_000;
/** One deadline for a file download, retries included. */
export const LARK_DOWNLOAD_DEADLINE_MS = 30_000;

/**
 * Open thread keeps one process. Latest uses 8, matching lark-cli's own
 * GET /messages fan-out. History and media each keep 2, and neither can
 * borrow the other's processes. Every Feishu installation shares this pool.
 */
export const LARK_CLI_INTERACTIVE_SLOTS = 1;
export const LARK_CLI_LIVE_SLOTS = 8;
export const LARK_CLI_HISTORY_SLOTS = 2;
export const LARK_CLI_MEDIA_SLOTS = 2;
export const LARK_CLI_CONCURRENCY =
  LARK_CLI_INTERACTIVE_SLOTS +
  LARK_CLI_LIVE_SLOTS +
  LARK_CLI_HISTORY_SLOTS +
  LARK_CLI_MEDIA_SLOTS;
export const LARK_CLI_RETRIES = 2;

/** Process-local CLI slots. The host does not pass a lane; callers pick one from poll options. */
export type LarkCliSlot = "interactive" | "live" | "history" | "media";

const LARK_CLI_SLOTS: readonly LarkCliSlot[] = ["interactive", "live", "history", "media"];
const larkSlotContext = new AsyncLocalStorage<LarkCliSlot>();
const hostAbortContext = new AsyncLocalStorage<AbortSignal>();
const callDeadlineContext = new AsyncLocalStorage<number>();

interface LarkSlotWaitAggregate {
  slot: LarkCliSlot;
  count: number;
  sum_ms: number;
  max_ms: number;
  last_ms: number;
}

const larkSlotWaits = new Map<LarkCliSlot, LarkSlotWaitAggregate>();
const larkSubprocess = new Map<LarkCliSlot, LarkSlotWaitAggregate>();

export function runWithHostAbort<T>(signal: AbortSignal, work: () => T): T {
  return hostAbortContext.run(signal, work);
}

function currentHostAbort(): AbortSignal | undefined {
  return hostAbortContext.getStore();
}

class LarkCliSlotPool {
  private active = 0;
  private readonly bySlot = new Map<LarkCliSlot, number>();
  private readonly waiters: Array<{
    slot: LarkCliSlot;
    claimed: boolean;
    resolve: () => void;
    reject: (error: unknown) => void;
  }> = [];

  constructor(
    private readonly options: {
      total: number;
      reserved: Record<LarkCliSlot, number>;
    },
  ) {}

  async withSlot<T>(slot: LarkCliSlot, work: () => Promise<T>): Promise<T> {
    await this.acquire(slot);
    try {
      return await work();
    } finally {
      this.release(slot);
    }
  }

  reset(): void {
    this.active = 0;
    this.bySlot.clear();
    this.waiters.length = 0;
  }

  private async acquire(slot: LarkCliSlot): Promise<void> {
    if (this.tryAcquire(slot)) {
      noteLarkSlotWait(slot, 0);
      return;
    }
    const signal = currentHostAbort();
    if (signal?.aborted) {
      throw new LarkDeadlineError("lark slot");
    }
    const started = Date.now();
    await new Promise<void>((resolve, reject) => {
      const waiter = {
        slot,
        claimed: false,
        resolve: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
        reject: (error: unknown) => {
          signal?.removeEventListener("abort", onAbort);
          reject(error);
        },
      };
      const onAbort = () => {
        if (waiter.claimed) return;
        waiter.claimed = true;
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        waiter.reject(new LarkDeadlineError("lark slot"));
      };
      this.waiters.push(waiter);
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
    });
    noteLarkSlotWait(slot, Date.now() - started);
  }

  private tryAcquire(slot: LarkCliSlot): boolean {
    if (!this.canAcquire(slot)) {
      return false;
    }
    this.active += 1;
    this.bySlot.set(slot, (this.bySlot.get(slot) ?? 0) + 1);
    return true;
  }

  private release(slot: LarkCliSlot): void {
    this.active = Math.max(0, this.active - 1);
    const count = this.bySlot.get(slot) ?? 0;
    if (count <= 1) {
      this.bySlot.delete(slot);
    } else {
      this.bySlot.set(slot, count - 1);
    }
    this.flushWaiters();
  }

  private canAcquire(slot: LarkCliSlot): boolean {
    if (this.active >= this.options.total) {
      return false;
    }
    let protectedOthers = 0;
    for (const other of LARK_CLI_SLOTS) {
      if (other === slot) {
        continue;
      }
      const reserved = this.options.reserved[other];
      const used = this.bySlot.get(other) ?? 0;
      protectedOthers += Math.max(0, reserved - used);
    }
    return this.active + protectedOthers < this.options.total;
  }

  private flushWaiters(): void {
    for (let index = 0; index < this.waiters.length; ) {
      const waiter = this.waiters[index];
      if (!waiter || waiter.claimed || !this.canAcquire(waiter.slot)) {
        index += 1;
        continue;
      }
      waiter.claimed = true;
      this.waiters.splice(index, 1);
      this.tryAcquire(waiter.slot);
      waiter.resolve();
    }
  }
}

const larkCliSlots = new LarkCliSlotPool({
  total: LARK_CLI_CONCURRENCY,
  reserved: {
    interactive: LARK_CLI_INTERACTIVE_SLOTS,
    live: LARK_CLI_LIVE_SLOTS,
    history: LARK_CLI_HISTORY_SLOTS,
    media: LARK_CLI_MEDIA_SLOTS,
  },
});

const readStatusInflight = new Map<string, Promise<Map<string, boolean>>>();

export function runInLarkSlot<T>(slot: LarkCliSlot, work: () => T): T {
  return larkSlotContext.run(slot, work);
}

function currentLarkSlot(): LarkCliSlot {
  return larkSlotContext.getStore() ?? "live";
}

export function larkSlotForPoll(options?: {
  older?: boolean;
  latest?: boolean;
  media?: boolean;
}): LarkCliSlot {
  // Attachments never share the history processes. Latest owns the single
  // open-thread slot. Scroll-up is a separate end_time query.
  if (options?.media === true) {
    return "media";
  }
  if (options?.latest === true && options.older !== true) {
    return "interactive";
  }
  if (options?.older === true) {
    return "history";
  }
  return "live";
}

export async function withLarkCliSlot<T>(work: () => Promise<T>): Promise<T> {
  return larkCliSlots.withSlot(currentLarkSlot(), work);
}

class LarkDeadlineError extends Error {
  readonly code = "deadline_exceeded";

  constructor(label: string) {
    super(`${label} timed out`);
    this.name = "LarkDeadlineError";
  }
}

function withLocalDeadline<T>(
  work: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return work;
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new LarkDeadlineError(label)), timeoutMs);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export function resetLarkCliSlot(): void {
  larkCliSlots.reset();
  readStatusInflight.clear();
  larkSlotWaits.clear();
  larkSubprocess.clear();
}

/** Time spent waiting for a free lark-cli process, including zero-wait acquires. */
export function larkSlotWaitSnapshot(): LarkSlotWaitAggregate[] {
  return [...larkSlotWaits.values()].map((row) => ({ ...row }));
}

/** Wall time inside the lark-cli child, not the time spent waiting for a slot. */
export function larkSubprocessSnapshot(): LarkSlotWaitAggregate[] {
  return [...larkSubprocess.values()].map((row) => ({ ...row }));
}

function noteLarkSlotWait(slot: LarkCliSlot, waitedMs: number): void {
  noteLarkTiming(larkSlotWaits, slot, waitedMs);
}

function noteLarkSubprocess(slot: LarkCliSlot, elapsedMs: number): void {
  noteLarkTiming(larkSubprocess, slot, elapsedMs);
}

function noteLarkTiming(
  bucket: Map<LarkCliSlot, LarkSlotWaitAggregate>,
  slot: LarkCliSlot,
  waitedMs: number,
): void {
  const value = Math.max(0, waitedMs);
  const current = bucket.get(slot);
  if (!current) {
    bucket.set(slot, {
      slot,
      count: 1,
      sum_ms: value,
      max_ms: value,
      last_ms: value,
    });
  } else {
    current.count += 1;
    current.sum_ms += value;
    current.max_ms = Math.max(current.max_ms, value);
    current.last_ms = value;
  }
}

function budgetMs(fallback: number): number {
  const deadline = callDeadlineContext.getStore();
  if (deadline === undefined) {
    return fallback;
  }
  return Math.max(1, deadline - Date.now());
}

function withCallDeadline<T>(timeoutMs: number, work: () => Promise<T>): Promise<T> {
  const parent = currentHostAbort();
  const parentDeadline = callDeadlineContext.getStore();
  const deadline = Math.min(
    Date.now() + Math.max(1, timeoutMs),
    parentDeadline ?? Number.POSITIVE_INFINITY,
  );
  const controller = new AbortController();
  const wait = Math.max(0, deadline - Date.now());
  const timer = setTimeout(() => controller.abort(), wait);
  const onParent = () => controller.abort();
  if (parent?.aborted || wait === 0) {
    controller.abort();
  } else {
    parent?.addEventListener("abort", onParent, { once: true });
  }
  return callDeadlineContext.run(deadline, () =>
    runWithHostAbort(controller.signal, work),
  ).finally(() => {
    clearTimeout(timer);
    parent?.removeEventListener("abort", onParent);
  });
}

export function isMissingLarkShortcutError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return /unknown|not found|no such|unrecognized|invalid command|\+message-read-users/i.test(
    text,
  );
}

export function isTransientLarkError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  const code = error instanceof FeishuApiError ? error.code : undefined;
  return (
    /timed out|EAGAIN|ECONNRESET|socket hang up|rate.?limit|too many requests/i.test(
      text,
    ) ||
    code === "99991400" ||
    code === "99991429"
  );
}

async function retryTransientLark<T>(work: () => Promise<T>): Promise<T> {
  const signal = currentHostAbort();
  let last: unknown;
  for (let attempt = 0; attempt <= LARK_CLI_RETRIES; attempt += 1) {
    if (signal?.aborted) {
      throw last instanceof Error ? last : new LarkDeadlineError("lark call");
    }
    try {
      return await work();
    } catch (error) {
      last = error;
      if (attempt === LARK_CLI_RETRIES || !isTransientLarkError(error) || signal?.aborted) {
        throw error;
      }
      const pause = 250 * (attempt + 1);
      if (budgetMs(pause) < pause) {
        throw error;
      }
      await delay(pause, signal);
    }
  }
  throw last;
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new LarkDeadlineError("lark call"));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new LarkDeadlineError("lark call"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class LarkCliClient implements FeishuImClient {
  private readonly command: string;
  private readonly timeoutMs: number;
  private readonly spawn: FeishuSpawn;

  constructor(private readonly options: LarkCliClientOptions = {}) {
    this.command = resolveLarkCommand(
      options.command ?? options.env?.REGENIC_LARK_CLI ?? process.env.REGENIC_LARK_CLI,
    );
    this.timeoutMs = options.timeout_ms ?? 60_000;
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs < 1) {
      throw new Error("lark-cli timeout_ms must be a positive integer");
    }
    this.spawn = options.spawn ?? spawnLarkProcess;
  }

  async selfUserId(): Promise<string | undefined> {
    const id = (await this.options.userToken?.identity())?.user_open_id?.trim();
    return id || undefined;
  }

  private runCli(input: {
    command: string[];
    env?: NodeJS.ProcessEnv;
    timeout_ms: number;
    cwd?: string;
  }): Promise<FeishuSpawnResult> {
    return retryTransientLark(() =>
      withLarkCliSlot(async () => {
        const started = Date.now();
        try {
          return await this.spawn({
            ...input,
            timeout_ms: budgetMs(input.timeout_ms),
          });
        } finally {
          noteLarkSubprocess(currentLarkSlot(), Date.now() - started);
        }
      }),
    );
  }

  async listMessages(input: FeishuListInput): Promise<FeishuHistoryPage> {
    return withCallDeadline(input.timeout_ms ?? LARK_LIST_MESSAGES_DEADLINE_MS, async () => {
      try {
        return await this.listMessagesOnce(input, true);
      } catch (error) {
        if (!isRejectedSenderNameParam(error)) {
          throw error;
        }
        return this.listMessagesOnce(input, false);
      }
    });
  }

  private async listMessagesOnce(
    input: FeishuListInput,
    withSenderName: boolean,
  ): Promise<FeishuHistoryPage> {
    const params: Record<string, string | number> = {
      container_id_type: "chat",
      container_id: input.chat_id,
      sort_type: input.sort_type ?? "ByCreateTimeAsc",
      page_size: input.page_size,
      user_id_type: "open_id",
    };
    if (withSenderName) {
      params.with_sender_name = "true";
    }
    if (input.page_token) {
      params.page_token = input.page_token;
    }
    if (input.start_time) {
      params.start_time = input.start_time;
    }
    if (input.end_time) {
      params.end_time = input.end_time;
    }
    const request = {
      method: "GET" as const,
      path: "/open-apis/im/v1/messages",
      params,
    };
    // User-token HTTP does not take a CLI process slot.
    const viaHttp = this.options.userToken
      ? await this.requestViaHttp({
          ...request,
          ...(input.timeout_ms ? { timeout_ms: input.timeout_ms } : {}),
        })
      : undefined;
    const payload =
      viaHttp !== undefined ? viaHttp : await this.requestViaCli(request);
    return parseHistoryPage(payload);
  }

  async listChats(input: {
    page_size: number;
    page_token?: string;
    types?: FeishuChatMode[];
    names?: boolean;
  }): Promise<FeishuChatPage> {
    const types = normalizeChatTypes(input.types);
    const pageSize = Math.min(Math.max(1, input.page_size), 100);
    const named = input.names !== false;
    const key = await this.chatPageCacheKey(
      types,
      pageSize,
      input.page_token,
      named,
    );
    const ttl = input.page_token ? CHAT_PAGE_TAIL_TTL_MS : CHAT_PAGE_TTL_MS;
    const cached = chatPageCache.get(key);
    const now = Date.now();
    if (cached && now - cached.at < ttl) {
      return cloneChatPage(cached.page);
    }
    const pending = chatPageInflight.get(key);
    if (pending) {
      return pending.then(cloneChatPage);
    }
    if (!input.page_token && cached) {
      void this.loadChatPage(key, { ...input, page_size: pageSize }, types, named);
      return cloneChatPage(cached.page);
    }
    return this.loadChatPage(key, { ...input, page_size: pageSize }, types, named);
  }

  private async loadChatPage(
    key: string,
    input: {
      page_size: number;
      page_token?: string;
      names?: boolean;
    },
    types: FeishuChatMode[],
    named: boolean,
  ): Promise<FeishuChatPage> {
    const pending = chatPageInflight.get(key);
    if (pending) {
      return pending.then(cloneChatPage);
    }
    const job = (async () => {
      const page = await this.listChatsViaOpenApi(input, types);
      if (named) {
        await this.fillP2pNames(page.items);
      }
      chatPageCache.set(key, { at: Date.now(), page });
      return page;
    })().finally(() => {
      if (chatPageInflight.get(key) === job) {
        chatPageInflight.delete(key);
      }
    });
    chatPageInflight.set(key, job);
    return job.then(cloneChatPage);
  }

  private async chatPageCacheKey(
    types: FeishuChatMode[],
    pageSize: number,
    pageToken: string | undefined,
    named: boolean,
  ): Promise<string> {
    const who = await this.cacheIdentity();
    return `${who}|page:${types.join(",")}:sByActiveTimeDesc:n${pageSize}:t${pageToken ?? ""}:${named ? "named" : "id"}`;
  }

  async searchJoinedChats(input: {
    query: string;
    page_size: number;
    page_token?: string;
  }): Promise<FeishuChatPage> {
    const query = input.query.trim().slice(0, 64);
    if (!query) {
      return { items: [], has_more: false };
    }
    const pageSize = Math.min(Math.max(1, input.page_size), 100);
    const key = `${await this.cacheIdentity()}|search:${query}:n${pageSize}:t${input.page_token ?? ""}`;
    const cached = chatSearchCache.get(key);
    const now = Date.now();
    if (cached && now - cached.at < CHAT_SEARCH_TTL_MS) {
      return cloneChatPage(cached.page);
    }
    const pending = chatSearchInflight.get(key);
    if (pending) {
      return pending.then(cloneChatPage);
    }
    const job = (async () => {
      const payload = await this.request({
        method: "POST",
        path: "/open-apis/im/v2/chats/search",
        params: {
          page_size: pageSize,
          user_id_type: "open_id",
          ...(input.page_token ? { page_token: input.page_token } : {}),
        },
        data: {
          query,
          filter: {
            search_types: ["private", "public_joined", "external"],
          },
        },
      });
      const page = parseChatPage(payload);
      const labeled = {
        ...page,
        items: page.items.map((chat) => ({
          ...chat,
          chat_mode: chat.chat_mode ?? "group",
        })),
      };
      chatSearchCache.set(key, { at: Date.now(), page: labeled });
      return labeled;
    })().finally(() => {
      if (chatSearchInflight.get(key) === job) {
        chatSearchInflight.delete(key);
      }
    });
    chatSearchInflight.set(key, job);
    return job.then(cloneChatPage);
  }

  async searchP2pChats(input: {
    query: string;
    page_size: number;
  }): Promise<FeishuChat[]> {
    const query = input.query.trim().slice(0, 50);
    if (!query) {
      return [];
    }
    const pageSize = Math.min(Math.max(1, input.page_size), 30);
    const key = `${await this.cacheIdentity()}|p2p:${query}:n${pageSize}`;
    const cached = p2pSearchCache.get(key);
    const now = Date.now();
    if (cached && now - cached.at < CHAT_SEARCH_TTL_MS) {
      return cached.chats.map((chat) => ({ ...chat }));
    }
    const pending = p2pSearchInflight.get(key);
    if (pending) {
      return pending.then((chats) => chats.map((chat) => ({ ...chat })));
    }
    const job = (async () => {
      const payload = await this.request({
        method: "POST",
        path: "/open-apis/contact/v3/users/search",
        params: { page_size: pageSize },
        data: {
          query,
          filter: { has_contact: true },
        },
      });
      const chats = parseP2pSearchChats(payload);
      p2pSearchCache.set(key, { at: Date.now(), chats });
      return chats;
    })().finally(() => {
      if (p2pSearchInflight.get(key) === job) {
        p2pSearchInflight.delete(key);
      }
    });
    p2pSearchInflight.set(key, job);
    return job.then((chats) => chats.map((chat) => ({ ...chat })));
  }

  private async cacheIdentity(): Promise<string> {
    const identity = await this.options.userToken?.identity();
    return identity ? `${identity.app_id}:${identity.user_open_id}` : "";
  }

  /**
   * `lark-cli im +chat-list` is this endpoint. Omitting `types` returns groups
   * only; `types=p2p,group` is the same list, and p2p rows already include the
   * peer's name.
   */
  private async listChatsViaOpenApi(
    input: {
      page_size: number;
      page_token?: string;
    },
    types: FeishuChatMode[],
  ): Promise<FeishuChatPage> {
    const params: Record<string, string | number> = {
      page_size: Math.min(Math.max(1, input.page_size), 100),
      sort_type: "ByActiveTimeDesc",
      user_id_type: "open_id",
      types: types.join(","),
    };
    if (input.page_token) {
      params.page_token = input.page_token;
    }
    const request = {
      method: "GET" as const,
      path: "/open-apis/im/v1/chats",
      params,
    };
    // User-token HTTP does not take a CLI process slot.
    const viaHttp = this.options.userToken
      ? await this.requestViaHttp(request)
      : undefined;
    if (viaHttp === undefined && this.options.httpOnly) {
      throw new FeishuApiError("Feishu user token is unavailable");
    }
    const page = parseChatPage(
      viaHttp !== undefined ? viaHttp : await this.requestViaCli(request),
    );
    const fallback = types.length === 1 ? types[0] : undefined;
    return {
      ...page,
      items: page.items.map((chat) => ({
        ...chat,
        chat_mode: chat.chat_mode ?? fallback,
      })),
    };
  }

  async getChat(chatId: string, options?: { maxAgeMs?: number }): Promise<FeishuChat | null> {
    const id = chatId.trim();
    if (!id) {
      return null;
    }
    const maxAge = chatInfoMaxAge(options?.maxAgeMs);
    const cached = chatInfoCache.get(id);
    const now = Date.now();
    if (cached && now - cached.at < maxAge) {
      return cached.chat ? { ...cached.chat } : null;
    }
    try {
      const payload = await this.request({
        method: "GET",
        path: `/open-apis/im/v1/chats/${encodeURIComponent(id)}`,
        params: { user_id_type: "open_id" },
      });
      const chat = parseChat(singleChatPayload(payload, id))[0] ?? null;
      if (chat && !chat.name && chat.p2p_target_id) {
        await this.fillP2pNames([chat]);
      }
      chatInfoCache.set(id, { chat, at: now });
      return chat ? { ...chat } : null;
    } catch {
      chatInfoCache.set(id, { chat: null, at: now });
      return null;
    }
  }

  async listRecentChats(
    types?: FeishuChatMode[],
    options?: { names?: boolean },
  ): Promise<FeishuChat[]> {
    const page = await this.listChats({
      page_size: 50,
      types,
      names: options?.names !== false,
    });
    return page.items;
  }

  async listAllChats(
    maxPages = 10,
    types?: FeishuChatMode[],
    options?: { deadline?: number },
  ): Promise<FeishuChat[]> {
    const key = chatListCacheKey(maxPages, types);
    if (options?.deadline) {
      const cached = freshChatList(key, CHAT_LIST_TTL_MS);
      if (cached) {
        return cached;
      }
      const loaded = await this.fetchChatPages(
        maxPages,
        normalizeChatTypes(types),
        options.deadline,
      );
      // A walk cut off by the deadline is not the directory. Caching it would
      // hide every chat the timer did not reach for the whole TTL.
      if (loaded.complete) {
        chatListCache.set(key, {
          at: Date.now(),
          chats: loaded.chats,
          exhaustive: loaded.exhaustive,
        });
      }
      return loaded.chats;
    }
    return this.cachedDirectory(key, CHAT_LIST_TTL_MS, () =>
      this.fetchChatPages(maxPages, normalizeChatTypes(types)),
    );
  }

  /**
   * A directory search may use this only when the source said there were no
   * further pages. A page cap is a sync cache, not an answer that the name is absent.
   */
  peekCachedChats(maxPages: number, types?: FeishuChatMode[]): FeishuChat[] | undefined {
    const cached = chatListCache.get(chatListCacheKey(maxPages, types));
    if (!cached?.exhaustive || Date.now() - cached.at >= CHAT_LIST_TTL_MS) {
      return undefined;
    }
    return cached.chats;
  }

  private async cachedDirectory(
    key: string,
    ttlMs: number,
    load: () => Promise<{ chats: FeishuChat[]; exhaustive: boolean }>,
  ): Promise<FeishuChat[]> {
    const cached = freshChatList(key, ttlMs);
    if (cached) {
      return cached;
    }
    const pending = chatListInflight.get(key);
    if (pending) {
      return pending;
    }
    const job = load().then((loaded) => {
      chatListCache.set(key, {
        at: Date.now(),
        chats: loaded.chats,
        exhaustive: loaded.exhaustive,
      });
      return loaded.chats;
    });
    chatListInflight.set(key, job);
    try {
      return await job;
    } finally {
      if (chatListInflight.get(key) === job) {
        chatListInflight.delete(key);
      }
    }
  }

  private async cachedChatList(
    key: string,
    ttlMs: number,
    load: () => Promise<FeishuChat[]>,
  ): Promise<FeishuChat[]> {
    const cached = chatListCache.get(key);
    if (cached && Date.now() - cached.at < ttlMs) {
      return cached.chats;
    }
    const pending = chatListInflight.get(key);
    if (pending) {
      return pending;
    }
    const job = load().then((chats) => {
      chatListCache.set(key, { at: Date.now(), chats });
      return chats;
    });
    chatListInflight.set(key, job);
    try {
      return await job;
    } finally {
      if (chatListInflight.get(key) === job) {
        chatListInflight.delete(key);
      }
    }
  }

  private async fetchChatPages(
    maxPages: number,
    types: FeishuChatMode[],
    deadline?: number,
  ): Promise<{ chats: FeishuChat[]; complete: boolean; exhaustive: boolean }> {
    const chats: FeishuChat[] = [];
    let pageToken: string | undefined;
    let complete = true;
    let exhaustive = false;
    for (let page = 0; page < maxPages; page += 1) {
      const remaining = deadline ? deadline - Date.now() : 0;
      if (deadline && remaining <= 0) {
        complete = false;
        break;
      }
      try {
        const result = await withLocalDeadline(
          this.listChats({
            page_size: 100,
            page_token: pageToken,
            types,
            names: types.includes("p2p"),
          }),
          deadline ? remaining : 0,
          "catalog chat page",
        );
        chats.push(...result.items);
        if (!result.has_more || !result.page_token) {
          exhaustive = true;
          break;
        }
        pageToken = result.page_token;
      } catch (error) {
        if (chats.length > 0 || (deadline && error instanceof LarkDeadlineError)) {
          complete = false;
          break;
        }
        throw error;
      }
    }
    return { chats, complete, exhaustive };
  }

  async sendText(input: {
    chat_id: string;
    text: string;
    uuid?: string;
  }): Promise<{ message_id: string }> {
    return this.sendMessage({
      chat_id: input.chat_id,
      msg_type: "text",
      content: { text: input.text },
      uuid: input.uuid,
    });
  }

  async sendMessage(input: FeishuSendMessageInput): Promise<{ message_id: string }> {
    const payload = await this.request({
      method: "POST",
      path: "/open-apis/im/v1/messages",
      params: { receive_id_type: "chat_id" },
      data: {
        receive_id: input.chat_id,
        msg_type: input.msg_type,
        content: JSON.stringify(input.content),
        ...(input.uuid ? { uuid: input.uuid } : {}),
      },
    });
    const messageId = readMessageId(payload);
    if (!messageId) {
      throw new FeishuApiError("lark-cli send did not return message_id");
    }
    return { message_id: messageId };
  }

  async listChatMembers(chatId: string): Promise<FeishuChatMemberList> {
    const id = chatId.trim();
    if (!id) {
      return { items: [], complete: true };
    }
    const now = Date.now();
    const cached = chatMemberCache.get(id);
    if (cached && now - cached.at < CHAT_MEMBER_TTL_MS) {
      return cached.list;
    }
    const inflight = chatMemberInflight.get(id);
    if (inflight) {
      return inflight;
    }
    const job = this.fetchChatMembers(id)
      .then((list) => {
        chatMemberCache.set(id, { list, at: Date.now() });
        return list;
      })
      .finally(() => {
        if (chatMemberInflight.get(id) === job) {
          chatMemberInflight.delete(id);
        }
      });
    chatMemberInflight.set(id, job);
    return job;
  }

  private async fetchChatMembers(chatId: string): Promise<FeishuChatMemberList> {
    const items: FeishuChatMember[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 5; page += 1) {
      const payload = await this.request({
        method: "GET",
        path: `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members`,
        params: {
          member_id_type: "open_id",
          page_size: 100,
          ...(pageToken ? { page_token: pageToken } : {}),
        },
      });
      const parsed = parseChatMembers(payload);
      items.push(...parsed.items);
      if (!parsed.has_more) {
        return { items, complete: true };
      }
      if (!parsed.page_token) {
        return { items, complete: false };
      }
      pageToken = parsed.page_token;
    }
    return { items, complete: false };
  }

  async uploadImage(input: FeishuUploadFile): Promise<{ image_key: string }> {
    const payload = await this.uploadResource({
      resource: "images",
      fields: { image_type: "message" },
      file: input,
    });
    const imageKey = stringField(payload, "image_key");
    if (!imageKey) {
      throw new FeishuApiError("Feishu image upload did not return image_key");
    }
    return { image_key: imageKey };
  }

  async uploadFile(input: FeishuUploadFile): Promise<{ file_key: string }> {
    const filename = uploadFilename(input.filename, "attachment");
    const payload = await this.uploadResource({
      resource: "files",
      fields: {
        file_type: feishuFileType(input.media_type, filename),
        file_name: filename,
      },
      file: { ...input, filename },
    });
    const fileKey = stringField(payload, "file_key");
    if (!fileKey) {
      throw new FeishuApiError("Feishu file upload did not return file_key");
    }
    return { file_key: fileKey };
  }

  async downloadResource(input: FeishuDownloadResource): Promise<FeishuDownloadedFile> {
    const messageId = input.message_id.trim();
    const fileKey = input.file_key.trim();
    if (!messageId || !fileKey) {
      throw new FeishuApiError("Feishu download needs message_id and file_key");
    }
    return withCallDeadline(LARK_DOWNLOAD_DEADLINE_MS, () =>
      this.downloadResourceWithin({
        message_id: messageId,
        file_key: fileKey,
        type: input.type,
      }),
    );
  }

  private async downloadResourceWithin(
    input: FeishuDownloadResource,
  ): Promise<FeishuDownloadedFile> {
    // User-token HTTP often returns JSON instead of file bytes. A real body
    // skips the subprocess; anything else falls back to lark-cli.
    try {
      const downloaded = await this.requestViaHttpBytes({
        method: "GET",
        path: `/open-apis/im/v1/messages/${encodeURIComponent(input.message_id)}/resources/${encodeURIComponent(input.file_key)}`,
        params: { type: input.type },
        timeout_ms: budgetMs(LARK_DOWNLOAD_DEADLINE_MS),
      });
      if (downloaded && downloaded.bytes.byteLength > 0) {
        return downloaded;
      }
    } catch {
      // Fall through to the subprocess with whatever deadline remains.
    }
    return this.downloadResourceViaCli(input);
  }

  private async downloadResourceViaCli(
    input: FeishuDownloadResource,
  ): Promise<FeishuDownloadedFile> {
    const directory = await mkdtemp(join(tmpdir(), "regenic-feishu-dl-"));
    const filename = input.type === "image" ? "image.bin" : "file.bin";
    try {
      const result = await this.runCli({
        command: [
          this.command,
          "im",
          "+messages-resources-download",
          "--as",
          "user",
          "--format",
          "json",
          "--message-id",
          input.message_id,
          "--file-key",
          input.file_key,
          "--type",
          input.type,
          "--output",
          `./${filename}`,
        ],
        env: this.options.env,
        timeout_ms: this.timeoutMs,
        cwd: directory,
      });
      const payload = unwrapLarkCli(result);
      const saved =
        stringField(payload, "saved_path") ??
        stringField(payload, "output") ??
        filename;
      const bytes = await readFile(isAbsolute(saved) ? saved : join(directory, saved));
      if (bytes.byteLength === 0) {
        throw new FeishuApiError("Feishu download saved an empty file");
      }
      const savedName = basename(saved);
      return {
        bytes,
        media_type: sniffMediaType(
          bytes,
          input.type === "image" ? "image/png" : "application/octet-stream",
        ),
        filename:
          savedName === "image.bin" || savedName === "file.bin"
            ? undefined
            : savedName,
      };
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  private async fillP2pNames(chats: FeishuChat[]): Promise<void> {
    const missing = chats.filter((chat) => !chat.name && chat.p2p_target_id);
    if (missing.length === 0) {
      return;
    }
    const names = await this.resolveUserNames(
      missing.map((chat) => chat.p2p_target_id as string),
    );
    for (const chat of missing) {
      const name = chat.p2p_target_id
        ? names.get(chat.p2p_target_id)
        : undefined;
      if (name) {
        chat.name = name;
      }
    }
  }

  async resolveUserNames(ids: string[]): Promise<Map<string, string>> {
    const unique = [
      ...new Set(
        ids
          .map((id) => id.trim())
          .filter((id) => id.length > 0 && id.toLowerCase() !== "all" && id.toLowerCase() !== "@_all"),
      ),
    ];
    const names = new Map<string, string>();
    const missing: string[] = [];
    const now = Date.now();
    for (const id of unique) {
      const cached = userNameCache.get(id);
      if (cached && now - cached.at < USER_NAME_TTL_MS) {
        names.set(id, cached.name);
      } else {
        missing.push(id);
      }
    }
    for (let index = 0; index < missing.length; index += 50) {
      const batch = missing.slice(index, index + 50);
      const lookedUp = await this.lookupUserNamesCached(batch);
      for (const [id, name] of lookedUp) {
        userNameCache.set(id, { name, at: now });
        names.set(id, name);
      }
    }
    return names;
  }

  async readMessageUsers(messageId: string): Promise<unknown> {
    const id = messageId.trim();
    if (!id.startsWith("om_")) {
      return { items: [] };
    }
    // Hot path: UAT HTTP first. CLI shortcut/api only when no usable token.
    const viaHttp = await this.requestViaHttp({
      method: "GET",
      path: `/open-apis/im/v1/messages/${encodeURIComponent(id)}/read_users`,
      params: { user_id_type: "open_id", page_size: 50 },
      timeout_ms: Math.min(this.timeoutMs, 8_000),
    });
    if (viaHttp !== undefined) {
      return viaHttp;
    }
    try {
      return await this.readMessageUsersViaShortcut(id);
    } catch (error) {
      if (!isMissingLarkShortcutError(error)) {
        throw error;
      }
      return this.requestViaCli({
        method: "GET",
        path: `/open-apis/im/v1/messages/${encodeURIComponent(id)}/read_users`,
        params: { user_id_type: "open_id", page_size: 50 },
      });
    }
  }

  async readMessageStatus(messageIds: string[]): Promise<Map<string, boolean>> {
    const ids = [...new Set(messageIds.filter((id) => id.startsWith("om_")))].slice(0, 50);
    if (ids.length === 0) {
      return new Map();
    }
    const key = ids.slice().sort().join(",");
    const existing = readStatusInflight.get(key);
    if (existing) {
      return existing;
    }
    const job = this.fetchMessageStatus(ids).finally(() => {
      if (readStatusInflight.get(key) === job) {
        readStatusInflight.delete(key);
      }
    });
    readStatusInflight.set(key, job);
    return job;
  }

  private async fetchMessageStatus(
    ids: string[],
  ): Promise<Map<string, boolean>> {
    try {
      const payload = await this.request({
        method: "POST",
        path: "/open-apis/im/v1/messages/read_status",
        data: { message_ids: ids },
      });
      return parseFeishuReadStatus(payload);
    } catch {
      return new Map();
    }
  }

  async authStatus(): Promise<boolean> {
    const result = await this.runCli({
      command: [this.command, "auth", "status", "--json"],
      env: this.options.env,
      timeout_ms: Math.min(this.timeoutMs, 2_000),
    });
    return larkCliUserReady(result.stdout, result.exit_code);
  }

  private async request(input: {
    method: "GET" | "POST";
    path: string;
    params?: FeishuOpenApiParams;
    data?: Record<string, unknown>;
  }): Promise<unknown> {
    const viaHttp = await this.requestViaHttp(input);
    if (viaHttp !== undefined) {
      return viaHttp;
    }
    if (this.options.httpOnly) {
      throw new FeishuApiError("Feishu user token is unavailable");
    }
    // CLI only when there is no usable user token (or auth refresh failed).
    // Transient HTTP failures must not silently occupy the CLI process pool.
    return this.requestViaCli(input);
  }

  /** User read_users is UAT-capable over HTTP; CLI remains auth/setup fallback. */
  private async requestViaCli(input: {
    method: "GET" | "POST";
    path: string;
    params?: FeishuOpenApiParams;
    data?: Record<string, unknown>;
  }): Promise<unknown> {
    const argv = [
      this.command,
      "api",
      input.method,
      input.path,
      "--as",
      "user",
      "--format",
      "json",
    ];
    if (input.params && Object.keys(input.params).length > 0) {
      argv.push("--params", JSON.stringify(input.params));
    }
    if (input.data) {
      argv.push("--data", JSON.stringify(input.data));
    }
    const result = await this.runCli({
      command: argv,
      env: this.options.env,
      timeout_ms: this.timeoutMs,
    });
    return unwrapLarkCli(result);
  }

  private async readMessageUsersViaShortcut(messageId: string): Promise<unknown> {
    // Official user path is one page. `--page-all` defaults to --page-delay 200ms
    // and up to 10 pages; we only need items.length > 0 to paint Read.
    const result = await this.runCli({
      command: [
        this.command,
        "im",
        "+message-read-users",
        "--message-id",
        messageId,
        "--user-id-type",
        "open_id",
        "--as",
        "user",
        "--json",
      ],
      env: this.options.env,
      timeout_ms: Math.min(this.timeoutMs, 8_000),
    });
    return unwrapLarkCli(result);
  }

  private async uploadResource(input: {
    resource: "images" | "files";
    fields: Record<string, string>;
    file: FeishuUploadFile;
  }): Promise<unknown> {
    if (input.file.bytes.byteLength === 0) {
      throw new FeishuApiError("Feishu upload rejected an empty file");
    }
    const directory = await mkdtemp(join(tmpdir(), "regenic-feishu-"));
    const filename = uploadFilename(
      input.file.filename,
      input.resource === "images" ? "image.png" : "upload",
    );
    try {
      await writeFile(join(directory, filename), input.file.bytes);
      const result = await this.runCli({
        command: [
          this.command,
          "im",
          input.resource,
          "create",
          "--as",
          "user",
          "--format",
          "json",
          "--data",
          JSON.stringify(input.fields),
          "--file",
          `./${filename}`,
        ],
        env: this.options.env,
        timeout_ms: this.timeoutMs,
        cwd: directory,
      });
      return unwrapLarkCli(result);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  private async requestHttp(input: {
    method: "GET" | "POST";
    path: string;
    params?: FeishuOpenApiParams;
    data?: Record<string, unknown>;
    form?: FormData;
    token: string;
    timeout_ms?: number;
  }): Promise<unknown> {
    const brand = await this.options.userToken?.brand();
    return callFeishuOpenApi({
      method: input.method,
      path: input.path,
      params: input.params,
      data: input.data,
      form: input.form,
      token: input.token,
      base_url: feishuOpenApiBaseUrl(brand),
      fetch: this.options.fetch,
      timeout_ms: budgetMs(input.timeout_ms ?? Math.min(this.timeoutMs, 20_000)),
      signal: currentHostAbort(),
    });
  }

  private async requestHttpBytes(input: {
    method: "GET";
    path: string;
    params?: FeishuOpenApiParams;
    token: string;
    timeout_ms?: number;
  }): Promise<FeishuDownloadedFile> {
    const brand = await this.options.userToken?.brand();
    return callFeishuOpenApiBytes({
      method: input.method,
      path: input.path,
      params: input.params,
      token: input.token,
      base_url: feishuOpenApiBaseUrl(brand),
      fetch: this.options.fetch,
      timeout_ms: input.timeout_ms ?? budgetMs(Math.min(this.timeoutMs, 20_000)),
      signal: currentHostAbort(),
    });
  }

  private async requestViaHttpBytes(input: {
    method: "GET";
    path: string;
    params?: FeishuOpenApiParams;
    timeout_ms?: number;
  }): Promise<FeishuDownloadedFile | undefined> {
    const source = this.options.userToken;
    if (!source) {
      return undefined;
    }
    const token = await source.token();
    if (!token) {
      return undefined;
    }
    try {
      return await retryTransientLark(() => this.requestHttpBytes({ ...input, token }));
    } catch (error) {
      if (isFeishuTokenError(error)) {
        await source.refresh();
        const next = await source.token();
        if (next) {
          try {
            return await this.requestHttpBytes({ ...input, token: next });
          } catch {
            return undefined;
          }
        }
        return undefined;
      }
      if (isTransientLarkError(error)) {
        return undefined;
      }
      throw error;
    }
  }

  private async requestViaHttp(input: {
    method: "GET" | "POST";
    path: string;
    params?: FeishuOpenApiParams;
    data?: Record<string, unknown>;
    form?: FormData;
    timeout_ms?: number;
  }): Promise<unknown | undefined> {
    const source = this.options.userToken;
    if (!source) {
      return undefined;
    }
    const token = await source.token();
    if (!token) {
      return undefined;
    }
    try {
      return await retryTransientLark(() => this.requestHttp({ ...input, token }));
    } catch (error) {
      if (isFeishuTokenError(error)) {
        await source.refresh();
        const next = await source.token();
        if (next) {
          try {
            return await this.requestHttp({ ...input, token: next });
          } catch (retryError) {
            // Still an auth problem after refresh — allow CLI fallback.
            if (isFeishuTokenError(retryError)) {
              return undefined;
            }
            throw retryError;
          }
        }
        return undefined;
      }
      // Transient (timeout / rate limit): surface to caller. Do not spend a
      // lark-cli slot just because HTTP was briefly unhealthy.
      throw error;
    }
  }

  private async lookupUserNamesCached(ids: string[]): Promise<Map<string, string>> {
    const key = ids.slice().sort().join(",");
    const existing = userNameInflight.get(key);
    if (existing) {
      return existing;
    }
    const pending = this.lookupUserNamesFresh(ids).finally(() => {
      if (userNameInflight.get(key) === pending) {
        userNameInflight.delete(key);
      }
    });
    userNameInflight.set(key, pending);
    return pending;
  }

  /**
   * Prefer the names already on the message list. Contact batch is only for
   * ids still missing, and CLI only when there is no user token.
   */
  private async lookupUserNamesFresh(ids: string[]): Promise<Map<string, string>> {
    if (ids.length === 0) {
      return new Map();
    }
    const viaHttp = await this.lookupUserNamesViaOpenApi(ids);
    if (!viaHttp) {
      return this.lookupUserNamesViaCli(ids);
    }
    return viaHttp;
  }

  private async lookupUserNamesViaOpenApi(
    ids: string[],
  ): Promise<Map<string, string> | undefined> {
    try {
      const payload = await this.requestViaHttp({
        method: "GET",
        path: "/open-apis/contact/v3/users/batch",
        params: {
          user_id_type: "open_id",
          user_ids: ids,
        },
        timeout_ms: 3_000,
      });
      if (payload === undefined) {
        return undefined;
      }
      return parseUserNamePage(payload);
    } catch {
      return undefined;
    }
  }

  private async lookupUserNamesViaCli(ids: string[]): Promise<Map<string, string>> {
    if (ids.length === 0) {
      return new Map();
    }
    try {
      const result = await runInLarkSlot("live", () =>
        this.runCli({
          command: [
            this.command,
            "contact",
            "+search-user",
            "--as",
            "user",
            "--user-ids",
            ids.join(","),
            "--format",
            "json",
          ],
          env: this.options.env,
          timeout_ms: 8_000,
        }),
      );
      return parseUserNamePage(unwrapLarkCli(result));
    } catch {
      return new Map();
    }
  }
}

function isRejectedSenderNameParam(error: unknown): boolean {
  if (!(error instanceof FeishuApiError)) {
    return false;
  }
  if (
    error.code === "400" ||
    error.code === "230001" ||
    error.code === "99992402"
  ) {
    return true;
  }
  return /with_sender_name|field validation|invalid (request )?param/i.test(
    error.message,
  );
}

export function resolveLarkCommand(configured?: string): string {
  const command = configured?.trim() || "lark-cli";
  if (isAbsolute(command) && !existsSync(command)) {
    return "lark-cli";
  }
  return command;
}

const LARK_CLI_SIGN_IN_MESSAGE =
  "Feishu is not signed in. Run: lark-cli auth login --recommend";

export function unwrapLarkCli(result: FeishuSpawnResult): unknown {
  const stdout = result.stdout.trim();
  let parsed: unknown;
  if (stdout.length > 0) {
    try {
      parsed = JSON.parse(stdout);
    } catch {
      throw new FeishuApiError(
        result.stderr.trim() || "lark-cli returned invalid JSON",
      );
    }
  } else {
    parsed = parseCliJson(result.stderr);
  }
  if (isObject(parsed) && parsed.ok === false) {
    throw larkCliNotOk(parsed, result);
  }
  if (result.exit_code !== 0) {
    throw new FeishuApiError(
      result.stderr.trim() || `lark-cli exited with code ${result.exit_code}`,
    );
  }
  if (isObject(parsed) && typeof parsed.code === "number" && parsed.code !== 0) {
    throw new FeishuApiError(
      stringValue(parsed.msg) ?? `Feishu API error ${parsed.code}`,
      String(parsed.code),
    );
  }
  if (isObject(parsed) && "data" in parsed) {
    return parsed.data;
  }
  return parsed;
}

function parseCliJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) {
    return undefined;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

function larkCliNotOk(
  parsed: Record<string, unknown>,
  result: FeishuSpawnResult,
): FeishuApiError {
  const error = isObject(parsed.error) ? parsed.error : undefined;
  const subtype = stringValue(error?.subtype);
  const code =
    subtype ??
    (typeof error?.code === "number" ? String(error.code) : undefined);
  if (subtype === "token_missing") {
    return new FeishuApiError(LARK_CLI_SIGN_IN_MESSAGE, "token_missing");
  }
  return new FeishuApiError(
    stringValue(error?.message) ??
      (result.stderr.trim() || "lark-cli request failed"),
    code,
  );
}

function larkCliUserIdentityReady(user: Record<string, unknown>): boolean {
  if (typeof user.available === "boolean") {
    return user.available;
  }
  if (typeof user.status === "string") {
    return larkCliIdentityStatusUsable(user.status);
  }
  return true;
}

/** Usable when the CLI still has a user identity, including one it will refresh. */
function larkCliIdentityStatusUsable(status: string): boolean {
  const normalized = status.trim().toLowerCase().replace(/[_-]+/g, " ");
  return normalized === "ready" || normalized.startsWith("needs refresh");
}

export function parseChatPage(value: unknown): FeishuChatPage {
  const root = isObject(value) && isObject(value.data) ? value.data : value;
  if (!isObject(root)) {
    throw new FeishuApiError("Feishu chat list response is invalid");
  }
  const raw = Array.isArray(root.items)
    ? root.items
    : Array.isArray(root.chats)
      ? root.chats
      : [];
  return {
    items: raw.flatMap((item) => parseChat(item)),
    has_more: root.has_more === true,
    page_token: stringValue(root.page_token),
  };
}

/** GET /chats/:id returns the chat fields and omits chat_id. */
function singleChatPayload(value: unknown, chatId: string): unknown {
  const root = isObject(value) && isObject(value.data) ? value.data : value;
  if (!isObject(root) || typeof root.chat_id === "string") {
    return root;
  }
  return { ...root, chat_id: chatId };
}

function parseChat(value: unknown): FeishuChat[] {
  if (!isObject(value)) {
    return [];
  }
  const meta = isObject(value.meta_data) ? value.meta_data : undefined;
  const chatId =
    stringValue(value.chat_id) ??
    stringValue(meta?.chat_id) ??
    ocId(value.id);
  if (!chatId) {
    return [];
  }
  const status = stringValue(value.chat_status) ?? stringValue(meta?.chat_status);
  if (status && status !== "normal") {
    return [];
  }
  const chatMode = stringValue(value.chat_mode) ?? stringValue(meta?.chat_mode);
  const p2pTargetId =
    stringValue(value.p2p_target_id) ?? stringValue(meta?.p2p_target_id);
  const description = (
    stringValue(value.description) ?? stringValue(meta?.description)
  )?.trim();
  const chatTag = (stringValue(value.chat_tag) ?? stringValue(meta?.chat_tag))?.trim();
  const userCount = memberCount(value.user_count ?? meta?.user_count);
  const external =
    typeof value.external === "boolean"
      ? value.external
      : typeof meta?.external === "boolean"
        ? meta.external
        : undefined;
  return [
    {
      chat_id: chatId,
      name:
        stringValue(value.name) ??
        localizedName(value.localized_name) ??
        stringValue(meta?.name) ??
        localizedName(meta?.localized_name) ??
        localizedName(meta?.i18n_names) ??
        stringValue(value.display_info),
      chat_mode:
        chatMode === "p2p"
          ? "p2p"
          : chatMode === "group" ||
              chatMode === "DEFAULT" ||
              chatMode === "default"
            ? "group"
            : undefined,
      ...(p2pTargetId ? { p2p_target_id: p2pTargetId } : {}),
      ...(chatMode === "topic" ? { conversation_mode: "topic" as const } : {}),
      ...(description ? { description } : {}),
      ...(external !== undefined ? { external } : {}),
      ...(chatTag ? { chat_tag: chatTag } : {}),
      ...(userCount ? { user_count: userCount } : {}),
    },
  ];
}

function ocId(value: unknown): string | undefined {
  const id = stringValue(value);
  return id?.startsWith("oc_") ? id : undefined;
}

const MEMBER_COUNT = /^(?:0|[1-9]\d*)$/;

function memberCount(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
    return MEMBER_COUNT.test(String(value)) ? String(value) : undefined;
  }
  const text = stringValue(value)?.trim();
  return text && MEMBER_COUNT.test(text) ? text : undefined;
}

function chatInfoMaxAge(requested: number | undefined): number {
  if (requested === undefined || !Number.isFinite(requested) || requested <= 0) {
    return CHAT_INFO_TTL_MS;
  }
  return Math.min(CHAT_INFO_TTL_MS, requested);
}

const USER_NAME_TTL_MS = 10 * 60 * 1000;
const CHAT_INFO_TTL_MS = 10 * 60 * 1000;
const CHAT_LIST_TTL_MS = 5 * 60_000;
const CHAT_PAGE_TTL_MS = 2 * 60_000;
const CHAT_PAGE_TAIL_TTL_MS = 60_000;
const CHAT_MEMBER_TTL_MS = 2 * 60_000;
const userNameCache = new Map<string, { name: string; at: number }>();
const chatMemberCache = new Map<string, { list: FeishuChatMemberList; at: number }>();
const chatMemberInflight = new Map<string, Promise<FeishuChatMemberList>>();
const userNameInflight = new Map<string, Promise<Map<string, string>>>();
const chatInfoCache = new Map<string, { chat: FeishuChat | null; at: number }>();
const chatListCache = new Map<string, { at: number; chats: FeishuChat[]; exhaustive?: boolean }>();
const chatListInflight = new Map<string, Promise<FeishuChat[]>>();
const chatPageCache = new Map<string, { at: number; page: FeishuChatPage }>();
const chatPageInflight = new Map<string, Promise<FeishuChatPage>>();
const chatSearchCache = new Map<string, { at: number; page: FeishuChatPage }>();
const chatSearchInflight = new Map<string, Promise<FeishuChatPage>>();
const p2pSearchCache = new Map<string, { at: number; chats: FeishuChat[] }>();
const p2pSearchInflight = new Map<string, Promise<FeishuChat[]>>();
const CHAT_SEARCH_TTL_MS = 60_000;

export function resetFeishuUserNameCache(): void {
  userNameCache.clear();
  userNameInflight.clear();
}

export function resetFeishuChatMemberCache(): void {
  chatMemberCache.clear();
  chatMemberInflight.clear();
}

export function resetFeishuChatInfoCache(): void {
  chatInfoCache.clear();
}

export function resetFeishuChatListCache(): void {
  chatListCache.clear();
  chatListInflight.clear();
  chatPageCache.clear();
  chatPageInflight.clear();
  chatSearchCache.clear();
  chatSearchInflight.clear();
  p2pSearchCache.clear();
  p2pSearchInflight.clear();
}

function cloneChatPage(page: FeishuChatPage): FeishuChatPage {
  return {
    items: page.items.map((chat) => ({ ...chat })),
    has_more: page.has_more,
    page_token: page.page_token,
  };
}

export function parseP2pSearchChats(value: unknown): FeishuChat[] {
  const root = isObject(value) && isObject(value.data) ? value.data : value;
  const raw = isObject(root)
    ? Array.isArray(root.items)
      ? root.items
      : Array.isArray(root.users)
        ? root.users
        : []
    : [];
  const chats: FeishuChat[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isObject(item)) {
      continue;
    }
    const meta = isObject(item.meta_data) ? item.meta_data : item;
    const chatId =
      stringValue(meta.chat_id) ??
      stringValue(item.p2p_chat_id) ??
      stringValue(item.chat_id);
    if (!chatId || seen.has(chatId)) {
      continue;
    }
    seen.add(chatId);
    chats.push({
      chat_id: chatId,
      name:
        localizedName(meta.i18n_names) ??
        localizedName(item.localized_name) ??
        stringValue(item.name) ??
        stringValue(item.display_info),
      chat_mode: "p2p",
      p2p_target_id:
        stringValue(item.id) ?? stringValue(item.open_id) ?? stringValue(meta.id),
    });
  }
  return chats;
}

export function parseUserNamePage(value: unknown): Map<string, string> {
  const root = isObject(value) && isObject(value.data) ? value.data : value;
  const names = new Map<string, string>();
  if (!isObject(root)) {
    return names;
  }
  const raw = Array.isArray(root.users)
    ? root.users
    : Array.isArray(root.items)
      ? root.items
      : [];
  for (const item of raw) {
    if (!isObject(item)) {
      continue;
    }
    const id =
      stringValue(item.open_id) ??
      stringValue(item.user_id) ??
      stringValue(item.id);
    const name =
      stringValue(item.name) ??
      stringValue(item.user_name) ??
      stringValue(item.nickname) ??
      stringValue(item.en_name) ??
      localizedName(item.localized_name);
    if (id && name) {
      names.set(id, name);
    }
  }
  return names;
}

function localizedName(value: unknown): string | undefined {
  if (typeof value === "string") {
    return stringValue(value);
  }
  if (!isObject(value)) {
    return undefined;
  }
  return (
    stringValue(value.zh_cn) ??
    stringValue(value.en_us) ??
    stringValue(value.name)
  );
}

function senderName(sender: Record<string, unknown>): string | undefined {
  return (
    stringValue(sender.name) ??
    stringValue(sender.sender_name) ??
    localizedName(sender.localized_name)
  );
}

export function feishuChatOptionLabel(chat: FeishuChat): string {
  const kind = chat.chat_mode === "p2p" ? "Direct" : "Group";
  return chat.name ? `${kind} · ${chat.name}` : `${kind} · ${chat.chat_id}`;
}

function chatListCacheKey(maxPages: number, types?: FeishuChatMode[]): string {
  return `all:${normalizeChatTypes(types).join(",")}:p${maxPages}`;
}

function freshChatList(key: string, ttlMs: number): FeishuChat[] | undefined {
  const cached = chatListCache.get(key);
  if (!cached || Date.now() - cached.at >= ttlMs) {
    return undefined;
  }
  return cached.chats;
}

function normalizeChatTypes(types?: FeishuChatMode[]): FeishuChatMode[] {
  const selected = new Set(
    (types ?? []).filter((type) => type === "group" || type === "p2p"),
  );
  if (selected.size === 0) {
    return ["group", "p2p"];
  }
  return (["group", "p2p"] as const).filter((type) => selected.has(type));
}

export function parseChatMembers(value: unknown): {
  items: FeishuChatMember[];
  has_more: boolean;
  page_token?: string;
} {
  const root = isObject(value) && isObject(value.data) ? value.data : value;
  if (!isObject(root)) {
    throw new FeishuApiError("Feishu chat members response is invalid");
  }
  const items = Array.isArray(root.items)
    ? root.items.flatMap((item) => parseChatMember(item))
    : [];
  return {
    items,
    has_more: root.has_more === true,
    page_token: stringValue(root.page_token),
  };
}

function parseChatMember(value: unknown): FeishuChatMember[] {
  if (!isObject(value)) {
    return [];
  }
  const id =
    stringValue(value.member_id) ??
    stringValue(value.open_id) ??
    stringValue(value.user_id);
  const name = stringValue(value.name);
  if (!id || !name) {
    return [];
  }
  return [{ id, name }];
}

export function parseHistoryPage(value: unknown): FeishuHistoryPage {
  const root = isObject(value) && isObject(value.data) ? value.data : value;
  if (!isObject(root)) {
    throw new FeishuApiError("Feishu history response is invalid");
  }
  const items = Array.isArray(root.items)
    ? root.items.flatMap((item) => parseHistoryItem(item))
    : [];
  return {
    items,
    has_more: root.has_more === true,
    page_token: stringValue(root.page_token),
  };
}

export function larkCliUserReady(stdout: string, exitCode: number): boolean {
  if (exitCode !== 0) {
    return false;
  }
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    return false;
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!isObject(parsed) || parsed.ok === false) {
      return false;
    }
    if (isObject(parsed.identities) && isObject(parsed.identities.user)) {
      return larkCliUserIdentityReady(parsed.identities.user);
    }
    if (parsed.identity === "user") {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function parseHistoryItem(value: unknown): FeishuHistoryItem[] {
  if (!isObject(value) || typeof value.message_id !== "string") {
    return [];
  }
  return [
    {
      message_id: value.message_id,
      msg_type: stringValue(value.msg_type) ?? "",
      create_time: stringValue(value.create_time),
      deleted: value.deleted === true,
      chat_id: stringValue(value.chat_id),
      root_id: stringValue(value.root_id),
      parent_id: stringValue(value.parent_id),
      sender: isObject(value.sender)
        ? {
            id: stringValue(value.sender.id),
            sender_type: stringValue(value.sender.sender_type),
            name: senderName(value.sender),
          }
        : undefined,
      body: isObject(value.body)
        ? { content: stringValue(value.body.content) }
        : undefined,
      mentions: parseMentions(value.mentions),
    },
  ];
}

function parseMentions(value: unknown): FeishuMention[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const mentions = value.flatMap((item) => {
    if (!isObject(item)) {
      return [];
    }
    const mention: FeishuMention = {
      key: stringValue(item.key),
      id: stringValue(item.id),
      name: stringValue(item.name),
    };
    if (!mention.key && !mention.id && !mention.name) {
      return [];
    }
    return [mention];
  });
  return mentions.length > 0 ? mentions : undefined;
}

function readMessageId(value: unknown): string | undefined {
  return stringField(value, "message_id");
}

function stringField(value: unknown, name: string): string | undefined {
  if (isObject(value) && typeof value[name] === "string") {
    return stringValue(value[name]);
  }
  if (isObject(value) && isObject(value.data) && typeof value.data[name] === "string") {
    return stringValue(value.data[name]);
  }
  return undefined;
}

export function feishuFileType(mediaType: string, filename: string): string {
  const type = mediaType.trim().toLowerCase();
  const name = filename.trim().toLowerCase();
  if (type === "application/pdf" || name.endsWith(".pdf")) {
    return "pdf";
  }
  return "stream";
}

export function uploadFilename(name: string, fallback: string): string {
  const base = name.replace(/[/\\]/g, "").replace(/^\.+/g, "").trim();
  const cleaned = (base.length > 0 ? base : fallback).slice(0, 120);
  return cleaned.length > 0 ? cleaned : fallback;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

export async function spawnLarkProcess(input: {
  command: string[];
  env?: NodeJS.ProcessEnv;
  timeout_ms: number;
  cwd?: string;
}): Promise<FeishuSpawnResult> {
  const [bin, ...args] = input.command;
  if (!bin) {
    throw new FeishuApiError("lark-cli command is missing");
  }
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      env: { ...process.env, ...input.env },
      cwd: input.cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr.push(chunk);
    });
    let settled = false;
    const hostAbort = currentHostAbort();
    const finish = (settle: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      hostAbort?.removeEventListener("abort", onHostAbort);
      settle();
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(() => {
        reject(new FeishuApiError(`lark-cli timed out after ${input.timeout_ms}ms`));
      });
    }, input.timeout_ms);
    const onHostAbort = () => {
      child.kill("SIGKILL");
      finish(() => {
        reject(new FeishuApiError("lark-cli aborted"));
      });
    };
    if (hostAbort?.aborted) {
      onHostAbort();
      return;
    }
    hostAbort?.addEventListener("abort", onHostAbort, { once: true });
    child.on("error", (error) => {
      finish(() => {
        reject(
          new FeishuApiError(
            `Unable to start lark-cli (is it on PATH?): ${error.message}`,
          ),
        );
      });
    });
    child.on("close", (code) => {
      finish(() => {
        resolve({
          stdout: Buffer.concat(stdout).toString("utf8"),
          stderr: Buffer.concat(stderr).toString("utf8"),
          exit_code: code ?? 1,
        });
      });
    });
  });
}
