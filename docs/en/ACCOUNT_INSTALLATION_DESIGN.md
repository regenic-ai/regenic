# App installations and identity

P2 is in progress. Connection settings show identity scope and optional sign-in observations. Installations of one plugin never form an implicit pool. The settings page cannot switch accounts for messages, inference or tasks.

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

`InstallationQuotaBook` continues to control connector traffic. Provider observations, shared capacity accounting and user budgets have separate meanings. P1 accepts authorized and interchangeable resources only. A later P2 resource-side preview should compare explicit pools with existing bindings. Reservation, settlement and dispatch follow in later phases.
