/**
 * Unstable domain placeholders for the Phase 0 spike.
 * Do not treat shapes as Accepted until the owning RFC is Accepted.
 */

export * from "./copy";
export * from "./ingestion";
export * from "./actor";
export * from "./content-parts";
export * from "./content-resolution";
export * from "./channel-driver";
export * from "./message-route";
export * from "./copy-catalog";
export * from "./connector-host";
export * from "./readiness-gap";
export {
  livePushIntervalMs,
  nudgeConnectorLivePush,
  startConnectorLivePush,
  stopAllConnectorLivePushes,
  stopConnectorLivePush,
} from "@regenic/connector-contract";
export * from "./credentials";
export * from "./keychain";
export * from "./local-probe";
export * from "./memory-egress-queue";
export * from "./message-contract";
export * from "./agent-prompt";
export * from "./forward-packet";
export * from "./content-compact";
export * from "./event-pages";
export * from "./thread-surface";
export * from "./inbox-query";
export * from "./conversation-directory";
export * from "./list-surface";
export * from "./ingestion-schema";
export * from "./canonicalization";
export * from "./arrangement";
export * from "./arrangement-service";
export * from "./personal-dispatch-policy";
export * from "./ingestion-service";
export * from "./connector-runner";
export * from "./connector-invoker";
export * from "./deadline";
export * from "./source-mode";
export * from "./quota";
export * from "./account-routing";
export * from "./account-capacity";
export * from "./push-ingest";
export * from "./push-reconcile";
export * from "./push-watermark";
export * from "./sync-contracts";
export * from "./sync-work";
export * from "./sync-work-planner";
export * from "./sync-claim-limit";
export * from "./sync-budget";
export * from "./catalog-field-when";
export * from "./sync-catalog";
export * from "./sync-lifecycle";
export * from "./sync-gate";
export * from "./sync-plane";
export * from "./sync-ring";
export * from "./sync-orchestrator";
export * from "./sync-outcome";
export * from "./sync-phase";
export * from "./sync-scheduler";
export * from "./sync-idle";
export * from "./sync-mode";
export * from "./sync-history";
export * from "./sync-cursor-commit";
export * from "./sync-steady-capacity";
export * from "./sync-engine";
export * from "./sync-progress";
export * from "./sync-progress-snapshot";
export * from "./latency-histogram";
export * from "./sync-observability";
export * from "./sync-readiness";
export * from "./kernel-pressure";
export * from "./kernel-reachability";
export * from "./personal-read-tier";
export * from "./inbox-summary-snapshot";
export * from "./connector-registry";
export * from "./egress";
export * from "./connector-conformance";
export * from "./context-consumer";
export * from "./context-budget";
export * from "./proposal";
export * from "./decision";
export * from "./review";
export * from "./handoff";
export * from "./standard";
export * from "./standard-gap";
export * from "./agent-run";
export * from "./standard-drift";
export * from "./standard-usage";
export * from "./standard-health";
export * from "./context-candidate";
export * from "./context-request";
export * from "./context-artifact";
export * from "./context-artifact-summary";
export * from "./context-artifact-lifecycle";
export * from "./context-snapshot";
export * from "./context-bundle";
export * from "./context-canonical";
export * from "./context-diff";
export * from "./context-compatibility";
export * from "./context-lexical";
export * from "./context-selection";
export * from "./search-answer";
export * from "./run-answer";
export * from "./run-input";
export * from "./run-item";
export * from "./search-observation";
export * from "./search-head-filter";
export * from "./search-order";
export * from "./aggregate-spec";
export * from "./embedding-provider";
export * from "./context-vector-index";
export * from "./context-projection-outbox";
export * from "./context-projection-scope";
export * from "./context-schema";
export * from "./context-port";
export * from "./thread-window";
export * from "./context-registry";
export * from "./memory-context-artifact-store";
export * from "./context-plugin";
export * from "./model-provider";
export * from "./generic-import";
export * from "./memory-ingestion-stores";
export * from "./memory-connector-runtime-store";
export * from "./plugin-services";
export * from "./plugin";
export * from "./local-network";
export * from "./record-class";
export * from "./thread-facet";
export * from "./unit-kind";
export * from "./conversation-attribute-filter";
export * from "./work";
export * from "./flow";
export * from "./recipe-match";
export * from "./recipe-audience";
export * from "./specification";
export * from "./recipe-trigger";
export * from "./job-control";
export * from "./attention";
export * from "./personal-events";
export * from "./executor-copy";
export * from "./executor";
export * from "./executor-installation";
export * from "./session-executor";
export * from "./local-connector-executor";
export * from "./http-executor";
export * from "./work-delivery";
export * from "./work-policy";
export * from "./work-progress";
export * from "./work-transition";
export * from "./memory-work-store";

/** @unstable RFC 0001 */
export type StandardLayer = "stable_core" | "adjacent" | "frontier";

/** @unstable RFC 0001 */
export type StandardVersionStatus =
  | "draft"
  | "trial"
  | "active"
  | "deprecated";

/** @unstable RFC 0001 — identity only; full model waits SoftGate */
export interface StandardPlaceholder {
  id: string;
  slug: string;
  title: string;
  layer: StandardLayer;
  current_version_id: string | null;
}
export * from "./context-search";
export * from "./search-app-scope";
export * from "./inference-preview";
export * from "./agent-pool";
