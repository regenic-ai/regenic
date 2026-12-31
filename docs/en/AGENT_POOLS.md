# Agent executor pools

New application runs and automation rules can opt in. Chat messages, forwards and write-back retain their original installation. Agents keep their concrete executor for continuation, approval, cancellation and replay. Singletons and ordinary connectors never join a pool implicitly. Inference budgets and billing have no role in message delivery.

## Desktop and automation

1. Open Apps → Mine → Agent pools. Pin an Agent to an installation, choose members from one source, set concurrency and save. `GET /v1/me/agent-pools` lists pools and candidates.
2. Select the pool in the automation rule's executor picker. Rules store the logical target returned by Core, such as `agent-pool:build`. First dispatch records the concrete executor and installation. When full, paused or isolated, automatic dispatch waits for the next cycle without falling back to a default executor.
3. Drain a member before maintenance. Existing runs continue. Refresh to inspect load and failures. Reset health after repairing credentials. A retry needs its original member, even if the rule changes pools.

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

Core filters by installation, source, mode and tool support. The least utilized member wins, counting active runs and pending starts relative to max_active. Ties rotate by least recent assignment. Application run requests return 409 when no member is available. A failed attempt never causes automatic resubmission to a different account.

Executors may throw an `AgentStartError` with a structured `agent_start_failure` signal. Explicit legacy codes are also recognized. No classification depends on task output or exception text.

- credentials or configuration isolates one installation across its organization's pools. After repair, use `POST /v1/me/agent-pools/build/members/{executor_id}/reset`.
- throttled immediately backs off and respects retry_after_ms. Two consecutive transient failures trigger jittered exponential backoff capped locally at five minutes. Admit a single recovery start after cooldown.
- Task failures, cancellation and unknown errors do not establish an account fault. Uncertain delivery stays with the original recovery path.

Configuration persists per organization. Failure counts, cooldown deadlines and isolation reasons restore on demand per organization and installation. Active load comes from work records. Pending starts and recovery locks are process-local. Limits do not enforce distributed concurrency. Health write failures are logged without replaying work.

Design references include [Envoy outlier detection](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/outlier), [HAProxy health thresholds](https://www.haproxy.com/documentation/haproxy-configuration-tutorials/reliability/health-checks/) and [scrapy-rotating-proxies backoff](https://github.com/TeamHG-Memex/scrapy-rotating-proxies).
