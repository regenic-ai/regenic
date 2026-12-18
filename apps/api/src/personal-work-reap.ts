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
  turn?: { state: "open" | "ended"; ok?: boolean; reason?: string };
  activity?: string;
  text?: string;
  /** Assistant speech. A user prompt or a status line is not an answer. */
  assistant?: boolean;
}

export interface InboxTurnScan {
  liveTurn?: "open" | "ended";
  liveActivity?: string;
  liveOk?: boolean;
  inboxEnded: boolean;
  endedOk?: boolean;
  endedReason?: string;
  endedSummary?: string;
}

/**
 * Newest-first rows. Live is the latest thread_status; any ended status can reap.
 * An empty turn/end uses only the assistant line with no status between them.
 * A later line, past a heartbeat, belongs to the next turn.
 */
export function scanInboxTurns(rows: readonly InboxTurnRow[]): InboxTurnScan {
  const live = rows.find((row) => row.status) ?? rows[0];
  let ended: InboxTurnRow | undefined;
  for (const row of rows) {
    if (row.status && row.turn?.state === "ended") {
      ended = row;
      break;
    }
  }
  return {
    liveTurn: live?.turn?.state,
    liveActivity: live?.activity,
    liveOk: live?.turn?.ok,
    inboxEnded: Boolean(ended),
    endedOk: ended?.turn?.ok,
    endedReason: ended?.turn?.reason,
    endedSummary: reapSummary(rows, ended),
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
