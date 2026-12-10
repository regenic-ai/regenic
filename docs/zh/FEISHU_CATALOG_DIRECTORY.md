# 飞书安装选择器：目录页与登录态

- **状态：** 已落地。[#474](https://github.com/regenic-ai/regenic/pull/474) 把选择器改成一页一次请求；[#463](https://github.com/regenic-ai/regenic/issues/463) 已关闭。本页覆盖 [#477](https://github.com/regenic-ai/regenic/issues/477)、[#478](https://github.com/regenic-ai/regenic/issues/478)。
- **日期：** 2026-12-10
- **相关：** [连接器](CONNECTOR.md) · [内置驱动](CONNECTOR_DRIVERS.md) · [桌面端](DESKTOP.md)
- **范围：** `@regenic/feishu-connector` 内部。不改内核 catalog 契约，不给飞书加内核或桌面分支。

## 1. 第一性原理

安装飞书时，人要决定的是「这个连接器跟哪些会话」。飞书并不提供一份稳定的「我的全部会话」快照。它提供三件不同的事：

1. **按最近活跃列出我加入的会话。** 这是浏览。第一页就是「我最近在用的那些」。
2. **按关键词搜索我可见的群。** 这是查找群。它不是列表的过滤器。
3. **按关键词搜索我聊过的人，结果里带单聊 `chat_id`。** 这是查找单聊。它也不是列表的过滤器。

产品意图必须先于缓存策略。三种同步范围里，只有「自选会话」需要选项加载：

| 范围 | 人要完成的事 | 选择器要不要目录 |
| --- | --- | --- |
| 最近活跃（默认） | 保存即可 | 否 |
| 全部会话 | 确认「会跟当前能看到的全部」 | 否。走完目录是后台同步的事 |
| 自选会话 | 认出自己知道的那几个，勾上，保存 | 是。首页 + 按名查找 + 再翻一页 |

成功标准：打开「自选」立刻看到能认出来的会话；输入名字是一次查找，不是一次普查；保存不被目录爬取挡住。一份五分钟前拼完的 40 页数组，并不比刚拉到的第一页更有用。

## 2. 分层，互不代替

每一层只回答自己的问题。飞书的列表语义、搜索语义、DPoP 刷新，都不得泄漏到内核或桌面。

```text
桌面     通用选择器：一页、不透明 cursor、已选保留、未完成不说「没有」
内核     POST /v1/me/engine/catalog-options；单次 8s 期限；不按连接器名分支
飞书连接器  把「浏览 / 查找 / 已登录？」译成飞书 API 与本地凭证
lark-cli  登录、DPoP、把轮换后的 token 写回钥匙串
飞书 OpenAPI  列表页、搜索页、token 对错
```

| 层 | 允许知道 | 不许知道 |
| --- | --- | --- |
| 桌面 | `dynamic_options`、`query`、`cursor`、`next_cursor` | `oc_`、`page_token`、lark-cli、40 页、飞书错误码 |
| 内核 | 8s 是**一次**选项请求的上限 | 飞书、CLI、token、目录是否完整 |
| 飞书连接器 | 飞书列表 / 搜群 / 搜人、身份、页缓存 | 内核期限的数值政策、桌面如何画「继续查找」 |
| lark-cli | 用户登录与刷新 | 安装表单、同步 census |
| 飞书 | 这一页有哪些会话、这次 token 能不能用 | Regenic 的选择器或同步 |

已有契约已经够用，见 [连接器 · 类型化表单](CONNECTOR.md)：

- `listCatalogFieldOptionsPage`：来源原生分页与搜索，cursor 对壳层不透明。
- `listCatalogFieldOptions`：兼容整表。飞书若仍被 GET 打到，只回首页，不再普查。
- `probeCatalog`：引擎页前置（装没装 CLI、登没登录）。选项加载不复用这条探测。
- `loadConnectorOptions` 的 8s：交互请求要么在期限内交出能用的一页，要么明确失败。不为飞书放宽，也不在内核里特判飞书。

连接器内部再拆两条车道，避免选择器预算污染同步：

- **交互：** 安装/编辑弹层的一页或一次搜索。
- **同步：** `selection=recent` 的首页发现，`selection=all` 的分页 census。二者可以读同一份**页缓存**，但刷新与超时各走各的。

## 3. 飞书 API 事实（2026-12）

对照 [larksuite/cli](https://github.com/larksuite/cli) 的 shortcut 源码、官方 OpenAPI，以及已登录 UAT 的本机实测。公开文档与 user token 行为不一致的地方，以 CLI 源码和 user 身份为准。CLI 仓库是 shortcut 的权威：每个 `+` 命令都写明自己打哪条 HTTP。

### 3.1 浏览：`GET /open-apis/im/v1/chats`

- 身份：`user_access_token`。限流 50 次/秒、1000 次/分钟。
- `page_size` 1–100。`page_token` 不透明，表示同一次走页的下一页，不是稳定偏移。
- `sort_type=ByActiveTimeDesc`：最近活跃在前，适合选择器首页。官方写明这个排序会变：翻第二页时，原来第 11 名的群可能因新消息排到第一，从而被漏掉。因此**不能把多页拼成一份可搜索目录**。
- `types=group,p2p`（user）：同时返回群和单聊。公开文档仍写「不含单聊」；`lark-cli im +chat-list` 与本机 UAT 均证明 user 身份可用。`tenant_access_token` / bot 不能列单聊。
- 群名和单聊对方名都在列表里。选择器不必为补名再打通讯录。
- 本机一页 50 条：约 0.8s，有名称，`has_more=true`。

`lark-cli im +chat-list` 就是这个接口。连接器热路径继续进程内 HTTP + 钥匙串 UAT，不经过 CLI 进程池。

### 3.2 查找：`POST /open-apis/im/v2/chats/search`

- `lark-cli im +chat-search` 走这条。官方建议用它替代 `GET /open-apis/im/v1/chats/search`。
- `query` 最长 64 字；拼音、前缀、多语种。空或超长返回空页。
- **只搜群，不含单聊。** 本机搜「群」一页 20 条约 1.1s，`chat_mode` 为 `DEFAULT`（普通群），没有 p2p。
- `filter.search_types` 限制为 `private`、`public_joined`、`external`。默认可见范围包含未加入的公开群，那些不能当作「我要同步的会话」。
- 空结果不要回退去扫 `GET /chats`。列表不是搜索。CLI 技能也禁止这种回退。
- 解析时把 `DEFAULT` 当成 group。现有 `parseChat` 只认 `group` / `p2p`，不改会丢掉搜索结果。

### 3.3 查找单聊：`POST /open-apis/contact/v3/users/search`

- `lark-cli contact +search-user` 走这条。源码：`shortcuts/contact/contact_search_user.go`。
- 仅 user 身份。`query` 最长 50 字；`page_size` 1–30。CLI **不会自动翻页**，`has_more=true` 表示收窄关键词，不是「再要一页目录」。
- `filter.has_contact=true`（CLI `--has-chatted`）：只返回聊过的人。命中项的 `meta_data.chat_id` 就是单聊 `oc_…`，CLI 对外叫 `p2p_chat_id`。空表示从未私聊过，不能当作可同步会话（连接器也不实现 `createThread`）。
- 本机 `--has-chatted` 一页 10 条：约 1.3s，10 条都有 `p2p_chat_id`。
- 需要 `contact:user:search`。当前 `lark-cli auth login --recommend` 的用户 token 已带此 scope；刷新失败按普通 token 错误处理，不要为此另开 CLI。
- 同名会返回多人。选择器列出所有带 `p2p_chat_id` 的项，让人勾，不要擅自取第一条。

已知 `open_id`、只缺 `chat_id` 时，CLI 用 `POST /open-apis/im/v1/chat_p2p/batch_query`（`shortcuts/im/helpers.go` `resolveP2PChatID`）。选择器按名字找人时不必先搜人再 batch_query：搜索响应里已经有 `chat_id`。

### 3.4 登录态

| 动作 | 权威 | 说明 |
| --- | --- | --- |
| 当前是谁 | `~/.lark-cli/config.json` | 已有 `readLarkCliIdentity`：`app_id` + `user_open_id` + `brand` |
| 有没有 UAT | 系统钥匙串 `lark-cli` / `appId:userOpenId` | 已有 `readPlatformKeychainSecret` |
| 这次请求能不能用 | 飞书 HTTP 的成败 | `99991663` / `99991668` / `99991677` 才是 token 失效 |
| 刷新并写回 | `lark-cli auth status --verify` | 本机登录是 DPoP。连接器不得自己打 `authen/v1/refresh_access_token`，否则没有 DPoP 证明，也写不回轮换后的 refresh_token |

`99991679` 是 user token **scope 不足**，刷新无效。不得再放进 `isFeishuTokenError`。

`probeCatalog` 仍可 spawn `lark-cli auth status`，用来区分「没装 CLI」和「没登录」。那是引擎页前置，20 秒缓存够用。选项请求禁止走这条路径。

### 3.5 看过、明确不用的接口

来源仍是 [larksuite/cli](https://github.com/larksuite/cli) 的 `im` / `contact` shortcut 表。这些接口解决的是别的工作，不能替代上面三条。

| 接口 / shortcut | CLI 源码里干什么 | 为什么不进选择器 |
| --- | --- | --- |
| `GET /im/v1/chats/search` | v2 的旧版 | CLI `+chat-search` 已改打 v2。不要双栈。 |
| `POST /im/v1/messages/search`（`+messages-search`） | 跨会话搜**消息**，再 `messages/mget` + `chats/batch_query` 补上下文 | 人要的是会话，不是某句正文。需要 `search:message`，一次请求太重。 |
| `POST /im/v1/chats/batch_query` | 已知最多 50 个 `chat_id` 补名字 | 给已选会话补名可以，不能当目录或搜索。 |
| `GET /im/v1/chats/:id` | 已知一个 id 取详情 | 同上。连接器 `getChat` 已用。 |
| `+feed-shortcut-list` | 用户钉在侧栏的会话 | 置顶 ≠ 最近活跃。 |
| `+feed-group-list` / `list-item` | 会话标签 | 不是目录。 |
| `GET /search/v1/user` | 旧「搜索用户」 | 官方不推荐；没有 `p2p_chat_id`。 |
| `POST /directory/v1/employees/search` | 管理员搜员工 | 身份和可见范围都不是「我聊过的人」。 |
| `POST /im/v1/chat_user_setting/batch_get_mute_status` | CLI `--exclude-muted` 的客户端过滤 | 安装选择器不要默认丢掉免打扰会话，人仍可能要同步它们。 |
| `lark-cli im +chat-list --page-all` | 同一 list 接口的自动翻页 | 把 8s 期限又变成普查。连接器自己按页缓存。 |

浏览没有第三条路：飞书客户端的「最近会话」在 OpenAPI 里就是 `GET /chats` + `ByActiveTimeDesc`。CLI 技能把「列出我的最近会话」写成 `+chat-list --sort active_time`。

## 4. 现在错在哪

[#474](https://github.com/regenic-ai/regenic/pull/474) 已经把桌面改成一页一次请求。连接器仍把飞书的列表、搜群、搜人变回「一份数组」：

- 缓存键是 `all:{types}:p40` 或 `recent:{types}`。只有 `has_more=false` 的普查能被选择器复用。打开「自选」本身从不写入那份普查。
- 浏览和查找都打 `GET /chats`。查找没有命中就继续翻，最多 40 页，或直到内部预算用尽。这是在用列表冒充搜索。
- 选项路径先 `probeLarkCli`（最多 2s），token 距过期不足 2 分钟再 `auth status --verify`。选择器把共享刷新的 CLI 超时截成 2s；同步若撞上同一份 `refreshing`，会跟着这次短尝试走。内存 token 也不按身份分区。

内核 8s 外壳是对的。失败来自把探测、刷新和普查塞进一次交互请求。

## 5. 产品映射

人在选择器里的动作，对应飞书的哪一条 API，由连接器决定。桌面只发 `query` 空或不空。

| 人的动作 | 连接器 | 飞书 |
| --- | --- | --- |
| 打开「自选会话」、不输入 | 一页浏览 | `GET /chats?sort_type=ByActiveTimeDesc&types=…&page_size=50` |
| 点「加载更多」 | 同一浏览的下一页 | 同一接口 + 上次的 `page_token` |
| 输入群名 | 一次查找 | `POST /im/v2/chats/search`，`search_types` 仅已加入的群 |
| 输入单聊对方名 | 一次搜人 | `POST /contact/v3/users/search`，`has_contact=true`，只用带 `p2p_chat_id` 的行 |
| 群和单聊都勾了，再搜 | 群搜与人搜**并行**，按 `chat_id` 去重 | 两条语义，一次响应。人在前（最多 30）、群填满剩余，整页截到内核 `limit`。本页没放下的群走「继续查找」，不要跳到飞书下一页。命中太多是结果，不是「无法加载」。只想搜群就取消勾选单聊。任一侧失败而另一侧有结果时仍返回结果，并保留失败侧 cursor 或错误，不要整页 502 |
| 搜完仍有下一页 | 返回 `next_cursor`，文案是「继续查找」 | 群搜用飞书 `page_token`；人搜的 `has_more` 在 CLI 语义里是「收窄关键词」，不要伪装成目录下一页 |
| 未登录 | `missing_credentials` | 不发飞书请求 |

未完成的查找不得显示「没有匹配项」。没有 `next_cursor` 的空页才是没有。已勾选的会话始终可选；只有名字匹配时才出现在搜索结果里。

## 6. #477 页缓存，不是普查缓存

进程内目录是 **cursor 页**，选择器和同步共用。键：

```text
identity(app_id + user_open_id)
  + kinds (group / p2p / 二者)
  + sort_type
  + page_size
  + page_token   // 首页为空
```

规则：

1. 首页 TTL 约 2 分钟，过期后 stale-while-revalidate：先返回旧首页，再后台刷新。这就是「最近活跃」。`listRecentChats` 读同一份首页，不要再平行打「群 50 + 单聊 50」形成另一把键。
2. 后续页按自己的 `page_token` 缓存，短 TTL。只服务「加载更多」和同步的下一页。不把它们拼成搜索索引。
3. `complete` 只表示这一次走页收到 `has_more=false`。达到 `CATALOG_CHAT_PAGES` 是上限，不是目录完整，也不得当成「这个名字不存在」。
4. 被 deadline 截断的半页继续不写。写进去会把没走到的会话藏到 TTL 结束。
5. 同步 `selection=all` 仍是「先群 100、再单聊 50」。那是另一组 `kinds` / `page_size`，键不同。共享的是相同键的那一页，不是一份假全集。
6. `listCatalogFieldOptions`（GET）若仍被调用：返回首页。禁止再调 `listAllChats(40)`。
7. 群搜、人搜各自按 `(identity, query, filter, page_token)` 短缓存；与列表页不是同一份图。人搜没有稳定「下一页」时，不要把 `has_more` 写成列表 cursor。

页缓存只活在连接器进程里。不落 SQLite。安装选择器不是同步权威，也不需要跨重启的目录索引。

## 7. #478 请求本身就是登录态

选项路径的凭证顺序：

1. 读当前 identity（config.json）。没有 → `missing_credentials`。不 spawn CLI。
2. 内存里该 identity 的 token 仍在 `expires_at` 之前 → 直接打飞书。禁止再 `probeLarkCli`，禁止因「还剩不到 2 分钟」主动 refresh。
3. 内存没有、钥匙串有 → 读入内存，打飞书。
4. 钥匙串也没有 → `missing_credentials`。
5. 飞书返回 `99991663` / `99991668` / `99991677` → 对该 identity 启动**一次**共享刷新：`lark-cli auth status --verify`，超时用同步预算（约 15s），写回后 HTTP 再试一次。仍失败 → `missing_credentials`。
6. 瞬时 HTTP 失败继续抛错，不退回 CLI 进程池。无 token 也不为了列会话去占 Lark slot。

刷新的进程内状态按 `app_id + user_open_id` 分区。两份登录不得共用 `cached` 或 `refreshing`。

交互调用可以在 2s 后停止**等待**刷新。这个等待上限不得写进共享 spawn 的 `timeout_ms`，也不得取消那份 promise。同步撞上同一份刷新时，等到 CLI 自己结束。

`createLarkUserTokenSource({ refreshTimeoutMs: 2000 })` 这种按调用方截断共享刷新的做法删除。交互与同步可以是两个 source 实例，但刷新表是按身份共享的。

## 8. 明确不做

- 提高内核 8s 期限，或在 `loadConnectorOptions` 里特判飞书。
- 打开表单就在后台爬 40 页。
- 把期限截断的半页、或 40 页上限，当成完整目录去搜。
- 查找失败后回退扫 `GET /chats`。
- 连接器自己 refresh OAuth（DPoP 与钥匙串归 CLI）。
- 为单聊名字建立本地搜索索引或永久表。
- 桌面认识 `p:` / `c:` / `s:` 游标格式。连接器可换游标，壳层只原样回传。
- 把 `probeCatalog` 的 CLI 探测删掉。引擎页仍需要「没装 / 没登录」两档文案。

## 9. 落地顺序

先 #478，再 #477。选项请求里若仍先跑 CLI，页缓存的命中率会被探测和抢刷新污染。

**#478**

- `listFeishuCatalogChatPage` / `listFeishuCatalogChats` 不再先 `probeLarkCli`。
- token 与 in-flight refresh 按 identity 分区；交互等待与 CLI 超时分开。
- `TOKEN_CODES` 去掉 `99991679`。
- 测试：热路径零次 `auth status`；无 token 零次 CLI；2s 放弃等待后同步仍能完成同一次 verify；两个 identity 不串 token。

**#477**

- `listChats` 写入并读取 cursor 页缓存。
- 有 `query` 且包含 group → `POST /im/v2/chats/search`。包含 p2p → `POST /contact/v3/users/search`（`has_contact`）。二者可并行。
- 不要用 CLI 子进程跑 `+chat-search` / `+search-user`；与拉历史一样走 HTTP + 钥匙串 UAT。
- `listRecentChats` 与选择器首页合并。
- GET 整表不再普查。
- 测试：TTL 内再打开「自选」不打飞书；「加载更多」复用已缓存 token、未缓存的仍请求；冷搜索一次远程搜索页并带回 cursor；40 页上限不能证明名字不存在；同步与选择器对同一键读同一页。

落地后改 [内置驱动 · 飞书](CONNECTOR_DRIVERS.md)：表单浏览走 HTTP `GET /chats`，群查找走 `POST /im/v2/chats/search`，单聊查找走 `POST /contact/v3/users/search`，不再写「表单用 `+chat-list` 列出」。会话列表「约 30 秒缓存」改为首页约 2 分钟、按 cursor 分页。

## 10. 验收（产品）

- 已登录时，打开「自选会话」在 8s 内出现第一页，不出现「无法加载选项」。
- 勾选首页任一会话后即可保存，不必等后续页。
- 搜一个不在首页的群名，一次暂停内出现结果或「继续查找」，不要空转半分钟。
- 搜一个聊过的人，一次暂停内出现对应单聊，不依赖首页是否已加载。
- 搜一个不存在的名字，在搜索页走完后才显示「没有匹配项」。
- 未登录时选项失败得快，文案仍是登录，不先卡在 CLI。
- 「最近活跃」「全部会话」仍然不加载 `chat_ids`。

## 11. 探索验证

不进 CI。对照旧路径（先 `probeLarkCli`，再最多 40 页 `GET /chats`，按名扫 list）和当前路径。合成延迟用 2026-12 已登录 UAT：list 约 0.8s，群搜约 1.1s，人搜约 1.3s，`auth status` 约 0.4s。

```sh
pnpm --filter @regenic/feishu-connector bench:catalog
pnpm --filter @regenic/feishu-connector bench:catalog -- --live --query 群
```
