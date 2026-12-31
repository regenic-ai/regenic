# P3 shared quota reservations and settlement

`QuotaLedger` is an optional storage port. Message routing, conversation ownership, connector throttling and P2 preview remain independent. No dispatch or paid execution is enabled. SQLite, split SQLite and PostgreSQL share the same transitions.

1. A trusted caller checks authorization, capability and payment policy. Submit all constraints in one `reserve` command via `applyQuota`, keyed by organization and operation ID. Use one positive integer demand per canonical provider, billing scope, metric and applicable model. Aliases sharing a budget must share a bucket key. Keep credentials out of keys.
2. Supply a fixed total allocation for the ledger as `limit` and a canonical UTC epoch millisecond `window_end`. A decreasing provider balance cannot serve as a fresh allocation. Changing an active window or its limit conflicts. P1 capacity projection checks all buckets together. A blocked operation consumes nothing and retains its decision on retry.
3. Cancel only before dispatch. Persist `dispatch` before the external call. Only a dispatch returning `changed: true` allows the caller to start work. After an uncertain outcome, inspect `getQuotaOperation` and reconcile with the provider. Never automatically retry or cancel dispatched work.
4. Settle every original bucket with nonnegative integer usage, including overruns. Identical settlement retries are harmless and conflicting usage fails. Expired reservations cannot dispatch. Pending operations survive rollover and late settlement belongs to the original window.

With a shared allocation of 100 credits, an Agent holding 70 blocks an API request for 40. Once dispatched and settled at 55, a new operation may reserve 45. A repeated reservation returns its current state without allocating again.

This stage covers fixed windows. Provider snapshot reconciliation, rolling limits, lease renewal and dispatch integration remain separate work.
