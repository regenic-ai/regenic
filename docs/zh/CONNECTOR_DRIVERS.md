# 内置连接器

协议见[连接器](CONNECTOR.md)。本页是 DSH / 飞书 / Cursor 的实现笔记，不是内核分支规则。随内核发布的包在 `package.json` 声明 `regenic.plugin` 和 `contributes`，由内核从依赖里发现并只加载点名的导出。内置聊天 / Agent 渠道没有业务工单类型，省略 `subjectCatalog`。私有插件按申明式协议自己公布词表并盖 `unit_kind`。

- **English:** [../en/CONNECTOR_DRIVERS.md](../en/CONNECTOR_DRIVERS.md)
- **状态：** Phase 1
- **飞书选择器方案：** [目录页与登录态](FEISHU_CATALOG_DIRECTORY.md)

## 能力

| 驱动 | `source` | 同步 | 回复 | 新建 | 凭证 |
| --- | --- | --- | --- | --- | --- |
| `dsh-session` web，无 `session_id` | `dsh` | 全部会话 | 是 | 是 | 主机要 token 时用 `REGENIC_DSH_TOKEN` |
| `dsh-session` web，有 `session_id` | `dsh` | 那一条 | 是 | 否 | 同上 |
| `dsh-session` cli | `dsh` | 一个 mailbox | 是 | 否 | 本机 `dsh` |
| `feishu-chat` | `feishu` | 最近活跃会话，勾选的会话，或当前能看到的全部群和/或单聊 | 是 | 否 | 本机 `lark-cli` 用户登录 |
| `cursor-agent` | `cursor` | 本机 SDK 会话 | 是 | 是 | 安装时粘贴或 `CURSOR_API_KEY` |

飞书不实现 `createThread`。未声明的方法不存在。DSH web 新建立刻 `session.create` 空会话，第一条用户文本走普通回复（`session.prompt` queue）；内核会等首次 poll。Cursor 声明 `create_with_task`：桌面先开本地草稿，第一条才 `Agent.create` + `send`；内核种出站、不等首次 poll。Cursor 密钥可在安装表单粘贴，只进本机钥匙串（或 `~/.regenic/credentials/cursor`），不进安装 config。

DSH Web token 可在安装表单按安装配置，并保存在系统凭证存储中；`REGENIC_DSH_TOKEN` 仍可作为环境变量回退。飞书为 `keychain:lark-cli`；Cursor 为 `keychain:regenic-cursor:<安装 id>` 或 `env:CURSOR_API_KEY`。`oauth:HANDLE` / `app:HANDLE` 已预留，本阶段内置驱动不用。

其他连接器不内置，作为独立插件包发布，从 `REGENIC_PLUGIN_DIR`（默认
`~/.regenic/plugins`）或单个 `REGENIC_CHANNEL_PLUGIN` 路径加载，使用同样的
`regenic.plugin` 清单。可用插件见[连接器目录](CONNECTOR_CATALOG.md)。

## kind 映射

DSH：

| 原生事件 | `kind` |
| --- | --- |
| `user/message` 且 `source.kind=user` | `user` |
| `assistant/message`（文本） | `assistant` |
| 插件注入的 `user/message` | `system` |

Cursor 本机 Agent：

| 原生事件 | `kind` | `type` |
| --- | --- | --- |
| 用户句 | `user`（出站，便于和本机回写对上） | `message` |
| 助手句，含进行中的增量 | `assistant` | `message` |
| thinking / tool / shell / 未知类型 | `system`，带原生类型和有限载荷 | `activity` |
| Agent 仍在跑 | `system` + `activity: working`，回合带 `synthetic: true` | `thread_status` |

Cursor：

线程 id：`cursor:<agent_id>`。只用官方 `@cursor/sdk` 在本机跑会话，形状对齐 [cursor/cookbook `sdk/coding-agent-cli`](https://github.com/cursor/cookbook/tree/main/sdk/coding-agent-cli)：Inbox 新建的第一条任务立刻 `Agent.create` + `send`，不进队列。后续回复只有 Agent 空闲时才 `Agent.resume` 再 `send`。两套时钟：**接单**是秒级——发给桌面的 HTTP 在 `create` / `resume` / `send()` 开工后就返回，不能干等 `run.wait()`，否则 Chromium 会超时并误报连不上本机服务。桌面 120 秒超时只覆盖这段开工（含冷启动 `resume`），不是整场任务。**完成**可以数小时：轮询用 `Agent.listRuns` + `Agent.messages.list` 看 `thread_status` + `activity: working`，并把进行中的助手增量、思考和工具调用一并入库。`run.conversation()` 要等这次 run 结束才返回，观察进行中的会话时不要调用它。不要为了看进度去 `resume`，也不要对 ACTIVE / CREATING（含内存里还没 `wait()` 完的 live run）`force` 跟发。忙时的跟发写入 `~/.regenic/cursor-pending-sends.json`（文件里不放 API key），等观察到 IDLE 之后再每次只冲一条：poll 先组好本页（含上一轮 `ended`），或后台 `pumpRun` 结束。观察保持只读，避免把状态机往前推。后台 `wait()` 只防泄漏，不是完成真相；sidecar 退出后再打开只 poll。点同步会扫本机 SDK 库存。消息时间按会话顺序用本次拉取时刻错开，不用 `Agent.createdAt`，避免后续回合挤到第一条旁边。不爬编辑器 Chat 历史，也不接 Cloud Agents。安装表单有 **默认模型**（SDK 必填，默认 `composer-2.5`）。能力按会话 Agent 声明：`await_reply`、`list_title: "prompt"`、`create_with_task`、`create_mcp`、`hold_while_working`。执行器声明 `client_tools`、`output_proven: false`。没有官方提问卡，所以不声明 `prompts`。测速用 `REGENIC_CURSOR_API_BASE`。

飞书：

| 原生消息 | `kind` |
| --- | --- |
| `sender_type=user`，`msg_type` 为 `text` / `post` / `image` / `file` / `audio` / `media` / `merge_forward` | `user` |
| `sender_type=app`（或 `bot`），同上 | `assistant` |
| 卡片和其他 `msg_type` | 丢弃 |

## 飞书

线程 id：`feishu:<chat_id>`。`merge_forward`（合并转发）仍是这一条历史里的一条记录：正文用载荷里的标题，载荷已经带上的子消息按原顺序附在后面；没有可读正文时记「聊天记录」。不另开请求去拉子消息列表。卡片和其他未识别类型仍然丢弃。登录仍用 `lark-cli`。拉历史用进程内 HTTP，带钥匙串里的 `user_access_token`；读不到 token 再回退 `lark-cli api --as user`。图片和文件先走 `im/v1/messages/:id/resources/:file_key`；用户 token 的 HTTP 常常返回 JSON 而不是文件字节，这时回退到 `lark-cli im +messages-resources-download`。富文本 post 里的 `img` 一并收下。已同步过的会话会再倒序拉最近一页，补上以前丢掉的媒体；若当时只落下空占位（只能看见 `image.png` 文件名），再拉一次并用 `revise` 写入真实字节。Inbox 预览图片上限 8MB，`octet-stream` 也会按魔数认成 PNG/JPEG/GIF/WebP。新会话和还在从旧往新翻的会话，先倒序取最近一页，再排队回填更早的。每页最多 50 条。会话列表首页缓存约 2 分钟，按 cursor 分页。每条记录带上群名或单聊对方、`group` / `direct`、以及发送者姓名。群里 `@` 用消息自带的 `mentions[]` 写成可读人名；`@所有人` 也在这一步翻译。发出去的正文里，`<at user_id="open_id">名字</at>`（弯引号也认）译成富文本 post 的 `at` 节点，飞书才会真正 @ 到人。从会话里抄来的 `@名字`，只有在本群成员名单已经翻完、且这个名字只对上一个人时才同样译成 @；名字可以含空格，按最长的成员名匹配。重名、对不上、名单没翻完，或成员列表读失败，都保持原文。只有 `@所有人` 会 @ 全员。邮件地址不会被当成提及。搜不到的发送者再走 `contact +search-user`。表单浏览走进程内 HTTP `GET /im/v1/chats`（`ByActiveTimeDesc`）；群查找走 `POST /im/v2/chats/search`，单聊查找走 `POST /contact/v3/users/search`（`has_contact`）。不收 token，也不用手贴 `oc_…`。默认跟最近活跃会话；全量同步需明确选择。安装后可以改范围。

## 安装前置

引擎页始终能打开安装弹层。必填前置未就绪时主按钮写「设置」，表单提交仍挡住。步骤写在 `installCatalog().setup_steps`，由用户做，内核只探测。

| 驱动 | `ready` 为 false 时 | 该跑什么 |
| --- | --- | --- |
| `dsh-session` web | PATH 上没有 `dsh` | 先让终端能跑 `dsh`，再 `dsh web --port 3080` |
| `dsh-session` web | 有 `dsh`，3080 没起来 | `dsh web --port 3080` |
| `dsh-session` cli | 本机 `dsh` | 终端能跑 `dsh` |
| `feishu-chat` | PATH 上没有 `lark-cli` | `npx @larksuite/cli@latest install`（[lark-cli](https://github.com/larksuite/cli)） |
| `feishu-chat` | 有 CLI，用户未登录 | `lark-cli config init`，然后 `lark-cli auth login --recommend` |
| `cursor-agent` | 没密钥 | 在安装表单粘贴 Cursor API key，或设 `CURSOR_API_KEY` |

飞书 token 留在系统钥匙串。二进制不在 PATH 上时，可用 `REGENIC_LARK_CLI`。
