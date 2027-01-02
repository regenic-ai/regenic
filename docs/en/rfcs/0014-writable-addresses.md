# RFC 0014 — Writable external addresses

- **Status:** Draft
- **简体中文:** [../../zh/rfcs/0014-writable-addresses.md](../../zh/rfcs/0014-writable-addresses.md)
- **Date:** 2026-12-31
- **Depends on:** personal agent APIs, durable reply idempotency (`POST /v1/me/replies`)
- **Related:** [RFC 0010](0010-cross-channel-forward.md). Forward compiles existing messages onto another thread. This RFC sends a new message by opaque address and does not extend replies.
- **Scope:** writable address directory, idempotent send, and receipt lookup by client request id. Inbound delivery stays with issue 579.

## 1. Decision

The app sees only an opaque address, a display name, and the formats that address accepts. Platform, connector, and credentials stay in the kernel. The first addresses are conversations the current user can send to. Sending reuses the durable reply `client_request_id`.

## 2. Writable address directory

`GET /v1/me/addresses`

```json
{
  "addresses": [
    {
      "id": "dsh:sess-a",
      "label": "Delivery operations",
      "accepts": { "text": true, "attachments": false, "structured": null }
    }
  ]
}
```

- `id` is opaque. Callers must not parse a platform prefix out of it.
- `label` is the display name. When a conversation has no readable name, the kernel returns `未命名会话` and does not use the address id as the label.
- The directory lists only addresses that are currently visible and sendable. It is not the same list as `GET /v1/me/inbox/directory?q=`.
- `accepts.structured` of `null` means the address does not accept a structured payload. A later version can put a machine-readable format here.
- The directory lists currently visible, sendable addresses, at most 50. Addresses that cannot be sent to do not appear. When more than 50 addresses can be sent to, the 50 most recently active ones are kept.
- After an address expires or permission is withdrawn, the directory stops returning it.

## 3. Send

`POST /v1/me/addresses/messages`

```json
{
  "address_id": "dsh:sess-a",
  "client_request_id": "out-1",
  "body": "Inventory checked",
  "payload": null
}
```

- `client_request_id` is required. After trimming, `body` must be 1 to 20000 characters.
- Send looks up the given `address_id` among currently shown conversations that can be sent to. The address does not have to appear in the 50-item directory above.
- Submitting the same id, address, and body again returns the same receipt when the previous attempt was accepted or still checking, and does not send again.
- If the previous attempt was a definite rejection with no delivery evidence, submitting the same id again sends again.
- The same id with a different address or body returns `409 request_conflict`.
- A structured payload returns `422 format_unsupported` when the address has not declared a format. `details.field` names the field.
- Success is HTTP 200 with one of three receipts:

| status | Meaning |
| --- | --- |
| `accepted` | Accepted. May include `external_id` |
| `rejected` | Definite rejection. The address is unavailable, the body is invalid, or the kernel has recorded that this send was rejected |
| `checking` | The kernel cannot tell whether delivery happened, including an in-flight send, an unknown receipt, and a failure that left no definite rejection. A 4xx other than 409, or a channel that definitely cannot send, becomes `rejected` when no durable attempt exists; if an attempt exists, the receipt follows that record. The caller looks up the same id and does not send with a new id |

A missing required field returns `400 invalid_message`.

## 4. Receipt lookup

`GET /v1/me/addresses/messages/:client_request_id`

- A known id returns the same receipt as send.
- An unseen id returns `{ "client_request_id": "...", "address_id": "", "status": "missing" }`. The caller then replays the same id and does not treat the message as sent.

## 5. Inbound delivery

New messages on an external address, address subscriptions, and catch-up while the app is closed stay with issue 579 and are outside this RFC.

## 6. Error codes

| code | HTTP | Meaning |
| --- | --- | --- |
| `invalid_message` | 400 | Address, id, or body is invalid |
| `request_conflict` | 409 | The same id was used with a different address or body |
| `format_unsupported` | 422 | The payload does not match the format declared by the address |
| `address_unavailable` | 200 receipt `rejected` | The address is not currently writable |
