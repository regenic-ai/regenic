# Agent 执行器池

应用和自动化规则可为新任务显式选择池。已有会话、消息收发和指定具体执行器的规则保持原路径。

| 对象 | 谁决定归属 | 成员异常时 |
| --- | --- | --- |
| 普通应用，如飞书、钉钉 | 会话所属安装 | 只处理该连接，不替代发送人 |
| 新 Agent 任务链 | 显式指定的池，在同一来源中选择可用执行器 | 后续新链避开异常成员，无可用成员时应用请求返回 409，自动派发等待 |
| 已绑定的 Agent 任务 | 现有工作项、运行记录里的具体执行器和安装 | 续接、审批、取消、重放都保留绑定。修复原连接，或明确新建任务链 |
| 无账号应用、单例应用 | 延续应用自身的生命周期 | 不自动生成池成员 |

一个普通应用可以请求 Agent 工作。例如，飞书 A 的消息由 DSH B 分析，结果写回仍按原来的飞书会话路由。调度器没有消息发送权限。计费预算和 API 推理选择各自独立。

## 桌面操作和自动化

1. 在「应用 → 我的 → Agent 池」中新建池。先将 Agent 固定到具体安装，再勾选相同来源的成员，设置并发上限并保存。通过 `GET /v1/me/agent-pools` 可以读取池和候选安装。
2. 在自动化规则中选择池作为执行器。规则保存 Core 返回的逻辑目标 `agent-pool:build`。首次派发时 Core 选择成员，运行记录保存具体执行器及安装。池满、暂停或成员全部隔离时，自动派发留待下一轮，不退回默认执行器。
3. 维护前停止成员接收新任务，已有运行继续。刷新查看负载和失败次数。凭证修复后重置健康状态。原任务重试仍需原成员可用，不能通过换池转移到另一个账号。

## 预览下一次派发

在 Agent 池中保存成员后点「调度预览」。默认预览无人值守任务，勾选「交互任务」可检查交互能力。API 示例为 `GET /v1/me/agent-pools/build/preview?mode=interactive&client_tools=true`。响应包含 `selected_executor_id` 和每个成员的状态。没有合适成员时返回 `null`。预览只读，不启动任务、不占名额、不改变轮转或持久化健康状态。派发时重新检查成员和负载。已有绑定和规则参数仍可能限制实际选择。

Core 仅在预览或选池时按需调用合格 Agent 的 `observeConnection`。同一组织、安装的并发读取共享请求，最多等待三秒。普通应用、停接成员和冷却中的成员不参与读取。未实现观察协议的连接器沿用负载和启动反馈。超时或未知状态不能解除已记录的隔离。

- 只有 `scope: "agent_start"` 的额度窗口能限制派发。每个窗口用稳定的 `kind` 标识。其他余额只展示。余额为零时跳过该安装，直到同一窗口报告补充或无限额度。`reset_at` 是提示时间，不证明已恢复。
- `agent_retry_at` 给出最早允许启动的时间。启动错误也可通过 `throttled` 和 `retry_after_ms` 传递退避要求。两者都不会改变消息收发。
- 先选并发占用率最低的成员。并列成员都有可比较的剩余比例且没有恢复探测时，优先选择最紧张窗口剩余比例较高的成员。其余并列按最久未使用轮转。这些快照不提供计费或跨进程额度预留。
- 启动报告凭证错误后至少等待 30 秒，随后需重新观察到已授权。额度恢复、限流到期或授权恢复后只允许一个实际新任务探测，启动成功才解除隔离。没有后台定时任务或模拟提示词。配置错误或无法验证新授权时，修复后手动重置。

[DSH 连接器 #12](https://github.com/regenic-ai/dsh-connector/pull/12) 为未固定会话的 Web 安装增加「Agent 池额度来源」。使用 DeepSeek 平台账号时选择「检查 DeepSeek 平台钱包余额」（`platform_wallet: "on"`）。其他服务保持默认关闭。充值和赠送金额按原币种显示，任一钱包有正余额即满足额度条件。金额不换算成任务数。查询失败保留未知状态，不能解除此前的隔离。连接器收到 HTTP 429 时传递限流信号，与钱包开关独立。0.1.12 尚不含这些能力，需使用新版连接器。

## 用两个 DSH 实例

1. 配置两个能独立创建会话的 DSH Web 安装，核实各自的地址和凭证。安装 ID 代表连接边界，不能证明背后有两个独立计费账号。全局地址覆盖或共用令牌可能让两个安装实际指向同一服务。
2. 调用 `GET /v1/me/executors`。仅选择 `agent: true`、`kind: local_connector` 且有 `installation_id` 的条目。默认 DSH 别名可能随安装顺序改变。缺少固定执行器时，向 `POST /v1/me/executors` 提交 `{"kind":"local_connector","config":{"installation_id":"实际安装 ID"}}`。
3. 用 `POST /v1/me/agent-pools/build` 全量保存成员。示例 ID 替换为上一步的 `executor_type`。每个安装只能出现一次。最多 32 个成员，默认并发 1。

```json
{"members":[{"executor_id":"dsh-a","max_active":2},{"executor_id":"dsh-b","max_active":1}]}
```

4. 调用 `POST /v1/me/runs`。池与 `executor_id` 互斥。保留相同的链 ID 与请求 ID 可查询已提交请求的结果。

```json
{"app_id":"review","chain_id":"change-42","client_request_id":"check-1","agent_pool_id":"build","mode":"interactive","task":"检查本次改动"}
```

5. 用 `GET /v1/me/agent-pools/build` 查看成员、活动数、启动数、状态及重试时间。维护时为成员设置 `draining: true` 后重新保存完整列表。清空成员可暂停池。既有工作不会被终止。

## 如何处理异常

先按来源、安装、运行模式和工具能力筛选，再比较（活动运行数 + 正在启动数）/ 并发上限。相同负载时采用上面的额度和轮转策略。一个安装的健康状态在同组织的多个池中共享。手动选定的执行器不会自动改派。

| 启动信号 | 新任务如何处理 |
| --- | --- |
| 凭证失效或目标配置错误 | 暂停该安装。凭证可按上述条件自动恢复。手动修复后可调用 `POST /v1/me/agent-pools/build/members/{executor_id}/reset` 清除隔离。重置不会改变登录状态 |
| 限流 | 立即冷却，至少等待服务端指定的时间 |
| 短暂连接故障 | 连续两次后冷却。指数退避带随机抖动，本地延迟上限五分钟。到期仅允许一个新任务尝试恢复 |
| 任务执行失败、用户取消、未知错误 | 不从正文或错误文案推断账号异常。派发结果不明时由原运行恢复流程处理，不自动重发 |

连接器可在启动失败时抛出 `AgentStartError`，通过 `agent_start_failure` 给出 credentials、configuration、throttled（可带 retry_after_ms）或 transient。旧连接器按明确的错误码兼容。Core 只接收结构化信号。成功表示执行器启动调用已返回，不代表业务任务完成。

池配置按组织保存。失败次数、冷却截止时间和隔离原因按组织和安装持久化，重启后按需恢复。活动负载来自工作记录。正在启动的数量和恢复探测锁只在本进程内有效，不提供多副本互斥。健康写入失败会记日志，不触发任务重发。

参考 [Envoy 被动故障隔离](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/outlier)、[HAProxy 健康阈值](https://www.haproxy.com/documentation/haproxy-configuration-tutorials/reliability/health-checks/) 和 [scrapy-rotating-proxies 的独立并发与退避](https://github.com/TeamHG-Memex/scrapy-rotating-proxies)。Agent 可能产生外部副作用，因此只为新任务重新选路。
