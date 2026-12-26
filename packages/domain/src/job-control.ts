import type {
  AttachMode,
  InferiorRef,
  Transcript,
  WaitStatus,
} from "@regenic/connector-contract";
import type { MessageKind, MessageTurn } from "./message-contract";
import type { ThreadPrompt } from "./thread-surface";
import {
  isActiveWorkStatus,
  type WorkItem,
  type WorkRunStatus,
} from "./work";

export type { AttachMode, InferiorRef, Transcript, WaitStatus };
export { waitFromAbsentee } from "@regenic/connector-contract";

type InboxSpeechRow = {
  event: { operation: string; record_class?: string };
  decision: { reason_codes: readonly string[] };
};

/** Thread lifecycle rows. Speech and tool activity are not one of these. */
export function isInboxThreadStatus(row: InboxSpeechRow): boolean {
  return row.decision.reason_codes.includes("thread_status") || row.event.record_class === "status";
}

/**
 * A chat line. Status and activity stay off this face even when they are newer.
 * `record_class` covers a stored event whose disposition omitted the reason code.
 */
export function isInboxSpeech(row: InboxSpeechRow): boolean {
  if (isInboxThreadStatus(row)) return false;
  if (row.decision.reason_codes.includes("activity")) return false;
  const recordClass = row.event.record_class;
  return recordClass !== "activity" && recordClass !== "status";
}

/**
 * Live wait face is the latest thread_status, not the latest speech.
 * DSH often emits turn/end and an assistant row at the same stamp.
 */
export function pickAbsenteeInboxRows<T extends InboxSpeechRow>(
  items: readonly T[],
): { live?: T; visible?: T } {
  const newest = [...items]
    .reverse()
    .filter((row) => row.event.operation !== "tombstone");
  const live =
    newest.find((row) => isInboxThreadStatus(row)) ??
    newest.find((row) => isInboxSpeech(row));
  const visible = newest.find((row) => isInboxSpeech(row));
  return { live, visible };
}

/**
 * Latest sysout face for absentee wait. Speech is not exit. A leftover
 * `thread_status` row without an open turn or working bit is not invented
 * working — fall through to the visible body and stay running until
 * `turn/end` or dismiss.
 */
export function transcriptFromAbsenteeLive(input: {
  liveKind?: MessageKind;
  liveActivity?: string;
  liveTurn?: MessageTurn;
  /** Source time of the status row. Same clock as `visibleAt`. */
  liveAt?: string;
  visibleKind?: MessageKind;
  visibleText?: string;
  visibleActivity?: string;
  visibleAt?: string;
}): Transcript {
  if (input.liveTurn?.state === "open" || input.liveActivity === "working") {
    return {
      kind: input.liveKind ?? "system",
      activity: "working",
      turn: { state: "open" },
    };
  }
  // A user line newer than the end is a prompt sent after that turn,
  // such as a client-tool result. The end does not answer it.
  const staleEnd = input.liveTurn?.state === "ended"
    && input.visibleKind === "user"
    && Boolean(input.liveAt && input.visibleAt && input.visibleAt > input.liveAt);
  if (input.liveTurn?.state === "ended" && !staleEnd) {
    return {
      kind: input.visibleKind ?? "system",
      text: input.visibleText,
      turn: input.liveTurn,
    };
  }
  return {
    kind: input.visibleKind ?? "system",
    text: input.visibleText,
    activity: input.visibleActivity,
  };
}

export function waitFromTranscript(input: {
  prompts: ThreadPrompt[];
  transcript: Transcript | null;
}): WaitStatus {
  if (input.prompts.length > 0) {
    return {
      state: "waiting_human",
      prompts: input.prompts,
      transcript: input.transcript ?? undefined,
    };
  }
  return { state: "running", transcript: input.transcript ?? undefined };
}

export function runStatusFromWait(wait: WaitStatus): WorkRunStatus {
  if (wait.state === "waiting_human") {
    return "waiting_human";
  }
  if (wait.state === "exited") {
    return wait.ok ? "completed" : "failed";
  }
  return "running";
}

/**
 * Session face: one foreground job, like tcsetpgrp.
 * Identity stays on the job; the session only points at the current one.
 */
export function currentJobOnSession(
  items: readonly WorkItem[],
  threadId: string,
): WorkItem | undefined {
  const onSession = items.filter((item) => item.thread_id === threadId);
  const active = onSession.filter((item) => isActiveWorkStatus(item.status));
  const pool = active.length > 0 ? active : onSession;
  return [...pool].sort(byJobForeground)[0];
}

function byJobForeground(left: WorkItem, right: WorkItem): number {
  if (left.created_at !== right.created_at) {
    return left.created_at < right.created_at ? 1 : -1;
  }
  return left.id < right.id ? 1 : -1;
}
