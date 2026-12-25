import type { PromptAnswerItem, RunAnswerRequest, ThreadPrompt } from "@regenic/domain";
import { PersonalConnectorError } from "./personal-errors";

const REQUEST_ID = /^[^\s]{1,128}$/;
const QUESTION_ID = /^q_[0-9a-f]{24}$/;

export interface ParsedRunAnswer {
  questionId: string;
  clientRequestId: string;
  answers: PromptAnswerItem[];
}

export interface RunAnswerView {
  run_id: string;
  client_request_id: string;
  question_id: string;
  prompt_id: string;
  status: "accepted" | "rejected" | "checking";
  created_at: string;
  updated_at: string;
}

export function parseRunAnswer(body: unknown): ParsedRunAnswer {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw invalid("Answer request must be an object");
  }
  const record = body as Record<string, unknown>;
  if (typeof record.question_id !== "string" || !QUESTION_ID.test(record.question_id)) {
    throw invalid("question_id is invalid");
  }
  if (typeof record.client_request_id !== "string" || !REQUEST_ID.test(record.client_request_id)) {
    throw invalid("client_request_id is invalid");
  }
  if (!Array.isArray(record.answers) || record.answers.length < 1 || record.answers.length > 32) {
    throw invalid("answers must be a non-empty list");
  }
  const seen = new Set<string>();
  const answers = record.answers.map((item) => parseAnswerItem(item, seen));
  return {
    questionId: record.question_id,
    clientRequestId: record.client_request_id,
    answers,
  };
}

export function runAnswerView(request: RunAnswerRequest): RunAnswerView {
  return {
    run_id: request.run_id,
    client_request_id: request.client_request_id,
    question_id: request.question_id,
    prompt_id: request.prompt_id,
    status: request.status === "accepted" || request.status === "rejected"
      ? request.status
      : "checking",
    created_at: request.created_at,
    updated_at: request.updated_at,
  };
}

function parseAnswerItem(value: unknown, seen: Set<string>): PromptAnswerItem {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw invalid("Each answer must be an object");
  }
  const record = value as Record<string, unknown>;
  if (typeof record.id !== "string" || !record.id.trim() || record.id !== record.id.trim() || record.id.length > 128) {
    throw invalid("Answer id is invalid");
  }
  if (seen.has(record.id)) {
    throw invalid("Answer ids must be unique");
  }
  seen.add(record.id);
  if (!Array.isArray(record.selected) || record.selected.length > 32) {
    throw invalid("Answer selected must be a list");
  }
  const selected = record.selected.map((label) => {
    if (typeof label !== "string" || !label.trim() || label !== label.trim() || label.length > 500) {
      throw invalid("Answer option is invalid");
    }
    return label;
  });
  const custom = typeof record.custom === "string" && record.custom.trim()
    ? record.custom.trim()
    : undefined;
  if (custom && custom.length > 8_000) {
    throw invalid("Answer custom text is too long");
  }
  // An empty answer is a skip; assertAnswerFitsPrompt checks the question allows it.
  return { id: record.id, selected, ...(custom ? { custom } : {}) };
}

export function assertAnswerFitsPrompt(prompt: ThreadPrompt, answers: PromptAnswerItem[]): void {
  if (prompt.questions.some((question) => question.read_only === true || !question.id)) {
    throw invalid("This question cannot be answered because a required item has no reply id");
  }
  for (const answer of answers) {
    const question = prompt.questions.find((item) => item.id === answer.id);
    if (!question) {
      throw invalid("Answer does not match this question");
    }
    if (answer.selected.length === 0 && !answer.custom && question.allow_skip !== true) {
      throw invalid("An answer needs a selection or custom text");
    }
    if (!question.options?.length) continue;
    const labels = new Set(question.options.map((option) => option.label));
    const unknown = answer.selected.filter((label) => !labels.has(label));
    if (unknown.length > 0 && !(question.allow_custom && answer.custom)) {
      throw invalid("Answer selected an option this question does not offer");
    }
  }
}

export function answerWasRejected(error: unknown): boolean {
  const message = error instanceof Error ? error.message : "";
  if (/rejected the prompt answer/i.test(message)) return true;
  const status = /HTTP executor returned HTTP (\d+)/.exec(message);
  return status ? Number(status[1]) >= 400 && Number(status[1]) < 500 : false;
}

function invalid(message: string): PersonalConnectorError {
  return new PersonalConnectorError("invalid_config", message, 400);
}
