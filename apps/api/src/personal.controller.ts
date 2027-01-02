import { InferenceResourcesService } from "./inference-resources.service";
import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  MessageEvent,
  NotFoundException,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  Sse,
  StreamableFile,
  UseGuards,
  forwardRef,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { Observable } from "rxjs";
import { attachmentContentDisposition } from "./attachment-file";
import { PersonalApiGuard } from "./personal-api.guard";
import { requestLocale } from "./request-locale";
import { syncMetricsView } from "./sync-metrics-view";
import { PersonalConnectorError, PersonalConnectorService } from "./personal-connector.service";
import {
  conversationFocusThreadId,
  shouldDrainMediaFocus,
  shouldMarkHumanPresent,
  shouldPullOlderFocus,
} from "./personal-conversation-focus";
import {
  conversationPresenceFromBody,
  isHumanIdle,
  noteHumanActivity,
  reportConversationPresence,
} from "./personal-human-pace";
import { preferThread } from "./personal-pull-status";
import {
  PersonalInboxService,
  PersonalKernelStoppedError,
} from "./personal-inbox.service";
import {
  PersonalForwardService,
  type ForwardInput,
} from "./personal-forward.service";
import {
  PersonalReplyService,
  type ReplyInput,
} from "./personal-reply.service";
import { PersonalAddressService } from "./personal-address.service";
import { PersonalPluginService } from "./personal-plugin.service";
import { PersonalConnectorImportService } from "./personal-connector-import.service";
import {
  PersonalExecutorService,
  type ExecutorInput,
} from "./personal-executor.service";
import { PersonalWorkService } from "./personal-work.service";
import { ScheduleToolService } from "./schedule-tool.service";
import { ClientToolService } from "./client-tool.service";
import { PersonalEventsService } from "./personal-events.service";
import { ConnectorMarketService } from "./connector-market.service";
import { PersonalApiKeyService } from "./personal-api-key.service";
import { INGEST_TOKEN_HEADER } from "./personal-ingest-token";
import { INBOX_HISTORY_CAPABILITY } from "./personal-inbox-heads";

const EVENTS_HEARTBEAT_MS = 30_000;

@Controller("v1/me")
@UseGuards(PersonalApiGuard)
export class PersonalController {
  constructor(
    @Inject(forwardRef(() => PersonalInboxService))
    private readonly inbox: PersonalInboxService,
    @Inject(PersonalConnectorService)
    private readonly connectors: PersonalConnectorService,
    @Inject(PersonalReplyService)
    private readonly replies: PersonalReplyService,
    @Inject(PersonalAddressService)
    private readonly addresses: PersonalAddressService,
    @Inject(PersonalForwardService)
    private readonly forwards: PersonalForwardService,
    @Inject(forwardRef(() => PersonalWorkService))
    private readonly work: PersonalWorkService,
    @Inject(ScheduleToolService)
    private readonly scheduleTools: ScheduleToolService,
    @Inject(ClientToolService)
    private readonly clientTools: ClientToolService,
    @Inject(forwardRef(() => PersonalExecutorService))
    private readonly executors: PersonalExecutorService,
    @Inject(InferenceResourcesService)
    private readonly inference: InferenceResourcesService,
    @Inject(PersonalConnectorImportService)
    private readonly imports: PersonalConnectorImportService,
    @Inject(PersonalPluginService)
    private readonly plugins: PersonalPluginService,
    @Inject(PersonalEventsService)
    private readonly events: PersonalEventsService,
    @Inject(ConnectorMarketService)
    private readonly connectorMarket: ConnectorMarketService,
    @Inject(PersonalApiKeyService)
    private readonly keys: PersonalApiKeyService,
  ) {}

  @Sse("events")
  streamEvents(): Observable<MessageEvent> {
    return new Observable((subscriber) => {
      const heartbeat = setInterval(() => {
        subscriber.next({ data: "heartbeat" });
      }, EVENTS_HEARTBEAT_MS);
      const off = this.events.subscribe((type, payload) => {
        subscriber.next({ type, data: payload });
      });
      return () => {
        clearInterval(heartbeat);
        off();
      };
    });
  }

  @Get("inbox")
  listInbox(
    @Query("since") since?: string,
    @Query("since_id") sinceId?: string,
    @Query("before") before?: string,
    @Query("before_id") beforeId?: string,
    @Query("heads") heads?: string,
    @Query("live") live?: string,
    @Query("split") split?: string,
    @Query("changed") changed?: string,
    @Query("since_digest") sinceDigest?: string,
    @Query("thread_id") threadId?: string,
    @Query("history") history?: string,
    @Query("limit") limit?: string,
    @Query("list") list?: string,
    @Query("sweep") sweep?: string,
    @Query("source") source?: string,
    @Query("membership") membership?: string,
    @Query("disposition") disposition?: string,
    @Query("locale") locale?: string,
    @Headers("accept-language") acceptLanguage?: string,
  ) {
    const query = {
      since: since?.trim() || undefined,
      since_id: sinceId?.trim() || undefined,
      before: before?.trim() || undefined,
      before_id: beforeId?.trim() || undefined,
      heads: heads === "1" || heads === "true",
      live: live === "1" || live === "true",
      split: split === "1" || split === "true",
      changed: changed === "1" || changed === "true",
      since_digest: sinceDigest?.trim() || undefined,
      thread_id: threadId?.trim() || undefined,
      history: history === "1" || history === "true",
      limit: limit?.trim() ? Number(limit) : undefined,
      list: list?.trim() || membership?.trim() || undefined,
      sweep: sweep === "1" || sweep === "true",
      source: source?.trim() || undefined,
      disposition: disposition === "pending" ? ("pending" as const) : undefined,
      locale: requestLocale(locale, acceptLanguage),
    };
    return this.guard(async () => this.inbox.listInbox(query));
  }

  @Get("inbox-history")
  inboxHistory() {
    return { capability: INBOX_HISTORY_CAPABILITY };
  }

  @Get("inbox/directory")
  searchConversationDirectory(
    @Query("q") q?: string,
    @Query("thread_id") threadId?: string,
    @Query("list") list?: string,
    @Query("limit") limit?: string,
  ) {
    const scope = list === "shown" || list === "hidden" || list === "all" ? list : undefined;
    return this.guard(() => this.inbox.searchConversationDirectory({
      q: q?.trim() || undefined,
      thread_id: threadId?.trim() || undefined,
      list: scope,
      limit: limit?.trim() ? Number(limit) : undefined,
    }));
  }

  @Post("inbox/:eventId/triage")
  triageInboxEvent(
    @Param("eventId") eventId: string,
    @Body() body: { disposition?: string; command_id?: unknown; issued_at?: unknown } | undefined,
  ) {
    return this.guard(() => this.inbox.triageInboxEvent(
      eventId,
      body?.disposition as "current_work" | "outside_current_work" | "pending",
      body?.command_id,
      body?.issued_at,
    ));
  }

  @Post("inbox/:eventId/ack")
  acknowledgeInboxEvent(@Param("eventId") eventId: string) {
    noteHumanActivity();
    return this.guard(() => this.inbox.acknowledgeInboxEvent(eventId));
  }

  @Post("inbox/:eventId/fold")
  foldInboxEvent(
    @Param("eventId") eventId: string,
    @Body() body: { expected_visibility_version?: unknown; command_id?: unknown; issued_at?: unknown } | undefined,
  ) {
    return this.guard(() => this.inbox.setInboxEventHidden(
      eventId, true, body?.expected_visibility_version, body?.command_id, body?.issued_at,
    ));
  }

  @Post("inbox/:eventId/unfold")
  unfoldInboxEvent(
    @Param("eventId") eventId: string,
    @Body() body: { expected_visibility_version?: unknown; command_id?: unknown; issued_at?: unknown } | undefined,
  ) {
    return this.guard(() => this.inbox.setInboxEventHidden(
      eventId, false, body?.expected_visibility_version, body?.command_id, body?.issued_at,
    ));
  }

  @Post("inbox/:eventId/pin")
  pinInboxEvent(@Param("eventId") eventId: string) {
    return this.guard(() => this.inbox.setInboxEventPinned(eventId, true));
  }

  @Post("inbox/:eventId/unpin")
  unpinInboxEvent(@Param("eventId") eventId: string) {
    return this.guard(() => this.inbox.setInboxEventPinned(eventId, false));
  }

  @Post("inbox/:eventId/triage/reset")
  resetInboxTriage(
    @Param("eventId") eventId: string,
    @Body() body: { command_id?: unknown; issued_at?: unknown } | undefined,
  ) {
    return this.guard(() => this.inbox.resetInboxTriage(eventId, body?.command_id, body?.issued_at));
  }

  @Post("inbox/:eventId/dispatch-policy/reapply")
  reapplyInboxDispatchPolicy(
    @Param("eventId") eventId: string,
    @Body() body: { command_id?: unknown; issued_at?: unknown } | undefined,
  ) {
    return this.guard(() =>
      this.inbox.reapplyInboxDispatchPolicy(eventId, body?.command_id, body?.issued_at));
  }

  @Post("presence")
  reportPresence(
    @Body()
    body: { looking?: boolean; thread_id?: string | null } | undefined,
  ) {
    const next = conversationPresenceFromBody(body ?? {});
    reportConversationPresence(next);
    if (next.looking && next.thread_id) {
      preferThread(next.thread_id);
    } else {
      preferThread(null);
    }
    return {
      accepted: true as const,
      looking: next.looking,
      idle: isHumanIdle(),
    };
  }

  @Post("conversations/focus")
  focusConversation(
    @Body()
    body:
      | {
          thread_id?: string;
          hydrate?: boolean;
          live?: boolean;
          pull_older?: boolean;
          before?: string;
          before_id?: string;
          before_external_id?: string;
          media?: boolean;
          present?: boolean;
        }
      | undefined,
  ) {
    const input = body ?? {};
    if (shouldMarkHumanPresent(input)) {
      noteHumanActivity();
    }
    const threadId = conversationFocusThreadId(input);
    if (!threadId) {
      throw new HttpException(
        { error: { code: "invalid_request", message: "thread_id is required" } },
        HttpStatus.BAD_REQUEST,
      );
    }
    return this.guard(async () => {
      if (input.live) {
        this.connectors.noteInteractiveFocus(threadId);
        // Kick an interactive live poll immediately (warm reopen + receipts).
        void this.connectors.kickInteractiveLive(threadId);
      } else if (input.hydrate) {
        void this.connectors.hydrateOpenedThread(threadId);
      }
      let historyPending: boolean | undefined;
      if (shouldPullOlderFocus(input)) {
        const pulled = await this.connectors.pullOlderForThread(threadId, {
          before: input.before,
          before_external_id: input.before_external_id,
        });
        historyPending = pulled.history_pending;
      }
      if (shouldDrainMediaFocus(input)) {
        void this.connectors.drainMediaForThread(threadId, input.before);
      }
      return {
        accepted: true as const,
        thread_id: threadId,
        ...(historyPending !== undefined ? { history_pending: historyPending } : {}),
      };
    });
  }

  @Post("events/:eventId/files/:partIndex/retry")
  @HttpCode(HttpStatus.ACCEPTED)
  async retryEventFile(
    @Param("eventId") eventId: string,
    @Param("partIndex") partIndexRaw: string,
  ) {
    const partIndex = Number(partIndexRaw);
    const result = await this.guard(() => this.inbox.retryAttachment(eventId, partIndex));
    void this.connectors.drainMediaForThread(result.thread_id);
    return { accepted: true as const };
  }

  @Get("events/:eventId/files/:partIndex")
  async openEventFile(
    @Param("eventId") eventId: string,
    @Param("partIndex") partIndexRaw: string,
  ) {
    const partIndex = Number(partIndexRaw);
    const opened = await this.guard(() => this.inbox.openAttachment(eventId, partIndex));
    return new StreamableFile(Buffer.from(opened.bytes), {
      type: opened.media_type,
      disposition: attachmentContentDisposition(opened.filename),
      length: opened.bytes.byteLength,
    });
  }

  @Get("threads/:threadId/attributes")
  async threadAttributes(
    @Param("threadId") threadId: string,
    @Query("locale") locale?: string,
    @Headers("accept-language") acceptLanguage?: string,
  ) {
    const panel = await this.guard(() =>
      this.inbox.conversationAttributes(threadId, requestLocale(locale, acceptLanguage)),
    );
    if (!panel) {
      throw new NotFoundException({
        error: { code: "not_found", message: "Conversation not found" },
      });
    }
    return panel;
  }

  @Get("inbox/:event_id")
  async getInboxItem(
    @Param("event_id") eventId: string,
    @Query("locale") locale?: string,
    @Headers("accept-language") acceptLanguage?: string,
  ) {
    const item = await this.guard(() =>
      this.inbox.getInboxItem(eventId, requestLocale(locale, acceptLanguage)),
    );
    if (!item) {
      throw new NotFoundException({
        error: { code: "not_found", message: "Inbox item not found" },
      });
    }
    return item;
  }

  @Get("heartbeat")
  getHeartbeat() {
    const started = Date.now();
    return this.guard(() => this.inbox.getHeartbeat(started));
  }

  @Get("sync-metrics")
  getSyncMetrics() {
    return this.guard(async () => syncMetricsView());
  }

  @Get("engine")
  getEngine(
    @Query("detail") detail?: string,
    @Query("locale") locale?: string,
    @Headers("accept-language") acceptLanguage?: string,
  ) {
    return this.guard(() =>
      this.inbox.getEngine({
        detailed: detail !== "0",
        locale: requestLocale(locale, acceptLanguage),
      }),
    );
  }

  @Get("engine/catalog-options")
  listCatalogFieldOptions(
    @Query("connector_type") connectorType?: string,
    @Query("locale") locale?: string,
    @Headers("accept-language") acceptLanguage?: string,
  ) {
    return this.guard(async () => ({
      field_options: await this.inbox.listCatalogFieldOptions(
        connectorType ?? "",
        requestLocale(locale, acceptLanguage),
      ),
    }));
  }

  @Post("engine/catalog-options")
  listCatalogFieldOptionsPage(
    @Body() body: import("@regenic/domain").ConnectorFieldOptionsRequest & { connector_type: string },
    @Headers("accept-language") acceptLanguage?: string,
  ) {
    return this.guard(() => this.inbox.listCatalogFieldOptionsPage(
      body?.connector_type ?? "", body ?? { field: "" },
      requestLocale(undefined, acceptLanguage),
    ));
  }

  @Get("connector-market")
  getConnectorMarket(@Query("refresh") refresh?: string) {
    return this.connectorMarket.getMarket(refresh === "1", process.env, fetch, true);
  }

  @Get("store")
  getStore() {
    return this.guard(() => this.inbox.getStore());
  }

  @Post("store/clear")
  async clearStore() {
    return this.guard(async () => {
      await this.work.pauseForMaintenance();
      try {
        await this.connectors.pauseForStoreClear();
        try {
          return await this.inbox.clearStore();
        } finally {
          this.connectors.resumeAfterMaintenance();
        }
      } finally {
        this.work.resumeAfterMaintenance();
      }
    });
  }

  @Post("replies")
  sendReply(@Body() body: ReplyInput) {
    noteHumanActivity();
    return this.guard(() => this.replies.send(body ?? {}));
  }

  @Get("addresses")
  listAddresses() {
    return this.guard(() => this.addresses.list());
  }

  @Post("addresses/messages")
  @HttpCode(HttpStatus.OK)
  sendAddressMessage(
    @Body()
    body:
      | {
          address_id?: string;
          client_request_id?: string;
          body?: string;
          payload?: unknown;
        }
      | undefined,
  ) {
    return this.guard(() => this.addresses.send(body ?? {}));
  }

  @Get("addresses/messages/:clientRequestId")
  addressReceipt(@Param("clientRequestId") clientRequestId: string) {
    return this.guard(() => this.addresses.receipt(clientRequestId));
  }

  @Post("forwards")
  sendForward(@Body() body: ForwardInput) {
    noteHumanActivity();
    return this.guard(() => this.forwards.send(body ?? {}));
  }

  @Post("imports")
  importFile(
    @Body()
    body:
      | { connector_type?: string; content?: string; file_name?: string }
      | undefined,
  ) {
    return this.guard(() => this.imports.importFile(body ?? {}));
  }

  @Get("plugins")
  listPlugins() {
    return this.guard(async () => this.plugins.list());
  }

  @Post("plugins/reload")
  reloadPlugins() {
    return this.guard(async () => this.plugins.reload());
  }

  @Post("conversations")
  createConversation(
    @Body()
    body:
      | {
          installation_id?: string;
          source?: string;
          text?: string;
          client_request_id?: string;
        }
      | undefined,
    @Query("locale") locale?: string,
    @Headers("accept-language") acceptLanguage?: string,
  ) {
    noteHumanActivity();
    return this.guard(() =>
      this.connectors.createConversation({
        ...(body ?? {}),
        locale: requestLocale(locale, acceptLanguage),
      }),
    );
  }

  @Post("conversations/prefs")
  updateConversationPrefs(
    @Body()
    body:
      | {
          thread_id?: string;
          title?: string | null;
          pinned?: boolean;
          hidden?: boolean;
          expected_visibility_version?: unknown;
          command_id?: unknown;
          issued_at?: unknown;
        }
      | undefined,
  ) {
    return this.guard(() => this.inbox.updateConversationPrefs(body ?? {}));
  }

  @Post("conversations/attention")
  ackConversationAttention(
    @Body()
    body:
      | {
          thread_id?: string;
          last_read_at?: string | null;
          last_read_external_id?: string | null;
        }
      | undefined,
  ) {
    noteHumanActivity();
    return this.guard(() => this.inbox.ackConversationAttention(body ?? {}));
  }

  @Post("conversations/prompts")
  answerConversationPrompt(
    @Body()
    body:
      | {
          thread_id?: string;
          prompt_id?: string;
          prompt_run_id?: string | null;
          answers?: Array<{ id?: string; selected?: string[]; custom?: string }>;
        }
      | undefined,
  ) {
    noteHumanActivity();
    return this.guard(() => this.inbox.answerConversationPrompt(body ?? {}));
  }

  @Get("schedule-tools")
  listScheduleTools() {
    return this.guard(async () => this.scheduleTools.capability());
  }

  @Get("client-tools")
  listClientTools() {
    return this.guard(async () => this.clientTools.capability());
  }

  @Get("client-calls")
  listClientCalls() {
    return this.guard(async () => ({ calls: await this.clientTools.listPending() }));
  }

  @Get("schedule-operations")
  listScheduleOperations(@Query("run_id") runId?: string) {
    return this.guard(() => this.scheduleTools.listOperations(runId?.trim() || undefined));
  }

  @Get("schedule-operations/:id")
  getScheduleOperation(@Param("id") id: string) {
    return this.guard(async () => {
      const receipt = await this.scheduleTools.getOperation(id);
      if (!receipt) {
        throw new HttpException(
          { error: { code: "not_found", message: "Schedule operation not found" } },
          HttpStatus.NOT_FOUND,
        );
      }
      return receipt;
    });
  }

  @Post("schedule-proposals/:id")
  resolveScheduleProposal(
    @Param("id") id: string,
    @Body() body: { decision?: unknown; version?: unknown } | undefined,
  ) {
    return this.guard(() => this.scheduleTools.resolveProposal(id, body ?? {}));
  }

  @Get("flows")
  listFlows() {
    return this.guard(() => this.work.listFlows());
  }

  @Get("schedule-deliveries")
  listScheduleDeliveries(@Query("after") after?: string) {
    return this.guard(() => this.work.listScheduleDeliveries(after));
  }

  @Get("flows/:id/activity")
  recipeActivity(@Param("id") id: string) {
    return this.guard(() => this.work.recipeActivity(id));
  }

  @Post("flows/preview")
  previewFlow(
    @Body() body: {
      match?: unknown;
      trigger_kind?: unknown;
    } | undefined,
  ) {
    return this.guard(() => this.work.previewConversationAttributeMatch(body ?? {}));
  }

  @Post("flows")
  createFlow(@Body() body: { name?: string; config?: unknown } | undefined) {
    return this.guard(() => this.work.putFlow(body ?? {}));
  }

  @Post("flows/:id")
  updateFlow(
    @Param("id") id: string,
    @Body() body: { name?: string; config?: unknown; queue?: unknown } | undefined,
  ) {
    return this.guard(() => this.work.putFlow(body ?? {}, id));
  }

  @Patch("flows/:id/report-target")
  @HttpCode(HttpStatus.OK)
  patchFlowReportTarget(
    @Param("id") id: string,
    @Body() body: { expected_report_to?: unknown; report_to?: unknown } | undefined,
  ) {
    return this.guard(() => this.work.patchFlowReportTarget(id, body ?? {}));
  }

  @Delete("flows/:id")
  deleteFlow(@Param("id") id: string) {
    return this.guard(() => this.work.deleteRecipe(id));
  }

  @Post("flows/:id/follow")
  setRecipeFollow(
    @Param("id") id: string,
    @Body() body: { thread_id?: string; stopped?: boolean } | undefined,
  ) {
    return this.guard(() =>
      this.work.setRecipeFollow(id, body?.thread_id ?? "", body?.stopped === true));
  }

  @Post("flows/:id/try")
  tryRecipe(
    @Param("id") id: string,
    @Body() body: { thread_id?: string; write_back?: boolean; command_id?: string } | undefined,
  ) {
    noteHumanActivity();
    return this.guard(() => this.work.tryRecipe(id, body ?? {}));
  }

  @Get("agent-pools")
  agentPools() {
    return this.guard(() => this.work.agentPools.list());
  }

  @Post("agent-pools/:id")
  saveAgentPool(@Param("id") id: string, @Body() body: unknown) {
    return this.guard(() => this.work.agentPools.save(id, body));
  }

  @Get("agent-pools/:id")
  agentPool(@Param("id") id: string) {
    return this.guard(() => this.work.agentPools.inspect(id));
  }

  @Get("agent-pools/:id/preview")
  previewAgentPool(@Param("id") id: string, @Query("mode") mode?: string, @Query("client_tools") tools?: string) {
    return this.guard(() => this.work.agentPools.preview(id, mode, tools));
  }

  @Post("agent-pools/:id/members/:executor/reset")
  resetAgentMember(@Param("id") id: string, @Param("executor") executor: string) {
    return this.guard(() => this.work.agentPools.reset(id, executor));
  }

  @Post("agent-pools/:id/members/:executor/observation/resolve")
  resolveAgentObservation(@Param("id") id: string, @Param("executor") executor: string,
    @Body() body?: { expected_guard?: unknown; confirmed_observers_stopped?: unknown; confirmed_account_ready?: unknown }) {
    return this.guard(() => this.work.agentPools.resolveObservation(id, executor, body?.expected_guard,
      body?.confirmed_observers_stopped, body?.confirmed_account_ready));
  }

  @Post("agent-pools/:id/members/:executor/starts/:run/resolve")
  resolveAgentPoolStart(@Param("id") id: string, @Param("executor") executor: string,
    @Param("run") run: string, @Body() body?: { expected_run_version?: unknown; confirmed_not_started?: unknown; confirmed_account_ready?: unknown }) {
    return this.guard(() => this.work.resolveAgentPoolStart(id, executor, run, body?.expected_run_version,
      body?.confirmed_not_started, body?.confirmed_account_ready));
  }

  @Post("agent-pools/:id/members/:executor/starts/:run/recover")
  recoverAgentPoolStart(@Param("id") id: string, @Param("executor") executor: string,
    @Param("run") run: string, @Body() body?: { expected_run_version?: unknown; confirmed_owners_stopped?: unknown }) {
    return this.guard(() => this.work.recoverAgentPoolStart(id, executor, run, body?.expected_run_version, body?.confirmed_owners_stopped));
  }

  @Post("runs")
  createRun(@Body() body: unknown) {
    return this.guard(() => this.work.createAppRun(body));
  }

  @Get("runs/:id")
  getRun(@Param("id") id: string) {
    return this.guard(() => this.work.getAppRun(id));
  }

  @Get("runs/:id/items")
  listRunItems(@Param("id") id: string, @Query("after") after?: string) {
    return this.guard(() => this.work.listRunItems(id, after));
  }

  @Post("runs/:id/stop")
  stopRun(@Param("id") id: string) {
    return this.guard(() => this.work.stopAppRun(id));
  }

  @Post("runs/:id/input")
  steerRun(@Param("id") id: string, @Body() body: unknown) {
    return this.guard(() => this.work.steerRun(id, body));
  }

  @Get("runs/:id/inputs/:requestId")
  getRunInput(@Param("id") id: string, @Param("requestId") requestId: string) {
    return this.guard(() => this.work.getRunInput(id, requestId));
  }

  @Post("runs/:id/answer")
  answerRun(@Param("id") id: string, @Body() body: unknown) {
    return this.guard(() => this.work.answerRun(id, body));
  }

  @Get("runs/:id/answers/:requestId")
  getRunAnswer(@Param("id") id: string, @Param("requestId") requestId: string) {
    return this.guard(() => this.work.getRunAnswer(id, requestId));
  }

  @Get("executors/inference-options")
  inferenceOptions() {
    return this.guard(() => this.inference.inferenceOptions());
  }

  @Post("executors/inference-preview")
  @HttpCode(200)
  previewInference(@Body() body: unknown) {
    return this.guard(() => this.inference.previewInference(body));
  }

  @Get("workspace")
  getWorkspace() {
    return this.guard(() => this.work.getWorkspace());
  }

  @Put("workspace")
  putWorkspace(@Body() body: unknown) {
    return this.guard(() => this.work.putWorkspace(body));
  }

  @Get("worktrees/:name/diff")
  worktreeDiff(
    @Param("name") name: string,
    @Query("cursor") cursor?: string,
    @Query("limit") limit?: string,
  ) {
    return this.guard(() => this.work.worktreeDiff(name, cursor, limit));
  }

  @Post("worktrees/:name/merge")
  mergeWorktree(@Param("name") name: string, @Body() body: unknown) {
    return this.guard(() => this.work.mergeWorktree(name, body));
  }

  @Post("worktrees/:name/abandon")
  abandonWorktree(@Param("name") name: string, @Body() body: unknown) {
    return this.guard(() => this.work.abandonWorktree(name, body));
  }

  @Get("executors")
  listExecutors(
    @Query("locale") locale?: string,
    @Headers("accept-language") acceptLanguage?: string,
  ) {
    return this.guard(() =>
      this.work.listExecutors(requestLocale(locale, acceptLanguage)),
    );
  }

  @Post("executors")
  installExecutor(@Body() body: ExecutorInput | undefined) {
    return this.guard(() => this.executors.install(body ?? {}));
  }

  @Post("executors/:id/config")
  updateExecutor(@Param("id") id: string, @Body() body: ExecutorInput | undefined) {
    return this.guard(() => this.executors.update(id, body ?? {}));
  }

  @Post("executors/:id/enable")
  enableExecutor(@Param("id") id: string) {
    return this.guard(() => this.executors.setStatus(id, "enabled"));
  }

  @Post("executors/:id/disable")
  disableExecutor(@Param("id") id: string) {
    return this.guard(() => this.executors.setStatus(id, "disabled"));
  }

  @Delete("executors/:id")
  uninstallExecutor(@Param("id") id: string) {
    return this.guard(() => this.executors.uninstall(id));
  }

  @Post("work-items/:id/run")
  runWorkItem(
    @Param("id") id: string,
    @Body() body: { expected_version?: unknown; command_id?: unknown; issued_at?: unknown } | undefined,
  ) {
    return this.guard(() => this.work.runWorkItem(
      id, body?.expected_version, body?.command_id, body?.issued_at,
    ));
  }

  @Get("cancellation-jobs")
  listCancellationJobFailures() {
    return this.guard(() => this.work.listCancellationJobFailures());
  }

  @Get("work-identity-diagnostics")
  listWorkIdentityDiagnostics() {
    return this.guard(() => this.work.listWorkIdentityDiagnostics());
  }

  @Post("cancellation-jobs/:id/retry")
  retryCancellationJob(
    @Param("id") id: string,
    @Body() body: {
      expected_attempts?: unknown;
      command_id?: unknown;
      issued_at?: unknown;
    } | undefined,
  ) {
    return this.guard(() => this.work.retryCancellationJob(
      id, body?.expected_attempts, body?.command_id, body?.issued_at,
    ));
  }

  @Post("work-items/:id/retry-delivery")
  retryWorkDelivery(
    @Param("id") id: string,
    @Body() body: {
      expected_version?: unknown;
      delivery?: unknown;
      command_id?: unknown;
      issued_at?: unknown;
    } | undefined,
  ) {
    return this.guard(() => this.work.retryWorkDelivery(
      id, body?.expected_version, body?.delivery, body?.command_id, body?.issued_at,
    ));
  }

  @Post("work-items/:id/reconcile-delivery")
  reconcileWorkDelivery(
    @Param("id") id: string,
    @Body() body: {
      resolution?: unknown;
      expected_version?: unknown;
      delivery?: unknown;
      command_id?: unknown;
      issued_at?: unknown;
    } | undefined,
  ) {
    return this.guard(() => this.work.reconcileWorkDelivery(
      id, body?.resolution, body?.expected_version, body?.delivery,
      body?.command_id, body?.issued_at,
    ));
  }

  @Get("work-runs/:id/reads")
  workRunReads(@Param("id") id: string) {
    return this.guard(() => this.work.workRunReads(id));
  }

  @Get("work-runs/:id")
  workRunDetail(@Param("id") id: string) {
    return this.guard(() => this.work.workRunDetail(id));
  }

  @Get("work-items/:id/runs")
  workItemRuns(@Param("id") id: string) {
    return this.guard(() => this.work.workItemRuns(id));
  }

  @Post("work-items/:id/dismiss")
  dismissWorkItem(
    @Param("id") id: string,
    @Body() body: { expected_version?: unknown; command_id?: unknown; issued_at?: unknown; run_id?: unknown } | undefined,
  ) {
    return this.guard(() => this.work.dismissWorkItem(
      id, body?.expected_version, body?.command_id, body?.issued_at, body?.run_id,
    ));
  }

  @Post("work-items/:id/acknowledge")
  acknowledgeWorkResult(
    @Param("id") id: string,
    @Body() body: {
      run_id?: unknown;
      expected_version?: unknown;
      expected_run_version?: unknown;
      command_id?: unknown;
      issued_at?: unknown;
    } | undefined,
  ) {
    return this.guard(() => this.work.acknowledgeWorkResult(
      id, body?.run_id, body?.expected_version, body?.expected_run_version,
      body?.command_id, body?.issued_at,
    ));
  }

  @Post("work-items/:id/complete")
  completeWorkItem(
    @Param("id") id: string,
    @Body() body: { expected_version?: unknown; command_id?: unknown; issued_at?: unknown } | undefined,
  ) {
    return this.guard(() => this.work.dismissWorkItem(
      id, body?.expected_version, body?.command_id, body?.issued_at,
    ));
  }

  @Get("prefs")
  getPrefs() {
    return this.guard(() => this.work.getPrefs());
  }

  @Get("dispatch-policy")
  getPersonalDispatchPolicy() {
    return this.guard(() => this.work.getPersonalDispatchPolicy());
  }

  @Get("sync-settings")
  getSyncSettings() {
    return this.guard(() => this.connectors.getSyncSettings());
  }

  @Post("sync-settings")
  putSyncSettings(@Body() body: { settings?: unknown } | undefined) {
    return this.guard(() => this.connectors.putSyncSettings(body?.settings));
  }

  @Post("dispatch-policy")
  putPersonalDispatchPolicy(@Body() body: { policy?: unknown } | undefined) {
    return this.guard(() => this.work.putPersonalDispatchPolicy(body?.policy));
  }

  @Post("prefs")
  putPrefs(
    @Body()
    body:
      | {
          inbox_sort?: string;
          inbox_list?: string;
          inbox_membership?: string;
        }
      | undefined,
  ) {
    return this.guard(() => this.work.putPrefs(body ?? {}));
  }

  @Get("connectors/:id/observation")
  connectionObservation(@Param("id") id: string) {
    return this.guard(async () => ({ observation: await this.connectors.connectionObservation(id) }));
  }

  @Post("connectors")
  installConnector(
    @Body()
    body: { connector_type?: string; config?: Record<string, unknown> },
  ) {
    const connectorType = body?.connector_type?.trim();
    if (!connectorType) {
      throw new HttpException(
        {
          error: {
            code: "invalid_config",
            message: "connector_type is required",
          },
        },
        HttpStatus.BAD_REQUEST,
      );
    }
    noteHumanActivity();
    return this.guard(() =>
      this.connectors.install({
        connector_type: connectorType,
        config: body.config,
      }),
    );
  }

  @Post("connectors/:id/config")
  updateConnectorConfig(
    @Param("id") id: string,
    @Body() body: { config?: Record<string, unknown> } | undefined,
  ) {
    noteHumanActivity();
    return this.guard(() => this.connectors.updateConfig(id, body?.config ?? {}));
  }

  @Delete("connectors/:id")
  uninstallConnector(@Param("id") id: string) {
    return this.guard(() => this.connectors.uninstall(id));
  }

  @Post("connectors/:id/streams/release")
  releaseConnectorStream(
    @Param("id") id: string,
    @Body() body: { stream_key?: string } | undefined,
  ) {
    noteHumanActivity();
    return this.guard(() =>
      this.connectors.releaseStream(id, body?.stream_key ?? ""),
    );
  }

  @Post("connectors/:id/sync")
  syncConnector(
    @Param("id") id: string,
    @Body()
    body:
      | {
          mode?: "quick_start" | "continuous" | "archive";
          max_pages?: number;
          stream_keys?: string[];
          archive_from?: string;
          archive_to?: string;
          run_window?: {
            start_hour: number;
            end_hour: number;
            timezone?: string;
          };
        }
      | undefined,
  ) {
    noteHumanActivity();
    return this.guard(() =>
      this.connectors.startSyncRun(id, body ?? {}),
    );
  }

  @Get("sync-runs")
  listSyncRuns(
    @Query("installation_id") installationId?: string,
    @Query("limit") limit?: string,
  ) {
    const parsed = limit ? Number(limit) : undefined;
    return this.guard(() =>
      this.connectors.listSyncRuns(
        installationId,
        Number.isInteger(parsed) && Number(parsed) > 0 ? parsed : undefined,
      ),
    );
  }

  @Get("sync-runs/:id")
  getSyncRun(@Param("id") id: string) {
    return this.guard(() => this.connectors.getSyncRun(id));
  }

  @Post("sync-runs/:id/pause")
  pauseSyncRun(@Param("id") id: string) {
    return this.guard(() => this.connectors.commandSyncRun(id, "pause"));
  }

  @Post("sync-runs/:id/resume")
  resumeSyncRun(@Param("id") id: string) {
    return this.guard(() => this.connectors.commandSyncRun(id, "resume"));
  }

  @Post("sync-runs/:id/cancel")
  cancelSyncRun(@Param("id") id: string) {
    return this.guard(() => this.connectors.commandSyncRun(id, "cancel"));
  }

  @Delete("sync-runs/:id")
  deleteSyncRun(@Param("id") id: string) {
    return this.guard(() => this.connectors.deleteSyncRun(id));
  }

  @Get("connectors/:id/quarantines")
  listConnectorQuarantines(@Param("id") id: string) {
    return this.guard(() => this.connectors.listQuarantines(id));
  }

  @Post("connectors/:id/quarantines/retry")
  retryConnectorQuarantines(
    @Param("id") id: string,
    @Body() body: { quarantine_id?: string } | undefined,
  ) {
    return this.guard(() =>
      this.connectors.retryQuarantines(id, body?.quarantine_id),
    );
  }

  @Post("connectors/:id/webhook")
  ingestConnectorWebhook(@Param("id") id: string, @Req() req: Request) {
    return this.guard(() =>
      this.connectors.ingestWebhook(id, {
        headers: webhookHeaders(req.headers),
        body: webhookBody(req),
        received_at: new Date().toISOString(),
      }),
    );
  }

  @Post("connectors/:id/ingest")
  @HttpCode(HttpStatus.OK)
  ingestConnectorPush(
    @Param("id") id: string,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
    @Headers(INGEST_TOKEN_HEADER) token?: string,
  ) {
    return this.guard(
      () => this.connectors.ingestPush(id, body, this.ingestAuth(token)),
      res,
    );
  }

  @Get("connectors/:id/limits")
  connectorLimits(
    @Param("id") id: string,
    @Headers(INGEST_TOKEN_HEADER) token?: string,
  ) {
    return this.guard(() => this.connectors.connectorLimits(id, this.ingestAuth(token)));
  }

  @Get("connectors/:id/watermarks")
  listConnectorWatermarks(
    @Param("id") id: string,
    @Query("after") after?: string,
    @Query("limit") limit?: string,
    @Query("stream_key") streamKey?: string | string[],
    @Headers(INGEST_TOKEN_HEADER) token?: string,
  ) {
    const stream_keys = streamKey === undefined
      ? undefined
      : (Array.isArray(streamKey) ? streamKey : [streamKey]).map((value) => value.trim()).filter(Boolean);
    const parsedLimit = limit === undefined ? undefined : Number(limit);
    return this.guard(() =>
      this.connectors.listPushWatermarks(id, this.ingestAuth(token), {
        ...(stream_keys?.length ? { stream_keys } : {}),
        ...(after ? { after } : {}),
        ...(parsedLimit !== undefined && Number.isFinite(parsedLimit) ? { limit: parsedLimit } : {}),
      }),
    );
  }

  @Get("connectors/:id/watermarks/summary")
  summarizeConnectorWatermarks(
    @Param("id") id: string,
    @Headers(INGEST_TOKEN_HEADER) token?: string,
  ) {
    return this.guard(() =>
      this.connectors.summarizePushWatermarks(id, this.ingestAuth(token)),
    );
  }

  @Get("connectors/:id/ingest-stats")
  connectorIngestStats(
    @Param("id") id: string,
    @Headers(INGEST_TOKEN_HEADER) token?: string,
  ) {
    return this.guard(() => this.connectors.ingestStats(id, this.ingestAuth(token)));
  }

  @Post("connectors/:id/reconcile-push")
  @HttpCode(HttpStatus.OK)
  reconcileConnectorPush(@Param("id") id: string) {
    return this.guard(() => this.connectors.reconcilePush(id));
  }

  @Put("connectors/:id/limits")
  adjustConnectorLimits(
    @Param("id") id: string,
    @Body() body: unknown,
    @Headers(INGEST_TOKEN_HEADER) token?: string,
  ) {
    return this.guard(() =>
      this.connectors.adjustConnectorLimits(id, body, this.ingestAuth(token)),
    );
  }

  @Post("connectors/:id/ingest-token")
  @HttpCode(HttpStatus.OK)
  issueConnectorIngestToken(@Param("id") id: string) {
    return this.guard(() =>
      this.connectors.issueIngestToken(id, this.keys.expectedKey()),
    );
  }

  @Get("connectors/:id/egress")
  listConnectorEgress(
    @Param("id") id: string,
    @Headers("x-regenic-live-key") apiKey?: string,
    @Headers("origin") origin?: string,
  ) {
    return this.guard(() => this.connectors.listEgressQueue(id, { apiKey, origin }));
  }

  @Post("connectors/:id/egress/:commandId/ack")
  ackConnectorEgress(
    @Param("id") id: string,
    @Param("commandId") commandId: string,
    @Headers("x-regenic-live-key") apiKey?: string,
    @Headers("origin") origin?: string,
  ) {
    return this.guard(() =>
      this.connectors.ackEgressQueue(id, commandId, { apiKey, origin }),
    );
  }

  @Post("connectors/:id/enable")
  enableConnector(@Param("id") id: string) {
    noteHumanActivity();
    return this.guard(() => this.connectors.setStatus(id, "enabled"));
  }

  @Post("connectors/:id/disable")
  disableConnector(@Param("id") id: string) {
    return this.guard(() => this.connectors.setStatus(id, "disabled"));
  }

  @Get("connectors/:id/credentials")
  connectorCredentialStatus(@Param("id") id: string) {
    return this.guard(() => this.connectors.credentialStatus(id));
  }

  @Get("connectors/:id/pairing-code")
  revealConnectorPairingCode(@Param("id") id: string) {
    return this.guard(() => this.connectors.revealPairingCode(id));
  }

  private ingestAuth(token?: string) {
    return {
      ...(token === undefined ? {} : { token }),
      personalKey: this.keys.expectedKey(),
    };
  }

  private async guard<T>(run: () => Promise<T>, res?: Response): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof PersonalKernelStoppedError) {
        throw new HttpException(
          {
            error: {
              code: "not_configured",
              message: "REGENIC_DATABASE and REGENIC_BLOB_ROOT are required",
            },
          },
          HttpStatus.SERVICE_UNAVAILABLE,
        );
      }
      if (error instanceof PersonalConnectorError) {
        if (res && error.retryAfterMs !== undefined) {
          res.setHeader("Retry-After", String(Math.max(1, Math.ceil(error.retryAfterMs / 1000))));
        }
        throw new HttpException(
          {
            error: {
              code: error.code,
              message: error.message,
              ...(error.retryAfterMs === undefined ? {} : { retry_after_ms: error.retryAfterMs }),
              ...(error.details === undefined ? {} : { details: error.details }),
            },
          },
          error.httpStatus,
        );
      }
      throw error;
    }
  }
}

function webhookHeaders(
  headers: Request["headers"],
): Record<string, string | string[] | undefined> {
  const out: Record<string, string | string[] | undefined> = {};
  for (const [key, value] of Object.entries(headers)) {
    out[key] = value;
  }
  return out;
}

function webhookBody(req: Request): Uint8Array {
  const raw = (req as Request & { rawBody?: Buffer }).rawBody;
  if (raw) {
    return new Uint8Array(raw);
  }
  if (Buffer.isBuffer(req.body)) {
    return new Uint8Array(req.body);
  }
  if (typeof req.body === "string") {
    return new Uint8Array(Buffer.from(req.body));
  }
  return new Uint8Array(Buffer.from(JSON.stringify(req.body ?? {})));
}
