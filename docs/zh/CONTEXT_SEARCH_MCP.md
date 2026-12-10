# 对话上下文检索 MCP

Context Search MCP 让 Cursor 和其他 MCP 客户端直接从 Regenic 检索已授权的对话上下文。它返回有界对话窗口，而不是孤立的搜索摘要，并保留 Agent 引用证据和安全续读所需的定位信息。

## 构建与配置

构建本地 CLI：

```powershell
pnpm --filter @regenic/local-cli... build
```

在 MCP 客户端中加入以下 stdio server，并替换代码路径、API 地址和 key：

```json
{
  "mcpServers": {
    "regenic-context-search": {
      "command": "node",
      "args": [
        "C:\\path\\to\\regenic\\packages\\local-cli\\dist\\main.js",
        "context-search-mcp",
        "--base-url",
        "http://127.0.0.1:4370"
      ],
      "env": {
        "REGENIC_PERSONAL_API_KEY": "<personal API key>"
      }
    }
  }
}
```

服务只接受 HTTPS 或回环 HTTP。只有本地 Personal API 未要求 key 时才能省略该环境变量。

## 工具

### `search_conversations`

搜索当前已授权文本，并把每个命中扩展为有界对话窗口。默认只搜普通应用。Agent / 执行器会话（包括以前让执行器回答时产生的对话）不会混进来。需要时传 `app_class`：`app`（默认）、`agent` 或 `all`。

```json
{
  "query": "上次选中的人都回复了吗？",
  "limit": 10,
  "filters": {
    "sources": ["slack"]
  },
  "context": {
    "before": 4,
    "after": 4,
    "reply_depth": 8,
    "max_messages": 40
  },
  "locale": "zh-CN"
}
```

结构化结果包含：

- 对话的 `thread_id`、`read_epoch`、标题和渠道名称；
- 被搜索命中的 `anchor_event_ids`；
- 每条消息的 `event_id`、来源原生 `external_id`、`content_hash`、发送者、时间和完整选中正文；
- `parent_external_id` 和已解析的 `reply_to_event_id`；
- `selection_reason`：`hit`、`neighbor` 或 `reply_target`；
- `truncated` 以及 `continuation.before`、`continuation.after` 和 `continuation.gaps`；
- 后续命中页的 `has_more`、`next_cursor`、`exhausted`，以及可选的 `result_limit`；
- 检索降级状态和有界完整性元数据。

每次调用只返回一页（`limit`，最多 20）。`has_more` 为真时，用同一组 query、sort、filters、kind、`app_class` 和 context，并把 `next_cursor` 作为 `cursor` 再调一次。newest / oldest 可以一直翻到 `exhausted`。relevance 在前 100 条停，`result_limit` 标明这个上限。`cursor` 当作不透明字符串。游标因结果变化被拒绝时，去掉 cursor 重新搜索。

### `read_conversation_window`

根据 `search_conversations` 返回的 continuation 读取被省略的上下文。`thread_id` 和 `read_epoch` 必须来自同一个会话结果。

读取 `before` 或 `after` 时传入对应边界和方向。读取内部 gap 时，从 `gap.after` 向后读取，并把 `gap.before` 作为 `until`：

```json
{
  "thread_id": "slack:C123",
  "read_epoch": "authorized:...",
  "direction": "after",
  "boundary": {
    "occurred_at": "2026-10-24T08:00:00.000Z",
    "event_id": "event-before-gap"
  },
  "until": {
    "occurred_at": "2026-10-24T09:00:00.000Z",
    "event_id": "event-after-gap"
  },
  "limit": 40,
  "locale": "zh-CN"
}
```

如果底层对话已经变化，Regenic 会拒绝过期的 `read_epoch`。此时应重新调用 `search_conversations`，不能把新旧证据混合使用。

## 执行器运行端点

自动化规则跑任务时不需要 stdio 服务。规则打开上下文、且本地执行器能挂 MCP 时，Regenic 在个人 API 上提供 streamable HTTP 端点：

```text
POST http://127.0.0.1:4370/v1/agent/context/mcp
Authorization: Bearer <凭据>
```

- **运行令牌**（`rgc1.…`）：只对一次运行有效。Cursor 等在创建会话时接受 MCP 配置的执行器会自动以 `regenic-context` 挂上。
- **Agent 密钥**（`rgk1.…`）：给从配置文件加载 MCP 的 DSH 用。Regenic 在 `$DSH_HOME/cordis.patch.yml`（默认 `~/.dsh`）里写入 `regenic-context`（位于 `# BEGIN regenic-context` / `# END regenic-context` 标记之间）。用这个密钥时，每次调用都要带 `AGENTS.md` 里给出的 `run_id`。文件无法安全修改时 Regenic 不动它，改为推送会话记录。写入后 Regenic 最多等 5 秒，确认 DSH 已重新加载并列出工具；没等到的话，这次运行改为推送会话记录，之后的运行再由 Agent 自己查。密钥由数据目录里的 `.regenic-agent-context-secret` 生成，内核重启后不变，DSH 配置也不用重写。

两种凭据都只读，只在运行处于 `running` 或 `waiting_human` 且不超过 24 小时时有效；带 `Origin` 头的请求一律拒绝；需要开启个人 API。

工具：

| 工具 | 用途 |
|---|---|
| `read_task_conversation` | 读取本次任务所在会话、任务消息前后的记录（`before`、`after`，可选 `event_id`）。先调这个。 |
| `read_conversation_window` | 用返回的边界继续往前、往后或在缺口之间读，同上文。 |
| `search_conversations` | 检索全部会话。每次一页（`limit` 最大 20），`has_more` 时用 `next_cursor` 续页。命中可能是别人的事，使用前先确认。 |

每次调用都记在本次运行上，桌面端会话里显示为“Agent 查阅了 N 次会话记录”。

## Agent 使用原则

1. 搜索命中只是上下文锚点，不是完整答案。
2. 每条事实引用都应保留 `event_id` 和 `content_hash`。
3. 当 `has_more=true` 时，用 `next_cursor` 继续翻命中页，再下结论。
4. 当 `truncated=true` 且省略部分可能影响答案时，继续读取 continuation。
5. 不能把“对话中没有搜索到”解释成业务事实不存在。
6. 面向客户输出当前状态前，仍须查询已授权业务系统。

该 MCP 只提供只读上下文工具，不会授予新权限、执行业务查询、批准草稿或发送消息。
