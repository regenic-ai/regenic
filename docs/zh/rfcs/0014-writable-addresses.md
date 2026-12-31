# RFC 0014 — 可写外部地址

- **状态：** Draft
- **日期：** 2026-12-31
- **依赖：** [个人代理](../PERSONAL_AGENT.md)、现有回复幂等（`POST /v1/me/replies`）
- **实现范围：** 可写地址目录、幂等发送、按编号查回执。入站投递仍按 issue 579 后续补齐。

## 1. 决策

助手只看到不透明地址、显示名和内容格式。平台、连接器和凭据留在内核。第一版地址就是当前用户可以发送的会话；发送复用回复的持久化 `client_request_id`。

## 2. 可写地址目录

`GET /v1/me/addresses`

```json
{
  "addresses": [
    {
      "id": "dsh:sess-a",
      "label": "交付运营沟通群",
      "accepts": { "text": true, "attachments": false, "structured": null }
    }
  ]
}
```

- `id` 不透明。调用方不得解析其中的平台前缀。
- `label` 是显示名。会话没有可读名字时返回「未命名会话」，不把地址编号当作显示名。
- 目录只列出当前可见、可发送的地址。
- `accepts.structured` 为 `null` 表示该地址不接收结构化载荷。以后若接收，这里给出机器可读的格式说明。
- 目录最多返回 50 个当前可发送地址。不能发送的地址不出现。
- 地址失效或权限收回后，目录不再返回它。

## 3. 发送

`POST /v1/me/addresses/messages`

```json
{
  "address_id": "dsh:sess-a",
  "client_request_id": "out-1",
  "body": "库存已核对",
  "payload": null
}
```

- `client_request_id` 必填。同一编号、同一地址、同一正文再次提交：已受理或仍需核对时返回同一回执，不再发送。
- 同一编号上次是明确拒绝、且没有送达痕迹时，用同一编号再次提交会重新发送。
- 同一编号但地址或正文不同，返回 `409 request_conflict`。
- 结构化载荷在地址未声明格式时返回 `422 format_unsupported`，`details.field` 指出字段。
- 成功时 HTTP 200，回执三种：

| status | 含义 |
| --- | --- |
| `accepted` | 已受理。可带 `external_id` |
| `rejected` | 明确拒绝。地址不可用、正文无效，或内核已记下这次发送被拒绝 |
| `checking` | 内核也不能确定是否送达，包括发送进行中、回执未知，以及没有留下明确拒绝记录的失败。调用方用同一编号查回执，不换编号重发 |

缺少必填字段返回 `400 invalid_message`。

## 4. 按编号查回执

`GET /v1/me/addresses/messages/:client_request_id`

- 已见过的编号返回与发送相同的回执。
- 未见过的编号返回 `{ "status": "missing" }`。调用方据此用同一编号重放，不视为已发送。

## 5. 入站投递

外部地址上的新消息、按地址订阅、关闭期间补读，仍由 issue 579 跟踪，不在本 RFC 的实现范围。

## 6. 错误码

| code | HTTP | 含义 |
| --- | --- | --- |
| `invalid_message` | 400 | 地址、编号或正文无效 |
| `request_conflict` | 409 | 同一编号对应不同地址或正文 |
| `format_unsupported` | 422 | 载荷不符合地址声明的格式 |
| `address_unavailable` | 200 回执 `rejected` | 地址不在可写目录中 |
