# Assistant message delivery implementation plan

**In progress** · [简体中文](../zh/ASSISTANT_DELIVERY_PLAN.md) · [Agent connector protocol (Chinese)](../zh/AGENT_CONNECTOR_PROTOCOL.md) · [Message flow proposal (Chinese)](../zh/AGENT_MESSAGE_FLOW_PROPOSAL.md)

**First milestone.** If Core accepts a message and the connection drops, the assistant recovers the same run and displays its answer once, even after another message, executor downtime and a restart. A user can cancel locally only before submission.

## 1. Baseline and scope

Review snapshots: [Agent a8cf0d1](https://github.com/regenic-ai/regenic-agent/pull/8), [Core 6492887c](https://github.com/regenic-ai/regenic/pull/528), [DSH fc80b61](https://github.com/regenic-ai/dsh-connector/pull/3). The following state names, storage changes and tests are proposals. Keep the existing HTTP routes, Core run log, assistant SQLite store and DSH adapter. No new broker, scheduler service or mandatory ACP dependency.

| Priority | Reproduced behavior | Change |
| --- | --- | --- |
| P1 | An ordinary start gets 409 execution_start_uncertain and closes, or loses its receipt and becomes cancellable while offline. | Persist submission before I/O. Reconcile by the original request ID. |
| P2 | While B is active, markWaiting replaces A's offline hint and the UI hides A's actions. | Derive controls from typed state per message. |

Preserve working behavior for cancelled context exclusion, executor switches, same-session steering, offline replay, late answers, truncation and scheduled delivery.

## 2. Ownership and data flow

```mermaid
flowchart LR
  UI[Assistant UI] --> Q[Agent command store]
  Q --> S[Route and schedule]
  S --> R[Submit and reconcile]
  R --> K[Core request registry and runs]
  T[Core schedule trigger] --> K
  K --> D[DSH adapter]
  D --> F[Core message and event log]
  K --> F
  F --> P[Agent projection and cursor]
  F --> W[Workbench]
  P --> UI
  P --> N[Notification policy]
```

| Object | Authority and identity | Rule |
| --- | --- | --- |
| Conversation | Agent · conversation_id → executor_id + chain_id | Pin the route at enqueue. A chain belongs to one executor. A handover opens a new chain. |
| Command | Agent · command_id, client_request_id, source_message_id, target, operation | Persist intent and the exact submitted payload. A continuation also references the original run. |
| Run | Core · app_id + chain_id + client_request_id → run_id | Identical replay returns the prior run. Conflicting content stops dispatch. A steer receipt references an existing run. |
| Message | Core source identity · session + turn + message_id + revision | Update one visible message per identity. Equal text in two turns remains distinct. |
| Event | Core · event_id or run_id + seq | Store lifecycle, activity, questions and delivery facts. Only verified visible content becomes a reply. |

DSH binds the send receipt and prompt_request_id to observed turn boundaries in dsh-executor.ts and dsh-turn-result.ts. Preserve source evidence for unknown events. Never infer ownership from SAY, language, heartbeat text or timing. Ambiguous evidence remains unlinked and inspectable.

## 3. Command lifecycle

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> cancelled: cancel before submit
  queued --> submitting: durable claim
  submitting --> accepted: receipt
  submitting --> rejected: proven rejection
  submitting --> reconciling: lost receipt or restart
  reconciling --> reconciling: offline or unknown
  reconciling --> accepted: matching receipt
  reconciling --> rejected: proven no start
  rejected --> queued: explicit retry
  accepted --> [*]
  cancelled --> [*]
```

Acceptance ends command dispatch. Run progress, waiting for input, termination and output availability remain independent. A completed run can still receive a verified late message.

1. **Enqueue.** Atomically persist the user message, command, destination, session order and stable request ID. A repeated client send returns the existing command. Retarget only while queued and before any submission.
2. **Claim.** Compare and set queued → submitting with the final request payload before network I/O. Cancel and claim compete for the same row. If cancellation wins, dispatch zero calls. Otherwise surface the current status and offer remote stop only when supported.
3. **Resolve.** Commit the run or input receipt and accepted state together. On restart recover submitting as reconciling. For starts replay the same POST /v1/me/runs with the exact payload. For steer use getInput(run_id, client_request_id). Never convert a missing steer receipt into another start.
4. **Wait.** Use bounded exponential backoff with jitter and a persisted next check time. After repeated failures expose a manual check and source link. A timeout alone cannot establish rejection. Block later submissions only on the affected chain.

| Signal | Decision | User experience |
| --- | --- | --- |
| 409 execution_start_uncertain, timeout, 502 | reconciling | Checking start. No resend, cancel or retarget. |
| executor_unavailable on confirmed first refusal | rejected | Restore retry on the same request. |
| executor_unavailable after lost receipt | reconciling | Retain identity and keep checking. |
| chain_busy, request_conflict | Back off on busy. Freeze conflicts for inspection. | No silent change of executor, text or key. |

## 4. Delivery sequence and ownership

Each row is an independently reviewable change. Start with A. B and C can proceed in parallel after A. D requires B and C. E validates the combined release.

| Change | Owner and files | Deliverable and exit checks |
| --- | --- | --- |
| A · P0 | Agent · src/agent.ts, run-reconciler.ts, store.ts, start-request.ts | Add failing T01–T04 first. Share submission and recovery between ordinary starts and continue. Remove the unreachable cancel guard after requireQueued. Preserve request IDs across crashes. |
| B · P0 | Agent · message-route.ts, conversation-router.ts, message-scheduler.ts, page.ts, server.ts | One route and eligibility decision for start, steer, daily creation and continue. Store waiting_reason and compute allowed_actions. Server rechecks stale clicks. Pass T05–T08. |
| C · P0 | Agent · kernel.ts, run-reconciler.ts, questions.ts, task-state.ts · Core · apps/api/src/personal-work.service.ts, personal-app-runs.ts | Exercise replay before availability checks and content conflicts through HTTP. Bind task starts to parent commands and answers to question IDs. Verify existing Core behavior before changing it. Pass T02, T04, T09. |
| D · P1 | Agent · outcome.ts, message-projector.ts, conversation-sync.ts, delivery-sync.ts, protocol.ts · Core · schedule-deliveries.ts · DSH · src/dsh-turn-result.ts | Centralize visibility, late replacement and action eligibility. Persist projection and cursor atomically. Run T10–T14 against fixtures and the real HTTP mapper. |
| E · Release | All three repositories · integration suites and desktop | Run T15 with a real DSH session. Publish the evidence below with exact commit IDs. |

### Scheduling and presentation

- Preserve FIFO within a chain. The scheduler returns a candidate and a reason for each blocked message. An active B may accept matching B input while A waits. Never overwrite A's executor_offline with B's chain_busy. Only an explicit retarget changes a queued destination.
- An offline unsent message offers wait, retarget and cancel. A reconciling message offers check status. A waiting question carries a stable question ID. Render these controls from state even if copy or locale changes.
- Reduce outcomes once. Only a complete, verified message may enter action parsing. Replay is display-only. Quiet stays silent. Empty has one replaceable status. Truncated content shows a marked fragment and a bound continuation where supported. Keep failure diagnostics separate from chat text.
- Keep schedule creation separate from each occurrence. Core owns the timer and report_to destination. Persist occurrence, destination, run, message revision and feed seq. Advance each consumer's cursor only after durable handling. Deduplicate notifications independently. An unknown destination stays pending.

## 5. Migration and rollback

Add a commands table beside bubbles. Include the identifiers above, state, payload, waiting_reason, attempt_count, next_check_at and optional run_id. Use unique keys for command_id and scoped client_request_id. Index ready commands by state, destination and sequence. Use the existing outbox client ID to deduplicate imports.

1. Snapshot the local database before migration. Backfill transactionally and rerun twice in tests. Existing run links win. Preserve cancelled records. Treat a saved request without a receipt as potentially submitted. Quarantine missing identities. Never mint a replacement ID for an ambiguous send.
2. Compare old and new decisions without sending twice. Switch one writer at a time. Keep legacy bubble fields as a read projection. Never run two dispatchers on one database.
3. On misrouting, duplicate effects, lost answers or cursor gaps, pause new dispatch and preserve the command log. Reconcile in flight before rollback. Resume the previous writer only after it can represent all outstanding states. Never restore an old snapshot over newer accepted work.

## 6. Acceptance matrix

Use a fake clock and an executor that records accepted IDs separately from HTTP calls. Inject failures before submission, after Core commit but before response, and between projection and cursor commit. Reopen the same database. Assert stored bindings, executor calls, displayed text and allowed actions.

| ID | Scenario | Required result |
| --- | --- | --- |
| T01 | Ordinary start accepted, 409 uncertain, next message, restart | Same key, one run, one reply. Next message cannot cancel recovery. |
| T02 | Lost 502 receipt, executor offline, cancel click, reconnect | Cancel refused. HTTP replay finds original run while offline. |
| T03 | Cancel races claim, restart and change executor | Exactly one winner. Cancelled text absent from prompt, context and memory. |
| T04 | First refusal then double retry versus changed payload under same key | One accepted run for retry. Conflict creates zero additional runs. |
| T05 | A offline, B running, follow-up for B | Steer B once. A retains all waiting controls through refresh. |
| T06 | Manual and automatic handover, queued daily request | New executor gets a fresh chain. Daily handler retains original executor. |
| T07 | Continue yesterday's truncated turn while B runs, restart | No steer into B. Resume original chain once or explain why unavailable. |
| T08 | Steer receipt lost, repeated polling | Recover by input ID. No fallback start. |
| T09 | Two tasks ask concurrently, answer in reverse order | Answers bind to the intended run and question once. |
| T10 | Empty close, heartbeat, late verified reply, restart | One reply replaces the empty notice. No repeated action. |
| T11 | Truncated TASK or REMEMBER on front and background runs | Zero new tasks or memory writes. No duplicate empty notice. |
| T12 | Same text across turns, reordered revisions and unknown source | Distinct verified turns survive. Latest valid revision wins. No guessed mapping. |
| T13 | More than one HTTP page, crash mid-projection, replay | No skipped or repeated visible message. Verify result_kind, seq and cursor. |
| T14 | Failure, quiet success, failure, failure, repeated feed | One consecutive-failure reminder for the final pair. |
| T15 | Real DSH daily research, offline assistant, restart twice | Separate setup and occurrence runs. Exactly one report in the original conversation. |

### Model-based replay

Add an independent reference model in Agent test/command-lifecycle.test.cjs. Generate sequences with two executors, two chains and a fake clock. Include enqueue, claim, lost receipt, handover, cancel, restart, late answer and replay. Keep a separate fake Core acceptance ledger across assistant restarts. After each step compare command state, destination, call counts, visible messages and cursors. Assert at most one acceptance per request key, zero dispatches for cancelled commands, one display at most per message revision and no cursor beyond durable facts. After reconnecting and draining the queue, compare the final projection with a fault-free execution.

Start with 20 fixed seeds of 50 steps per PR and 500 seeds nightly. Save the seed and trace on failure. Remove unrelated subsequences and retain the shortest known reproducer as a regression test. Compute expectations independently of the production scheduler.

## 7. Verification and release evidence

From the Core root with sibling checkouts and workspace dependencies installed, build the Agent before the Core HTTP suite. A skipped integration case leaves the corresponding gate open.

```sh
set -e
(cd ../regenic-agent && npm test)
(cd ../dsh-connector && npm test)
(cd apps/api && node_modules/.bin/tsc -p tsconfig.json && \
  node --experimental-sqlite --test --test-concurrency=1 \
  test/personal-app-runs.test.cjs test/schedule-deliveries.test.cjs \
  test/personal-work-lifecycle.test.cjs)
```

For T15 use an isolated desktop profile. Create a read-only daily research task for 09:00 Asia/Shanghai from the assistant. Record the setup receipt and destination. Stop the assistant process while Core and DSH stay online. Verify the scheduled occurrence, native turn and persisted feed before reconnecting. Open the original conversation, restart twice, compare counts, then disable the test schedule. A manual trigger checks delivery only. Record an actual scheduled trigger separately.

Attach one row per case to the relevant PR. Record repository SHAs, Node and database versions, fault point, redacted request/run/turn IDs, accepted starts, visible replies, cursor before/after, result and logs. Compare SQLite and PostgreSQL for Core persistence. Track first visible status and answer latency separately. Block release on any misroute, duplicate side effect, cancelled-content leak, lost verified answer or unverified required case.
