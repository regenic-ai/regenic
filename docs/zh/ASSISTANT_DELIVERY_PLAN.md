# 助手消息投递与恢复实施方案

**实施中** · [English](../en/ASSISTANT_DELIVERY_PLAN.md) · [Agent 应用连接器会话协议](AGENT_CONNECTOR_PROTOCOL.md) · [消息流与执行结果同步方案](AGENT_MESSAGE_FLOW_PROPOSAL.md)

**首个里程碑**是让普通消息在 Core 已受理、回执丢失、用户追加消息、执行器离线、助手重启后，仍能找回同一运行，且回答只显示一次。只有尚未提交的请求允许本地取消。

## 1. 基线与范围

复审基线为 [Agent a8cf0d1](https://github.com/regenic-ai/regenic-agent/pull/8)、[Core 6492887c](https://github.com/regenic-ai/regenic/pull/528)、[DSH fc80b61](https://github.com/regenic-ai/dsh-connector/pull/3)。下文的状态、存储变更和新增测试均为实施目标。沿用现有 HTTP 路由、Core 运行日志、助手 SQLite 和 DSH 适配器。本轮不引入消息中间件、独立调度服务或强制 ACP 依赖。

| 优先级 | 已复现行为 | 改造目标 |
| --- | --- | --- |
| P1 | 普通消息收到 409 execution_start_uncertain 后被标为完成，或丢回执后离线，仍允许取消。 | 网络调用前落盘，按原请求 ID 对账。 |
| P2 | B 运行时，markWaiting 改写 A 的离线提示，改投和取消按钮消失。 | 每条消息独立计算等待原因和可用操作。 |

保留已有能力，包括取消消息排除、执行器切换、同会话追加、离线回放、迟到回答、截断保护和定时投递。

## 2. 职责与数据流

```mermaid
flowchart LR
  UI[Assistant UI] --> Q[Agent command store]
  Q --> S[Route and schedule]
  S --> R[Submit and reconcile]
  R --> K[Core request registry and runs]
  T[Core schedule trigger] --> K
  K --> D[DSH adapter]
  D --> F[Core message and event log]
  K --> F
  F --> P[Agent projection and cursor]
  F --> W[Workbench]
  P --> UI
  P --> N[Notification policy]
```

| 对象 | 归属与身份 | 约束 |
| --- | --- | --- |
| Conversation | Agent · conversation_id → executor_id + chain_id | 入队冻结目标。一条链只属于一个执行器，手动和自动切换均新开链。 |
| Command | Agent · command_id、client_request_id、source_message_id、target、operation | 保存意图和实际提交的请求快照。续答另存原 run_id，不能靠“继续”正文定位。 |
| Run | Core · app_id + chain_id + client_request_id → run_id | 同请求回放原运行。内容冲突停止派发。追加输入绑定已有运行及输入回执。 |
| Message | Core 保存来源身份 · session + turn + message_id + revision | 同一消息按版本更新，两个轮次即使正文相同也分别保留。 |
| Event | Core · event_id 或 run_id + seq | 保留生命周期、活动、问题及投递事实。只有已确认的可见正文形成回答。 |

DSH 在 dsh-executor.ts 和 dsh-turn-result.ts 中用发送回执、prompt_request_id 和已观察到的轮次边界关联消息。未知事件保留来源证据。禁止根据 SAY、语言、心跳文案或时间接近度推断归属。证据不足时保持未关联并提供查看入口。

## 3. 请求生命周期

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> cancelled: cancel before submit
  queued --> submitting: durable claim
  submitting --> accepted: receipt
  submitting --> rejected: proven rejection
  submitting --> reconciling: lost receipt or restart
  reconciling --> reconciling: offline or unknown
  reconciling --> accepted: matching receipt
  reconciling --> rejected: proven no start
  rejected --> queued: explicit retry
  accepted --> [*]
  cancelled --> [*]
```

accepted 只表示请求已被受理。运行进度、等待用户输入、运行终态和结果是否到达分别记录。运行完成后仍可追加有证据的迟到消息。

1. **入队。** 同一事务写入用户消息、命令、目标、会话内顺序和稳定请求 ID。客户端重复提交返回既有命令。仅从未提交的 queued 请求允许改投。
2. **领取。** 发起网络调用前，条件更新 queued → submitting 并保存最终请求。取消与领取竞争同一行。取消成功则网络调用为零，领取成功则返回当前状态，仅在执行器支持时提供远程停止。
3. **确认。** 同一事务绑定运行或输入回执并写入 accepted。重启时 submitting 转入 reconciling。启动请求原样重放 POST /v1/me/runs。追加输入用 getInput(run_id, client_request_id) 核对。查不到输入回执时禁止自动转成新运行。
4. **等待。** 使用带抖动和上限的指数退避，持久化下次核对时间。持续失败时提供手动核对和原会话入口。超时不能证明未启动。只阻塞受影响链路的后续提交。

| 信号 | 决策 | 用户体验 |
| --- | --- | --- |
| 409 execution_start_uncertain、超时、502 | reconciling | 正在确认是否已启动。禁止重发、本地取消和改投。 |
| 首次提交明确被 executor_unavailable 拒绝 | rejected | 恢复原请求的重试入口。 |
| 丢回执后核对时遇到 executor_unavailable | reconciling | 保留原身份，等待恢复后继续核对。 |
| chain_busy、request_conflict | 忙时退避，冲突时冻结并提示核查。 | 不自动更换执行器、请求内容或幂等键。 |

## 4. 实施顺序与责任边界

每行对应一个可单独评审的变更。先做 A，随后 B、C 可并行，D 依赖 B 和 C，E 验收组合版本。

| 变更 | 仓库与文件 | 交付内容与完成条件 |
| --- | --- | --- |
| A · P0 | Agent · src/agent.ts、run-reconciler.ts、store.ts、start-request.ts | 先让 T01–T04 在旧实现上失败。普通启动和续答共用提交与恢复逻辑。用原子条件取消替代 requireQueued 之后不可达的保护分支。崩溃前后请求 ID 不变。 |
| B · P0 | Agent · message-route.ts、conversation-router.ts、message-scheduler.ts、page.ts、server.ts | 启动、追加、定时创建、续答共用路由与调度判断。持久化 waiting_reason，派生 allowed_actions。服务端复核过期点击。通过 T05–T08。 |
| C · P0 | Agent · kernel.ts、run-reconciler.ts、questions.ts、task-state.ts · Core · apps/api/src/personal-work.service.ts、personal-app-runs.ts | 通过 HTTP 验证先回放再检查执行器，以及同键内容冲突。后台任务关联父命令，回答绑定问题 ID。先验证现有 Core 行为，仅在契约缺失时改动。通过 T02、T04、T09。 |
| D · P1 | Agent · outcome.ts、message-projector.ts、conversation-sync.ts、delivery-sync.ts、protocol.ts · Core · schedule-deliveries.ts · DSH · src/dsh-turn-result.ts | 集中处理可见性、迟到替换和动作许可。投影与游标同事务提交。使用回放样本及真实 HTTP 映射通过 T10–T14。 |
| E · 发布 | 三仓集成测试与桌面端 | 使用真实 DSH 会话执行 T15，附下文验收证据和三个提交 ID。 |

### 调度与展示

- 同链按序执行。调度器返回可执行项及每条阻塞消息的独立原因。A 离线时允许 B 接受匹配的追加输入。B 的 chain_busy 不能覆盖 A 的 executor_offline。改投必须由用户明确操作。
- 离线且未提交的消息提供等待、改投和取消。对账中提供查看状态。待回答卡片绑定稳定问题 ID。按钮只依赖状态，切换语言或修改文案不改变行为。
- 结果统一分类。仅完整且已验证的消息允许解析动作，历史补读只展示。quiet 静默，empty 只保留一个可替换状态，truncated 标注片段并按能力提供绑定原运行的续答。故障诊断与聊天正文分离。
- 创建计划与每次触发分开。Core 管理定时器和 report_to。保存触发实例、目标、运行、消息版本和投递 seq。各消费者持久化处理后才能推进游标。提醒单独去重，目标不明时保留待确认记录。

## 5. 数据迁移与回滚

在 bubbles 旁新增 commands 表。除上述身份字段外，包含 state、payload、waiting_reason、attempt_count、next_check_at 和可空 run_id。command_id 与作用域内 client_request_id 分别唯一，按状态、目标和顺序索引待处理项。用现有 outbox 客户端 ID 去重导入。

1. 迁移前备份本地数据库。事务回填，在测试中连续执行两次。优先保留已有运行关联和已取消记录。已保存请求但缺少回执时按可能已提交处理。身份不完整则隔离，禁止为不确定请求生成新 ID。
2. 新旧逻辑只比较决策，禁止双发。每次只切换一个写入方。保留旧气泡字段作为读取投影。同一数据库仅允许一个派发器。
3. 出现误投、重复副作用、丢回答或游标缺口时暂停新派发，保留命令日志。先核对在途请求，只有旧版本能表达全部未完成状态时才恢复旧写入方。禁止用旧备份直接覆盖已受理的新请求。

## 6. 验收矩阵

使用可控时钟和假执行器，分别记录 HTTP 调用次数与实际受理身份。在提交前、Core 提交后返回前、投影写入与游标提交之间注入故障。重启复用同一数据库，同时断言绑定记录、执行器调用、显示内容和可用操作。

| 编号 | 场景 | 必须满足 |
| --- | --- | --- |
| T01 | 普通消息已受理，409 启动未知，追加消息后重启 | 原键、一次运行、一条回答。新消息不中断对账。 |
| T02 | 受理后丢回执返回 502，执行器离线，点击取消，再恢复 | 拒绝本地取消，离线时 HTTP 回放仍找到原运行。 |
| T03 | 取消与领取并发，重启后切换执行器 | 仅一个操作成功。已取消正文不进提示、上下文或记忆。 |
| T04 | 首次拒绝后双击重试，再用原键改正文 | 重试只受理一次，内容冲突不新增运行。 |
| T05 | A 离线，B 运行，追加 B 消息 | 只向 B 追加一次。刷新后 A 保留全部等待操作。 |
| T06 | 手动及自动切换，队中存在定时请求 | 新执行器新开链。定时处理器绑定入队时的执行器。 |
| T07 | B 运行时续答昨日截断轮次，再重启 | 不追加给 B。原链只续一次，无法恢复时明确说明。 |
| T08 | 追加回执丢失，多次轮询 | 按输入 ID 恢复，不降级成新运行。 |
| T09 | 两任务并发提问，逆序回答 | 每个答案只投给对应运行和问题一次。 |
| T10 | 空结果、心跳、迟到的已验证回答、重启 | 一条回答替换空提示，动作不重放。 |
| T11 | 前台和后台截断内容含 TASK 或 REMEMBER | 新任务和记忆写入均为零，无重复空提示。 |
| T12 | 跨轮同文、版本乱序、来源不明 | 两轮独立保留，采用最新有效版本，不猜归属。 |
| T13 | HTTP 多页投递，投影时崩溃，重新回放 | 无漏收、无重复。核对 result_kind、seq 和 cursor。 |
| T14 | 失败、静默成功、失败、失败，重复读取 | 仅最后连续两次失败产生一次升级提醒。 |
| T15 | 真实 DSH 每日调研，助手离线后重启两次 | 设置和触发运行分离，原会话只收到一份报告。 |

### 状态机回放

在 Agent 的 test/command-lifecycle.test.cjs 新增独立参考模型。用两个执行器、两条链和一个可控时钟生成操作序列，覆盖入队、领取、丢回执、切换、取消、重启、迟到结果和重复投递。假 Core 单独保存受理账本，重启助手时保留账本。每一步比对请求状态、目标、实际调用次数、可见消息和游标。断言每个请求键最多一次受理，已取消命令零次派发，同一消息版本最多展示一次，游标不越过未持久化事实。恢复连接并排空队列后，与无故障执行的最终投影比较。

建议 PR 固定 20 个种子各跑 50 步，夜间扩大到 500 个种子。失败时保存种子和操作列表，逐段删除无关操作，保留能稳定重现的最短已知序列作为回归用例。参考模型独立编写，禁止调用生产调度器计算预期结果。

## 7. 验证与发布证据

从 Core 根目录运行，三个仓库同级且已安装工作区依赖。先构建 Agent，再执行 Core HTTP 测试。集成用例跳过时，对应验收项仍待验证。

```sh
set -e
(cd ../regenic-agent && npm test)
(cd ../dsh-connector && npm test)
(cd apps/api && node_modules/.bin/tsc -p tsconfig.json && \
  node --experimental-sqlite --test --test-concurrency=1 \
  test/personal-app-runs.test.cjs test/schedule-deliveries.test.cjs \
  test/personal-work-lifecycle.test.cjs)
```

T15 使用隔离的桌面配置。从助手创建 Asia/Shanghai 每天 09:00 的只读调研，记录设置回执和目标。停止助手进程，保持 Core 和 DSH 在线。重新连接前核对定时实例、原生轮次和已持久化投递记录。回到原会话，重启两次核对数量，最后停用测试计划。手动触发只能验证投递，实际定时触发需单独留证。

每个用例在对应 PR 留一行证据。记录三仓 SHA、Node 与数据库版本、注入点、脱敏请求及运行和轮次 ID、实际启动数、可见回答数、前后游标、结论和日志链接。Core 持久化对照 SQLite 与 PostgreSQL。首个状态可见时间和首条回答时间分别统计。误投、重复副作用、取消正文泄漏、已验证回答丢失或必要用例未验证时暂停发布。
