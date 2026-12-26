# Built-in connectors

The contract is in [Connectors](CONNECTOR.md). This page is implementation
notes for DSH / Feishu / Cursor, not kernel branching
rules. First-party packages declare `regenic.plugin` and `contributes` in
`package.json`; the kernel discovers them from its dependencies and
loads only the named exports. Built-in chat / agent channels
have no business ticket types and omit `subjectCatalog`. A private plugin
publishes its own vocabulary and stamps `unit_kind` under the declarative
contract.

- **简体中文:** [../zh/CONNECTOR_DRIVERS.md](../zh/CONNECTOR_DRIVERS.md)
- **Status:** Phase 1

## Capabilities

| Driver | `source` | Sync | Reply | Create | Credentials |
| --- | --- | --- | --- | --- | --- |
| `dsh-session` web, no `session_id` | `dsh` | every session | yes | yes | Per-install token in OS credential store, or `REGENIC_DSH_TOKEN` fallback |
| `dsh-session` web, with `session_id` | `dsh` | that session | yes | no | same |
| `dsh-session` cli | `dsh` | one mailbox | yes | no | local `dsh` |
| `feishu-chat` | `feishu` | selected conversations, or all visible groups and/or p2p chats | yes | no | local `lark-cli` user login |
| `cursor-agent` | `cursor` | local SDK sessions | yes | yes | paste on install or `CURSOR_API_KEY` |

Feishu does not implement `createThread`. Undeclared methods do not exist. DSH web
create opens an empty `session.create`; the first user text is a normal
reply (`session.prompt` queue) and the kernel awaits the first poll.
Cursor declares `create_with_task`: the desktop keeps a local draft;
the first task is `Agent.create` + `send`; the kernel seeds that
outbound and does not await the first poll. A pasted Cursor API key is stored in the
machine keychain (or `~/.regenic/credentials/cursor`), never in install
config.

Credential refs: DSH web accepts a per-install secret stored through the
connector secret store, with `env:REGENIC_DSH_TOKEN` as an optional fallback;
Feishu uses `keychain:lark-cli`;
Cursor uses `keychain:regenic-cursor:<install id>` or
`env:CURSOR_API_KEY`. `oauth:HANDLE` / `app:HANDLE` are reserved;
built-in drivers do not use them in this phase.

Other connectors are not built in. They ship as separate plugin packages
loaded from `REGENIC_PLUGIN_DIR` (default `~/.regenic/plugins`) or a single
`REGENIC_CHANNEL_PLUGIN` path, with the same `regenic.plugin` manifest. See the [connector catalog](CONNECTOR_CATALOG.md) for available plugins.

## Kind maps

DSH:

| Native event | `kind` |
| --- | --- |
| `user/message` with `source.kind=user` | `user` |
| `assistant/message` (text) | `assistant` |
| plugin-injected `user/message` | `system` |

Cursor local agents:

| Native event | `kind` | `type` |
| --- | --- | --- |
| user turn | `user` (outbound, so local write-back can echo-match) | `message` |
| assistant reply, including in-flight increments | `assistant` | `message` |
| thinking / tool / shell / unknown types | `system`, with native type and a bounded payload | `activity` |
| Agent still running | `system` + `activity: working`, turn `synthetic: true` | `thread_status` |

Cursor:

Thread id: `cursor:<agent_id>`. Local only, following
[cursor/cookbook `sdk/coding-agent-cli`](https://github.com/cursor/cookbook/tree/main/sdk/coding-agent-cli):
the first inbox task calls `Agent.create` + `send` immediately (not
queued). Follow-ups `Agent.resume` then `send` only when the agent is
IDLE. Two clocks: **accept** is seconds — Inbox HTTP returns after
`create` / `resume` / `send()` starts the run, and must not wait for
`run.wait()` or Chromium aborts with a false “cannot reach the
kernel”. The desktop 120s timeout covers only that start (cold
`resume`), not the whole job. **Completion** can take hours: poll
`Agent.listRuns` + `Agent.messages.list` for `thread_status` +
`activity: working`, and ingest in-flight assistant increments,
thinking, and tool calls. `run.conversation()` resolves only after
the run ends, so observation must not call it while the run is
active. Do not `resume` to observe, and do not `force` a follow-up
onto an ACTIVE / CREATING run (including a live run that has not
finished `wait()`). Those follow-ups are queued in
`~/.regenic/cursor-pending-sends.json` (no API key on disk) and
flushed one at a time after an IDLE observation — after the poll
page is built, or when background `pumpRun` finishes. Observation
stays read-only so that poll can emit `ended` for the run that just
finished. Background `wait()` is only leak control, not completion
truth; after the sidecar exits, the next open only polls. Sync
scans the local SDK store. Message times follow conversation order
at poll time, not `Agent.createdAt`, so a later turn cannot land
beside the first prompt. It does not scrape IDE chat history or
follow Cloud Agents. The install form keeps a **default model** (SDK
runs require one; default `composer-2.5`).
Capabilities follow the session-agent profile: `await_reply`,
`list_title: "prompt"`, `create_with_task`, `create_mcp`, and
`hold_while_working`. The executor declares `client_tools` and
`output_proven: false`. There is no official question-card API, so
`prompts` is unset. Tests override the host with `REGENIC_CURSOR_API_BASE`.

Feishu:

| Native message | `kind` |
| --- | --- |
| `sender_type=user`, `msg_type` `text` / `post` / `image` / `file` / `audio` / `media` / `merge_forward` | `user` |
| `sender_type=app` (or `bot`), same | `assistant` |
| interactive cards and other `msg_type` | dropped |

## Feishu

Thread id: `feishu:<chat_id>`. A `merge_forward` stays one record in that history item: the body is the payload title, and any child text already on the payload follows in order. With nothing readable it is stored as `聊天记录`. The connector does not make a second request for the child list. Interactive cards and other unrecognized types are still dropped. Login stays on `lark-cli`. History uses in-process HTTP with the `user_access_token` from the OS credential store (macOS Keychain, Linux libsecret, Windows Credential Manager), and falls back to `lark-cli api --as user` if the token cannot be read. Images and files download through `im/v1/messages/:id/resources/:file_key` into `attachment` parts when HTTP returns file bytes. User-token HTTP often returns a JSON error instead; then the connector falls back to `lark-cli im +messages-resources-download`. `img` nodes inside `post` are included. Already-synced conversations re-fetch the latest page once to backfill media that used to be dropped, and once more if those rows were empty placeholders so a `revise` can store the bytes. Inbox preview shows images up to 8MB, including `octet-stream` files sniffed as PNG/JPEG/GIF/WebP. New conversations, and ones still paging oldest-first, fetch the latest page first (`ByCreateTimeDesc`), then backfill older messages. Up to 50 messages per page. The conversation list first page is cached for about two minutes and paged by cursor. Each record stores the chat name, `group` or `direct`, and the sender name. Mentions in the body use the native `mentions[]` names (`@_user_1` becomes `@Ben`; `@all` becomes `@所有人`). Outbound `<at user_id="open_id">name</at>` (straight or curly quotes) is translated into a post `at` node so Feishu actually mentions that person. A copied `@name` is mentioned only when the member list was read to the end and exactly one member has that name. Names may contain spaces and match the longest member name. A shared name, an unknown name, an unfinished list, or a failed member lookup stays plain text. Only `@所有人` mentions everyone. Email addresses are left alone. `contact +search-user` is only for remaining sender ids. Install-form browse uses in-process HTTP `GET /im/v1/chats` (`ByActiveTimeDesc`). Group lookup uses `POST /im/v2/chats/search`; p2p lookup uses `POST /contact/v3/users/search` (`has_contact`). It does not take tokens or a pasted `oc_…`. Default is both kinds. The set can be changed after install. Inbox **heads** and default thread reads skip live `read_status` overlays unless the client passes `live=1`; list unread dots rely on local cursor until a periodic full refresh with `live=1`.

## Setup

The Engine page always opens the install dialog. When required
prerequisites are not ready the card button says Set up; submit stays
blocked. Steps live on `installCatalog().setup_steps`. The user does
them; the kernel only probes.

| Driver | When `ready` is false | What to run |
| --- | --- | --- |
| `dsh-session` web | `dsh` not on PATH | `dsh` must work in the terminal. Then `dsh web --port 3080` |
| `dsh-session` web | `dsh` present, port 3080 down | `dsh web --port 3080` |
| `dsh-session` cli | local `dsh` | `dsh` must work in the terminal |
| `feishu-chat` | `lark-cli` not on PATH | `npx @larksuite/cli@latest install` ([lark-cli](https://github.com/larksuite/cli)) |
| `feishu-chat` | CLI present, user not signed in | `lark-cli config init` then `lark-cli auth login --recommend` |
| `cursor-agent` | no key | Paste a Cursor API key on the install form, or set `CURSOR_API_KEY` |

Feishu tokens stay in the OS credential store. Optional `REGENIC_LARK_CLI` points
at a binary that is not on PATH.
