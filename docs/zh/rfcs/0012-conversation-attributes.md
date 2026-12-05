# RFC 0012 — 会话属性与运行用量

- **状态：** Draft
- **日期：** 2026-12-04
- **依赖：** [RFC 0009](0009-work-orchestration.md)、[扩展协议](../EXTENSION.md)
- **公开边界：** 只规定渠道无关的协议。不规定某个连接器使用哪些键。

## 1. 决策

| 关注点 | 决策 |
| --- | --- |
| 会话属性 | 每个会话一份字符串表，存在 `thread_heads.attributes_json`。不是新的会话实体，也不是消息字段 |
| 谁来写 | 连接器在某条记录的 `conversation_attributes` 上带整张表。Regenic 不解释键，也不从正文里摘 |
| 谁能读 | 只有扩展变更流的 `conversation.attributes`。个人收件箱、会话目录、上下文检索和 MCP 都不返回 |
| 显示名 | 连接器在 `subjectCatalog().conversation_fields` 里给键起名。内核按语言解析，经 `/v1/extension/sources` 转交给扩展。扩展和连接器互不引用 |
| 运行用量 | 执行器可在结果里上报四项 token。Regenic 不接受金额、币种或模型，也不估价 |
| 编排 | 带上属性不改变这条记录会不会开工。出站和 `assistant` / `system` 记录仍然不开新工单 |

## 2. 属性

不带 `conversation_attributes` 的记录不改已存的表。带了，包括 `{}`，就整张替换；`{}` 清空。同一批里以 `occurred_at` 最晚的一条为准。后到的另一批如果带了这张表，直接替换，不再和上一批比时间。连接器应只在负责这张表的那条记录上携带，并用改写更新它。

约束：最多 8 个键。键以小写字母开头，只含小写字母、数字和下划线，最长 32。值去掉首尾空白，最长 200；空值丢掉。不合规则的键值被忽略，不使整条记录失败。键都无效时当作没带这张表，不清空。只有显式的 `{}` 才清空。

改写一条带这张表的记录时，会话名和属性一起按上面的规则更新。写属性失败不回滚已经收下的消息；这条记录没有再次改写之前，表可能仍是旧的。

删除会话会删掉 `thread_heads` 的这一行，并向变更流发 `conversation` 的 `delete`，不带 `record`。扩展必须按这条删除自己的副本。更早的 upsert 仍留在变更流的保留期内，过期后不再读得到。消息 blob 里那条记录的 surface 还在，直到这条记录自己被删除。

### 2.1 显示名

键的含义只有写它的连接器知道，所以名字也由它声明：`subjectCatalog()` 的 `conversation_fields` 是 `{ key, label }` 列表，`label` 是文案引用，走连接器自己的多语言表。最多 8 项；键不合规则或重复的项被忽略。

扩展调用 `GET /v1/extension/sources?locale=`，拿到每个已加载渠道的 `label` 和解析好的 `conversation_fields`。只有订阅了 `conversation` 的扩展拿得到字段名。没声明的键显示键名。扩展不得按渠道 id 或键名写死显示名；连接器也不知道有哪些扩展。

## 3. 用量

`RunUsage` 只有 `uncached_input_tokens`、`cache_read_tokens`、`cache_write_tokens`、`output_tokens`。每一项是 0 到 10 亿的整数。没上报的项不存在，不用 0 填充。结果里的金额、币种、模型或其他 token 字段被丢掉。

变更流的 `work_run` 只发布这四项和最多 200 字的 `result_summary`。没有就是 `null`。

## 4. 还不做

字段类型、字段级权限、收件箱展示，以及按模型估价。这些都需要另一次决定，不从这张无类型的表里长出来。
