# 扩展协议

- **状态：** 草案
- **协议版本：** 1.0
- **相关：** [连接器](CONNECTOR.md) · [执行器](EXECUTOR.md) · [桌面端](DESKTOP.md)

扩展是在 Regenic 之外独立运行的程序。它按本协议读取 Regenic 的记录变化，并把自己的页面挂到桌面端。Regenic 只实现协议，不加载扩展的代码，也不知道扩展做什么。

连接器把外部数据送进 Regenic；扩展从 Regenic 读出数据，做 Regenic 之外的事，例如报表、导出、审计。

## 1. 边界

Regenic 提供：

1. **变更流：** 记录每一次新增、修改、删除，按顺序推出，可以续读。
2. **界面挂载：** 桌面端导航里的扩展页面，以及链路页上的摘要位置。
3. **打开记录：** 扩展页面请桌面端打开某条消息、会话或运行。
4. **进程管理：** 桌面端按声明启动、停止和重启扩展。

扩展不能：

- 读写权威库，或调用变更流以外的内核接口。
- 发消息、改工单、触发链路。
- 把代码加载进内核进程或桌面端的工作台页面。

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
  "pages": [{ "id": "main", "nav_label": "报表", "path": "/" }],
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
| `pages` | 导航里的页面。`path` 是扩展自己服务上的路径 |
| `summaries` | 摘要位置。首版只有 `recipe`（链路页） |

扩展放在 `REGENIC_EXTENSION_DIR` 指向的目录下，一个子目录一个扩展。没有 `regenic-extension.json` 的子目录直接跳过。桌面端启动时读取这些声明。声明不完整、`id` 重复或协议版本不符的扩展不启动，原因显示在设置页的扩展列表里。

## 3. 进程

桌面端像管理本机 sidecar 一样管理扩展：

1. 内核就绪后，桌面端为每个扩展分配本机端口和数据目录，生成两份凭据，再执行 `start`。
2. 启动时传入环境变量：

| 变量 | 含义 |
| --- | --- |
| `REGENIC_EXTENSION_ID` | 扩展 `id` |
| `REGENIC_API_ORIGIN` | 内核地址，只用于变更流 |
| `REGENIC_EXTENSION_TOKEN` | 读变更流的凭据 |
| `REGENIC_EXTENSION_PAGE_SECRET` | 校验桌面端来访的凭据 |
| `PORT` | 扩展监听的端口，只监听 `127.0.0.1` |
| `REGENIC_EXTENSION_DATA_DIR` | 扩展专用的可写目录 |

3. 扩展在 `GET /health` 返回 200 后视为就绪，桌面端才显示它的入口。
4. 扩展退出时，桌面端按退避间隔重启；连续失败后停止重启，入口显示「不可用」。
5. 桌面端退出、切换数据目录或换内核时，先停止扩展。

两份凭据每次启动重新生成，不写入磁盘。

## 4. 变更流

扩展带 `Authorization: Bearer <REGENIC_EXTENSION_TOKEN>` 调用。凭据只能访问本节的接口，只能读声明里 `subscribe` 的种类。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/v1/extension/feed/kinds` | 可读的种类与字段 |
| GET | `/v1/extension/feed?after=<next>&limit=<n>` | 从某个位置续读 |
| GET | `/v1/extension/feed/snapshot?cursor=<c>&limit=<n>` | 翻当前全部记录 |
| GET | `/v1/extension/feed/wait?after=<next>&timeout_ms=<ms>` | 有新变更或超时后返回，用于长轮询 |

```ts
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

1. **顺序：** `seq` 全局递增。同一条记录的变更按发生顺序出现。
2. **整条状态：** `upsert` 带变化之后的完整字段，不是差量。
3. **删除：** 记录被删除、清理或回收时推出 `delete`。扩展必须把它从自己的数据里去掉。
4. **至少一次：** 同一条变更可能重复送达。扩展按 `(kind, record_id, seq)` 去重。
5. **续读：** 扩展保存 `next`，下次从这里读。`has_more` 为假表示已追到最新。
6. **快照：** 首次读取或需要重建时，翻完 `snapshot`。最后一页的 `next` 是续读起点，快照期间的变化从这里补上。
7. **纪元：** 内核换库、清库或切换数据目录后，`epoch` 改变。扩展发现纪元变化时，丢掉自己的数据，从快照重建。
8. **保留：** 内核只保留一段时间的变更。`after` 早于保留范围时返回 `410`，错误码 `rebuild_required`，扩展走快照。
9. **不含正文：** 消息不给正文和附件。

首批种类与字段：

| `kind` | 字段 |
| --- | --- |
| `message` | `thread_id`、`source`、`actor_id`、`occurred_at`、`direction`（入站 / 出站）、`record_class` |
| `conversation` | `thread_id`、`display_name`、`source`、`last_activity_at` |
| `work_item` | `thread_id`、`recipe_id`、`unit_kind`、`status`、`created_at`、`updated_at` |
| `work_run` | `work_item_id`、`recipe_id`、`executor_type`、`trigger_kind`、`status`、`created_at`、`updated_at` |
| `delivery` | `work_item_id`、`recipe_id`、`kind`、`status`、`attempts`、`created_at`、`updated_at` |

枚举字段以后可能出现新取值。扩展遇到不认识的取值时按「其他」处理，不报错。

内核为此要做的事：

| 工作 | 原因 |
| --- | --- |
| 新建只追加的变更表，与业务写入在同一事务里追加 | 工单、运行、投递是原地更新的，没有可续读的变化记录。现有的上下文投影 outbox 只覆盖消息事件，是任务队列 |
| 消息入库时从正文取出方向，写在事件上 | 方向只在正文的 `MessageSurface` 里；`direction_tags` 由连接器选填 |
| 消息入库时写下记录类 | 事件表里混有非对话记录 |
| 消息删除时推出 `delete` | 删除现在是新增一条 `tombstone` 事件，原消息仍是 `create` |

## 5. 界面

### 5.1 扩展页面

桌面端为每个就绪扩展的每个 `pages` 项在导航里加一项，名称取 `nav_label`。

1. 打开该项时，桌面主进程在内容区放一个内嵌视图，加载 `http://127.0.0.1:<PORT><path>`。扩展页面不进入工作台的渲染进程。
2. 内嵌视图使用单独的会话分区。主进程在该分区的每个请求上带 `X-Regenic-Page-Secret`。扩展校验它，不符则拒绝。这样本机其他程序打不开扩展页面。
3. 视图的位置和大小贴合内容区，窗口缩放时同步，离开该页时隐藏。
4. 内嵌视图加载桌面端的预加载脚本，向页面暴露 `window.regenic`：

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

`openRecord` 由桌面端跳转：消息定位到会话中的位置，会话打开会话，运行打开运行详情。打不开时停在扩展页并提示。页面不改桌面路由。

扩展页面按 `theme()` 适配深浅色、语言和字号，并参照[桌面设计规范](DESKTOP_DESIGN.html)。

### 5.2 摘要位置

链路页预留一个摘要位置。桌面主进程向声明了 `slot: "recipe"` 的扩展请求 `GET <path>?recipe_id=<id>`，带上页面凭据：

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

- 远端内核上的扩展。
- 组织阶段按用户可见范围过滤变更流。
- 扩展写回 Regenic，或触发链路。
- 扩展市场、签名和自动更新。
