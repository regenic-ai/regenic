import {
  AuthorityConflictError,
  type SyncMetricPoint,
} from "@regenic/domain";

export const AUTHORITY_READ_METHODS = [
  "findBlob",
  "findBlobs",
  "inspectBlobInventory",
  "listBlobInventoryPage",
  "findBySourceIdentity",
  "getOutboundAttempt",
  "getEvent",
  "listEvents",
  "openContextRead",
  "openContextReadEpoch",
  "openContextMutationStamp",
  "readCurrentHeadsByIds",
  "readEventsByIds",
  "openContextReadForThread",
  "openThreadRevisionEpoch",
  "readThreadWindow",
  "openContextEventPage",
  "openContextLifecycleHeadPage",
  "getArtifact",
  "getArtifactState",
  "listArtifacts",
  "listArtifactIndexes",
  "getSnapshot",
  "listSnapshotIndex",
  "getBundle",
  "getCheckpoint",
  "listContextProjectionJobs",
  "getProposal",
  "listProposals",
  "getDecision",
  "listDecisions",
  "getReview",
  "listReviews",
  "getHandoff",
  "listHandoffs",
  "getStandard",
  "getStandardBySlug",
  "listStandards",
  "getStandardVersion",
  "listStandardVersions",
  "getStandardGap",
  "listStandardGaps",
  "getAgentRun",
  "listAgentRuns",
  "listStandardUsage",
  "countStandardUsage",
  "getDisposition",
  "listInbox",
  "listInboxSweep",
  "countInboxSweep",
  "listInboxSweepIds",
  "searchConversationDirectory",
  "getConversationAttributes",
  "readConversationAttributeDetail",
  "listPendingConversationAttributeChanges",
  "summarizeInbox",
  "listConversationPrefs",
  "getConversationPref",
  "findInstallation",
  "listInstallations",
  "listAttempts",
  "latestAttempt",
  "latestSyncTouchAt",
  "listQuarantines",
  "getCursor",
  "listCursors",
  "getSyncRun",
  "listSyncRuns",
  "getSyncCatalog",
  "getSyncCatalogHead",
  "listSyncStates",
  "listSyncPhaseHeads",
  "getSyncState",
  "hasUnassignedSyncWork",
  "listUnassignedSyncWorkIdentities",
  "listSyncWorkGaps",
  "listPushWatermarks",
  "summarizePushWatermarks",
  "summarizeStore",
  "listRecipes",
  "listRecipeStops",
  "getRecipe",
  "listWorkItems",
  "listWorkItemsByThreads",
  "getWorkItem",
  "getWorkItemByThread",
  "getWorkItemByUnitKey",
  "listWorkRuns",
  "listWorkRunsByIds",
  "listDismissedActiveWorkRuns",
  "listScheduleDeliveryLog",
  "listScheduleDeliveryFacts",
  "getScheduleToolOperation",
  "listScheduleToolOperations",
  "getScheduleToolProposal",
  "getScheduleToolVersion",
  "listLatestRecipeRuns",
  "listRecipeRuns",
  "getWorkRun",
  "getWorkRunStartReplay",
  "getActiveWorkRun",
  "listHiddenExecutorThreadIds",
  "listBoundPromptThreads",
  "getSearchAnswer",
  "getRunAnswer",
  "getRunInput",
  "listRunItems",
  "listLatestSourceItems",
  "getAggregateFactCache",
  "listWorkDeliveries",
  "listWorkDeliveriesForRuns",
  "listWorkDeliveriesForItems",
  "listDueWorkDeliveries",
  "getWorkDelivery",
  "getWorkDeliveryByItem",
  "listCancellationJobs",
  "listUiPrefKeys",
  "getUiPref",
  "listExecutorInstallations",
  "getExecutorInstallation",
] as const;

export type AuthorityReadMethod = (typeof AUTHORITY_READ_METHODS)[number];

export const AUTHORITY_READ_METHOD_SET = new Set<string>(AUTHORITY_READ_METHODS);

export const AUTHORITY_WRITE_METHODS = [
  "transitionWorkDelivery",
  "append",
  "backfillEventAttachmentReferences",
  "backfillArtifactEvidenceReferences",
  "appendRevision",
  "reserveBlobWrites",
  "releaseBlobReservations",
  "markTombstone",
  "commitIngest",
  "commitConversationIntake",
  "repointContentHash",
  "vacuumStore",
  "putDispositionIfAbsent",
  "transitionDisposition",
  "bindSourceIdentityAliases",
  "putOutboundAttempt",
  "claimOutboundAttempt",
  "putArtifact",
  "decideArtifact",
  "supersedeArtifact",
  "putSnapshot",
  "putSnapshotIndex",
  "putBundle",
  "putCheckpoint",
  "claimContextProjectionJobs",
  "completeContextProjectionJob",
  "renewContextProjectionJob",
  "failContextProjectionJob",
  "putProposal",
  "transitionProposal",
  "commitProposalDecision",
  "putReview",
  "putHandoff",
  "transitionHandoff",
  "commitProposalStandardVersion",
  "transitionStandardVersion",
  "putStandardGap",
  "convertStandardGap",
  "dismissStandardGap",
  "putAgentRun",
  "startAgentRun",
  "settleAgentRun",
  "handoffAgentRun",
  "cancelAgentRun",
  "projectStandardUsage",
  "rememberConversationNames",
  "markConversationAttributeChangeConsumed",
  "claimAttributeTrigger",
  "replaceConversationFieldCatalog",
  "putConversationPref",
  "setConversationVisibility",
  "setConversationPolicyHidden",
  "setConversationPolicyVisibility",
  "beginOperationalClear",
  "endOperationalClear",
  "clearOperationalData",
  "putRecipe",
  "putRecipeIfUnchanged",
  "putRecipeReportTarget",
  "advanceRecipePullSchedule",
  "deleteRecipe",
  "clearUnstartedRecipeWork",
  "stopRecipeThread",
  "resumeRecipeThread",
  "claimCancellationJobs",
  "renewCancellationJob",
  "settleCancellationJob",
  "commitCancellationJobObservation",
  "retryCancellationJob",
  "claimWorkRunStart",
  "checkpointWorkRunStart",
  "checkpointWorkRunPrompt",
  "recordWorkRunStartFailure",
  "dismissWorkItem",
  "acknowledgeWorkResult",
  "createWorkItem",
  "observeWorkItem",
  "abortWorkItemCreation",
  "commitWorkObservation",
  "closeOrphanActiveWork",
  "putSearchAnswer",
  "claimRunAnswer",
  "settleRunAnswer",
  "claimRunInput",
  "settleRunInput",
  "appendRunItems",
  "appendScheduleDeliveryLog",
  "putScheduleToolOperation",
  "putScheduleToolProposal",
  "claimScheduleToolProposal",
  "putScheduleToolVersion",
  "claimScheduleToolVersion",
  "putAggregateFactCache",
  "deleteSearchAnswer",
  "putUiPref",
  "compareAndSetUiPref",
  "putExecutorInstallation",
  "deleteExecutorInstallation",
  "assignInstallationPlugin",
  "createInstallation",
  "setInstallationStatus",
  "updateInstallationConfig",
  "deleteInstallation",
  "acquireLease",
  "renewLease",
  "releaseLease",
  "resetCursor",
  "beginAttempt",
  "commitSyncPage",
  "commitSyncPages",
  "settleAttempt",
  "createSyncRun",
  "commandSyncRun",
  "deleteSyncRun",
  "enqueueSyncWork",
  "enqueueSyncWorkMany",
  "claimSyncWork",
  "renewSyncWork",
  "settleSyncWork",
  "releaseSyncStream",
  "wakeUnassignedSyncWork",
  "releaseFinishedExecutorPolls",
  "applySyncCatalogPage",
  "noteSyncCatalogStream",
  "putSyncState",
  "recordPushWatermark",
  "pruneIngestAttempts",
  "checkpointWal",
] as const;

export type AuthorityWriteMethod = (typeof AUTHORITY_WRITE_METHODS)[number];

export const AUTHORITY_WRITE_METHOD_SET = new Set<string>(AUTHORITY_WRITE_METHODS);

export interface SqliteWriteRequest {
  id: number;
  method: string;
  args: unknown[];
}

export interface SqliteWriteResponse {
  id: number;
  ok: boolean;
  result?: unknown;
  error?: SerializedStoreError;
  /** Time the worker spent inside the call, after it dequeued the message. */
  exec_ms?: number;
  /** Metric samples recorded on the worker during this call. */
  metrics?: SyncMetricPoint[];
}

export interface SerializedStoreError {
  name: string;
  message: string;
  stack?: string;
}

export function serializeStoreError(error: unknown): SerializedStoreError {
  if (error instanceof AuthorityConflictError) {
    return { name: "AuthorityConflictError", message: error.message };
  }
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      stack: error.stack,
    };
  }
  return { name: "Error", message: String(error) };
}

export function reviveStoreError(error: SerializedStoreError): Error {
  if (error.name === "AuthorityConflictError") {
    return new AuthorityConflictError();
  }
  const revived = new Error(error.message);
  revived.name = error.name;
  if (error.stack) {
    revived.stack = error.stack;
  }
  return revived;
}

export function isAuthorityWriteMethod(
  method: string,
): method is AuthorityWriteMethod {
  return AUTHORITY_WRITE_METHOD_SET.has(method);
}

export function isAuthorityReadMethod(
  method: string,
): method is AuthorityReadMethod {
  return AUTHORITY_READ_METHOD_SET.has(method);
}
