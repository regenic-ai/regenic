# Agent executor pools

New application runs and automation rules can opt in. Chat messages, forwards and write-back retain their original installation. Agents keep their concrete executor for continuation, approval, cancellation and replay. Singletons and ordinary connectors never join a pool implicitly. Inference budgets and billing have no role in message delivery.

## Conversation routing

Ordinary app accounts can receive concurrently. Replies and write-back use the installation and account that own the conversation.

New Agent conversations and independent tasks may pass `agent_source` (for example `dsh`) to the app-runs API. Core chooses an account from that source's pool. Exactly one pool must be configured for the source. Zero or multiple matches return 409. `agent_source`, `agent_pool_id`, and `executor_id` are mutually exclusive. Example: `{"app_id":"assistant","agent_source":"dsh","mode":"interactive","task":"Hello"}`. Omitting `chain_id` creates a new chain.

App-run responses expose the concrete `executor_id`, `installation_id` and selected `agent_source` for group task identity checks. Subsequent turns on the same `chain_id` retain the concrete executor and installation. A different source or unavailable installation stops the request. Accepted or uncertain work is never automatically resent to another account. An identical request can read its persisted receipt even after the original executor is removed. A deliberate account change requires a new conversation and user-approved transferable context. The automation rule editor can select an Agent source and resolve its pool when dispatching. The standalone assistant, search-result answers and context self-service questions can select an Agent source. Self-service questions choose only members with context tools and recheck the capability before starting. Explicit pool configuration remains available.

## Desktop and automation

1. Open Apps → Mine → Agent pools. Pin an Agent to an installation, choose members from one source, set concurrency and save. `GET /v1/me/agent-pools` lists pools and candidates.
2. Select the pool in the automation rule's executor picker. Rules store the logical target returned by Core, such as `agent-pool:build`. First dispatch records the concrete executor and installation. When full, paused or isolated, automatic dispatch waits for the next cycle without falling back to a default executor.
3. Drain a member before maintenance. Existing runs continue. Refresh to inspect load and failures. Reset health after repairing credentials. A retry needs its original member, even if the rule changes pools.

## Preview the next dispatch

Save the pool and choose Preview dispatch. The default is unattended work. Select Interactive to require interactive support. For example, `GET /v1/me/agent-pools/build/preview?mode=interactive&client_tools=true` returns member states and `selected_executor_id` (null if none). Preview neither starts work nor reserves capacity, advances rotation or writes health. Dispatch rechecks membership and load. Rule parameters and existing bindings can further restrict selection.

Only eligible Agent installations receive on-demand `observeConnection` reads during preview or admission. Concurrent reads share a request per organization and installation with a three-second wait limit. Ordinary apps, draining members and members in cooldown are skipped. Unsupported connectors use load and start feedback. Unknown results never lift recorded denials.

Dispatch atomically records a shared observation guard before calling the connector and releases it only after the result is safely saved. A running observation, failed result write, or crashed process keeps the installation fenced across processes. A timeout does not prove the observer stopped, so an outstanding read keeps the guard. Preview remains read-only and never creates a guard.

- Only quota windows marked `scope: "agent_start"` gate admission. Each needs a stable `kind`. Other balances are for display. Zero holds an installation until that window reports positive or unlimited capacity. A reset timestamp alone cannot confirm refill.
- `agent_retry_at` specifies the earliest allowed start. A rejected start can also supply `throttled` with `retry_after_ms`. Neither affects message routing.
- Lowest concurrency utilization wins. If all tied members have comparable fractions and none is recovering, prefer the largest minimum remaining fraction across windows. Break other ties by least recent use. These are snapshots without billing or distributed quota reservations.
- A credential failure at start requires at least 30 seconds and fresh authenticated evidence. Refill, cooldown expiry and reauthentication permit one real trial start. Acceptance restores service. No scheduled jobs or synthetic prompts. Repair and reset configuration faults or credentials that cannot be verified.

[DSH connector #12](https://github.com/regenic-ai/dsh-connector/pull/12) adds Agent pool funding on unpinned Web installations. For platform accounts choose Check DeepSeek platform credit (`platform_wallet: "on"`). Other providers should keep the default off. Purchased and bonus balances retain their currencies. Any positive wallet meets the credit condition. Amounts do not imply a task count. Failed reads stay unknown and cannot lift prior holds. HTTP 429 feedback works independently of the wallet option. Core uses the published 0.1.13 release.

## Two DSH installations

Configure two DSH Web installations that can create sessions. Check their endpoints and credentials separately. A shared token or global endpoint override can point both installations at one account. Distinct installation IDs do not establish separate billing identities.

1. Read `GET /v1/me/executors`. Use local connector Agents with an explicit installation ID. If only a floating alias exists, create a pinned executor with `POST /v1/me/executors` and `{"kind":"local_connector","config":{"installation_id":"installation-id"}}`.
2. Replace the membership with `POST /v1/me/agent-pools/build`. Use real executor_type values for the example IDs. The pool accepts at most 32 distinct installations of one source. Per-member concurrency defaults to one.

```json
{"members":[{"executor_id":"dsh-a","max_active":2},{"executor_id":"dsh-b","max_active":1}]}
```

3. Submit `POST /v1/me/runs` with either an agent_pool_id or an executor_id. Preserve the chain and client request IDs on replay.

```json
{"app_id":"review","chain_id":"change-42","client_request_id":"check-1","agent_pool_id":"build","mode":"interactive","task":"Review the changes"}
```

4. Inspect load, availability and retry time with `GET /v1/me/agent-pools/build`. Save the full membership with `draining: true` on a member to stop new assignments. Empty membership pauses the pool. Existing chains retain ownership.

## Failure protocol

Core filters by installation, source, mode and tool support. The least utilized member wins, counting active runs and pending starts relative to max_active. Ties use the quota and rotation rules above. Application run requests return 409 when no member is available. A failed attempt never causes automatic resubmission to a different account.

Executors may throw an `AgentStartError` with a structured `agent_start_failure` signal. Explicit legacy codes are also recognized. No classification depends on task output or exception text.

- credentials or configuration isolates one installation across its organization's pools. After repair, manual recovery is available through `POST /v1/me/agent-pools/build/members/{executor_id}/reset`.
- throttled immediately backs off and respects retry_after_ms. Two consecutive transient failures trigger jittered exponential backoff capped locally at five minutes. Admit a single recovery start after cooldown.
- Task failures, cancellation and unknown errors do not establish an account fault. Uncertain delivery stays with the original recovery path.

Configuration persists per organization. Failure counts, cooldown deadlines and isolation reasons restore on demand per organization and installation. The work reservation transaction checks the pool configuration snapshot and active work per installation. Processes sharing a database cannot reserve past the selected pool member limit. Committed but unconfirmed starts retain capacity after a process exits and use the existing run recovery path. Schedulers refresh persisted health on demand. Reservation rejects a stale health snapshot and admits at most one pending recovery trial per installation. Committed but uncertain work remains with the existing recovery flow. Health writes use atomic comparison. Concurrent faults are conservatively merged; distinct start failures are counted separately and use the same backoff threshold. A stale recovery or manual reset stops on conflict and requires refresh. Health write failures are logged without replaying work.

After a health write fails, the member is unavailable to that process. Later dispatch attempts conservatively reconcile the local state with storage before reassessing it; preview does not write. Uncommitted health exists only in that process and is lost on exit or invisible to other processes. Work and external side effects still follow the existing recovery flow.

If an account observation cannot be written, its member remains fenced while other healthy, eligible members can still be selected. Work reservation continues to check the selected installation's health snapshot and concurrency limit.

If one member's health record is unreadable or invalid, preview and dispatch treat that member as unavailable and retry the read on subsequent requests. Other members remain eligible. Invalid records are not automatically overwritten: an explicit reset compares the original record atomically and refuses to discard uncommitted local health.

A late success from an earlier start cannot replace an uncommitted local isolation. Manual reset waits for pending health writes and reconciles failed writes before clearing health. If storage is still unavailable, reset fails and retains the local isolation.

Pooled start handshakes are serialized per installation: any reserved but unconfirmed or uncertain start blocks another pooled start on that installation, even if another process resets health. Once a start is confirmed, active work continues up to the configured concurrency limit. Known session identities and request IDs follow the existing work checkpoint flow; the start gate remains closed until the executor returns and its start feedback has been processed. A crash does not replay work. If saving failure feedback fails, even a definite executor refusal remains unconfirmed for user review. Preview marks the member busy and lists blocking runs. Ordinary message apps are unaffected.

When a user cancels during startup, the original run may still have a remote effect. A dismissed pooled run remains fenced while it is starting or awaiting cancellation confirmation. A late remote identity follows the existing cancellation flow; the fence clears only after the run is confirmed finished. An unbound abandoned start must first move to review and then be explicitly closed after user verification.

Inspect the original run and work item from the pool. Only an uncertain start with no saved remote execution or session identity can be explicitly closed after the user verifies it did not start and the account is ready for new work. `POST /v1/me/agent-pools/{pool}/members/{executor}/starts/{run}/resolve` requires `expected_run_version`, `confirmed_not_started: true` and `confirmed_account_ready: true`. The operation atomically checks the version and binding and never replays work. This endpoint cannot close a bound, pending or changed run.

If the first transient failure's write outcome is unknown and storage already contains a failure count, that count may represent the same write or another process's failure. Reconciliation retains the count and adds a short cooldown before a recovery trial instead of guessing an extra failure.

An abandoned observation guard can be recovered in the pool only after the user stops every previous Core process that could still own it and verifies the account is ready. `POST /v1/me/agent-pools/{pool}/members/{executor}/observation/resolve` requires `expected_guard`, `confirmed_observers_stopped: true` and `confirmed_account_ready: true`. The current process rejects recovery while it has a related observation or start; atomic comparison rejects a concurrently changed record. **The system cannot automatically prove that a process on another machine has exited**; a timeout is not proof.

After confirming all previous owners have stopped, an abandoned pending run can be moved to review with `POST /v1/me/agent-pools/{pool}/members/{executor}/starts/{run}/recover`, using `expected_run_version` and `confirmed_owners_stopped: true`. The fence stays in place and no task is replayed. A bound run is observed through its original installation; an unbound run still requires separate verification before closure. The operation rejects local active leases and stale versions. A dismissed run can also move to review; a bound run continues through the existing cancellation flow. Recovery observation and cancellation stop if the executor is remounted to another installation.

## Remaining work

- Verify independent real Agent accounts end to end, including authentication, quota, throttling, recovery and multi-turn binding. Real Feishu and DingTalk accounts are also needed to verify ordinary-app message routing and history isolation; current integration uses controlled services or CLI fixtures.
- Improve cross-host owner liveness proof. Recovery of abandoned observations or pending starts currently requires a user's confirmation that previous owners stopped; timeouts are not treated as proof. Cancellation of runs with a remote identity remains in the existing recovery flow.
- Improve the original-task recovery experience for uncertain runs with a remote identity. The pool currently only permits explicit closure of unbound attempts after the user verifies they did not start remotely.
- Represent account health separately from evidence that a start was definitely rejected without external side effects, and have connectors supply that evidence only when guaranteed. A DSH 429 during a trial can currently leave the start uncertain; the original run must be checked and resolved even after cooldown, rather than assuming that a 429 makes retry safe.
- Design and implement user-confirmed conversation migration. Today a multi-turn chain remains bound to its original account; switching requires a new chain and caller-supplied portable context.
- If strict quota or budget allocation is required, design cross-process reservation, settlement and data freshness separately. Agent pools use connector observations and start feedback; the API quota path remains a read-only preview.
- Complete checks, merge and release verification for the Core and assistant PRs. Source selection currently requires exactly one configured pool per source; no default policy exists for multiple pools.

Design references include [Envoy outlier detection](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/outlier), [HAProxy health thresholds](https://www.haproxy.com/documentation/haproxy-configuration-tutorials/reliability/health-checks/) and [scrapy-rotating-proxies backoff](https://github.com/TeamHG-Memex/scrapy-rotating-proxies).
