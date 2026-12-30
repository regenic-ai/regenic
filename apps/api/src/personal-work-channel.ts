import { randomUUID } from "node:crypto";
import {
  ChannelDriverRegistry,
  driverCanReply,
  INBOX_PAGE_MAX,
  INGEST_SCHEMA_VERSION,
  WORK_EVIDENCE_ANCHOR_WINDOW,
  WORK_EVIDENCE_FETCH_LIMIT,
  WORK_EVIDENCE_REPLY_DEPTH,
  channelRecord,
  deliveryChannelReceipt,
  isAbandonedWorkItem,
  matchWriteBackPrompt,
  parseConversationThread,
  recipeWantsWriteBack,
  asConnectorHost,
  requireCreateThread,
  rankThreadEvidenceLines,
  requireReplyPorts,
  toReplyParts,
  transcriptFromAbsenteeLive,
  isInboxSpeech,
  isInboxThreadStatus,
  type AuthorityStore,
  type ChannelDriver,
  type ConnectorInstallation,
  type ContentPart,
  type ConversationThread,
  type DeliveryReceipt,
  type EventRecord,
  type ExecutorContext,
  type InboxItem,
  type TaskExecutor,
  type Transcript,
  type WorkDelivery,
  type WorkEvidenceLine,
  type WorkItem,
  type WorkWriteBackTarget,
} from "@regenic/domain";
import { resolveInboxBodies, type InboxBody } from "./inbox-body";
import {
  localWorkspaceStartError,
  PersonalConnectorError,
  WorkDeliveryNotSentError,
} from "./personal-errors";
import { stampFromThreadSurfaces } from "./personal-reply-stamp";
import { writeWorkContextFiles } from "./personal-work-context";
import { PersonalRuntimeService } from "./personal-runtime.service";
import {
  boundPromptLocated,
  scanInboxTurns,
  type InboxTurnRow,
  type InboxTurnScan,
} from "./personal-work-reap";

/**
 * Absentee status walks the newest sysout backwards. A session transcript is
 * the whole agent history; loading every blob on each 3s tick fills the heap
 * and exhausts file descriptors.
 */
const SYSOUT_SCAN_PAGES = 8;
const SYSOUT_FACE_PAGES = SYSOUT_SCAN_PAGES;

export class PersonalWorkChannel {
  constructor(
    private readonly runtime: PersonalRuntimeService,
    private readonly drivers: ChannelDriverRegistry,
  ) {}

  async freezeWriteBackTarget(threadId: string): Promise<WorkWriteBackTarget> {
    const thread = parseConversationThread(threadId);
    const installations = await this.runtime.requireHost().get("authority")
      .listInstallations(this.runtime.orgId());
    const found = this.drivers.findForThread(installations, thread);
    if (!found) {
      throw new PersonalConnectorError("no_sender", "Write-back destination is unavailable", 409);
    }
    return { installation_id: found.installation.id, source: thread.source, target: thread.target };
  }

  contextFor(executor: TaskExecutor): ExecutorContext {
    const catalog = executor.catalog();
    const installationId = catalog.kind === "local_connector"
      ? catalog.installation_id?.trim()
      : undefined;
    const sessionInstallations = async () => {
      const rows = await this.runtime.requireHost().get("authority").listInstallations(this.runtime.orgId());
      return installationId ? rows.filter(row => row.id === installationId) : rows;
    };
    return {
      org_id: this.runtime.orgId(),
      ...(installationId ? { installation_id: installationId } : {}),
      env: process.env,
      spawnSysout: async (options) => {
        const host = this.runtime.requireHost();
        const found = await this.creatableFor(executor);
        if (!found) {
          throw new PersonalConnectorError(
            "unsupported_channel",
            "No enabled connector can create an executor session",
            501,
          );
        }
        const capabilities = found.driver.capabilities(found.installation);
        const mcp = options?.mcp_servers && capabilities.create_mcp === true
          ? options.mcp_servers
          : undefined;
        const text = options?.text?.trim();
        const createOptions = {
          ...(options?.cwd ? { cwd: options.cwd } : {}),
          ...(mcp ? { mcp_servers: mcp } : {}),
          ...(capabilities.create_with_task === true && text ? { text } : {}),
        };
        return requireCreateThread(found.driver)(
          found.installation,
          asConnectorHost(host),
          process.env,
          Object.keys(createOptions).length ? createOptions : undefined,
        );
      },
      sysoutSupportsMcp: async () => {
        const found = await this.creatableFor(executor);
        return found?.driver.capabilities(found.installation).create_mcp === true;
      },
      sysoutCreateWithTask: async () => {
        const found = await this.creatableFor(executor);
        return found?.driver.capabilities(found.installation).create_with_task === true;
      },
      ...(this.runtime.getOptions()?.blobRoot
        ? {
            writeWorkFiles: async (
              files: Record<string, string>,
              options?: { work_item_id?: string },
            ) => this.writeWorkFiles(files, options?.work_item_id),
          }
        : {}),
      writeStdin: async (thread, text, options) => {
        await this.sendText(
          thread,
          text,
          { installationId, idempotency_key: options?.idempotency_key },
        );
      },
      listPrompts: async (thread) => {
        const host = this.runtime.requireHost();
        const installations = await sessionInstallations();
        return this.drivers.listPrompts(installations, thread, host);
      },
      promptSnapshot: async (thread) => {
        const installations = await sessionInstallations();
        const found = this.drivers.findForThread(installations, thread);
        return found?.driver.promptSnapshot?.(found.installation, thread);
      },
      answerPrompt: async (thread, answer) => {
        const host = this.runtime.requireHost();
        const installations = await sessionInstallations();
        return this.drivers.answerPrompt(
          installations,
          thread,
          answer,
          host,
        );
      },
      readTranscript: async (sysoutId) => {
        if (installationId && !this.drivers.findForThread(
          await sessionInstallations(), parseConversationThread(sysoutId),
        )) return null;
        return this.readTranscript(sysoutId);
      },
    };
  }

  private async creatableFor(executor: TaskExecutor) {
    const installations = await this.runtime.requireHost()
      .get("authority")
      .listInstallations(this.runtime.orgId());
    const catalog = executor.catalog();
    const pin = catalog.installation_id?.trim();
    return pin
      ? pinnedCreatable(this.drivers, installations, pin)
      : this.drivers.findCreatable(installations, catalog.source);
  }

  async writeWorkFiles(
    files: Record<string, string>,
    workItemId?: string,
  ): Promise<{ cwd: string }> {
    const blobRoot = this.runtime.getOptions()?.blobRoot;
    if (!blobRoot) {
      throw new PersonalConnectorError(
        "unavailable",
        "Local work files need a blob root",
        503,
      );
    }
    try {
      return await writeWorkContextFiles({
        blobRoot,
        orgId: this.runtime.orgId(),
        files,
        workItemId,
      });
    } catch (error) {
      const local = localWorkspaceStartError(error);
      if (local) {
        throw local;
      }
      throw error;
    }
  }

  async sendText(
    thread: ConversationThread,
    text: string,
    options?: {
      writeBack?: boolean;
      installationId?: string;
      headEventId?: string;
      idempotency_key?: string;
      receipt?: DeliveryReceipt;
      onReceipt?: (receipt: DeliveryReceipt, now: string) => Promise<void>;
    },
  ): Promise<DeliveryReceipt> {
    const host = this.runtime.requireHost();
    const installations = await host
      .get("authority")
      .listInstallations(this.runtime.orgId());
    const found = this.drivers.findForThread(
      options?.installationId ? installations.filter((row) => row.id === options.installationId) : installations,
      thread,
    );
    if (!found || !driverCanReply(found.driver, found.installation)) {
      throw new WorkDeliveryNotSentError(
        "no_sender",
        "No enabled connector can send in this conversation",
        404,
      );
    }
    const content = toReplyParts({ text });
    const { bindEgress, outboundId } = requireReplyPorts(found.driver);
    const egress = await bindEgress(
      found.installation,
      thread,
      asConnectorHost(host),
      process.env,
    );
    const receipt =
      options?.receipt ??
      (await egress.send({
        installation_id: found.installation.id,
        target: { scope_id: thread.target },
        content,
        ...(options?.idempotency_key
          ? { idempotency_key: options.idempotency_key }
          : {}),
      }));
    const now = new Date().toISOString();
    if (!receipt.accepted) throw new WorkDeliveryNotSentError(
      "send_rejected", "Channel rejected the outbound request", 502,
    );
    if (options?.onReceipt) {
      await options.onReceipt(receipt, now);
    }
    const stamp = await this.destinationStamp(thread, options?.headEventId);
    await host.get("ingest").ingest({
      schema_version: INGEST_SCHEMA_VERSION,
      connector_id: found.installation.id,
      org_id: this.runtime.orgId(),
      delivery_id:
        options?.idempotency_key ??
        `${options?.writeBack ? "work-back" : "work-exec"}:${randomUUID()}`,
      received_at: now,
      records: [
        channelRecord({
          channel: found.driver.source,
          kind: "user",
          direction: "outbound",
          external_id: outboundId(thread, receipt),
          occurred_at: now,
          actor_id: "local-owner",
          scope_id: thread.target,
          ...(stamp.scope_name ? { scope_name: stamp.scope_name } : {}),
          ...(stamp.conversation_kind
            ? { conversation_kind: stamp.conversation_kind }
            : {}),
          ...(stamp.unit_kind ? { unit_kind: stamp.unit_kind } : {}),
          content,
        }),
      ],
    });
    return receipt;
  }

  async writeBack(
    item: WorkItem,
    summary: string,
    content: ContentPart[] | undefined,
    delivery?: WorkDelivery,
    onReceipt?: (receipt: DeliveryReceipt, now: string) => Promise<void>,
  ): Promise<"sent" | "skipped"> {
    const recipe = item.recipe_id
      ? await this.runtime
          .requireHost()
          .get("authority")
          .getRecipe(item.org_id, item.recipe_id)
      : null;
    const recorded = deliveryChannelReceipt(delivery);
    if (!recorded && !delivery?.run_id && (!recipe || !recipeWantsWriteBack(recipe))) {
      return "skipped";
    }
    const latest = await this.runtime
      .requireHost()
      .get("authority")
      .getWorkItem(item.org_id, item.id);
    if (!recorded && isAbandonedWorkItem(latest?.status)) {
      return "skipped";
    }
    if (delivery?.run_id && !delivery.target) {
      throw new WorkDeliveryNotSentError("delivery_target_unknown", "Delivery has no frozen target", 409);
    }
    const destinationId = delivery?.target
      ? `${delivery.target.source}:${delivery.target.target}`
      : recipe?.write_back_thread_id ?? item.thread_id;
    const thread = parseConversationThread(destinationId);
    const text =
      content
        ?.map((part) => ("text" in part && part.text ? part.text : ""))
        .find((part) => part.trim())
        ?.trim() ?? summary;
    if (!text.trim()) {
      throw new WorkDeliveryNotSentError(
        "invalid_config",
        "Write-back has no text",
        400,
      );
    }
    const host = this.runtime.requireHost();
    const available = await host
      .get("authority")
      .listInstallations(item.org_id);
    const frozenTarget = delivery?.target;
    const installations = frozenTarget
      ? available.filter((row) => row.id === frozenTarget.installation_id)
      : available;
    const found = this.drivers.findForThread(installations, thread);
    if (delivery?.target && !found) {
      throw new WorkDeliveryNotSentError("no_sender", "Frozen write-back installation is unavailable", 409);
    }
    if (found && driverCanReply(found.driver, found.installation)) {
      await this.sendText(thread, text, {
        writeBack: true,
        installationId: delivery?.target?.installation_id,
        ...(destinationId === item.thread_id
          ? { headEventId: item.head_event_id }
          : {}),
        idempotency_key: delivery?.idempotency_key,
        receipt: recorded,
        onReceipt,
      });
      return "sent";
    }
    if (recorded) {
      if (onReceipt) {
        await onReceipt(recorded, new Date().toISOString());
      }
      return "sent";
    }
    const prompts = await this.drivers.listPrompts(installations, thread, host);
    const answer = matchWriteBackPrompt(
      prompts,
      text,
      (label) => found?.driver.writeBackLabels?.(label) ?? [label.trim()].filter(Boolean),
    );
    if (!answer) {
      throw new WorkDeliveryNotSentError(
        "invalid_config",
        prompts.length === 0
          ? "Write-back has no live prompt on this conversation"
          : "Write-back needs a prompt option that matches the result",
        400,
      );
    }
    const accepted = await this.drivers.answerPrompt(
      installations,
      thread,
      answer,
      host,
    );
    if (!accepted.accepted) {
      throw new WorkDeliveryNotSentError(
        "invalid_config",
        "Write-back prompt was not accepted",
        502,
      );
    }
    if (onReceipt) {
      await onReceipt({ accepted: true }, new Date().toISOString());
    }
    return "sent";
  }

  async readTranscript(threadId: string): Promise<Transcript | null> {
    const face = await this.sysoutFace(threadId);
    if (!face.live) {
      return null;
    }
    const bodies = await this.bodiesFor([face.live, face.visible]);
    return transcriptFromBodies(
      bodyOf(face.live, bodies),
      face.visible ? bodyOf(face.visible, bodies) : undefined,
      { live: face.live, visible: face.visible },
    );
  }

  async inspectSysout(
    threadId: string,
    options?: { promptRequestId?: string },
  ): Promise<{
    transcript: Transcript | null;
    scan: InboxTurnScan;
  }> {
    const requestId = options?.promptRequestId?.trim();
    if (requestId) return this.inspectBoundPrompt(threadId, requestId);
    let cursor: SysoutCursor | undefined;
    const scanRows: InboxTurnRow[] = [];
    let live: InboxItem | undefined;
    let visible: InboxItem | undefined;
    let liveBody: InboxBody = {};
    let visibleBody: InboxBody | undefined;
    let foundEnded = false;
    let newerEdge: InboxItem[] = [];

    for (let page = 0; page < SYSOUT_SCAN_PAGES && !foundEnded; page += 1) {
      const items = await this.listSysoutPage(threadId, cursor);
      if (items.length === 0) {
        break;
      }
      const newest = newestLiveRows(items);
      const batch: InboxItem[] = [];
      for (const row of newest) {
        if (isInboxThreadStatus(row)) {
          batch.push(row);
        } else if (!visible && isInboxSpeech(row)) {
          visible = row;
          batch.push(row);
        }
      }
      const bodies = new Map(await this.bodiesFor(batch));
      if (visible && visibleBody === undefined) {
        visibleBody = bodyOf(visible, bodies);
      }
      let endedIndex = -1;
      for (let i = 0; i < newest.length; i += 1) {
        if (!isInboxThreadStatus(newest[i])) continue;
        const body = bodyOf(newest[i], bodies);
        if (!live) {
          live = newest[i];
          liveBody = body;
        }
        if (body.surface?.turn?.state === "ended") {
          endedIndex = i;
          break;
        }
      }
      if (endedIndex >= 0) {
        await this.appendEndedFace(scanRows, newest, endedIndex, newerEdge, items, threadId, bodies);
        foundEnded = true;
        break;
      }
      for (const row of newest) {
        if (!isInboxThreadStatus(row)) continue;
        const body = bodyOf(row, bodies);
        scanRows.push(statusScan(body));
      }
      newerEdge = openEdge(newest);
      if (items.length < INBOX_PAGE_MAX) {
        break;
      }
      cursor = olderThan(items);
      if (!cursor) {
        break;
      }
    }

    if (!live && visible) {
      live = visible;
      liveBody = visibleBody ?? {};
    }

    const scan = scanInboxTurns(
      scanRows.length > 0
        ? scanRows
        : [{ status: false, text: visibleBody?.body_text }],
    );
    return {
      transcript: live
        ? transcriptFromBodies(liveBody, visibleBody, { live, visible })
        : null,
      scan,
    };
  }

  /**
   * Status rows up through the turn/end, plus at most a few lines touching it.
   * A line past another status belongs to another turn and is not loaded.
   */
  private async appendEndedFace(
    scanRows: InboxTurnRow[],
    newest: readonly InboxItem[],
    endedIndex: number,
    newerEdge: readonly InboxItem[],
    items: readonly InboxItem[],
    threadId: string,
    bodies: Map<string, InboxBody>,
  ): Promise<void> {
    const endedBody = bodyOf(newest[endedIndex], bodies);
    const wantSpeech = !endedBody.body_text?.trim();
    const newer = wantSpeech ? cappedBeside(newest, endedIndex, -1) : [];
    const older = wantSpeech ? cappedBeside(newest, endedIndex, 1) : [];
    const fromPrior = wantSpeech && endedIndex === 0
      ? newerEdge.slice(-BESIDE_CAP)
      : [];
    const fromNext = wantSpeech && endedIndex === newest.length - 1 && items.length >= INBOX_PAGE_MAX
      ? await this.olderSpeech(threadId, items)
      : [];
    const extra = [...fromPrior, ...newer, ...older, ...fromNext].filter((row) => {
      const hash = row.event.content_hash;
      return hash !== undefined && hash !== "" && !bodies.has(hash);
    });
    if (extra.length > 0) {
      for (const [hash, body] of await this.bodiesFor(extra)) bodies.set(hash, body);
    }
    for (const row of fromPrior) scanRows.push(speechScan(row, bodies));
    for (let i = 0; i < endedIndex; i += 1) {
      if (isInboxThreadStatus(newest[i])) scanRows.push(statusScan(bodyOf(newest[i], bodies)));
    }
    for (const row of [...newer].reverse()) scanRows.push(speechScan(row, bodies));
    scanRows.push(statusScan(endedBody));
    for (const row of older) scanRows.push(speechScan(row, bodies));
    for (const row of fromNext) scanRows.push(speechScan(row, bodies));
  }

  private async olderSpeech(threadId: string, items: readonly InboxItem[]): Promise<InboxItem[]> {
    const cursor = olderThan(items);
    if (!cursor) return [];
    const speech: InboxItem[] = [];
    for (const row of newestLiveRows(await this.listSysoutPage(threadId, cursor))) {
      if (isInboxThreadStatus(row) || speech.length >= BESIDE_CAP) break;
      if (isInboxSpeech(row)) speech.push(row);
    }
    return speech;
  }

  /**
   * Newest thread_status plus the newest speech. Stops once both are in hand
   * so a long session is not materialized on every executor status poll.
   * Speech is not a status: keep walking older pages until a lifecycle row
   * is found or the scan window ends.
   */
  private async sysoutFace(threadId: string): Promise<{
    live?: InboxItem;
    visible?: InboxItem;
  }> {
    let cursor: SysoutCursor | undefined;
    let live: InboxItem | undefined;
    let visible: InboxItem | undefined;
    for (let page = 0; page < SYSOUT_FACE_PAGES; page += 1) {
      const items = await this.listSysoutPage(threadId, cursor);
      if (items.length === 0) {
        break;
      }
      const newest = newestLiveRows(items);
      if (!live) {
        live = newest.find((row) => isInboxThreadStatus(row));
      }
      if (!visible) {
        visible = newest.find((row) => isInboxSpeech(row));
      }
      if ((live && visible) || items.length < INBOX_PAGE_MAX) {
        break;
      }
      cursor = olderThan(items);
      if (!cursor) {
        break;
      }
    }
    return { live: live ?? visible, visible };
  }

  private async listSysoutPage(
    threadId: string,
    cursor?: SysoutCursor,
  ): Promise<InboxItem[]> {
    return this.runtime.requireHost().get("authority").listInbox(this.runtime.orgId(), {
      thread_ids: [threadId],
      siblings: true,
      limit: INBOX_PAGE_MAX,
      ...(cursor ?? {}),
    });
  }

  private async bodiesFor(
    rows: Array<InboxItem | undefined>,
  ): Promise<Map<string, InboxBody>> {
    const host = this.runtime.requireHost();
    return resolveInboxBodies(
      host.get("authority"),
      host.get("blobs"),
      rows.flatMap((row) => row?.event.content_hash ? [row.event.content_hash] : []),
      "meta",
    );
  }

  /**
   * Thread lines ranked around the anchor event: the recent tail, a window
   * ending at the anchor when it is older than the tail, and its reply chain.
   */
  async threadContextLines(
    threadId: string,
    options?: { fetchLimit?: number; anchorEventId?: string },
  ): Promise<{ lines: WorkEvidenceLine[]; overflow: boolean }> {
    const host = this.runtime.requireHost();
    const authority = host.get("authority");
    const orgId = this.runtime.orgId();
    const fetchLimit = options?.fetchLimit ?? WORK_EVIDENCE_FETCH_LIMIT;
    const rows = new Map<string, { item: InboxItem; segment: number }>();
    let segments = 0;
    const add = (items: InboxItem[]) => {
      const segment = segments++;
      for (const item of items) {
        if (!rows.has(item.event.id)) rows.set(item.event.id, { item, segment });
      }
    };
    const tail = await readThreadTail(authority, orgId, threadId, fetchLimit);
    add(tail.rows);
    let overflow = tail.overflow;

    const anchor = options?.anchorEventId
      ? await authority.getEvent(orgId, options.anchorEventId)
      : null;
    const anchorRow = anchor?.thread_id === threadId
      ? rows.get(anchor.id)?.item ?? await inboxRowOf(authority, anchor)
      : undefined;
    if (anchorRow && !rows.has(anchorRow.event.id)) {
      const window = await authority.listInbox(orgId, {
        thread_ids: [threadId],
        siblings: true,
        before: anchorRow.event.occurred_at,
        before_id: anchorRow.event.id,
        limit: WORK_EVIDENCE_ANCHOR_WINDOW,
      });
      add([...window, anchorRow]);
      overflow ||= window.length >= WORK_EVIDENCE_ANCHOR_WINDOW;
    }

    let cursor = anchorRow?.event ?? tail.rows[tail.rows.length - 1]?.event;
    for (let depth = 0; cursor && depth < WORK_EVIDENCE_REPLY_DEPTH; depth += 1) {
      const parentExternalId = cursor.attrs?.parent_external_id;
      if (typeof parentExternalId !== "string" || !parentExternalId.trim()) break;
      const loaded = [...rows.values()].find(({ item }) =>
        item.event.source === cursor!.source && item.event.external_id === parentExternalId);
      if (loaded) {
        cursor = loaded.item.event;
        continue;
      }
      const parent = await authority.findBySourceIdentity({
        org_id: orgId, source: cursor.source, external_id: parentExternalId,
      });
      const parentRow = parent?.thread_id === threadId ? await inboxRowOf(authority, parent) : undefined;
      if (!parentRow) break;
      add([parentRow]);
      cursor = parentRow.event;
    }

    const ordered = [...rows.values()].sort((left, right) =>
      left.item.event.occurred_at < right.item.event.occurred_at ? -1
        : left.item.event.occurred_at > right.item.event.occurred_at ? 1
          : left.item.event.id < right.item.event.id ? -1 : 1);
    const bodies = await resolveInboxBodies(
      authority,
      host.get("blobs"),
      ordered.map(({ item }) => item.event.content_hash),
      "meta",
    );
    return {
      overflow,
      lines: rankThreadEvidenceLines(
        ordered.map(({ item, segment }, index) => {
          const body = item.event.content_hash
            ? bodies.get(item.event.content_hash)
            : undefined;
          const parentExternalId = item.event.attrs?.parent_external_id;
          return {
            event_id: item.event.id,
            source: item.event.source,
            external_id: item.event.external_id,
            ...(typeof parentExternalId === "string" ? { parent_external_id: parentExternalId } : {}),
            occurred_at: item.event.occurred_at,
            tombstone: item.event.operation === "tombstone",
            status: item.decision.reason_codes.includes("thread_status"),
            working: body?.surface?.activity === "working",
            speaker: body?.surface?.actor_label || body?.surface?.kind,
            text: body?.body_text || attachmentEvidence(body?.attachments),
            gap_before: index > 0 && ordered[index - 1].segment !== segment,
          };
        }),
        anchorRow?.event.id,
      ),
    };
  }

  async evidenceText(
    threadId: string,
    headEventId?: string,
  ): Promise<string | undefined> {
    const host = this.runtime.requireHost();
    if (headEventId) {
      const event = await host.get("authority").getEvent(this.runtime.orgId(), headEventId);
      if (event?.content_hash) {
        const bodies = await resolveInboxBodies(
          host.get("authority"),
          host.get("blobs"),
          [event.content_hash],
          "meta",
        );
        return bodies.get(event.content_hash)?.body_text;
      }
    }
    const items = await host.get("authority").listInbox(this.runtime.orgId(), {
      thread_ids: [threadId],
      heads: true,
    });
    const head = items[items.length - 1];
    if (!head?.event.content_hash) {
      return undefined;
    }
    const bodies = await resolveInboxBodies(
      host.get("authority"),
      host.get("blobs"),
      [head.event.content_hash],
      "meta",
    );
    return bodies.get(head.event.content_hash)?.body_text;
  }

  private async destinationStamp(
    thread: ConversationThread,
    headEventId?: string,
  ): Promise<{
    scope_name?: string;
    conversation_kind?: string;
    unit_kind?: string;
  }> {
    const host = this.runtime.requireHost();
    const orgId = this.runtime.orgId();
    const authority = host.get("authority");
    const threadId = `${thread.source}:${thread.target}`;
    const headEvent = headEventId
      ? await authority.getEvent(orgId, headEventId)
      : null;
    const rows = await authority.listInbox(orgId, {
      thread_ids: [threadId],
      limit: 40,
    });
    const bodies = await resolveInboxBodies(
      authority,
      host.get("blobs"),
      [headEvent?.content_hash, ...rows.map((row) => row.event.content_hash)],
      "meta",
    );
    const surfaces: Array<{
      surface?: {
        direction?: string;
        conversation_label?: string;
        conversation_kind?: string;
        unit_kind?: string;
      };
    }> = [];
    if (headEvent?.content_hash) {
      surfaces.push({ surface: bodies.get(headEvent.content_hash)?.surface });
    }
    for (const row of rows) {
      surfaces.push({
        surface: row.event.content_hash
          ? bodies.get(row.event.content_hash)?.surface
          : undefined,
      });
    }
    return stampFromThreadSurfaces(thread.target, surfaces);
  }

  async canReplyThread(threadId: string): Promise<boolean | undefined> {
    let thread;
    try {
      thread = parseConversationThread(threadId);
    } catch {
      return undefined;
    }
    const host = this.runtime.requireHost();
    const installations = await host
      .get("authority")
      .listInstallations(this.runtime.orgId());
    const found = this.drivers.findForThread(installations, thread);
    if (!found) {
      return undefined;
    }
    return driverCanReply(found.driver, found.installation);
  }

  /**
   * Walk until the prompt's turn and the queue in front of it are both loaded,
   * or the page cap ends. A partial window is not projected as an answer.
   */
  private async inspectBoundPrompt(
    threadId: string,
    requestId: string,
  ): Promise<{ transcript: Transcript | null; scan: InboxTurnScan }> {
    let cursor: SysoutCursor | undefined;
    const rows: InboxTurnRow[] = [];
    let live: InboxItem | undefined;
    let visible: InboxItem | undefined;
    let stable = false;
    for (let page = 0; page < SYSOUT_SCAN_PAGES; page += 1) {
      const items = await this.listSysoutPage(threadId, cursor);
      if (items.length === 0) {
        stable = true;
        break;
      }
      const newest = newestLiveRows(items);
      const bodies = await this.bodiesFor(newest);
      for (const row of newest) {
        if (!live && isInboxThreadStatus(row)) live = row;
        if (!visible && isInboxSpeech(row)) visible = row;
        if (isInboxThreadStatus(row) || isInboxSpeech(row)) {
          rows.push(scanFromBody(isInboxThreadStatus(row), bodyOf(row, bodies)));
        }
      }
      const exhausted = items.length < INBOX_PAGE_MAX;
      if (boundPromptLocated(rows, requestId) || exhausted) {
        stable = true;
        break;
      }
      cursor = olderThan(items);
      if (!cursor) {
        stable = true;
        break;
      }
    }
    const bodies = await this.bodiesFor([live, visible]);
    const liveBody = live ? bodyOf(live, bodies) : undefined;
    const scan = scanInboxTurns(rows, { promptRequestId: requestId });
    return {
      transcript: live
        ? transcriptFromBodies(liveBody ?? {}, visible ? bodyOf(visible, bodies) : undefined, { live, visible })
        : null,
      scan: stable
        ? scan
        : { ...scan, boundEnded: false, boundSummary: undefined, boundUnresolved: true },
    };
  }
}

interface SysoutCursor {
  before: string;
  before_id: string;
}

function statusScan(body: InboxBody): InboxTurnRow {
  return scanFromBody(true, body);
}

function speechScan(row: InboxItem, bodies: Map<string, InboxBody>): InboxTurnRow {
  return scanFromBody(false, bodyOf(row, bodies));
}

function scanFromBody(status: boolean, body: InboxBody): InboxTurnRow {
  return {
    status,
    turn: body.surface?.turn,
    activity: body.surface?.activity,
    text: body.body_text,
    assistant: !status && body.surface?.kind === "assistant",
    requestId: body.surface?.request_id,
    turnIndex: body.surface?.turn?.index,
    synthetic: body.surface?.turn?.synthetic === true,
  };
}

const BESIDE_CAP = 4;

/** Nearest non-status rows on one side, stopping at the next status. */
function cappedBeside(rows: readonly InboxItem[], index: number, step: -1 | 1): InboxItem[] {
  const beside: InboxItem[] = [];
  for (let i = index + step; i >= 0 && i < rows.length && beside.length < BESIDE_CAP; i += step) {
    if (isInboxThreadStatus(rows[i])) break;
    if (isInboxSpeech(rows[i])) beside.push(rows[i]);
  }
  return beside;
}

/** Non-status rows at the old edge of a page. They are the newer side of the next page. */
function openEdge(rows: readonly InboxItem[]): InboxItem[] {
  const edge: InboxItem[] = [];
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (isInboxThreadStatus(rows[i])) break;
    if (isInboxSpeech(rows[i])) edge.push(rows[i]);
  }
  return edge.reverse();
}

function newestLiveRows(items: readonly InboxItem[]): InboxItem[] {
  return [...items].reverse().filter((row) => row.event.operation !== "tombstone");
}

function olderThan(items: readonly InboxItem[]): SysoutCursor | undefined {
  const oldest = items[0]?.event;
  if (!oldest) {
    return undefined;
  }
  return { before: oldest.occurred_at, before_id: oldest.id };
}

function bodyOf(row: InboxItem, bodies: Map<string, InboxBody>): InboxBody {
  return row.event.content_hash ? (bodies.get(row.event.content_hash) ?? {}) : {};
}

function transcriptFromBodies(
  liveBody: InboxBody,
  visibleBody?: InboxBody,
  rows?: { live?: InboxItem; visible?: InboxItem },
): Transcript {
  const body = visibleBody ?? liveBody;
  return transcriptFromAbsenteeLive({
    liveKind: liveBody.surface?.kind,
    liveActivity: liveBody.surface?.activity,
    liveTurn: liveBody.surface?.turn,
    liveAt: rows?.live?.event.occurred_at,
    visibleKind: body.surface?.kind,
    visibleText: body.body_text,
    visibleActivity: body.surface?.activity,
    visibleAt: (visibleBody ? rows?.visible : rows?.live)?.event.occurred_at,
  });
}

function attachmentEvidence(
  attachments: InboxBody["attachments"] | undefined,
): string | undefined {
  if (!attachments?.length) {
    return undefined;
  }
  return attachments.map((attachment) =>
    `[Attachment: ${attachment.filename || attachment.media_type}]`,
  ).join(" ");
}

async function readThreadTail(
  authority: AuthorityStore,
  orgId: string,
  threadId: string,
  limit: number,
): Promise<{ rows: InboxItem[]; overflow: boolean }> {
  let rows: InboxItem[] = [];
  let before: EventRecord | undefined;
  while (rows.length <= limit) {
    const want = Math.min(INBOX_PAGE_MAX, limit + 1 - rows.length);
    const page = await authority.listInbox(orgId, {
      thread_ids: [threadId],
      siblings: true,
      limit: want,
      ...(before ? { before: before.occurred_at, before_id: before.id } : {}),
    });
    rows = [...page, ...rows];
    if (page.length < want) break;
    before = page[0].event;
  }
  const overflow = rows.length > limit;
  return { rows: overflow ? rows.slice(1) : rows, overflow };
}

async function inboxRowOf(
  authority: AuthorityStore,
  event: EventRecord,
): Promise<InboxItem | undefined> {
  const decision = await authority.getDisposition(event.id);
  return decision ? { decision, event } : undefined;
}

function pinnedCreatable(
  drivers: ChannelDriverRegistry,
  installations: ConnectorInstallation[],
  installationId: string,
): { installation: ConnectorInstallation; driver: ChannelDriver } | undefined {
  const installation = installations.find((item) => item.id === installationId);
  if (!installation || installation.status !== "enabled") {
    return undefined;
  }
  const driver = drivers.get(installation.connector_type);
  if (!driver?.capabilities(installation).create) {
    return undefined;
  }
  return { installation, driver };
}
