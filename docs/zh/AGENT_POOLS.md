# Agent 执行器池

池只为应用创建的新任务链选一次执行器。既有会话、消息收发和规则执行仍按原路径工作。调用方不传 `agent_pool_id` 时行为不变。

| 对象 | 谁决定归属 | 成员异常时 |
| --- | --- | --- |
| 普通应用，如飞书、钉钉 | 会话所属安装 | 只处理该连接，不替代发送人 |
| 新 Agent 任务链 | 显式指定的池，在同一来源中选择可用执行器 | 后续新链避开异常成员，无可用成员返回 409 |
| 已绑定的 Agent 任务 | 现有工作项、运行记录里的具体执行器和安装 | 续接、审批、取消、重放都保留绑定。修复原连接，或明确新建任务链 |
| 无账号应用、单例应用 | 延续应用自身的生命周期 | 不自动生成池成员 |

一个普通应用可以请求 Agent 工作。例如，飞书 A 的消息由 DSH B 分析，结果写回仍按原来的飞书会话路由。调度器没有消息发送权限。计费预算和 API 推理选择各自独立。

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

先按来源、安装、运行模式和工具能力筛选，再比较（活动运行数 + 正在启动数）/ 并发上限。相同负载时优先最近最少选中的成员。一个安装的健康状态在同组织的多个池中共享。手动选定的执行器不会自动改派。

| 启动信号 | 新任务如何处理 |
| --- | --- |
| 凭证失效或目标配置错误 | 暂停该安装。修复后调用 `POST /v1/me/agent-pools/build/members/{executor_id}/reset` 清除隔离。重置不会改变登录状态 |
| 限流 | 立即冷却，至少等待服务端指定的时间 |
| 短暂连接故障 | 连续两次后冷却。指数退避带随机抖动，本地延迟上限五分钟。到期仅允许一个新任务尝试恢复 |
| 任务执行失败、用户取消、未知错误 | 不从正文或错误文案推断账号异常。派发结果不明时由原运行恢复流程处理，不自动重发 |

连接器可在启动失败时抛出 `AgentStartError`，通过 `agent_start_failure` 给出 credentials、configuration、throttled（可带 retry_after_ms）或 transient。旧连接器按明确的错误码兼容。Core 只接收结构化信号。成功表示执行器启动调用已返回，不代表业务任务完成。

池配置按组织持久化，活动负载来自工作存储。冷却、隔离和正在启动的计数暂存于本机 API 进程，重启后重新观察。并发上限用于单宿主准入，不能保证多副本全局互斥。当前入口是应用运行 API，不自动改写规则、审批或消息路由。

参考 [Envoy 被动故障隔离](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/outlier)、[HAProxy 健康阈值](https://www.haproxy.com/documentation/haproxy-configuration-tutorials/reliability/health-checks/) 和 [scrapy-rotating-proxies 的独立并发与退避](https://github.com/TeamHG-Memex/scrapy-rotating-proxies)。Agent 可能产生外部副作用，因此只为新任务重新选路。
