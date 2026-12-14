const assert = require("node:assert/strict");
const { afterEach, describe, it } = require("node:test");
const {
  FeishuApiError,
  LarkCliClient,
  appendFeishuOpenApiParams,
  isTransientLarkError,
  feishuChatOptionLabel,
  larkCliCatalogHint,
  larkCliUserReady,
  parseChatMembers,
  parseChatPage,
  parseHistoryPage,
  parseP2pSearchChats,
  parseUserNamePage,
  listFeishuCatalogChatPage,
  listFeishuCatalogChats,
  probeLarkCli,
  probeLarkCliAuth,
  resetFeishuChatListCache,
  resetFeishuChatMemberCache,
  resetFeishuChatInfoCache,
  resetFeishuUserNameCache,
  resetLarkCliProbeCache,
  LARK_CLI_HISTORY_SLOTS,
  LARK_CLI_MEDIA_SLOTS,
  larkSlotForPoll,
  larkSlotWaitSnapshot,
  larkSubprocessSnapshot,
  resetLarkCliSlot,
  resetLarkUserTokenCache,
  runInLarkSlot,
  runWithHostAbort,
  withLarkCliSlot,
  resolveLarkCommand,
  unwrapLarkCli,
} = require("../dist");

afterEach(() => {
  resetLarkCliSlot();
  resetLarkUserTokenCache();
  resetFeishuUserNameCache();
  resetFeishuChatMemberCache();
  resetFeishuChatInfoCache();
});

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
      return "u-test";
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

describe("LarkCliClient", () => {
  it("lists messages as the user and unwraps the CLI envelope", async () => {
    const calls = [];
    const client = new LarkCliClient({
      command: "lark-cli",
      async spawn(input) {
        calls.push(input);
        return {
          stdout: JSON.stringify({
            ok: true,
            identity: "user",
            data: {
              items: [{ message_id: "om_1", msg_type: "text" }],
              has_more: true,
              page_token: "next",
            },
          }),
          stderr: "",
          exit_code: 0,
        };
      },
    });

    const page = await client.listMessages({
      chat_id: "oc_1",
      page_size: 20,
      page_token: "cur",
      start_time: "1723420800",
    });

    assert.deepEqual(calls[0].command, [
      "lark-cli",
      "api",
      "GET",
      "/open-apis/im/v1/messages",
      "--as",
      "user",
      "--format",
      "json",
      "--params",
      JSON.stringify({
        container_id_type: "chat",
        container_id: "oc_1",
        sort_type: "ByCreateTimeAsc",
        page_size: 20,
        user_id_type: "open_id",
        with_sender_name: "true",
        page_token: "cur",
        start_time: "1723420800",
      }),
    ]);
    assert.equal(page.items[0].message_id, "om_1");
    assert.equal(page.has_more, true);
    assert.equal(page.page_token, "next");
  });

  it("lists messages over HTTP when a user token is available", async () => {
    const spawned = [];
    const fetched = [];
    const client = new LarkCliClient({
      command: "lark-cli",
      async spawn(input) {
        spawned.push(input);
        throw new Error("CLI should not run when HTTP works");
      },
      userToken: {
        async token() {
          return "u-test";
        },
        async refresh() {},
        async identity() {
          return { app_id: "cli_1", user_open_id: "ou_1", brand: "feishu" };
        },
        async brand() {
          return "feishu";
        },
      },
      async fetch(url, init) {
        fetched.push({ url, init });
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({
              code: 0,
              data: {
                items: [{ message_id: "om_http", msg_type: "text" }],
                has_more: false,
              },
            });
          },
          async json() {
            return JSON.parse(await this.text());
          },
        };
      },
    });
    const page = await client.listMessages({
      chat_id: "oc_1",
      page_size: 50,
      sort_type: "ByCreateTimeDesc",
      end_time: "1723500000",
    });
    assert.equal(spawned.length, 0);
    assert.equal(page.items[0].message_id, "om_http");
    assert.match(fetched[0].url, /open\.feishu\.cn\/open-apis\/im\/v1\/messages/);
    assert.match(fetched[0].url, /sort_type=ByCreateTimeDesc/);
    assert.match(fetched[0].url, /end_time=1723500000/);
    assert.equal(fetched[0].init.headers.Authorization, "Bearer u-test");
  });

  it("does not fall back to CLI when HTTP is temporarily unhealthy", async () => {
    const spawned = [];
    let attempts = 0;
    const client = new LarkCliClient({
      command: "lark-cli",
      async spawn(input) {
        spawned.push(input);
        throw new Error("CLI should not run for transient HTTP failures");
      },
      userToken: {
        async token() {
          return "u-test";
        },
        async refresh() {},
        async identity() {
          return { app_id: "cli_1", user_open_id: "ou_1", brand: "feishu" };
        },
        async brand() {
          return "feishu";
        },
      },
      async fetch() {
        attempts += 1;
        throw new Error("socket hang up");
      },
    });
    await assert.rejects(
      () =>
        client.listMessages({
          chat_id: "oc_1",
          page_size: 50,
          sort_type: "ByCreateTimeDesc",
        }),
      /socket hang up|Feishu HTTP request failed/,
    );
    assert.equal(spawned.length, 0);
    assert.ok(attempts >= 1);
  });

  it("lets an interactive HTTP list proceed while history holds a slot", async () => {
    resetLarkCliSlot();
    let releaseHistory;
    const historyGate = new Promise((resolve) => {
      releaseHistory = resolve;
    });
    let interactiveFetches = 0;
    const client = new LarkCliClient({
      command: "lark-cli",
      async spawn() {
        throw new Error("CLI should not run");
      },
      userToken: {
        async token() {
          return "u-test";
        },
        async refresh() {},
        async identity() {
          return { app_id: "cli_1", user_open_id: "ou_1", brand: "feishu" };
        },
        async brand() {
          return "feishu";
        },
      },
      async fetch(url) {
        if (String(url).includes("oc_busy")) {
          await historyGate;
        } else {
          interactiveFetches += 1;
        }
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({
              code: 0,
              data: { items: [{ message_id: "om_open", msg_type: "text" }], has_more: false },
            });
          },
          async json() {
            return JSON.parse(await this.text());
          },
        };
      },
    });
    const history = client.listMessages({ chat_id: "oc_busy", page_size: 1 });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const page = await client.listMessages({ chat_id: "oc_open", page_size: 1 });
    assert.equal(page.items[0].message_id, "om_open");
    assert.equal(interactiveFetches, 1);
    releaseHistory();
    await history;
  });

  it("lists groups over HTTP when a user token is available", async () => {
    const spawned = [];
    const fetched = [];
    const client = new LarkCliClient({
      command: "lark-cli",
      async spawn(input) {
        spawned.push(input);
        throw new Error("CLI should not run when HTTP works");
      },
      userToken: {
        async token() {
          return "u-test";
        },
        async refresh() {},
        async identity() {
          return { app_id: "cli_1", user_open_id: "ou_1", brand: "feishu" };
        },
        async brand() {
          return "feishu";
        },
      },
      async fetch(url, init) {
        fetched.push({ url, init });
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({
              code: 0,
              data: {
                items: [{ chat_id: "oc_http", name: "Eng" }],
                has_more: true,
                page_token: "g2",
              },
            });
          },
          async json() {
            return JSON.parse(await this.text());
          },
        };
      },
    });
    const page = await client.listChats({
      page_size: 100,
      types: ["group"],
      names: false,
    });
    assert.equal(spawned.length, 0);
    assert.equal(page.items[0].chat_id, "oc_http");
    assert.equal(page.items[0].chat_mode, "group");
    assert.equal(page.has_more, true);
    assert.match(fetched[0].url, /open\.feishu\.cn\/open-apis\/im\/v1\/chats/);
    assert.match(fetched[0].url, /sort_type=ByActiveTimeDesc/);
    assert.equal(new URL(fetched[0].url).searchParams.get("types"), "group");
    assert.equal(fetched[0].init.headers.Authorization, "Bearer u-test");
  });

  it("loads one chat by id over HTTP and caches the name", async () => {
    const fetched = [];
    const client = new LarkCliClient({
      command: "lark-cli",
      async spawn() {
        throw new Error("CLI should not run when HTTP works");
      },
      userToken: {
        async token() {
          return "u-test";
        },
        async refresh() {},
        async identity() {
          return { app_id: "cli_1", user_open_id: "ou_1", brand: "feishu" };
        },
        async brand() {
          return "feishu";
        },
      },
      async fetch(url, init) {
        fetched.push({ url, init });
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({
              code: 0,
              data: {
                chat_id: "oc_eng",
                name: "工程群",
                chat_mode: "group",
                chat_status: "normal",
              },
            });
          },
          async json() {
            return JSON.parse(await this.text());
          },
        };
      },
    });
    const first = await client.getChat("oc_eng");
    assert.equal(first?.name, "工程群");
    assert.equal(first?.chat_mode, "group");
    assert.match(fetched[0].url, /open\.feishu\.cn\/open-apis\/im\/v1\/chats\/oc_eng/);
    const second = await client.getChat("oc_eng");
    assert.equal(second?.name, "工程群");
    assert.equal(fetched.length, 1);
  });

  it("reads column fields when the chat payload omits chat_id", async () => {
    const client = new LarkCliClient({
      command: "lark-cli",
      async spawn() {
        throw new Error("CLI should not run when HTTP works");
      },
      userToken: {
        async token() {
          return "u-test";
        },
        async refresh() {},
        async identity() {
          return { app_id: "cli_1", user_open_id: "ou_1", brand: "feishu" };
        },
        async brand() {
          return "feishu";
        },
      },
      async fetch() {
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({
              code: 0,
              data: {
                chat_mode: "group",
                chat_status: "normal",
                description: "每周同步",
                external: false,
                chat_tag: "department",
                user_count: "18",
              },
            });
          },
          async json() {
            return JSON.parse(await this.text());
          },
        };
      },
    });
    const chat = await client.getChat("oc_live");
    assert.equal(chat?.chat_id, "oc_live");
    assert.equal(chat?.chat_mode, "group");
    assert.equal(chat?.description, "每周同步");
    assert.equal(chat?.external, false);
    assert.equal(chat?.chat_tag, "department");
    assert.equal(chat?.user_count, "18");
  });

  it("downloads file bytes over HTTP before starting lark-cli", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const fetched = [];
    let spawned = 0;
    const client = new LarkCliClient({
      command: "lark-cli",
      async spawn() {
        spawned += 1;
        throw new Error("CLI download unavailable");
      },
      userToken: {
        async token() {
          return "u-test";
        },
        async refresh() {},
        async identity() {
          return { app_id: "cli_1", user_open_id: "ou_1", brand: "feishu" };
        },
        async brand() {
          return "feishu";
        },
      },
      async fetch(url, init) {
        fetched.push({ url, init });
        return {
          ok: true,
          status: 200,
          headers: {
            get(name) {
              if (name === "content-type") {
                return "image/png";
              }
              if (name === "content-disposition") {
                return 'attachment; filename="shot.png"';
              }
              return null;
            },
          },
          async arrayBuffer() {
            return png.buffer;
          },
        };
      },
    });
    const file = await client.downloadResource({
      message_id: "om_img",
      file_key: "img_shot",
      type: "image",
    });
    assert.match(
      fetched[0].url,
      /open\.feishu\.cn\/open-apis\/im\/v1\/messages\/om_img\/resources\/img_shot/,
    );
    assert.match(fetched[0].url, /type=image/);
    assert.equal(file.media_type, "image/png");
    assert.equal(file.filename, "shot.png");
    assert.deepEqual(Array.from(file.bytes), Array.from(png));
    assert.equal(spawned, 0);
  });

  it("keeps media downloads off the history process slots", async () => {
    assert.equal(larkSlotForPoll({ older: true, media: false }), "history");
    assert.equal(larkSlotForPoll({ media: true }), "media");
    assert.equal(LARK_CLI_HISTORY_SLOTS, 2);
    assert.equal(LARK_CLI_MEDIA_SLOTS, 2);
    let releaseHistory;
    const historyHeld = new Promise((resolve) => {
      releaseHistory = resolve;
    });
    const holders = Array.from({ length: LARK_CLI_HISTORY_SLOTS }, () =>
      runInLarkSlot("history", () => withLarkCliSlot(() => historyHeld)),
    );
    await new Promise((resolve) => setImmediate(resolve));
    let mediaStarted = false;
    await runInLarkSlot("media", () => withLarkCliSlot(async () => {
      mediaStarted = true;
    }));
    assert.equal(mediaStarted, true);
    let historyStarted = false;
    const extra = runInLarkSlot("history", () => withLarkCliSlot(async () => {
      historyStarted = true;
    }));
    try {
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.equal(historyStarted, false);
      assert.ok(larkSlotWaitSnapshot().some((row) => row.slot === "history"));
    } finally {
      releaseHistory();
    }
    await Promise.all([...holders, extra]);
    assert.equal(historyStarted, true);
    assert.ok(larkSlotWaitSnapshot().find((row) => row.slot === "history").max_ms > 0);
  });

  it("drops a queued lark slot when the host aborts", async () => {
    let releaseHistory;
    const historyHeld = new Promise((resolve) => {
      releaseHistory = resolve;
    });
    const holders = Array.from({ length: LARK_CLI_HISTORY_SLOTS }, () =>
      runInLarkSlot("history", () => withLarkCliSlot(() => historyHeld)),
    );
    await new Promise((resolve) => setImmediate(resolve));
    const controller = new AbortController();
    let started = false;
    const queued = runWithHostAbort(controller.signal, () =>
      runInLarkSlot("history", () => withLarkCliSlot(async () => {
        started = true;
      })),
    );
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort();
    await assert.rejects(queued, /lark slot/);
    assert.equal(started, false);
    releaseHistory();
    await Promise.all(holders);
  });

  it("falls back to im +messages-resources-download when HTTP returns JSON", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const calls = [];
    const client = new LarkCliClient({
      command: "lark-cli",
      userToken: {
        async token() {
          return "u-test";
        },
        async refresh() {},
        async identity() {
          return { app_id: "cli_1", user_open_id: "ou_1", brand: "feishu" };
        },
        async brand() {
          return "feishu";
        },
      },
      async fetch() {
        return {
          ok: true,
          status: 200,
          headers: {
            get(name) {
              return name === "content-type" ? "application/json" : null;
            },
          },
          async arrayBuffer() {
            return Buffer.from(JSON.stringify({ code: 99991663, msg: "token invalid" }));
          },
        };
      },
      async spawn(input) {
        calls.push(input);
        const { writeFile } = require("node:fs/promises");
        const { join } = require("node:path");
        await writeFile(join(input.cwd, "image.bin"), png);
        return {
          stdout: JSON.stringify({
            ok: true,
            data: { saved_path: "image.bin", size_bytes: png.byteLength },
          }),
          stderr: "",
          exit_code: 0,
        };
      },
    });
    const file = await client.downloadResource({
      message_id: "om_img",
      file_key: "img_shot",
      type: "image",
    });
    assert.deepEqual(calls[0].command.slice(0, 4), [
      "lark-cli",
      "im",
      "+messages-resources-download",
      "--as",
    ]);
    assert.equal(file.media_type, "image/png");
    assert.deepEqual(Array.from(file.bytes), Array.from(png));
    const child = larkSubprocessSnapshot().find((row) => row.count >= 1);
    assert.ok(child);
    assert.ok(child.sum_ms >= 0);
  });

  it("retries a timed-out history page and then succeeds", async () => {
    let calls = 0;
    const client = new LarkCliClient({
      command: "lark-cli",
      async spawn() {
        calls += 1;
        if (calls === 1) {
          throw new FeishuApiError("lark-cli timed out after 60000ms");
        }
        return {
          stdout: JSON.stringify({
            ok: true,
            data: { items: [{ message_id: "om_2", msg_type: "text" }], has_more: false },
          }),
          stderr: "",
          exit_code: 0,
        };
      },
    });
    const page = await client.listMessages({ chat_id: "oc_1", page_size: 50 });
    assert.equal(calls, 2);
    assert.equal(page.items[0].message_id, "om_2");
  });

  it("does not retry an auth failure", async () => {
    let calls = 0;
    const client = new LarkCliClient({
      command: "lark-cli",
      async spawn() {
        calls += 1;
        throw new FeishuApiError("user unauthorized", "230027");
      },
    });
    await assert.rejects(
      () => client.listMessages({ chat_id: "oc_1", page_size: 50 }),
      FeishuApiError,
    );
    assert.equal(calls, 1);
    assert.equal(isTransientLarkError(new FeishuApiError("user unauthorized", "230027")), false);
  });

  it("lists groups and direct chats on one /im/v1/chats request", async () => {
    resetFeishuChatListCache();
    const calls = [];
    const client = new LarkCliClient({
      async spawn(input) {
        calls.push(input);
        return {
          stdout: JSON.stringify({
            ok: true,
            data: {
              items: [
                {
                  chat_id: "oc_1",
                  name: "One",
                  chat_mode: "group",
                  chat_status: "normal",
                },
                {
                  chat_id: "oc_2",
                  name: "Ada",
                  chat_mode: "p2p",
                  chat_status: "normal",
                },
              ],
              has_more: false,
            },
          }),
          stderr: "",
          exit_code: 0,
        };
      },
    });
    const chats = await client.listAllChats();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command.includes("/open-apis/im/v1/chats"), true);
    assert.equal(calls[0].command.includes("+chat-list"), false);
    const params = JSON.parse(
      calls[0].command[calls[0].command.indexOf("--params") + 1],
    );
    assert.equal(params.types, "group,p2p");
    assert.equal(params.sort_type, "ByActiveTimeDesc");
    assert.deepEqual(chats, [
      { chat_id: "oc_1", name: "One", chat_mode: "group" },
      { chat_id: "oc_2", name: "Ada", chat_mode: "p2p" },
    ]);
    const again = await client.listAllChats();
    assert.equal(calls.length, 1);
    assert.deepEqual(again, chats);
    resetFeishuChatListCache();
  });

  it("lists recent groups and direct chats over HTTP with types", async () => {
    resetFeishuChatListCache();
    const spawned = [];
    const fetched = [];
    const client = new LarkCliClient({
      command: "lark-cli",
      async spawn(input) {
        spawned.push(input);
        throw new Error("CLI should not list chats when HTTP works");
      },
      userToken: {
        async token() {
          return "u-test";
        },
        async refresh() {},
        async identity() {
          return { app_id: "cli_1", user_open_id: "ou_1", brand: "feishu" };
        },
        async brand() {
          return "feishu";
        },
      },
      async fetch(url, init) {
        fetched.push({ url, init });
        return jsonOk({
          code: 0,
          data: {
            items: [
              {
                chat_id: "oc_group",
                name: "Eng",
                chat_mode: "group",
                chat_status: "normal",
              },
              {
                chat_id: "oc_p2p",
                name: "Ada",
                chat_mode: "p2p",
                chat_status: "normal",
              },
            ],
            has_more: false,
          },
        });
      },
    });
    const chats = await client.listRecentChats(["group", "p2p"], { names: false });
    assert.equal(spawned.length, 0);
    assert.equal(fetched.length, 1);
    assert.equal(new URL(fetched[0].url).searchParams.get("types"), "group,p2p");
    assert.match(fetched[0].url, /open\.feishu\.cn\/open-apis\/im\/v1\/chats/);
    assert.deepEqual(chats, [
      { chat_id: "oc_group", name: "Eng", chat_mode: "group" },
      { chat_id: "oc_p2p", name: "Ada", chat_mode: "p2p" },
    ]);
    resetFeishuChatListCache();
  });

  it("lists only the latest chat page without resolving p2p names", async () => {
    resetFeishuChatListCache();
    const calls = [];
    const client = new LarkCliClient({
      async spawn(input) {
        calls.push(input);
        if (input.command.includes("+search-user")) {
          return {
            stdout: JSON.stringify({
              ok: true,
              data: { users: [{ open_id: "ou_9", name: "Ben" }] },
            }),
            stderr: "",
            exit_code: 0,
          };
        }
        return {
          stdout: JSON.stringify({
            ok: true,
            data: {
              chats: [
                {
                  chat_id: "oc_bare",
                  chat_mode: "p2p",
                  p2p_target_id: "ou_9",
                  chat_status: "normal",
                },
              ],
              has_more: true,
              page_token: "p2",
            },
          }),
          stderr: "",
          exit_code: 0,
        };
      },
    });
    const chats = await client.listRecentChats(["p2p"], { names: false });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command.includes("/open-apis/im/v1/chats"), true);
    assert.equal(
      JSON.parse(calls[0].command[calls[0].command.indexOf("--params") + 1]).types,
      "p2p",
    );
    assert.deepEqual(chats, [
      {
        chat_id: "oc_bare",
        name: undefined,
        chat_mode: "p2p",
        p2p_target_id: "ou_9",
      },
    ]);
    await client.listRecentChats(["p2p"], { names: false });
    assert.equal(calls.length, 1);
    resetFeishuChatListCache();
  });

  it("coalesces concurrent chat list pagination", async () => {
    resetFeishuChatListCache();
    let calls = 0;
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const client = new LarkCliClient({
      async spawn() {
        calls += 1;
        await gate;
        return {
          stdout: JSON.stringify({
            ok: true,
            data: {
              chats: [
                {
                  chat_id: "oc_1",
                  name: "One",
                  chat_mode: "group",
                  chat_status: "normal",
                },
              ],
              has_more: false,
            },
          }),
          stderr: "",
          exit_code: 0,
        };
      },
    });
    const first = client.listAllChats();
    const second = client.listAllChats();
    release();
    const [left, right] = await Promise.all([first, second]);
    assert.equal(calls, 1);
    assert.deepEqual(left, right);
    resetFeishuChatListCache();
  });

  it("drops dissolved chats from a list page and labels kinds", () => {
    const page = parseChatPage({
      chats: [
        { chat_id: "oc_ok", name: "Live", chat_mode: "group", chat_status: "normal" },
        { chat_id: "oc_dm", name: "Ada", chat_mode: "p2p", chat_status: "normal" },
        {
          chat_id: "oc_loc",
          localized_name: { zh_cn: "工程" },
          chat_mode: "group",
          chat_status: "normal",
        },
        {
          chat_id: "oc_bare",
          chat_mode: "p2p",
          p2p_target_id: "ou_9",
          chat_status: "normal",
        },
        { chat_id: "oc_dead", name: "Gone", chat_status: "dissolved" },
        {
          chat_id: "oc_search",
          name: "研发",
          chat_mode: "DEFAULT",
          chat_status: "normal",
        },
      ],
    });
    assert.deepEqual(page.items, [
      { chat_id: "oc_ok", name: "Live", chat_mode: "group" },
      { chat_id: "oc_dm", name: "Ada", chat_mode: "p2p" },
      { chat_id: "oc_loc", name: "工程", chat_mode: "group" },
      {
        chat_id: "oc_bare",
        name: undefined,
        chat_mode: "p2p",
        p2p_target_id: "ou_9",
      },
      { chat_id: "oc_search", name: "研发", chat_mode: "group" },
    ]);
    assert.equal(feishuChatOptionLabel(page.items[0]), "Group · Live");
    assert.equal(feishuChatOptionLabel(page.items[1]), "Direct · Ada");
  });

  it("reads v2 chat search hits from id and meta_data", () => {
    const page = parseChatPage({
      items: [
        {
          id: "oc_hit",
          display_info: "研发群",
          meta_data: {
            chat_id: "oc_hit",
            chat_mode: "DEFAULT",
            chat_status: "normal",
            name: "研发",
            external: false,
          },
        },
        {
          id: "oc_dead",
          meta_data: {
            chat_id: "oc_dead",
            chat_mode: "DEFAULT",
            chat_status: "dissolved",
            name: "已解散",
          },
        },
      ],
    });
    assert.deepEqual(page.items, [
      {
        chat_id: "oc_hit",
        name: "研发",
        chat_mode: "group",
        external: false,
      },
    ]);
  });

  it("keeps conversation columns from a chat read and leaves topic in the group sync", () => {
    const page = parseChatPage({
      chats: [
        {
          chat_id: "oc_ext",
          name: "客户群",
          chat_mode: "group",
          chat_status: "normal",
          description: "  华东客户  ",
          external: true,
          chat_tag: "customer_service",
          user_count: "18",
        },
        {
          chat_id: "oc_topic",
          name: "话题",
          chat_mode: "topic",
          chat_status: "normal",
          external: false,
          user_count: 3,
        },
        {
          chat_id: "oc_bad",
          name: "Bad count",
          chat_mode: "group",
          chat_status: "normal",
          user_count: "02",
        },
      ],
    });
    assert.deepEqual(page.items.map((chat) => ({
      chat_id: chat.chat_id,
      chat_mode: chat.chat_mode,
      conversation_mode: chat.conversation_mode,
      description: chat.description,
      external: chat.external,
      chat_tag: chat.chat_tag,
      user_count: chat.user_count,
    })), [
      {
        chat_id: "oc_ext",
        chat_mode: "group",
        conversation_mode: undefined,
        description: "华东客户",
        external: true,
        chat_tag: "customer_service",
        user_count: "18",
      },
      {
        chat_id: "oc_topic",
        chat_mode: undefined,
        conversation_mode: "topic",
        description: undefined,
        external: false,
        chat_tag: undefined,
        user_count: "3",
      },
      {
        chat_id: "oc_bad",
        chat_mode: "group",
        conversation_mode: undefined,
        description: undefined,
        external: undefined,
        chat_tag: undefined,
        user_count: undefined,
      },
    ]);
  });

  it("fills a nameless p2p chat from p2p_target_id", async () => {
    resetFeishuChatListCache();
    resetFeishuUserNameCache();
    const calls = [];
    const client = new LarkCliClient({
      async spawn(input) {
        calls.push(input);
        if (input.command.includes("+search-user")) {
          return {
            stdout: JSON.stringify({
              ok: true,
              data: { users: [{ open_id: "ou_9", name: "Ben" }] },
            }),
            stderr: "",
            exit_code: 0,
          };
        }
        return {
          stdout: JSON.stringify({
            ok: true,
            data: {
              chats: [
                {
                  chat_id: "oc_bare",
                  chat_mode: "p2p",
                  p2p_target_id: "ou_9",
                  chat_status: "normal",
                },
              ],
              has_more: false,
            },
          }),
          stderr: "",
          exit_code: 0,
        };
      },
    });
    const chats = await client.listAllChats(10, ["p2p"]);
    assert.equal(calls.some((call) => call.command.includes("+search-user")), true);
    assert.deepEqual(chats, [
      {
        chat_id: "oc_bare",
        name: "Ben",
        chat_mode: "p2p",
        p2p_target_id: "ou_9",
      },
    ]);
    resetFeishuChatListCache();
    resetFeishuUserNameCache();
  });

  it("resolves sender names through contact +search-user", async () => {
    resetLarkCliProbeCache();
    resetFeishuUserNameCache();
    const calls = [];
    const client = new LarkCliClient({
      async spawn(input) {
        calls.push(input);
        return {
          stdout: JSON.stringify({
            ok: true,
            data: {
              users: [{ open_id: "ou_1", name: "Ada" }],
            },
          }),
          stderr: "",
          exit_code: 0,
        };
      },
    });
    const names = await client.resolveUserNames(["ou_1", "ou_1"]);
    assert.equal(calls[0].command.includes("+search-user"), true);
    assert.equal(names.get("ou_1"), "Ada");
    const again = await client.resolveUserNames(["ou_1"]);
    assert.equal(calls.length, 1);
    assert.equal(again.get("ou_1"), "Ada");
    assert.deepEqual(
      [...parseUserNamePage({ users: [{ open_id: "ou_2", localized_name: { zh_cn: "本" } }] })],
      [["ou_2", "本"]],
    );
    resetFeishuUserNameCache();
  });

  it("resolves sender names over HTTP when a user token is available", async () => {
    resetFeishuUserNameCache();
    const spawned = [];
    const fetched = [];
    const client = new LarkCliClient({
      async spawn(input) {
        spawned.push(input);
        throw new Error("CLI should not run when HTTP works");
      },
      userToken: {
        async token() {
          return "u-test";
        },
        async refresh() {},
        async identity() {
          return { app_id: "cli_1", user_open_id: "ou_me", brand: "feishu" };
        },
        async brand() {
          return "feishu";
        },
      },
      async fetch(url, init) {
        fetched.push({ url: String(url), init });
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({
              code: 0,
              data: {
                items: [
                  { open_id: "ou_1", name: "Ada" },
                  { open_id: "ou_2", nickname: "Ben" },
                ],
              },
            });
          },
          async json() {
            return JSON.parse(await this.text());
          },
        };
      },
    });
    const names = await client.resolveUserNames(["ou_2", "ou_1", "ou_1"]);
    assert.equal(spawned.length, 0);
    assert.equal(names.get("ou_1"), "Ada");
    assert.equal(names.get("ou_2"), "Ben");
    assert.match(fetched[0].url, /open\.feishu\.cn\/open-apis\/contact\/v3\/users\/batch/);
    assert.match(fetched[0].url, /user_ids=ou_1/);
    assert.match(fetched[0].url, /user_ids=ou_2/);
    assert.equal(fetched[0].init.headers.Authorization, "Bearer u-test");
    const again = await client.resolveUserNames(["ou_1", "ou_2"]);
    assert.equal(fetched.length, 1);
    assert.equal(again.get("ou_1"), "Ada");
    resetFeishuUserNameCache();
  });

  it("keeps a partial contact batch and does not spend a CLI slot", async () => {
    resetFeishuUserNameCache();
    const spawned = [];
    const client = new LarkCliClient({
      async spawn(input) {
        spawned.push(input);
        return {
          stdout: JSON.stringify({
            ok: true,
            data: { users: [{ open_id: "ou_out", name: "Out of scope" }] },
          }),
          stderr: "",
          exit_code: 0,
        };
      },
      userToken: {
        async token() {
          return "u-test";
        },
        async refresh() {},
        async identity() {
          return { app_id: "cli_1", user_open_id: "ou_me", brand: "feishu" };
        },
        async brand() {
          return "feishu";
        },
      },
      async fetch() {
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({
              code: 0,
              data: { items: [{ open_id: "ou_in", name: "In scope" }] },
            });
          },
          async json() {
            return JSON.parse(await this.text());
          },
        };
      },
    });
    const names = await client.resolveUserNames(["ou_in", "ou_out"]);
    assert.equal(names.get("ou_in"), "In scope");
    assert.equal(names.get("ou_out"), undefined);
    assert.equal(spawned.length, 0);
    resetFeishuUserNameCache();
  });

  it("coalesces concurrent name lookups for the same ids", async () => {
    resetFeishuUserNameCache();
    let fetches = 0;
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const client = new LarkCliClient({
      async spawn() {
        throw new Error("CLI should not run");
      },
      userToken: {
        async token() {
          return "u-test";
        },
        async refresh() {},
        async identity() {
          return { app_id: "cli_1", user_open_id: "ou_me", brand: "feishu" };
        },
        async brand() {
          return "feishu";
        },
      },
      async fetch() {
        fetches += 1;
        await gate;
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({
              code: 0,
              data: { items: [{ open_id: "ou_1", name: "Ada" }] },
            });
          },
          async json() {
            return JSON.parse(await this.text());
          },
        };
      },
    });
    const first = client.resolveUserNames(["ou_1"]);
    const second = client.resolveUserNames(["ou_1"]);
    release();
    const [a, b] = await Promise.all([first, second]);
    assert.equal(fetches, 1);
    assert.equal(a.get("ou_1"), "Ada");
    assert.equal(b.get("ou_1"), "Ada");
    resetFeishuUserNameCache();
  });

  it("sends text through the raw IM API", async () => {
    const calls = [];
    const client = new LarkCliClient({
      async spawn(input) {
        calls.push(input);
        return {
          stdout: JSON.stringify({
            ok: true,
            data: { message_id: "om_sent" },
          }),
          stderr: "",
          exit_code: 0,
        };
      },
    });

    const result = await client.sendText({
      chat_id: "oc_1",
      text: "hello",
      uuid: "uuid-1",
    });

    assert.equal(calls[0].command.includes("POST"), true);
    assert.equal(calls[0].command.includes("/open-apis/im/v1/messages"), true);
    const params = JSON.parse(calls[0].command[calls[0].command.indexOf("--params") + 1]);
    const data = JSON.parse(calls[0].command[calls[0].command.indexOf("--data") + 1]);
    assert.deepEqual(params, { receive_id_type: "chat_id" });
    assert.equal(data.receive_id, "oc_1");
    assert.equal(data.msg_type, "text");
    assert.equal(data.content, JSON.stringify({ text: "hello" }));
    assert.equal(data.uuid, "uuid-1");
    assert.equal(result.message_id, "om_sent");
  });

  it("lists chat members by open_id and keeps a second page", async () => {
    const calls = [];
    const client = new LarkCliClient({
      command: "lark-cli",
      async spawn(input) {
        calls.push(input);
        const params = JSON.parse(input.command[input.command.indexOf("--params") + 1]);
        const page = params.page_token
          ? { items: [{ member_id: "ou_2", name: "熊峰" }], has_more: false }
          : {
              items: [{ member_id: "ou_1", name: "Ada" }, { name: "no-id" }],
              has_more: true,
              page_token: "next",
            };
        return {
          stdout: JSON.stringify({ ok: true, data: page }),
          stderr: "",
          exit_code: 0,
        };
      },
    });
    const members = await client.listChatMembers("oc_1");
    assert.equal(members.complete, true);
    assert.deepEqual(members.items, [
      { id: "ou_1", name: "Ada" },
      { id: "ou_2", name: "熊峰" },
    ]);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].command.includes("/open-apis/im/v1/chats/oc_1/members"), true);
    const again = await client.listChatMembers("oc_1");
    assert.deepEqual(again, members);
    assert.equal(calls.length, 2);
    assert.deepEqual(
      parseChatMembers({ data: { items: [{ member_id: "ou_9", name: "Bo" }], has_more: false } }).items,
      [{ id: "ou_9", name: "Bo" }],
    );
  });

  it("does not treat a truncated member list as complete", async () => {
    const client = new LarkCliClient({
      async spawn(input) {
        const params = JSON.parse(input.command[input.command.indexOf("--params") + 1]);
        const page = Number(params.page_token ?? "0");
        return {
          stdout: JSON.stringify({
            ok: true,
            data: {
              items: [{ member_id: `ou_${page}`, name: `Member ${page}` }],
              has_more: true,
              page_token: String(page + 1),
            },
          }),
          stderr: "",
          exit_code: 0,
        };
      },
    });
    const truncated = await client.listChatMembers("oc_big");
    assert.equal(truncated.complete, false);
    assert.equal(truncated.items.length, 5);

    const stuck = new LarkCliClient({
      async spawn() {
        return {
          stdout: JSON.stringify({
            ok: true,
            data: {
              items: [{ member_id: "ou_1", name: "Ada" }],
              has_more: true,
            },
          }),
          stderr: "",
          exit_code: 0,
        };
      },
    });
    const unfinished = await stuck.listChatMembers("oc_stuck");
    assert.equal(unfinished.complete, false);
    assert.deepEqual(unfinished.items, [{ id: "ou_1", name: "Ada" }]);
  });

  it("uploads an image through im images create as the user", async () => {
    const calls = [];
    const client = new LarkCliClient({
      async spawn(input) {
        calls.push(input);
        return {
          stdout: JSON.stringify({
            ok: true,
            data: { image_key: "img_cli" },
          }),
          stderr: "",
          exit_code: 0,
        };
      },
    });
    const result = await client.uploadImage({
      filename: "shot.png",
      media_type: "image/png",
      bytes: new Uint8Array([9]),
    });
    assert.equal(result.image_key, "img_cli");
    assert.deepEqual(calls[0].command.slice(0, 5), [
      "lark-cli",
      "im",
      "images",
      "create",
      "--as",
    ]);
    assert.equal(calls[0].command[calls[0].command.indexOf("--as") + 1], "user");
    assert.equal(
      calls[0].command[calls[0].command.indexOf("--data") + 1],
      JSON.stringify({ image_type: "message" }),
    );
    assert.equal(calls[0].command[calls[0].command.indexOf("--file") + 1], "./shot.png");
    assert.equal(typeof calls[0].cwd, "string");
  });

  it("treats CLI ok:false and Feishu code!=0 as FeishuApiError", () => {
    assert.throws(
      () =>
        unwrapLarkCli({
          stdout: JSON.stringify({
            ok: false,
            error: { message: "not logged in", subtype: "auth" },
          }),
          stderr: "",
          exit_code: 1,
        }),
      (error) => error instanceof FeishuApiError && error.message === "not logged in",
    );
    assert.throws(
      () =>
        unwrapLarkCli({
          stdout: "",
          stderr: JSON.stringify({
            ok: false,
            identity: "user",
            error: {
              type: "authentication",
              subtype: "token_missing",
              message: "need_user_authorization (user: ou_example)",
            },
            _notice: { update: { current: "1.0.89", latest: "1.0.97" } },
          }),
          exit_code: 3,
        }),
      (error) =>
        error instanceof FeishuApiError &&
        error.code === "token_missing" &&
        error.message ===
          "Feishu is not signed in. Run: lark-cli auth login --recommend",
    );
    assert.throws(
      () =>
        unwrapLarkCli({
          stdout: JSON.stringify({ code: 99991663, msg: "token invalid" }),
          stderr: "",
          exit_code: 0,
        }),
      (error) => error instanceof FeishuApiError && error.code === "99991663",
    );
  });

  it("parses a raw Feishu history page", () => {
    const page = parseHistoryPage({
      code: 0,
      data: {
        items: [
          {
            message_id: "om_1",
            msg_type: "text",
            create_time: "1723420800000",
            sender: { id: "ou_1", sender_type: "user" },
            body: { content: "{\"text\":\"hi\"}" },
            mentions: [
              { key: "@_user_1", id: "ou_2", name: "Ben", id_type: "open_id" },
            ],
          },
        ],
        has_more: false,
      },
    });
    assert.equal(page.items[0].sender.id, "ou_1");
    assert.deepEqual(page.items[0].mentions, [
      { key: "@_user_1", id: "ou_2", name: "Ben" },
    ]);
    assert.equal(page.has_more, false);
  });

  it("reads user identity from auth status JSON", () => {
    assert.equal(
      larkCliUserReady(JSON.stringify({ ok: true, identity: "user" }), 0),
      true,
    );
    assert.equal(
      larkCliUserReady(
        JSON.stringify({ ok: true, identities: { user: { userName: "Ada" } } }),
        0,
      ),
      true,
    );
    assert.equal(
      larkCliUserReady(JSON.stringify({ ok: true, identity: "bot" }), 0),
      false,
    );
    assert.equal(
      larkCliUserReady(
        JSON.stringify({
          identity: "bot",
          identities: {
            user: { status: "missing", available: false, openId: "ou_example" },
          },
        }),
        0,
      ),
      false,
    );
    assert.equal(
      larkCliUserReady(
        JSON.stringify({
          identity: "bot",
          identities: { user: { status: "ready", available: true } },
        }),
        0,
      ),
      true,
    );
    assert.equal(
      larkCliUserReady(
        JSON.stringify({
          identity: "user",
          identities: {
            user: { status: "needs refresh", available: true },
          },
        }),
        0,
      ),
      true,
    );
    assert.equal(
      larkCliUserReady(
        JSON.stringify({
          identity: "user",
          identities: { user: { status: "needs_refresh" } },
        }),
        0,
      ),
      true,
    );
    assert.equal(
      larkCliUserReady(
        JSON.stringify({
          identity: "user",
          identities: { user: { status: "missing" } },
        }),
        0,
      ),
      false,
    );
    assert.equal(larkCliUserReady("{}", 1), false);
  });

  it("falls back to the global lark-cli command when an absolute path is missing", () => {
    assert.equal(resolveLarkCommand("/Users/missing/lark-cli"), "lark-cli");
    assert.equal(resolveLarkCommand("lark-cli"), "lark-cli");
  });

  it("loads the first conversation page for the install picker GET", async () => {
    resetFeishuChatListCache();
    const urls = [];
    const spawned = [];
    const chats = await listFeishuCatalogChats({
      userToken: signedInToken(),
      async spawn(input) {
        spawned.push(input.command.join(" "));
        throw new Error("catalog GET must not spawn CLI");
      },
      async fetch(url) {
        urls.push(String(url));
        const pageToken = new URL(url).searchParams.get("page_token");
        if (pageToken) {
          throw new Error("GET catalog must not walk later pages");
        }
        return jsonOk({
          code: 0,
          data: {
            items: [
              {
                chat_id: "oc_recent",
                name: "最近的群",
                chat_mode: "group",
                chat_status: "normal",
              },
            ],
            has_more: true,
            page_token: "p2",
          },
        });
      },
    });
    assert.equal(spawned.length, 0);
    assert.equal(urls.length, 1);
    assert.match(urls[0], /open-apis\/im\/v1\/chats/);
    assert.deepEqual(
      chats.map((chat) => chat.name),
      ["最近的群"],
    );
    resetFeishuChatListCache();
  });

  it("fails catalog options without a token and does not spawn CLI", async () => {
    resetFeishuChatListCache();
    const spawned = [];
    await assert.rejects(
      () =>
        listFeishuCatalogChatPage({
          strict: true,
          userToken: {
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
          },
          async spawn(input) {
            spawned.push(input.command.join(" "));
            throw new Error("missing token must not spawn CLI");
          },
        }),
      (error) => error.code === "missing_credentials",
    );
    assert.equal(spawned.length, 0);
    resetFeishuChatListCache();
  });

  it("loads conversations through lark-cli when the stored user token is expired", async () => {
    resetFeishuChatListCache();
    const spawned = [];
    let fetches = 0;
    const page = await listFeishuCatalogChatPage({
      strict: true,
      limit: 5,
      kinds: ["group", "p2p"],
      userToken: signedInToken(),
      async fetch() {
        fetches += 1;
        return jsonOk({
          code: 99991677,
          msg: "Authentication token expired. Please request a new one.",
        });
      },
      async spawn(input) {
        spawned.push(input.command.join(" "));
        return {
          stdout: JSON.stringify({
            code: 0,
            data: {
              items: [
                {
                  chat_id: "oc_from_cli",
                  name: "CLI 群",
                  chat_mode: "group",
                  chat_status: "normal",
                },
              ],
              has_more: false,
            },
          }),
          stderr: "",
          exit_code: 0,
        };
      },
    });
    assert.equal(fetches, 2);
    assert.equal(spawned.length, 1);
    assert.match(spawned[0], /api GET \/open-apis\/im\/v1\/chats/);
    assert.deepEqual(
      page.chats.map((chat) => chat.chat_id),
      ["oc_from_cli"],
    );
    resetFeishuChatListCache();
  });

  it("reuses the first list page for recent chats and the picker", async () => {
    resetFeishuChatListCache();
    const urls = [];
    const fetch = async (url) => {
      urls.push(String(url));
      return jsonOk({
        code: 0,
        data: {
          items: [
            {
              chat_id: "oc_recent",
              name: "Eng",
              chat_mode: "group",
              chat_status: "normal",
            },
          ],
          has_more: true,
          page_token: "p2",
        },
      });
    };
    const userToken = signedInToken();
    const client = new LarkCliClient({
      userToken,
      fetch,
      async spawn() {
        throw new Error("HTTP list must not spawn CLI");
      },
    });
    const recent = await client.listRecentChats(["group", "p2p"]);
    const page = await listFeishuCatalogChatPage({
      userToken,
      fetch,
      async spawn() {
        throw new Error("cached picker must not spawn CLI");
      },
    });
    assert.equal(urls.length, 1);
    assert.deepEqual(
      recent.map((chat) => chat.chat_id),
      page.chats.map((chat) => chat.chat_id),
    );
    resetFeishuChatListCache();
  });

  it("reuses a fresh full chat list when a catalog deadline is set", async () => {
    resetFeishuChatListCache();
    let calls = 0;
    const client = new LarkCliClient({
      async spawn() {
        calls += 1;
        return {
          stdout: JSON.stringify({
            ok: true,
            data: {
              items: [
                {
                  chat_id: "oc_1",
                  name: "One",
                  chat_mode: "group",
                  chat_status: "normal",
                },
              ],
              has_more: false,
            },
          }),
          stderr: "",
          exit_code: 0,
        };
      },
    });
    const first = await client.listAllChats(40);
    assert.equal(calls, 1);
    const again = await client.listAllChats(40, undefined, {
      deadline: Date.now() + 1_000,
    });
    assert.equal(calls, 1);
    assert.deepEqual(again, first);
    resetFeishuChatListCache();
  });

  it("does not cache a chat list cut off by the catalog deadline", async () => {
    resetFeishuChatListCache();
    let calls = 0;
    const client = new LarkCliClient({
      async spawn(input) {
        calls += 1;
        const paramsIdx = input.command.indexOf("--params");
        const params = paramsIdx >= 0 ? JSON.parse(input.command[paramsIdx + 1]) : {};
        if (params.page_token === "p2") {
          await new Promise(() => {});
        }
        return {
          stdout: JSON.stringify({
            ok: true,
            data: {
              items: [
                {
                  chat_id: "oc_1",
                  name: "One",
                  chat_mode: "group",
                  chat_status: "normal",
                },
              ],
              has_more: true,
              page_token: "p2",
            },
          }),
          stderr: "",
          exit_code: 0,
        };
      },
    });
    const partial = await client.listAllChats(40, undefined, {
      deadline: Date.now() + 80,
    });
    assert.deepEqual(partial.map((chat) => chat.chat_id), ["oc_1"]);
    assert.equal(client.peekCachedChats(40), undefined);
    const cachedPage = await client.listChats({ page_size: 100 });
    assert.deepEqual(cachedPage.items.map((chat) => chat.chat_id), ["oc_1"]);
    const after = calls;
    const second = await client.listAllChats(40, undefined, {
      deadline: Date.now() + 80,
    });
    assert.equal(calls, after);
    assert.deepEqual(second.map((chat) => chat.chat_id), ["oc_1"]);
    assert.equal(client.peekCachedChats(40), undefined);
    resetFeishuChatListCache();
  });

  it("returns the first conversation page and continues from its cursor", async () => {
    resetFeishuChatListCache();
    const tokens = [];
    const fetch = async (url) => {
      const pageToken = new URL(url).searchParams.get("page_token") ?? "";
      tokens.push(pageToken);
      assert.equal(new URL(url).searchParams.get("types"), "group");
      if (pageToken === "p2") {
        return jsonOk({
          code: 0,
          data: {
            items: [
              {
                chat_id: "oc_old",
                name: "合伙",
                chat_mode: "group",
                chat_status: "normal",
              },
            ],
            has_more: false,
          },
        });
      }
      return jsonOk({
        code: 0,
        data: {
          items: [
            {
              chat_id: "oc_recent",
              name: "最近的群",
              chat_mode: "group",
              chat_status: "normal",
            },
          ],
          has_more: true,
          page_token: "p2",
        },
      });
    };
    const userToken = signedInToken();
    const first = await listFeishuCatalogChatPage({
      limit: 50,
      kinds: ["group"],
      userToken,
      fetch,
      async spawn() {
        throw new Error("catalog browse must not spawn CLI");
      },
    });
    assert.deepEqual(first.chats.map((chat) => chat.chat_id), ["oc_recent"]);
    assert.equal(first.next_cursor, "p:p2");
    assert.deepEqual(tokens, [""]);
    const second = await listFeishuCatalogChatPage({
      limit: 50,
      kinds: ["group"],
      cursor: first.next_cursor,
      userToken,
      fetch,
      async spawn() {
        throw new Error("catalog browse must not spawn CLI");
      },
    });
    assert.deepEqual(second.chats.map((chat) => chat.chat_id), ["oc_old"]);
    assert.equal(second.next_cursor, undefined);
    assert.deepEqual(tokens, ["", "p2"]);
    const again = await listFeishuCatalogChatPage({
      limit: 50,
      kinds: ["group"],
      userToken,
      fetch,
      async spawn() {
        throw new Error("cached first page must not spawn CLI");
      },
    });
    assert.deepEqual(again.chats.map((chat) => chat.chat_id), ["oc_recent"]);
    assert.deepEqual(tokens, ["", "p2"]);
    resetFeishuChatListCache();
  });

  it("searches joined groups and chatted people in parallel", async () => {
    resetFeishuChatListCache();
    const paths = [];
    const fetch = async (url, init) => {
      const parsed = new URL(url);
      paths.push(`${init?.method ?? "GET"} ${parsed.pathname}`);
      if (parsed.pathname.endsWith("/im/v2/chats/search")) {
        const body = JSON.parse(init.body);
        assert.equal(body.query, "合伙");
        assert.deepEqual(body.filter.search_types, [
          "private",
          "public_joined",
          "external",
        ]);
        return jsonOk({
          code: 0,
          data: {
            items: [
              {
                chat_id: "oc_group",
                name: "合伙",
                chat_mode: "DEFAULT",
                chat_status: "normal",
              },
            ],
            has_more: true,
            page_token: "g2",
          },
        });
      }
      if (parsed.pathname.endsWith("/contact/v3/users/search")) {
        const body = JSON.parse(init.body);
        assert.equal(body.query, "合伙");
        assert.equal(body.filter.has_contact, true);
        return jsonOk({
          code: 0,
          data: {
            items: [
              {
                id: "ou_ada",
                name: "Ada",
                meta_data: { chat_id: "oc_ada" },
              },
              {
                id: "ou_none",
                name: "No chat",
              },
            ],
          },
        });
      }
      throw new Error(`unexpected ${parsed.pathname}`);
    };
    const page = await listFeishuCatalogChatPage({
      query: "合伙",
      limit: 50,
      userToken: signedInToken(),
      fetch,
      async spawn() {
        throw new Error("catalog search must not spawn CLI");
      },
    });
    assert.deepEqual(paths.sort(), [
      "POST /open-apis/contact/v3/users/search",
      "POST /open-apis/im/v2/chats/search",
    ]);
    assert.deepEqual(
      page.chats.map((chat) => chat.chat_id),
      ["oc_ada", "oc_group"],
    );
    assert.equal(page.chats[0].chat_mode, "p2p");
    assert.equal(page.chats[1].chat_mode, "group");
    assert.equal(page.next_cursor, `f:g:${encodeURIComponent("g2")}`);
    const more = await listFeishuCatalogChatPage({
      query: "合伙",
      limit: 50,
      cursor: page.next_cursor,
      userToken: signedInToken(),
      fetch,
      async spawn() {
        throw new Error("catalog search must not spawn CLI");
      },
    });
    assert.equal(
      paths.filter((path) => path.includes("chats/search")).length,
      2,
    );
    assert.equal(
      paths.filter((path) => path.includes("users/search")).length,
      1,
    );
    assert.deepEqual(
      more.chats.map((chat) => chat.chat_id),
      ["oc_group"],
    );
    resetFeishuChatListCache();
  });

  it("keeps a mixed search page within the kernel option limit", async () => {
    resetFeishuChatListCache();
    const sizes = [];
    const fetch = async (url, init) => {
      const parsed = new URL(url);
      const pageSize = Number(parsed.searchParams.get("page_size"));
      sizes.push({ path: parsed.pathname, pageSize });
      const items = Array.from({ length: pageSize }, (_, index) => {
        if (parsed.pathname.endsWith("/im/v2/chats/search")) {
          return {
            chat_id: `oc_group_${index}`,
            name: `群${index}`,
            chat_mode: "DEFAULT",
            chat_status: "normal",
          };
        }
        return {
          id: `ou_${index}`,
          name: `人${index}`,
          meta_data: { chat_id: `oc_p2p_${index}` },
        };
      });
      return jsonOk({
        code: 0,
        data: { items, has_more: parsed.pathname.endsWith("/im/v2/chats/search") },
      });
    };
    const page = await listFeishuCatalogChatPage({
      query: "李",
      limit: 50,
      userToken: signedInToken(),
      fetch,
      async spawn() {
        throw new Error("catalog search must not spawn CLI");
      },
    });
    assert.equal(sizes.length, 2);
    assert.ok(page.chats.length <= 50);
    assert.equal(page.chats.length, 50);
    assert.equal(page.chats[0].chat_mode, "p2p");
    assert.ok(page.chats.some((chat) => chat.chat_mode === "group"));
    assert.ok(
      page.chats.filter((chat) => chat.chat_mode === "p2p").length <= 30,
    );
    assert.equal(page.chats[page.chats.length - 1].chat_id, "oc_group_19");
    assert.equal(page.next_cursor, "f:g:|s:20");
    const more = await listFeishuCatalogChatPage({
      query: "李",
      limit: 50,
      cursor: page.next_cursor,
      userToken: signedInToken(),
      fetch,
      async spawn() {
        throw new Error("catalog search must not spawn CLI");
      },
    });
    assert.equal(
      sizes.filter((item) => item.path.endsWith("/contact/v3/users/search")).length,
      1,
    );
    assert.deepEqual(
      more.chats.map((chat) => chat.chat_id),
      Array.from({ length: 30 }, (_, index) => `oc_group_${index + 20}`),
    );
    resetFeishuChatListCache();
  });

  it("keeps p2p hits when group search fails", async () => {
    resetFeishuChatListCache();
    const page = await listFeishuCatalogChatPage({
      query: "Ada",
      userToken: signedInToken(),
      async spawn() {
        throw new Error("catalog search must not spawn CLI");
      },
      async fetch(url) {
        const parsed = new URL(url);
        if (parsed.pathname.endsWith("/im/v2/chats/search")) {
          return {
            ok: false,
            status: 500,
            async text() {
              return JSON.stringify({ code: 99992351, msg: "busy" });
            },
            async json() {
              return JSON.parse(await this.text());
            },
          };
        }
        return jsonOk({
          code: 0,
          data: {
            items: [
              {
                id: "ou_ada",
                localized_name: { zh_cn: "Ada" },
                meta_data: { chat_id: "oc_ada" },
              },
            ],
          },
        });
      },
    });
    assert.deepEqual(
      page.chats.map((chat) => chat.chat_id),
      ["oc_ada"],
    );
    assert.equal(page.next_cursor, "f:g:");
    resetFeishuChatListCache();
  });

  it("does not treat a capped chat list as proof a name is missing", async () => {
    resetFeishuChatListCache();
    const paths = [];
    const page = await listFeishuCatalogChatPage({
      query: "合伙",
      limit: 1,
      userToken: signedInToken(),
      async spawn() {
        throw new Error("catalog search must not spawn CLI");
      },
      async fetch(url) {
        paths.push(new URL(url).pathname);
        if (String(url).includes("/im/v1/chats?")) {
          throw new Error("name search must not scan GET /chats");
        }
        if (String(url).includes("/im/v2/chats/search")) {
          return jsonOk({
            code: 0,
            data: { items: [], has_more: true, page_token: "g2" },
          });
        }
        return jsonOk({ code: 0, data: { items: [] } });
      },
    });
    assert.equal(page.chats.length, 0);
    assert.equal(page.next_cursor, `f:g:${encodeURIComponent("g2")}`);
    assert.equal(paths.some((path) => path.includes("/im/v1/chats")), false);
    resetFeishuChatListCache();
  });

  it("reads p2p chat ids from contact search payloads", () => {
    const chats = parseP2pSearchChats({
      data: {
        items: [
          {
            id: "ou_1",
            name: "Ada",
            meta_data: { chat_id: "oc_1" },
          },
          {
            id: "ou_2",
            name: "Ben",
            p2p_chat_id: "oc_2",
          },
          { id: "ou_3", name: "No chat" },
        ],
      },
    });
    assert.deepEqual(chats, [
      { chat_id: "oc_1", name: "Ada", chat_mode: "p2p", p2p_target_id: "ou_1" },
      { chat_id: "oc_2", name: "Ben", chat_mode: "p2p", p2p_target_id: "ou_2" },
    ]);
  });


  it("distinguishes a missing CLI from a signed-out CLI", async () => {
    resetLarkCliProbeCache();
    const missing = await probeLarkCli({
      now: () => 1,
      async spawn() {
        throw new FeishuApiError("Unable to start lark-cli (is it on PATH?): spawn ENOENT");
      },
    });
    assert.deepEqual(missing, { installed: false, authenticated: false });
    assert.equal(larkCliCatalogHint(missing), "probe.notInstalled");

    resetLarkCliProbeCache();
    const signedOut = await probeLarkCli({
      now: () => 1,
      async spawn() {
        return {
          stdout: JSON.stringify({ ok: true, identity: "bot" }),
          stderr: "",
          exit_code: 0,
        };
      },
    });
    assert.deepEqual(signedOut, { installed: true, authenticated: false });
    assert.equal(larkCliCatalogHint(signedOut), "probe.notSignedIn");
    resetLarkCliProbeCache();
  });

  it("caches lark-cli auth probes for about 20 seconds", async () => {
    resetLarkCliProbeCache();
    let calls = 0;
    const spawn = async () => {
      calls += 1;
      return {
        stdout: JSON.stringify({ ok: true, identity: "user" }),
        stderr: "",
        exit_code: 0,
      };
    };
    assert.equal(await probeLarkCliAuth({ spawn, now: () => 1_000 }), true);
    assert.equal(await probeLarkCliAuth({ spawn, now: () => 15_000 }), true);
    assert.equal(calls, 1);
    assert.equal(await probeLarkCliAuth({ spawn, now: () => 22_000 }), true);
    assert.equal(calls, 2);
    resetLarkCliProbeCache();
  });
});

describe("appendFeishuOpenApiParams", () => {
  it("repeats array query keys for contact batch lookups", () => {
    const url = new URL("https://open.feishu.cn/open-apis/contact/v3/users/batch");
    appendFeishuOpenApiParams(url, {
      user_id_type: "open_id",
      user_ids: ["ou_1", "ou_2"],
    });
    assert.equal(url.searchParams.get("user_id_type"), "open_id");
    assert.deepEqual(url.searchParams.getAll("user_ids"), ["ou_1", "ou_2"]);
  });
});
