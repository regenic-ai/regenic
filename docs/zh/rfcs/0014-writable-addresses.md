# RFC 0014 — 可写外部地址

- **状态：** Draft
- **日期：** 2026-12-31
- **依赖：** [个人代理](../PERSONAL_AGENT.md)、现有回复幂等（`POST /v1/me/replies`）
- **相关：** [RFC 0010](0010-cross-channel-forward.md)。转发编译已有消息后发到另一条线程；本 RFC 按不透明地址发送一条新消息，不扩展 replies。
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
- 目录只列出当前可见、可发送的地址。它和 `GET /v1/me/inbox/directory?q=` 不是同一份清单。
- `accepts.structured` 为 `null` 表示该地址不接收结构化载荷。以后若接收，这里给出机器可读的格式说明。
- 目录列出当前可见、可发送的地址，最多 50 条。不能发送的地址不出现。可发送地址超过 50 条时，按最近活动留下前 50 条。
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

- `client_request_id` 必填。正文去掉首尾空白后须为 1 到 20000 字。
- 发送按给出的 `address_id` 查找当前显示且可发送的会话，不要求它出现在上面那份最多 50 条的目录里。
- 同一编号、同一地址、同一正文再次提交：已受理或仍需核对时返回同一回执，不再发送。
- 同一编号上次是明确拒绝、且没有送达痕迹时，用同一编号再次提交会重新发送。
- 同一编号但地址或正文不同，返回 `409 request_conflict`。
- 结构化载荷在地址未声明格式时返回 `422 format_unsupported`，`details.field` 指出字段。
- 成功时 HTTP 200，回执三种：

| status | 含义 |
| --- | --- |
| `accepted` | 已受理。可带 `external_id` |
| `rejected` | 明确拒绝。地址不可用、正文无效，或内核已记下这次发送被拒绝 |
| `checking` | 内核也不能确定是否送达，包括发送进行中、回执未知，以及没有留下明确拒绝记录的失败。4xx 且不是 409，或渠道明确不能发送时，若还没有这次发送的持久记录，回执为 `rejected`；已有记录时按该记录返回。调用方用同一编号查回执，不换编号重发 |

缺少必填字段返回 `400 invalid_message`。

## 4. 按编号查回执

`GET /v1/me/addresses/messages/:client_request_id`

- 已见过的编号返回与发送相同的回执。
- 未见过的编号返回 `{ "client_request_id": "...", "address_id": "", "status": "missing" }`。调用方据此用同一编号重放，不视为已发送。

## 5. 入站投递

外部地址上的新消息、按地址订阅、关闭期间补读，仍由 issue 579 跟踪，不在本 RFC 的实现范围。

## 6. 错误码

| code | HTTP | 含义 |
| --- | --- | --- |
| `invalid_message` | 400 | 地址、编号或正文无效 |
| `request_conflict` | 409 | 同一编号对应不同地址或正文 |
| `format_unsupported` | 422 | 载荷不符合地址声明的格式 |
| `address_unavailable` | 200 回执 `rejected` | 地址当前不可写 |
