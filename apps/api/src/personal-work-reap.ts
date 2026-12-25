import { conversationId, normalizeResult, resultText } from "@regenic/domain";
import type {
  ExecutorRunHandle,
  ResultEnvelope,
  Transcript,
  WorkRun,
  WorkRunStatus,
} from "@regenic/domain";

export const DEFAULT_WORK_REAP_STALE_MS = 3 * 60 * 1000;
export const WORK_REAP_LOG_EVERY_MS = 60 * 1000;
export const WORK_REAP_FOLLOW_COOLDOWN_MS = 30 * 1000;

export function workReapStaleMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.REGENIC_WORK_REAP_STALE_MS);
  if (Number.isFinite(raw) && raw >= 30_000) {
    return Math.floor(raw);
  }
  return DEFAULT_WORK_REAP_STALE_MS;
}

export function workAgeMs(createdAt: string, now: number): number {
  const at = Date.parse(createdAt);
  return Number.isFinite(at) ? Math.max(0, now - at) : 0;
}

export function isStaleWork(
  createdAt: string,
  now: number,
  staleMs: number = DEFAULT_WORK_REAP_STALE_MS,
): boolean {
  return workAgeMs(createdAt, now) >= staleMs;
}

export interface InboxTurnRow {
  status: boolean;
  /** `state` is a native boundary. A turn number alone leaves it unset. */
  turn?: { state?: "open" | "ended"; ok?: boolean; reason?: string; index?: number; synthetic?: true };
  activity?: string;
  text?: string;
  /** Assistant speech. A user prompt or a status line is not an answer. */
  assistant?: boolean;
  /** Prompt id copied from the source event. */
  requestId?: string;
  /** Native host turn number. Absent on a synthesized heartbeat. */
  turnIndex?: number;
  /** Synthesized open marker. Not a turn boundary. */
  synthetic?: boolean;
}

export interface InboxTurnScan {
  liveTurn?: "open" | "ended";
  liveActivity?: string;
  liveOk?: boolean;
  inboxEnded: boolean;
  endedOk?: boolean;
  endedReason?: string;
  endedSummary?: string;
  /** A scanned row carried a prompt id or a native turn number. */
  identitySeen?: boolean;
  /** The stored prompt's own turn/end was in the rows. */
  boundEnded?: boolean;
  /**
   * The turn ended, but later assistant text is not a verified result.
   * A partial page can also set this so an unfinished queue is not projected.
   */
  boundUnresolved?: boolean;
  boundOk?: boolean;
  boundReason?: string;
  boundSummary?: string;
}

/**
 * Newest-first rows. Live is the latest thread_status; any ended status can reap.
 * An empty turn/end uses only the assistant line with no status between them.
 * A later line, past a heartbeat, belongs to the next turn.
 */
export function scanInboxTurns(
  rows: readonly InboxTurnRow[],
  options?: { promptRequestId?: string },
): InboxTurnScan {
  const live = rows.find((row) => row.status) ?? rows[0];
  let ended: InboxTurnRow | undefined;
  for (const row of rows) {
    if (row.status && row.turn?.state === "ended") {
      ended = row;
      break;
    }
  }
  const requestId = options?.promptRequestId?.trim();
  const bound = requestId ? resolveBoundPrompt(rows, requestId) : undefined;
  return {
    liveTurn: live?.turn?.state,
    liveActivity: live?.activity,
    liveOk: live?.turn?.ok,
    inboxEnded: Boolean(ended),
    endedOk: ended?.turn?.ok,
    endedReason: ended?.turn?.reason,
    endedSummary: reapSummary(rows, ended),
    identitySeen: rows.some((row) => row.requestId !== undefined || row.turnIndex !== undefined),
    ...(bound
      ? {
          boundEnded: bound.ended,
          ...(bound.unresolved ? { boundUnresolved: true } : {}),
          boundOk: bound.ok,
          boundReason: bound.reason,
          boundSummary: bound.summary,
        }
      : {}),
  };
}

export interface BoundPrompt {
  ended: boolean;
  /** The turn ended, but no assistant line is enclosed by it or tagged with its number. */
  unresolved?: boolean;
  ok?: boolean;
  reason?: string;
  summary?: string;
}

/**
 * Newest-first rows. A prompt completes only when one native turn holds that
 * request id and no other, and that turn has ended.
 *
 * A request seen while no turn is open is queued for the next native turn.
 * A closed turn is not carried forward. Two request ids in one turn, including
 * two ids queued ahead of it, attribute the answer to neither. A synthesized
 * heartbeat is not a turn.
 */
export function resolveBoundPrompt(rows: readonly InboxTurnRow[], requestId: string): BoundPrompt {
  const chronological = [...rows].reverse();
  let open: { index: number; startAt: number; ids: Set<string> } | undefined;
  let pending: string[] = [];
  let match: { startAt: number; endAt: number; row: InboxTurnRow } | undefined;
  let matches = 0;
  chronological.forEach((row, index) => {
    if (row.synthetic) return;
    if (row.status && row.turn?.state === "open" && row.turnIndex !== undefined) {
      open = { index: row.turnIndex, startAt: index, ids: new Set(pending) };
      pending = [];
      return;
    }
    if (open && row.status && row.turn?.state === "ended" && row.turnIndex === open.index) {
      if (open.ids.size === 1 && open.ids.has(requestId)) {
        matches += 1;
        match = { startAt: open.startAt, endAt: index, row };
      }
      open = undefined;
      return;
    }
    if (!row.requestId) return;
    if (open) open.ids.add(row.requestId);
    else pending.push(row.requestId);
  });
  if (matches !== 1 || !match) return { ended: false };
  const texts = attributedTurnText(chronological, match.startAt, match.endAt, match.row.turnIndex);
  // No verified line yet. Stay open so a later poll can append one. Do not seal empty.
  if (texts.length === 0) return { ended: false, unresolved: true };
  return {
    ended: true,
    ok: match.row.turn?.ok !== false,
    ...(match.row.turn?.reason ? { reason: match.row.turn.reason } : {}),
    summary: texts.join("\n\n"),
  };
}

/**
 * Older pages cannot change the binding only after the queue in front of the
 * owning turn is closed by an earlier turn/end. A start that is the oldest
 * row in this window may still have a queued request on the previous page.
 */
export function boundPromptLocated(rows: readonly InboxTurnRow[], requestId: string): boolean {
  let openIndex: number | undefined;
  let priorEnd = false;
  let queueClosed = false;
  let sawInside = false;
  let queuedAfterEnd = false;
  for (const row of [...rows].reverse()) {
    if (row.synthetic) continue;
    if (row.status && row.turn?.state === "open" && row.turnIndex !== undefined) {
      queueClosed = priorEnd;
      priorEnd = false;
      if (queuedAfterEnd && queueClosed) return true;
      openIndex = row.turnIndex;
      continue;
    }
    if (row.status && row.turn?.state === "ended" && row.turnIndex !== undefined) {
      if (openIndex === row.turnIndex) {
        if (sawInside && queueClosed) return true;
        openIndex = undefined;
        sawInside = false;
        queueClosed = false;
      }
      if (openIndex === undefined) priorEnd = true;
      continue;
    }
    if (row.requestId !== requestId) continue;
    if (openIndex !== undefined) {
      sawInside = true;
      if (queueClosed) return true;
      continue;
    }
    if (priorEnd) queuedAfterEnd = true;
  }
  return (sawInside && queueClosed) || queuedAfterEnd;
}

/**
 * Text inside the turn is enclosed by its start and end.
 * Text after the end counts only when it carries that same turn number.
 * A line with no turn number is left out. An ended turn with no verified
 * line stays open for a later poll.
 */
function attributedTurnText(
  rows: readonly InboxTurnRow[],
  startAt: number,
  endAt: number,
  turnIndex: number | undefined,
): string[] {
  const texts: string[] = [];
  for (let index = startAt + 1; index < endAt; index += 1) {
    const text = assistantLine(rows[index]);
    if (text) texts.push(text);
  }
  for (let index = endAt + 1; index < rows.length; index += 1) {
    const row = rows[index];
    if (!row || row.synthetic) continue;
    if (row.status && row.turn?.state === "open" && row.turnIndex !== undefined) break;
    if (turnIndex === undefined || row.turnIndex !== turnIndex) continue;
    const text = assistantLine(row);
    if (text) texts.push(text);
  }
  return texts;
}

function assistantLine(row: InboxTurnRow | undefined): string | undefined {
  if (!row || row.status || row.assistant !== true) return undefined;
  return row.text?.trim() || undefined;
}

const PROMPT_REQUEST_ID = "prompt_request_id";
const EFFECTIVE_PROMPT_REQUEST_ID = "effective_prompt_request_id";

export function promptRequestIdOf(checkpoint: WorkRun["checkpoint"]): string | undefined {
  return visibleRequestId(checkpoint?.[PROMPT_REQUEST_ID]);
}

/** Last request the executor accepted. A pending steer does not replace it. */
export function effectivePromptRequestIdOf(checkpoint: WorkRun["checkpoint"]): string | undefined {
  return visibleRequestId(checkpoint?.[EFFECTIVE_PROMPT_REQUEST_ID]) ?? promptRequestIdOf(checkpoint);
}

export function withEffectivePromptRequestId(
  checkpoint: WorkRun["checkpoint"],
  requestId: string,
): WorkRun["checkpoint"] {
  return { ...checkpoint, [EFFECTIVE_PROMPT_REQUEST_ID]: requestId };
}

function visibleRequestId(value: unknown): string | undefined {
  return typeof value === "string" && /^[\x21-\x7e]{1,128}$/.test(value) ? value : undefined;
}

/**
 * A sealed run with no answer stays unresolved.
 * The stored session is the reference. This does not copy text into the result,
 * does not change the terminal status, and does not start another attempt.
 * A run that never declared unproven output, and has no stored request id, is left alone.
 */
export function sealedEmptySourceItem(
  run: WorkRun,
  holdsUnproven: boolean,
): { kind: "source"; body: Record<string, unknown> } | null {
  if (run.status !== "completed" && run.status !== "failed") return null;
  if (resultText(run.result)) return null;
  const thread = run.agent_thread_id?.trim();
  if (!thread) return null;
  const requestId = promptRequestIdOf(run.checkpoint);
  if (!holdsUnproven && !requestId) return null;
  return {
    kind: "source",
    body: {
      thread_id: thread,
      output: "unresolved",
      ...(requestId ? { request_id: requestId } : {}),
    },
  };
}

const EVENT_ID = /^[\x21-\x7e]{1,128}$/;

export interface SealedRunScope {
  id: string;
  status: string;
  threadId: string;
  requestId: string;
  source?: string;
}

/** Use the same qualified thread identity as the inbox and executor handle. */
export function eventSessionId(event: {
  external_id?: string;
  thread_id?: string;
  source?: string;
}): string | undefined {
  const source = event.source?.trim();
  const thread = event.thread_id?.trim();
  if (thread) return !source || thread.startsWith(source + ":") ? thread : undefined;
  const external = event.external_id?.trim();
  return source && external ? conversationId(source, external) : undefined;
}

/**
 * One sealed run owns this session and request.
 * The same request in another session stays available for that session.
 * Two runs in one session with the same request own nothing.
 * A source on both sides must agree. A missing source does not invent one.
 */
export function matchScopedRun(
  runs: readonly SealedRunScope[],
  message: { requestId?: string; sessionId?: string; source?: string },
): SealedRunScope | null {
  const requestId = message.requestId?.trim();
  const sessionId = message.sessionId?.trim();
  if (!requestId || !sessionId) return null;
  const source = message.source?.trim();
  const hits = runs.filter((run) => {
    if (run.status !== "completed" && run.status !== "failed") return false;
    if (run.requestId !== requestId || run.threadId.trim() !== sessionId) return false;
    if (run.source && source && run.source !== source) return false;
    return true;
  });
  return hits.length === 1 ? hits[0] : null;
}

export interface SealedScanCursor {
  afterId?: string;
  done: boolean;
}

/**
 * One history read per source thread and cursor.
 * Runs that already share a position share the page. A run that seals later
 * keeps its own start, so an advanced cursor does not skip its older messages.
 * Finished runs are not read again.
 */
export function sealedThreadReads(
  scopes: readonly SealedRunScope[],
  scans: ReadonlyMap<string, SealedScanCursor>,
): Array<{ threadId: string; source?: string; afterId?: string; runIds: string[] }> {
  const groups = new Map<string, { threadId: string; source?: string; afterId?: string; runIds: string[] }>();
  for (const scope of scopes) {
    const scan = scans.get(scope.id);
    if (scan?.done) continue;
    const afterId = scan?.afterId;
    const key = `${scope.source ?? ""}\n${scope.threadId}\n${afterId ?? ""}`;
    const found = groups.get(key);
    if (found) {
      found.runIds.push(scope.id);
      continue;
    }
    groups.set(key, {
      threadId: scope.threadId,
      ...(scope.source ? { source: scope.source } : {}),
      ...(afterId ? { afterId } : {}),
      runIds: [scope.id],
    });
  }
  return [...groups.values()];
}

/**
 * Where a sealed-run scan continues, and whether this page was the last.
 * A short page is finished. The caller stores `afterId` and resumes there.
 */
export function nextEvidenceCursor(
  page: readonly { id: string }[],
  limit: number,
): { afterId?: string; done: boolean } {
  const last = page[page.length - 1]?.id.trim();
  return {
    ...(last ? { afterId: last } : {}),
    done: page.length < limit,
  };
}

/** Latest stored scan position. Citations are not a position. */
export function evidenceScanAfter(
  items: readonly { body: Record<string, unknown> }[],
): string | undefined {
  let after: string | undefined;
  for (const item of items) {
    const scan = item.body.evidence_scan;
    if (!scan || typeof scan !== "object" || Array.isArray(scan)) continue;
    // A legacy reverse scan cannot certify the earlier pages of a forward scan.
    if (!("order" in scan) || scan.order !== "sequence") continue;
    const id = (scan as { after_id?: unknown }).after_id;
    if (typeof id !== "string") continue;
    const trimmed = id.trim();
    if (EVENT_ID.test(trimmed)) after = trimmed;
  }
  return after;
}

/**
 * A link from a sealed run to a message that already copied its request id
 * inside that run's session. The body cites the event and records the scope.
 * Text is not copied, the sealed status stays, and a user echo or a question
 * is not a result. A different session is not a match.
 */
export function sealedEvidenceLink(
  run: {
    status: string;
    checkpoint?: WorkRun["checkpoint"];
    agent_thread_id?: string;
    source?: string;
  },
  message: {
    eventId: string;
    requestId?: string;
    purpose?: string;
    kind?: string;
    sessionId?: string;
    source?: string;
  },
): {
  kind: "result";
  body: {
    evidence_event_ids: string[];
    association: "bound";
    request_id: string;
    thread_id: string;
    source?: string;
  };
} | null {
  if (run.status !== "completed" && run.status !== "failed") return null;
  const stored = promptRequestIdOf(run.checkpoint);
  const session = run.agent_thread_id?.trim();
  const messageSession = message.sessionId?.trim();
  if (!stored || !session || !messageSession) return null;
  if (message.requestId !== stored || messageSession !== session) return null;
  const runSource = run.source?.trim();
  const messageSource = message.source?.trim();
  if (runSource && messageSource && runSource !== messageSource) return null;
  if (message.kind !== "assistant" || message.purpose !== "message") return null;
  const eventId = message.eventId.trim();
  if (!EVENT_ID.test(eventId)) return null;
  return {
    kind: "result",
    body: {
      evidence_event_ids: [eventId],
      association: "bound",
      request_id: stored,
      thread_id: session,
      ...(runSource && messageSource ? { source: runSource } : {}),
    },
  };
}

export function withPromptRequestId(
  checkpoint: WorkRun["checkpoint"],
  requestId: string,
): WorkRun["checkpoint"] {
  return { ...checkpoint, [PROMPT_REQUEST_ID]: requestId };
}

/**
 * The request id is core-owned. An executor checkpoint may replace executor
 * state, and then the stored id is put back. An executor id is never adopted.
 * A checkpoint that carries no other state does not update the stored one.
 */
export function mergeRunCheckpoint(
  saved: WorkRun["checkpoint"],
  next: WorkRun["checkpoint"],
): WorkRun["checkpoint"] | undefined {
  if (!next) return undefined;
  const {
    [PROMPT_REQUEST_ID]: _incoming,
    [EFFECTIVE_PROMPT_REQUEST_ID]: _incomingEffective,
    ...rest
  } = next;
  if (Object.keys(rest).length === 0) return undefined;
  const owned = promptRequestIdOf(saved);
  const effective = visibleRequestId(saved?.[EFFECTIVE_PROMPT_REQUEST_ID]);
  return {
    ...rest,
    ...(owned ? { [PROMPT_REQUEST_ID]: owned } : {}),
    ...(effective ? { [EFFECTIVE_PROMPT_REQUEST_ID]: effective } : {}),
  };
}

function reapSummary(
  rows: readonly InboxTurnRow[],
  ended: InboxTurnRow | undefined,
): string | undefined {
  const own = ended?.text?.trim();
  if (own || !ended) return own || undefined;
  return adjacentAssistant(rows, rows.indexOf(ended));
}

/** The utterance that arrived with this turn/end, on either side, before the next status. */
function adjacentAssistant(rows: readonly InboxTurnRow[], endedIndex: number): string | undefined {
  for (let i = endedIndex - 1; i >= 0; i -= 1) {
    const row = rows[i];
    if (row.status) break;
    const text = assistantText(row);
    if (text) return text;
  }
  for (let i = endedIndex + 1; i < rows.length; i += 1) {
    const row = rows[i];
    if (row.status) break;
    const text = assistantText(row);
    if (text) return text;
  }
  return undefined;
}

function assistantText(row: InboxTurnRow): string | undefined {
  if (row.status || row.assistant !== true) return undefined;
  return row.text?.trim() || undefined;
}

export function shouldForceReap(input: {
  handleStatus: WorkRunStatus;
  inboxEnded: boolean;
  /** A stored request id is not a session-end watermark. */
  requestBound?: boolean;
}): boolean {
  if (input.requestBound) return false;
  return input.handleStatus === "running" && input.inboxEnded;
}

export function handleFromInboxEnd(
  run: Pick<WorkRun, "id" | "external_run_id" | "agent_thread_id" | "result">,
  scan: InboxTurnScan,
  transcript?: Transcript | null,
): ExecutorRunHandle {
  const ok = scan.endedOk !== false;
  const endedReason = scan.endedReason?.trim() || "";
  const spoken = scan.endedSummary?.trim() || "";
  const visible = transcript?.kind === "assistant" ? transcript.text?.trim() || "" : "";
  // A failed turn's visible text may be the user's prompt. The end reason is
  // the failure, unless the assistant already said what went wrong.
  const summary = ok
    ? spoken || transcript?.text?.trim() || resultText(run.result) || ""
    : spoken || visible || endedReason || resultText(run.result) || "";
  const status = ok ? "completed" : "failed";
  const reason = endedReason || summary;
  const result: ResultEnvelope | undefined = !summary
    ? normalizeResult(run.result ?? (reason ? { summary: reason } : undefined), status)
    : ok
      ? { summary, kind: "message" }
      : { summary, kind: "error", reason };
  return {
    external_run_id: run.external_run_id ?? run.id,
    agent_thread_id: run.agent_thread_id,
    status,
    result,
    transcript: transcript ?? {
      kind: "system",
      text: summary || undefined,
      turn: { state: "ended", ok, reason: scan.endedReason },
    },
  };
}

/**
 * Inbox text is not a proven result. The kernel does not seal a run from it.
 * A matching window can still be described by `resolveBoundPrompt`; that
 * description is not an observation.
 */
export function answerFromBoundTurn(
  _run: Pick<WorkRun, "id" | "external_run_id" | "agent_thread_id">,
  _scan: InboxTurnScan,
): ExecutorRunHandle | undefined {
  return undefined;
}

/**
 * A stored request id stays unresolved until the executor sets `output_proven`.
 * An already terminal run keeps its stored status and result.
 */
export function holdUnprovenRequest(
  run: Pick<WorkRun, "checkpoint" | "status" | "result" | "prompts" | "agent_thread_id" | "external_run_id">,
  handle: ExecutorRunHandle,
): ExecutorRunHandle {
  if (!promptRequestIdOf(run.checkpoint)) return handle;
  if (run.status === "completed" || run.status === "failed" || run.status === "cancelled") {
    return {
      external_run_id: handle.external_run_id,
      agent_thread_id: handle.agent_thread_id ?? run.agent_thread_id,
      status: run.status,
      ...(run.result ? { result: run.result } : {}),
      ...(run.prompts ? { prompts: run.prompts } : {}),
    };
  }
  if (handle.output_proven === true) return handle;
  if (handle.request_closed === true
    && (handle.status === "completed" || handle.status === "failed" || handle.status === "cancelled")) {
    return handle;
  }
  if (handle.status !== "completed" && handle.status !== "failed") return handle;
  return {
    external_run_id: handle.external_run_id,
    agent_thread_id: handle.agent_thread_id ?? run.agent_thread_id,
    status: "running",
    ...(handle.prompts ? { prompts: handle.prompts } : {}),
    ...(handle.prompt_updates ? { prompt_updates: handle.prompt_updates } : {}),
  };
}

/**
 * Inbox text does not complete a request. Executor completed/failed without
 * `output_proven` stays running and does not replace the stored checkpoint.
 */
export function observationForBoundPrompt(
  run: Pick<WorkRun, "id" | "external_run_id" | "agent_thread_id">,
  handle: ExecutorRunHandle,
  scan: InboxTurnScan,
): ExecutorRunHandle {
  if (scan.boundUnresolved === true && handle.status !== "waiting_human") {
    return {
      external_run_id: handle.external_run_id,
      agent_thread_id: handle.agent_thread_id ?? run.agent_thread_id,
      status: "running",
      ...(handle.prompts ? { prompts: handle.prompts } : {}),
      ...(handle.prompt_updates ? { prompt_updates: handle.prompt_updates } : {}),
    };
  }
  const bound = answerFromBoundTurn(run, scan);
  if (bound) return bound;
  if (handle.status !== "completed" && handle.status !== "failed") return handle;
  return {
    external_run_id: handle.external_run_id,
    agent_thread_id: handle.agent_thread_id ?? run.agent_thread_id,
    status: "running",
  };
}

/**
 * Close from an ended inbox row only when it has text a person can read.
 * An empty turn/end while the session is still heartbeating stays running,
 * so the later answer is not sealed away.
 */
export function answerFromInboxEnd(
  run: Pick<WorkRun, "id" | "external_run_id" | "agent_thread_id" | "result">,
  scan: InboxTurnScan,
  transcript?: Transcript | null,
): ExecutorRunHandle | undefined {
  const closed = handleFromInboxEnd(run, scan, transcript);
  if (!resultText(closed.result)) return undefined;
  return closed;
}
