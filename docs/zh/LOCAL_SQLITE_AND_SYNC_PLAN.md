# 本地库与同步卡顿治理方案

- **状态：** 第 1–6 步、第 8 节界面和证据快照写法已落地。2026-12-05 压缩库已换上 `~/.regenic/regenic.db`（639MB）。内核读过收件箱、设置和大会话窗口后，备份已删除。`exec_ms` 按连接和方法记录；`wal_blocked_by_reader` 带上钉住检查点的读连接和方法。连接器耗时随轮询结果交上，核心记成 `connector_slot_wait_ms` 和 `connector_subprocess_ms`，按来源和 lane 区分，状态详情里各来源一行。数据库的连接等待、读取占用和检查点也在同一块详情里。实时尾先用主键比较门面，撤回或修订才回落索引查询。`listEvents` 不传 limit 时按 500 行分页。投影和词法收尾在调用方按页读，提交戳或会话版本没变就不再扫表。搜索补全按事件主键取正文。搜索先用已有索引出结果，补索引在结果返回后按后台切片继续，不再挡住这次查询。导入、导出和压缩由调用方翻页。第 9 节里补历史和投影期间的耗时还没有在那些条件下量过
- **日期：** 2026-12-05
- **相关：** [#427](https://github.com/regenic-ai/regenic/issues/427)、[#428](https://github.com/regenic-ai/regenic/issues/428)、[#440](https://github.com/regenic-ai/regenic/issues/440)、[采集架构](INGESTION_ARCHITECTURE.md)
- **库：** `~/.regenic/regenic.db`（WAL）、`regenic.db.lexical.db`、`regenic.db.vector.db`

## 1. 结论

卡顿不是数据量造成的。20.9 万条消息对应一个 4.0GB 的库，裸 SQL 大多在百毫秒以内。卡住来自四件事叠在一起：

1. 权威库只有 **一个只读连接**。better-sqlite3 的连接不能跨 worker 传递，这个连接上的消息又用 `chain.then` 排成队列，所以设置、心跳、开会话、投影全部串在同一个连接上。
2. **写锁**被随会话变长的工作占住。每提交一页，事务里都对整个会话做一次排序来刷新 `thread_heads`。12.6 万条的会话，这一次是 0.38 秒，而且执行计划是 `USE TEMP B-TREE FOR ORDER BY`。
3. 库里有约 **3GB 遗留引用**。`blob_references` 466 万行里，445 万行是已停用的 `thread_summary` 证据引用，外加一个和主键重复的 583MB 索引。
4. 补历史时顺带下载附件。附件先起 `lark-cli` 子进程，并和历史补齐抢同一组 4 个进程名额。一次上游拉取测到 69.7 秒。

同步平面已经拆开：目录挂载、实时尾、历史、附件、打开会话各自的锁，对应 427、428、440。这一层拆开挡不住上面的 1 和 2。

## 2. 实测

采样库：`/Users/bioby/.regenic/regenic.db`，页大小 4096，约 97.6 万页。

| 位置 | 值 |
| --- | --- |
| 库文件 | 4.0GB |
| `events` | 85MB |
| `blob_references` 及 3 个索引 | 约 2.95GB，4,663,625 行 |
| 其中 `thread_summary` 的 `evidence` 引用 | 4,449,909 行，2610 份总结，全部属于 `feishu:oc_bd22e17a356c3244741f7562ed93b123`，写于 2026-11-26 至 11-27。`DeterministicThreadSummaryProjector` 现已不注册 |
| `blobs` / `source_heads` / `message_dispositions` | 193,648 / 208,693 / 210,972 |
| 该会话现行消息 | 125,791 |
| 该会话门面刷新（热缓存） | 0.376 秒 |
| 同一会话现行消息计数 | 0.1 秒 |
| `source_poll_ms` 最大值 | 69,738 毫秒 |
| 同时 `running` 的附件任务 | 16，共用 history 名额 |
| 内核 RSS | 两次采样 567MB、1.38GB |
| 同步相位 | history 1、live 19、steady 102 |

该会话的 `live_cursor` 与 `history_cursor` 共用 `start_time = 1795634291`（2026-11-26），`history_token` 不同。推送水位 `start_time = 1796278586`（2026-12-03 14:16），水位行在更新，尖端不前进。空页只写内存里的 `session.cursors`，不落 `connector_push_watermarks`。

词法库 170MB、向量库 2GB，都在 API 主线程上 `new Database`。better-sqlite3 是同步调用，事务执行期间这个线程上的 HTTP 不会被处理。

## 3. SQLite 约束

限制在 **连接** 和 **写锁**，不在线程。

- **写：同一时刻整个数据库只能有一个写者。** 不管有多少进程或线程，同一时刻只能有一个写事务。这是锁层面的限制。再开一个写连接，只会在锁上等待 `busy_timeout`（当前 5000 毫秒），不会提高写入吞吐。
- **读：可以真并发，前提是每个读者用自己的连接。** WAL 下多个连接同时读。读不挡写，写不挡读。每个读事务看到的是它开始那一刻的快照。
- **单个连接不该被多个线程同时用。** SQLite 的三种线程模式里，single-thread 不能跨线程；multi-thread 允许多线程，但同一个连接不能同时被两个线程使用；serialized（默认）允许跨线程共享同一个连接，内部加互斥锁，实际仍是一个接一个执行。一个连接配多个线程得不到并行。

放到本仓库：

- better-sqlite3 是同步接口，连接对象不能在 worker 之间传递。
- 现在 `SqliteSplitAuthorityStore.open` 开一个写 worker、一个只读 worker。每个 worker 在 `sqlite-write-worker.ts` 里用 `chain.then` 串行处理消息。只读侧因此只有一个连接、一条队列。
- 只读连接用 `query_only = ON`，文件本身保持可写，这样 WAL 读者能更新 `-shm` 并看见写者的提交。新的读连接必须沿用这个打开方式，不能改成 better-sqlite3 的 `readonly: true` 文件标志。
- 写仍然只走那一个写 worker，和单写者规则一致。

拆读连接时有三条边界：

1. **检查点会被拖住。** WAL 检查点只能推进到最老的活跃读事务。任何一个连接上的长查询都会让 `-wal` 一直涨。background 查询要分段，每段一次语句、一次自动提交，段与段之间不持有事务。
2. **页缓存按连接各有一份。** `cache_size` 不在连接之间共享。每多一个 worker，还多一个 V8 堆。`mmap_size` 映射的是同一份本地文件，物理页由操作系统共享，不要按连接数放大。
3. **必须是同一台机器的本地文件。** WAL 靠 `-shm` 共享内存协调各个连接，不能放在网络文件系统上。本机 `~/.regenic` 满足这个条件。

## 4. 读写方案

权威库固定 **4 个连接**，每个连接独占一个 worker。连接之间并行，连接内部保持现在的 `chain.then`，保证同一个连接上不会有两条语句同时执行。

| 连接 | 数量 | 打开方式 | `cache_size` | `mmap_size` | 接受的调用 |
| --- | --- | --- | --- | --- | --- |
| writer | 1 | 可写，`journal_mode = WAL` | 16MB | 64MB（现有默认） | 全部写，以及必须和写入处于同一快照的读 |
| interactive | 2 | `fileMustExist` + `query_only = ON` | 8MB | 64MB | 偏好、心跳、会话列表、窗口读 |
| background | 1 | 同上 | 2MB | 64MB | 同步快照、投影锚点、分段扫描 |

页缓存合计约 34MB。默认不设 `cache_size` 时每个连接大约 2MB，写连接加大是为了缩短持有写锁的时间，background 保持小缓存是因为扫描吃不满热页。mmap 维持 `REGENIC_SQLITE_MMAP_BYTES`，缺省 64MB，五个映射的常驻页是同一份文件。

### 4.1 写：一个连接，锁的占用时间有上界

不增加写连接。写侧要做的是让每一次写事务的耗时不随会话行数增长。

- **会话头增量维护。** 新消息只和 `thread_heads` 里现有门面比较 `occurred_at` 与 `id`，较新的一条成为门面，这一步是主键读取。门面被撤回或修订时才回落查询，而且改成两段：先按 `events_org_thread_occurred_idx` 倒序找第一条现行消息，找不到再找非现行消息，两段都走索引，不再 `USE TEMP B-TREE`。`has_current_work` 同样增量维护。
- **历史页不刷新门面。** 历史页里的消息都比现有门面更旧。历史平面提交时跳过 `refreshThreadHeadWithinTransaction`。只有实时尾提交才做那一次比较。
- **页批量保持，单事务行数加顶。** `commitSyncPage` 现有的 8 页 / 20 毫秒合并可以留。合并后的一个事务还要有行数上限，避免 8 页叠成一次长持锁。
- **检查点只在写连接上、写事务之外做。** 打开时已有 `wal_checkpoint(PASSIVE)`。运行中在写事务提交之后，若 `-wal` 超过 32MB，再做一次 `PASSIVE`。看返回的 `(busy, log, checkpointed)`：`PASSIVE` 在读者把复制截短时仍返回 `busy = 0`，以 `log > checkpointed` 记 `wal_blocked_by_reader`，带上钉住它的连接和正在执行的方法。不用 `RESTART` / `TRUNCATE`，那两种要等所有读者结束。

### 4.2 读：多个连接，调度按连接分，不按线程分

`SqliteSplitAuthorityStore` 持有上面这 4 个 `SqliteWriteClient`。调用按方法进入对应的连接组：

- interactive 的两个连接，取队列更短的那个。两个都在忙，请求就在 interactive 队列里等，不借 background 连接。background 上可能有一段扫描，借过来会把设置页又堵回去。
- background 只有一个连接，扫描彼此排队。先不加第二个。多一个 background 连接就多一个可能钉住检查点的快照，等 `connection_wait_ms` 证明这一个连接不够再加。
- 读连接上禁止显式 `BEGIN`，也禁止 `db.transaction()` 跨过 `await`。better-sqlite3 默认每条 `get` / `all` 是自己的自动事务，语句结束快照就释放。要保持这个行为。
- 单次 `all` 必须带 `LIMIT`。background 的大扫描用键集分页：一段语句、提交、worker 回到空闲、再要下一段。段与段之间检查点可以向前走。

等待拆成两个数，都按连接记录：

- `connection_wait_ms`：请求在等到一个空闲连接之前花的时间。现在读侧 `recordWait` 是关的（`recordWait: options.readonly !== true`），这块完全看不见。
- `exec_ms`：语句在该连接上的执行时间。写侧已经在回传 `exec_ms`。

### 4.3 查询形状

连接数解决「谁挡住谁」。一次读出 12.6 万行仍然会占住一个连接，并在物化这些行期间钉住检查点。下面两处改的是单次读事务的大小。

- **窗口读替换 `readThread`。** 搜索展开、任务会话和继续翻页走 `readThreadWindow`：按 `(org_id, thread_id, occurred_at, id)` 取锚点前后的几十行，单次不超过 100 行。前面还有没有、中间有没有缺口，用窗口外多取的一行判断。投影在调用方按 `sequence` 翻页，拼出的事件和生命周期头与整段读相同，所以产物不变。会话版本没变就只读 `thread_revisions` 主键。词法增量按事件主键取那几条，不再为几条新消息展开整段会话。
- **会话版本号替换全量哈希。** 版本在 `thread_revisions`，和 `thread_heads` 的门面分开。写事务每次碰到该会话就加 1。历史页不改门面，但仍然加 1。打开着的窗口比较 `thread:<revision>`，不再对整段消息做哈希。

### 4.4 词法库和向量库

这两个是独立文件，各有自己的写锁，不和 `regenic.db` 的写锁互相等待。它们现在的问题是连接开在 API 主线程上，同步调用占住事件循环。

- 每个文件一个 worker、一个写连接。投影和搜索都发到这个 worker，API 线程只等回包。
- 不再为这两个文件加 `query_only` 连接。排序检索把临时表建在这条连接上，sqlite-vec 的状态也跟连接走，另一条连接看不见。
- 不把它们并进权威库的 4 个连接。文件不同，锁不同。调用在 worker 里串行，因为一条连接不能在 `await` 处交错。

## 5. 存储清理

一次性迁移，在内核停掉之后做。入口是 `legacy-thread-summary-maintain`。它先拿独占锁，锁不到就停；然后把当前库备份出来，再清理，再 `VACUUM INTO` 到一个新文件。它不替换原文件，也不挂在启动迁移上。2026-12-05 已经对现库执行过清理和压缩，并在内核读通收件箱、设置和大会话窗口之后，把 `regenic.db.compact` 换上 `~/.regenic/regenic.db`。备份和未压缩的副本已删除。

- 删除算法为 `thread-summary-deterministic-v2` 的 `thread_summary` 产物、状态行、检查点、只被它们引用的 `context_artifact_segments`，以及这些产物名下的 `blob_references`。
- 删除 `blob_references_owner_idx`（583MB）。主键已经以 `(owner_org_id, owner_type, owner_id)` 开头。
- 对因此失去引用的 blob 标记 `unreferenced_at`，交给现有回收。现在大约有 3089 个未被引用的 blob。
- `VACUUM INTO` 生成新库再替换。预计主库从 4GB 降到 1GB 以内。新库使用 `auto_vacuum = INCREMENTAL`，后续清理按页回收。
- 跑之前先备份 `regenic.db`。`VACUUM INTO` 不能放进写事务。

证据引用已改成一份产物一行。快照内容是按规范序排好的 `input_refs`，内容哈希等于 `input_hash`。这一行只登记 blob 元数据，正文不另存一份；消息正文仍由事件自己的 `body` 引用钉住。历史迁移 75 留下的逐条引用不改写。新的按会话投影不会再把 `blob_references` 写成平方级。

## 6. 同步平面

| 平面 | 游标 | 锁键 | 落盘 | 外部调用 |
| --- | --- | --- | --- | --- |
| 目录挂载 | 无 | 无 | `connector_stream_members` 挂成内存流，启动时也挂一次 | 只读目录 |
| 实时尾 | `{ start_time }` | 尾自己的 `inflight` | 每轮都写 `connector_push_watermarks`，空页也写 | `live` 名额 |
| 历史补齐 | `{ history_token, history_before }` | `history:` | 只写 `history_cursor` | `history` 名额，`media: false` |
| 附件 | 附件任务表 | `media:` | 只写附件和修订 | `media` 名额 |
| 打开会话 | 不保存 | 不拿历史锁；对尾 `nudge` 时 `skipIfBusy` | 不写游标 | `interactive` 名额 |

历史车道已经传 `media: false`。文本页不再顺带下载附件。

游标按 `sync-cursor-commit` 分列：历史只写 `history_cursor`，实时只写 `live_cursor`，向上翻页不写。实时尾的空页先落 `connector_push_watermarks`，落盘成功后才移动内存游标。锁在 `SyncPlaneGate`：同一平面的同一条流串行，历史、附件、打开会话互不等待。打开会话对尾的 `nudge` 带 `skipIfBusy`。启动时 `mountKnownCatalogStreams` 把已保存的目录成员挂回内存，不再为了挂流去拉目录。

## 7. 连接进程

`lark-cli` 子进程和数据库连接是两套预算，分开算。

- **名额按调用类型分开。** 现在附件下载走 `larkSlotForPoll` 时落在 `history`，16 个附件任务和补历史抢 4 个名额。改成四组独立名额：`interactive` 1、`live` 8、`history` 2、`media` 2。附件只在自己的队列里等。
- **HTTP 优先，子进程兜底。** `listMessages` 已经优先用用户令牌的 HTTP。`downloadResource` 相反，先起子进程，失败再试 HTTP。顺序倒过来，只有没有可用令牌时才起 `lark-cli`。
- **一次调用一个截止时间，重试算在里面。** 子进程单次超时现在是 60 秒，`retryTransientLark` 再重试 2 次，外层期限包不住。列消息 20 秒，下载 30 秒，超时后用现有的 `hostAbort` 杀掉子进程。
- **全部飞书安装共享一个子进程总数上限。** 每类调用的等待和子进程耗时随轮询结果交上，核心按来源记成 `connector_slot_wait_ms` 和 `connector_subprocess_ms`。

## 8. 可观测性与界面

- `connection_wait_ms`、`exec_ms`，按连接和方法。
- `wal_blocked_by_reader`，附带钉住检查点的连接和方法。
- 每个流的落盘水位时间和最后一次成功拉取时间。对应 440。
- 连接器交上的名额等待和子进程耗时，按来源各一行。
- `connection_wait_ms`、`exec_ms`、`wal_blocked_by_reader` 的当前最大值，写明连接和方法。
- 已有的 `event_loop_lag_ms` 放进状态页。100 毫秒起标为偏慢，500 毫秒起标为风险。

设置页读取同步配置和分发策略的超时是 3 秒，失败显示重试。心跳带上每个安装的水位 `updated_at` 和最近一次拉取时间，并写回 `last_push_at` / `last_checked_at`。打开会话先用 interactive 连接画出已入库的窗口，连接器刷新在这页画完之后才在后台开始。

## 9. 落地顺序

每步可以单独合并。前三步不改数据格式。

1. **历史车道传 `media: false`，附件名额与历史名额分开，下载改为 HTTP 优先。** 验收：`source_poll_ms` 的最大值不超过 20 秒。
2. **会话头增量维护，历史页跳过门面刷新。** 验收：大会话补历史时，`commitSyncPage` 的 `exec_ms` 稳定在几十毫秒。
3. **读连接从 1 个改为 2 个 interactive + 1 个 background，打开方式保持 `query_only`，读侧记录 `connection_wait_ms`。** 验收：补历史期间，设置页和心跳在 200 毫秒内返回；`-wal` 不随 background 分段扫描持续增长。
4. **同步平面拆分。** 目录挂载、尾部水位每轮落盘、历史游标独立、打开会话不拿历史锁。一起对应 427、428、440。验收：重启后不打开会话，新消息也能到；打开会话首屏 1 秒内出现。
5. **窗口读，会话版本号替换全量 `read_epoch`。** 验收：在 12.6 万条的会话上做搜索展开，单次读取在百行以内。
6. **词法库、向量库各进自己的 worker。** 验收：投影运行期间 `event_loop_lag_ms` 低于 50 毫秒。
7. **遗留引用清理与 `VACUUM INTO`。** 2026-12-05 已执行并换上。删掉 2610 份旧总结和 4,449,909 行引用。现库 639MB，`blob_references` 238,291 行，事件 226,669，与备份一致。内核启动后：健康检查、心跳、同步设置、偏好、分发策略都在 30 毫秒内返回；收件箱 5 条 285 毫秒；12.6 万条的会话窗口 20 条 13 毫秒。备份已删除。新写入的证据引用已改为每个产物一个快照，哈希等于 `input_hash`。
