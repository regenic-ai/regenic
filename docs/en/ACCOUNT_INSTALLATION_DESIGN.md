# App installations and accounts

Status: P2 in progress. Drivers can declare account support and identity scope. Existing Feishu and DingTalk drivers use a shared CLI identity and do not yet bind independent principals per installation.

## Current behavior

| Component | Current evidence | Implication |
| --- | --- | --- |
| Feishu connector | Its installation uses `keychain:lark-cli` and its user-token reader uses the lark-cli configuration and keychain. Multiple installation rows can select different chat scopes. | A row is not proof of an independent user. The connector must explicitly establish which login each row uses before claiming multiple accounts. |
| DingTalk connector | Its installation uses `keychain:dingtalk-chat`, and its DWS client is created from process configuration. Multiple rows can select conversations. | The current design does not establish independent credentials per row. Verify DWS identity isolation before enabling an account switch. |
| Dashboards | The app catalog declares `connection_mode: none`; it displays data already in Regenic. | Its app installation does not need an external account. Data access follows the workspace and existing permissions. |
| Assistant | A local assistant can use other configured resources. | App cardinality and the accounts of services it uses are separate. Whether a particular assistant is a singleton is determined by its own app declaration. |

Feishu and DingTalk support different user and application credential scopes. An adapter must identify the principal and tenant actually used for each operation. See [Feishu access tokens](https://open.feishu.cn/document/server-docs/api-call-guide/calling-process/get-access-token?lang=zh-CN) and [DingTalk access tokens](https://dingtalk.apifox.cn/doc-392472).

The existing Feishu and DingTalk streams derive thread IDs from the provider source and chat or conversation ID, without a principal namespace. Poll records likewise use native chat or conversation IDs in their scopes. Profile selection alone would therefore leave existing persisted data and routing ambiguous across identities. A migration must define how legacy threads remain accessible, how scoped IDs map back to provider IDs, and how outgoing actions retain the bound principal.

## Model

- An app package describes an installable capability. A package can have no connection, one connection, or several connector types.
- An installation identifies a configured connector binding and its lifecycle, sync scope and cursors. `singleton` limits installation count per connector type and organization. It does not describe account count.
- An account is an authenticated principal in a provider and tenant. Credentials are secret references attached to a binding. One principal can serve several installations, and a credential rotation does not create a new principal.
- Account support is a connector capability. Proposed values are `none`, `single`, `multiple`, and `unknown`. They describe independent principals available to that connector, not the number of rows. A separate identity scope indicates whether credentials are per installation, shared by the local CLI, or scoped to an organization. An unknown scope must not be displayed as independent accounts.
- The app surface declares whether it needs a connection. Apps with no connection do not show account-management or quota controls. An assistant may consume separately configured resources without exposing those resources as accounts of its own installation.

## Behavior

A multi-account connector lists independently authenticated bindings, their provider, tenant, principal label and status. Only safe, explicitly supplied display labels reach the UI. It must isolate credentials, data scopes, sync cursors and routing by identity. Credentials and external identifiers are not inferred from labels. Shared CLI logins are presented as shared connections until the connector supports independent identities. Existing rows are retained without guessing whether they represent distinct accounts.

Singleton connectors reject a second installation on the server. The desktop hides the add-connection action when a singleton already has an installation, including a disabled one. A connector can support multiple connections to one identity without supporting multiple accounts. Unsupported or unknown account switching is not exposed as a working capability.

Message ingestion and outbound actions keep the selected source identity and tenant. A failed or quota-limited account is not replaced with another account to read or send data. Any resource coordination for compute requires explicit authorization, operation compatibility and quota evidence. Limits shared by multiple credentials must be associated with the same provider-defined scope, and unknown limits remain unknown.

## Delivery

1. Preserve the current installation model and singleton enforcement. Use connection terminology where identity cardinality is unknown.
2. Propagate explicit account capability and identity scope from connector declarations to inventory, defaulting older drivers to unknown. Hide account preview for connectors declaring no accounts and honor singleton installation limits in the UI.
3. Update each connector only after verifying credential and tenant isolation, login lifecycle, data separation and tests. DWS 1.0.62 supports exact per-command profile selection, and lark-cli provides named profiles. Current Regenic connectors do not select a profile for every call. Propagate a stable provider profile per installation through discovery, authentication, sync, media, egress and retries. Namespace persisted identifiers or enforce equivalent ACL isolation before enabling multiple principals. Keep existing installations on their existing identity until explicitly bound. Do not mutate the CLI default profile as a routing mechanism. See [DWS profile documentation](https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli) and [lark-cli profile discussion](https://github.com/larksuite/cli/issues/29).
4. Integrate account-bound operation preview and shared quota observations. Test disabled and expired credentials, one identity with several connections, several identities in one tenant, cross-tenant isolation and write actions. Reservation and execution remain separately staged.
