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

/** Stable for one run, one executor prompt, and one question body. */
export function runQuestionId(runId: string, prompt: ThreadPrompt): string {
  const version = runQuestionVersion(prompt);
  return `q_${createHash("sha256")
    .update(`${runId}\0${prompt.prompt_id}\0${version}`)
    .digest("hex")
    .slice(0, 24)}`;
}

export function openRunQuestions(run: {
  id: string;
  prompts?: readonly ThreadPrompt[];
}): RunQuestion[] {
  return (run.prompts ?? []).map((prompt) => ({
    question_id: runQuestionId(run.id, prompt),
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
      id: question.id,
      prompt: question.prompt,
      options: question.options?.map((option) => ({
        label: option.label,
        description: option.description ?? null,
        emphasized: option.emphasized === true,
      })) ?? null,
      multi_select: question.multi_select === true,
      allow_custom: question.allow_custom === true,
    })),
  };
}
