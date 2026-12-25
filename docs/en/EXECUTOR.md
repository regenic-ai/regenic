# Executors

An executor is an in-process plugin. It takes a work item the kernel opened,
runs one turn on a local connector or a remote HTTP runtime, and returns
`WaitStatus`.

This document describes the executor API and the install contract. Types
are defined in `@regenic/domain`. For layers, see
[Message orchestration](MESSAGE_ORCHESTRATION.md) and
[RFC 0009](rfcs/0009-work-orchestration.md).

This page is for people who implement or install an executor.

- **简体中文:** [../zh/EXECUTOR.md](../zh/EXECUTOR.md)
- **Related:** [Connectors](CONNECTOR.md) ·
  [Message orchestration](MESSAGE_ORCHESTRATION.md) ·
  [Desktop](../zh/DESKTOP.md) · [RFC 0009](rfcs/0009-work-orchestration.md)
- **Status:** Phase 1

## What an executor is

The kernel only sees the `TaskExecutor` port. It does not read
`Recipe.executor_config` keys, does not branch on connector names, and the
default open-source tree does not import private HTTP.

A connector is not an executor. A connector stops at L0: it translates one
channel's wire and may declare a `unit_kind` vocabulary. An executor is
L6: it runs a job. Different task types are split by different Recipes
(or one executor with a different opaque `executor_config`). The
connector does not pick the executor. The same plugin package may mount
both a `ChannelDriver` and a `TaskExecutor` (DSH already does).
Swapping an executor is an installation (or plugin) plus a Recipe choice.

Capabilities are declared on the installation and on `catalog()`. The
kernel does not infer them from the driver name.

## Interfaces

| Interface | Responsibility |
| --- | --- |
| `TaskExecutor` | `start` / `resume` / `status`, plus the invoke catalog |
| `ExecutorContext` | The only way to touch a channel: `spawnSysout` / `writeStdin` / `listPrompts` / `readTranscript` |
| `ExecutorInstallation` | A first-class Engine install, next to connectors |

```ts
interface TaskExecutor {
  readonly executor_type: string;
  capabilities(): { start: boolean; resume: boolean; status: boolean; prompts?: boolean; wait?: boolean };
  catalog(): ExecutorCatalogEntry;
  start(input, ctx): Promise<ExecutorRunHandle>;
  resume(input, ctx): Promise<ExecutorRunHandle>;
  status(run, ctx): Promise<ExecutorRunHandle>;
  cancel?(run: WorkRun, ctx: ExecutorContext): Promise<void>;
}
```

`cancel` is optional and receives the original run and context through local
connector bindings. Dismiss requests it best-effort; cancellation errors do not
undo the ledger dismissal. There is no executor cancellation `AbortSignal`.
Plugins must cancel only the identified run and make repeated/concurrent cleanup
safe.

Starting with the `@regenic/connector-contract` `0.3.0` candidate,
`ExecutorContext` includes `readonly installation_id?: string`. The host sets
this to the pinned connector installation for local executors on every
start/resume/status/cancel call; unpinned and HTTP executors omit it. It is not
recipe configuration: `executor_config` stays opaque and unchanged. Direct
agent runtimes must require the host binding, select the enabled installation
in `ctx.org_id`, and verify stored run ownership against that org and
installation before resume/status/cancel. They must not route using a recipe's
installation key or infer ownership from an executor name. No configuration,
secret, or activation generation is added to the context. Existing DSH-style
executors can keep using `spawnSysout` and need not read the field.
The static plugin's `catalog().source` selects the plugin, not an installation.
Install a `local_connector` executor with its own fixed connector installation
in Engine to obtain the host binding; a default unpinned executor does not
provide one, even if its source matches.

Pinned local executors whose driver implements `stopInstallation` share that
installation's admission and drain fence. `start` and `resume` activate it once;
`status` is fenced but does not itself activate resources. `cancel` can clean up
behind the fence without activating resources. Handles from a previous activation
cannot invoke or cancel through a new one. Deleting the pinned connector removes
its executor from the mounted catalog on remount.

`start` must return a run handle promptly, not await the whole agent task;
`status` advances observation of that run. Installation stop drains admitted
calls before invoking `stopInstallation(installation, host, { reason, signal })`.
An uncooperative start
can exhaust the bounded drain: teardown is still attempted, but the operation
reports failure and stays fenced. Only the installation stop hook receives a
cleanup signal; the executor contract does not interrupt an in-flight call.

## Requirements

### Durable start and recovery

Before calling `TaskExecutor.start`, the kernel atomically creates a `WorkRun`
with `start_state: pending` and reserves its open WorkItem and automatic recipe
slot. Competing processes cannot start the same item. `input.run_id` is this
durable identity, allocated before any external start call.

For local executors, `spawnSysout` checkpoints the session identity before
`writeStdin` can send the task. A confirmed stdin write checkpoints
`start_state: submitted`. If finalization is interrupted, supervision recovers
that existing session using `status`, without spawning or submitting again.
A returned executor handle is also checkpointed before applying its outcome.
Successfully finalized runs clear `start_state`.

An interrupted `pending` start or an ambiguous start exception is not proof of
failure. Exceptions leave `start_state: uncertain` and require human attention;
these attempts are not automatically retried, resumed, or reaped as completed.
Manual run/resume calls return `execution_start_uncertain` (409). Check the
external session/runtime before dismissing the attempt and explicitly starting
another. A recorded submission interrupted before finalization returns
`execution_recovery_pending` (503); refresh to recover the existing execution.
A competing manual start returns `execution_start_conflict` (409).
A crash before the first session checkpoint can leave an idle orphan
session; the durable claim still prevents a duplicate task submission.
There is no end-to-end exactly-once guarantee across the database and executor.

Each executor must:

- Implement `catalog()` for executor-specific invoke fields. The shared task
  instruction is always configured separately; it is not an invoke field.
- Touch a channel only through `ExecutorContext`. A local binding must not
  ship a private HTTP client.
- Use `WaitStatus` (wait / notify) as the completion contract. Words in a
  bubble are not exit.
- When the run reports usage, put four non-negative integers on the returned
  `result.usage`: `uncached_input_tokens`, `cache_read_tokens`,
  `cache_write_tokens`, `output_tokens`. An omitted count stays absent. The
  conversation face does not carry usage. Do not report an amount, a currency
  or a model. Regenic does not price a run.
- Set `result.kind` on every result: `message`, `quiet`, `empty`,
  `truncated`, or `error`. Only a `message` summary is an answer. An `error`
  must carry a non-empty `reason`, which the failure face shows; its summary
  may be empty. A result without a kind is read as `error` on a failed run,
  otherwise as `message` or `empty` by whether the summary has text.
- Put notes that must survive until the next status call on `checkpoint`.
  The kernel stores that object and returns it. It does not interpret the
  keys or publish them.
- Read credentials from environment variables, or from a name that points
  at one. The install form does not accept tokens.
- Fail independently. One install must not stall another.

The following are not allowed:

- Importing a private runtime into `@regenic/domain` or the default desktop.
- `if (executor_type === "dsh")` in the kernel or desktop, or classifying
  by connector name.
- Storing tokens in `config`, or returning them from `/v1/me`.
- Treating dismiss as `exited`, or writing back before a real exit.
- Special-casing invoke fields on the Recipes page by executor name.

## Install kinds

Engine manages executors separately from connectors.
`GET /v1/me/engine` `executor_catalog` declares the kind, fields, and this
document. The desktop only renders the catalog. It does not hard-code a
form per kind.

| `kind` | Meaning | Runtime |
| --- | --- | --- |
| `local_connector` | Pin to an installed connector that can `create` or explicitly `execute` | Session executors use `spawnSysout`; direct executors use the host context binding. An empty pin still picks the first creatable connector for `catalog.source`, but cannot bind a direct runtime |
| `http` | Generic HTTP adapter | `POST {base}/v1/runs`, `GET /v1/runs/:id`, `POST /v1/runs/:id/resume` |

Credentials are the environment variable name `auth_env` only. The form
does not accept a token.

If there is no executor row yet, the kernel writes a local binding with
id `dsh`. Existing recipes keep `executor_type: "dsh"`.
`GET /v1/me/executors` lists invoke catalogs of **enabled** installations
only.

A DSH install with a `session_id` reports `create: false` and cannot be a
local executor.

### Creating a fixed local binding

In Engine, install and enable the connector first. Under **Executors → Local
connector → Install**, select that installation from **Connector**, optionally
enter a name, and install. The desktop renders the connector options from
`GET /v1/me/engine` → `executor_catalog` → the `local_connector` entry's
`fields[key=installation_id].options`.

The equivalent request is `POST /v1/me/executors` with:

```json
{
  "kind": "local_connector",
  "name": "My agent",
  "config": { "installation_id": "<connector installation id>" }
}
```

Use the returned executor `id` as the Recipe's `executor_type`, not the static
plugin source. `GET /v1/me/executors` lists the mounted invoke catalogs; the
fixed executor's `installation_id` is the connector ID passed in this request.
The host fills the context binding from that catalog, not from recipe config.
Direct runtimes must reject a missing host pin rather than auto-selecting the
first installation.

The install API, picker and remount share the same eligibility check. Existing
`create`-capable session connectors keep their legacy path. A direct-only driver
instead declares `ChannelCapabilities.execute: true` for its enabled,
execution-enabled installation. The host requires a registered executor whose
`catalog().source` matches the installed connector's `driver.source` and whose
`capabilities().start` is true. Missing/disabled installations, missing drivers
or executors, source mismatches, and disabled direct execution are rejected or
omitted on remount, without falling back to another plugin. These metadata
checks do not start an Agent. No `createThread` or channel send capability is
required for a direct runtime; it must not falsely declare `create`.

## HTTP contract

A remote executor implements these three calls. The kernel forwards
`executor_config` as-is and does not read the keys.

| Method | Path | Request | Success |
| --- | --- | --- | --- |
| POST | `/v1/runs` | `run_id`, `work_item_id`, `thread_id`, `recipe_id`, `task_instruction`, `evidence_text`, `executor_config` | `external_run_id`, `status`, optional `agent_thread_id` / `prompts` / `result` |
| GET | `/v1/runs/:id` | — | Same |
| POST | `/v1/runs/:id/resume` | `work_item_id`, `recipe_id`, `answer` | Same |

Start must return a non-empty `external_run_id`; otherwise its outcome remains
uncertain. Status, resume, and cancel require a previously recorded external
run ID and never substitute the local run ID. Their responses may omit the ID,
in which case the requested external ID is retained.

`status` is `running` / `waiting_human` / `completed` / `failed` /
`cancelled`. Missing or unknown statuses raise protocol errors; status polling lets the recorded job
stay running. The Bearer token comes from the environment variable named
on the install (`[A-Za-z_][A-Za-z0-9_]*`). Cloud metadata hosts are not
allowed as `base_url`.

Network errors, non-2xx responses, and invalid JSON are surfaced as errors, not
fabricated failed executions. During start they leave an uncertain attempt;
during status polling they do not turn an existing run into a retryable failure.
Supervision logs polling errors per run and continues processing other runs.
The affected run keeps its recorded state and is polled again on the next tick;
kernel shutdown still stops the sweep.
Start requests carry the durable `run_id` in the body and `Idempotency-Key`
header. Remote runtimes may use this identity for deduplication or inspection;
the kernel does not assume upstream deduplication or retry an uncertain start.

## Invoke catalog

The Recipes “invoke” section is not a kernel field. Each enabled
installation's `TaskExecutor.catalog()` owns its form. The desktop only
renders `GET /v1/me/executors`.

```ts
interface ExecutorCatalogEntry {
  executor_type: string;
  label: string;
  description?: string;
  params_label?: string;
  source?: string;
  attach?: AttachMode;
  installation_id?: string;
  kind?: "local_connector" | "http";
  fields: ExecutorCatalogField[];
}
```

The Recipes page always provides a shared task instruction, stored in the
existing `executor_config.prompt` key and passed to `TaskExecutor.start` as
`task_instruction`. For compatibility, `executor_config.instruction` is read
when `prompt` is absent; the stored recipe is not rewritten automatically.
New recipes require a non-empty instruction, while existing recipes without
one remain editable and executable. Executor-specific options stay in
`catalog().fields`; DSH exposes its optional `skill` there. A local executor
must use `input.task_instruction`; the HTTP adapter sends the same value as
the top-level `task_instruction` request property and still forwards the
original `executor_config`.

## Catalog

`GET /v1/me/engine` returns `executor_catalog`. The Engine page opens a
dialog for those fields on Install. A new kind adds an entry there.

| Field | Description |
| --- | --- |
| `fields` | `key`, `label`, required, placeholder, `hint`, optional `options` |
| `docs` | R&D specs. The Engine page renders these once next to the Executors title and opens the GitHub page |

Tokens are prerequisites, not form fields.

## Completion and write-back

Public DSH absentee notify is mux `session/event` `turn/end` (an unclosed
`turn/start` or `working` stays running), or a gone session. An executor
that sets `capabilities().wait` is subscribed through
`ChannelDriver.waitThread` after `start()`. That callback follow/polls
the sysout so Events land, then reaps. `session.history` poll is
catch-up, cold start, and CLI. The kernel reaps the job
on `exited`. Write-back happens only on that real exit, and only when the
Recipe has `can_write_back`. The kernel matches the first result line
exactly to a live prompt option. Aliases come from
`ChannelDriver.writeBackLabels`, not a host list.

Recipes may set `write_back_thread_id` to a different conversation; omitting it
uses the triggering WorkItem's conversation. On recipe updates, omit this field
to retain the destination, or send `null` to return to the original conversation.
SQLite and PostgreSQL persist it as a nullable column (schema version 57),
including across API restarts. Upgrades preserve existing destination values;
preferences that older versions never wrote to storage must be selected and saved
again. Delivery reads the saved recipe, not the editor's last selection.

The rule editor's trigger and result-destination pickers search displayed titles
and conversation IDs across all kernel-visible conversations, including hidden
ones. Opening a picker loads every cursor page of both shown and hidden lists via
`GET /v1/me/inbox?heads=1&split=1`; it does not use message full-text search, sync
additional source-side conversations, or unhide them. Search input is debounced,
closing cancels loading, and failures can be retried without losing the selection.
Result destinations still require `can_send: true`. Current-work coverage previews
and unbound trial samples retain their existing scope.

Humans may `POST /v1/me/work-items/:id/dismiss` to drop a job from
current work. Dismiss is not `exited` and does not write back. The
abandoned inferior is `cancelled`. A later status tick must not resurrect
that run.

Humans answer prompts at `POST /v1/me/conversations/prompts`. Do not send
those answers through egress.

## Out of scope

- Implementing a DAG / skill graph / model router in this system
- Writing a private Agent OS into the default open-source tree
- Team portfolios, sprints, or multi-person assignment
