# Connectors

A connector is an in-process plugin that reads one source and, if it
supports send, writes replies back to that source.

This document describes the connector API. Types are defined in
`@regenic/domain`. For lease, quarantine, and cursor behavior, see
[Ingestion](INGESTION_ARCHITECTURE.md).

This page is for people who implement a connector. To find an existing connector, see the [connector catalog](CONNECTOR_CATALOG.md).

- **简体中文:** [../zh/CONNECTOR.md](../zh/CONNECTOR.md)
- **Related:** [Built-in drivers](CONNECTOR_DRIVERS.md) · [Message orchestration](MESSAGE_ORCHESTRATION.md) ·
  [Executors](EXECUTOR.md) ·
  [Ingestion](INGESTION_ARCHITECTURE.md) · [Technology stack](TECH_STACK.md) ·
  RFC 0004, 0005, 0006, 0008, [0009](rfcs/0009-work-orchestration.md)
- **Status:** Phase 1

## What a connector is

A connector registers a `ChannelDriver` with a stable `connector_type` and a
`source` declared by the driver. `source` does not have to be listed in
`CHANNELS` first. The display name comes from
`installCatalog().channel_label`, then `CHANNELS`, then catalog `title`,
then `SOURCE`. Those catalog fields are `CopyRef`s; the API view resolves
them for `GET /v1/me/engine?locale=` or `Accept-Language`. Built-in dsh /
feishu stay in `CHANNELS` for old Events when no driver is loaded.

The ingest service is the only writer of Event, Blob, ACL, and identity rows.
`ChannelConnector` and `EgressAdapter` do not persist those records.

Capabilities are declared on the installation. The kernel does not infer them
from the driver name.

A connector is a **declarative** plugin, not a scheduler. It declares
capabilities, catalogs, vocabularies, and write-back aliases, and
translates one channel's wire into closed fields. It does not pick a
Recipe, call an executor, or branch on business types inside the plugin.
The kernel only reads declarations: equality match, exact aliases,
catalog rendering. Adding a task type means one `subjectCatalog` entry
plus stamping `unit_kind` on ingest. Do not change the kernel or the
desktop.

You do not rebuild the API or the desktop to add a source. Every driver
declares `installCatalog()` and optional `locales` / `presentInstall` /
`writeBackLabels` / `subjectCatalog` / `parseImport`. The host assembles
Engine from registered drivers.

Shipped packages declare themselves with `regenic.plugin`, `id`,
`displayName`, `engines.regenic`, and `contributes` in `package.json`.
The kernel scans its own dependencies and loads only the named
`contributes.drivers` / `contributes.executors` exports. It does not
scan `Object.values`. Extra packages use the same manifest; missing
`contributes` is a load failure, not a duck-type fallback. Nest does
not import driver symbols. Extra packages still load from
`REGENIC_PLUGIN_DIR` or `REGENIC_CHANNEL_PLUGIN`. New extra types can
appear later (directory watch, or `POST /v1/me/plugins/reload`).
`GET /v1/me/plugins` and the Engine view list loaded, skipped, and
failed packages. Extra packages are unsigned and run in-process. The
default drop folder is `~/.regenic/plugins` (`REGENIC_PLUGIN_DIR`
overrides). Engine shows that path. Drivers receive `ConnectorHost`
(`connectors`, `egress`, `plugin`, `now`, `secrets`) — not `authority`
or `ingest`. `plugin()` apply() sees the same narrow `get`. Catalog fields marked `secret` are written to the keychain;
stored `config` keeps no token. Four starter shapes live in
`examples/connectors`. An already registered `connector_type` is never
replaced; restart to pick up a changed package. The kernel matches the
first result line exactly to a live prompt option.

## Ports

A driver implements only the facets it declares. Undeclared methods do not
exist; the kernel returns 501. Drivers must not stub them.

| Port | Responsibility | When |
| --- | --- | --- |
| `ChannelDriverCore` | Install, match threads, declare capabilities | Every driver |
| `ChannelSourcePort` | `resolveStreams` / `resolveThreadStream` + `poll` | `sync` when `source_mode` is poll / hybrid |
| Webhook | `bindWebhook` + `verifyWebhook` / `handleWebhook` | `source_mode` is webhook / hybrid |
| `ChannelSinkPort` | `bindEgress` / `outboundId` / optional `createThread` / optional generic egress queue | `reply`; `create` also needs `createThread` |
| Catalog | `locales` / `installCatalog` / `presentInstall` / `probeCatalog` / `listCatalogFieldOptions` / `subjectCatalog` / optional `parseImport` | To appear on Engine; own UI copy; load form dropdowns when the install dialog opens; declare a vocabulary when the source has task types; file import when `import_files` is set |
| Surface | `prompts` / `attention` / `receipts` | Matching capability flags |
| `EgressAdapter` | Write `ContentPart[]` back to the same source | After `bindEgress` |

## Requirements

Each connector must:

- Implement `install()`. Reject invalid config with
  `ChannelDriverError("invalid_config")`.
- Return `capabilities(installation)` for that install. A disabled install
  reports `sync`, `reply`, and `create` as `false`. `reply` requires
  `bindEgress` and `outboundId`. `create` requires `createThread`. The
  kernel reads the declaration, not `canReply`. Acceptance is
  `verifyChannelDriverConformance` / `verifyPollConnectorConformance`.
- Emit records through `channelRecord()`.
- Use a deterministic `external_id` inside the authority boundary. Console
  outbound ids include `:out:`.
- Advance a stream cursor only after the ingest service commits or
  quarantines the page.
- Read credentials through `credentials_ref`: `env:NAME`,
  `keychain:SERVICE`, and reserved `oauth:HANDLE` / `app:HANDLE`. The
  part after the colon is a handle, not a token. The install form may
  collect a `secret` field; the kernel writes it to the keychain and
  strips it from stored `config`. Drivers read it with
  `readInstallSecret` / `host.secrets`. The kernel still reads env refs
  with `readEnvCredential`. `oauth` / `app` are not resolved in this
  phase.
- A driver may declare `connector_protocol`. Omit it for `1.0`. The kernel
  skips an unsupported version.
- Fail independently. One install must not stall another. The tick pulls
  enabled installs in parallel. Each `poll` and each tick/catch-up sync
  has a deadline; a timeout releases the lease.
- Declare `source_mode`. Omit it for poll. `webhook` / `hybrid` must
  implement `verifyWebhook` + `handleWebhook` and `bindWebhook` on the
  driver. Webhook-only must not declare `poll`; the tick does not pull
  it. After verify/translate, the kernel ingest path writes Events.
- Installation quota is a token bucket. Default 60 / 60s
  (`REGENIC_CONNECTOR_QUOTA_TOKENS` /
  `REGENIC_CONNECTOR_QUOTA_WINDOW_MS`). `0` disables it. A connector may
  declare a tighter `quota`. The kernel does not keep per-source rate
  constants. Poll acquires the lease before spending a token; a missed
  lease spends nothing. Exhaustion releases the lease and returns
  `throttled`, not a pull error.
- Declare upstream limits in `ChannelConnector.limits`:
  `max_concurrency` (core pulls in flight per installation), `rate`
  (token bucket, preferred over `quota`) and `page_size` (forwarded as
  `ConnectorPollOptions.page_size`). Out-of-range fields are dropped.
  `PUT /v1/me/connectors/:id/limits` adjusts them at runtime (`{}` clears
  the adjustment); `GET` returns declared, runtime and effective values.
  A user quota still wins over declared rates, but a runtime `rate` can only
  tighten it. Runtime adjustments are in memory; re-assert them on reconnect.
  A pull over `max_concurrency` releases the lease and returns `throttled`.
- To push new records instead of being polled, declare
  `capabilities(installation).push` and send
  `POST /v1/me/connectors/:id/ingest` with
  `{ stream_key, batch_id?, events: IngestRecord[], watermark?, media_pending? }` (at most
  500 events). Every event's `source` must equal the driver's `source`
  (`403 connector_mismatch` otherwise). Delivery is at-least-once: core
  dedupes on (`source`, `external_id`), so replaying a batch returns
  `duplicate`. The ack (`PushIngestAck`) is returned only after the events are
  durable; it echoes `watermark` only when no event is `retryable_failure`, so
  keep the batch in your outbox until then. Each installation has a bounded
  queue (8 pending, 1 in flight; 64 / 4 globally). Overflow returns `429` with
  `Retry-After`; back off and retry. Store maintenance returns `503` with
  `Retry-After`. Authenticate with `x-regenic-ingest-token`, minted by the
  owner via `POST /v1/me/connectors/:id/ingest-token`. The token is derived
  from the personal API key and only reaches that installation's `ingest`,
  `limits`, `watermarks`, and `ingest-stats` routes. Core does not schedule
  latest-message polls. The connector discovers new activity and pushes it.
  Feishu, DSH, and Cursor do that from `startInstallation` through
  `ConnectorHost.livePush.start`; `stopInstallation` calls
  `ConnectorHost.livePush.stop`. Use the host service rather than importing a
  private tail registry. Each pass polls a few streams concurrently with
  `latest` and submits `ConnectorHost.push`. Critical core pressure pauses the
  tail, elevated pressure reduces its width, empty streams honor `idle_ms`, and
  `429` / `503` retry hints pause the next pass. A restarted tail resumes from the last acked
  watermark and pages forward from it, so a downtime gap is not replaced by
  the newest page alone. Opening a thread nudges that stream's push; core does not poll
  it. History and media pulls stay on the core.
  Only the background-leader replica owns in-process tails. Followers may
  accept idempotent HTTP ingest but never start a tail from an interactive
  request. The catalog tick reconciles installation revisions and replaces a
  stale tail. DSH keeps the complete session directory in the durable catalog
  and mounts runtime streams lazily when a conversation is opened or claimed.
  A driver host is limited to that installation: another installation's
  streams, push, watermark, and credentials are rejected. Each installation
  has its own push queue and its own new-message tail. A poll that exceeds
  `REGENIC_CONNECTOR_POLL_TIMEOUT_MS` (default 20s) is dropped so the next
  pass can run. History claims rotate across installations. Connectors stay
  in this process; they do not receive kernel stores or another channel's
  credentials.
  Declaring `push` stamps `config.live_via = "push"`.
  The first push of a stream on a hybrid install with history backfill opens
  that stream in the history phase, so the core pulls older messages; a later
  push does not reset the phase. Those history polls include `push_watermark`,
  the last acked watermark for that stream, when one exists. Core does not
  interpret it. The history cursor still resumes the walk. Until that cursor
  exists, core does not hand the connector a leftover live lease cursor, so
  the watermark can start the older walk. A scroll anchored with `before`
  is not that walk and does not receive the watermark. A push `stream_key` without a `chat:` /
  `session:` / `channel:` / `agent:` prefix is the thread target for that
  history poll.   The stream is added to the current directory without starting a
  new census, including when that directory is already complete. That membership
  and the stream's sync state commit together. A later completed census that
  omits the stream still removes it. Webhook-only
  and incremental installs stay live. Optional `media_pending` says the
  connector still has attachment downloads queued: `true` opens the media
  lane and `false` clears it, only on an install that can be polled, only
  when the ack has no retryable failure, and only when at least one event was
  accepted or a duplicate. Omitting it leaves the stored flag.
  Webhook-only installs ignore it. On install/enable, and on a low-frequency
  background tick (`REGENIC_PUSH_RECONCILE_MS`, default 5m; `0` disables),
  core calls optional `reconcilePush` so the connector can compare
  `GET .../watermarks` and re-push gaps. Each tick checks two installs and
  resumes at the next one; a second reconcile for the same install waits, and
  the call aborts at the sync timeout. `POST .../reconcile-push` forces one
  pass. Successful acks persist the watermark before returning. History claims
  yield only when the push gate is full (in-flight cap, a batch waiting, or the
  global pending bound). One in-flight ack does not freeze backfill. An
  installation with its own push queued or persisting skips that tick's history
  polls; other installations continue, and claims rotate fairly.
  `GET .../ingest-stats` and `/metrics` expose per-install push backlog, in-memory
  ack lag, durable watermark age, the last reconcile result, ack latency,
  backpressure, reconcile duration, and backfill counts when a sync snapshot
  exists. Uninstall drops the in-memory push stats for that installation.
- Settings > Catch-up pace lets the user persist an explicit per-installation
  quota, installation/history/media concurrency, batch limits, and new-conversation
  seeding limit. New messages are pushed and are not paced here. `GET /v1/me/sync-settings` returns effective settings, defaults and
  ranges; `POST` with `{ "settings": { ... } }` applies a complete validated set to
  subsequent pulls without restarting. `{ "settings": null }` restores defaults,
  including environment overrides and connector quota hints. Without saved settings,
  all existing defaults are unchanged (60 requests / 60s, 4 installations,
  8 leftover update slots that push does not use, 4 history, 1 media, batch caps
  32/16, and 16 new conversations per tick).
  An explicit user quota overrides connector hints, not source-side rate limits.
  Adaptive claim reduction and kernel-pressure protection remain enabled.
  Background, catalog and manual workers reload the shared preference at work
  boundaries, so a save on a non-leader API replica also reaches the timer leader.
  A claim keeps its chosen concurrency settings; each installation's deadline uses
  the same pressure-adjusted concurrency as its execution. Customized leases cover
  worst-case serial queueing across installations and lanes, including catalog work.
  The desktop shows two choices before any numeric controls: Everyday sync
  retains the existing defaults; Catch up faster doubles the request allowance,
  history concurrency, first-seed limit and history batch cap within the allowed ranges.
  It does not increase attachment concurrency, and an unlimited default
  quota stays unlimited. If automatic first pulls were disabled, this mode resumes
  them at one new conversation per cycle. Choosing a mode or restoring Everyday sync
  only edits the form until saved. Discard changes restores the last saved settings.
  All individual limits remain available under Advanced controls.
- Implement `installCatalog()` to appear on Engine. Optional
  `presentInstall` labels the installed row. Optional `writeBackLabels`
  lists exact aliases for write-back. When the source splits work into
  types, implement `subjectCatalog()` and stamp `unit_kind` on records.
  Optional `parseImport` + `installCatalog().import_files` puts a file
  picker on that card. The kernel writes Events; the driver only
  returns ingest batches. Import does not require an installation.

The following are not allowed:

- Writing Event, Blob, Principal, or ACL rows from the connector.
- Storing tokens in `config`, or returning them from `/v1/me`.
- Mapping an unknown native type to `message`.
- Putting bodies or secrets in `attrs`, logs, or quarantine metadata.
- Writing `recipe_id` / `executor_type` on a record or install, or
  choosing an executor by task type inside the plugin. Type is a
  declaration. Binding is a Recipe.
- Adding per-channel switches in the API or desktop. The desktop reads
  `can_send`, `can_create`, `create_with_task`, `await_reply`,
  `hold_while_working`, `list_title`,
  `surface.activity`, and inbox `prompts` / `unread` / `can_receipt` /
  `receipt`. The Recipes type picker only renders `subjectCatalog`.
- Holding ingest behind a processing window. Install fields choose what
  to eat; in-scope work units are synced in. How many jobs run at once
  is Recipe `max_concurrent`, not connector scheduling.

## Isolation

Connectors stay in-process. The kernel isolates with deadlines,
`ConnectorHost` (no authority / ingest, including inside `plugin()`
apply), and failure containment. It
does not spawn a child process by default.

- The tick pulls enabled installs in parallel. One throw or timeout
  does not stall the others. An install still in `inflight` is skipped
  on the next tick.
- `ConnectorRunner.poll` applies a deadline to `connector.poll`. A
  timeout releases the lease and does not advance the cursor. A webhook
  `source_mode` does not call `poll`.
- `ConnectorRunner.webhook` runs `verifyWebhook` then `handleWebhook`,
  then ingest. It does not take a poll lease or advance a poll cursor.
  The HTTP entry is `POST /v1/me/connectors/:id/webhook`.
- Defaults: 20s per poll (`REGENIC_CONNECTOR_POLL_TIMEOUT_MS`) and 30s
  per tick/catch-up sync (`REGENIC_CONNECTOR_SYNC_TIMEOUT_MS`). Set
  either to `0` to disable.
- Each install has one token bucket. Default 60 / 60s; a connector may
  declare `quota`. The kernel does not hard-code Slack / Feishu /
  DingTalk rates.
- `probeCatalog`, inbox receipts, and conversation-label lookups already
  swallow per-driver failures.
- A stdio out-of-process host is for untrusted third-party plugins, not
  this phase.

Personal API orchestration has a separate, compile-time capability boundary.
Each `PersonalConnectorService` constructs one owned `ConnectorState`; helpers
never receive the service itself. Installation, egress, conversation creation,
webhooks, live pulls, and due-work helpers declare only their required state
capabilities. Installation and conversation recovery request catch-up through
an explicit callback, not scheduler internals. Maintenance is read live rather
than copied into a context snapshot; timers and stream locks remain private to
the service. Shared DTOs live in `personal-connector-types.ts`, and the dependency
boundary check rejects helper imports back into the owning service.

## Message format

A connector stops at L0: it translates one channel's wire. What it hands over is the L1 envelope (`IngestRecord`: identity, time, author, body, idempotency) and a closed L2 `record_class` (`utterance` / `task` / `status` / `prompt`, mapped from `type`). Speaker (L3) is written only on `utterance`. Thread facet (L4) is a kernel projection. A WorkItem (L5) is opened by policy. Execution (L6) is a separate plugin. See [Message orchestration · Layers](MESSAGE_ORCHESTRATION.md) and [RFC 0009](rfcs/0009-work-orchestration.md). Do not label an install as human-chat or agent.

| Name | Type | Description |
| --- | --- | --- |
| `source` | string | Channel id declared by the driver. The display name comes from the catalog; it does not have to be registered in `CHANNELS` first |
| `kind` | `user` \| `assistant` \| `system` | Mapped from the native event |
| `direction` | `inbound` \| `outbound` | Reads are inbound. Console replies are outbound |
| `content` | `ContentPart[]` | `body` plus optional `attachment` parts |
| `capabilities` | `{ sync, reply, create, await_reply?, list_title?, hydrate_on_open?, prompts?, attention?, receipts?, create_with_task?, hold_while_working? }` | Returned by `ChannelDriver.capabilities()` |

`channelRecord()` attaches surface metadata (`channel`, `kind`, `direction`,
and optional `conversation_label` / `conversation_kind` / `unit_kind` /
`actor_label` / `activity` / `conversation_attributes`) to the record.
`conversation_attributes` is a conversation-level string bag, not a field of
this message. Omitting it leaves the stored bag unchanged. Present, including
`{}`, replaces the whole bag, and `{}` clears it. Inside one batch the latest
`occurred_at` wins. A later batch that carries the field replaces the bag
without comparing times. At most 8 keys. A key starts with a lowercase letter
and contains only lowercase letters, digits and underscores, up to 32
characters. A value is trimmed to 200 characters; an empty value is dropped.
Regenic does not interpret the keys and does not extract them from message
text. The personal inbox, conversation directory and context search do not
return the bag. An extension reads it only as `conversation.attributes` on
the change feed. The connector names its keys in `subjectCatalog()` under
`conversation_fields` (`{ key, label, type?, options? }`, where `label` is a
copy reference). `type` is optional: omitted or `text` means plain text,
`number` means a plain decimal with no unit or separators, `date` means the
value is written as `YYYY-MM-DD`, `datetime` means a UTC ISO 8601 time ending
in `Z`, and `enum` means the value is the `value` of one of `options`. Use `enum` for fields people filter on,
such as a status: write the stable code on the record and put the display
text in the option `label`. Values stay strings and Regenic does not
validate them. Extensions read those names from
`/v1/extension/sources`. See
[RFC 0012](../zh/rfcs/0012-conversation-attributes.md).
 `conversation_kind` is topology
(`group` / `direct`) for display. `unit_kind` is the work-unit type for
Recipe equality match. It is not a conversation title and not a
`record_class`. `activity` is channel-agnostic thread state:
`working` (the other side is still processing with no visible body) or
`awaiting_user` (it is waiting for an answer in the original channel). The
desktop reads that field. It does not infer role, direction, or a stuck
state from the driver name.
`await_reply` is also a driver declaration: set it when the other side
keeps working after a send (a session agent). Chat channels such as Feishu
omit it. The desktop shows “Sent. Waiting for a reply” only when
`await_reply` is true and the latest message is outbound. That banner is
not a third `activity` value; it is presentation of the driver flag.
`create_with_task`: creating a conversation requires the first user task.
The desktop keeps a local draft; `createThread` receives `text` and starts
the run; the kernel seeds that outbound and does not await the first poll.
Omit it to open an empty session immediately; the first text is a normal
send (DSH).
`hold_while_working`: follow-ups during `working` are held by this
connector; the desktop may count them. Omit it to treat follow-ups as
already accepted (the peer queues, DSH `session.prompt` queue).
`list_title` is the same kind of declaration: chat channels set
`conversation` so the list title is `conversation_label` (group, channel,
or DM counterpart). Session agents set `prompt` so the list title is the
first user message (skip leading system injects; if none is found, keep
the visible-message face so the row does not collapse to a session id).
Omit it to keep the visible-message face. The desktop
does not branch on channel name. When an old
Event has no conversation name, a driver may implement
`resolveConversationLabels` so inbox decoration can fill it without
rewriting history.
`prompts` / `attention` / `receipts` are a second channel-agnostic seam
(Thread Surface). Keep the two read faces apart: `attention` is “have I
seen their inbound” (list green dot; local `last_read_*` is authority);
`receipts` is “have they seen this outbound” (bubble Sent/Read; live
connector lookup). Store keeps Events and `last_read_*`. Core computes
unread from the latest inbound plus that cursor, and normalizes answer
shape. Connectors only translate their control plane (mux /
`read_status` / `read_users`) and must not teach the kernel `om_` or a
mux `rpcId`. The kernel resolves `installation + thread`. The desktop
only reads inbox `prompts` / `unread` / `can_receipt` / `receipt`. It
does not branch on `dsh` / `feishu`. Prompts are not Events. Answers go
to `POST /v1/me/conversations/prompts` and must not take another trip
through egress. Local read cursors live on
`conversation_prefs.last_read_*` and are the PC read authority. A
source overlay can add unread; it cannot mark a never-opened thread
read. Declare `receipts` only when a real API exists. Feishu user
`read_users` must not be used as conversation unread. See
[RFC 0008](rfcs/0008-thread-surface.md).

When the other side has only invisible labor and no visible reply yet, a
connector may emit a `type: "thread_status"` record with
`activity: "working"`. Arrangement keeps it in current work. The desktop
uses it as a status banner, not a chat bubble or conversation title. If
the last visible message is already an assistant reply, leftover tool or
reasoning events after it do not keep the banner up. List `heads` keep the
last visible message. They do not ride a newer `working` marker or
hydrate the full reply. A conversation that is only a `working` marker
stays off the list so the title does not collapse to a session id. A
stale `working` marker is not shown as “still working.”

A local outbound and the channel-history echo of the same utterance in one
conversation stay a single Event.

### Thread id

Format: `source:target`.

Examples: `dsh:<sessionId>`, `slack:C123`, `feishu:oc_…`.

`ChannelDriverRegistry` resolves `installation + thread`. When more than one
install matches, `ownsThread` wins over the first match.

### Work-unit type (`unit_kind`)

Private plugins often split work into types, and send **one conversation
per task instance**. Conversation titles are not stable, so they must not
be routing keys. `record_class=task` only means “this is a ticket.” It
cannot tell “order review” from “lead follow-up.”

A connector does three declarative things:

1. `subjectCatalog()` publishes the vocabulary. The connector keeps `id`
   unique across plugins (convention `{source}.{native}`, e.g.
   `private.order_review`). The kernel does not parse the dot.
2. Stamp `channelRecord({ unit_kind })` on ingest. Read the type from the
   source API, form, or pipeline. Guessing stays at L0. Do not treat a
   conversation title as the type, and do not write the type into
   `conversation_kind`. Stamp the **same** id on every record of that
   task instance. The list only loads heads (the last visible message).
   Stamping only the first record drops the chip.
3. If the install form should limit what to sync, filter types with
   catalog `fields`. That is “what to ingest,” not “how to handle it.”
   How many jobs run at once belongs on Recipe `max_concurrent`.

The kernel only equality-matches `Recipe.match.unit_kind`. Specificity:
`thread_id` > `unit_kind` > `source` > `record_class` > `thread_facet`.
`unit_kind` alone is specific enough to save. The org binds an executor
with a Recipe. `executor_config` stays an opaque bag. A connector must
not write `recipe_id`.

Chat channels with no business types omit `subjectCatalog`. If the source
has no type field, omit the stamp and let a coarse Recipe
(`source` + `task`) catch the rest.

The list and thread header render a type chip from the catalog `label`.
They do not branch on channel name. If the vocabulary has no entry, the
chip shows the `unit_kind` id. Conversation titles stay titles. A local
reply and an automatic work write-back copy the thread's existing
`unit_kind` onto the outbound record so a new head does not wipe the chip.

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

| Method | Description |
| --- | --- |
| `install` | Persist non-secret config. Feishu stores `selection=all` plus `kinds` (`group` and/or `p2p`, default both) or a picked `chat_ids` list. `POST /v1/me/connectors/:id/config` runs the same validation and overwrites config without dropping cursors. DSH web may omit `session_id` (follow every session). A hosted API ignores a public DSH URL and uses `REGENIC_DSH_BASE_URL`. |
| `matchesThread` | True if this install can address the thread. |
| `ownsThread` | True if this install is the preferred match. Used when more than one install matches. |
| `capabilities` | `sync` / `reply` / `create`, plus optional `await_reply`, `list_title`, `hydrate_on_open`, `prompts`, `attention`, `receipts`, `create_with_task`, and `hold_while_working`. `await_reply`: DSH / Cursor set it; Feishu omits it. `list_title`: Feishu sets `conversation`; DSH / Cursor set `prompt` (first user message). `hydrate_on_open`: opening a thread asks the connector to push that stream; Feishu sets it. `prompts`: DSH web sets it; CLI omits it. `attention`: Feishu sets it (source hint; every channel still has the local cursor). `receipts`: Feishu sets it; DSH / Cursor omit it. `create_with_task` / `hold_while_working`: Cursor sets them; DSH omits them. |
| `resolveConversationLabels` | Optional. Fills conversation names for older threads that lack `conversation_label`. Local names only: Feishu uses install `chat_names`. Must not call `listAllChats` or block opening a thread. |
| `listPrompts` / `answerPrompt` | Optional. Live pending decisions. DSH web mounts mux, maps `question/requested` / `approval/requested` to a channel-agnostic Prompt, and answers on `/api/respond`. `not-pending` is treated as settled. |
| `waitThread` | Optional. Wait fd for one inferior. DSH web subscribes to mux `session/event` (`turn/start` / `turn/end`) and prompt frames. The kernel follow/polls that stream so live pages ingest, then `status()` reaps. Drivers must not write Events. Channels without wait still catch up on history poll. |
| `readAttention` / `ackAttention` | Optional. Source overlay for *my* unread of their inbound. Feishu calls user-identity `read_status` on the latest inbound `om_`. Failure or an official “read” must not hide a thread the PC has never opened. Ack writes the local cursor first. |
| `readReceipts` | Optional. Peer read of my outbound. Feishu calls user-identity `read_users` on `:out:om_`. Empty items stay Sent. Do not reuse this as conversation unread. |
| `surfaceGeneration` | Optional. Live surface generation, appended to `inbox_digest` as `&s=` so a new approval is visible to desktop polling. |
| `resolveStreams` | One `ConnectorStream` per pull unit. Feishu: `chat:<id>` for picked chats; when `selection=all`, follow `options.threads` from the kernel (current work ∪ the open thread) plus new `chat_id`s from the latest directory page (cached about 2 minutes). Unmount streams outside that set. Must not read the inbox or call `listAllChats` on every tick. DSH web: `session:<id>` per listed session. Optional `pace`: `idle_ms` (skip a history or attachment stream after an empty tick) and `catch_up_pages` (max pages while catching up). New messages are pushed and are not paced here. Omit both to take one history or attachment page per catch-up tick. The kernel reads the declaration; it does not branch on channel name. |
| `createThread` | Optional. Required when `create` is true. Absent means the kernel returns 501. When `create_with_task` is set, it receives `options.text` and starts the run; otherwise it opens an empty session and the first user text is a normal send. |
| `bindEgress` | Optional. Required when `reply` is true. Absent means the kernel returns 501. |
| `outboundId` | Stable id for a console send. Includes `:out:`. |
| `listEgressQueue` / `ackEgressQueue` | Optional. Generic drain for an adapter that cannot write the channel in-process (a local browser extension). Exposed as `GET/POST /v1/me/connectors/:id/egress`, not a per-channel API. |
| `locales` | Optional. Plugin-owned English (source) and Chinese tables. First-party drivers implement this so catalog keys resolve. |
| `installCatalog` | Optional. Engine card. Absent means this driver does not appear. DSH, Feishu, Cursor, and extra plugins use this same method. Copy fields are `CopyRef`s, not translated sentences. `setup_steps` are the numbered steps in the dialog; the desktop renders already-resolved strings. |
| `presentInstall` | Optional. Label and detail for an installed row (`CopyRef`). |
| `writeBackLabels` | Optional. Exact aliases for a prompt option. The kernel matches the first result line. |
| `subjectCatalog` | Optional. Work-unit type vocabulary. The Recipes page renders `id` / `label`. The kernel only equality-matches. Omit it when the source has no type dimension. Optional `conversation_fields` names the keys this source puts in `conversation_attributes` and may declare a `type` (`text`, `number`, `date`, `datetime` or `enum`, where `enum` carries up to 50 `options`): at most 8, with the same key rule as the attributes. |
| `probeCatalog` | Optional. Local service / env readiness. Must not enumerate source resources (chat lists, agents). |
| `listCatalogFieldOptions` | Optional. Dropdown options for the install/edit dialog. The kernel calls this when the user opens the form, never on `GET /v1/me/engine`. |

`ChannelDriverError` codes: `invalid_config`, `missing_credentials`,
`sync_failed`, `send_failed`, `unsupported_channel`, `no_sender`,
`throttled`.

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

`pace` is declared per stream and applies to history and attachment catch-up. New messages are pushed by the connector; the kernel does not schedule a latest-message poll, and `idle_ms` does not set how often new messages arrive. After an empty history or attachment tick, a background tick may skip a stream that set `idle_ms`. The kernel still passes `options.threads` (current work and the open thread) so the connector can mount those streams; new conversations come from the latest directory page on a TTL. Streams outside that set are unmounted. Opening a thread asks the connector to push that stream. Scrolling up asks for one older page when the local store has none. An explicit catch-up may use `catch_up_pages` (kernel-capped). Omit `pace` to take one history or attachment page per catch-up tick. Feishu sets `{ idle_ms: 15_000, catch_up_pages: 5 }`; DSH and Slack omit it.

## ChannelConnector

The runtime calls methods that match `source_mode`. Omit it for
poll-only. Undeclared webhook, backfill, and member-sync methods do not
exist; the kernel never calls them. Acceptance is
`verifyConnectorSourceMode`.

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

`PollResult.batch` is an `IngestBatch` (`schema_version: "1.0"`).

| Field | Type | Description |
| --- | --- | --- |
| `connector_id` | string | Installation id |
| `org_id` | string | Authority boundary |
| `delivery_id` | string | Unique per poll page |
| `records` | `IngestRecord[]` | Built with `channelRecord()` |
| `received_at` | string | ISO timestamp |
| `next_cursor` | string, optional | Next poll position |

Record rules:

- Each content part has exactly one of `bytes`, `text`, or
  `external_locator`.
- The connector fetches `external_locator`. The core does not receive source
  credentials.
- Source-specific fields go in `attrs`. Do not put long bodies or secrets
  there.

## EgressAdapter

```ts
send(intent: SendIntent): Promise<DeliveryReceipt>
```

`SendIntent.content` is `ContentPart[]` (`body` plus attachments). The
adapter writes that envelope back to the same source and thread.

Reply clients should generate one `client_request_id` per send and reuse it on
retries. Before calling the channel, the API persists an atomic claim: only one
caller can send a given organization/request key. If omitted, a key is generated
and returned on success; clients that must survive response loss need to provide
their own key in advance.
Network errors, unconfirmed acceptance, and legacy `failed` / `pending` attempts
return `send_uncertain` and are never automatically reclaimed for another send.
Check the channel before sending a new request.
An adapter may throw `SendNotAcceptedError` only when the entire send was rejected
before any message was accepted or queued. Error codes such as `throttled` alone
are not proof, especially after a partial multipart send. The API durably records
these attempts as `rejected` and returns the original error (for example, 429).
Same-key, same-thread retries atomically reclaim only this explicit state; old
`failed` attempts remain uncertain. Drivers with an egress queue use this path for
validation, capacity, and rate-limit rejections before enqueue. A queue rejection
describes only that enqueue, not earlier operations in a multipart send.
If recording the rejection fails, the API returns `send_rejection_pending` (503)
and does not authorize an automatic resend. SQLite schema 52 / PostgreSQL schema
53 add this state without reclassifying existing records; upgrade API and worker
together, since older binaries cannot open the new schema.
After confirmed acceptance, the API persists the receipt and recovery material
containing the original body and attachments. Same-key retries then repair only
local ingestion and message aliases, using the original content without egress.
Initial local persistence failures return `send_recovery_pending` (503); reuse
the original key for recovery rather than start a new send.
Legacy `accepted` attempts without recovery material return
`send_recovery_unavailable`; refresh the channel rather than resend.
A crash after channel acceptance but before receipt persistence can still leave
an uncertain attempt; this is not an end-to-end exactly-once guarantee.

Supporting adapters should derive stable, distinct per-message keys from
`SendIntent.idempotency_key`. Feishu derives UUIDs from the installation, chat,
request key, and text/image/file position. Upstream deduplication may be
time-bounded and other adapters may not support it; a key alone does not make
retries safe.

## Catalog

`GET /v1/me/engine` returns a catalog. The Engine page opens a dialog for
those catalog fields on Install and on Edit scope. When required
prerequisites are not ready, the card button says Set up and still
opens that same dialog.

A driver appears there only when it implements `installCatalog()`.
DSH, Feishu, Cursor, and extra plugins use that same method. The host does not
keep a parallel list. `singleton: true` allows one install.
`presentInstall` labels an installed row; without it the host uses
`instance_label` / `instance_detail_key`, then the installation id. The
desktop does not hard-code fields, titles, or importers per type. Installations
include `settings` (non-secret config; legacy arrays are CSV strings) so the edit form can
prefill. The engine catalog also carries the driver's `source` and
`subjectCatalog` vocabulary so the Recipes page can pick `unit_kind`.

Catalog, presentation, subject labels, probe hints, and executor invoke
fields return `CopyRef`: a message id, `{ key, params }`, or
`{ literal }`. A bare string missing from the table is shown as-is
(extras and machine names). `locales()` is the plugin table. The API view
resolves copy for `GET /v1/me/engine?locale=` / `Accept-Language` (same
for inbox, conversations, and executors). Poll, ingest, and send never
take a locale. Docs URLs use `href: string | { en, zh }`, not a `_zh`
suffix. The host does not keep a parallel translation list.

Extra packages load from `REGENIC_PLUGIN_DIR` (each child directory with
a `package.json`) or `REGENIC_CHANNEL_PLUGIN` (one module id or path).
Each extra `package.json` must name `regenic.contributes`. The public
tree does not name private packages. A loaded extra cannot replace an
already registered `connector_type`. New extra types can be
hot-discovered after start; replacing a loaded package still needs a
restart. A missing or invalid explicit plugin is recorded as failed or
skipped and logged. `GET /v1/me/plugins` returns that inventory.

When a finished job writes back, the kernel matches the first result line
exactly to a live prompt option. `writeBackLabels(label)` may add aliases
for that option. The host does not keep a synonym list.

| Field | Description |
| --- | --- |
| `fields` | `key`, `label` (`CopyRef`), `required`, `default`, `visible_when`, optional `multiple` + `options`. See typed forms below |
| `prerequisites` | Environment variable or local service, with `ready` and a `hint` (`CopyRef`) |
| `setup_steps` | Numbered setup: `title` (`CopyRef`), optional `body` / `command` / `href` / `visible_when`. `href` is a URL or `{ en, zh }`. Rendered above the dialog form; `command` is copyable. The desktop does not hard-code steps per channel |
| `import_files` | File picker on the Engine card: `accept`, optional `max_bytes` / `title` / `description` (`CopyRef`). Requires `parseImport`. `POST /v1/me/imports` is the generic route |
| `docs` | R&D specs. The Engine page renders these once next to the Connectors title and opens the GitHub page. They are not the install wizard |

Tokens are prerequisites, not form fields. The kernel does not install a
CLI or start a local server. `hint` says what the user should run when
`ready` is false. Feishu distinguishes a missing binary from a signed-out
CLI. DSH probes the same way: whether `dsh web` is reachable, and whether
`dsh` is on PATH.

The driver owns that check (`probeCatalog()`). The API returns the last
cached `ready` / `hint` on `GET /v1/me/engine` and does not wait on CLI
or network. Form dropdowns load from `GET /v1/me/engine/catalog-options`.
The desktop only renders the catalog. Adding a source does not change
the API or the desktop.

### Typed forms

Existing catalogs continue to use string values and CSV for `multiple` fields.
A connector can opt into core validation with `form_version: 2` and a `type`
on every field: `string`, `number`, `boolean`, or `string_array`. Defaults
use the same type. The API applies defaults and validates visible fields on
both install and update before calling the driver's `install`; the driver
still owns source-specific validation and normalization. Hidden typed fields
are retained in the desktop draft but omitted on submission. Version 2
settings preserve arrays, numbers and booleans. Legacy catalogs may declare
`type: "string_array"` to use arrays in the desktop form while retaining their
existing API settings format.
DSH, Feishu and Cursor now declare version 2. Install/update retain a CSV
input adapter for old clients, but new clients submit and receive typed arrays.

Pure field-value validation and conditional visibility rules are shared through
`@regenic/connector-contract/form`. This browser-safe entry point imports no host,
storage or connector runtime. The desktop derives field types from the contract
and adds only localized labels; the API translates rule failures to HTTP errors
and remains authoritative. Source-specific validation stays in the driver.

The desktop supports `widget: "text"`, `"password"`, `"directory"`,
`"select"`, `"multi_select"`, `"number"`, and `"switch"`; the default widget
is inferred from the type and options. `description` and `group` are `CopyRef`s;
`advanced: true` places a group in a collapsed section. Numeric fields may
declare `min` and `max`. Declare `dynamic_options: true` to load options
through the generic options API; failures are shown with a retry action.
Existing multiple fields without static options retain their legacy loading
behavior.
`allow_custom: true` treats static options as suggestions rather than a closed
enum (Cursor models use this to preserve support for arbitrary model IDs).
Multi-select and dynamic-option controls also expose an add-value input when
`allow_custom` is enabled. Values are trimmed and deduplicated; typed arrays
preserve commas within an individual value. Custom selections can be removed
like suggested options.

`POST /v1/me/engine/catalog-options` accepts `connector_type`, `field`,
`query`, `cursor`, `limit` (1-100; default 50), and `values`. It returns
`options` and an optional `next_cursor`. Only non-secret keys listed in
`options_depends_on` are passed to the connector. A connector may implement
`listCatalogFieldOptionsPage` to use native source search/pagination. Without
it, the API adapts the existing `listCatalogFieldOptions` result with localized
search, dependency filtering and offset pagination; this fallback still loads
the source list. The desktop debounces search, cancels stale requests and keeps
selected IDs/titles across pages. The legacy GET endpoint remains available.
Option loading is isolated from widget rendering. Search, dependency and connector
changes reset the cursor and results together; stale pages cannot append to a new
request. Overlapping pages are merged by option ID. Dynamic results are not a
closed enum; only static options without `allow_custom` constrain values.
Load failures return `catalog_options_failed` (502), never a successful empty list.

Mark credentials `secret: true` (or use the password widget) so they are not
returned in installation settings and are stored using the existing keychain
mechanism. `GET /v1/me/connectors/:id/credentials` returns only a map of
field keys to saved/not-saved booleans. In config updates, omitted or blank
credentials mean keep, a non-empty string means replace, and explicit `null`
means remove. Required credentials cannot be removed. Removal is applied only
when saving, not when the user clicks the form toggle. The status describes
installation-owned credentials, not an environment-variable fallback.
The API prepares credential removals separately from driver input. Only visible,
validated removal intents reach either the generic keychain or connector-owned
storage hooks; `null` on a hidden field is ignored.
Connectors with a legacy private credential store can implement
`catalogCredentialStatus` and `clearCatalogCredential`; Cursor uses these hooks.
Keychain errors are surfaced rather than reported as missing credentials.

Capability tables, kind maps, and setup for DSH / Feishu / Cursor are in
[Built-in drivers](CONNECTOR_DRIVERS.md).

## Out of scope

- OAuth install
- Connector marketplace
- Out-of-process / stdio plugin host

## Connection identity

The install catalog may declare `identity: { mode: "none" | "shared" | "isolated" }`. Omission preserves legacy behavior. The independent `singleton` flag limits installations. Drivers own credential selection.

Optional `observeConnection(installation)` returns `authorization` and optional `quotas`. Read one connection through `GET /v1/me/connectors/:id/observation`. Disabled, missing-plugin, identity-free and unsupported connections return a null observation. Probe failures yield `unknown`. Exclude credentials and user identifiers. See [App installations and identity](ACCOUNT_INSTALLATION_DESIGN.md).

For [Agent pool](AGENT_POOLS.md) members, use `scope: "agent_start"` and a stable `kind` only on windows that gate every new start. Set `agent_retry_at` to an ISO timestamp for account throttling. Keep model-specific balances unscoped. Supply `remaining_decimal` with `unit` to display an exact amount. Core does not infer a task count from money.

Drivers supporting independent accounts implement the optional pure `accountBinding(installation)` hook. Return the same nonempty comparison key for an installation draft and its persisted row, or `null` for shared logins. Throw on malformed bindings. Keep secrets out of the key, keep it stable through token rotation and never use it to group quota. Older `isolated` drivers without the hook retain the `credentials_ref` change check.

Drivers scope stored identifiers, implement explicit `ownsThread` checks and verify authorization before provider operations. The host projects only `account_mode` from the hook. Create another installation to change accounts and preserve historical routes.

### Optional inference preview

Messaging requires only `ChannelDriver`. Drivers offering inference can also implement `AgentInferenceSource`. Declare `inferenceBilling` (`included` or `paid`) and implement `inferenceCapacity(installation, model)`. Verify access for that installation and model. Return `access`, normalized whole model `requests` and optional `tokens`. Use `"unlimited"` for unlimited requests and `null` for unknown limits. Omit tokens when no separate token limit applies. Do not submit tasks or include identities, credentials or raw payloads. The installation lifecycle guards the call.
