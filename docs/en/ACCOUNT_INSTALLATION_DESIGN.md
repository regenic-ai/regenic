# App installations and identity

P2 is in progress. Connection settings show identity scope and optional sign-in observations. Installations of one plugin never form an implicit pool. The settings page cannot switch accounts for messages, inference or tasks.

## Independent decisions

| Question | Owner | Example |
| --- | --- | --- |
| How many installations? | Apps declare connection needs. Connector `singleton` limits installation count per organization. | A dashboard may need no connection. An assistant can use existing executors. A disabled singleton still occupies its slot. |
| Which identity acts? | The connector resolves the installation's `credentials_ref`. | Two Feishu connections can read different groups as the same user. |
| Which resources are interchangeable? | An executor or model provider explicitly supplies an authorized compatible pool. | A new stateless inference request may have alternatives. A reply keeps its original identity. |

Keep configuration, sync scope, cursors and lifecycle on the installation. Its ID cannot establish provider identity or billing scope. Rotating credentials adds no capacity. Authorize tool identity separately from inference resources.

## Connections and observations

Optional `installCatalog().identity.mode` values are `none`, `shared` and `isolated`. Missing or invalid declarations preserve legacy behavior. CLI, OAuth, storage and profile resolution stay in the connector. Declare isolation only after verification across the entire lifecycle.

Only enabled connections with an `observeConnection` implementation are queried. The API checks organization and installation lifecycle and exposes only approved status and optional usage fields. Failures yield unknown. Sign-in grants no operation permission and observations create no scheduling candidates. A compatibility migration retries retired preview credentials at startup and before uninstall. It records completion only after both secrets have been removed.

## Collaboration connectors

Feishu and DingTalk remain `shared`. Their CLI clients accept an explicit per-command profile internally. Installation settings do not expose it yet. Feishu scopes attention and receipts by installation and partitions directory caches by connection and available principal. DingTalk separates peer routing and self lookup by organization and installation, with separate catalog clients.

Requirements before enabling independent accounts follow.

1. Bind an explicitly verified tenant and principal through discovery, sync, media, send and retries. Pause on revocation, drift or throttling. Never substitute the default login.
2. Threads currently use source and native conversation IDs. Isolate colliding conversations, event deduplication, attachments, access scopes and cursors consistently. Preserve native IDs for provider requests. Require explicit attribution before migrating historical data.
3. Verify two live identities across shared and distinct tenants, colliding conversation IDs, restart, revocation, concurrent sends and retries. Mocked commands cover only client behavior.

## Scheduling

`InstallationQuotaBook` continues to control connector traffic. Provider observations, shared capacity accounting and user budgets have separate meanings. P1 accepts authorized and interchangeable resources only. A later P2 resource-side preview should compare explicit pools with existing bindings. Reservation, settlement and dispatch follow in later phases.
