import type { ExecutorRunHandle, Transcript, WorkRun, WorkRunStatus } from "@regenic/domain";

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
  turn?: { state: "open" | "ended"; ok?: boolean; reason?: string; index?: number; synthetic?: true };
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
          boundOk: bound.ok,
          boundReason: bound.reason,
          boundSummary: bound.summary,
        }
      : {}),
  };
}

export interface BoundPrompt {
  ended: boolean;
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
  const texts: string[] = [];
  for (let index = match.startAt + 1; index < match.endAt; index += 1) {
    const row = chronological[index];
    if (!row || row.status || row.assistant !== true) continue;
    const text = row.text?.trim();
    if (text) texts.push(text);
  }
  return {
    ended: true,
    ok: match.row.turn?.ok !== false,
    ...(match.row.turn?.reason ? { reason: match.row.turn.reason } : {}),
    ...(texts.length > 0 ? { summary: texts.join("\n\n") } : {}),
  };
}

/**
 * Older pages cannot change the binding once the candidate turn's start is in
 * this window. A request after a closed turn stays queued; its next start is
 * newer than this window.
 */
export function boundPromptLocated(rows: readonly InboxTurnRow[], requestId: string): boolean {
  let openIndex: number | undefined;
  let sawBoundary = false;
  let queued = false;
  for (const row of [...rows].reverse()) {
    if (row.synthetic) continue;
    if (row.status && row.turn?.state === "open" && row.turnIndex !== undefined) {
      if (queued) return true;
      openIndex = row.turnIndex;
      sawBoundary = true;
      continue;
    }
    if (
      row.status &&
      row.turn?.state === "ended" &&
      row.turnIndex !== undefined &&
      row.turnIndex === openIndex
    ) {
      openIndex = undefined;
      sawBoundary = true;
      continue;
    }
    if (row.requestId !== requestId) continue;
    if (openIndex !== undefined) return true;
    queued = true;
  }
  return queued && sawBoundary;
}

const PROMPT_REQUEST_ID = "prompt_request_id";

export function promptRequestIdOf(checkpoint: WorkRun["checkpoint"]): string | undefined {
  const value = checkpoint?.[PROMPT_REQUEST_ID];
  return typeof value === "string" && /^[\x21-\x7e]{1,128}$/.test(value) ? value : undefined;
}

export function withPromptRequestId(
  checkpoint: WorkRun["checkpoint"],
  requestId: string,
): WorkRun["checkpoint"] {
  return { ...checkpoint, [PROMPT_REQUEST_ID]: requestId };
}

export function mergeRunCheckpoint(
  saved: WorkRun["checkpoint"],
  next: WorkRun["checkpoint"],
): WorkRun["checkpoint"] | undefined {
  if (!next) return undefined;
  if (!saved) return next;
  return { ...saved, ...next };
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
  sysoutId?: string;
}): boolean {
  // DSH's thread identifies a session, not a run or a prompt turn. An older
  // turn/end in that session cannot override the executor's running status.
  if (input.sysoutId?.startsWith("dsh:")) return false;
  return input.handleStatus === "running" && input.inboxEnded;
}

export function handleFromInboxEnd(
  run: Pick<WorkRun, "id" | "external_run_id" | "agent_thread_id" | "result">,
  scan: InboxTurnScan,
  transcript?: Transcript | null,
): ExecutorRunHandle {
  const summary =
    scan.endedSummary?.trim() ||
    transcript?.text?.trim() ||
    run.result?.summary?.trim() ||
    "";
  const ok = scan.endedOk !== false;
  return {
    external_run_id: run.external_run_id ?? run.id,
    agent_thread_id: run.agent_thread_id,
    status: ok ? "completed" : "failed",
    result: summary ? { summary } : run.result,
    transcript: transcript ?? {
      kind: "system",
      text: summary || undefined,
      turn: { state: "ended", ok, reason: scan.endedReason },
    },
  };
}

/**
 * Close a prompt whose own turn ended. An empty summary is that turn's result.
 * Text from another turn is not borrowed.
 */
export function answerFromBoundTurn(
  run: Pick<WorkRun, "id" | "external_run_id" | "agent_thread_id">,
  scan: InboxTurnScan,
): ExecutorRunHandle | undefined {
  if (scan.boundEnded !== true) return undefined;
  const summary = scan.boundSummary?.trim() ?? "";
  const ok = scan.boundOk !== false;
  return {
    external_run_id: run.external_run_id ?? run.id,
    agent_thread_id: run.agent_thread_id,
    status: ok ? "completed" : "failed",
    result: { summary },
    transcript: {
      kind: "system",
      text: summary || undefined,
      turn: {
        state: "ended",
        ok,
        ...(scan.boundReason ? { reason: scan.boundReason } : {}),
      },
    },
  };
}

/**
 * A stored request id completes only from its own ended turn.
 * Executor completed/failed without that proof stays running. Missing
 * identity is not evidence, and it does not replace the stored checkpoint.
 */
export function observationForBoundPrompt(
  run: Pick<WorkRun, "id" | "external_run_id" | "agent_thread_id">,
  handle: ExecutorRunHandle,
  scan: InboxTurnScan,
): ExecutorRunHandle {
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
  if (!closed.result?.summary?.trim()) return undefined;
  return closed;
}
