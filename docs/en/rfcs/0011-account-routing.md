# RFC 0011 — Account selection and shared quotas

Draft · [简体中文](../../zh/rfcs/0011-account-routing.md)

An app can show several authorized connections under one package. A new Agent task or stateless API request can opt into a pool. Existing installations keep their current routing until explicitly enrolled.

## Boundaries

| Owner | Contract |
| --- | --- |
| App and connector registry | Group connections for display. Keep each ConnectorInstallation, credentials_ref, sync cursor and ACL independent. A credential rotation does not create capacity. |
| Authorization adapter | Resolve the caller, organization, capability, data scope and provider rules before forming candidates. Keep tool identity fixed. When identity and compute cannot be separated, require an exact binding. |
| Routing policy | Pure function over authorized account IDs, priority, billing class, pin and availability. Return a decision and reason. No credentials, drivers, clocks or storage. |
| Quota adapter and ledger | Normalize observations, derive availability and atomically reserve all required buckets. Keep InstallationQuotaBook responsible for connector traffic. |
| Execution adapter | Revalidate the chosen binding and resolve secrets at dispatch. Use the existing executor installation_id for local Agents. Wrap ModelProvider for API calls. |

Pool membership grants no access. Use organization-scoped, opaque binding IDs. A provider session, explicit selection or existing executor pin is mandatory. Conflicting pins stop before selection. A disabled, missing or exhausted pin blocks the operation. Never move a conversation to a different identity on retry.

## Selection

1. Restrict candidates to the authorized pool and compatible model, tools and data boundary. Exclude disabled, expired and cooling connections. A paid API requires explicit consent and a configured spending limit.
2. For a new unpinned operation prefer known available capacity, then included usage, then lower numeric priority and stable ID. Unknown capacity requires explicit policy. Unknown hard budget always blocks. A pin overrides ranking only.
3. Reserve before dispatch. On contention refresh the snapshot and reselect only for unbound work before dispatch. Persist the task binding with its reservation. A stateless retry needs an idempotent operation and a known outcome. Pause ambiguous writes for reconciliation.
4. Record the reason, binding ID, policy version and usage without secrets or prompts. Show the selected account, reset time, estimated values and blocked reason in the app. Default paid fallback to off.

## Accounting

A bucket key contains tenant, provider, billing scope and ID, metric, model if scoped, and window instance. Resolve aliases to one canonical bucket. Apply every relevant limit. Keep request counts, tokens, credits, concurrent slots and integer currency units separate.

Two keys share a project with 100 credits remaining. An Agent reserves 70. A second task asking for 40 through either key waits. If actual usage is 55, settlement releases 15 and leaves 45. An API request must also fit RPM, TPM and budget. A time reset does not erase outstanding obligations.

Use one transaction for all buckets, with a unique organization and operation ID. Identical retries return the prior result. Reject changed payloads under the same ID. Settle actual usage once, record overruns and release unused holds. Renew leases for long tasks. Release confirmed cancellations before dispatch. Reconcile uncertain outcomes with the provider before releasing funds. Store observation time and source, reconcile deltas against a watermark to avoid double charging. Treat stale estimates as unknown.

## Rollout and acceptance

| Step | Deliverable and gate |
| --- | --- |
| 1 | Test a deterministic policy and quota projection independently. Cover pins, isolation, shared capacity, unknowns and paid consent. No runtime change. |
| 2 | Add a read-only preview using authorized installation metadata. Compare with existing routing. Verify no secrets in responses and no change to single-account execution. |
| 3 | Add durable reservations and settlement. Race two workers on the same bucket, replay settlement, crash after dispatch and test window rollover. |
| 4 | Enable opt-in Agent binding, then stateless API routing. Test revocation and session continuity. Expose manual selection, usage and budget controls before expanding rollout. |

Disable new pool admissions to roll back. Preserve existing pins and settle outstanding holds. Cross-provider migration and automatic replay of side effects are out of scope.
