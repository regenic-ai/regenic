import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { PromptAnswerItem, ThreadPrompt } from "@regenic/connector-contract";

/** Stored states. `claimed` and `uncertain` are both unfinished to callers. */
export const RUN_ANSWER_STATUSES = [
  "claimed",
  "accepted",
  "rejected",
  "uncertain",
] as const;

export type RunAnswerStatus = (typeof RUN_ANSWER_STATUSES)[number];

/** Statuses that still own the question, so a second key cannot submit it. */
export const OPEN_RUN_ANSWER_STATUSES = [
  "claimed",
  "accepted",
  "uncertain",
] as const satisfies readonly RunAnswerStatus[];

export interface RunAnswerRequest {
  org_id: string;
  run_id: string;
  client_request_id: string;
  question_id: string;
  prompt_id: string;
  question_version: string;
  answers: PromptAnswerItem[];
  status: RunAnswerStatus;
  detail?: string;
  created_at: string;
  updated_at: string;
}

export interface ClaimRunAnswerInput {
  org_id: string;
  run_id: string;
  client_request_id: string;
  question_id: string;
  prompt_id: string;
  question_version: string;
  answers: PromptAnswerItem[];
  now: string;
}

export type ClaimRunAnswerResult =
  | { outcome: "claimed"; request: RunAnswerRequest }
  | { outcome: "replay"; request: RunAnswerRequest }
  | { outcome: "conflict"; request: RunAnswerRequest };

export interface SettleRunAnswerInput {
  org_id: string;
  run_id: string;
  client_request_id: string;
  status: Exclude<RunAnswerStatus, "claimed">;
  detail?: string;
  now: string;
}

export interface RunQuestion {
  question_id: string;
  prompt_id: string;
  version: string;
  state: "open";
  prompt: ThreadPrompt;
}

export function runQuestionVersion(prompt: ThreadPrompt): string {
  return createHash("sha256")
    .update(JSON.stringify(canonicalPrompt(prompt)))
    .digest("hex")
    .slice(0, 16);
}

/** One closed occurrence of a prompt body. The next appearance uses the next epoch. */
export function questionBodyKey(prompt: ThreadPrompt): string {
  return `${prompt.prompt_id}\0${runQuestionVersion(prompt)}`;
}

/**
 * Stable while this occurrence stays open. A content change, or the same body
 * coming back after it was closed, gets a new id.
 */
export function runQuestionId(runId: string, prompt: ThreadPrompt, epoch = 0): string {
  const version = runQuestionVersion(prompt);
  return `q_${createHash("sha256")
    .update(`${runId}\0${prompt.prompt_id}\0${version}\0${epoch}`)
    .digest("hex")
    .slice(0, 24)}`;
}

export function nextQuestionEpochs(
  previous: Readonly<Record<string, number>> | undefined,
  previousPrompts: readonly ThreadPrompt[] | undefined,
  nextPrompts: readonly ThreadPrompt[] | undefined,
): Record<string, number> | undefined {
  const epochs: Record<string, number> = { ...(previous ?? {}) };
  const nextKeys = new Set((nextPrompts ?? []).map(questionBodyKey));
  const closed = new Set<string>();
  for (const prompt of previousPrompts ?? []) {
    const key = questionBodyKey(prompt);
    if (nextKeys.has(key) || closed.has(key)) continue;
    closed.add(key);
    epochs[key] = (epochs[key] ?? 0) + 1;
  }
  if (closed.size === 0) return previous;
  return epochs;
}

export function openRunQuestions(run: {
  id: string;
  prompts?: readonly ThreadPrompt[];
  question_epochs?: Readonly<Record<string, number>>;
}): RunQuestion[] {
  return (run.prompts ?? []).map((prompt) => ({
    question_id: runQuestionId(
      run.id,
      prompt,
      run.question_epochs?.[questionBodyKey(prompt)] ?? 0,
    ),
    prompt_id: prompt.prompt_id,
    version: runQuestionVersion(prompt),
    state: "open",
    prompt,
  }));
}

export function sameRunAnswerBody(
  request: Pick<RunAnswerRequest, "question_id" | "prompt_id" | "question_version" | "answers">,
  input: Pick<ClaimRunAnswerInput, "question_id" | "prompt_id" | "question_version" | "answers">,
): boolean {
  return request.question_id === input.question_id
    && request.prompt_id === input.prompt_id
    && request.question_version === input.question_version
    && isDeepStrictEqual(request.answers, input.answers);
}

function canonicalPrompt(prompt: ThreadPrompt): unknown {
  return {
    presentation: prompt.presentation,
    title: prompt.title ?? null,
    detail: prompt.detail ?? null,
    questions: prompt.questions.map((question) => ({
      id: question.id ?? null,
      prompt: question.prompt,
      read_only: question.read_only === true,
      options: question.options?.map((option) => ({
        label: option.label,
        description: option.description ?? null,
        emphasized: option.emphasized === true,
      })) ?? null,
      multi_select: question.multi_select === true,
      allow_custom: question.allow_custom === true,
      detail: question.detail ?? null,
      allow_skip: question.allow_skip === true,
    })),
  };
}
