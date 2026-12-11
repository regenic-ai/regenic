#!/usr/bin/env node
/**
 * Exploratory catalog benchmark. Not part of CI.
 *
 * Reconstructs the pre-#477/#478 picker (CLI probe + up to 40 GET /chats
 * pages, name search by walking that list) and times it against the current
 * path (keychain UAT, one list page, native group/p2p search).
 *
 * Synthetic delays are the 2026-12-10 signed-in UAT samples: list ~0.8s,
 * group search ~1.1s, contact search ~1.3s, auth status ~0.4s.
 *
 *   pnpm --filter @regenicapi/feishu-connector bench:catalog
 *   pnpm --filter @regenicapi/feishu-connector bench:catalog -- --live --query 群
 */

const { performance } = require("node:perf_hooks");
const { writeFile } = require("node:fs/promises");
const { resolve } = require("node:path");
const { DEFAULT_CATALOG_OPTIONS_TIMEOUT_MS } = require("@regenic/connector-contract");
const {
  CATALOG_CHAT_PAGES,
  FeishuApiError,
  LarkCliClient,
  createLarkUserTokenSource,
  listFeishuCatalogChatPage,
  listFeishuCatalogChats,
  probeLarkCli,
  resetFeishuChatListCache,
  resetLarkCliProbeCache,
  resetLarkUserTokenCache,
  spawnLarkProcess,
} = require("../dist");

const KERNEL_MS = DEFAULT_CATALOG_OPTIONS_TIMEOUT_MS;
const CENSUS_BUDGET_MS = KERNEL_MS - 1_500;
const LIST_MS = 800;
const GROUP_SEARCH_MS = 1_100;
const P2P_SEARCH_MS = 1_300;
const AUTH_MS = 400;
const PAGE_SIZE = 50;
const CENSUS_PAGE_SIZE = 100;
const DIRECTORY_SIZE = 2_000;
const LATE_HIT_INDEX = 1_100;
const GROUP_HIT = "合伙";
const P2P_HIT = "Ada";
const MISS_QUERY = "不存在的会话名xyz";

const argv = argumentsFor(process.argv.slice(2));
const live = Boolean(argv.live);
const query = typeof argv.query === "string" && argv.query.trim() ? argv.query.trim() : "群";

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function main() {
  const report = live ? await runLive() : await runSynthetic();
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (argv.output) {
    await writeFile(resolve(String(argv.output)), text);
  }
  process.stdout.write(formatReport(report));
  if (argv.json) {
    process.stdout.write(text);
  }
  if (!report.pass) {
    process.exitCode = 1;
  }
}

async function runSynthetic() {
  const world = createWorld();
  const rows = [];
  for (const scenario of syntheticScenarios()) {
    rows.push(await measureScenario(world, scenario, "baseline", baselineFor(scenario)));
    rows.push(await measureScenario(world, scenario, "current", currentFor(scenario)));
  }
  return finishReport({
    mode: "synthetic",
    assumption:
      "Delays from 2026-12-10 UAT: GET /chats ~800ms, chats/search ~1100ms, users/search ~1300ms, auth status ~400ms. Directory is 2000 chats; 合伙 sits at index 1100.",
    query: GROUP_HIT,
    rows,
  });
}

async function runLive() {
  resetAll();
  const source = createLarkUserTokenSource({ spawn: spawnLarkProcess });
  const identity = await source.identity();
  const token = identity ? await source.token() : undefined;
  if (!identity || !token) {
    return {
      schema_version: "1.0",
      benchmark: "feishu-catalog-picker",
      mode: "live",
      kernel_ms: KERNEL_MS,
      assumption: "Live run skipped: no lark-cli identity or keychain user token.",
      query,
      rows: [],
      checks: [],
      pass: false,
    };
  }
  const rows = [];
  const liveWorld = createLiveWorld(source);
  for (const scenario of liveScenarios()) {
    rows.push(await measureScenario(liveWorld, scenario, "current", currentFor(scenario)));
  }
  rows.push(
    await measureScenario(liveWorld, {
      id: "baseline_probe_plus_first_page",
      title: "Old open: probe + first GET /chats page",
    }, "baseline", {
      async run(ctx) {
        const probe = await probeLarkCli({ spawn: ctx.spawn });
        const page = await ctx.client.listChats({ page_size: PAGE_SIZE });
        return {
          chats: page.items,
          next_cursor: page.page_token,
          probe,
        };
      },
    }),
  );
  return finishReport({
    mode: "live",
    assumption:
      "Signed-in keychain UAT. Does not walk 40 pages. Baseline is probe + one list page only.",
    query,
    rows,
  });
}

function syntheticScenarios() {
  return [
    { id: "unsigned", title: "Not signed in" },
    { id: "cold_browse", title: "Open 自选 (cold first page)" },
    { id: "warm_browse", title: "Open 自选 again (TTL cache)" },
    { id: "load_more", title: "Load more" },
    { id: "search_late_hit", title: `Search "${GROUP_HIT}" (list index ${LATE_HIT_INDEX})` },
    { id: "search_p2p", title: `Search p2p "${P2P_HIT}" (not on early list pages)` },
    { id: "search_miss", title: "Search a name that is not in the directory" },
    { id: "get_first_page", title: "GET catalog options (compat)" },
  ];
}

function liveScenarios() {
  return [
    { id: "cold_browse", title: "Open 自选 (cold first page)" },
    { id: "warm_browse", title: "Open 自选 again (TTL cache)" },
    { id: "load_more", title: "Load more" },
    { id: "search_late_hit", title: `Search "${query}"` },
  ];
}

function currentFor(scenario) {
  const picker = (ctx, extra = {}) =>
    listFeishuCatalogChatPage({
      limit: PAGE_SIZE,
      userToken: ctx.userToken,
      spawn: ctx.spawn,
      fetch: ctx.fetch,
      strict: true,
      ...extra,
    });
  return {
    async setup(ctx) {
      if (scenario.id === "warm_browse") {
        await picker(ctx);
      }
      if (scenario.id === "load_more") {
        ctx.first = await picker(ctx);
      }
    },
    async run(ctx) {
      if (scenario.id === "unsigned") {
        try {
          await listFeishuCatalogChatPage({
            strict: true,
            userToken: missingToken(),
            spawn: ctx.spawn,
            fetch: ctx.fetch,
          });
          return { chats: [], error: "expected missing_credentials" };
        } catch (error) {
          return { chats: [], error: error.code ?? error.message };
        }
      }
      if (scenario.id === "load_more") {
        return picker(ctx, { cursor: ctx.first?.next_cursor });
      }
      if (scenario.id === "get_first_page") {
        const chats = await listFeishuCatalogChats({
          userToken: ctx.userToken,
          spawn: ctx.spawn,
          fetch: ctx.fetch,
          strict: true,
        });
        return { chats };
      }
      return picker(ctx, { query: queryFor(scenario) });
    },
  };
}

function baselineFor(scenario) {
  return {
    async setup(ctx) {
      if (scenario.id === "unsigned") {
        return;
      }
      if (scenario.id === "warm_browse") {
        await probeLarkCli({ spawn: ctx.spawn, now: Date.now });
        await censusWalk(ctx, Date.now() + CENSUS_BUDGET_MS);
      }
      if (scenario.id === "load_more") {
        await probeLarkCli({ spawn: ctx.spawn, now: Date.now });
        ctx.first = await uncachedListPage(ctx, { page_size: PAGE_SIZE });
      }
    },
    async run(ctx) {
      if (scenario.id === "unsigned") {
        const probe = await probeLarkCli({
          spawn: async (input) => {
            ctx.events.push({ kind: "cli", command: input.command.join(" ") });
            await delay(AUTH_MS);
            throw new FeishuApiError(
              "Unable to start lark-cli (is it on PATH?): spawn ENOENT",
            );
          },
          now: Date.now,
        });
        return { chats: [], probe };
      }
      const probe = await probeLarkCli({ spawn: ctx.spawn, now: Date.now });
      if (scenario.id === "load_more") {
        const page = await uncachedListPage(ctx, {
          page_size: PAGE_SIZE,
          page_token: ctx.first?.page_token,
        });
        return { chats: page.items, next_cursor: page.page_token, probe };
      }
      if (
        scenario.id === "search_late_hit" ||
        scenario.id === "search_p2p" ||
        scenario.id === "search_miss"
      ) {
        return scanList(ctx, queryFor(scenario) ?? MISS_QUERY, Date.now() + CENSUS_BUDGET_MS, probe);
      }
      const listed = await censusWalk(ctx, Date.now() + CENSUS_BUDGET_MS);
      return { chats: listed, probe };
    },
  };
}

function queryFor(scenario) {
  if (scenario.id === "search_late_hit") {
    return live ? query : GROUP_HIT;
  }
  if (scenario.id === "search_p2p") {
    return P2P_HIT;
  }
  if (scenario.id === "search_miss") {
    return MISS_QUERY;
  }
  return undefined;
}

async function uncachedListPage(ctx, input) {
  const url = new URL("https://open.feishu.cn/open-apis/im/v1/chats");
  url.searchParams.set("page_size", String(input.page_size));
  url.searchParams.set("sort_type", "ByActiveTimeDesc");
  url.searchParams.set("types", "group,p2p");
  if (input.page_token) {
    url.searchParams.set("page_token", input.page_token);
  }
  const response = await ctx.fetch(url, { method: "GET" });
  const payload = JSON.parse(await response.text());
  const data = payload.data ?? payload;
  return {
    items: Array.isArray(data.items) ? data.items : [],
    has_more: data.has_more === true,
    page_token: data.page_token,
  };
}

async function censusWalk(ctx, deadline) {
  const chats = [];
  let token;
  for (let page = 0; page < CATALOG_CHAT_PAGES; page += 1) {
    if (Date.now() >= deadline) {
      break;
    }
    const listed = await uncachedListPage(ctx, {
      page_size: CENSUS_PAGE_SIZE,
      page_token: token,
    });
    chats.push(...listed.items);
    if (!listed.has_more || !listed.page_token) {
      break;
    }
    token = listed.page_token;
  }
  return chats;
}

async function scanList(ctx, wanted, deadline, probe) {
  const needle = wanted.toLowerCase();
  const matches = [];
  let token;
  for (let page = 0; page < CATALOG_CHAT_PAGES; page += 1) {
    if (page > 0 && Date.now() >= deadline) {
      break;
    }
    const listed = await uncachedListPage(ctx, {
      page_size: CENSUS_PAGE_SIZE,
      page_token: token,
    });
    for (const chat of listed.items) {
      if (
        chat.chat_id.toLowerCase().includes(needle) ||
        (chat.name ?? "").toLowerCase().includes(needle)
      ) {
        matches.push(chat);
      }
    }
    if (matches.length > 0) {
      return { chats: matches, next_cursor: listed.page_token, probe };
    }
    if (!listed.has_more || !listed.page_token) {
      return { chats: matches, probe };
    }
    token = listed.page_token;
  }
  return { chats: matches, probe };
}

async function measureScenario(world, scenario, strategy, fns) {
  resetAll();
  const events = [];
  const ctx = world.context(events);
  if (fns.setup) {
    await fns.setup(ctx);
    events.length = 0;
  }
  const started = performance.now();
  let result;
  let error;
  try {
    result = await fns.run(ctx);
  } catch (caught) {
    error = caught.code ?? caught.message;
    result = { chats: [] };
  }
  const elapsed_ms = Math.round(performance.now() - started);
  const chats = result?.chats ?? result?.items ?? [];
  const http = events.filter((event) => event.kind === "http");
  const cli = events.filter((event) => event.kind === "cli");
  return {
    scenario: scenario.id,
    title: scenario.title,
    strategy,
    elapsed_ms,
    under_8s: elapsed_ms < KERNEL_MS,
    result_count: chats.length,
    next_cursor: Boolean(result?.next_cursor ?? result?.page_token),
    error: error ?? result?.error,
    http_calls: http.length,
    http_paths: countBy(http.map((event) => event.path)),
    cli_calls: cli.length,
    cli_auth: cli.filter((event) => /\bauth\b/.test(event.command)).length,
  };
}

function finishReport({ mode, assumption, query: usedQuery, rows }) {
  const current = rows.filter((row) => row.strategy === "current");
  const checks = [
    check(
      "current_unsigned_no_cli",
      "Unsigned current path does not spawn CLI",
      !current.some((row) => row.scenario === "unsigned" && row.cli_calls > 0),
    ),
    check(
      "current_browse_under_8s",
      "Current cold browse finishes inside the 8s kernel budget",
      current.some((row) => row.scenario === "cold_browse" && row.under_8s && row.result_count > 0),
    ),
    check(
      "current_warm_no_http",
      "Current warm browse does not hit Feishu",
      current.some((row) => row.scenario === "warm_browse" && row.http_calls === 0),
    ),
    check(
      "current_search_under_8s",
      "Current name search finishes inside the 8s kernel budget",
      current.some((row) => row.scenario === "search_late_hit" && row.under_8s),
    ),
    check(
      "current_hot_path_no_auth_status",
      "Current signed-in scenarios do not call auth status",
      current
        .filter((row) => row.scenario !== "unsigned")
        .every((row) => row.cli_auth === 0),
    ),
  ];
  if (mode === "synthetic") {
    const baselineHit = rows.find(
      (row) => row.strategy === "baseline" && row.scenario === "search_late_hit",
    );
    const currentHit = rows.find(
      (row) => row.strategy === "current" && row.scenario === "search_late_hit",
    );
    const currentP2p = rows.find(
      (row) => row.strategy === "current" && row.scenario === "search_p2p",
    );
    checks.push(
      check(
        "baseline_late_search_over_budget_or_empty",
        "Old list-scan either misses the late name or overruns 8s",
        Boolean(baselineHit && (!baselineHit.under_8s || baselineHit.result_count === 0)),
      ),
      check(
        "current_late_search_hits",
        "Current native search returns the late group",
        Boolean(currentHit && currentHit.result_count > 0),
      ),
      check(
        "current_p2p_search_hits",
        "Current contact search returns a p2p chat that the list walk never reached",
        Boolean(currentP2p && currentP2p.result_count > 0 && currentP2p.under_8s),
      ),
    );
  }
  return {
    schema_version: "1.0",
    benchmark: "feishu-catalog-picker",
    mode,
    kernel_ms: KERNEL_MS,
    assumption,
    query: usedQuery,
    rows,
    checks,
    pass: checks.every((item) => item.ok),
  };
}

function check(id, title, ok) {
  return { id, title, ok: Boolean(ok) };
}

function createWorld() {
  const chats = Array.from({ length: DIRECTORY_SIZE }, (_, index) => {
    if (index === LATE_HIT_INDEX) {
      return {
        chat_id: "oc_partnership",
        name: GROUP_HIT,
        chat_mode: "group",
        chat_status: "normal",
      };
    }
    const p2p = index >= DIRECTORY_SIZE - 30;
    return {
      chat_id: p2p ? `oc_p2p_${index}` : `oc_g_${index}`,
      name: p2p ? `人${index}` : `群${index}`,
      chat_mode: p2p ? "p2p" : "group",
      chat_status: "normal",
    };
  });
  return {
    context(events) {
      const fetch = async (url, init) => {
        const parsed = new URL(url);
        const path = parsed.pathname;
        events.push({ kind: "http", method: init?.method ?? "GET", path });
        let body;
        if (path.includes("/im/v1/chats") && !path.includes("/search")) {
          await delay(LIST_MS);
          body = listEnvelope(chats, parsed.searchParams);
        } else if (path.endsWith("/im/v2/chats/search")) {
          await delay(GROUP_SEARCH_MS);
          const wanted = JSON.parse(init.body ?? "{}").query ?? "";
          body = searchEnvelope(
            chats.filter(
              (chat) =>
                chat.chat_mode === "group" &&
                (chat.name.includes(wanted) || chat.chat_id.includes(wanted)),
            ),
            { has_more: false },
          );
        } else if (path.endsWith("/contact/v3/users/search")) {
          await delay(P2P_SEARCH_MS);
          const wanted = JSON.parse(init.body ?? "{}").query ?? "";
          body = {
            code: 0,
            data: {
              items:
                wanted === P2P_HIT
                  ? [
                      {
                        id: "ou_ada",
                        name: P2P_HIT,
                        meta_data: { chat_id: "oc_ada" },
                      },
                    ]
                  : [],
            },
          };
        } else {
          throw new Error(`unexpected ${path}`);
        }
        return jsonOk(body);
      };
      const spawn = async (input) => {
        events.push({ kind: "cli", command: input.command.join(" ") });
        if (input.command.includes("auth")) {
          await delay(AUTH_MS);
          return {
            stdout: JSON.stringify({ ok: true, identity: "user" }),
            stderr: "",
            exit_code: 0,
          };
        }
        throw new Error(`unexpected CLI ${input.command.join(" ")}`);
      };
      const userToken = signedInToken();
      return {
        events,
        fetch,
        spawn,
        userToken,
        client: new LarkCliClient({
          userToken,
          fetch,
          spawn,
          timeout_ms: 60_000,
        }),
      };
    },
  };
}

function createLiveWorld(userToken) {
  return {
    context(events) {
      const fetch = async (url, init) => {
        const parsed = new URL(url);
        events.push({
          kind: "http",
          method: init?.method ?? "GET",
          path: parsed.pathname,
        });
        return globalThis.fetch(url, init);
      };
      const spawn = async (input) => {
        events.push({ kind: "cli", command: input.command.join(" ") });
        return spawnLarkProcess(input);
      };
      return {
        events,
        fetch,
        spawn,
        userToken,
        client: new LarkCliClient({
          userToken,
          fetch,
          spawn,
          timeout_ms: 30_000,
          httpOnly: true,
        }),
      };
    },
  };
}

function listEnvelope(chats, params) {
  const pageSize = Math.min(100, Math.max(1, Number(params.get("page_size") ?? PAGE_SIZE)));
  const offset = Number(params.get("page_token") ?? 0);
  const start = Number.isInteger(offset) && offset >= 0 ? offset : 0;
  const items = chats.slice(start, start + pageSize);
  const next = start + pageSize;
  return {
    code: 0,
    data: {
      items,
      has_more: next < chats.length,
      page_token: next < chats.length ? String(next) : undefined,
    },
  };
}

function searchEnvelope(items, extra = {}) {
  return {
    code: 0,
    data: {
      items: items.slice(0, PAGE_SIZE).map((chat) => ({
        ...chat,
        chat_mode: chat.chat_mode === "group" ? "DEFAULT" : chat.chat_mode,
      })),
      has_more: extra.has_more === true,
      page_token: extra.page_token,
    },
  };
}

function jsonOk(body) {
  const text = JSON.stringify(body);
  return {
    ok: true,
    status: 200,
    async text() {
      return text;
    },
    async json() {
      return JSON.parse(text);
    },
  };
}

function signedInToken() {
  return {
    async token() {
      return "u-bench";
    },
    async refresh() {},
    async identity() {
      return { app_id: "cli_1", user_open_id: "ou_1", brand: "feishu" };
    },
    async brand() {
      return "feishu";
    },
  };
}

function missingToken() {
  return {
    async token() {
      return undefined;
    },
    async refresh() {},
    async identity() {
      return undefined;
    },
    async brand() {
      return undefined;
    },
  };
}

function resetAll() {
  resetFeishuChatListCache();
  resetLarkCliProbeCache();
  resetLarkUserTokenCache();
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function countBy(values) {
  const counts = {};
  for (const value of values) {
    counts[value] = (counts[value] ?? 0) + 1;
  }
  return counts;
}

function formatReport(report) {
  const lines = [
    `feishu catalog picker  ${report.mode}  kernel ${report.kernel_ms}ms  ${report.pass ? "PASS" : "FAIL"}`,
    report.assumption,
    "",
    pad("scenario", 42) + pad("strategy", 10) + pad("ms", 8) + pad("8s", 6) + pad("n", 5) + pad("http", 6) + pad("cli", 5) + "paths",
  ];
  for (const row of report.rows) {
    lines.push(
      pad(row.title, 42) +
        pad(row.strategy, 10) +
        pad(String(row.elapsed_ms), 8) +
        pad(row.under_8s ? "yes" : "NO", 6) +
        pad(String(row.result_count), 5) +
        pad(String(row.http_calls), 6) +
        pad(String(row.cli_calls), 5) +
        summarizePaths(row),
    );
  }
  lines.push("");
  for (const item of report.checks) {
    lines.push(`${item.ok ? "ok" : "FAIL"}  ${item.title}`);
  }
  lines.push("");
  return `${lines.join("\n")}\n`;
}

function summarizePaths(row) {
  const bits = Object.entries(row.http_paths ?? {}).map(
    ([path, count]) => `${path.split("/").slice(-2).join("/")}${count > 1 ? `×${count}` : ""}`,
  );
  if (row.cli_auth) {
    bits.push(`auth×${row.cli_auth}`);
  }
  if (row.error) {
    bits.push(String(row.error));
  }
  return bits.join(" ");
}

function pad(value, width) {
  const text = String(value);
  return text.length >= width ? `${text} ` : text + " ".repeat(width - text.length);
}

function argumentsFor(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) {
      continue;
    }
    const key = arg.slice(2);
    const next = argv[index + 1];
    if (next && !next.startsWith("--")) {
      values[key] = next;
      index += 1;
    } else {
      values[key] = true;
    }
  }
  return values;
}
