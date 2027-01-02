import {
  types,
  Pool,
} from "pg";
import {
  listPushWatermarks,
  recordPushWatermark,
  summarizePushWatermarks,
} from "./push-watermarks";
import type {
  ListPushWatermarksQuery,
  PushWatermark,
  PushWatermarkSummary,
  AuthorityStore,
  ConnectorRuntimeStore,
  WorkStore,
  ExecutorStore,
  ContextArtifactStore,
  ContextAuthorityReader,
  ContextProjectionOutboxStore,
  SourceIdentity,
  EventRecord,
  SourceIdentityAliasBind,
  OutboundAttemptRecord,
  OutboundAttemptPut,
  EventListQuery,
  ContextAuthorityRead,
  ContextAuthorityReadQuery,
  ContextEventPage,
  ContextEventPageQuery,
  ContextLifecycleHeadPage,
  ContextLifecycleHeadPageQuery,
  ThreadWindowRead,
  ThreadWindowRequest,
  BlobReservation,
  BlobInventoryRecord,
  BlobInventoryPage,
  BlobInventoryPageQuery,
  ReserveBlobWritesInput,
  ContextArtifact,
  ContextArtifactQuery,
  ContextArtifactEvidenceReferenceBackfill,
  ContextArtifactIndex,
  ContextArtifactState,
  ContextArtifactDecision,
  ContextArtifactSupersession,
  ContextSnapshot,
  ContextSnapshotIndexEntry,
  ContextSnapshotIndexQuery,
  ContextBundle,
  ContextBundleLookup,
  ContextProjectionCheckpoint,
  ClaimContextProjectionJobs,
  ContextProjectionJob,
  CompleteContextProjectionJob,
  RenewContextProjectionJob,
  FailContextProjectionJob,
  ProposalRecord,
  ProposalStatus,
  DecisionRecord,
  ReviewRecord,
  HandoffRecord,
  HandoffStatus,
  HandoffDirection,
  StandardRecord,
  StandardVersionRecord,
  StandardVersionTransition,
  StandardGapRecord,
  StandardGapStatus,
  AgentRunRecord,
  AgentRunStatus,
  AgentRunOutput,
  StandardUsageSourceKind,
  StandardUsageRecord,
  ArrangementDecision,
  InboxQuery,
  InboxItem,
  InboxSummary,
  ConversationPref,
  ConversationPrefPatch,
  ConversationVisibilityUpdate,
  ConversationVisibilityUpdateResult,
  ConversationPolicyFold,
  ConversationPolicyFoldResult,
  ConversationPolicyVisibility,
  StoreFootprint,
  StoreClearResult,
  Recipe,
  CancellationJob,
  ClaimCancellationJobs,
  CommitCancellationJobObservation,
  CommitCancellationJobObservationResult,
  RetryCancellationJob,
  RetryCancellationJobResult,
  RenewCancellationJob,
  SettleCancellationJob,
  WorkItem,
  RecipeRunHead,
  WorkRun,
  WorkRunStartClaim,
  WorkRunStartCommand,
  WorkRunStartReplay,
  WorkRunStartCheckpoint,
  WorkRunStartCheckpointResult,
  WorkRunPromptCheckpoint,
  WorkRunPromptCheckpointResult,
  WorkRunStartFailure,
  WorkRunStartFailureResult,
  WorkDismissal,
  WorkDismissalResult,
  WorkAcknowledgment,
  WorkAcknowledgmentResult,
  WorkItemCreation,
  WorkItemCreationResult,
  WorkItemObservation,
  WorkItemObservationResult,
  WorkItemCreationAbort,
  WorkItemCreationAbortResult,
  WorkDeliveryCommand,
  WorkDeliveryCommandResult,
  CommitWorkObservation,
  CommitWorkObservationResult,
  SearchAnswerRecord,
  ClaimRunAnswerInput,
  ClaimRunAnswerResult,
  RunAnswerRequest,
  SettleRunAnswerInput,
  ClaimRunInput,
  ClaimRunInputResult,
  RunInputRequest,
  SettleRunInput,
  PlannedRunItem,
  RunItem,
  RunItemKind,
  WorkDelivery,
  ExecutorInstallation,
  BlobRecord,
  EventAttachmentReferenceBackfill,
  NewEvent,
  NewOutboundAttempt,
  RepointContentInput,
  IngestCommitRequest,
  ConversationIntakeCommit,
  EventRevision,
  TombstoneEvent,
  AssignInstallationPlugin,
  NewConnectorInstallation,
  ConnectorInstallation,
  SetConnectorInstallationStatus,
  SetConnectorInstallationConfig,
  ConnectorLease,
  ReleaseConnectorLease,
  RenewConnectorLease,
  ResetConnectorCursor,
  ConnectorStreamCursor,
  NewIngestAttempt,
  IngestAttempt,
  CommitSyncPage,
  CommitSyncPageResult,
  SettleIngestAttempt,
  IngestQuarantine,
  NewSyncRun,
  SyncRun,
  ListSyncRunsQuery,
  CommandSyncRun,
  DeleteSyncRun,
  EnqueueSyncWork,
  SyncWorkRecord,
  ClaimSyncWork,
  RenewSyncWork,
  SettleSyncWork,
  ReleaseSyncStream,
  UnassignedSyncWorkQuery,
  SyncWorkIdentity,
  WakeUnassignedSyncWork,
  ReleaseFinishedExecutorPolls,
  SyncCatalogSnapshot,
  SyncCatalogView,
  SyncCatalogHead,
  ApplySyncCatalogPageInput,
  NoteSyncCatalogStreamInput,
  SyncPhaseHead,
  SyncStreamState,
  ListSyncWorkGapsOptions,
  SyncWorkGap,
} from "@regenic/domain";
import {
  migratePostgresAuthority,
} from "./migrate";
import type {
  PoolClient,
} from "pg";
import {
  validateStandardVersion,
  canonicalContextJson,
  validateStandard,
  validateProposal,
  validateStandardGapConversion,
  validateHandoff,
  handoffAgentRun as applyAgentRunHandoff,
  recordSyncDuration,
  processSyncMetrics,
  assertSyncPageAttemptBinding,
  assertDispositionRepairs,
  AuthorityConflictError,
  DispositionRepairConflictError,
  conversationId,
} from "@regenic/domain";
import {
  PgSql,
  asNumber,
  jsonb,
} from "./sql";
import {
  INGEST_ATTEMPT_KEEP_PER_INSTALLATION,
  INGEST_ATTEMPT_PRUNE_BATCH,
  INGEST_ATTEMPT_PRUNE_INSTALLATIONS,
  acquireLease,
  applySyncCatalogPage,
  beginAttempt,
  beginAttemptOn,
  claimSyncWork,
  commandSyncRun,
  assignInstallationPlugin,
  createInstallation,
  createSyncRun,
  deleteInstallation,
  deleteSyncRun,
  enqueueSyncWork,
  enqueueSyncWorkMany,
  findInstallation,
  getCursor,
  getSyncCatalog,
  getSyncCatalogHead,
  getSyncRun,
  getSyncState,
  hasUnassignedSyncWork,
  latestAttempt,
  latestSyncTouchAt,
  listAttempts,
  listCursors,
  listInstallations,
  listQuarantines,
  listSyncPhaseHeads,
  listSyncRuns,
  listSyncStates,
  listUnassignedSyncWorkIdentities,
  pruneIngestAttempts,
  noteSyncCatalogStream,
  putSyncState,
  renewLease,
  releaseLease,
  renewSyncWork,
  resetCursor,
  setInstallationStatus,
  settleAttempt,
  settleAttemptOn,
  settleSyncWork,
  releaseSyncStream,
  updateInstallationConfig,
  wakeUnassignedSyncWork,
  releaseFinishedExecutorPolls,
} from "./sync";
import {
  append,
  appendRevision,
  bindSourceIdentityAliases,
  claimOutboundAttempt,
  commitIngestOn,
  findBlob,
  findBlobs,
  inspectBlobInventory,
  listBlobInventoryPage,
  backfillEventAttachmentReferences,
  reserveBlobWrites,
  releaseBlobReservations,
  findBySourceIdentity,
  getEvent,
  getOutboundAttempt,
  listEvents,
  markTombstone,
  openContextRead,
  openContextReadForThread,
  openContextEventPage,
  openContextLifecycleHeadPage,
  readEventsByIds,
  putOutboundAttempt,
  repointContentHash,
} from "./events";
import { readThreadWindow } from "./thread-window";
import { openThreadRevisionEpoch } from "./thread-revision";
import { lockConversationThreads } from "./conversation-lock";
import {
  decideArtifact,
  getArtifact,
  getArtifactState,
  getBundle,
  getCheckpoint,
  getSnapshot,
  listSnapshotIndex,
  listArtifacts,
  backfillArtifactEvidenceReferences,
  listArtifactIndexes,
  parseContextJson,
  putArtifact,
  putBundle,
  putCheckpoint,
  putSnapshot,
  putSnapshotIndex,
  supersedeArtifact,
} from "./context-artifacts";
import {
  claimContextProjectionJobs,
  completeContextProjectionJob,
  failContextProjectionJob,
  listContextProjectionJobs,
  renewContextProjectionJob,
} from "./context-projection";
import { getUiPref, putUiPref } from "./ui-prefs";
import {
  HandoffRow,
  ProposalRow,
  commitProposalDecision,
  getDecision,
  getHandoff,
  getProposal,
  getProposalWithinTransaction,
  getReview,
  listDecisions,
  listHandoffs,
  listProposals,
  listReviews,
  putHandoff,
  putProposal,
  putReview,
  toHandoff,
  toProposal,
  transitionHandoff,
  transitionProposal,
} from "./proposals";
import {
  StandardGapRow,
  StandardRow,
  StandardVersionRow,
  countStandardUsage,
  dismissStandardGap,
  getStandard,
  getStandardBySlug,
  getStandardGap,
  getStandardVersion,
  listStandardGaps,
  listStandardUsage,
  listStandardVersions,
  listStandards,
  listSyncWorkGaps,
  projectStandardUsage,
  putStandardGap,
  standardVersionState,
  toStandard,
  toStandardGap,
  toStandardVersion,
  transitionStandardVersion,
} from "./standards";
import {
  cancelAgentRun,
  getAgentRun,
  getAgentRunWithinTransaction,
  listAgentRuns,
  putAgentRun,
  settleAgentRun,
  startAgentRun,
  toAgentRun,
  updateAgentRunState,
} from "./agent-runs";
import {
  getConversationPref,
  getDisposition,
  listConversationPrefs,
  countInboxSweep,
  listInboxSweepIds,
  listInbox,
  searchConversationDirectory,
  rememberConversationNames,
  putConversationPref,
  setConversationVisibility,
  setConversationPolicyHidden,
  setConversationPolicyVisibility,
  setConversationPolicyVisibilityOn,
  putConversationPrefOn,
  putDispositionIfAbsent,
  putDispositionIfAbsentOn,
  transitionDisposition,
  summarizeInbox,
} from "./inbox";
import {
  claimWorkRunStart,
  getWorkRunStartReplay,
  checkpointWorkRunStart,
  checkpointWorkRunPrompt,
  recordWorkRunStartFailure,
  dismissWorkItem,
  acknowledgeWorkResult,
  createWorkItem,
  observeWorkItem,
  observeWorkItemOn,
  abortWorkItemCreation,
  transitionWorkDelivery,
  commitWorkObservation,
  claimCancellationJobs,
  renewCancellationJob,
  settleCancellationJob,
  commitCancellationJobObservation,
  listCancellationJobs,
  retryCancellationJob,
  deleteSearchAnswer,
  getAggregateFactCache,
  deleteExecutorInstallation,
  deleteRecipe,
  clearUnstartedRecipeWork,
  listRecipeStops,
  stopRecipeThread,
  resumeRecipeThread,
  getActiveWorkRun,
  closeOrphanActiveWork,
  getExecutorInstallation,
  getRecipe,
  getSearchAnswer,
  getRunAnswer,
  claimRunAnswer,
  settleRunAnswer,
  getRunInput,
  claimRunInput,
  settleRunInput,
  appendRunItems,
  listLatestSourceItems,
  listRunItems,
  putAggregateFactCache,
  getWorkDelivery,
  getWorkDeliveryByItem,
  getWorkItem,
  getWorkItemByThread,
  getWorkItemByUnitKey,
  getWorkRun,
  listExecutorInstallations,
  listRecipes,
  advanceRecipePullSchedule,
  putRecipeIfUnchanged,
  putRecipeReportTarget,
  listDueWorkDeliveries,
  listHiddenExecutorThreadIds,
  listBoundPromptThreads,
  listWorkDeliveries,
  listWorkDeliveriesForRuns,
  listWorkDeliveriesForItems,
  listWorkItems,
  listWorkItemsByThreads,
  listLatestRecipeRuns,
  listRecipeRuns,
  listWorkRuns,
  listWorkRunsByIds,
  listDismissedActiveWorkRuns,
  listScheduleDeliveryLog,
  listScheduleDeliveryFacts,
  appendScheduleDeliveryLog,
  getScheduleToolOperation,
  putScheduleToolOperation,
  listScheduleToolOperations,
  getScheduleToolProposal,
  putScheduleToolProposal,
  claimScheduleToolProposal,
  getScheduleToolVersion,
  putScheduleToolVersion,
  claimScheduleToolVersion,
  putExecutorInstallation,
  putRecipe,
  putSearchAnswer,
} from "./work";

export {
  INGEST_ATTEMPT_KEEP_PER_INSTALLATION,
  INGEST_ATTEMPT_PRUNE_BATCH,
  INGEST_ATTEMPT_PRUNE_INSTALLATIONS,
} from "./sync";
types.setTypeParser(1184, (value: string) => new Date(value).toISOString());

types.setTypeParser(1114, (value: string) => new Date(value).toISOString());

export class PostgresAuthorityStore
  implements
    AuthorityStore,
    ConnectorRuntimeStore,
    WorkStore,
    ExecutorStore,
    ContextArtifactStore,
    ContextAuthorityReader,
    ContextProjectionOutboxStore
{
  readonly atomicSyncPage = true;
  private readonly sql: PgSql;
  /** Writes that start after a clear is announced, until the caller releases it. */
  private operationalClear = 0;
  /** Lets the clear transaction itself pass the fence. */
  private clearWriteBypass = 0;

  readonly readonly: boolean;

  private constructor(private readonly pool: Pool, readonly = false) {
    this.readonly = readonly;
    this.sql = {
      query: (text, params, client) => this.query(text, params, client),
      queryOne: (text, params, client) => this.queryOne(text, params, client),
      execute: (text, params, client) => this.execute(text, params, client),
      withTx: (fn, isolation) => this.withTx(fn, isolation),
    };
  }

  static async open(
    connectionString: string,
    options: { migrate?: boolean; readOnly?: boolean } = {},
  ): Promise<PostgresAuthorityStore> {
    if (options.readOnly && options.migrate !== false) {
      throw new Error("Read-only PostgreSQL authority stores require migrations to be disabled");
    }
    const pool = new Pool({
      connectionString: options.readOnly
        ? readOnlyConnectionString(connectionString)
        : connectionString,
    });
    try {
      if (options.migrate !== false) await migratePostgresAuthority(pool);
      return new PostgresAuthorityStore(pool, options.readOnly ?? false);
    } catch (error) {
      await pool.end();
      throw error;
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async maintainStore(): Promise<{ deleted: number }> {
    let deleted = 0;
    for (;;) {
      const batch = await pruneIngestAttempts(this.sql, 
        INGEST_ATTEMPT_KEEP_PER_INSTALLATION,
        INGEST_ATTEMPT_PRUNE_BATCH,
        INGEST_ATTEMPT_PRUNE_INSTALLATIONS,
      );
      deleted += batch.deleted;
      if (batch.deleted === 0) {
        break;
      }
    }
    return { deleted };
  }

  async vacuumStore(): Promise<void> {
    await this.pool.query("ANALYZE");
  }

  async ping(): Promise<void> {
    await this.pool.query("SELECT 1");
  }

  async findBySourceIdentity(
    identity: SourceIdentity,
  ): Promise<EventRecord | null> {
    return findBySourceIdentity(this.sql, identity);
  }

  async bindSourceIdentityAliases(input: SourceIdentityAliasBind): Promise<void> {
    return bindSourceIdentityAliases(this.sql, input);
  }

  async getOutboundAttempt(
    orgId: string,
    clientRequestId: string,
    client?: PoolClient,
  ): Promise<OutboundAttemptRecord | null> {
    return getOutboundAttempt(this.sql, orgId, clientRequestId, client);
  }

  async claimOutboundAttempt(input: NewOutboundAttempt): Promise<boolean> {
    return claimOutboundAttempt(this.sql, input);
  }

  async putOutboundAttempt(
    input: OutboundAttemptPut,
  ): Promise<OutboundAttemptRecord> {
    return putOutboundAttempt(this.sql, input);
  }

  async getEvent(
    orgId: string,
    eventId: string,
    client?: PoolClient,
  ): Promise<EventRecord | null> {
    return getEvent(this.sql, orgId, eventId, client);
  }

  async listEvents(orgId: string, query?: EventListQuery): Promise<EventRecord[]> {
    return listEvents(this.sql, orgId, query);
  }

  async backfillEventAttachmentReferences(
    input: EventAttachmentReferenceBackfill,
  ): Promise<void> {
    return backfillEventAttachmentReferences(this.sql, input);
  }

  async openContextRead(orgId: string, query?: ContextAuthorityReadQuery): Promise<ContextAuthorityRead> {
    return openContextRead(this.sql, orgId, query);
  }

  async openContextReadForThread(
    orgId: string,
    threadId: string,
  ): Promise<ContextAuthorityRead> {
    return openContextReadForThread(this.sql, orgId, threadId);
  }

  async readThreadWindow(
    orgId: string,
    threadId: string,
    request: ThreadWindowRequest,
  ): Promise<ThreadWindowRead> {
    return readThreadWindow(this.sql, orgId, threadId, request);
  }

  async openContextEventPage(
    orgId: string,
    query: ContextEventPageQuery,
  ): Promise<ContextEventPage> {
    return openContextEventPage(this.sql, orgId, query);
  }

  async openContextLifecycleHeadPage(
    orgId: string,
    query: ContextLifecycleHeadPageQuery,
  ): Promise<ContextLifecycleHeadPage> {
    return openContextLifecycleHeadPage(this.sql, orgId, query);
  }

  async readEventsByIds(
    orgId: string,
    eventIds: string[],
  ): Promise<ContextAuthorityRead["events"]> {
    return readEventsByIds(this.sql, orgId, eventIds);
  }

  async openThreadRevisionEpoch(orgId: string, threadId: string): Promise<string> {
    return openThreadRevisionEpoch(this.sql, orgId, threadId);
  }

  async putArtifact(
    artifact: ContextArtifact,
    blobReservations?: readonly BlobReservation[],
  ): Promise<ContextArtifact> {
    return putArtifact(this.sql, artifact, blobReservations);
  }

  async getArtifact(orgId: string, id: string): Promise<ContextArtifact | null> {
    return getArtifact(this.sql, orgId, id);
  }

  async listArtifacts(query: ContextArtifactQuery): Promise<ContextArtifact[]> {
    return listArtifacts(this.sql, query);
  }

  async backfillArtifactEvidenceReferences(
    input: ContextArtifactEvidenceReferenceBackfill,
  ): Promise<void> {
    return backfillArtifactEvidenceReferences(this.sql, input);
  }

  async listArtifactIndexes(query: ContextArtifactQuery): Promise<ContextArtifactIndex[]> {
    return listArtifactIndexes(this.sql, query);
  }

  async getArtifactState(orgId: string, artifactId: string): Promise<ContextArtifactState | null> {
    return getArtifactState(this.sql, orgId, artifactId);
  }

  async decideArtifact(input: ContextArtifactDecision): Promise<ContextArtifactState> {
    return decideArtifact(this.sql, input);
  }

  async supersedeArtifact(input: ContextArtifactSupersession): Promise<{ superseded: ContextArtifactState; accepted: ContextArtifactState }> {
    return supersedeArtifact(this.sql, input);
  }


  async putSnapshot(snapshot: ContextSnapshot): Promise<void> {
    return putSnapshot(this.sql, snapshot);
  }

  async getSnapshot(orgId: string, id: string): Promise<ContextSnapshot | null> {
    return getSnapshot(this.sql, orgId, id);
  }

  async putSnapshotIndex(entry: ContextSnapshotIndexEntry): Promise<void> {
    return putSnapshotIndex(this.sql, entry);
  }

  async listSnapshotIndex(query: ContextSnapshotIndexQuery): Promise<ContextSnapshotIndexEntry[]> {
    return listSnapshotIndex(this.sql, query);
  }

  async putBundle(bundle: ContextBundle): Promise<void> {
    return putBundle(this.sql, bundle);
  }

  async getBundle(query: ContextBundleLookup): Promise<ContextBundle | null> {
    return getBundle(this.sql, query);
  }

  async putCheckpoint(checkpoint: ContextProjectionCheckpoint): Promise<void> {
    return putCheckpoint(this.sql, checkpoint);
  }

  async getCheckpoint(
    orgId: string,
    projectorId: string,
    generation: string,
  ): Promise<ContextProjectionCheckpoint | null> {
    return getCheckpoint(this.sql, orgId, projectorId, generation);
  }

  async claimContextProjectionJobs(
    input: ClaimContextProjectionJobs,
  ): Promise<ContextProjectionJob[]> {
    return claimContextProjectionJobs(this.sql, input);
  }

  async completeContextProjectionJob(
    input: CompleteContextProjectionJob,
  ): Promise<boolean> {
    return completeContextProjectionJob(this.sql, input);
  }

  async renewContextProjectionJob(input: RenewContextProjectionJob): Promise<boolean> {
    return renewContextProjectionJob(this.sql, input);
  }

  async failContextProjectionJob(input: FailContextProjectionJob): Promise<boolean> {
    return failContextProjectionJob(this.sql, input);
  }

  async listContextProjectionJobs(orgId: string): Promise<ContextProjectionJob[]> {
    return listContextProjectionJobs(this.sql, orgId);
  }











  async putProposal(input: ProposalRecord): Promise<ProposalRecord> {
    return putProposal(this.sql, input);
  }

  async getProposal(orgId: string, proposalId: string): Promise<ProposalRecord | null> {
    return getProposal(this.sql, orgId, proposalId);
  }

  async listProposals(input: { org_id: string; status?: ProposalStatus; limit?: number }): Promise<ProposalRecord[]> {
    return listProposals(this.sql, input);
  }

  async transitionProposal(input: { org_id: string; proposal_id: string; status: "submitted" | "in_review" | "rejected" | "withdrawn"; updated_at: string }): Promise<ProposalRecord | null> {
    return transitionProposal(this.sql, input);
  }

  async commitProposalDecision(input: { org_id: string; proposal_id: string; decision: DecisionRecord }): Promise<{ proposal: ProposalRecord; decision: DecisionRecord }> {
    return commitProposalDecision(this.sql, input);
  }

  async getDecision(orgId: string, decisionId: string): Promise<DecisionRecord | null> {
    return getDecision(this.sql, orgId, decisionId);
  }

  async listDecisions(input: { org_id: string; limit?: number }): Promise<DecisionRecord[]> {
    return listDecisions(this.sql, input);
  }

  async putReview(input: ReviewRecord): Promise<ReviewRecord> {
    return putReview(this.sql, input);
  }

  async getReview(orgId: string, reviewId: string): Promise<ReviewRecord | null> {
    return getReview(this.sql, orgId, reviewId);
  }

  async listReviews(input: { org_id: string; subject_id?: string; limit?: number }): Promise<ReviewRecord[]> {
    return listReviews(this.sql, input);
  }




  async putHandoff(input: HandoffRecord): Promise<HandoffRecord> {
    return putHandoff(this.sql, input);
  }

  async getHandoff(orgId: string, handoffId: string): Promise<HandoffRecord | null> {
    return getHandoff(this.sql, orgId, handoffId);
  }

  async listHandoffs(input: { org_id: string; status?: HandoffStatus; direction?: HandoffDirection; limit?: number }): Promise<HandoffRecord[]> {
    return listHandoffs(this.sql, input);
  }

  async transitionHandoff(input: { org_id: string; handoff_id: string; status: Exclude<HandoffStatus, "open">; transitioned_at: string }): Promise<HandoffRecord | null> {
    return transitionHandoff(this.sql, input);
  }

  async commitProposalStandardVersion(input: { org_id: string; proposal_id: string; standard?: StandardRecord; version: StandardVersionRecord }): Promise<{ proposal: ProposalRecord; standard: StandardRecord; version: StandardVersionRecord }> {
    const version = validateStandardVersion(input.version);
    if (version.status !== "draft") throw new Error("New StandardVersion must be draft");
    return this.withTx(async (client) => {
      const proposal = await getProposalWithinTransaction(this.sql, input.org_id, input.proposal_id, client, true);
      if (!proposal || !["new_standard", "revise_standard"].includes(proposal.kind)
        || version.org_id !== input.org_id || version.proposal_id !== proposal.id
        || !version.gate || version.gate.single_uncertainty !== proposal.single_uncertainty) {
        throw new Error("Invalid Proposal StandardVersion commit");
      }
      const existingRow = await this.queryOne<StandardVersionRow>(`SELECT status, payload_json, state_json FROM standard_versions WHERE org_id = $1 AND proposal_id = $2`, [input.org_id, input.proposal_id], client);
      if (existingRow) {
        const storedCreation = validateStandardVersion(parseContextJson<StandardVersionRecord>(existingRow.payload_json));
        if (canonicalContextJson(storedCreation) !== canonicalContextJson({ ...version, created_at: storedCreation.created_at })) {
          throw new Error("Cannot replace immutable StandardVersion");
        }
        const standardRow = await this.queryOne<StandardRow>(`SELECT payload_json, current_version_id, citation_count FROM standards WHERE org_id = $1 AND id = $2`, [input.org_id, storedCreation.standard_id], client);
        if (!standardRow) throw new Error("Standard was not found");
        if (proposal.kind === "new_standard" && input.standard) {
          const storedStandard = validateStandard(parseContextJson<StandardRecord>(standardRow.payload_json));
          const attemptedStandard = validateStandard(input.standard);
          if (canonicalContextJson(storedStandard) !== canonicalContextJson({ ...attemptedStandard, created_at: storedStandard.created_at })) {
            throw new Error("Cannot replace immutable Standard");
          }
        }
        return { proposal, standard: toStandard(standardRow), version: toStandardVersion(existingRow) };
      }
      if (proposal.status !== "in_review") throw new Error("StandardVersion commit requires an in-review Proposal");
      let standard: StandardRecord;
      if (proposal.kind === "new_standard") {
        if (!input.standard) throw new Error("New Standard Proposal requires Standard identity");
        standard = validateStandard(input.standard);
        if (standard.org_id !== input.org_id || standard.id !== version.standard_id
          || standard.current_version_id || standard.citation_count !== 0
          || version.supersedes_version_id || version.gate.learning_output !== "new_standard"
          || canonicalContextJson(standard.created_by) !== canonicalContextJson(proposal.author)) {
          throw new Error("Invalid new Standard Proposal outcome");
        }
        await this.execute(`INSERT INTO standards (id, org_id, slug, payload_json, current_version_id, citation_count, created_at) VALUES ($1, $2, $3, $4, NULL, 0, $5)`, [standard.id, standard.org_id, standard.slug, jsonb(standard), standard.created_at], client);
      } else {
        const standardRow = await this.queryOne<StandardRow>(`SELECT payload_json, current_version_id, citation_count FROM standards WHERE org_id = $1 AND id = $2 FOR UPDATE`, [input.org_id, version.standard_id], client);
        standard = standardRow ? toStandard(standardRow) : null!;
        const supersedesId = version.supersedes_version_id;
        const supersededRow = supersedesId
          ? await this.queryOne<StandardVersionRow>(`SELECT status, payload_json, state_json FROM standard_versions WHERE org_id = $1 AND id = $2`, [input.org_id, supersedesId], client)
          : null;
        const superseded = supersededRow ? toStandardVersion(supersededRow) : null;
        const pinned = proposal.standard_bindings.some((binding) =>
          binding.standard_id === version.standard_id && binding.version_id === supersedesId
        );
        if (!standard || !superseded || superseded.standard_id !== standard.id
          || superseded.status === "draft" || superseded.status === "deprecated"
          || standard.current_version_id !== supersedesId
          || !pinned || version.gate.learning_output !== "revision") {
          throw new Error("Invalid revised Standard Proposal outcome");
        }
      }
      await this.execute(`INSERT INTO standard_versions (id, org_id, standard_id, proposal_id, version, status, payload_json, state_json, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, [version.id, version.org_id, version.standard_id, version.proposal_id, version.version, version.status, jsonb(version), jsonb(standardVersionState(version)), version.created_at], client);
      await this.execute(`UPDATE proposals SET status = 'accepted', outcome_kind = 'standard_version', outcome_ref_id = $1, updated_at = $2 WHERE org_id = $3 AND id = $4 AND status = 'in_review'`, [version.id, version.created_at, input.org_id, proposal.id], client);
      return {
        proposal: (await getProposalWithinTransaction(this.sql, input.org_id, proposal.id, client))!,
        standard,
        version,
      };
    });
  }

  async getStandard(orgId: string, standardId: string): Promise<StandardRecord | null> {
    return getStandard(this.sql, orgId, standardId);
  }

  async getStandardBySlug(orgId: string, slug: string): Promise<StandardRecord | null> {
    return getStandardBySlug(this.sql, orgId, slug);
  }

  async listStandards(input: {
    org_id: string;
    limit?: number;
    after_created_at?: string;
    after_id?: string;
  }): Promise<StandardRecord[]> {
    return listStandards(this.sql, input);
  }

  async getStandardVersion(orgId: string, versionId: string): Promise<StandardVersionRecord | null> {
    return getStandardVersion(this.sql, orgId, versionId);
  }

  async listStandardVersions(input: { org_id: string; standard_id: string; limit?: number }): Promise<StandardVersionRecord[]> {
    return listStandardVersions(this.sql, input);
  }

  async transitionStandardVersion(input: StandardVersionTransition): Promise<StandardVersionRecord | null> {
    return transitionStandardVersion(this.sql, input);
  }

  async putStandardGap(input: StandardGapRecord): Promise<StandardGapRecord> {
    return putStandardGap(this.sql, input);
  }

  async getStandardGap(orgId: string, gapId: string): Promise<StandardGapRecord | null> {
    return getStandardGap(this.sql, orgId, gapId);
  }

  async listStandardGaps(input: { org_id: string; status?: StandardGapStatus; limit?: number }): Promise<StandardGapRecord[]> {
    return listStandardGaps(this.sql, input);
  }

  async convertStandardGap(input: { org_id: string; gap_id: string; proposal: ProposalRecord }): Promise<{ gap: StandardGapRecord; proposal: ProposalRecord }> {
    const proposal = validateProposal(input.proposal);
    return this.withTx(async (client) => {
      const gapRow = await this.queryOne<StandardGapRow>(`SELECT status, payload_json, converted_proposal_id, updated_at FROM standard_gaps WHERE org_id = $1 AND id = $2 FOR UPDATE`, [input.org_id, input.gap_id], client);
      if (!gapRow) throw new Error("StandardGap was not found");
      const gap = toStandardGap(gapRow);
      if (gap.status === "converted") {
        if (gap.converted_proposal_id !== proposal.id) throw new Error("Cannot replace StandardGap Proposal");
        const proposalRow = await this.queryOne<ProposalRow>(`SELECT status, payload_json, updated_at, outcome_kind, outcome_ref_id FROM proposals WHERE org_id = $1 AND id = $2`, [input.org_id, proposal.id], client);
        if (!proposalRow) throw new Error("Converted StandardGap Proposal was not found");
        const storedCreation = validateProposal(parseContextJson<ProposalRecord>(proposalRow.payload_json));
        if (canonicalContextJson(storedCreation) !== canonicalContextJson({
          ...proposal,
          created_at: storedCreation.created_at,
          updated_at: storedCreation.updated_at,
        })) throw new Error("Cannot replace StandardGap Proposal");
        return { gap, proposal: toProposal(proposalRow) };
      }
      validateStandardGapConversion(gap, proposal);
      await this.execute(`INSERT INTO proposals (id, org_id, status, source_digest_id, source_item_event_id, payload_json, created_at, updated_at) VALUES ($1, $2, 'draft', NULL, NULL, $3, $4, $5)`, [proposal.id, proposal.org_id, jsonb(proposal), proposal.created_at, proposal.updated_at], client);
      await this.execute(`UPDATE standard_gaps SET status = 'converted', converted_proposal_id = $1, updated_at = $2 WHERE org_id = $3 AND id = $4 AND status = 'open'`, [proposal.id, proposal.created_at, input.org_id, input.gap_id], client);
      const convertedRow = await this.queryOne<StandardGapRow>(`SELECT status, payload_json, converted_proposal_id, updated_at FROM standard_gaps WHERE org_id = $1 AND id = $2`, [input.org_id, input.gap_id], client);
      return { gap: toStandardGap(convertedRow!), proposal };
    });
  }

  async dismissStandardGap(input: { org_id: string; gap_id: string; dismissed_at: string }): Promise<StandardGapRecord | null> {
    return dismissStandardGap(this.sql, input);
  }

  async putAgentRun(input: AgentRunRecord): Promise<AgentRunRecord> {
    return putAgentRun(this.sql, input);
  }

  async getAgentRun(orgId: string, runId: string): Promise<AgentRunRecord | null> {
    return getAgentRun(this.sql, orgId, runId);
  }

  async listAgentRuns(input: { org_id: string; status?: AgentRunStatus; newest_first?: boolean; limit?: number }): Promise<AgentRunRecord[]> {
    return listAgentRuns(this.sql, input);
  }

  async startAgentRun(input: { org_id: string; run_id: string; started_at: string }): Promise<AgentRunRecord | null> {
    return startAgentRun(this.sql, input);
  }

  async settleAgentRun(input: { org_id: string; run_id: string; status: "succeeded" | "failed"; output: AgentRunOutput; finished_at: string }): Promise<AgentRunRecord | null> {
    return settleAgentRun(this.sql, input);
  }

  async handoffAgentRun(input: { org_id: string; run_id: string; handoff: HandoffRecord; handed_off_at: string }): Promise<{ run: AgentRunRecord; handoff: HandoffRecord }> {
    const handoff = validateHandoff(input.handoff);
    return this.withTx(async (client) => {
      const runRow = await getAgentRunWithinTransaction(this.sql, input.org_id, input.run_id, client);
      if (!runRow) throw new Error("AgentRun was not found");
      const current = toAgentRun(runRow);
      if (current.status === "handed_off") {
        if (current.handoff_id !== handoff.id) throw new Error("Cannot replace AgentRun Handoff");
        const handoffRow = await this.queryOne<HandoffRow>(`SELECT status, payload_json, resolved_at FROM handoffs WHERE org_id = $1 AND id = $2`, [input.org_id, handoff.id], client);
        if (!handoffRow) throw new Error("AgentRun Handoff was not found");
        const storedCreation = validateHandoff(parseContextJson<HandoffRecord>(handoffRow.payload_json));
        if (canonicalContextJson(storedCreation) !== canonicalContextJson({ ...handoff, created_at: storedCreation.created_at })) {
          throw new Error("Cannot replace AgentRun Handoff");
        }
        return { run: current, handoff: toHandoff(handoffRow) };
      }
      const next = applyAgentRunHandoff(current, handoff, input.handed_off_at);
      await this.execute(`INSERT INTO handoffs (id, org_id, direction, status, payload_json, created_at, resolved_at) VALUES ($1, $2, $3, 'open', $4, $5, NULL)`, [handoff.id, handoff.org_id, handoff.direction, jsonb(handoff), handoff.created_at], client);
      await updateAgentRunState(this.sql, current, next, client);
      return { run: next, handoff };
    });
  }

  async cancelAgentRun(input: { org_id: string; run_id: string; cancelled_at: string }): Promise<AgentRunRecord | null> {
    return cancelAgentRun(this.sql, input);
  }

  async projectStandardUsage(input: { org_id: string; source_kind: StandardUsageSourceKind; source_id: string }): Promise<StandardUsageRecord[]> {
    return projectStandardUsage(this.sql, input);
  }

  async listStandardUsage(input: { org_id: string; standard_id?: string; version_id?: string; source_kind?: StandardUsageSourceKind; newest_first?: boolean; limit?: number }): Promise<StandardUsageRecord[]> {
    return listStandardUsage(this.sql, input);
  }

  async countStandardUsage(input: { org_id: string; standard_id?: string; version_id?: string; source_kind?: StandardUsageSourceKind }): Promise<number> {
    return countStandardUsage(this.sql, input);
  }

  async putDispositionIfAbsent(decision: ArrangementDecision): Promise<boolean> {
    return putDispositionIfAbsent(this.sql, decision);
  }

  async transitionDisposition(
    input: import("@regenic/domain").InboxDispositionTransition,
  ): Promise<import("@regenic/domain").InboxDispositionTransitionResult> {
    return transitionDisposition(this.sql, input);
  }

  async getDisposition(eventId: string): Promise<ArrangementDecision | null> {
    return getDisposition(this.sql, eventId);
  }

  async listInbox(orgId: string, query?: InboxQuery): Promise<InboxItem[]> {
    return listInbox(this.sql, orgId, query);
  }

  async listInboxSweep(orgId: string, query?: InboxQuery): Promise<InboxItem[]> {
    return listInbox(this.sql, orgId, query);
  }

  async countInboxSweep(orgId: string, query?: InboxQuery): Promise<number> {
    return countInboxSweep(this.sql, orgId, query);
  }

  async listInboxSweepIds(
    orgId: string,
    query: import("@regenic/domain").InboxQuery | undefined,
    limit: number,
  ): Promise<{ ids: string[]; total: number }> {
    return listInboxSweepIds(this.sql, orgId, query, limit);
  }

  async searchConversationDirectory(
    orgId: string,
    query?: import("@regenic/domain").ConversationDirectoryQuery,
  ): Promise<import("@regenic/domain").ConversationDirectoryEntry[]> {
    return searchConversationDirectory(this.sql, orgId, query);
  }

  async rememberConversationNames(
    orgId: string,
    names: readonly import("@regenic/domain").ConversationNameUpdate[],
  ): Promise<void> {
    return this.withTx((client) =>
      rememberConversationNames(this.sql, orgId, names, client)
    );
  }

  async getConversationAttributes(
    orgId: string,
    threadIds: readonly string[],
  ): Promise<Map<string, Record<string, string>>> {
    const ids = [...new Set(threadIds.map((id) => id.trim()).filter(Boolean))];
    if (ids.length === 0) return new Map();
    const rows = await this.sql.query<{
      thread_id: string;
      attributes_json: Record<string, unknown> | string | null;
    }>(
      `SELECT thread_id, attributes_json FROM thread_heads
       WHERE org_id = $1 AND thread_id = ANY($2::text[])`,
      [orgId, ids],
    );
    return new Map(rows.flatMap((row) => {
      if (!row.attributes_json) return [];
      const value = typeof row.attributes_json === "string"
        ? JSON.parse(row.attributes_json) as Record<string, unknown>
        : row.attributes_json;
      return [[row.thread_id, Object.fromEntries(
        Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
      )]];
    }));
  }

  async readConversationAttributeDetail(
    orgId: string,
    threadId: string,
  ): Promise<import("@regenic/domain").ConversationAttributeDetail | null> {
    const id = threadId.trim();
    if (!id) return null;
    const rows = await this.sql.query<{
      attributes_json: Record<string, unknown> | string | null;
      attributes_observed_at: Date | string | null;
    }>(
      `SELECT attributes_json, attributes_observed_at FROM thread_heads
       WHERE org_id = $1 AND thread_id = $2`,
      [orgId, id],
    );
    const row = rows[0];
    if (!row) return null;
    const raw = row.attributes_json;
    let parsed: Record<string, unknown> = {};
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      parsed = raw;
    } else if (typeof raw === "string") {
      try {
        const value = JSON.parse(raw) as unknown;
        if (value && typeof value === "object" && !Array.isArray(value)) {
          parsed = value as Record<string, unknown>;
        }
      } catch {
        parsed = {};
      }
    }
    const observed = row.attributes_observed_at;
    return {
      attributes: Object.fromEntries(
        Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
      ),
      observed_at: observed instanceof Date
        ? observed.toISOString()
        : typeof observed === "string" && Number.isFinite(Date.parse(observed))
          ? new Date(observed).toISOString()
          : null,
    };
  }

  async listPendingConversationAttributeChanges(
    orgId: string,
    limit = 100,
  ): Promise<import("@regenic/domain").ConversationAttributeChange[]> {
    const rows = await this.sql.query<{
      seq: number | string;
      id: string;
      org_id: string;
      source: string;
      thread_id: string;
      before_json: Record<string, string> | string | null;
      after_json: Record<string, string> | string | null;
      changed_keys_json: string[] | string;
      occurred_at: unknown;
    }>(
      `SELECT * FROM conversation_attribute_changes
       WHERE org_id = $1 AND consumed_at IS NULL
       ORDER BY seq ASC LIMIT $2`,
      [orgId, Math.max(1, Math.min(500, Math.floor(limit)))],
    );
    const json = <T>(value: T | string | null): T | null =>
      value === null ? null : typeof value === "string" ? JSON.parse(value) as T : value;
    return rows.map((row) => ({
      seq: Number(row.seq),
      id: row.id,
      org_id: row.org_id,
      source: row.source,
      thread_id: row.thread_id,
      before: json(row.before_json),
      after: json(row.after_json),
      changed_keys: json(row.changed_keys_json) ?? [],
      occurred_at: row.occurred_at instanceof Date
        ? row.occurred_at.toISOString()
        : String(row.occurred_at),
    }));
  }

  async markConversationAttributeChangeConsumed(
    orgId: string,
    eventId: string,
    consumedAt: string,
  ): Promise<void> {
    await this.sql.execute(
      `UPDATE conversation_attribute_changes SET consumed_at = COALESCE(consumed_at, $1)
       WHERE org_id = $2 AND id = $3`,
      [consumedAt, orgId, eventId],
    );
    await this.sql.execute(
      `DELETE FROM conversation_attribute_changes
       WHERE org_id = $1 AND consumed_at IS NOT NULL
         AND consumed_at < $2::timestamptz - INTERVAL '7 days'`,
      [orgId, consumedAt],
    );
  }

  async claimAttributeTrigger(
    input: import("@regenic/domain").AttributeTriggerClaim,
  ): Promise<number | null> {
    return this.withTx(async (client) => {
      await this.sql.execute(
        `INSERT INTO recipe_attribute_trigger_state (
           org_id, recipe_id, thread_id, ordinal, last_event_id, updated_at
         ) VALUES ($1, $2, $3, 0, $4, $5)
         ON CONFLICT (org_id, recipe_id, thread_id) DO NOTHING`,
        [input.org_id, input.recipe_id, input.thread_id, input.event_id, input.now],
        client,
      );
      await this.sql.queryOne(
        `SELECT ordinal FROM recipe_attribute_trigger_state
         WHERE org_id = $1 AND recipe_id = $2 AND thread_id = $3
         FOR UPDATE`,
        [input.org_id, input.recipe_id, input.thread_id],
        client,
      );
      const replay = await this.sql.queryOne<{ ordinal: number | string }>(
        `SELECT ordinal FROM recipe_attribute_trigger_events
         WHERE org_id = $1 AND recipe_id = $2 AND thread_id = $3 AND event_id = $4`,
        [input.org_id, input.recipe_id, input.thread_id, input.event_id],
        client,
      );
      if (replay) return Number(replay.ordinal);
      const row = await this.sql.queryOne<{ ordinal: number | string }>(
        `UPDATE recipe_attribute_trigger_state
         SET ordinal = ordinal + 1, last_event_id = $4, updated_at = $5
         WHERE org_id = $1 AND recipe_id = $2 AND thread_id = $3
         RETURNING ordinal`,
        [input.org_id, input.recipe_id, input.thread_id, input.event_id, input.now],
        client,
      );
      if (!row) return null;
      const ordinal = Number(row.ordinal);
      await this.sql.execute(
        `INSERT INTO recipe_attribute_trigger_events (
           org_id, recipe_id, thread_id, event_id, ordinal, claimed_at
         ) VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          input.org_id,
          input.recipe_id,
          input.thread_id,
          input.event_id,
          ordinal,
          input.now,
        ],
        client,
      );
      return ordinal;
    });
  }

  async replaceConversationFieldCatalog(
    orgId: string,
    catalog: import("@regenic/domain").ConversationFieldCatalogWrite,
  ): Promise<void> {
    await this.withTx(async (client) => {
      await this.sql.execute(
        `DELETE FROM conversation_field_catalogs WHERE org_id = $1 AND source = $2`,
        [orgId, catalog.source],
        client,
      );
      for (const field of catalog.fields) {
        await this.sql.execute(
          `INSERT INTO conversation_field_catalogs (
             org_id, source, field_key, field_type, label_json, options_json,
             schema_version, updated_at
           ) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8)`,
          [
            orgId,
            catalog.source,
            field.key,
            field.type,
            field.label ? JSON.stringify(field.label) : null,
            field.options ? JSON.stringify(field.options) : null,
            catalog.schema_version,
            catalog.updated_at,
          ],
          client,
        );
      }
    });
  }

  async summarizeInbox(orgId: string): Promise<InboxSummary> {
    return summarizeInbox(this.sql, orgId);
  }

  async listConversationPrefs(orgId: string): Promise<ConversationPref[]> {
    return listConversationPrefs(this.sql, orgId);
  }

  async getConversationPref(
    orgId: string,
    threadId: string,
    client?: PoolClient,
  ): Promise<ConversationPref | null> {
    return getConversationPref(this.sql, orgId, threadId, client);
  }

  async putConversationPref(
    input: ConversationPrefPatch,
  ): Promise<ConversationPref> {
    return putConversationPref(this.sql, input);
  }

  async setConversationVisibility(
    input: ConversationVisibilityUpdate,
  ): Promise<ConversationVisibilityUpdateResult> {
    return setConversationVisibility(this.sql, input);
  }

  async setConversationPolicyHidden(
    input: ConversationPolicyFold,
  ): Promise<ConversationPolicyFoldResult> {
    return setConversationPolicyHidden(this.sql, input);
  }

  async setConversationPolicyVisibility(
    input: ConversationPolicyVisibility,
  ): Promise<ConversationPolicyFoldResult> {
    return setConversationPolicyVisibility(this.sql, input);
  }

  async summarizeStore(orgId: string): Promise<StoreFootprint> {
    return this.storeFootprint(orgId);
  }

  async beginOperationalClear(): Promise<void> {
    this.operationalClear += 1;
  }

  async endOperationalClear(): Promise<void> {
    this.operationalClear = Math.max(0, this.operationalClear - 1);
  }

  private assertAcceptingWrites(): void {
    if (this.operationalClear > 0 && this.clearWriteBypass === 0) {
      throw new Error("Store clear is in progress");
    }
  }

  async clearOperationalData(
    orgId: string,
    now: string,
  ): Promise<StoreClearResult> {
    this.clearWriteBypass += 1;
    try {
      return await this.withTx(async (client) => {
      const before = await this.storeFootprint(orgId, client);
      await this.execute(
        `DELETE FROM blob_references WHERE owner_org_id = $1`,
        [orgId],
        client,
      );
      await this.execute(`DELETE FROM conversation_lifecycle_jobs WHERE org_id = $1`, [orgId], client);
      await this.execute(`DELETE FROM work_deliveries WHERE org_id = $1`, [orgId], client);
      await this.execute(
        `UPDATE work_items
         SET current_run_id = NULL, acknowledged_run_id = NULL
         WHERE org_id = $1`,
        [orgId],
        client,
      );
      await this.execute(`DELETE FROM work_runs WHERE org_id = $1`, [orgId], client);
      await this.execute(`DELETE FROM search_answers WHERE org_id = $1`, [orgId], client);
      await this.execute(`DELETE FROM aggregate_fact_cache WHERE org_id = $1`, [orgId], client);
      await this.execute(`DELETE FROM work_items WHERE org_id = $1`, [orgId], client);
      await this.execute(`DELETE FROM recipe_attribute_trigger_events WHERE org_id = $1`, [orgId], client);
      await this.execute(`DELETE FROM recipe_attribute_trigger_state WHERE org_id = $1`, [orgId], client);
      await this.execute(`DELETE FROM conversation_attribute_changes WHERE org_id = $1`, [orgId], client);
      await this.execute(`DELETE FROM conversation_field_catalogs WHERE org_id = $1`, [orgId], client);
      await this.execute(`DELETE FROM thread_revisions WHERE org_id = $1`, [orgId], client);
      await this.execute(`DELETE FROM recipe_thread_stops WHERE org_id = $1`, [orgId], client);
      await this.execute(`DELETE FROM context_snapshot_index WHERE org_id = $1`, [orgId], client);
      await this.execute(`DELETE FROM context_bundles WHERE org_id = $1`, [orgId], client);
      await this.execute(`DELETE FROM context_snapshots WHERE org_id = $1`, [orgId], client);
      await this.execute(`DELETE FROM context_artifact_states WHERE org_id = $1`, [orgId], client);
      await this.execute(`DELETE FROM context_artifacts WHERE org_id = $1`, [orgId], client);
      await this.execute(`DELETE FROM context_artifact_segments WHERE org_id = $1`, [orgId], client);
      await this.execute(
        `DELETE FROM context_projection_checkpoints WHERE org_id = $1`,
        [orgId],
        client,
      );
      await this.execute(
        `DELETE FROM context_projection_outbox WHERE org_id = $1`,
        [orgId],
        client,
      );
      await this.execute(
        `DELETE FROM message_dispositions WHERE org_id = $1`,
        [orgId],
        client,
      );
      await this.execute(
        `DELETE FROM conversation_prefs WHERE org_id = $1`,
        [orgId],
        client,
      );
      await this.execute(
        `DELETE FROM conversation_lifecycle_events WHERE org_id = $1`,
        [orgId],
        client,
      );
      await this.execute(
        `
          DELETE FROM ingest_quarantines
          WHERE attempt_id IN (
            SELECT id FROM ingest_attempts WHERE org_id = $1
          )
        `,
        [orgId],
        client,
      );
      await this.execute(`DELETE FROM ingest_attempts WHERE org_id = $1`, [orgId], client);
      await this.execute(
        `DELETE FROM outbound_attempts WHERE org_id = $1`,
        [orgId],
        client,
      );
      await this.execute(`DELETE FROM source_heads WHERE org_id = $1`, [orgId], client);
      await this.execute(`DELETE FROM recipe_thread_stops WHERE org_id = $1`, [orgId], client);
      await this.execute(`DELETE FROM thread_revisions WHERE org_id = $1`, [orgId], client);
      await this.execute(`DELETE FROM thread_heads WHERE org_id = $1`, [orgId], client);
      await this.execute(`DELETE FROM events WHERE org_id = $1`, [orgId], client);
      await this.execute(
        `
          UPDATE blobs SET unreferenced_at = COALESCE(unreferenced_at, $1)
          WHERE NOT EXISTS (
              SELECT 1 FROM blob_references r
              WHERE r.content_hash = blobs.content_hash
          )
        `,
        [now],
        client,
      );
      await this.execute(
        `
          UPDATE connector_cursors
          SET cursor_value = NULL,
              cursor_version = cursor_version + 1,
              lease_owner = NULL,
              lease_expires_at = NULL,
              updated_at = $1
          WHERE installation_id IN (
            SELECT id FROM connector_installations WHERE org_id = $2
          )
        `,
        [now, orgId],
        client,
      );
      await this.execute(
        `
          DELETE FROM connector_sync_state
          WHERE installation_id IN (
            SELECT id FROM connector_installations WHERE org_id = $1
          )
        `,
        [orgId],
        client,
      );
      await this.execute(
        `
          DELETE FROM connector_push_watermarks
          WHERE installation_id IN (
            SELECT id FROM connector_installations WHERE org_id = $1
          )
        `,
        [orgId],
        client,
      );
      await this.execute(
        `
          DELETE FROM connector_stream_members
          WHERE installation_id IN (
            SELECT id FROM connector_installations WHERE org_id = $1
          )
        `,
        [orgId],
        client,
      );
      await this.execute(
        `
          DELETE FROM connector_catalog_cursors
          WHERE installation_id IN (
            SELECT id FROM connector_installations WHERE org_id = $1
          )
        `,
        [orgId],
        client,
      );
      await this.execute(
        `
          DELETE FROM connector_sync_work
          WHERE installation_id IN (
            SELECT id FROM connector_installations WHERE org_id = $1
          )
        `,
        [orgId],
        client,
      );
      await this.execute(`DELETE FROM sync_runs WHERE org_id = $1`, [orgId], client);
      const after = await this.storeFootprint(orgId, client);
      return {
        cleared: {
          events: before.events,
          conversations: before.conversations,
          work_items: before.work_items,
          blobs: before.blobs,
          context_artifacts: before.context_artifacts,
          context_snapshots: before.context_snapshots,
          context_snapshot_index: before.context_snapshot_index,
          context_bundles: before.context_bundles,
          context_checkpoints: before.context_checkpoints,
        },
        kept: {
          recipes: after.recipes,
          connectors: after.connectors,
          executors: after.executors,
        },
      } satisfies StoreClearResult;
    });
    } finally {
      this.clearWriteBypass -= 1;
    }
  }

  private async storeFootprint(
    orgId: string,
    client?: PoolClient,
  ): Promise<StoreFootprint> {
    const count = (sql: string, params: unknown[]): Promise<number> =>
      this.queryOne<{ n: unknown }>(sql, params, client).then((row) =>
        asNumber(row?.n ?? 0),
      );
    return {
      events: await count(
        `SELECT COUNT(*)::int AS n FROM events WHERE org_id = $1`,
        [orgId],
      ),
      conversations: await count(
        `
          SELECT COUNT(DISTINCT thread_id)::int AS n
          FROM events
          WHERE org_id = $1 AND thread_id IS NOT NULL AND thread_id != ''
        `,
        [orgId],
      ),
      work_items: await count(
        `SELECT COUNT(*)::int AS n FROM work_items WHERE org_id = $1`,
        [orgId],
      ),
      blobs: await count(
        `
          SELECT COUNT(DISTINCT content_hash)::int AS n
          FROM events
          WHERE org_id = $1 AND content_hash IS NOT NULL
        `,
        [orgId],
      ),
      context_artifacts: await count(
        `SELECT COUNT(*)::int AS n FROM context_artifacts WHERE org_id = $1`,
        [orgId],
      ),
      context_snapshots: await count(
        `SELECT COUNT(*)::int AS n FROM context_snapshots WHERE org_id = $1`,
        [orgId],
      ),
      context_snapshot_index: await count(
        `SELECT COUNT(*)::int AS n FROM context_snapshot_index WHERE org_id = $1`,
        [orgId],
      ),
      context_bundles: await count(
        `SELECT COUNT(*)::int AS n FROM context_bundles WHERE org_id = $1`,
        [orgId],
      ),
      context_checkpoints: await count(
        `SELECT COUNT(*)::int AS n FROM context_projection_checkpoints WHERE org_id = $1`,
        [orgId],
      ),
      recipes: await count(
        `SELECT COUNT(*)::int AS n FROM recipes WHERE org_id = $1`,
        [orgId],
      ),
      connectors: await count(
        `SELECT COUNT(*)::int AS n FROM connector_installations WHERE org_id = $1`,
        [orgId],
      ),
      executors: await count(
        `SELECT COUNT(*)::int AS n FROM executor_installations WHERE org_id = $1`,
        [orgId],
      ),
    };
  }

  async listRecipes(orgId: string): Promise<Recipe[]> {
    return listRecipes(this.sql, orgId);
  }

  async getRecipe(orgId: string, id: string): Promise<Recipe | null> {
    return getRecipe(this.sql, orgId, id);
  }

  async putRecipe(recipe: Recipe): Promise<Recipe> {
    return putRecipe(this.sql, recipe);
  }

  async putRecipeIfUnchanged(
    input: import("@regenic/domain").RecipeWrite,
  ): Promise<import("@regenic/domain").RecipeWriteResult> {
    return putRecipeIfUnchanged(this.sql, input);
  }

  async putRecipeReportTarget(
    input: import("@regenic/domain").RecipeReportTargetWrite,
  ): Promise<import("@regenic/domain").RecipeReportTargetWriteResult> {
    return putRecipeReportTarget(this.sql, input);
  }

  async advanceRecipePullSchedule(
    input: import("@regenic/domain").RecipePullScheduleAdvance,
  ): Promise<boolean> {
    return advanceRecipePullSchedule(this.sql, input);
  }

  async listRecipeStops(orgId: string) {
    return listRecipeStops(this.sql, orgId);
  }

  async stopRecipeThread(input: {
    org_id: string;
    recipe_id: string;
    thread_id: string;
    now: string;
  }): Promise<void> {
    await stopRecipeThread(this.sql, input.org_id, input.recipe_id, input.thread_id, input.now);
  }

  async resumeRecipeThread(orgId: string, recipeId: string, threadId: string): Promise<void> {
    await resumeRecipeThread(this.sql, orgId, recipeId, threadId);
  }

  async deleteRecipe(orgId: string, id: string): Promise<boolean> {
    return deleteRecipe(this.sql, orgId, id);
  }

  async clearUnstartedRecipeWork(orgId: string, recipeId: string, now: string): Promise<number> {
    return clearUnstartedRecipeWork(this.sql, orgId, recipeId, now);
  }

  async listWorkItems(
    orgId: string,
    options?: { statuses?: readonly import("@regenic/domain").WorkItemStatus[] },
  ): Promise<WorkItem[]> {
    return listWorkItems(this.sql, orgId, options);
  }

  async listWorkItemsByThreads(orgId: string, threadIds: readonly string[]): Promise<WorkItem[]> {
    return listWorkItemsByThreads(this.sql, orgId, threadIds);
  }

  async getWorkItem(orgId: string, id: string): Promise<WorkItem | null> {
    return getWorkItem(this.sql, orgId, id);
  }

  async getWorkItemByThread(
    orgId: string,
    threadId: string,
  ): Promise<WorkItem | null> {
    return getWorkItemByThread(this.sql, orgId, threadId);
  }

  async getWorkItemByUnitKey(
    orgId: string,
    threadId: string,
    unitKey: string,
  ): Promise<WorkItem | null> {
    return getWorkItemByUnitKey(this.sql, orgId, threadId, unitKey);
  }

  async listWorkRuns(orgId: string, workItemId?: string): Promise<WorkRun[]> {
    return listWorkRuns(this.sql, orgId, workItemId);
  }

  async listScheduleDeliveryLog(orgId: string, afterSeq: number, limit: number) {
    return listScheduleDeliveryLog(this.sql, orgId, afterSeq, limit);
  }

  async listScheduleDeliveryFacts(orgId: string) {
    return listScheduleDeliveryFacts(this.sql, orgId);
  }

  async appendScheduleDeliveryLog(
    orgId: string,
    rows: readonly import("@regenic/domain").ScheduleDeliveryAppend[],
    now: string,
  ) {
    await appendScheduleDeliveryLog(this.sql, orgId, rows, now);
  }

  async getScheduleToolOperation(orgId: string, operationId: string) {
    return getScheduleToolOperation(this.sql, orgId, operationId);
  }

  async putScheduleToolOperation(
    orgId: string,
    record: import("@regenic/domain").ScheduleToolOperationRecord,
  ) {
    await putScheduleToolOperation(this.sql, orgId, record);
  }

  async listScheduleToolOperations(orgId: string, runId?: string) {
    return listScheduleToolOperations(this.sql, orgId, runId);
  }

  async getScheduleToolProposal(orgId: string, proposalId: string) {
    return getScheduleToolProposal(this.sql, orgId, proposalId);
  }

  async putScheduleToolProposal(
    orgId: string,
    record: import("@regenic/domain").ScheduleToolProposalRecord,
  ) {
    await putScheduleToolProposal(this.sql, orgId, record);
  }

  async claimScheduleToolProposal(
    orgId: string,
    proposalId: string,
    expectedVersion: number,
    args: Record<string, unknown>,
    now: string,
  ) {
    return claimScheduleToolProposal(this.sql, orgId, proposalId, expectedVersion, args, now);
  }

  async getScheduleToolVersion(orgId: string, scheduleId: string) {
    return getScheduleToolVersion(this.sql, orgId, scheduleId);
  }

  async putScheduleToolVersion(orgId: string, scheduleId: string, version: number, now: string) {
    await putScheduleToolVersion(this.sql, orgId, scheduleId, version, now);
  }

  async claimScheduleToolVersion(orgId: string, scheduleId: string, expectedVersion: number, now: string) {
    return claimScheduleToolVersion(this.sql, orgId, scheduleId, expectedVersion, now);
  }

  async listWorkRunsByIds(orgId: string, runIds: readonly string[]): Promise<WorkRun[]> {
    return listWorkRunsByIds(this.sql, orgId, runIds);
  }

  async listDismissedActiveWorkRuns(orgId: string): Promise<WorkRun[]> {
    return listDismissedActiveWorkRuns(this.sql, orgId);
  }

  async listLatestRecipeRuns(orgId: string): Promise<RecipeRunHead[]> {
    return listLatestRecipeRuns(this.sql, orgId);
  }

  async listRecipeRuns(orgId: string, recipeId: string, limit: number, cursor?: string): Promise<RecipeRunHead[]> {
    return listRecipeRuns(this.sql, orgId, recipeId, limit, cursor);
  }

  async getWorkRun(orgId: string, id: string): Promise<WorkRun | null> {
    return getWorkRun(this.sql, orgId, id);
  }

  async getActiveWorkRun(
    orgId: string,
    workItemId: string,
  ): Promise<WorkRun | null> {
    return getActiveWorkRun(this.sql, orgId, workItemId);
  }

  async closeOrphanActiveWork(
    orgId: string,
    workItemId: string,
    now: string,
  ): Promise<WorkItem | null> {
    return closeOrphanActiveWork(this.sql, orgId, workItemId, now);
  }

  async listHiddenExecutorThreadIds(orgId: string): Promise<string[]> {
    return listHiddenExecutorThreadIds(this.sql, orgId);
  }

  async listBoundPromptThreads(
    orgId: string,
  ): Promise<Array<{ thread_id: string; agent_thread_id: string }>> {
    return listBoundPromptThreads(this.sql, orgId);
  }

  async getWorkRunStartReplay(command: WorkRunStartCommand): Promise<WorkRunStartReplay> {
    return getWorkRunStartReplay(this.sql, command);
  }

  async claimCancellationJobs(input: ClaimCancellationJobs): Promise<CancellationJob[]> {
    return claimCancellationJobs(this.sql, input);
  }

  async renewCancellationJob(input: RenewCancellationJob): Promise<boolean> {
    return renewCancellationJob(this.sql, input);
  }

  async settleCancellationJob(input: SettleCancellationJob): Promise<boolean> {
    return settleCancellationJob(this.sql, input);
  }

  async commitCancellationJobObservation(
    input: CommitCancellationJobObservation,
  ): Promise<CommitCancellationJobObservationResult> {
    return commitCancellationJobObservation(this.sql, input);
  }

  async listCancellationJobs(
    orgId: string,
    limit?: number,
    statuses?: CancellationJob["status"][],
  ): Promise<CancellationJob[]> {
    return listCancellationJobs(this.sql, orgId, limit, statuses);
  }

  async retryCancellationJob(input: RetryCancellationJob): Promise<RetryCancellationJobResult> {
    return retryCancellationJob(this.sql, input);
  }

  async claimWorkRunStart(input: WorkRunStartClaim): Promise<boolean> {
    return claimWorkRunStart(this.sql, input);
  }

  async checkpointWorkRunStart(input: WorkRunStartCheckpoint): Promise<WorkRunStartCheckpointResult> {
    return checkpointWorkRunStart(this.sql, input);
  }

  async checkpointWorkRunPrompt(input: WorkRunPromptCheckpoint): Promise<WorkRunPromptCheckpointResult> {
    return checkpointWorkRunPrompt(this.sql, input);
  }

  async recordWorkRunStartFailure(input: WorkRunStartFailure): Promise<WorkRunStartFailureResult> {
    return recordWorkRunStartFailure(this.sql, input);
  }

  async dismissWorkItem(input: WorkDismissal): Promise<WorkDismissalResult> {
    return dismissWorkItem(this.sql, input);
  }

  async acknowledgeWorkResult(input: WorkAcknowledgment): Promise<WorkAcknowledgmentResult> {
    return acknowledgeWorkResult(this.sql, input);
  }

  async createWorkItem(input: WorkItemCreation): Promise<WorkItemCreationResult> {
    return createWorkItem(this.sql, input);
  }

  async observeWorkItem(input: WorkItemObservation): Promise<WorkItemObservationResult> {
    return observeWorkItem(this.sql, input);
  }

  async abortWorkItemCreation(input: WorkItemCreationAbort): Promise<WorkItemCreationAbortResult> {
    return abortWorkItemCreation(this.sql, input);
  }

  async commitWorkObservation(input: CommitWorkObservation): Promise<CommitWorkObservationResult> {
    return commitWorkObservation(this.sql, input);
  }

  async getSearchAnswer(
    orgId: string,
    id: string,
  ): Promise<SearchAnswerRecord | null> {
    return getSearchAnswer(this.sql, orgId, id);
  }

  async getRunAnswer(
    orgId: string,
    runId: string,
    clientRequestId: string,
  ): Promise<RunAnswerRequest | null> {
    return getRunAnswer(this.sql, orgId, runId, clientRequestId);
  }

  async claimRunAnswer(input: ClaimRunAnswerInput): Promise<ClaimRunAnswerResult> {
    return claimRunAnswer(this.sql, input);
  }

  async settleRunAnswer(input: SettleRunAnswerInput): Promise<RunAnswerRequest | null> {
    return settleRunAnswer(this.sql, input);
  }

  async getRunInput(
    orgId: string,
    runId: string,
    clientRequestId: string,
  ): Promise<RunInputRequest | null> {
    return getRunInput(this.sql, orgId, runId, clientRequestId);
  }

  async claimRunInput(input: ClaimRunInput): Promise<ClaimRunInputResult> {
    return claimRunInput(this.sql, input);
  }

  async settleRunInput(input: SettleRunInput): Promise<RunInputRequest | null> {
    return settleRunInput(this.sql, input);
  }

  async appendRunItems(input: {
    org_id: string;
    run_id: string;
    items: PlannedRunItem[];
    now: string;
    preserveKinds?: readonly RunItemKind[];
  }): Promise<RunItem[]> {
    return appendRunItems(this.sql, input);
  }

  async listRunItems(orgId: string, runId: string, after: number, limit: number): Promise<RunItem[]> {
    return listRunItems(this.sql, orgId, runId, after, limit);
  }

  async listLatestSourceItems(
    orgId: string,
    runIds: readonly string[],
  ): Promise<Array<{ run_id: string; body: Record<string, unknown> }>> {
    return listLatestSourceItems(this.sql, orgId, runIds);
  }

  async putSearchAnswer(
    record: SearchAnswerRecord,
  ): Promise<SearchAnswerRecord> {
    return putSearchAnswer(this.sql, record);
  }

  async deleteSearchAnswer(orgId: string, id: string): Promise<boolean> {
    return deleteSearchAnswer(this.sql, orgId, id);
  }

  async getAggregateFactCache(
    orgId: string,
    specHash: string,
    extractorVersion: string,
    eventIds: readonly string[],
  ) {
    return getAggregateFactCache(
      this.sql,
      orgId,
      specHash,
      extractorVersion,
      eventIds,
    );
  }

  async putAggregateFactCache(records: Parameters<typeof putAggregateFactCache>[1]) {
    return putAggregateFactCache(this.sql, records);
  }

  async listWorkDeliveries(orgId: string): Promise<WorkDelivery[]> {
    return listWorkDeliveries(this.sql, orgId);
  }

  async listWorkDeliveriesForRuns(
    orgId: string,
    runIds: readonly string[],
  ): Promise<WorkDelivery[]> {
    return listWorkDeliveriesForRuns(this.sql, orgId, runIds);
  }

  async listWorkDeliveriesForItems(
    orgId: string,
    itemIds: readonly string[],
  ): Promise<WorkDelivery[]> {
    return listWorkDeliveriesForItems(this.sql, orgId, itemIds);
  }

  async listDueWorkDeliveries(orgId: string, now: string): Promise<WorkDelivery[]> {
    return listDueWorkDeliveries(this.sql, orgId, now);
  }

  async getWorkDelivery(orgId: string, id: string): Promise<WorkDelivery | null> {
    return getWorkDelivery(this.sql, orgId, id);
  }

  async getWorkDeliveryByItem(
    orgId: string,
    workItemId: string,
  ): Promise<WorkDelivery | null> {
    return getWorkDeliveryByItem(this.sql, orgId, workItemId);
  }

  async transitionWorkDelivery(input: WorkDeliveryCommand): Promise<WorkDeliveryCommandResult> {
    return transitionWorkDelivery(this.sql, input);
  }

  async listUiPrefKeys(orgId: string, prefix: string): Promise<string[]> {
    const rows = await this.sql.query<{ key: string }>(
      "SELECT key FROM ui_prefs WHERE org_id = $1 AND starts_with(key, $2) ORDER BY key", [orgId, prefix],
    );
    return rows.map(row => row.key);
  }

  async getUiPref(orgId: string, key: string): Promise<string | null> {
    return getUiPref(this.sql, orgId, key);
  }



  async compareAndSetUiPref(orgId: string, key: string, expected: string | null, value: string, updatedAt: string): Promise<boolean> {
    const row = expected === null
      ? await this.sql.queryOne("INSERT INTO ui_prefs(org_id,key,value,updated_at) VALUES($1,$2,$3,$4) ON CONFLICT(org_id,key) DO NOTHING RETURNING key", [orgId, key, value, updatedAt])
      : await this.sql.queryOne("UPDATE ui_prefs SET value=$3,updated_at=$4 WHERE org_id=$1 AND key=$2 AND value=$5 RETURNING key", [orgId, key, value, updatedAt, expected]);
    return !!row;
  }

  async putUiPref(
    orgId: string,
    key: string,
    value: string,
    updatedAt: string,
  ): Promise<void> {
    return putUiPref(this.sql, orgId, key, value, updatedAt);
  }

  async listExecutorInstallations(
    orgId: string,
  ): Promise<ExecutorInstallation[]> {
    return listExecutorInstallations(this.sql, orgId);
  }

  async getExecutorInstallation(
    orgId: string,
    id: string,
  ): Promise<ExecutorInstallation | null> {
    return getExecutorInstallation(this.sql, orgId, id);
  }

  async putExecutorInstallation(
    installation: ExecutorInstallation,
  ): Promise<ExecutorInstallation> {
    return putExecutorInstallation(this.sql, installation);
  }

  async deleteExecutorInstallation(orgId: string, id: string): Promise<boolean> {
    return deleteExecutorInstallation(this.sql, orgId, id);
  }

  async findBlob(contentHash: string): Promise<BlobRecord | null> {
    return findBlob(this.sql, contentHash);
  }

  async findBlobs(
    contentHashes: readonly string[],
  ): Promise<Map<string, BlobRecord>> {
    return findBlobs(this.sql, contentHashes);
  }

  async inspectBlobInventory(
    contentHashes: readonly string[],
  ): Promise<Map<string, BlobInventoryRecord>> {
    return inspectBlobInventory(this.sql, contentHashes);
  }

  async listBlobInventoryPage(query: BlobInventoryPageQuery): Promise<BlobInventoryPage> {
    return listBlobInventoryPage(this.sql, query);
  }

  async reserveBlobWrites(input: ReserveBlobWritesInput): Promise<BlobReservation[]> {
    this.assertAcceptingWrites();
    return reserveBlobWrites(this.sql, input);
  }

  async releaseBlobReservations(reservations: readonly BlobReservation[]): Promise<void> {
    await releaseBlobReservations(this.sql, reservations);
  }

  async append(input: NewEvent): Promise<EventRecord> {
    this.assertAcceptingWrites();
    return append(this.sql, input);
  }

  async repointContentHash(input: RepointContentInput): Promise<number> {
    return repointContentHash(this.sql, input);
  }

  async commitIngest(request: IngestCommitRequest): Promise<EventRecord[]> {
    if (request.appends.length === 0 && request.dispositions.length === 0) {
      return [];
    }
    return this.withTx((client) => commitIngestOn(this.sql, client, request));
  }

  async commitConversationIntake(
    request: ConversationIntakeCommit,
  ): Promise<EventRecord[]> {
    const repairs = request.disposition_repairs ?? [];
    assertDispositionRepairs(repairs);
    if (
      request.ingest.appends.length === 0 &&
      request.ingest.dispositions.length === 0 &&
      repairs.length === 0 &&
      request.work_observations.length === 0 &&
      request.visibility.length === 0 &&
      !request.conversation_updates?.length
    ) {
      return [];
    }
    return this.withTx(async (client) => {
      const repairThreads: Array<{ org_id: string; thread_id: string }> = [];
      for (const repair of repairs) {
        const event = await this.sql.queryOne<{
          thread_id: string | null;
          source: string;
          external_id: string;
        }>(`SELECT thread_id, source, external_id
          FROM events WHERE org_id = $1 AND id = $2`,
        [repair.decision.org_id, repair.decision.event_id], client);
        if (!event) throw new AuthorityConflictError();
        repairThreads.push({
          org_id: repair.decision.org_id,
          thread_id: event.thread_id ?? conversationId(
            event.source, event.external_id, repair.decision.event_id,
          ),
        });
      }
      const threads = [
        ...repairThreads,
        ...request.work_observations.map(({ item }) => ({
          org_id: item.org_id,
          thread_id: item.thread_id,
        })),
        ...request.visibility.map(({ org_id, thread_id }) => ({ org_id, thread_id })),
        ...(request.conversation_updates ?? []).flatMap(({ thread_id }) => {
          const org_id = request.ingest.appends[0]?.org_id
            ?? request.work_observations[0]?.item.org_id
            ?? request.visibility[0]?.org_id
            ?? repairs[0]?.decision.org_id;
          return org_id ? [{ org_id, thread_id }] : [];
        }),
      ];
      const events = await commitIngestOn(this.sql, client, request.ingest, threads);
      const orgId = request.ingest.appends[0]?.org_id
        ?? request.work_observations[0]?.item.org_id
        ?? request.visibility[0]?.org_id
        ?? repairs[0]?.decision.org_id;
      if (orgId && request.conversation_updates?.length) {
        await rememberConversationNames(this.sql, orgId, request.conversation_updates, client);
      }
      const compareIdentityPart = (left: string, right: string): number =>
        left < right ? -1 : left > right ? 1 : 0;
      const repairIdentities = repairs.flatMap((repair) => repair.identities)
        .sort((left, right) =>
          compareIdentityPart(left.org_id, right.org_id) ||
          compareIdentityPart(left.source, right.source) ||
          compareIdentityPart(left.external_id, right.external_id));
      const repairHeads = new Map<string, string | undefined>();
      for (const identity of repairIdentities) {
        const head = await this.sql.queryOne<{ current_event_id: string }>(
          `SELECT current_event_id FROM source_heads
           WHERE org_id = $1 AND source = $2 AND external_id = $3 FOR UPDATE`,
          [identity.org_id, identity.source, identity.external_id], client,
        );
        repairHeads.set(JSON.stringify([
          identity.org_id, identity.source, identity.external_id,
        ]), head?.current_event_id);
      }
      for (const repair of repairs) {
        if (repair.identities.some((identity) =>
          repairHeads.get(JSON.stringify([
            identity.org_id, identity.source, identity.external_id,
          ])) !== repair.decision.event_id)) {
          throw new AuthorityConflictError();
        }
        if (!(await putDispositionIfAbsentOn(this.sql, repair.decision, client))) {
          throw new DispositionRepairConflictError();
        }
      }
      for (const observation of request.work_observations) {
        const result = await observeWorkItemOn(this.sql, observation, client);
        if (result.outcome === "conflict") throw new AuthorityConflictError();
      }
      for (const visibility of request.visibility) {
        await setConversationPolicyVisibilityOn(this.sql, client, visibility);
      }
      return events;
    });
  }

  async appendRevision(input: EventRevision): Promise<EventRecord> {
    this.assertAcceptingWrites();
    return appendRevision(this.sql, input);
  }

  async markTombstone(input: TombstoneEvent): Promise<EventRecord> {
    this.assertAcceptingWrites();
    return markTombstone(this.sql, input);
  }

  async createInstallation(
    input: NewConnectorInstallation,
  ): Promise<ConnectorInstallation> {
    return createInstallation(this.sql, input);
  }

  async assignInstallationPlugin(
    input: AssignInstallationPlugin,
  ): Promise<ConnectorInstallation | null> {
    return assignInstallationPlugin(this.sql, input);
  }

  async findInstallation(id: string): Promise<ConnectorInstallation | null> {
    return findInstallation(this.sql, id);
  }

  async listInstallations(orgId: string): Promise<ConnectorInstallation[]> {
    return listInstallations(this.sql, orgId);
  }

  async setInstallationStatus(
    input: SetConnectorInstallationStatus,
  ): Promise<ConnectorInstallation | null> {
    return setInstallationStatus(this.sql, input);
  }

  async updateInstallationConfig(
    input: SetConnectorInstallationConfig,
  ): Promise<ConnectorInstallation | null> {
    return updateInstallationConfig(this.sql, input);
  }

  async deleteInstallation(id: string, orgId: string): Promise<boolean> {
    return deleteInstallation(this.sql, id, orgId);
  }

  async acquireLease(input: {
    installation_id: string;
    stream_key: string;
    lease_owner: string;
    now: string;
    lease_duration_ms: number;
    preempt?: boolean;
  }): Promise<ConnectorLease | null> {
    return acquireLease(this.sql, input);
  }

  async releaseLease(input: ReleaseConnectorLease): Promise<boolean> {
    return releaseLease(this.sql, input);
  }

  async renewLease(input: RenewConnectorLease): Promise<ConnectorLease | null> {
    return renewLease(this.sql, input);
  }

  async resetCursor(
    input: ResetConnectorCursor,
  ): Promise<ConnectorStreamCursor | null> {
    return resetCursor(this.sql, input);
  }

  async beginAttempt(input: NewIngestAttempt): Promise<IngestAttempt> {
    return beginAttempt(this.sql, input);
  }

  async commitSyncPage(input: CommitSyncPage): Promise<CommitSyncPageResult> {
    assertSyncPageAttemptBinding(input);
    const startedAt = Date.now();
    try {
      return await this.withTx(async (client) => {
        await beginAttemptOn(this.sql, client, input.attempt);
        const prefs = [...(input.prefs ?? [])].sort((a, b) =>
          a.org_id < b.org_id ? -1 : a.org_id > b.org_id ? 1 :
            a.thread_id < b.thread_id ? -1 : a.thread_id > b.thread_id ? 1 : 0,
        );
        const repairs = input.disposition_repairs ?? [];
        const repairEvents: Array<{ org_id: string; thread_id: string }> = [];
        for (const repair of repairs) {
          const event = await this.sql.queryOne<{
            thread_id: string | null;
            source: string;
            external_id: string;
          }>(`SELECT thread_id, source, external_id
            FROM events WHERE org_id = $1 AND id = $2`,
          [repair.decision.org_id, repair.decision.event_id], client);
          if (!event) throw new AuthorityConflictError();
          repairEvents.push({
            org_id: repair.decision.org_id,
            thread_id: event.thread_id ?? conversationId(
              event.source, event.external_id, repair.decision.event_id,
            ),
          });
        }
        const events = input.ingest
          ? await commitIngestOn(this.sql, client, input.ingest, [
            ...prefs,
            ...repairEvents,
            ...(input.work_observations ?? []).map(({ item }) => ({
              org_id: item.org_id,
              thread_id: item.thread_id,
            })),
            ...(input.conversation_updates ?? []).map(({ thread_id }) => ({
              org_id: input.attempt.org_id,
              thread_id,
            })),
          ])
          : [];
        if (!input.ingest) {
          await lockConversationThreads(this.sql, client, [
            ...prefs,
            ...repairEvents,
            ...(input.work_observations ?? []).map(({ item }) => ({
              org_id: item.org_id,
              thread_id: item.thread_id,
            })),
            ...(input.conversation_updates ?? []).map(({ thread_id }) => ({
              org_id: input.attempt.org_id,
              thread_id,
            })),
          ]);
        }
        if (input.conversation_updates?.length) {
          await rememberConversationNames(
            this.sql,
            input.attempt.org_id,
            input.conversation_updates,
            client,
          );
        }
        for (const observation of input.work_observations ?? []) {
          const result = await observeWorkItemOn(this.sql, observation, client);
          if (result.outcome === "conflict") throw new AuthorityConflictError();
        }
        const compareIdentityPart = (left: string, right: string): number =>
          left < right ? -1 : left > right ? 1 : 0;
        const repairIdentities = repairs.flatMap((repair) => repair.identities)
          .sort((left, right) =>
            compareIdentityPart(left.org_id, right.org_id) ||
            compareIdentityPart(left.source, right.source) ||
            compareIdentityPart(left.external_id, right.external_id));
        const repairHeads = new Map<string, string | undefined>();
        for (const identity of repairIdentities) {
          const head = await this.sql.queryOne<{ current_event_id: string }>(
            `SELECT current_event_id FROM source_heads
             WHERE org_id = $1 AND source = $2 AND external_id = $3 FOR UPDATE`,
            [identity.org_id, identity.source, identity.external_id], client,
          );
          repairHeads.set(JSON.stringify([
            identity.org_id, identity.source, identity.external_id,
          ]), head?.current_event_id);
        }
        for (const repair of repairs) {
          if (repair.identities.some((identity) =>
            repairHeads.get(JSON.stringify([
              identity.org_id, identity.source, identity.external_id,
            ])) !== repair.decision.event_id)) {
            throw new AuthorityConflictError();
          }
          if (!(await putDispositionIfAbsentOn(this.sql, repair.decision, client))) {
            throw new DispositionRepairConflictError();
          }
        }
        for (const pref of prefs) {
          await setConversationPolicyVisibilityOn(this.sql, client, pref);
        }
        const attempt = await settleAttemptOn(this.sql, client, input.settle);
        return { attempt, events };
      });
    } finally {
      recordSyncDuration(processSyncMetrics, "database_transaction_ms", startedAt, {
        operation: "commit_sync_page",
      });
    }
  }

  async settleAttempt(input: SettleIngestAttempt): Promise<IngestAttempt> {
    return settleAttempt(this.sql, input);
  }

  async listAttempts(
    installationId: string,
    limit?: number,
  ): Promise<IngestAttempt[]> {
    return listAttempts(this.sql, installationId, limit);
  }

  async latestAttempt(installationId: string): Promise<IngestAttempt | null> {
    return latestAttempt(this.sql, installationId);
  }

  async latestSyncTouchAt(installationId: string): Promise<string | null> {
    return latestSyncTouchAt(this.sql, installationId);
  }

  async pruneIngestAttempts(
    keepPerInstallation = 64,
    batchSize = 5_000,
    installationLimit = Number.POSITIVE_INFINITY,
  ): Promise<{ deleted: number }> {
    return pruneIngestAttempts(this.sql, keepPerInstallation, batchSize, installationLimit);
  }

  async listQuarantines(installationId: string): Promise<IngestQuarantine[]> {
    return listQuarantines(this.sql, installationId);
  }

  async getCursor(
    installationId: string,
    streamKey: string,
  ): Promise<ConnectorStreamCursor | null> {
    return getCursor(this.sql, installationId, streamKey);
  }

  async listCursors(
    installationId: string,
    streamKeys?: readonly string[],
  ): Promise<ConnectorStreamCursor[]> {
    return listCursors(this.sql, installationId, streamKeys);
  }

  async createSyncRun(input: NewSyncRun): Promise<SyncRun> {
    return createSyncRun(this.sql, input);
  }

  async getSyncRun(id: string, orgId: string): Promise<SyncRun | null> {
    return getSyncRun(this.sql, id, orgId);
  }

  async listSyncRuns(query: ListSyncRunsQuery): Promise<SyncRun[]> {
    return listSyncRuns(this.sql, query);
  }

  async commandSyncRun(input: CommandSyncRun): Promise<SyncRun | null> {
    return commandSyncRun(this.sql, input);
  }

  async deleteSyncRun(input: DeleteSyncRun): Promise<boolean> {
    return deleteSyncRun(this.sql, input);
  }

  async enqueueSyncWork(input: EnqueueSyncWork): Promise<SyncWorkRecord> {
    return enqueueSyncWork(this.sql, input);
  }

  async enqueueSyncWorkMany(
    inputs: readonly EnqueueSyncWork[],
  ): Promise<number> {
    return enqueueSyncWorkMany(this.sql, inputs);
  }

  async claimSyncWork(input: ClaimSyncWork): Promise<SyncWorkRecord[]> {
    return claimSyncWork(this.sql, input);
  }

  async renewSyncWork(input: RenewSyncWork): Promise<boolean> {
    return renewSyncWork(this.sql, input);
  }

  async settleSyncWork(
    input: SettleSyncWork,
  ): Promise<SyncWorkRecord | null> {
    return settleSyncWork(this.sql, input);
  }

  async releaseSyncStream(input: ReleaseSyncStream): Promise<void> {
    return releaseSyncStream(this.sql, input);
  }

  async hasUnassignedSyncWork(
    query: UnassignedSyncWorkQuery = {},
  ): Promise<boolean> {
    return hasUnassignedSyncWork(this.sql, query);
  }

  async listUnassignedSyncWorkIdentities(query: {
    installation_id: string;
  }): Promise<SyncWorkIdentity[]> {
    return listUnassignedSyncWorkIdentities(this.sql, query);
  }

  async wakeUnassignedSyncWork(
    input: WakeUnassignedSyncWork,
  ): Promise<number> {
    return wakeUnassignedSyncWork(this.sql, input);
  }

  async releaseFinishedExecutorPolls(
    input: ReleaseFinishedExecutorPolls,
  ): Promise<number> {
    return releaseFinishedExecutorPolls(this.sql, input);
  }

  async getSyncCatalog(installationId: string): Promise<SyncCatalogView> {
    return getSyncCatalog(this.sql, installationId);
  }

  async getSyncCatalogHead(installationId: string): Promise<SyncCatalogHead> {
    return getSyncCatalogHead(this.sql, installationId);
  }

  async applySyncCatalogPage(
    input: ApplySyncCatalogPageInput,
  ): Promise<SyncCatalogSnapshot | null> {
    return (await applySyncCatalogPage(this.sql, input)).catalog;
  }

  async noteSyncCatalogStream(input: NoteSyncCatalogStreamInput): Promise<void> {
    return noteSyncCatalogStream(this.sql, input);
  }

  async listSyncPhaseHeads(installationId: string): Promise<SyncPhaseHead[]> {
    return listSyncPhaseHeads(this.sql, installationId);
  }

  async listSyncStates(installationId: string): Promise<SyncStreamState[]> {
    return listSyncStates(this.sql, installationId);
  }

  async getSyncState(
    installationId: string,
    streamKey: string,
  ): Promise<SyncStreamState | null> {
    return getSyncState(this.sql, installationId, streamKey);
  }

  async putSyncState(state: SyncStreamState): Promise<SyncStreamState> {
    return putSyncState(this.sql, state);
  }

  async recordPushWatermark(input: PushWatermark): Promise<void> {
    return recordPushWatermark(this.sql, input);
  }

  async listPushWatermarks(
    installationId: string,
    query?: ListPushWatermarksQuery,
  ): Promise<PushWatermark[]> {
    return listPushWatermarks(this.sql, installationId, query);
  }

  async summarizePushWatermarks(installationId: string): Promise<PushWatermarkSummary> {
    return summarizePushWatermarks(this.sql, installationId);
  }

  async listSyncWorkGaps(
    installationId: string,
    options?: ListSyncWorkGapsOptions,
  ): Promise<SyncWorkGap[]> {
    return listSyncWorkGaps(this.sql, installationId, options);
  }

  private async withTx<T>(
    fn: (client: PoolClient) => Promise<T>,
    isolation?: "REPEATABLE READ",
  ): Promise<T> {
    this.assertAcceptingWrites();
    const client = await this.pool.connect();
    try {
      await client.query(
        isolation ? `BEGIN ISOLATION LEVEL ${isolation}` : "BEGIN",
      );
      try {
        const result = await fn(client);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // Keep the original error if rollback fails.
        }
        throw error;
      }
    } finally {
      client.release();
    }
  }

  private async query<T>(
    sql: string,
    params: unknown[] = [],
    client?: PoolClient,
  ): Promise<T[]> {
    const target = client ?? this.pool;
    const result = await target.query(sql, params);
    return result.rows as T[];
  }

  private async queryOne<T>(
    sql: string,
    params: unknown[] = [],
    client?: PoolClient,
  ): Promise<T | null> {
    const rows = await this.query<T>(sql, params, client);
    return rows[0] ?? null;
  }

  private async execute(
    sql: string,
    params: unknown[] = [],
    client?: PoolClient,
  ): Promise<number> {
    const target = client ?? this.pool;
    const result = await target.query(sql, params);
    return result.rowCount ?? 0;
  }

}

function readOnlyConnectionString(connectionString: string): string {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    throw new Error("Read-only PostgreSQL authority stores require a postgres:// URL");
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new Error("Read-only PostgreSQL authority stores require a postgres:// URL");
  }
  const existingOptions = url.searchParams.get("options")?.trim();
  url.searchParams.set(
    "options",
    [existingOptions, "-cdefault_transaction_read_only=on"]
      .filter((value): value is string => Boolean(value))
      .join(" "),
  );
  return url.toString();
}
