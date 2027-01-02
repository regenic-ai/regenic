# App installations and identity

P2 is in progress. Connection settings show identity scope and optional sign-in observations. Installations of one plugin never form an implicit pool. A read-only preview compares alternatives for new inference. Existing messages and tasks retain their bindings.

[Agent executor pools](AGENT_POOLS.md) serve new app runs and automation rules that explicitly select a pool. Rules store the logical target and runs retain their concrete installation. Message ownership stays unchanged.

## Message flow and optional capabilities

```text
Message → installation → ingestion and deduplication → thread → reply, forward or write-back
                                                       ↳ rule → task → pinned executor
New inference scenario → explicit resources → Agent or model provider → P1 → recommendation
```

The `message-route` module narrows organization-scoped installations by any existing pin before asking the driver about ownership. An unavailable pin stops routing. Replies, retries and approvals do not consult inference permissions, prices or budgets. Messaging works without an executor.

A separate service composes preview sources. API-only previews skip installations and executors. Agent-only previews skip the model provider. The preview policy receives selected resources and has no message store access. Existing `/executors/inference-*` paths remain compatible. New resource adapters require no change to message drivers or P1.

### One group chat visible to two accounts

Independent Feishu and DingTalk connections scope local conversation and message IDs by installation. Identical native IDs deduplicate independently and retain separate histories and sync state. Shared legacy threads keep their original IDs. The current login cannot establish ownership of old messages.

- Creating a bound conversation requires an installation. Concurrent creates are keyed by organization, installation, source and request ID. Verify ownership before seeding the returned thread.
- Opening a thread, loading history or media and replying use the same owner lookup. Stop on ambiguous ownership or a disabled binding.
- Quotes stay in the current thread. An explicit forward uses the destination owner and must match any requested installation. Record the source trace only under a known source installation.
- After a confirmed rejection, retry with the installation stored in the original batch. Never automatically resend an uncertain delivery. Adapters check the installation and supplied conversation scope before using native IDs with the provider.

## Independent decisions

| Question | Owner | Example |
| --- | --- | --- |
| How many installations? | Apps declare connection needs. Connector `singleton` limits installation count per organization. | A dashboard may need no connection. An assistant can use existing executors. A disabled singleton still occupies its slot. |
| Which identity acts? | The connector resolves authorization from installation settings and credential references. | Two Feishu connections can read different groups as the same user. |
| Which resources are interchangeable? | An executor or model provider explicitly supplies an authorized compatible pool. | A new stateless inference request may have alternatives. A reply keeps its original identity. |

Keep configuration, sync scope, cursors and lifecycle on the installation. Its ID cannot establish provider identity or billing scope. Rotating credentials adds no capacity. Authorize tool identity separately from inference resources.

## Connections and observations

Optional `installCatalog().identity.mode` values are `none`, `shared` and `isolated`. Missing or invalid declarations preserve legacy behavior. CLI, OAuth, storage and profile resolution stay in the connector. Declare isolation only after verification across the entire lifecycle.

Only enabled connections with an `observeConnection` implementation are queried. The API checks organization and installation lifecycle and exposes only approved status and optional usage fields. Failures yield unknown. Sign-in grants no operation permission and observations create no scheduling candidates. A compatibility migration retries retired preview credentials at startup and before uninstall. It records completion only after both secrets have been removed.

## Session and executor affinity

The catalog describes capability. The per-installation `accountBinding` hook returns a comparison key or `null` for shared login. The host checks binding continuity before saving config and exposes `account_mode`. Creating a session on a bound account requires an explicit installation. Source-only creation can still use legacy shared connections. When a bound connection matches, routing requires a unique owner.

Executor stdin, approval, prompt and transcript ports retain the installation pin. Changing a pin involving a bound account requires a new executor. Disabling the pin cannot transfer subsequent actions to a sibling. Messaging connectors use the same ownership check without implementing execution or quota APIs.

Copilot accepts a `host/login` and a signed-in home directory. The SDK verifies the account at runtime. Session records retain a binding fingerprint. Local threads and events are installation-scoped while SDK calls retain native UUIDs. A blank account preserves shared login and historical IDs. An external login change can race the separate SDK check and operation.

## Feishu and DingTalk connections

Add a connection with a signed-in named Feishu profile or exact DingTalk `corpId:userId`. A blank field keeps the shared login. Changing the directory clears selected conversations and cached names. Changing a display filter preserves selections.

| Scenario | Behavior |
| --- | --- |
| Independent connection | Feishu checks brand, app ID and user Open ID. DingTalk checks corporation and user IDs. Configuration stores the selector and the credential reference includes a binding fingerprint. Tokens remain with the CLI. |
| Reconfiguration | Sync scope can change. A changed credential reference is rejected before stopping the installation or saving its settings. Add a new connection for another identity. |
| Discovery, sync, send, media and retries | Pin the profile on each business command and check it first. Missing or changed identity blocks the command without default fallback. The check and call are separate processes and cannot be atomic against concurrent external profile edits. |
| Legacy connections | Preserve old IDs, history, cursors and shared login behavior. Legacy and scoped routes cannot claim one another. The shared login still follows changes to the external default. |

Independent connections namespace persisted conversation targets, external IDs, actors and access scopes by installation. Provider calls use native targets. Stream keys, cursors and attachment jobs retain their existing installation partition. No schema migration or reassignment of historical messages is needed. Binding one principal twice creates two local histories. Existing workspace access control still applies.

Local verification combined simulated CLI responses with the real ingestion service and SQLite. Cases include colliding IDs, deduplication, restart, legacy routing and rejected sends after identity drift. Live cross-tenant, CLI compatibility and attachment transfer checks remain.

## Scheduling

`InstallationQuotaBook` controls connector traffic. `accountBinding` checks identity continuity. Sign-in and percentages from `observeConnection` are display data. Only opted-in executor drivers and model providers supply inference limits. Ordinary apps, unpinned executors and missing plugins are excluded.

### Apps → Mine → Quota preview

1. Choose up to eight interchangeable alternatives in priority order. Supply one model ID, total requests and estimated total tokens. An optional pin restricts probes and selection to one resource without fallback.
2. Copilot checks login and model policy. Divide remaining included premium requests by a positive model multiplier and round down. Never infer counts from percentages or include paid overage.
3. The existing loopback API adapter matches its configured model. A successful call within 60 seconds supplies access evidence. The adapter reads `x-ratelimit-remaining-requests` and `x-ratelimit-remaining-tokens` from that response. These are rate limits for the current window. They do not establish cash balance. Failures, overlapping calls and expiry invalidate samples. Treat API use as paid conservatively.
4. Copilot estimates premium interactions from requests and the model multiplier. Where available, the loopback adapter uses [LiteLLM key budget headers](https://docs.litellm.ai/docs/proxy/key_budgets) to subtract cumulative spend including the last call from the cap. It divides the latest successful response's `x-litellm-response-cost` by `usage.total_tokens` and multiplies by estimated tokens. This blended average varies with token mix, cache hits and tools.
5. Paid use requires explicit opt-in. Optional manual USD cents can fill missing estimates. Use the higher cost and lower budget, then subtract reservations. Unknown cost or budget blocks paid selection. Keep provider units separate. No payment is authorized.

Message routing retains thread ownership. Preview uses resource, model and consumption inputs only. It reads no message bodies and cannot change delivery, retries, sync cursors or approvals.

`GET /v1/me/executors/inference-options` lists current organization resources. `POST /v1/me/executors/inference-preview` accepts the scenario below and returns access, capacity, budget and a P1 decision. Use IDs returned by the first endpoint.

```json
{
  "ids": ["agent:example", "api"],
  "model": "example-model",
  "requests": 2,
  "tokens": 4000,
  "allow_unknown": false,
  "allow_paid": true,
  "cost": 8,
  "budget": 10,
  "reserved": 2
}
```

Optional `pin` must be in `ids`. Apply `projectAccountCapacity` per alternative without summing balances. Only verified candidates enter `selectAccount`. P1 prefers known capacity, then included usage, then selection order. Preview performs no inference, reservation, settlement or dispatch. Execution requires fresh verification.
