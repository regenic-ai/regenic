# 性能基准

[English](../en/BENCHMARKS.md)

本页规定 Regenic 如何测量搜索、同步、自动化和插件宿主的性能。所有基准使用同样的
分层、同样的报告格式和同样的回归规则，因此不同功能的结果可以用同一种方式解读。

功能正确性见[自动化测试](TESTING.md)。大规模同步的发布门禁见
[Sync scalability acceptance](../en/SYNC_SCALABILITY_ACCEPTANCE.md)；本页描述为这些门禁
产出证据的测量工具。

## 状态

| 功能 | 基准 | 缺口 |
| --- | --- | --- |
| 搜索 | `@regenic/search-perf` `bench:ranked-scope`、`bench:incremental`、`bench:query-during`、`bench:authorization`、`bench:auth-cache`、`bench:e2e`、`bench:stages` 已进入 nightly `bench` lane，词法对照查询为 `zzzz_no_match_7f3a`；`@regenic/local-cli` `bench:conversation-scale` 与 `bench:semantic`；`@regenic/context-engine` `bench:retrieval`；`@regenic/vector-index` `bench:authorization`；`@regenic/embedding-provider` `bench:latency`；`@regenic/feishu-connector` `bench:catalog` | 没有已提交的基线，因此 nightly 的 `latency` / `throughput` / `ratio` 跟踪项在补上基线前会失败；e2e 是 HTTP fixture，不是 Nest |
| 同步 | `@regenic/sync-perf` `bench:planner`、`bench:catalog`、`bench:progress`、`bench:quick-start`、`bench:backfill`、`bench:ingest`、`bench:steady`、`bench:throttled`、`bench:interactive`、`bench:source`、`bench:source-lognormal`、`bench:slot-wait`、`bench:sqlite-ingest`、`bench:connection-wait`、`bench:runner`、`bench:timeout`、`bench:recovery`、`bench:durable-recovery`、`bench:renew`、`bench:sync-run`、`bench:queue`、`bench:quarantine`、`bench:retry`、`bench:push`、`bench:freshness`、`bench:live-freshness`、`bench:api-load`、`bench:connector-boundary`、`bench:host-boundary`、`bench:wal-blocked`、`bench:push-reconcile`；`packages/domain/test/sync-soak.test.cjs`；`SyncMetricsRegistry` 在 `*_ms` 序列上给出 p50/p95/p99 | 时钟新鲜度不是线上 poller SLO；inbox 读取不是 Nest HTTP；slot wait 是进程内限流器，不是飞书 CLI；`bench:timeout` 是 ConnectorRunner 的 `timeout_ms`；`bench:host-boundary` 检查调用信封和 live-push 轮询超时，不是 DSH connector-host 桥；持久恢复重新打开同一个 SQLite 文件，并不杀死操作系统进程 |
| 自动化 | `@regenic/automation-perf` `bench:recipe-match`、`bench:attribute-candidates`、`bench:trigger`、`bench:schedule`、`bench:executor-start`、`bench:http-rpc`、`bench:pinned-dispatch`、`bench:pipeline`、`bench:delivery`、`bench:wait`、`bench:concurrency`、`bench:cancel`；`apps/api/src/personal-work-dispatch.ts` 中的 `attribute_automation_*` 序列 | 候选扫描不读 Authority、也不启动 Nest；没有钉住连接器的本地 Agent |
| 插件宿主 | `@regenic/plugin-perf` `bench:mount`、`bench:churn`、`bench:hot-reload`、`bench:cold-load`、`bench:tarball`、`bench:watch`、`bench:inventory`；`packages/plugin-host` 功能测试；`connector_slot_wait_ms`、`connector_subprocess_ms` 序列 | 清单扫描不导入 API 的 `listPluginInventory`；churn 的堆/资源与冷加载 RSS 只记录、不做门禁。`cycle_p50_growth` 与 `second_to_first` 以 4 为上限做门禁 |

## 分层

| 层级 | 触发 | 负载 | 门禁 |
| --- | --- | --- | --- |
| 复杂度 | 每个 Pull Request（`pnpm test:ci`） | 小型合成语料，每个基准数秒 | 只用比值 |
| 规模曲线 | Nightly `bench` lane | 至少三个规模点的合成负载（例如 1k、10k、100k） | 与已保存基线比较 |
| 真实数据 | 手动 | 固定版本的公开语料或专用测试租户 | 只出报告 |

### 复杂度层

复杂度门禁比较同一进程、同一语料上的两次测量，例如限定范围 p50 除以不限定范围 p50。
本层不使用绝对毫秒上限，因为较慢的 CI runner 会在代码没有变化时失败。
`packages/search-perf/src/budgets.ts` 中的 `RANKED_SCOPE_CI` 是参考写法：每个比值都注明
确定它的那次本地运行。

`sync-soak.test.cjs` 只保留功能断言。规划耗时由 `@regenic/sync-perf` 测量。

### 规模层

`pnpm test:bench` 运行 `scripts/testing/run.mjs bench`。该 lane 发现
`packages/*/bench.manifest.json`，只构建所选的性能包一次，然后直接运行每个基准的
`node` 入口。`REGENIC_BENCH_PACKAGE` 把 lane 限制到一个包。Nightly workflow 设置
`REGENIC_BENCH_PROFILE=nightly`，并把搜索、同步、自动化、插件分成独立 job。Nightly
传入 `--samples 10` 和 `--warmup 2`。目录监听、HTTP 子进程和连接器子进程基准使用
8 个样本，并设置 `confirm: 2`：测量失败会再跑一次，只有第二次也失败才阻断。缺少基线
不会重试。每条延迟序列记录 `mad_ms` 和 `cv`。当某条序列的 `cv` 至少为 0.5 且
`mad_ms` 至少为 1 时，`lane-bench-summary` 把该基准标为 `noisy`。带 `--output` 的报告写入
`coverage/test-evidence/`；完整 JSON 不复制到日志。

`latency`、`throughput`、`ratio` 只在基准 id、负载、平台、架构和 Node 主版本一致时
与已提交基线比较。延迟或比值变高，或吞吐变低，超过该基准容差（默认 20%）时 lane 失败。
Nightly 在基线文件缺失时让该基准失败。`ci` profile 只记录报告，跳过这项比较。

`max`、`min`、`exact`、`curve` 不使用基线。前三者把数值与 `limit` 比较。`curve`
检查相邻规模：延迟增长不得超过规模比乘以 `limit`。只有一个规模点时曲线不失败。
每个 nightly 负载至少有三个规模点。曲线 `limit` 是 Pull Request 翻倍上限的一半，
因此规模翻倍时允许的增长与该上限相同。`plugin-churn` 仍用 `max` 门禁，因为周期变多时
后一个周期不应更慢。

`lane-bench-summary` 保存比较结果，并把 `baseline_required` 与 `measurement_failures`
分开计数。比较结果不是基准报告里的字段。基线保存在仓库中，只能通过写明变化原因的
Pull Request 更新。基线要在参考 runner（Ubuntu、Node 24）上，按 nightly lane
实际产出的负载记录。

### 真实数据层

真实数据运行遵循[百万消息搜索基准](SEARCH_SCALE_BENCHMARK.md)：固定数据集版本、记录
数量与哈希的 manifest、不含消息正文和完整本地路径的报告。线上租户运行遵循
[自动化测试](TESTING.md)中的账号规则。

## 公共工具

`@regenic/bench-kit` 存放所有基准共用的代码，自身不依赖任何 `@regenic/*` 包。每个功能
拥有独立的 `*-perf` 包；这些包依赖 `bench-kit` 和被测量的生产包，彼此之间不互相导入。

| 包 | 依赖 | 测量 |
| --- | --- | --- |
| `@regenic/bench-kit` | 仅 Node | 统计、环境、时钟、采样循环、报告信封、manifest 解析、比较 |
| `@regenic/search-perf` | bench-kit、domain、lexical-index、vector-index | 词法/向量 ranked scope、增量 FTS upsert、写入期间查询、词法授权集开销、authorization-hash 缓存复用、HTTP 混合检索 e2e、进程内混合检索阶段 |
| `@regenic/sync-perf` | bench-kit、domain、authority-store、blob-store、connector-contract、better-sqlite3 | 规划、目录刷新、进度/ETA（`remaining_streams`，区间而不是百分比）、快速开始、归档回填到记录上限、入站分页（空页对照）、稳态 tick、限流入站、交互式规划、注入源延迟（固定与对数正态）与轮询错误/429、进程内 slot 等待、SQLite 持久化（WAL/RSS/堆/`database_transaction_ms`）、拆分存储 `connection_wait_ms` / `writer_wait_ms` / `exec_ms`、ConnectorRunner 轮询（`ingest_ms` / `settle_ms`）与轮询截止、租约回收与游标结算、关闭后重新打开 SQLite、租约续期（`lease_renewal_errors`）、归档 run 暂停/恢复/取消、工作队列滞后与租约冲突、隔离修订、可重试入站（`retryable_failures`）、push 入站 ack/背压/`push_lag_ms`、新鲜度扫描、入站时钟新鲜度、入站期间 inbox 读取（`api_latency_ms` / `writer_wait_ms`）、stdio 轮询开销、调用协议检查、live-push 轮询超时（`push_tail_errors`）、读者挡住的 WAL、push 水位对账（`push_reconcile_ms`） |
| `@regenic/automation-perf` | bench-kit、domain | `matchRecipe`、属性变更候选过滤（`attribute_automation_candidates`）、`openOrUpdateWorkItem`（`match_ms` / `open_ms`）、定时到期扫描与逾期滞后、假执行器启动、HTTP 子进程启动、钉住 `forSource` 派发、入站到送达流水线（`attribute_automation_dispatch_ms` / `attribute_automation_outbox_lag_ms`）、回写、死信、准入等待、取消 |
| `@regenic/plugin-perf` | bench-kit、plugin-host | `createHost` / `plugin` / `dispose`（独立与 inject 链）、反复挂载卸载（RSS/堆/资源/监听器）、进程内替换、只读元数据冷加载（每个插件的 RSS）、tarball 解包、`fs.watch` 检测、清单列表 |

生产包和应用不依赖 `bench-kit` 或任何 `*-perf` 包。`scripts/check-dependency-boundaries.mjs`
检查这条边界。

`scripts/testing/bench.mjs` 中的运行器通过文件系统读取 manifest，只构建所选包一次，
然后运行每个 `bench:*` 脚本里的 `node` 命令。它不导入功能包。直接执行
`pnpm run bench:*` 仍会构建自己的依赖。

### 报告格式

每个基准写出同样的信封：

```json
{
  "schema_version": "1.0",
  "benchmark": "sync-steady",
  "source_sha": "…",
  "environment": { "platform": "darwin", "arch": "arm64", "node": "v22.14.0", "cpu": "…", "logical_cpus": 12, "total_memory_bytes": 0 },
  "workload": { "streams": 10000, "records_per_page": 100 },
  "measurements": {},
  "limitations": []
}
```

`workload` 包含所有会改变结果的输入。`limitations` 列出基准不测量的部分，避免读者把
差距归到错误的层。

### 对照测量

每个基准记录一次走同一路径但不做有效工作的测量，用来把测量工具和框架开销与功能本身的
开销分开。例如：无命中的查询（`zzzz_no_match_7f3a`）、空的连接器页面、不匹配任何记录的
recipe、`apply` 立即返回的插件。

### 生产指标中的百分位

`SyncMetricsRegistry` 为每个序列保存 count、sum、max、last。延迟序列（`*_ms`）另外在
`packages/domain/src/latency-histogram.ts` 中保存固定分桶直方图，使注册表和同步指标
视图能给出近似的 p50、p95、p99。计数序列不变。精确的样本数组百分位留在 `bench-kit`；
生产代码不导入该包。

## 搜索

搜索基准分别测量检索质量和延迟。

| 基准 | 测量 | 层级 |
| --- | --- | --- |
| `bench:retrieval`、`bench:semantic` | `packages/context-engine/evaluation/` 数据集上的召回与排序 | 规模层（质量没有规模轴；按 recall@k 判断回归） |
| `bench:ranked-scope` | 词法与向量 ranked scope：不限定、单会话、切换会话、宽时间范围、常见词 | 复杂度层（`RANKED_SCOPE_CI`）与规模层 |
| `bench:incremental` | `upsertDocuments` 吞吐，以及最后一批之后的 `matchAuthorized` 延迟 | 复杂度层（`INCREMENTAL_INDEX_CI`）与规模层 |
| `bench:query-during` | 同一 SQLite 连接上 `upsertDocuments` 循环期间的 `matchAuthorized` | 复杂度层（`QUERY_DURING_CI`）与规模层 |
| `bench:authorization`（`search-perf`） | 词法 `matchAuthorized` 在完整、一半与空授权集上的开销 | 复杂度层（`SEARCH_AUTH_CI`）与规模层 |
| `bench:auth-cache` | 带 `authorization_hash` 的热查询对比冷重建授权集 | 复杂度层（`SEARCH_AUTH_CACHE_CI`）与规模层 |
| `bench:authorization`（`vector-index`） | 向量授权集合开销随语料规模的变化 | 规模层 |
| `bench:latency` | Embedding 推理延迟与抢占 | 规模层 |
| `bench:conversation-scale` | WildChat 上的 SQLite FTS staging 与候选匹配 | 真实数据层 |
| `bench:e2e` | 对 `search-perf` 语料的 HTTP 请求：词法 + 向量 + RRF + JSON | 复杂度层（`SEARCH_E2E_CI`）与规模层 |
| `bench:stages` | 进程内混合检索：词法 + 向量 + RRF + publish（`observeSearch` 阶段，无 HTTP） | 复杂度层（`SEARCH_STAGES_CI`）与规模层 |

`bench:e2e` 在由 `search-perf` 语料构建器填充的本地 HTTP fixture 上跑这条混合路径。
报告请求 p50/p95/p99，以及 `observeSearch` 各阶段占比（`lexical`、`vector`、
`rerank`、`publish`）。阶段 `elapsed_ms` 保留 0.001 ms，因此 2 ms 以内的请求仍能看出
哪个阶段在跑。同步延迟直方图仍按整毫秒分桶。不启动 Nest、不做 embedding 推理、不跑授权中间件。空 `q`
是对照。`bench:stages` 用同一个混合检索 helper 在进程内计时，不含 HTTP，因此阶段占比
不与 fixture 序列化混在一起。

`bench:incremental` 报告每秒索引的记录数，以及每批 upsert 之后的查询延迟。
`lexical-index-incremental-baseline.json` 仍是排序分数的质量门槛，不是延迟基线。
`bench:query-during` 在同一 SQLite 连接上把 `matchAuthorized` 与 `upsertDocuments`
交错执行；`better-sqlite3` 会串行化，因此 `writer_to_idle` 是等待信号，不是重叠 I/O。
`search-perf` 的 `bench:authorization` 分别对完整授权集、一半授权集和空授权集计时，
并用 `zzzz_no_match_7f3a` 作为对照。它不跑向量授权。
`bench:auth-cache` 先预热 `authorization_hash` 覆盖，再对比热路径复用与冷路径重建授权集。

## 同步

同步基准为 [Sync scalability acceptance](../en/SYNC_SCALABILITY_ACCEPTANCE.md) 中的性能
门禁产出证据。

### 数据源

基于 `@regenic/connector-test-utils` 的基准连接器替代远端数据源。其配置属于 `workload`：

| 配置 | 含义 |
| --- | --- |
| `streams` | 目录规模 |
| `records_per_page`、`pages_per_stream` | 历史深度 |
| `page_latency_ms` | 数据源延迟分布（`bench:source` 为固定值，`bench:source-lognormal` 为带种子的对数正态） |
| `rate_429`、`rate_error` | 触发限流或失败的轮询比例（`throttleEvery` / `errorEvery`） |
| `live_rate` | 稳态期间每个 stream 每分钟的新记录数 |
| `transport` | `embedded` 或 `subprocess` |

### 场景

| 场景 | 说明 |
| --- | --- |
| `sync-catalog` | 分页目录刷新（`bench:catalog`） |
| `sync-progress` | 目录覆盖、剩余 stream，以及 ETA 区间（`bench:progress`） |
| `sync-quick-start` | 空存储；目录发现并对每个 stream 拉第一页 live（`bench:quick-start`） |
| `sync-backfill` | 归档回填到固定记录数（`bench:backfill`） |
| `sync-steady` | 全部 stream 处于 live；新记录按 `live_rate` 到达（`bench:steady`） |
| `sync-throttled` | 每隔 N 次轮询确定性限流的入站（`bench:throttled`） |
| `sync-source` | 注入 `page_latency_ms` 与确定性 `rate_error`（`bench:source`） |
| `sync-source-lognormal` | 围绕同一均值的带种子对数正态 `page_latency_ms`（`bench:source-lognormal`） |
| `sync-push` | `PushIngestGate` 首次 ack、重放重复、准入背压，以及注入时钟的 `push_lag_ms`（`bench:push`） |
| `sync-slot-wait` | 并发轮询共享 N 个进程内 slot（`bench:slot-wait`） |
| `sync-connection-wait` | writer 被 `stallWriter` 占用 20 ms 时，在拆分只读连接上 `listInbox`。`connection_wait_ms` 与 `writer_wait_ms` 必须不超过 5 ms（`bench:connection-wait`） |
| `sync-runner` | `ConnectorRunner` 经 `IngestionService` 在 SQLite 上轮询；有记录的页记 `ingest_ms`，空页对照记 `settle_ms`（`bench:runner`） |
| `sync-timeout` | `ConnectorRunner` 轮询的 `timeout_ms` 短于注入的源延迟；无延迟对照必须完成（`bench:timeout`） |
| `sync-host-boundary` | 子进程校验调用信封，错误协议必须被拒绝，慢响应触发客户端截止，`asConnectorHost` 的 live push 记录 `push_tail_errors`，空轮询对照必须为 0（`bench:host-boundary`） |
| `sync-wal-blocked` | WAL 超过 32 MiB 后，第二个连接保持读事务。下一次 `commitSyncPage` 必须记录 `wal_blocked_by_reader`；该读者关闭后的提交不得再记（`bench:wal-blocked`） |
| `sync-push-reconcile` | 分页读取内存水位，并通过 `PushIngestGate` 重推缺口。已追上的水位不得重推。`push_reconcile_ms` 记在本地（`bench:push-reconcile`） |
| `sync-recovery` | worker 在认领后、结算前被杀死；租约过期后页面重放。`cursor_advances_without_settle` 必须为 0，结算必须推进游标，回收 p50 保持在线性的 2 倍以内（`bench:recovery`） |
| `sync-durable-recovery` | 关闭 SQLite 后在同一文件上打开新存储。已结算游标保留，持有中的租约拒绝第二个 owner，未写入的 stream 保持不存在（`bench:durable-recovery`） |
| `sync-renew` | 获取租约后分别续期成功 / 错误 owner / 已过期；`lease_renewal_errors`（`bench:renew`） |
| `sync-run` | 归档 run 暂停、恢复，然后取消挂在其上的工作（`bench:sync-run`） |
| `sync-queue` | 认领已过期的工作；`work_queue_lag_ms`、`lease_wait_ms` 与 `lease_conflicts`（`bench:queue`） |
| `postgres-lease` | 两个 PostgreSQL 存储用 `FOR UPDATE SKIP LOCKED` 领取同一批工作。每行由持有者结算，另一个 owner 得到 null。设置 `TEST_DATABASE_URL` 时跑 `packages/authority-store/test/sync-work.test.cjs`。bench lane 不打开 PostgreSQL |
| `sync-quarantine` | 没有当前身份的 `revise` 被隔离；create 作为对照（`bench:quarantine`） |
| `sync-retry` | 原子页提交抛出 `AuthorityConflictError`；记录为 `retryable_failure`（`bench:retry`） |
| `sync-planner` | `planDueSyncWork` 与 `claimSyncWork` 在 1k、10k、100k 个 stream 下的曲线（即现有 soak 测试的曲线版本） |
| `sync-interactive` | 稳态平面上带首选 live 会话的规划（`bench:interactive`） |

### 指标

- 写入吞吐：每秒接受的记录数；重复与隔离的记录数（`bench:quarantine` 覆盖没有当前身份的 revise）；可重试失败（`bench:retry`，`retryable_failures`）。重放一个 SQLite 批次必须一条都不接受，并且每条记录都算重复（`replay_accepted` 与 `replay_shortfall` 精确为 0；`invalid` 精确为 0）。
- 目录覆盖、剩余 stream，以及低/高毫秒 ETA 区间（`bench:progress`）。剩余为 0 时没有 ETA，也不会给出记录百分比。
- 热 stream 的新鲜度 p95（`freshness_ms`）。
- 打开会话时交互式刷新的 p95（`bench:interactive`）；只做规划，不是 API 打开会话。
- 归档回填到记录上限（`bench:backfill`）；入站期间的 inbox `listInbox`
  延迟（`bench:api-load`）；不是 Nest HTTP。
- 入站后用时钟计算的新鲜度（`bench:live-freshness`），以及合成 60 秒直方图扫描。
- 队列滞后、租约等待与租约冲突（`bench:queue`）；租约续期错误（`bench:renew`）；归档 run 暂停/恢复/取消（`bench:sync-run`）；数据库事务时间（`bench:sqlite-ingest`，只记录）；inbox `api_latency_ms` 与入站 `writer_wait_ms`（`bench:api-load`，只记录）；拆分存储 `connection_wait_ms` / `writer_wait_ms` 在 writer 被停住 20 ms 时以 5 ms 做 `max` 门禁，`exec_ms` 只记录（`bench:connection-wait`）；push 滞后（`bench:push`，注入时钟）。
- ConnectorRunner 分页入站（`ingest_ms`）与空页结算（`settle_ms`，`bench:runner`）用 `performance.now()` 保留 0.001 ms；轮询截止（`bench:timeout`，`DeadlineExceededError`）。
- `sync-wal-blocked`：读者钉住至少 32 MiB 的 WAL 时，`wal_blocked_by_reader` 至少为 1；读者关闭后 `control_blocked` 必须为 0。`PASSIVE` 把这种截短记成 `log > checkpointed`。这是一个 SqliteAuthorityStore 加第二个连接。
- `sync-push-reconcile`：`unpushed` 和 `gaps_left` 必须为 0，已追上的安装不得重推。相邻规模的对账 p50 不超过规模比的 2 倍。它不调用 API 的对账包装。
- `sync-host-boundary`：一个错误协议必须被拒绝，已接受的信封不能丢，一次慢的子进程响应必须触发客户端截止，`tail_errors` 至少为 1，空轮询对照必须为 0。相邻规模的协议检查 p50 不超过规模比的 2 倍。
- 数据源轮询时间（`bench:source`）包含固定 `page_latency_ms` 和 `error_every` 4。`errors` 至少为 1，零错误对照保持为 0。同时命中限流倍数的轮询记为 429，因此 `rate_429` 留在 `bench:throttled`。进程内 `connector_slot_wait_ms`
  （`bench:slot-wait`）、以及 `connector_subprocess_ms`。
- 入站后的峰值 RSS、堆内存、SQLite WAL 大小和 `database_transaction_ms`（`bench:sqlite-ingest`；只记录、不做门禁）。
- `sync-recovery`：回收与重放耗时，以及没有已结算页面而推进游标的次数。lane 要求
  `cursor_advances_without_settle` 为 0，`cursor_advances_after_settle` 至少为 1，
  相邻规模的回收 p50 不超过规模比的 2 倍。
- `postgres-lease`：32 条到期工作，两个连接，`limit` 为 32。合并后的认领有 32 个不同 id。用另一个 owner 结算得到 null。
- `sync-durable-recovery` 重新打开同一个 SQLite 文件。`cursors_lost`、
  `held_lease_stolen`、`control_present` 必须为 0。相邻规模的重新打开 p50 不超过规模比的 2 倍。
  这是新的存储实例，不是杀死操作系统进程。

验收目标（刷新低于 3 秒、新鲜度低于 60 秒、API 低于 300 ms，均为 p95）在参考 runner
的规模层检查；在其他硬件上只报告，不作为门禁。

## 自动化

自动化基准测量从入站记录到结果送达的平台开销。执行器是运行时长可配置的假 JSON-RPC
子进程，与 `apps/api/test/host-executor-integration.test.cjs` 相同，因此模型和 Agent 的
耗时不计入结果。

### 场景

| 场景 | 说明 |
| --- | --- |
| `recipe-match` | N 条 recipe 对 M 条记录，经过 `recipe-match` 与 `recipe-trigger`；N 取 10、100、1,000 |
| `automation-attribute-candidates` | 过滤并匹配内存中的 `attribute_change` recipe；push recipe 作为零候选对照（`bench:attribute-candidates`） |
| `automation-trigger` | 入站记录到工作项（`match_ms` / `open_ms`）；派发与执行器开始仍在 `bench:pipeline` / `bench:executor-start` |
| `automation-pinned-dispatch` | `LocalExecutorPluginRegistry.forSource` 然后启动假执行器 |
| `automation-pipeline` | 入站记录经过匹配、打开、钉住启动与回写确认（`bench:pipeline`） |
| `automation-concurrency` | K 个并发工作项，带执行器准入限制 |
| `automation-wait` | 延迟假启动排在 `max_concurrent` 后面（`bench:wait`） |
| `automation-delivery` | 执行器结果到回写，注入发送超时、失败与死信 |
| `automation-schedule` | 注入时钟下的 1,000 条定时拉取 recipe |
| `automation-cancel` | 取消运行中的工作项 |

### 指标

- 按 recipe 数量统计的匹配吞吐（每秒 recipe-subject 配对，`recipes_scanned_per_second`）与延迟。lane 对 p50 曲线做门禁。
  `bench:attribute-candidates` 过滤 `attribute_change` recipe，把
  `attribute_automation_candidates` 记为待处理变更数，并要求全是 push 的对照报告零个候选。
- 各阶段 p50 与 p95：记录已接受、工作项已创建、已派发、执行器已开始、结果已记录、
  送达已确认。`bench:trigger` 记录 `match_ms` 与 `open_ms`。`bench:pipeline` 记录
  `attribute_automation_dispatch_ms` 与 `attribute_automation_outbox_lag_ms`
  （同一时钟入队，因此 outbox 滞后为 0）。
- 准入限制下的执行器等待时间（`bench:wait`）。`wait` 是整条队列的重复墙钟时间。`queue_p50_ms` 是最后一次运行的单条槽位等待，因此队列位置形成的阶梯不会被标成 noisy。
- 重试次数、死信数量（`bench:delivery`），以及同一幂等键的重复回写次数（必须为零）。
- 调度偏差：`max_abs_drift_ms` 是 next-run 恒等（必须为 0）；`overdue_lag_ms` 是到期 recipe 的 now 减去 `next_run_at`（`bench:schedule`）。
- 取消延迟：从请求到执行器停止。

## 插件宿主

插件基准测量宿主、市场加载器和连接器子进程边界。

### 场景

| 场景 | 说明 |
| --- | --- |
| `plugin-mount` | 1、10、50 个插件的 `createHost`、`plugin`、`dispose`，分有无 `inject` 依赖链两种情况 |
| `plugin-cold-load` | 安装 N 个市场插件时的 API 启动；加载器只读取元数据，不激活 |
| `plugin-tarball` | 解包含插件清单的 gzip 归档，然后读取元数据，不激活 |
| `plugin-watch` | 新文件的 `fs.watch` 检测延迟；`WATCH_DEBOUNCE_MS`（400）单独列出 |
| `plugin-inventory` | 额外插件清单加上 first-party 桩，按 first_party 再按 id 排序 |
| `plugin-hot-reload` | 从插件目录变化到 driver 与 executor 注册表更新完成 |
| `plugin-churn` | 安装、启用、禁用、删除循环 1,000 次 |
| `connector-boundary` | 同一连接器页面分别经过进程内与子进程调用器 |

### 指标

- 每个插件的挂载与销毁延迟；inject 依赖链的就绪时间（`last_ready_ms`，链对比独立挂载）。
- 启动时间与每个已安装插件的 RSS（`bench:cold-load`；RSS 只记录、不做门禁）。
- 热重载延迟，单独列出 400 ms 的目录监听防抖（`WATCH_DEBOUNCE_MS`）。
- N 个插件清单的 tarball 解包延迟，随后只读元数据、不激活。
- 目录监听检测延迟；防抖只列出，不在测量中等待。
- extras 加 first-party 桩的清单列表延迟。
- `plugin-churn` 之后：RSS、堆内存、`process.getActiveResourcesInfo` 长度与进程事件
  监听器数量，与起始值比较（只记录、不做门禁）。`cycle_p50_growth` 与
  `second_to_first` 以 4 为上限做门禁。
- 每页的子进程开销：子进程耗时减去进程内耗时，以及 slot 等待。

## 新增基准

1. 把负载构建与测量放在拥有该功能的包的 `bench/` 下；需要多个包时放在独立的 `*-perf`
   包中。
2. 添加 `bench:<name>` 脚本，先构建依赖，再以公共格式写出报告。
3. 添加对照测量和 `limitations` 列表。
4. 路径位于 Pull Request 关键路径上时，添加基于比值的复杂度门禁。
5. 在该包的 `bench.manifest.json` 中登记基准。需要基线回归时使用 `latency`、
   `throughput` 或 `ratio`；不需要基线的上限使用 `max`、`min`、`exact` 或 `curve`。
   第一份 nightly 基线要从 Ubuntu / Node 24 runner 上，按该 runner 产出的负载提交。

## 范围外

- Agent 运行的模型质量与模型延迟；自动化基准使用假执行器。
- 远端数据源的限流与网络状况；同步基准使用基准连接器。
- 桌面端渲染性能。
- 在 CI 中使用线上账号或租户。
