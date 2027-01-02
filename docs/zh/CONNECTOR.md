# 连接器

连接器是进程内插件。它读取一个来源；如果支持发送，就把回复写回同一个来源。

本文说明连接器 API。类型定义在 `@regenic/domain`。租约、隔离区、游标见[采集架构](INGESTION_ARCHITECTURE.md)。

本页给实现连接器的人看。想找现成的连接器，见[连接器目录](CONNECTOR_CATALOG.md)。
开发 Agent 应用或执行器连接器还须参考 [Agent 应用连接器会话协议](AGENT_CONNECTOR_PROTOCOL.md)；该协议目前为目标规范，具体生效与兼容条件见协议文档。

- **English:** [../en/CONNECTOR.md](../en/CONNECTOR.md)
- **相关：** [内置驱动](CONNECTOR_DRIVERS.md) · [消息编排](MESSAGE_ORCHESTRATION.md) ·
  [执行器](EXECUTOR.md) ·
  [采集架构](INGESTION_ARCHITECTURE.md) · [技术栈](TECH_STACK.md) ·
  RFC 0004、0005、0006、0008、[0009](rfcs/0009-work-orchestration.md)
- **状态：** Phase 1

## 连接器是什么

连接器注册一个 `ChannelDriver`，带稳定的 `connector_type` 和 `source`。
`source` 由驱动声明，不必事先写进 `CHANNELS`。展示名来自
`installCatalog().channel_label`；没有则回退 `CHANNELS`，再回退 catalog
`title`，最后是 `SOURCE`。这些 catalog 字段是 `CopyRef`，由 API 视图按
`GET /v1/me/engine?locale=` 或 `Accept-Language` 解析。内置 dsh /
feishu 仍在 `CHANNELS` 里，给没有加载驱动的旧 Event 用。

Event、Blob、ACL、身份只能由采集服务写入。`ChannelConnector` 和
`EgressAdapter` 不写这些记录。

能力写在安装上。内核不按驱动名推断能力。

连接器是**申明式**插件，不是调度器。它声明能力、目录、词表和写回别名，
并把本渠道 wire 译成封闭字段。它不选 Recipe、不调执行器、不按业务类型
在插件里分支。内核只读声明：相等匹配、精确别名、catalog 渲染。加一种
任务类型 = 在 `subjectCatalog` 加一条并在入库时盖 `unit_kind`，不改内核
或桌面。

加来源不用改 API 或桌面。每个驱动自己声明 `installCatalog()`，以及可选的
`locales` / `presentInstall` / `writeBackLabels` / `subjectCatalog` /
`parseImport`。引擎页由已注册驱动组装。

随内核发布的包在 `package.json` 里声明 `regenic.plugin`、`id`、
`displayName`、`engines.regenic` 和 `contributes`。内核扫描自己的依赖，
只加载 `contributes.drivers` / `contributes.executors` 点名的导出，不再
扫 `Object.values`。额外包用同一份清单；缺 `contributes` 就是加载失败，
不会退回 duck-type。Nest 不 import 驱动符号。额外包仍由
`REGENIC_PLUGIN_DIR` 或 `REGENIC_CHANNEL_PLUGIN` 加载。启动后新出现的
extra 类型可以热发现（目录 watch，或 `POST /v1/me/plugins/reload`）。
`GET /v1/me/plugins` 和引擎页列出已加载、跳过和失败的包。额外包未签名，
与内核同进程运行。默认投放目录是 `~/.regenic/plugins`（`REGENIC_PLUGIN_DIR`
可覆盖），引擎页会显示这条路径。驱动拿到的是 `ConnectorHost`
（`connectors` / `egress` / `plugin` / `now` / `secrets`），没有
`authority` 或 `ingest`。`plugin()` 的 apply 也是同一套窄 `get`。catalog 里标了 `secret` 的字段写入钥匙串，落库
`config` 不留 token。四种最小形状在 `examples/connectors`。已注册的
`connector_type` 不会被替换；改已加载的包需要重启。内核只对结果第一行与待办选项做精确匹配。

## 端口

驱动只实现已声明的面。未声明的方法不存在；内核直接 501，驱动不必 stub。

| 端口 | 职责 | 何时实现 |
| --- | --- | --- |
| `ChannelDriverCore` | 安装、匹配线程、声明能力 | 每个驱动 |
| `ChannelSourcePort` | `resolveStreams` / `resolveThreadStream` + `poll` | `sync` 且 `source_mode` 为 poll / hybrid |
| Webhook | `bindWebhook` + `verifyWebhook` / `handleWebhook` | `source_mode` 为 webhook / hybrid |
| `ChannelSinkPort` | `bindEgress` / `outboundId` / 可选 `createThread` / 可选通用 egress 队列 | `reply`；`create` 另需 `createThread` |
| Catalog | `locales` / `installCatalog` / `presentInstall` / `probeCatalog` / `listCatalogFieldOptions` / `subjectCatalog` / 可选 `parseImport` | 要出现在引擎页；自带 UI 文案；表单下拉在打开安装弹层时加载；有工单类型时再声明词表；声明 `import_files` 时提供文件导入 |
| Surface | `prompts` / `attention` / `receipts` | 对应能力旗标为 true |
| `EgressAdapter` | 把 `ContentPart[]` 写回同一来源 | 实现了 `bindEgress` |

## 要求

每个连接器必须：

- 实现 `install()`。非法配置抛 `ChannelDriverError("invalid_config")`。
- 对该安装返回 `capabilities(installation)`。停用的安装把 `sync`、
  `reply`、`create` 都报 `false`。`reply` 必须带 `bindEgress` 与
  `outboundId`；`create` 必须带 `createThread`。内核读声明，不读
  `canReply`。符合性由 `verifyChannelDriverConformance` /
  `verifyPollConnectorConformance` 验收。
- 用 `channelRecord()` 发记录。
- 在权威边界内使用确定的 `external_id`。控制台出站 id 含 `:out:`。
- 只有采集服务提交或隔离该页之后，才推进流游标。
- 凭证走 `credentials_ref`：`env:NAME`、`keychain:SERVICE`，以及预留的
  `oauth:HANDLE` / `app:HANDLE`。冒号后是句柄，不是 token。安装表单可以收
  `secret` 字段；内核写入钥匙串并从落库 `config` 删掉。驱动用
  `readInstallSecret` / `host.secrets` 读。环境变量仍走
  `readEnvCredential`。`oauth` / `app` 本阶段不解析。
- 插件可声明 `connector_protocol`。省略视为 `1.0`。内核跳过不支持的版本。
- 故障彼此隔离。一个安装不得拖住另一个。tick 并行拉各启用安装；单次
  `poll` 和整次 tick/catch-up sync 有截止时间，超时释放租约。
- 声明 `source_mode`。省略为 poll。`webhook` / `hybrid` 必须实现
  `verifyWebhook` + `handleWebhook`，以及驱动上的 `bindWebhook`。
  webhook-only 不得声明 `poll`；tick 不拉它。Webhook 校验与翻译之后仍走
  采集，连接器不写 Event。
- 安装级配额是 token bucket，默认 60 次 / 60s
  （`REGENIC_CONNECTOR_QUOTA_TOKENS` /
  `REGENIC_CONNECTOR_QUOTA_WINDOW_MS`）。`0` 关闭。连接器可自报更紧的
  `quota`。内核不按来源名写限速常数。poll 先抢租约再扣配额；抢不到不扣。
  配额用尽放租约并返回 `throttled`，不当成拉取失败。
- 在 `ChannelConnector.limits` 声明上游限制：`max_concurrency`（每个安装同时
  进行的核心拉取数）、`rate`（token bucket，优先于 `quota`）、`page_size`
  （作为 `ConnectorPollOptions.page_size` 传给连接器）。越界字段直接丢弃。
  `PUT /v1/me/connectors/:id/limits` 可在运行时调整（传 `{}` 清除调整）；
  `GET` 返回声明值、运行时值和生效值。用户显式配额仍优先于声明速率，但运行时
  `rate` 只能收紧。运行时调整只在内存里，连接器重连后需重新下发。超过
  `max_concurrency` 的拉取放租约并返回 `throttled`。
- 要改为推送新消息而不是被轮询，声明 `capabilities(installation).push`，并调用
  `POST /v1/me/connectors/:id/ingest`，请求体
  `{ stream_key, batch_id?, events: IngestRecord[], watermark?, media_pending? }`（最多 500 条）。
  每条 `source` 必须等于驱动的 `source`，否则 `403 connector_mismatch`。投递语义
  为至少一次：核心按（`source`, `external_id`）去重，重放同一批返回 `duplicate`。
  ack（`PushIngestAck`）只在事件持久化后返回；只有没有 `retryable_failure` 时才回显
  `watermark`，在此之前批次应留在连接器的 outbox。每个安装有有界队列（排队加
  执行最多 8 批、同时执行 1 批；全局 64 / 4），超出返回 `429` 和 `Retry-After`，
  需退避重试；存储维护期间返回 `503` 和 `Retry-After`。鉴权用
  `x-regenic-ingest-token`，由所有者调用 `POST /v1/me/connectors/:id/ingest-token`
  生成；token 由 personal API key 派生，只能访问该安装的 `ingest`、`limits`、
  `watermarks` 与 `ingest-stats`。核心不再排最新消息拉取。连接器自己发现新消息
  再推上来。飞书、DSH 和 Cursor 在 `startInstallation` 中调用
  `ConnectorHost.livePush.start`，并在 `stopInstallation` 中调用
  `ConnectorHost.livePush.stop`；不要由插件私自导入另一份尾部注册表。每一轮并发用
  `latest` 拉自己的几条流，再调用 `ConnectorHost.push`。核心压力为 critical 时暂停，
  elevated 时降低并发；空流遵守 `idle_ms`，收到 `429` / `503` 的重试提示时暂停下一轮。
  进程重启后从最近一次
  确认的 watermark 继续，并按页往前补，不会只拿最新一页把中间漏掉。
  只有后台 leader 副本拥有进程内 tail；follower 可以接收幂等 HTTP ingest，但交互请求
  不会在 follower 上启动 tail。目录 tick 会核对安装修订并替换陈旧 tail。
  DSH 的完整 session 目录保存在持久化 catalog 中，运行时 stream 仅在打开会话或领取任务时按需挂载。
  打开会话会立刻推这一条流，核心不再为它拉最新页。
  历史和附件拉取仍由核心负责。
  驱动拿到的宿主只属于当前安装：别的安装的流、推送、watermark 和凭据都会被拒绝。
  每个安装有自己的推送队列和自己的新消息尾部。单次拉取超过
  `REGENIC_CONNECTOR_POLL_TIMEOUT_MS`（默认 20 秒）就放弃，下一轮还能继续。
  历史任务在安装之间轮转。连接器留在本进程里，拿不到核心存储，也拿不到别的渠道的凭据。
  声明 `push` 时会写入 `config.live_via = "push"`。
  hybrid 且历史策略为 backfill 时，某条流的第一次 push 会把该流标成 history，
  由核心拉取更早的消息；之后的 push 不改阶段。这些历史拉取会带上
  `push_watermark`，即该流最近一次确认的 watermark（若有）。核心不解释它。
  历史游标仍负责续走。在历史游标出现之前，核心不会把残留的实时租约游标交给
  连接器，以便用 watermark 作为往旧处翻的起点。带 `before` 的上翻不是这次
  历史爬取，也不会带上 watermark。没有 `chat:`、`session:`、
  `channel:`、`agent:` 前缀的 `stream_key` 会作为该次历史拉取的线程目标。
  该流会补进当前目录，不新开普查，目录已经完成时也保留。目录成员和这条流的
  同步状态同一次提交。之后若完整普查不再包含它，仍会删掉。仅 webhook 或
  incremental 的安装保持 live。批次上可选的 `media_pending` 表示连接器还有
  附件待下载：`true` 打开附件通道，`false` 清掉；只对还能被轮询的安装生效，
  ack 里不能有 retryable failure，且至少有一条被接受或判为重复。省略该字段则保留原标志。仅 webhook 的
  安装忽略它。安装/启用时，以及低频后台对账
  （`REGENIC_PUSH_RECONCILE_MS`，默认 5 分钟；`0` 关闭）会调用可选的
  `reconcilePush`，连接器可对照 `GET .../watermarks` 并补推缺口。每轮检查两个
  安装并从下一个继续；同一安装已有对账在飞时跳过，超时按同步时限中止。
  `POST .../reconcile-push` 可强制跑一轮。ack 成功前会持久化 watermark。
  只有推送门已满（在飞达到上限、有批次在排队，或全局排队已满）时，历史领取才整轮
  让位。单独一批正在确认不会冻住回填。某个安装自己有 push 在排队或确认时，这一轮
  跳过它的历史拉取，其他安装继续，领取在各安装间公平轮转。`GET .../ingest-stats` 与
  `/metrics` 暴露每安装的 push 积压、内存中的 ack 滞后、持久化 watermark 年龄、
  最近一次对账结果、ack 延迟、背压、对账耗时，以及已有同步快照时的回填计数。
  卸载安装会清掉该安装在内存中的 push 统计。
- 设置页的“补齐速度”允许用户持久化安装级配额、安装/历史/附件并发、
  每批任务上限和新会话首次拉取数量。`GET /v1/me/sync-settings` 返回当前值、
  默认值与范围；`POST` 传 `{ "settings": { ... } }` 保存完整且经过校验的配置，
  后续拉取直接生效，无需重启。传 `{ "settings": null }` 恢复默认值（含环境变量
  覆盖和连接器自报配额）。未保存配置时维持原默认：60 次 / 60s、4 个安装、
  闲置的更新名额 8（推送不用它）、历史并发 4、附件并发 1、每批上限 32/16、每轮首次拉取 16 个新会话。
  用户显式配额覆盖连接器自报配额，但不能绕过来源服务限流；自适应批量降速和
  内核压力保护继续生效。
  后台、目录与手动同步执行者会在任务边界重新读取共享配置；即使保存请求落到
  非后台主副本，下批任务也会读取新设置。一批已领取的任务保留领取时的并发配置，
  每个安装的执行与超时使用同一份压力降速后的并发预算。自定义租约覆盖跨安装、
  跨通道的最慢串行排队情况，也包含目录任务。
  桌面端先展示“日常同步”和“加快补齐”，数字参数统一收在“高级选项”中。
  新消息由连接器推送，不由这里调速。日常同步保留原默认配置；加快补齐在允许范围内将请求额度、历史并发、
  首次同步新会话数和历史每批上限加倍，不增加附件并发；
  原本不限额的请求配置仍保持不限额。若自动首次同步原先被关闭，加快补齐会将
  其恢复为每轮 1 个新会话。选择模式或恢复日常同步只修改表单，保存后才会生效；
  “取消修改”会还原为上次保存的设置。
- 要出现在引擎页就实现 `installCatalog()`。可选 `presentInstall` 写已装
  行的文案。可选 `writeBackLabels` 列出回写时的精确别名。源系统把工作
  分成不同类型时，实现 `subjectCatalog()`，并在记录上盖 `unit_kind`。
  可选 `parseImport` 加上 `installCatalog().import_files` 会在该卡片上
  放文件选择。内核写 Event；驱动只返回 ingest batch。导入不必先安装。

不允许：

- 由连接器写 Event、Blob、Principal、ACL。
- 把 token 存进 `config`，或从 `/v1/me` 返回。
- 把未知的原生类型映射成 `message`。
- 把正文或密钥放进 `attrs`、日志或隔离区元数据。
- 在记录或安装上写 `recipe_id` / `executor_type`，或在插件里按任务类型
  选执行器。类型是声明，绑定是 Recipe。
- 在 API 或桌面按渠道名加开关。桌面读 `can_send`、`can_create`、`create_with_task`、`await_reply`、`hold_while_working`、`list_title`、`surface.activity`，以及 inbox 上的 `prompts` / `unread` / `can_receipt` / `receipt`。规则页的类型下拉只渲染 `subjectCatalog`。
- 用处理窗口卡住采集。安装表单筛「吃什么」；范围内的工单都同步进来。同时开跑几条是 Recipe `max_concurrent`，不是连接器调度。

## 隔离

连接器是进程内插件。内核用超时、`ConnectorHost`（没有 authority / ingest，包括 `plugin()` apply 里）和失败隔离，不默认出进程。

- tick 并行拉各启用安装。一处抛错或超时不挡其它安装；该安装仍在
  `inflight` 时，下一 tick 跳过它。
- `ConnectorRunner.poll` 对 `connector.poll` 施加截止时间。超时释放租约，
  游标不推进。`source_mode` 为 webhook 时不调用 `poll`。
- `ConnectorRunner.webhook` 先 `verifyWebhook` 再 `handleWebhook`，再交给
  采集。不占 poll 租约，不推进 poll 游标。入口是
  `POST /v1/me/connectors/:id/webhook`。
- 默认：poll 20s（`REGENIC_CONNECTOR_POLL_TIMEOUT_MS`），tick / catch-up
  的整次 sync 30s（`REGENIC_CONNECTOR_SYNC_TIMEOUT_MS`）。设为 `0` 关闭
  超时。
- 每个安装一个 token bucket。默认 60 / 60s；连接器可声明 `quota`。内核不
  为 Slack / 飞书 / 钉钉各写一套常数。
- `probeCatalog`、inbox 回执和会话名查找已经按驱动吞掉失败。
- stdio 出进程宿主留给不可信第三方插件，不在本阶段。

Personal API 编排另有编译期能力边界：每个 `PersonalConnectorService` 显式
创建并持有一份 `ConnectorState`，不再把服务实例强转后交给 helper。安装、
发送、创建会话、webhook、实时拉取和 due-work 模块只声明自身需要的状态能力；
安装和创建会话的恢复通过回调请求 catch-up，不直接操作调度器内部状态。
维护开关始终读取当前值，不复制成上下文快照；定时器和 stream 锁仍由服务
私有持有。共享 DTO 位于 `personal-connector-types.ts`，依赖检查禁止 helper
反向导入所属服务。

## 消息格式

连接器停在 L0：只翻译本渠道的 wire。交出去的是 L1 信封（`IngestRecord`：身份、时间、作者、正文、幂等）和 L2 封闭 `record_class`（`utterance` / `task` / `status` / `prompt`，由 `type` 映射）。L3 发言者只写在 `utterance` 上。L4 线程面由内核投影，L5 WorkItem 由策略开单，L6 执行器另挂。见[消息编排 · 分层](MESSAGE_ORCHESTRATION.md)与 [RFC 0009](rfcs/0009-work-orchestration.md)。不得在安装上标注「人聊 / Agent」。

| 名称 | 类型 | 说明 |
| --- | --- | --- |
| `source` | string | 驱动声明的渠道 id。展示名走 catalog，不要求先登记 `CHANNELS` |
| `kind` | `user` \| `assistant` \| `system` | 从原生事件映射 |
| `direction` | `inbound` \| `outbound` | 读进来是 inbound。控制台回复是 outbound |
| `content` | `ContentPart[]` | `body`，外加可选的 `attachment` |
| `capabilities` | `{ sync, reply, create, await_reply?, list_title?, hydrate_on_open?, prompts?, attention?, receipts?, create_with_task?, hold_while_working? }` | 由 `ChannelDriver.capabilities()` 返回 |

`channelRecord()` 把 surface（`channel`、`kind`、`direction`，以及可选的
`conversation_label` / `conversation_kind` / `unit_kind` / `actor_label` /
`activity` / `conversation_attributes`）附在记录上。`conversation_attributes`
是会话级字符串表，不是这条消息的字段。不带这个字段表示不改会话上已有的表；
带上，包括 `{}`，表示整张替换，`{}` 就是清空。同一批里有多条时，以发生时间
最晚的一条为准；后到的另一批如果带了这张表，直接替换，不再和上一批比时间。
最多 8 个键。键以小写字母开头，只含小写字母、数字和下划线，最长 32。值去掉
首尾空白，最长 200，空值丢掉。Regenic 不解释这些键，也不从正文里摘。个人
收件箱、会话目录和上下文检索都不返回这张表；扩展只能从变更流的
`conversation.attributes` 读到。键的显示名由连接器在 `subjectCatalog()` 的
`conversation_fields`（`{ key, label, type?, options? }`，`label` 是文案引用）里声明，
扩展经 `/v1/extension/sources` 读到。`type` 可选：不写或 `text` 是文字，`number` 表示值
是不带单位和千分位的十进制数，`date` 表示值写成 `YYYY-MM-DD`，`datetime` 表示值是以 `Z`
结尾的 UTC ISO 8601 时刻，`enum` 表示值是 `options` 里某项的 `value`。状态这类会被筛选的字段
用 `enum`，记录里写稳定编码，显示文字放在选项的 `label` 里。值仍是字符串，Regenic 不校验。见 [RFC 0012](rfcs/0012-conversation-attributes.md)。
自动化可以把这些字段组成最多三层的 AND/OR 条件树，也可以在相关字段变化且新值满足条件时触发。连接器应把会参与筛选的状态声明成稳定类型，并在同一条负责属性包的记录上整包改写；不要靠显示文字或消息正文模拟列。
`conversation_kind` 是拓扑（`group` / `direct`），
只给人看。`unit_kind` 是工单类型，给 Recipe 相等匹配，不是对话名，也不
是 `record_class`。`activity` 是渠道无关的线程状态：`working`（对端还在
处理，尚无可见正文）或 `awaiting_user`（对端在等用户在原渠道回答）。桌面
只读该字段，不按驱动名推断角色、方向或「是不是卡住了」。
`await_reply` 也由驱动声明：发送后若对端还会继续干活（会话 Agent），
设为 true；飞书这类聊天渠道不写。桌面只在 `await_reply` 为 true 且最近
一条是 outbound 时，才显示「已发送，等对端」。这不是第三条 `activity`，
只是对驱动声明的展示。
`create_with_task`：创建会话必须带上第一条用户任务。桌面先开本地草稿；
`createThread` 收 `text` 并开工；内核种出站、不等首次 poll。不写则立刻建
空会话，第一条走普通回复（DSH）。
`hold_while_working`：`working` 期间的跟发由本连接器暂存，桌面可显示条数。
不写则跟发视为已送达（对端自己排队，DSH `session.prompt` queue）。
`list_title` 同样由驱动声明：聊天渠道设 `conversation`，列表标题用
`conversation_label`（群名、频道名、单聊对方）；会话 Agent 设 `prompt`，
列表标题用该会话第一条用户消息（跳过开头的 system 注入，找不到才回退到可见消息脸，避免退化成 session id）；不写则用可见消息脸。桌面不按渠道名分支。旧 Event 缺会话名时，驱动可实现
`resolveConversationLabels`，inbox 装饰层补上，不改历史正文。
`prompts` / `attention` / `receipts` 是另一条渠道无关的缝（Thread Surface）。两条已读面分开：`attention` 是「我有没有看对方」的会话未读（列表绿点，权威是本地 `last_read_*`）；`receipts` 是「对方有没有看我这条」的出站回执（气泡 Sent/Read，权威是连接器现查）。store 只存 Event 与 `last_read_*`；core 用最新 inbound 和游标算未读，并规范化答案形状；连接器只翻译本渠道控制面（mux / `read_status` / `read_users`），不得让内核认识 `om_` 或 `rpcId`。内核经 `installation + thread` 解析，桌面只读 inbox 上的 `prompts` / `unread` / `can_receipt` / `receipt`，不按 `dsh` / `feishu` 分支。Prompt 不入库为 Event；答题走 `POST /v1/me/conversations/prompts`，禁止再走 egress。已读本地游标在 `conversation_prefs.last_read_*`，这是 PC 已读权威；来源覆盖只能补未读，不能把本机没开过的会话消成已读。`receipts` 只在真实 API 存在时声明；飞书用户态 `read_users` 不得拿来当会话未读。详见 [RFC 0008](rfcs/0008-thread-surface.md)。

对端只有不可见劳动、且还没有可见回复时，连接器可另发一条
`type: "thread_status"` 记录（`activity: "working"`）。编排把它留在当前工作。
桌面用它做状态条，不画成聊天气泡，也不用它当会话标题。最后一条可见消息
已经是 Agent 回复时，不再挂「对端还在处理」——回复后面的工具/推理不算在等回复。
列表 `heads` 只露出该会话上一条可见消息（不必仍在当前工作），不附带
更新的 `working` 标记，也不水合全文。只有
`working`、没有任何可见消息的会话不进列表，避免标题退化成 session id。
过期的 `working` 也不再显示。

同一会话里，本地出站和渠道 history 回声的同一句话只保留一条 Event。

### 线程 id

格式：`source:target`。

例如：`dsh:<sessionId>`、`slack:C123`、`feishu:oc_…`。

`ChannelDriverRegistry` 用 `installation + thread` 解析。多条安装都能匹配时，
`ownsThread` 优先于第一条匹配。

### 工单类型（`unit_kind`）

私有插件常把工作分成不同类型，并且**每个任务实例一条对话**。对话名
不稳定，不能当路由键。`record_class=task` 只说明「这是工单」，不能区分
「订单复审」和「线索跟进」。

连接器做三件申明式的事：

1. `subjectCatalog()` 公布词表。`id` 由连接器保证跨插件唯一（约定
   `{source}.{native}`，例如 `private.order_review`）。内核不解析点号。
2. 入库时用 `channelRecord({ unit_kind })` 盖章。类型从源 API / 表单 /
   管道读出。猜类型留在 L0。不要用对话名当类型，也不要把类型写进
   `conversation_kind`。同一任务实例的**每条**记录都盖同一 id；列表只拉
   heads（最后一条可见消息）。只盖首条，芯片会丢。
3. 安装表单若要限制同步范围，用 catalog `fields` 筛类型。那是「吃什么」，
   不是「怎么处理」。同时处理几条写在规则的 `max_concurrent` 上。

内核只对 `Recipe.match.unit_kind` 做字符串相等。特异性：`thread_id` >
`unit_kind` > `source` > `record_class` > `thread_facet`。只写
`unit_kind` 就算具体。组织用 Recipe 绑执行器；`executor_config` 仍是
不透明袋。连接器禁止写 `recipe_id`。

聊天渠道没有业务类型就省略 `subjectCatalog`。源侧没有类型字段就不要盖章，
让粗 Recipe（`source` + `task`）兜底。

列表和线程头用 catalog 的 `label` 画类型芯片，不按渠道名分支。没有词条时
回退显示 `unit_kind` id。对话名仍然只做标题。本机回复和自动任务回写都会
把线程上已有的 `unit_kind` 抄到出站记录上，避免 heads 被盖掉。

## ChannelDriver

```ts
interface ChannelDriver extends ChannelDriverCore, ChannelSourcePort, Partial<ChannelSinkPort> {
  capabilities(installation): {
    sync; reply; create;
    await_reply?; list_title?; hydrate_on_open?;
    prompts?; attention?; receipts?;
    create_with_task?; hold_while_working?;
  };
  resolveConversationLabels?(installation, threads, env): Promise<Map<string, string>>;
  listPrompts?(installation, thread, host, env): Promise<ThreadPrompt[]>;
  answerPrompt?(installation, thread, answer, host, env): Promise<{ accepted: boolean }>;
  waitThread?(installation, thread, host, env, onNotify): (() => void) | undefined;
  readAttention?(installation, threads, host, env): Promise<Map<string, ThreadAttention>>;
  ackAttention?(installation, thread, ack, host, env): Promise<void>;
  readReceipts?(installation, threads, host, env): Promise<Map<string, MessageReceipt>>;
  surfaceGeneration?(installation, host): string;
  locales?(): PluginLocaleTable[];
  installCatalog?(input?): DriverInstallCatalog;
  presentInstall?(installation, input?): { label: CopyRef; detail: CopyRef | null };
  writeBackLabels?(label): string[];
  subjectCatalog?(): {
    kinds: Array<{ id: string; label: CopyRef }>;
    conversation_fields?: Array<{
      key: string;
      label: CopyRef;
      type?: "text" | "number" | "date" | "datetime" | "enum";
      options?: Array<{ value: string; label: CopyRef }>;
    }>;
  };
  probeCatalog?(input): Promise<ConnectorCatalogProbe>;
  listCatalogFieldOptions?(input): Promise<ConnectorCatalogProbe["field_options"]>;
}
```

| 方法 | 说明 |
| --- | --- |
| `install` | 只持久化非密钥配置。飞书存 `sync_mode`（默认 `conversation`：当前会话优先 / `balanced`：均衡 / `context`：后台慢慢检查）加 `selection=recent`（默认）加 `kinds`（`group` / `p2p`），`selection=all` 加 `kinds`，或勾选的 `chat_ids`。`sync_mode` 与收取范围独立；内核按通用键映射 idle 预设，不按渠道名分支。`POST /v1/me/connectors/:id/config` 走同一套校验，改配置不丢游标。DSH web 可以不填 `session_id`（跟全部会话）。托管 API 忽略公网 DSH URL，改用 `REGENIC_DSH_BASE_URL`。 |
| `matchesThread` | 该安装能否处理这条线程。 |
| `ownsThread` | 该安装是否优先匹配。多条安装都能匹配时使用。 |
| `capabilities` | 该安装的 `sync` / `reply` / `create`，以及可选的 `await_reply`、`list_title`、`hydrate_on_open`、`prompts`、`attention`、`receipts`、`create_with_task`、`hold_while_working`。`await_reply`：DSH / Cursor 为 true；飞书不写。`list_title`：飞书为 `conversation`；DSH / Cursor 为 `prompt`（第一条用户消息）。`hydrate_on_open`：打开会话时让连接器推送这一条流；飞书为 true。`prompts`：DSH web 为 true，CLI 不写。`attention`：飞书为 true（来源 hint；本地游标所有渠道都有）。`receipts`：飞书为 true；DSH / Cursor 不写。`create_with_task` / `hold_while_working`：Cursor 为 true；DSH 不写。 |
| `resolveConversationLabels` | 可选。给缺 `conversation_label` 的旧线程补会话名。只读本地已有名字：飞书用安装里的 `chat_names`。不得为了补名去 `listAllChats` 或挡住打开会话。 |
| `listPrompts` / `answerPrompt` | 可选。活的待决决策。DSH web 挂 mux，把 `question/requested` / `approval/requested` 映射成渠道无关 Prompt，答题走 `/api/respond`。`not-pending` 视为已解决。 |
| `waitThread` | 可选。该线程 inferior 的 wait fd。DSH web 订阅 mux 上的 `session/event`（`turn/start` / `turn/end`）和提问帧；内核 follow 该流把活页入库，再 `status()` reap。连接器不得写 Event。没有 wait 的渠道仍靠 history poll 兜底。 |
| `readAttention` / `ackAttention` | 可选。来源已读覆盖（我看对方）。飞书对最新 inbound `om_` 调用户态 `read_status`；失败或官方已读都不消本机未读。ack 先写本地游标。 |
| `readReceipts` | 可选。对端是否已读我的出站。飞书对 `:out:om_` 调用户态 `read_users`。空 items 是 Sent。不得用来源会话未读。 |
| `surfaceGeneration` | 可选。活 surface 世代，拼进 `inbox_digest` 的 `&s=`，审批弹出时桌面轮询能看见。 |
| `resolveStreams` | 每个拉取单元一条 `ConnectorStream`。飞书：勾选的 `chat:<id>`；`selection=recent` 或 `selection=all` 时只跟内核传入的 `options.threads`（当前工作 ∪ 打开中的会话）以及目录最近一页里新出现的 `chat_id`（约 2 分钟缓存）。`selection=recent` 的目录只列最近活跃一页；`selection=all` 才分页 census 全部会话。不在这个集合里的流要卸掉。不得读 inbox，也不得每个 tick `listAllChats`。DSH web：每个会话 `session:<id>`。可选 `pace`：`idle_ms`（历史或附件空转后可跳过）、`catch_up_pages`（补齐一轮最多几页）。新消息由连接器推送，不由这里调速。不写则每次补齐扫 1 页（DSH 不写 `pace`，保持每次 1 页）。内核只读声明，不按渠道名分支；当流声明了 `idle_ms` 或安装配置了通用 `sync_mode` 时，内核套用活跃面 / 非活跃面 idle（`pacedStreamIdleMs` + 意图预设），连接器不得自行编码 active/inactive。 |
| `createThread` | 可选。`create` 为 true 时必须实现。未声明则内核 501。声明了 `create_with_task` 时收 `options.text` 并开工；未声明则只建空会话，第一条用户文本走普通 send。 |
| `bindEgress` | 可选。`reply` 为 true 时必须实现。未声明则内核 501。 |
| `outboundId` | 控制台发送的稳定 id。含 `:out:`。 |
| `listEgressQueue` / `ackEgressQueue` | 可选。给无法在进程内写回渠道的适配器（本机浏览器扩展）排空队列。暴露为 `GET/POST /v1/me/connectors/:id/egress`，不是按渠道单独开的 API。 |
| `locales` | 可选。插件自带的英文（源）和中文表。第一方驱动必须实现，否则 catalog 会露出 key。 |
| `installCatalog` | 可选。引擎页卡片。不写则不出现。DSH、飞书、Cursor 和额外插件用同一个方法。文案字段是 `CopyRef`，不是已译句子。`setup_steps` 是弹层里的编号步骤；桌面渲染已经解析好的字符串。 |
| `presentInstall` | 可选。已装行的标题和细节（`CopyRef`）。 |
| `writeBackLabels` | 可选。某个待办选项的精确别名。内核只对结果第一行做匹配。 |
| `subjectCatalog` | 可选。工单类型词表。规则页按 `id` / `label` 渲染；内核只做相等匹配。不写则该来源没有类型维。`conversation_fields` 可选，给本渠道放进 `conversation_attributes` 的键起显示名，可选声明 `type`（`text`、`number`、`date`、`datetime` 或 `enum`；`enum` 另带最多 50 个 `options`），最多 8 个，键规则与属性相同。 |
| `probeCatalog` | 可选。本机服务 / 环境是否就绪。不得在这里枚举来源资源（会话列表、agent 列表）。 |
| `listCatalogFieldOptions` | 可选。安装/编辑弹层的下拉选项。内核只在用户打开表单时调用，不在 `GET /v1/me/engine` 上调用。 |

`ChannelDriverError` 错误码：`invalid_config`、`missing_credentials`、
`sync_failed`、`send_failed`、`unsupported_channel`、`no_sender`、
`throttled`。

```ts
interface ConnectorStreamPace {
  idle_ms?: number;
  catch_up_pages?: number;
}

interface ConnectorStream {
  stream_key: string;
  connector: Pick<ChannelConnector, "poll">;
  pace?: ConnectorStreamPace;
}
```

`pace` 由连接器按流声明，只用于历史和附件补齐。新消息由连接器推送；内核不再排最新消息拉取，`idle_ms` 也不决定新消息多久到一次。历史或附件这一轮空转后，后台任务可以跳过声明了 `idle_ms` 的流。内核仍把当前工作和打开中的会话经 `options.threads` 传给连接器，用来挂上这些流；新会话靠最近一页目录按 TTL 发现。不在集合里的流卸掉。打开会话会让连接器推送这一条流。本地没有更早消息时，上翻再要 1 页更早的。显式补齐才按 `catch_up_pages`（内核封顶）往前赶。不写 `pace` 则每次补齐扫 1 页。飞书写 `{ idle_ms: 15_000, catch_up_pages: 5 }`；DSH / Slack 不写。

## ChannelConnector

运行时按 `source_mode` 调用方法。省略即为 poll。Webhook、回填、成员同步
未声明则方法不存在，内核不会调用。符合性由
`verifyConnectorSourceMode` 验收。

```ts
interface ChannelConnector {
  readonly source: string;
  readonly source_mode?: "poll" | "webhook" | "hybrid";
  readonly quota?: { tokens: number; window_ms: number };
  readonly limits?: { max_concurrency?: number; rate?: { tokens: number; window_ms: number }; page_size?: number };
  poll?(cursor: ConnectorCursor | null, options?: ConnectorPollOptions): Promise<PollResult>;
  capabilities?(): ConnectorCapabilities;
  verifyWebhook?(request): Promise<VerifiedWebhook>;
  handleWebhook?(webhook): Promise<IngestBatch>;
  backfill?(range): AsyncIterable<IngestBatch>;
  syncMembers?(scope): Promise<MembershipBatch>;
}
```

`PollResult.batch` 是 `IngestBatch`（`schema_version: "1.0"`）。

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `connector_id` | string | 安装 id |
| `org_id` | string | 权威边界 |
| `delivery_id` | string | 每一页唯一 |
| `records` | `IngestRecord[]` | 用 `channelRecord()` 构造 |
| `received_at` | string | ISO 时间 |
| `next_cursor` | string，可选 | 下一页位置 |

记录规则：

- 每个 content part 只能有 `bytes`、`text`、`external_locator` 之一。
- `external_locator` 由连接器自己拉取。核心不接收来源凭据。
- 来源私有字段放 `attrs`。不要放长正文或密钥。

## EgressAdapter

```ts
send(intent: SendIntent): Promise<DeliveryReceipt>
```

`SendIntent.content` 是 `ContentPart[]`（`body` 加附件）。适配器把这份信封写回同一来源和线程。

回复客户端应为一次发送固定 `client_request_id`，重试时复用同一个值。
API 在调用渠道前持久化原子发送认领；同一组织、同一请求键只有一个调用者能发送。
未提供键时 API 会生成，并在成功响应中返回；需要应对响应丢失的客户端必须预先生成键。
网络错误、未确认接收和历史 `failed` / `pending` 记录均视为结果不确定，
返回 `send_uncertain`，不会超时后自动重发；请先核对渠道中的消息。
只有能确认整次发送尚无任何消息被接收或入队时，适配器才能抛出
`SendNotAcceptedError`；不能仅凭 `throttled` 等错误码判断，多段发送尤其如此。
API 将这类记录持久化为 `rejected` 并返回原错误（例如 429），同键、同会话
重试通过原子认领恢复发送；历史 `failed` 仍视为不确定。带 egress 队列的驱动
对入队前的参数校验、队列容量和限流拒绝使用此分支。队列拒绝只证明本次
enqueue 未成功，不代表此前的多段发送没有副作用。
拒绝状态落盘失败时返回 `send_rejection_pending`（503），不授权自动重发。
SQLite schema 52 / PostgreSQL schema 53 增加此状态，不重新解释旧记录；
API 与 worker 需一起升级，旧二进制不能打开新版本数据库。
确认渠道接收后，API 保存回执及原始正文、附件的恢复材料。
此后同键重试只修复本地入库和消息别名，不再调用渠道，且使用原始内容。
首次本地持久化失败返回 `send_recovery_pending`（503）；仍只允许复用原键恢复。
旧 `accepted` 记录若没有恢复材料，返回 `send_recovery_unavailable`，应刷新渠道而不是重发。
渠道已接收、回执尚未落盘时崩溃，仍可能留下不确定记录；这里不承诺端到端 exactly-once。

支持幂等的适配器应从 `SendIntent.idempotency_key` 为每条渠道消息派生稳定且不同的键。
飞书按安装、会话、请求键及文本 / 图片 / 文件位置派生 UUID。
上游去重可能有时间窗口，其他适配器也可能不支持；仅提供幂等键不代表可以安全重试。

## 目录

`GET /v1/me/engine` 返回 catalog。引擎页在安装和「编辑范围」时用弹窗渲染这些字段。未齐前置时主按钮写「设置」，仍打开同一张弹层。

驱动只有声明 `installCatalog()` 才会出现；DSH、飞书、Cursor 和额外插件用同一个方法。宿主不另写一份名单。`singleton: true` 只允许装一条。已装行的文案由 `presentInstall` 提供；不写则用 catalog 的 `instance_label` / `instance_detail_key`，再退到安装 id。桌面不按类型写死字段、标题或导入器。安装记录带 `settings`（非密钥配置的字符串形式），用来回填编辑表单。引擎 catalog 还会带上驱动的 `source` 和 `subjectCatalog` 词表，给规则页选 `unit_kind`。

catalog、展示、词表标签、探测 hint 和执行器调用字段返回 `CopyRef`：消息 id、`{ key, params }` 或 `{ literal }`。表里没有的裸字符串按原样显示（extra 和机器名）。`locales()` 是插件表。API 视图按 `GET /v1/me/engine?locale=` / `Accept-Language` 解析（收件箱、会话、执行器同样）。poll / ingest / send 永不收 locale。文档 URL 用 `href: string | { en, zh }`，不用 `_zh` 后缀。宿主不另维护一份翻译表。

额外包由 `REGENIC_PLUGIN_DIR`（每个带子 `package.json` 的子目录）或 `REGENIC_CHANNEL_PLUGIN`（一个模块 id 或路径）加载。每个额外包的 `package.json` 必须写 `regenic.contributes`。公开树不写私有包名。已注册的 `connector_type` 不会被额外包盖掉。启动后可以热发现新的 extra 类型；替换已加载的包仍需重启。显式插件缺失或无效时记入失败/跳过并打日志。`GET /v1/me/plugins` 返回这份库存。

工单写回时，内核把结果第一行与活的待办选项做精确匹配。`writeBackLabels(label)` 可给该选项加别名。宿主不维护同义列表。

| 字段 | 说明 |
| --- | --- |
| `fields` | `key`、`label`（`CopyRef`）、是否必填、默认值、`visible_when`、可选 `multiple` + `options` |
| `prerequisites` | 环境变量或本机服务，带 `ready` 和 `hint`（`CopyRef`） |
| `setup_steps` | 编号步骤：`title`（`CopyRef`），可选 `body` / `command` / `href` / `visible_when`。`href` 是 URL 或 `{ en, zh }`。弹层表单上方渲染；`command` 可复制。桌面不按渠道名写死步骤 |
| `import_files` | 引擎卡片上的文件选择：`accept`，可选 `max_bytes` / `title` / `description`（`CopyRef`）。需同时实现 `parseImport`。通用入口是 `POST /v1/me/imports` |
| `docs` | 研发规范。引擎页在「连接器」标题旁统一渲染一次，点开跳到 GitHub 网页。不当安装向导 |

token 是前置条件，不是表单字段。内核不会替用户装 CLI 或起本机服务。
`ready` 为 false 时，`hint` 写出该跑的命令。飞书会分两档：没装二进制，
或装了但未登录。DSH 同样由连接器探测：`dsh web` 是否可达，以及 PATH 上
有没有 `dsh`。

监测写在驱动的 `probeCatalog()` 里。API 把上次探测结果缓存后立刻返回引擎快照，不在这条请求上等待 CLI / 远端。表单选项走 `GET /v1/me/engine/catalog-options`。加来源不用改 API 或桌面。

### 类型化表单

Core 定义字段与组件协议，连接器声明参数并在后端执行专属校验和归一化，
PC 只渲染统一组件，不加载连接器提供的 UI 代码。DSH、飞书和 Cursor 已声明
`form_version: 2`；每个字段的 `type` 是 `string`、`number`、`boolean`
或 `string_array`。默认值使用同类型。安装与编辑在调用驱动 `install` 前
走相同的 Core 校验，隐藏字段保留在编辑草稿中，但不提交。V2 的 `settings`
保留数组、数字和布尔值；旧 catalog 保留字符串/CSV 回填，安装和编辑入口仍
能适配旧客户端提交的 CSV 多选值。

字段值校验和条件显示共用 `@regenic/connector-contract/form` 的纯规则；
这个浏览器安全入口不加载宿主、存储或连接器运行时代码。PC 从契约派生字段类型，
只补充本地化文案；API 把规则错误转成 HTTP 错误并执行最终校验，
来源专属校验仍由驱动负责。

组件支持 `text`、`password`、`directory`、`select`、`multi_select`、
`number` 和 `switch`。`description`、`group` 使用连接器自己的 `CopyRef`，
`advanced: true` 把对应分组默认折叠；数字可以声明 `min` / `max`。
`allow_custom: true` 把静态选项当作建议，而不是封闭枚举；Cursor 模型使用此标记，
保留自定义模型 ID 的能力。
多选和动态选项组件也会在声明 `allow_custom` 时提供自定义值输入。
添加时去除首尾空白并避免重复；类型化数组保留单个值中的逗号，
自定义选中项和建议选项一样可以移除。

声明 `dynamic_options: true` 后，PC 调用 `POST /v1/me/engine/catalog-options`，
提交 `connector_type`、`field`、`query`、`cursor`、`limit`（1–100，默认 50）
和 `values`。Core 只向加载器传递 `options_depends_on` 明确列出的非秘密字段，
响应包含 `options` 和可选的 `next_cursor`。连接器可以实现
`listCatalogFieldOptionsPage`，使用来源原生搜索与分页；没有该方法时，API
对原有 `listCatalogFieldOptions` 返回的列表做本地化搜索、依赖过滤和分页，
这一兼容路径仍会读取来源列表。PC 对搜索做防抖，取消过期请求，跨页保留
已选 ID 与名称。旧 GET 入口继续可用。加载失败返回
`catalog_options_failed`（502），不再伪装成成功的空列表。
选项请求与组件渲染分离；搜索、依赖或连接器变化时，游标和结果一起重置，
旧请求的页面不能混入新结果。重叠页面按选项 ID 合并。动态结果不是封闭枚举，
只有未声明 `allow_custom` 的静态选项限制值的集合。

`secret: true` 或密码组件标记的字段不回显原值。
`GET /v1/me/connectors/:id/credentials` 只返回各字段是否已保存的布尔状态，
不包括环境变量兜底凭据。编辑提交时，省略或空字符串表示保持，非空字符串
表示替换，显式 `null` 表示清除；必填凭据不能清除。点击“移除”只改变草稿，
保存时才执行。使用独立旧凭据存储的连接器可以实现
`catalogCredentialStatus`、`clearCatalogCredential` 后端钩子；Cursor 通过
这两个钩子兼容。读取或清除失败会显式报错，不当作“未设置”。
API 把凭据清除操作与驱动输入分离，只有可见且通过校验的清除意图，
才能进入通用密钥存储或连接器自己的清除钩子；隐藏字段上的 `null` 不执行清除。

内置 DSH / 飞书 / Cursor 的能力表、kind 映射和安装前置见[内置驱动](CONNECTOR_DRIVERS.md)。

## 范围外

- OAuth 安装
- 连接器市场
- 出进程 / stdio 插件宿主

## 连接身份

安装目录可声明 `identity: { mode: "none" | "shared" | "isolated" }`。未声明时保留旧行为。`singleton` 独立限制安装数量。身份选择方式由驱动实现。

可选的 `observeConnection(installation)` 返回 `authorization` 和可选的 `quotas`。通过 `GET /v1/me/connectors/:id/observation` 读取单个连接。无观察能力、停用、插件缺失或无需身份时，`observation` 为 `null`。探测失败返回 `unknown`。只展示状态，禁止返回凭证和用户标识。详见[应用安装与身份](ACCOUNT_INSTALLATION_DESIGN.md)。

仅对 [Agent 池](AGENT_POOLS.md) 的成员，连接器可以为约束所有新启动的额度窗口声明 `scope: "agent_start"` 和稳定的 `kind`，并用 `agent_retry_at`（ISO 时间）声明限流截止时间。模型专用额度不得标为全局启动约束。 可用 `remaining_decimal` 和 `unit` 展示精确金额。Core 不用金额推算任务数。

支持独立登录的驱动实现可选纯函数 `accountBinding(installation)`，在安装草稿和持久化实例上返回一致的非空比较键。共享登录返回 `null`。无法解析已绑定身份时应报错。比较键不含密钥，不受令牌轮换影响，不作为额度分组键。未实现该函数的旧版 `isolated` 驱动沿用 `credentials_ref` 变更检查。

驱动需隔离持久化标识、明确实现 `ownsThread` 并在调用服务商前核验当前授权。宿主仅向界面投影 `account_mode`。切换绑定应新建连接，保留历史路由。

### 可选推理预览

普通消息驱动只需实现 `ChannelDriver`。支持新推理的驱动可额外实现 `AgentInferenceSource`，声明 `inferenceBilling`（`included` 或 `paid`）并实现 `inferenceCapacity(installation, model)`。按指定安装和模型检查访问，返回 `access`、可供该模型使用的整次请求数 `requests` 和可选的 `tokens`。无上限用 `"unlimited"` 表示请求数，未知用 `null`。省略 `tokens` 表示该路径没有单独的 Token 限制。禁止提交任务或暴露账号、密钥及原始响应。该调用受安装停用和卸载保护。
