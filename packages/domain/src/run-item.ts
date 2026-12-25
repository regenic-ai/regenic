import { isDeepStrictEqual } from "node:util";
import {
  answerSummary,
  normalizeResult,
  type ResultEnvelope,
  type ThreadPrompt,
  type Transcript,
  type WorkRunStatus,
} from "@regenic/connector-contract";

/** What an executor reported. Not a channel message and not a chat bubble. */
export const RUN_ITEM_KINDS = ["transcript", "prompt", "result", "source"] as const;

export type RunItemKind = (typeof RUN_ITEM_KINDS)[number];

export interface RunItem {
  org_id: string;
  run_id: string;
  seq: number;
  kind: RunItemKind;
  body: Record<string, unknown>;
  created_at: string;
}

export interface PlannedRunItem {
  kind: RunItemKind;
  body: Record<string, unknown>;
}

export function runItemsFromHandle(handle: {
  transcript?: Transcript;
  prompts?: readonly ThreadPrompt[];
  prompt_updates?: readonly ThreadPrompt[];
  result?: ResultEnvelope;
  status?: WorkRunStatus;
}): PlannedRunItem[] {
  const items: PlannedRunItem[] = [];
  const transcript = transcriptBody(handle.transcript);
  if (transcript) items.push({ kind: "transcript", body: transcript });
  const prompt = promptBody(handle);
  if (prompt) items.push({ kind: "prompt", body: prompt });
  const result = resultBody(normalizeResult(handle.result, handle.status));
  if (result) items.push({ kind: "result", body: result });
  return items;
}

/** A finish the executor claimed, which this run does not treat as proven. */
export function heldSourceBody(
  threadId: string,
  claimedStatus: "completed" | "failed",
): Record<string, unknown> {
  return { thread_id: threadId, output: "unresolved", claimed_status: claimedStatus };
}

export function readHeldSource(body: unknown): {
  threadId: string;
  claimedStatus: "completed" | "failed";
} | undefined {
  if (!body || typeof body !== "object") return undefined;
  const row = body as Record<string, unknown>;
  if (row.output !== "unresolved") return undefined;
  if (row.claimed_status !== "completed" && row.claimed_status !== "failed") return undefined;
  if (typeof row.thread_id !== "string") return undefined;
  const threadId = row.thread_id.trim();
  if (!threadId) return undefined;
  return { threadId, claimedStatus: row.claimed_status };
}

/** Event ids already cited by a stored result. A scan cursor is not a citation. */
export function evidenceIdsOf(body: Record<string, unknown>): string[] {
  if (!Array.isArray(body.evidence_event_ids)) return [];
  const ids: string[] = [];
  for (const value of body.evidence_event_ids) {
    if (typeof value !== "string") continue;
    const id = value.trim();
    if (id) ids.push(id);
  }
  return ids;
}

/**
 * Deduplicate link-only citations. A later summary may cite an earlier message.
 * The check belongs inside the same write as the insert.
 * Other kinds, and a result with no event id, are unchanged.
 */
export function dropCitedEvidence(
  planned: readonly PlannedRunItem[],
  cited: ReadonlySet<string>,
): PlannedRunItem[] {
  return planned.filter((item) => {
    if (item.kind !== "result" || typeof item.body.summary === "string") return true;
    const ids = evidenceIdsOf(item.body);
    if (ids.length === 0) return true;
    return ids.every((id) => !cited.has(id));
  });
}

/** Drop a report that repeats the latest stored body of the same kind. */
export function unseenRunItems(
  latest: Partial<Record<RunItemKind, Record<string, unknown>>>,
  planned: readonly PlannedRunItem[],
): PlannedRunItem[] {
  const seen: Partial<Record<RunItemKind, Record<string, unknown>>> = { ...latest };
  const fresh: PlannedRunItem[] = [];
  for (const item of planned) {
    if (seen[item.kind] && isDeepStrictEqual(seen[item.kind], item.body)) continue;
    fresh.push(item);
    seen[item.kind] = item.body;
  }
  return fresh;
}

function transcriptBody(transcript: Transcript | undefined): Record<string, unknown> | undefined {
  if (!transcript) return undefined;
  const text = transcript.text?.trim();
  const body: Record<string, unknown> = { kind: transcript.kind };
  if (text) body.text = text;
  if (transcript.activity) body.activity = transcript.activity;
  if (transcript.turn) {
    body.turn = {
      ...(transcript.turn.state ? { state: transcript.turn.state } : {}),
      ...(transcript.turn.index === undefined ? {} : { index: transcript.turn.index }),
      ...(transcript.turn.ok === undefined ? {} : { ok: transcript.turn.ok }),
      ...(transcript.turn.reason ? { reason: transcript.turn.reason } : {}),
    };
  }
  return text || transcript.activity || transcript.turn ? body : undefined;
}

function promptBody(handle: {
  prompts?: readonly ThreadPrompt[];
  prompt_updates?: readonly ThreadPrompt[];
}): Record<string, unknown> | undefined {
  if (handle.prompts) {
    return { mode: "snapshot", prompts: handle.prompts.map(promptBodyOf) };
  }
  if (handle.prompt_updates?.length) {
    return { mode: "update", prompts: handle.prompt_updates.map(promptBodyOf) };
  }
  return undefined;
}

function promptBodyOf(prompt: ThreadPrompt): Record<string, unknown> {
  return {
    prompt_id: prompt.prompt_id,
    presentation: prompt.presentation,
    ...(prompt.title ? { title: prompt.title } : {}),
    ...(prompt.detail ? { detail: prompt.detail } : {}),
    questions: prompt.questions.map((question) => ({
      ...(question.id ? { id: question.id } : {}),
      prompt: question.prompt,
      ...(question.read_only === true ? { read_only: true } : {}),
      ...(question.options ? {
        options: question.options.map((option) => ({
          label: option.label,
          ...(option.description ? { description: option.description } : {}),
          ...(option.emphasized === true ? { emphasized: true } : {}),
        })),
      } : {}),
      ...(question.multi_select === true ? { multi_select: true } : {}),
      ...(question.allow_custom === true ? { allow_custom: true } : {}),
      ...(question.detail ? { detail: question.detail } : {}),
      ...(question.allow_skip === true ? { allow_skip: true } : {}),
    })),
  };
}

function resultBody(result: ResultEnvelope | undefined): Record<string, unknown> | undefined {
  const summary = answerSummary(result);
  if (!summary) return undefined;
  const evidence = result?.evidence_event_ids?.filter((id) => id.trim());
  return {
    summary,
    ...(evidence && evidence.length > 0 ? { evidence_event_ids: evidence } : {}),
  };
}
