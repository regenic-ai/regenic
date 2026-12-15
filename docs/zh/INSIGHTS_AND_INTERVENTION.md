# 人工介入与关口

- **状态：** 方案草案
- **相关：** [产品说明](PRODUCT.md) · [路线图](ROADMAP.md) · [执行观测](RUN_OBSERVATION.md) · [交付计划](DELIVERY_PLAN.md) · RFC [0003](rfcs/0003-collaboration-objects.md)、[0004](rfcs/0004-human-agent-api.md)、[0008](rfcs/0008-thread-surface.md)、[0009](rfcs/0009-work-orchestration.md)

自动化运行中或运行完之后，需要人审批、修改、驳回或接手时，有统一的关口和处理方式。

## 1. 现状与缺口

| 时机 | 现在 | 缺口 |
| --- | --- | --- |
| 运行中，Agent 主动问 | 执行器发出提问（`choice` / `approval` / `plan_review`），工单进入 `waiting_human`，在提示坞回答 | 只有能提问的执行器（DSH）支持；HTTP 执行器协议没有等待输入 |
| 运行后，规则不写回 | `needs_ack`，确认或忽略 | 不能驳回重做，不能接手 |
| 运行后，规则要写回 | 直接进投递账本发出 | 没有发送前审批。`DELIVERY_PLAN.md` 步骤 4 的 `confirm: true` 尚未实现 |
| 运行中想叫停 | 只能 dismiss 整张工单 | 没有「停止并接手」 |
| 介入记录 | 提问不入库；确认、忽略只改工单状态 | 没有统一的介入记录，无法审计和统计 |

领域层已有 RFC 0004 的 `Handoff`（`packages/domain/src/handoff.ts`），但工单执行没有用它，和提问、待确认是两套并行的模型。

出站消息的 `MessageSurface` 只有 `kind` 和 `direction`。Agent 用你的账号发出的回复，与你亲手发的没有区别。

## 2. 参考

| 项目 | 借鉴 | 不借鉴 |
| --- | --- | --- |
| [LangGraph](https://langchain-ai.github.io/langgraph/concepts/human_in_the_loop/) / LangChain Agent Inbox | 任意点暂停、持久化后恢复；人的动作固定为接受、修改、回复意见、忽略，每个中断声明允许哪几种 | 图编排 |
| OpenAI Agents SDK | 工具声明 `needs_approval`，关口挂在动作上，不靠 Agent 自觉 | — |
| GitHub Actions Environments | 指定审批人、等待时间、超时自动失败、审批留档 | — |
| [Intercom Fin](https://www.intercom.com/help/en/articles/15599377-update-to-fin-performance-metrics) | 结果分类（独立解决、按流程转人、先问人、升级）；记录升级原因和触发规则；「没机会回答」不计入分母 | — |
| [Linear Agents](https://linear.app/docs/assigning-issues) | 负责人（人）与代办人（Agent）分开；点停止后 Agent 不得再动作 | — |
| Front / Zendesk AI 草稿 | 草稿放进人的输入框，改完自己发 | — |

## 3. 人工介入

### 3.1 原则

1. **关口由内核强制。** 发送、转发等副作用动作前的关口在内核执行，Agent 绕不过去。Agent 主动提问只是补充。
2. **等待不占执行器。** 发送前审批发生在运行退出之后，挂在投递账本上，等多久都不占进程。
3. **动作固定。** 人只做有限几种动作，每个关口声明允许哪几种。
4. **每次介入都留记录。** 谁、什么时候、做了什么、改了多少、等了多久。
5. **不自动放权。** 系统可以建议放宽关口，但必须由人确认。

### 3.2 三个关口

| 关口 | 位置 | 谁发起 | 等待时执行器 |
| --- | --- | --- | --- |
| 运行中提问 | 处理者环节 | Agent 主动（现有 prompt） | 挂起，等回答后 `resume` |
| 发送前审批 | 去向环节，投递账本 `queued` 之前 | 内核按链路策略 | 已退出 |
| 结果复核 | 去向环节，不写回的运行结束后 | 内核 | 已退出 |

「结果复核」替代现在的 `needs_ack`，与发送前审批共用同一套动作。

### 3.3 人的动作

| 动作 | 效果 | 适用关口 |
| --- | --- | --- |
| `approve` 批准 | 按原样发出或采纳 | 发送前审批、结果复核、运行中提问（`approval` 形式） |
| `edit_approve` 修改后批准 | 替换投递正文，原稿保留用于对比 | 发送前审批 |
| `reject` 驳回并写意见 | 执行器支持 `resume` 就续跑同一运行；否则带意见开新运行，意见与被驳回的草稿写进 `earlier_runs` | 全部 |
| `take_over` 接手 | 运行结束，草稿放进输入框，工单负责人变成我；之后这张工单不再自动开跑 | 全部 |
| `dismiss` 忽略 | 现有 dismiss，不写回 | 全部 |
| `stop` 停止 | 只用于运行中；运行记为 `cancelled`，之后不得写回，status tick 不得救活 | 运行中 |

每个关口声明 `allowed_actions`。例如对外客户的会话可以只允许 `edit_approve`，不允许直接 `approve`。

### 3.4 关口策略

策略配在去向环节，替代计划中的 `confirm: true`：

```ts
interface ApprovalPolicy {
  mode: "always" | "when_uncertain" | "external_only" | "never";
  allowed_actions?: InterventionAction[];
  timeout?: {
    after_ms: number;
    on_timeout: "hold_and_remind" | "skip" | "send";
  };
  ai_label?: { enabled: boolean; text?: string; position?: "start" | "end" };
}
```

| 字段 | 规则 |
| --- | --- |
| `mode` | `when_uncertain`：标准给出「没把握」或执行器结果 `confidence` 低于阈值时进关口。`external_only`：目标会话由连接器声明为外部（客户、跨组织）时进关口 |
| `timeout.on_timeout` | 默认 `hold_and_remind`：不发送，重新提醒。`send` 只允许在 `mode = when_uncertain` 且目标不是外部会话时选择 |
| `ai_label` | 所有 Agent 发出的回复都加显式标识，默认开启，不区分内部或外部会话，也不区分是否经人修改。文案默认「（AI 辅助生成）」，位置默认在末尾。参考《人工智能生成合成内容标识办法》与 GB 45438-2025（2025-09-01 施行）。用户可按链路关闭，关闭时提示合规责任；人在输入框里接手后自己发出的消息不加 |

新建链路的默认值：写回到外部会话为 `always`，其余为 `when_uncertain`。

### 3.5 数据模型

**介入记录复用 `Handoff`。** 新增三个 Agent → 人的原因：

| `reason` | 来源 |
| --- | --- |
| `agent_question` | 运行中提问。按[个人代理 X2 提案](PERSONAL_AGENT.md#run-questions)保存运行问题，不写入渠道 Event。Handoff 引用运行与问题 ID，确认接受后才记为已解决 |
| `approval_required` | 发送前审批 |
| `result_review` | 结果复核 |

状态沿用 `open → acked → resolved / cancelled`：打开卡片记为 `acked`，做出动作记为 `resolved`。由此可以算出「多久被看到」和「多久被处理」。

**不放宽 RFC 0004 的快照要求。** 每条介入记录必须带 `context_snapshot_id` 与 `standard_bindings`。为此，每次工单运行在开跑时生成上下文快照：

- 快照内容是这次运行冻住的输入：触发消息、`include_context` 带入的会话记录、`earlier_runs`、任务说明，以及当时生效的标准版本。
- 快照写入 `WorkRun.context_snapshot_id`，之后该运行产生的所有介入记录都引用它。
- 自行查阅模式（MCP）下，运行中查阅到的内容不追加进开跑快照，仍按运行记录在 `reads` 里。
- 没有启用任何标准时，`standard_bindings` 为空数组；快照仍然必需。
- 驳回后开的新运行生成新快照，包含被驳回的草稿和驳回意见。

这样每次审批都能回答「Agent 当时看到了什么、按哪版标准做的」，与 RFC 0004「无隐式最新上下文」的规则一致。

处理结果写在 `payload.resolution`：

```ts
interface InterventionResolution {
  action: InterventionAction;
  resolved_by: ActorRef;
  comment?: string;
  original_hash?: string;
  final_hash?: string;
  edit_ratio?: number;
  via: "desktop" | "card" | "api";
}
```

**投递账本增加 `pending_approval` 状态**，位于 `queued` 之前：

```text
pending_approval ──approve / edit_approve──▶ queued ──▶ acked / dead
       │
       ├──reject / take_over / dismiss──▶ acked(skipped, reason)
       └──timeout──▶ 按 on_timeout 处理
```

`edit_approve` 替换 `payload` 快照，原快照存为 `original_payload`。幂等键不变，确保批准后只发一次。

**`WorkRun` 增加 `outcome`**，用作统计维度：

| `outcome` | 含义 |
| --- | --- |
| `auto_completed` | 没有经过关口，直接完成 |
| `approved` | 经关口原样批准 |
| `edited` | 修改后批准 |
| `rejected` | 被驳回 |
| `taken_over` | 被人接手 |
| `dismissed` | 被忽略或停止 |
| `failed` | 执行失败 |
| `constrained` | 策略让 Agent 没有机会处理（如直接转人），不计入 Agent 成功率的分母 |

**`WorkItem` 区分负责人和执行者**：`owner`（人，默认是我）与 `delegate`（执行器）。`take_over` 清空 `delegate`。

**出站消息增加来源字段**。回写入库时，内核在 `MessageSurface` 上写入：

```ts
interface Authorship {
  authored_by: "human" | "agent";
  run_id?: string;
  approval?: "auto" | "approved" | "edited";
  approved_by?: string;
}
```

连接器不写这个字段，只由内核在回写时盖章。工作台为 Agent 发出的消息加标记，点开显示对应的运行卡片。

### 3.6 执行器协议

- HTTP 执行器：`GET /v1/runs/:id` 可返回 `status: "waiting_human"` 和 `ThreadPrompt[]`（与 RFC 0008 同形）；回答走已有的 `POST /v1/runs/:id/resume`，请求体的 `answer` 字段为 `PromptAnswer`。
- 新增 `POST /v1/runs/:id/cancel`，供 `stop` 使用。执行器在 `capabilities()` 中声明 `prompts` 与 `cancel`。
- 不支持 `resume` 的执行器，驳回一律开新运行。

### 3.7 个人 API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/v1/me/interventions` | 待处理与已处理的介入，可按链路、原因、状态过滤 |
| POST | `/v1/me/interventions/:id/ack` | 标记已看到 |
| POST | `/v1/me/interventions/:id/resolve` | 提交动作，请求体为 `InterventionResolution` 的输入部分 |
| POST | `/v1/me/work-runs/:id/stop` | 停止运行中的执行 |

运行问题的 resolve 与按运行回答共用一次提交和同一份回执。打开卡片只表示看过。提交结果未知时保留待核对状态。现有 `POST /v1/me/conversations/prompts` 保留，只有归属唯一的运行问题才转交上述操作。渠道自己的问题仍由渠道处理。

### 3.8 界面

- **工作台提示坞**：单条处理。发送前审批显示草稿、依据和可用动作；「修改」把草稿放进输入框。
- **「待我处理」视图**：所有 `open` / `acked` 介入的列表，参考 Agent Inbox。键盘：`A` 批准，`E` 修改，`R` 驳回，`T` 接手，`D` 忽略，`↑ ↓` 切换。只有同一条链路的发送前审批可以批量批准。
- **飞书卡片审批（后做）**：把发送前审批推成飞书交互卡片，在手机上处理。`lark-cli` 已支持卡片与按钮回调。这是去向环节的一种，也服务提醒、摘要等场景。

### 3.9 关口放宽建议

某条链路最近 20 次以上的发送前审批，`edit_ratio` 中位数低于 5% 且没有驳回时，链路页提示「这条链路的草稿几乎不用改，可以改为没把握时才审批」。驳回率或失败率上升时，反向建议收紧。只提示，不自动修改策略。

## 4. 产品边界

**符合准入规则：**

- 关口和动作服务回复客户、跨渠道转发、工单回写、提醒等多个场景，不为单一场景写逻辑。

**不做：**

- 自动放宽关口。
- 在审批卡片上和 Agent 追问对话（驳回意见除外）。

## 5. 实施阶段

| 阶段 | 内容 | 验收 |
| --- | --- | --- |
| A. 介入基础 | 每次运行开跑生成上下文快照；出站来源字段；投递账本 `pending_approval`；`ApprovalPolicy`（先支持 `always` / `never`）；批准、修改后批准、驳回、接手、忽略；介入记为 `Handoff`；`WorkRun.outcome`；AI 标识默认开启 | 一条写回链路设为 `always` 后，草稿经修改再发出，正文末尾带 AI 标识；会话里该消息带 Agent 标记；介入记录可查到原稿、终稿和开跑快照 |
| B. 介入完善 | 「待我处理」视图与快捷键；驳回带意见续跑或重跑；`stop`；超时策略；`when_uncertain` / `external_only`；HTTP 执行器等待输入与取消 | 一次运行被驳回后，新运行能看到驳回意见；运行中停止后不再写回；超时按策略处理 |
| C. 关口放宽与卡片 | 链路页的放宽建议；飞书卡片审批 | 修改率持续低的链路出现放宽建议，且不会自动改策略；发送前审批可以在飞书卡片上处理 |

A 和 B 先做。

## 6. 已定事项

| 问题 | 决定 |
| --- | --- |
| 介入记录是否放宽 RFC 0004 的快照要求 | 不放宽。每次工单运行开跑时生成上下文快照，见 3.5 |
| AI 标识的默认范围 | 所有 Agent 发出的回复默认加，不区分内部或外部会话，见 3.4 |

## 7. 待定问题

1. 外部会话由谁判断：连接器声明，还是用户在会话上标记，或两者都要？
2. `edit_ratio` 用字符级编辑距离还是词级？中文场景需要验证。
3. 开跑快照的保留期限：随工单一起回收，还是按 RFC 0005 的分层与 GC 规则单独回收？
