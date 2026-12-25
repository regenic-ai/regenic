# RFC 0009 — 记录类、线程面与托管执行

- **状态：** Accepted
- **English:** [../../en/rfcs/0009-work-orchestration.md](../../en/rfcs/0009-work-orchestration.md)
- **依赖：** RFC 0004、RFC 0005、RFC 0008、连接器协议
- **相关：** [消息编排](../MESSAGE_ORCHESTRATION.md) · [连接器](../CONNECTOR.md) · [执行器](../EXECUTOR.md) · [桌面端](../DESKTOP.md)

## 1. 问题

个人控制台要接入 N 个渠道，并在「普通消息 / Agent 消息 / 工单」上做托管处理。若把人聊或 Agent 标在**连接器安装**上，一个飞书安装里的群聊、机器人和审批会互相踩踏，最终退化成按渠道名分支。

执行引擎（DSH、Cursor、内部 Agent OS）也不能焊进内核：公开构建不得依赖私有项目。

## 2. 目标

1. 分类落在**记录**和**内核投影**上，不落在连接器安装。
2. 连接器只翻译到封闭 `record_class`；未知原生类型隔离，不得默默当成 `message`。
3. `WorkItem` 由策略从记录/线程投影，不是第三种消息。
4. 执行走 `TaskExecutor` 插件。内核只认端口，不 import 私有 HTTP。
5. 列表成员仍是当前工作；**显不显示**是另一层 `conversation_prefs.hidden`，不由 WorkItem 状态或 tombstone 推导。排序可在 `attention` 与置顶 + 最近活动之间切换。

## 3. 非目标

- 在本系统实现 DAG / Skill 图 / 模型路由。
- 把私有 Agent OS 写进默认开源树。
- 团队 Jira：项目集、冲刺、多人指派。
- 改 `IngestBatch` schema_version。

## 4. 分层

含义从 wire 上按固定步骤剥下来。L0 只懂一种协议。L2 是 N 个渠道的共同点。L5 可有可无。L6 是插件。

```text
L0 协议插件     ChannelConnector / ChannelDriver / Egress
                只懂飞书 / Slack / 私有插件 / DSH 的 wire
L1 信封         IngestRecord
                身份、时间、作者、正文、幂等
L2 记录类       utterance | task | status | prompt
                N 渠道的共同点
L3 发言者       仅 utterance：kind + direction
                user | assistant | system
L4 线程面       chat | agent | ticket
                内核投影；记录可提示，安装不可当 lane
L5 处理         策略才开 WorkItem（可有可无）
L6 执行         TaskExecutor 插件
                DSH / Cursor / 私有插件；内核只认端口
```

三层测试互不 import 渠道名：连接器锁 L1/L2，内核锁 L4/L5，执行器锁 L6。

| 层 | 负责 | 禁止 |
| --- | --- | --- |
| L0 | 原生 API、凭证、流游标、wire 类型 | 写 Event / Blob；把**安装**标成人聊或 Agent |
| L1 | `source` + `external_id`、`occurred_at`、作者、正文、内容哈希 | 把渠道原生 id（`om_`、`rpcId`）送进内核 |
| L2 | 由 `IngestRecord.type` 映射的封闭 `record_class` | 未知原生类型默默当成 `message` |
| L3 | 仅 `utterance` 上的 `kind` / `direction` | 把 `task` / `status` / `prompt` 当成发言者 |
| L4 | 由 task 头、`await_reply` / prompts 或 hint 投影 `thread_facet` | 内核或桌面写 `if (source === "dsh")` |
| L5 | `task` 或 Recipe 命中时开/更新 WorkItem | 第三种消息；绑定的执行会话再占一行 |
| L6 | 经 `ExecutorContext` 做 `start` / `resume` / `status` | 把私有运行时 import 进 `@regenic/domain` 或默认桌面 |

同一飞书安装上的三条原生事实：

| 原生事实 | L2 | L3 | L4 | L5 | L6 |
| --- | --- | --- | --- | --- | --- |
| 单聊里的人 | `utterance` | `user` | `chat` | 无，除非 Recipe 命中 | — |
| 群里的机器人 | `utterance` | `assistant` | `chat` | 无 | — |
| 审批 / 工作单元 | `task` | — | `ticket` | WorkItem | Recipe 允许则走执行器 |

Agent 与状态：

| 原生事实 | L2 | L3 | L4 | L5 | L6 |
| --- | --- | --- | --- | --- | --- |
| DSH 用户回合 | `utterance` | `user` | `agent` | 可选 Recipe | Recipe 指定则 `dsh` |
| DSH `working` | `status` | — | 不进列表脸 | 更新已绑定 Run | — |
| mux / 活问题 | `prompt`（不入库为 Event） | — | `agent` | `waiting_human` | 答完 `POST /v1/me/conversations/prompts` 再 resume |

`assistant` 发言和 `thread_status` **不得一律** `current_work`。列表成员仍是当前工作。WorkItem 是这条线程上的额外处理，不是另一行 inbox。

## 5. 记录类

```ts
type RecordClass = "utterance" | "task" | "status" | "prompt";
```

| 值 | 含义 | 入库 |
| --- | --- | --- |
| `utterance` | 有人说了一句（人话或助手话） | Event |
| `task` | 带生命周期的工作单元 | Event |
| `status` | 对端不可见劳动 / `working` | Event（不进列表脸） |
| `prompt` | 活的待决决策 | 不入库（RFC 0008） |

从现有 `IngestRecord.type` 映射：`task` → `task`；`thread_status` → `status`；`prompt` → `prompt`；`message` / `thread_reply` / 缺省 → `utterance`。未知原生类型不映射成 utterance，也不开 WorkItem。连接器可在 surface 上提示 `thread_facet`，不得把安装标成一种 lane。

`match` 全空的 Recipe 不命中任何主体。至少要有 `thread_id`、`unit_kind`、`source`、`record_class`、`thread_facet` 之一。`unit_kind` 是连接器盖在记录上的不透明工单类型，不是 `record_class`，也不是 RFC 0003 的协作 `subject_kind`。

## 6. 发言者

发言者是 `kind` 加 `direction`，**只作用于 `utterance`**：

| `kind` | 含义 |
| --- | --- |
| `user` | 人（包括 Agent 会话里的用户） |
| `assistant` | 机器人或模型回合 |
| `system` | 运行时注入，不是聊天气泡 |

人群里的机器人是 `chat` 线程上的 `utterance + assistant`。Agent 会话里的人是 `agent` 线程上的 `utterance + user`。这两件事不得收成「这个连接器是 Agent」。

## 7. 线程面

```ts
type ThreadFacet = "chat" | "agent" | "ticket";
```

内核按记录投影（连接器可提示，不可当安装属性）：

1. `record_class = task` → `ticket`
2. 否则记录带 hint → 用 hint
3. 否则该头上有**活的** prompts → `agent`
4. 否则 → `chat`

`await_reply` / `list_title` / `hydrate_on_open` / `attention` / `receipts` 仍是协议能力（RFC 0008），不是 facet。能力不是类型。

## 8. WorkItem / Recipe / Run

```ts
type WorkItemStatus =
  | "open" | "running" | "waiting_human" | "done" | "failed" | "skipped";

interface Recipe {
  id: string;
  org_id: string;
  name: string;
    match: {
      record_class?: RecordClass;
      thread_facet?: ThreadFacet;
      source?: string;
      thread_id?: string;
      unit_kind?: string;
      text_contains?: string;
      text_excludes?: string;
    };
  trigger: {
    kind: "push" | "pull" | "manual";
    interval_ms?: number;
    coalesce?: boolean;
  };
  executor_type: string;
  executor_config: Record<string, unknown>;
  can_write_back: boolean;
  include_context: boolean;
  max_concurrent?: number;
  enabled: boolean;
}

type ResultEnvelope = {
  summary: string;
  content?: ContentPart[];
  evidence_event_ids?: string[];
  usage?: RunUsage;
} & (
  | { kind: "message" | "quiet" | "empty" | "truncated"; reason?: string }
  | { kind: "error"; reason: string }
);
```

`summary` 的含义由 `kind` 决定，只有 `message` 的摘要是答案。`error` 的失败原因放在 `reason` 里，它的摘要不会被显示或写回。按旧契约实现的执行器上报的结果，以及有 `kind` 之前存下的记录，读出时会先规整：失败的运行变成 `error`，原摘要作为原因；其余情况下，摘要非空是 `message`，为空是 `empty`。内核读结果只用 `answerSummary`、`failureReason` 和 `resultText`，不直接读 `result.summary`。

身份拆成三个对象（POSIX session / job / inferior）：

| 对象 | 是什么 | 不是什么 |
| --- | --- | --- |
| Session | 来源对话，列表脸 | 工单主键 |
| Job (`WorkItem`) | 一个工作单元，`unit_key` | 一条线程一辈子一张单 |
| Inferior (`WorkRun`) | 一次执行；sysout 默认不进列表 | 用户自己开的 Agent 闲聊 |

`match` 必须具体（`thread_id`，或 `unit_kind`，或 `record_class=task`，或 `source` + 非 utterance 的 class）。空 match、只写 source、只写 utterance、只写 facet 不能保存。`unit_kind` 只做字符串相等；特异性为 `thread_id` > `unit_kind` > `source` > `record_class` > `thread_facet`。词表由连接器 `subjectCatalog()` 声明，id 约定 `{source}.{native}`，内核不解析。连接器不得在记录上写 `recipe_id`。

可选的 `match.text_contains` 和 `match.text_excludes` **仅对 push 规则生效**，用消息正文字面量子串缩小覆盖范围，不区分大小写（`Report` 也匹配 `report`）。同时设置时，两项必须都满足；它们不增加特异性，也不能代替具体范围。省略字段即可移除对应限制。API 和规则导入会拒绝非法或纯空白值，不会悄悄丢弃过滤条件；有意义的首尾空格原样保留。未配置过滤的旧规则保持原行为。过滤条件存入现有 `match_json`，无需数据库迁移。

Push 选规则时检查触发事件正文，排队开跑和失败重试前再次检查同一事件。过滤不阻止采集，也不从当前工作移除任务；一个规则不匹配时，仍可匹配其他合格规则。编辑器预览使用最新可用的消息正文，而非会话标题或执行器指令；缺少正文时不能通过已配置的过滤条件。编辑及导入导出均保留两项条件。

是否过滤取决于规则的触发方式，而不是本次如何请求执行。手动执行已有 **push** 待处理项时，仍检查其固定的 `head_event_id`；试跑 push 规则时，用最新消息模拟触发，并将试跑工作项锚定到该事件。带过滤的 push 工作项没有固定触发事件时，不放行，也不改查其他消息。即使开启 `include_context`，过滤也不扫描历史上下文。

**pull 和 manual 规则在选规则、开跑、重试、试跑、覆盖与优先级预览中均忽略正文条件**。已有或导入的条件继续保留并可往返保存，切回 push 才重新生效。定时执行不因最新消息缺失或不匹配而被前置拦截；已入队的定时项也不得因消息变化一直停在 open。任务指令应写明读取范围、筛选要求及无结果行为；可读取信息受执行器可用工具和已提供上下文限制，不由过滤编辑器赋予能力。

编辑器仅在 push 模式下按需添加条件。每行按「消息正文 → 包含／不包含 → 文本」排列，支持移除，条件组固定为「全部满足」。push 已添加的条件必须填写文本后才能保存或运行；移除即取消该限制。切到 pull/manual 时内部保留草稿，但完全隐藏过滤区，不显示未生效或保留提示，也不保留隐藏必填输入。保存、编辑和导入导出保留有效的未生效值；非 push 列表不显示过滤摘要，切回 push 时恢复条件。「测试条件」在本地检查粘贴的示例消息，说明不匹配原因，不调用执行器或发送消息。详细匹配说明按需展开；会话覆盖预览与示例文本测试相互独立。

交互参考：[Zapier filters](https://help.zapier.com/hc/en-us/articles/8496276332557-Add-conditions-to-Zaps-with-filters)（字段／操作符／值、显式 AND、测试反馈）、[Linear filters](https://linear.app/docs/filters)（按需添加、即时结果）、[Intercom branches](https://www.intercom.com/help/en/articles/7846212-how-to-use-branches-in-workflows)（显式添加条件与逻辑关系）。仅借鉴交互，不增加 OR、通配符、正则或分支能力。

`trigger` 是一等字段，和 match 分开：

| `kind` | 何时开跑 | `unit_key` | 证据 |
|---|---|---|---|
| `push` | 已入库的入站 user 消息/工单 | `event_id` | 触发消息；`include_context` 可选 |
| `pull` | 时钟到期；必须有 `thread_id` + `interval_ms` | `pull:{recipe_id}:{next_run_at}` | 会话上下文是主输入；默认回写 |
| `manual` | 只在当前工作点「开始执行」 | 与 push 相同 | 同 push |

Push 协议：outbound / assistant / 本规则写回不触发；`(recipe, event)` 幂等；`coalesce` 默认真：running 时不改 `head_event_id`，结束后用最新头再开一轮。`coalesce=false` 时，活跃 Job 遇到新头立刻开新 Job。执行失败留在 `WorkItem.failed`，按 30s / 2min / 8min 最多重试 3 次（计次是 `WorkRun`）。连接器丢消息是 L0 的事。Manual 规则可以绑到对得上的 Job，但不 `start`。

Pull 协议：独立于连接器 pull。`next_run_at` 持久化，休眠醒来仍认账。上一 occurrence 还在跑则跳过。到期只补跑一轮，然后把 `next_run_at` 跳到未来。内核仍不读 `executor_config` 的 key。

投递账本只负责 egress，不负责开跑。Job 完成且需要回写时入队，快照写进 `payload`，并记下稳定 `idempotency_key`。Tick 认 `queued` 和到期的 `failed`；`write_back` 带 60s 租约，超时回 `queued`。渠道发送限 45s，超时不标失败，留下租约。发送成功立刻记下 `channel_receipt`，崩溃后跳过重发、只补 ingest。回写入库抄来源线程已有的 `unit_kind`（优先 inbound），避免列表 heads 丢掉类型芯片。`applyHandle` 只入队，不在同一趟 `await` 发送。开跑、盯执行、刷投递三路 tick 各持一把锁，egress 卡住不得停采集或 Pull。`acked` / `dead` 只表示有没有发回渠道。Dismiss 把未闭合的账本标 `acked/skipped`。空正文不得当成成功跳过。桌面 `attention` 以内核脸为准：`waiting_you` / `needs_ack` / `running` 压过本地 unread。

同一 Session 上已完成的 Job 遇到新 `head_event_id` 开**新 Job**，不复活旧单。列表脸取当前前台 Job。

没有 `can_write_back` 不得 egress（Pull 默认开）。蒸馏或看过 Digest ≠ 发送权。

`include_context` 为真或 `trigger.kind=pull` 时，开跑只取来源会话最近一页可见历史写入 evidence（条数和字数封顶，多出来的标 omitted），禁止把几千上万条整段拉进内核或执行器。Push 默认只带触发/头消息。这是内核证据策略，不是 `executor_config` 的 key。

每次开跑还会带上同一 WorkItem 的**以往处理结果**（最近三次已结束的运行：时间、状态、执行器、结果摘要）。只能推送的执行器在 `<earlier_runs>` 里内联收到；本地工作区写成 `history.md`。即使 `include_context` 关闭也会带，重试时能知道上次哪里失败。

上下文打开时，本地执行器有两种模式：

- **自行查阅（模式一）**：执行器能挂 MCP（驱动能力 `create_mcp`，或本机运行的 DSH）。内核为本次运行签发只读凭据，访问 `POST /v1/agent/context/mcp`，并在 `AGENTS.md` 写入任务定位（`thread_id`、`event_id`）和工具顺序：先 `read_task_conversation`，再 `read_conversation_window`，必要时 `search_conversations`。不再推送会话记录，Agent 按任务需要自己读，必要时跨会话检索。
- **推送（模式二）**：其余情况把上面那一页最近记录写成 `conversation.md`（或内联），被截断时提示有省略。

`TaskExecutor.contextSelfServe(ctx)` 说明适用哪种模式，桌面端在执行器卡片上显示。模式一的每次调用都按运行记录（`GET /v1/me/work-runs/:id/reads`），用户能看到 Agent 查了什么。内核不把任务改写成检索词，也不推送跨会话命中；判断相关性是 Agent 的事。

`max_concurrent` 限制**自动开跑**，不限制采集。范围内工单仍入库并开 WorkItem；自动 `start` 只统计该规则上 `running` + `waiting_human`。省略表示不限制。连接器不得另做处理窗口。手动「立即处理」不受此帽。

## 9. TaskExecutor

```ts
interface TaskExecutor {
  readonly executor_type: string;
  capabilities(): { start: boolean; resume: boolean; status: boolean; prompts?: boolean; wait?: boolean };
  catalog(): ExecutorCatalogEntry;
  start(input, ctx): Promise<ExecutorRunHandle>;
  resume(input, ctx): Promise<ExecutorRunHandle>;
  status(run, ctx): Promise<ExecutorRunHandle>;
}
```

内核查 `ctx.executors`。执行器碰渠道只走 `ExecutorContext`（`spawnSysout` / `writeStdin` / `listPrompts` / `readTranscript`），不自带私有 HTTP 客户端。

完成协议是 `WaitStatus`（wait / notify）。气泡里的字不是退出。公开 DSH 的 absentee notify 是 mux 上的 `session/event` `turn/end`（未闭合的 `turn/start` 或 `working` 仍是 running），或 session 已不在。`capabilities().wait` 为真时，内核在 `start()` 后订阅 `ChannelDriver.waitThread`，同一回调里 follow 该 sysout 再 reap；`session.history` poll 只做漏帧和 CLI。内核在 `exited` 上 reap Job。写回只发生在这次真退出。内核把结果第一行与活的待办选项做精确匹配。别名来自 `ChannelDriver.writeBackLabels`，不写在宿主名单里。人只回答 Prompt；不想跟的 Job 走 `POST /v1/me/work-items/:id/dismiss` 从当前工作拿掉。Dismiss 不是 `exited`，也不写回。被拿掉的 Inferior 记 `cancelled`，不是 `failed`。之后的 status tick 不得把这次 run 救活，也不得写回。

公开默认：可管理的 `dsh` 本机绑定（种子 id 仍是 `dsh`，旧 Recipe 不用改）。本机 L6 插件按 `catalog.source` 注册，不在挂载路径写 `if (source === "dsh")`。Cursor 与私有 Agent OS（如 bioby-agent）后接，同一目录协议。私有运行时只作内部插件包，或经通用 HTTP 执行器调用；默认开源构建不 import 私有 HTTP。

执行器是一等安装，和连接器并列：

| `kind` | 含义 |
| --- | --- |
| `local_connector` | 钉在一条能 `create` 的连接器安装上；`spawnSysout` 走该安装。未钉时仍按 `catalog.source` 找第一个能建会话的连接器 |
| `http` | 通用 HTTP 适配器。`POST {base}/v1/runs`、`GET /v1/runs/:id`、`POST /v1/runs/:id/resume`。凭证只读环境变量名 |

换执行器 = 换安装（或换插件）+ Recipe 选择。`GET /v1/me/executors` 只列出已启用安装的 `catalog()`。内核仍不读 `executor_config` 的 key，也不按连接器名分类。

### 调用目录

规则页的「调用参数」不是内核字段，也不是固定 Prompt 框。每个 `TaskExecutor.catalog()` 声明自己的表；桌面只渲染 `GET /v1/me/executors`，内核把 `Recipe.executor_config` 当不透明袋，**不读 key**。换执行器 = 换插件 + 换字段表，禁止 `if (executor_type === "dsh")`。

```ts
interface ExecutorCatalogField {
  key: string;
  label: string;
  required?: boolean;
  placeholder?: string;
  default?: string;
  hint?: string;
  kind?: "text" | "textarea" | "select";
  options?: Array<{ value: string; label: string }>;
}

interface ExecutorCatalogEntry {
  executor_type: string;
  label: string;
  description?: string;
  params_label?: string;
  source?: string;
  attach?: AttachMode;
  fields: ExecutorCatalogField[];
}
```

规则页提供公共任务说明，并以 `task_instruction` 传给所有执行器；执行器专属参数仍由调用目录声明。DSH 另有可选 `skill`。旧配置 `executor_config.instruction` 继续作为兼容别名读取。

连接器 ≠ 执行器。同一插件包可以同时挂 L0 `ChannelDriver` 和 L6 `TaskExecutor`（DSH 已如此：Engine 装渠道，执行器安装再绑这条渠道或走 HTTP）。额外包走 `REGENIC_PLUGIN_DIR` / `REGENIC_CHANNEL_PLUGIN` 进程内加载，内核不 import 包名。出进程只走通用 HTTP 执行器，不另起 extension host。bioby-agent 按同样方式接入，不把私有 HTTP 写进内核或规则页。

挂起映射为渠道无关 Prompt，走 `POST /v1/me/conversations/prompts`，禁止再走 egress。绑定 inferior 上的 Prompt 装饰到来源 Session 那一行。

## 10. 列表

显不显示是列表表面（`conversation_prefs.hidden`），不由 tombstone / `work_acked` / 工单状态推导。默认列表是桌上的活且未折叠；`list=hidden` 看被折叠的会话。人折叠后新活也不自动回来。规则仅在成功完成且对应 Recipe 打开 `hide_on_success` 时自动收拢来源和助手会话（新规则默认关闭）；失败、运行中、待人工处理时保持显示。用户主动 dismiss/ack，以及 tombstone 离桌仍可按策略收拢；策略折叠会在新的 `current_work` 到来时回到显示列表。桌面过滤栏写入 `ui_prefs.inbox_list`。

排序可切换，选择写入 `ui_prefs.inbox_sort`：

- `normal`：置顶 → 最近活动
- `attention`：`waiting_you` → `needs_ack` → `running` → `unread` → `quiet`；同档再按时间。`running` 不因 status tick 重排，不点未读。

桌面读 `record_class`、`thread_facet`、`attention`、`work`（含 `work.delivery`）。规则页先问何时跑（有新消息 / 定时 / 仅手动），再选范围与执行器。Push 与 Pull 自动开跑；「开始执行」留给手动、失败重试、立刻跑一轮；回写失败或死信时同一按钮表示重试投递。人不想跟的 Job 可以 dismiss，不要 Mark done。不按连接器名判断人聊 / Agent / 工单。

## 11. 个人 API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/v1/me/inbox` | 另带 `record_class`、`thread_facet`、`attention`、`work`；`list=shown\|hidden` |
| GET/POST | `/v1/me/prefs` | `inbox_sort`、`inbox_list` |
| GET/POST | `/v1/me/recipes` | 列出 / 创建 |
| POST | `/v1/me/recipes/:id` | 更新 |
| DELETE | `/v1/me/recipes/:id` | 删除 |
| GET | `/v1/me/executors` | 已启用执行器目录 |
| POST | `/v1/me/executors` | 安装 `local_connector` 或 `http` |
| POST | `/v1/me/executors/:id/config` | 改名称或绑定 |
| DELETE | `/v1/me/executors/:id` | 卸载 |
| POST | `/v1/me/executors/:id/enable` | 启用 |
| POST | `/v1/me/executors/:id/disable` | 停用 |
| POST | `/v1/me/work-items/:id/run` | 手动启动 |
| POST | `/v1/me/work-items/:id/dismiss` | 从当前工作拿掉；不写回 |
| POST | `/v1/me/work-items/:id/complete` | dismiss 的别名；不冒充 `exited` |

## 12. 验收

1. 内核与桌面不按连接器名判断人聊 / Agent / 工单，也不解释 `unit_kind`。
2. 默认开源构建没有私有 Agent 依赖。
3. 换执行器 = 换插件 + Recipe 选择，不改内核。规则页调用参数只来自 `catalog().fields`，不按 key 特判。
4. 列表能在 Attention 与正常排序之间切换，刷新后保持。
5. 一条来源任务在列表里是一行；机器进度画在这行上。
6. 连接器测试可以点名飞书或 DSH；内核的 L4/L5/L6 测试不可以。
7. 需要回写的 Job 入队时带 payload 快照；发出或明确跳过才 `acked`；租约超时会回到队列；三次发送失败进死信并在列表可见。执行失败不计进投递账本。
8. 不同类型的来源任务靠连接器盖章 + Recipe 相等匹配分流；内核不为私有插件写分支。
