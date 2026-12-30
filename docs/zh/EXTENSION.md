# 扩展协议

- **状态：** 草案
- **协议版本：** 1.1
- **相关：** [连接器](CONNECTOR.md) · [执行器](EXECUTOR.md) · [桌面端](DESKTOP.md)

扩展是在 Regenic 之外独立运行的程序。它按本协议读取 Regenic 的记录变化，并把自己的页面挂到桌面端。Regenic 只实现协议，不加载扩展的代码，也不知道扩展做什么。

连接器把外部数据送进 Regenic；扩展从 Regenic 读出数据，做 Regenic 之外的事，例如报表、导出、审计。

## 1. 边界

Regenic 提供：

1. **变更流：** 记录每一次新增、修改、删除，按顺序推出，可以续读。
2. **界面挂载：** 桌面端导航里的扩展页面，以及链路页上的摘要位置。
3. **打开记录：** 扩展页面请桌面端打开某条消息、会话或运行。
4. **进程管理：** 桌面端按声明启动、停止和重启扩展。

扩展是用户自己安装的本机程序，与用户同权限。协议不能阻止它直接打开本机的数据库文件。下面这些是协议约定，由实现遵守，不是安全隔离：

- Regenic 不把权威库的路径和连接交给扩展，扩展的凭据只能访问变更流。
- 扩展不发消息、不改工单、不触发链路。
- 扩展的代码不加载进内核进程，也不进入桌面端的工作台页面。

协议保证的是：Regenic 不依赖扩展才能工作；扩展崩溃、变慢或被停止，不影响内核、连接器和其余页面。

首版只支持桌面端连本机 sidecar 内核。连远端内核时，扩展不启动，入口不出现。

## 2. 声明

每个扩展是一个目录，根目录有 `regenic-extension.json`：

```json
{
  "id": "example.reports",
  "name": "报表",
  "protocol": "1",
  "start": { "command": "node", "args": ["dist/main.js"] },
  "subscribe": ["message", "conversation", "work_run"],
  "pages": [{ "id": "main", "nav_label": "报表", "nav_labels": { "en": "Reports", "zh": "报表" }, "path": "/" }],
  "summaries": [{ "slot": "recipe", "path": "/summary/recipe" }]
}
```

| 字段 | 说明 |
| --- | --- |
| `id` | 稳定标识，发布后不改 |
| `name` | 显示名 |
| `protocol` | 依赖的协议主版本。与 Regenic 的主版本不一致时不启动 |
| `start` | 启动命令。工作目录是扩展目录 |
| `subscribe` | 要读的记录种类。变更流只给这些种类 |
| `pages` | 导航里的页面。`path` 是扩展自己服务上的路径。`nav_label` 是默认导航名，旧版本桌面端只认它。`nav_labels` 选填，按界面语言给出导航名 |
| `summaries` | 摘要位置。首版只有 `recipe`（链路页） |

扩展放在 `REGENIC_EXTENSION_DIR` 指向的目录下，一个子目录一个扩展。没有 `regenic-extension.json` 的子目录直接跳过。桌面端启动时读取这些声明。声明不完整、`id` 重复或协议版本不符的扩展不启动，原因显示在设置页的扩展列表里。

## 3. 进程

桌面端像管理本机 sidecar 一样管理扩展：

1. 内核就绪后，桌面端为每个扩展分配本机端口和数据目录，生成两份凭据。此时还不启动扩展。数据目录按扩展 `id` 放在当前数据目录下，重启沿用同一个目录。启动命令是 `node` 时，用桌面端启动 sidecar 的那个 Node 可执行文件，不依赖终端里的 PATH。
2. 启动时传入环境变量：

| 变量 | 含义 |
| --- | --- |
| `REGENIC_EXTENSION_ID` | 扩展 `id` |
| `REGENIC_API_ORIGIN` | 内核地址，只用于变更流 |
| `REGENIC_EXTENSION_TOKEN` | 读变更流的凭据 |
| `REGENIC_EXTENSION_PAGE_SECRET` | 校验桌面端来访的凭据 |
| `PORT` | 扩展监听的端口，只监听 `127.0.0.1` |
| `REGENIC_EXTENSION_DATA_DIR` | 扩展专用的可写目录 |

3. 启动扩展之前，桌面端用自己已有的个人 API 凭据向内核登记：

```ts
interface ExtensionRegistration {
  id: string;
  subscribe: string[];
  token: string;
}
```

`PUT /v1/me/extensions/:id`，请求体为上面的对象。登记只放在内核内存里，不写入权威库。内核只接受已登记的 `token`，并且只返回 `subscribe` 里的种类。内核重启后登记消失，桌面端在内核恢复后用同一份凭据重新登记，扩展进程不必因此重启。扩展停止、登记被替换或桌面端退出时，桌面端 `DELETE /v1/me/extensions/:id`，内核立即拒绝旧凭据。

4. 登记成功后，桌面端再执行 `start`。
5. 扩展在带有 `X-Regenic-Page-Secret` 的 `GET /health` 返回 200 后视为就绪。进程还活着时，宿主最多等 60 秒；这期间侧栏显示入口并标明「启动中」。超过 60 秒仍未返回 200，才结束进程并标为「未响应健康检查」。桌面端每次探活都带上这份凭据。
6. 扩展退出时，桌面端按退避间隔重启；连续失败后停止重启，入口显示「不可用」。
7. 桌面端退出、切换数据目录或换内核时，先停止扩展并撤销登记。

两份凭据每次启动重新生成，不写入磁盘。扩展读变更流得到 401 时，视为尚未登记，按间隔重试，不退出。设置页可以移除一个扩展，并同时删除它的数据目录。

## 4. 变更流

扩展带 `Authorization: Bearer <REGENIC_EXTENSION_TOKEN>` 调用。凭据只能访问本节的接口，只能读声明里 `subscribe` 的种类。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/v1/extension/feed/kinds` | 可读的种类、字段、保留范围 |
| GET | `/v1/extension/feed?after=<next>&limit=<n>` | 从某个位置续读 |
| GET | `/v1/extension/feed/snapshot?cursor=<c>&limit=<n>` | 翻当前全部记录 |
| GET | `/v1/extension/feed/wait?after=<next>&timeout_ms=<ms>` | 有新变更或超时后返回，用于长轮询 |
| GET | `/v1/extension/sources?locale=<zh\|en>` | 已加载渠道的显示名，以及它们声明的会话字段名 |

```ts
interface ChangeFeedInfo {
  kinds: ChangeKindSchema[];
  oldest_at: string;
  retention_days: number;
}

interface ChangeKindSchema {
  kind: string;
  fields: Array<{
    name: string;
    type: "time" | "enum" | "ref" | "number" | "duration" | "boolean" | "string";
    multi?: boolean;
  }>;
}

interface ChangePage {
  epoch: string;
  changes: RecordChange[];
  next: string;
  has_more: boolean;
}

interface SnapshotPage extends ChangePage {
  cursor?: string;
}

interface RecordChange {
  seq: string;
  kind: string;
  op: "upsert" | "delete";
  record_id: string;
  at: string;
  record?: Record<string, unknown>;
}
```

语义：

1. **顺序：** `seq` 全局递增。同一条记录的变更按发生顺序出现。`at` 是该记录最近一次变更在内核提交的时刻，不是生成快照的时刻，也不是消息的 `occurred_at`。
2. **标识：** 消息的 `record_id` 是事件自身的来源（`source`）与外部标识（`external_id`），编码为 JSON 数组的文本，例如 `["feishu","om_abc"]`。两段按 JSON 字符串编码，避免拼接撞车。修订不改变它，只再推一条 `upsert`。一条消息只推出一条记录；为同一条消息绑定的别名身份不另算一条，也不另推记录。打开消息时，`openRecord` 用同一个 `record_id`。其余种类的 `record_id` 是：会话用 `thread_id`，工单、运行、投递用各自记录的 id。这些 id 在修订和状态变化时都不变。
3. **整条状态：** `upsert` 带变化之后的完整字段，不是差量。只有本节公布的字段发生变化时才推出变更。租约续期、内部版本号这类未公布字段的更新不进入变更流。
4. **删除：** 记录被删除、清理或回收时推出 `delete`。扩展必须把它从自己的数据里去掉。
5. **至少一次：** 同一条变更可能重复送达。扩展按 `(kind, record_id, seq)` 去重。
6. **续读：** 扩展保存 `next`，下次从这里读。`has_more` 为假表示已追到最新。
7. **快照：** 首次读取或需要重建时，翻完 `snapshot`。快照是某一时刻的冻结，翻页期间新发生的变更不进入这些页。记录按 `kind`、`record_id` 固定排序，`cursor` 是这条顺序上的位置。响应是 `SnapshotPage`。每一页的 `next` 都是冻结时刻的日志位置，不是最后一页返回时的日志尾部。`has_more` 为真时返回 `cursor`，用它请求下一页；最后一页没有 `cursor`，`has_more` 为假。翻完后从 `next` 续读，冻结之后的变更从这里补上。快照里的 `record_id` 与变更流相同。`cursor` 无效、过期或属于旧纪元时返回 `410`，错误码 `rebuild_required`，扩展不带 `cursor` 从第一页重新翻。
8. **纪元：** 内核换库、清库或切换数据目录后，`epoch` 改变。扩展发现纪元变化时，丢掉自己的数据，从快照重建。
9. **保留：** 默认保留 30 天。`kinds` 返回 `oldest_at` 和 `retention_days`。`after` 早于保留范围时返回 `410`，错误码 `rebuild_required`，扩展走快照。
10. **不含正文：** 消息不给正文和附件。
11. **分页：** `limit` 最大 500，缺省 100，超出按 500。`wait` 的 `timeout_ms` 最大 60000，缺省 25000，超出按最大值。

首批种类与字段：

| `kind` | 字段 |
| --- | --- |
| `message` | `thread_id`、`source`、`actor_id`、`occurred_at`、`direction`（`inbound` 入站，`outbound` 出站）、`record_class`（`utterance` 对话消息，`task` 任务，`status` 状态，`prompt` 提示） |
| `conversation` | `thread_id`、`display_name`、`source`、`last_activity_at`、`attributes`。`attributes` 是连接器附上的字符串表，最多 8 个键；键以小写字母开头，只含小写字母、数字和下划线，最长 32；值去掉首尾空白，最长 200。没有则是 `null`。Regenic 不解释这些键，也不从消息正文里摘。个人 API 和上下文检索不返回这张表。会话删除是 `op: delete`，不带 `record`；更早的 upsert 仍留在保留期内 |
| `work_item` | `thread_id`、`recipe_id`、`unit_kind`、`status`、`created_at`、`updated_at` |
| `work_run` | `work_item_id`、`recipe_id`、`executor_type`、`trigger_kind`、`status`、`created_at`、`updated_at`、`result_summary`、`uncached_input_tokens`、`cache_read_tokens`、`cache_write_tokens`、`output_tokens`。`result_summary` 是结果摘要的前 200 字，不含提示词，也不含结果里的附件。四项 token 只在执行器随结果上报时有值，没有就是 `null`。Regenic 不按模型估价，也不发布金额 |
| `delivery` | `work_item_id`、`recipe_id`、`kind`、`status`、`attempts`、`created_at`、`updated_at` |
| `recipe` | `name`、`enabled`、`created_at`、`updated_at`。`record_id` 就是其他种类里的 `recipe_id`，用来把 id 显示成名字。不给匹配条件和执行器配置 |

枚举字段以后可能出现新取值。扩展遇到不认识的取值时按「其他」处理，不报错。

渠道目录：

```ts
interface SourceCatalog {
  sources: Array<{
    source: string;
    label: string;
    conversation_fields: Array<{
      key: string;
      label: string;
      type?: "number" | "date" | "datetime" | "enum";
      options?: Array<{ value: string; label: string }>;
    }>;
  }>;
}
```

`source` 与变更流里的 `source` 相同。`label` 和字段名由连接器在 `subjectCatalog()` 里声明，内核按 `locale` 解析后原样转交，不解释含义。`type` 说明值怎么比较：不写就是文字，`number` 是不带单位和千分位的十进制数，`date` 是 `YYYY-MM-DD` 的业务日期，`datetime` 是以 `Z` 结尾的 UTC ISO 8601 时刻，`enum` 的值是 `options` 里的编码，`options` 的 `label` 已按 `locale` 解析。以后可能出现新的类型，扩展遇到不认识的类型按文字处理。值在变更流里仍是字符串，内核不校验；扩展遇到格式不对的数字、日期或时刻照常显示，但不放进范围；遇到未声明的编码时显示编码本身。扩展不从值的样子猜类型。只有订阅了 `conversation` 的扩展拿得到 `conversation_fields`，否则是空数组。列表是本进程已加载的驱动，不是已安装的渠道；卸掉一次安装不会把仍加载的驱动移出列表，驱动离开进程后才消失。没声明的键，扩展直接显示键名，按文字比较。扩展不得按渠道 id 或键名写死显示名或类型。

内核为此要做的事：

| 工作 | 原因 |
| --- | --- |
| 新建只追加的变更表，与业务写入在同一事务里追加 | 工单、运行、投递是原地更新的，没有可续读的变化记录。现有的上下文投影 outbox 只覆盖消息事件，是任务队列 |
| 消息入库时从正文取出方向，写在事件上 | 方向只在正文的 `MessageSurface` 里；`direction_tags` 由连接器选填 |
| 消息入库时写下记录类 | 事件表里混有非对话记录 |
| 消息删除时推出 `delete` | 删除现在是新增一条 `tombstone` 事件，原消息仍是 `create` |

## 5. 界面

### 5.1 扩展页面

桌面端为每个就绪扩展里能显示出名字的 `pages` 项在导航里加一项。名字按当前界面语言取 `nav_labels`。键写 `en` 或 `zh`。`en-US`、`zh-CN` 这类标签归入同一种语言；已经写了 `en` 或 `zh` 时以这两个为准，只有区域标签时用先写的那条。当前语言没有名字时用 `nav_label`。`nav_label` 也是空白时，用另一种语言的名字。空白不算名字。切换界面语言时名字跟着变，不用重启扩展。只写 `nav_label` 的扩展保持原样。旧版本桌面端忽略 `nav_labels`。

1. 打开该项时，桌面主进程在内容区放一个内嵌视图，加载 `http://127.0.0.1:<PORT><path>`。扩展页面不进入工作台的渲染进程。
2. 内嵌视图使用单独的会话分区。主进程只在发往 `127.0.0.1:<PORT>` 的请求上带 `X-Regenic-Page-Secret`，不带到其他地址。扩展校验它，不符则拒绝。这样本机其他程序打不开扩展页面。
3. 内嵌视图不能离开该地址。页面里的外链交给系统浏览器打开。一旦导航离开 `127.0.0.1:<PORT>`，桌面端取消这次导航。
4. 视图的位置和大小贴合内容区，窗口缩放时同步，离开该页时隐藏。
5. 内嵌视图加载桌面端的预加载脚本，向页面暴露 `window.regenic`：

```ts
interface RegenicExtensionBridge {
  openRecord(input: {
    target: "message" | "thread" | "run";
    record_id: string;
    thread_id?: string;
    at?: string;
  }): void;
  theme(): ExtensionTheme;
  onThemeChange(listener: (theme: ExtensionTheme) => void): () => void;
}

interface ExtensionTheme {
  mode: "light" | "dark";
  locale: string;
  font_scale: number;
}
```

`openRecord` 由桌面端跳转。消息的 `record_id` 与变更流相同，是 `["source","external_id"]` 这段 JSON，桌面端解析后定位到会话中的位置。会话的 `record_id` 是 `thread_id`，运行的 `record_id` 是运行 id。打不开时停在扩展页并提示。页面不改桌面路由。

扩展页面按 `theme()` 适配深浅色、语言和字号，并参照[桌面设计规范](DESKTOP_DESIGN.html)。

### 5.2 摘要位置

链路页预留一个摘要位置。桌面主进程向声明了 `slot: "recipe"` 的扩展请求 `GET <path>?recipe_id=<id>&timezone=<tz>`，带上页面凭据。`timezone` 是桌面端当前的 IANA 时区，例如 `Asia/Shanghai`。

```ts
interface ExtensionSummary {
  items: Array<{ label: string; value: string; hint?: string }>;
  page?: { page_id: string; query?: string };
}
```

桌面端只把 `items` 当文字显示，最多 4 项。点击时打开 `page` 指向的扩展页面，`query` 拼在页面地址后。请求超过 2 秒或失败时，这个位置不显示，不影响链路页其他内容。

## 6. 版本与测试

协议版本形如 `1.0`。新增记录种类、字段、可选接口只升次版本。删除或改名、改变字段类型或含义，必须升主版本。

Regenic 仓库维护一组符合性测试：给定一串业务写入，变更流的输出固定；给定一份声明，桌面端的启动、入口和打开记录行为固定。Regenic 发版前跑这组测试。扩展可以用同一组样例验证自己的处理。

## 7. 范围外

- 远端内核上的扩展。无桌面部署（只跑后台接口和后台任务）不启动扩展。
- 本机内核使用 PostgreSQL 时的变更流。此时桌面端不启动扩展。
- 组织阶段按用户可见范围过滤变更流。
- 扩展写回 Regenic，或触发链路。
- 扩展市场、签名和自动更新。
