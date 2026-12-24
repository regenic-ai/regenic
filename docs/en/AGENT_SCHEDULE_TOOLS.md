# Schedule work in conversation and return reports to the originating chat

**Architecture and delivery plan · v1, tool path implemented, acceptance incomplete** · [简体中文](../zh/AGENT_SCHEDULE_TOOLS.md) · [Connector protocol](../zh/AGENT_CONNECTOR_PROTOCOL.md) · [Delivery plan](ASSISTANT_DELIVERY_PLAN.md)

## 1. User outcome and scope

“Check for open-source ideas for Regenic every morning at nine. Tell me when something changes.” The assistant shows the local time, zone and destination. Core runs the task while the assistant is closed. The user sees one report in the original chat and can say “Mondays instead” or “Pause it.”

In tool mode the Agent sends the original utterance to the model, and the model calls Core schedule tools. A model saying it scheduled work cannot prove a Core schedule exists; only a `committed` receipt can. Core provides flows, runs, scheduled deliveries and context MCP tools. Operations, proposals and versions live in the authority store, with one contract for SQLite and PostgreSQL. Reuse the existing scheduler for daily, weekly and other supported recurrences. External sends, arbitrary scripts, importing private DSH schedules and mandatory ACP support are outside v1.

## 2. Request lifecycle

```mermaid
sequenceDiagram
    actor U as User
    participant A as Assistant
    participant C as Core
    participant D as DSH and model
    U->>A: Goal or change
    A->>C: Original request and origin binding
    C->>D: Start or continue with scoped context
    D->>C: Find candidates and propose an operation
    alt Missing fields, ambiguity or confirmation required
        C-->>A: Structured question or proposal
        A-->>C: Selection bound to proposal ID and version
    end
    C->>C: Validate and commit flow, destination and receipt
    C-->>A: Committed event and task card
    C-->>D: Same receipt
    loop Each occurrence
        C->>D: New run with task instructions and fresh request identity
        D-->>C: Activity, visible messages and close evidence
        C->>C: Persist result, decision and replayable delivery
        A->>C: Read after cursor, online or after restart
        C-->>A: Report, quiet disposition or failure
    end
```

| Owner | Responsibilities | Constraint |
| --- | --- | --- |
| Assistant app | Original wording, conversation context, questions, cards, progress, offline reads and feedback | Never infer success from prose or route open-ended intent by regex |
| Model in DSH | Understand goals, find similar tasks, clarify, invoke tools and perform research | Never substitute a private timer for Core scheduling |
| DSH connector | Discover tools, propagate request bindings, receipts, native turns and typed events, declare degraded capabilities | Never guess a target or schedule independently |
| Core | Policy, confirmation, storage, idempotency, triggering, execution identity and delivery | The model cannot set trusted identities or declare a transaction committed |

## 3. Context and tool contract

Refresh capabilities on start, continuation, steer and reconnect. Give the model local time, IANA zone, explicit preferences, available tools and constraints, relevant task references and whether this is a scheduled execution. Resolve organization, user, source app, original chat and request, active run, prompt and executor from trusted per-request bindings. A shared session cannot use a global last target. Missing bindings require clarification or read-only behavior. Keep personal keys, raw tokens and internal credentials out of prompts.

> Distinguish questions from requests to act. Use Regenic scheduling tools for recurring work. Clarify missing details and resolve the target before editing. Never create a second DSH timer. Report success only after a committed receipt. State the next occurrence and destination. Scheduled executions perform the task and cannot recursively schedule it.

Extend `apps/api/src/personal-agent-context.controller.ts`. Share application services with `personal-work.service.ts` instead of calling the local HTTP server. Paths below are relative to `/v1/me` and identify existing domain operations. `flows/preview` currently previews conversation attribute matching only. Schedule confirmation needs its own proposal contract.

| Proposed tool | Model arguments | Core operation |
| --- | --- | --- |
| `list_schedules` | query, state, cursor | GET /flows semantics, scoped refs, recurrence, state, destination label and version |
| `create_schedule` | title, instruction, schedule, delivery, notify | POST /flows semantics, supported trigger, handler and bound origin |
| `update_schedule` | ref, changed fields | POST /flows/:id preserves omitted fields, executor and destination. Explicit reroutes use PATCH /flows/:id/report-target |
| `retarget_schedule` | ref, version | Sends later reports to the current conversation. Destination comes from the trusted run binding; the model cannot set an address |
| `pause_schedule` / `resume_schedule` | ref, queue choice | Toggle enabled. Preserve queued work by default. Clearing unstarted items needs explicit selection |
| `run_schedule` | ref | POST /flows/:id/try records a trial separately without shifting the next occurrence |
| `get_schedule_history` | ref, cursor | GET /flows/:id/activity semantics, occurrences, runs and delivery status |

Example arguments and committed receipt with an illustrative date:

```json
{
  "tool": "create_schedule",
  "arguments": {
    "title": "Regenic research",
    "instruction": "Compare changes and cite sources for recommendations",
    "schedule": {"frequency": "daily", "time": "09:00"},
    "delivery": "current_conversation",
    "notify": "on_change"
  }
}
```

```json
{
  "status": "committed",
  "operation_id": "op-42",
  "schedule_id": "flow-7",
  "version": 1,
  "enabled": true,
  "timezone": "Asia/Shanghai",
  "next_run_at": "2026-12-24T09:00:00+08:00",
  "destination": "current_conversation"
}

Destination is relative to the current conversation: `current_conversation`, `original_conversation`, `other_conversation`, or `unbound`. Read tools always return the latest state. Write tools reuse a receipt only for the same call identity. The same arguments after a state change are a new operation. Keeping an existing schedule returns that task's full snapshot. After a confirmation is accepted, the original operation receipt must store the final committed result. Listing an open confirmation must keep `needs_confirmation`; a similar schedule ID is not proof that the write finished. Updates, pauses, resumes and retargets require the schedule version. `list_schedules` and `get_schedule_history` accept a cursor. An expired proposal cannot write. When the next occurrence skips or repeats a daylight-saving hour, the receipt marks `dst`. Tool entry, write commands, live queries and operation receipts are handled by separate services.
```

- Commit clear, unambiguous requests when policy permits. Ask about missing time without an applicable preference. For similar or paused tasks offer valid keep, resume, edit or create-another choices. Freeze proposal ID, version, changes and expected destination. Reject expired or declined proposals without writes. Refresh the diff on conflict.
- Results are `needs_input`, `needs_confirmation`, `committed`, `conflict`, `rejected`, `checking` or `unsupported`. Only committed confirms a write. Look up the original operation after timeout. Report unsupported recurrence, zone or notification settings explicitly. Return normalized local time, zone and absolute next occurrence. Preview and test Core rules for skipped and repeated daylight-saving times.
- Bind edits to the confirmed task reference and version. Compare app_id, session_id and normalized request_id. Preserve the distinction between explicit null and unknown. Ordinary edits cannot rewrite the destination. Preserve legacy assistant addresses derived from source messages. Never substitute a DSH session ID.
- Tool receipts and task state are Events. Visible replies and reports are Messages. Coalesce receipts into cards by operation ID and update messages by message ID. Keep distinct messages with identical text. Show “Creation unconfirmed” and a lookup action when prose claims success without a receipt.

## 4. Persistence and proactive delivery

1. Before mutation, persist operation ID, original tool call identity, scope, frozen argument digest and state. Replay same ID and arguments with the original result. Reject changed arguments. Let users decide semantic duplicates across IDs. Retain operation identity on reconnect. Without stable call identity require a Core-issued proposal reference before commit.
2. Commit the flow, version, destination, receipt and pending event together. Use a durable outbox for separate stores. Reconcile incomplete operations on restart and retry publication independently. Cover SQLite and PostgreSQL with shared contract tests. Expose accepted, rejected and uncertain states for lookup.
3. Deduplicate by schedule and occurrence. Give each occurrence a separate run_id, preserving occurrence identity across retries. Snapshot its destination. Rerouting affects future occurrences. Suppress late notifications after cancellation. Trials are separate from setup and scheduled execution. Pausing cannot restart cancelled work.
4. Correlate prompt_request_id, native turn, message identity and event sequence. Finish status and visible answers are independent. Preserve unbound evidence and source links. Recover late answers only with verifiable identity and without rerunning. Keep failed, cancelled, truncated, empty and explicitly quiet outcomes distinct.
5. Change-only reports require the last successful baseline, source references and the current decision. Notify on first meaningful findings. Record quiet when unchanged. Failure cannot advance the baseline. Withhold this capability when unavailable. Consume GET /schedule-deliveries?after= by durable delivery key and advance only after page commit. Follow-ups, pauses and frequency changes use task references.

## 5. Rollout and exit criteria

| Phase | Deliverable | Gate |
| --- | --- | --- |
| A | Core schemas, bindings, operation storage, confirmations, shared Flow service, migrations and both store contracts | A deterministic client can replay creation, edits, pause, rerouting and trials |
| B | DSH context and executor adapters discover tools on start, resume, steer and reconnect, including unavailable tools | Trace a real invocation to the same receipt without a private DSH timer |
| C | Agent bypasses regex routing in tool mode, renders confirmations and task cards, recovers reports and supports feedback | Multiple languages and follow-ups use one contract, offline reports appear once |
| D | Test profile then limited rollout across three pinned builds | Attach evidence for the matrix below before expansion |

Negotiate `schedule_tools_v1`. Choose one writer for a request. Preserve existing task IDs. Keep explicit legacy commands and Automation UI for older versions. Disable new writes on rollback while retaining schedules, history, receipt lookup and delivery. Future workspace, pending work, memory and outbound tools require separate capabilities.

## 6. End-to-end acceptance

Use an isolated account, chats A/B and a read-only topic. Record all three SHAs, actual runtime paths, zone, operation and schedule IDs, occurrence, run, request, native turn, delivery key and UI evidence. Redact credentials and personal text. Mark pass, fail or untested per case. Separate simulations from live runs.

| ID | Exercise | Observable result |
| --- | --- | --- |
| E01 | From A request 09:00 research in colloquial Chinese, English and legacy syntax, then ask how scheduling works | One task per independent fixture, zero writes for advice. Receipt, Automations and card agree |
| E02 | Omit time, answer later, try a similar or paused task, cancel confirmation | Clarify first. No change on cancel. Only explicit duplication creates another. Two cards cannot cross-answer |
| E03 | Disconnect after save, lose receipt, replay after restart, change payload with the same ID | One schedule and result card. Reject payload conflicts. Uncertain operations are queryable |
| E04 | Create 09:00 Asia/Shanghai in A, switch to B, close the assistant, leave Core and DSH running | Real clock trigger creates a separate run. A receives one report after reopening, B receives none. Still one after two restarts. Record trials separately |
| E05 | Steer mid-run, answer a question, reconnect, replay pages and deliver the final text late | Trace request and native turn. Progress stays separate. Each proven answer appears once. Unconfirmed facts retain source access. No rerun |
| E06 | Unchanged, failed, cancelled, truncated and empty runs | No unchanged notification. Failure remains inspectable. Cancellation suppresses late alerts. Mark truncation. Never invent text |
| E07 | “Mondays instead”, pause, resume, reroute here, race a destination update and stale pause with queue clear | Versioned edits on the same task. Reconfirm conflicts. Preserve new target. No new runs while paused, one per occurrence after resume |
| E08 | Missing tool, denial, offline executor or DSH-only timer | Explain recovery. No Core success card, dual writes or hidden retry |
| E09 | Publication outage, interrupted process, duplicate trigger, daylight-saving change, executor and chat switch | Recover stored results with stable sequence. Match preview time and bound target without duplicate notifications |

Automate deterministic portions of E01–E09 with a controlled clock, stub executor and real HTTP. Before release, run E01, E04, E05, E07 and E08 on the desktop with real DSH Web, Core and Agent. Record CLI, PostgreSQL and other platforms separately. Require zero duplicate schedules, wrong destinations, duplicate displays and lost confirmed results in the sample. Measure time to first visible status, trigger to report and reconnect to recovery. Disable test schedules and verify no leftover runs.
