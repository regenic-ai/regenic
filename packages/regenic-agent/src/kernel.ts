import type { ExecutorChoice } from "./capabilities";

/**
 * The only module that knows the kernel's HTTP paths.
 * Everything else talks to KernelPort.
 */

export interface RunQuestion {
  question_id: string;
  prompt: string;
  options: string[];
  items: Array<{ id: string; prompt: string; options: string[]; multi: boolean; custom: boolean }>;
}

export interface RunSnapshot {
  run_id: string;
  chain_id: string;
  executor_id: string;
  status: string;
  remote_stop?: string;
  summary?: string;
  questions: RunQuestion[];
}

export interface StartRunInput {
  chainId: string;
  executorId: string;
  task: string;
  clientRequestId: string;
  /** Ask the kernel to reuse the previous agent session on this chain. */
  continue?: boolean;
}

export interface AnswerInput {
  questionId: string;
  clientRequestId: string;
  answers: Array<{ id: string; selected: string[]; custom?: string }>;
}

export interface AnswerReceipt {
  status: "accepted" | "rejected" | "checking";
}

export interface SteerInput {
  text: string;
  clientRequestId: string;
}

export interface InputReceipt {
  status: "delivered" | "rejected" | "checking";
}

export interface RunItemView {
  seq: number;
  kind: string;
  body: Record<string, unknown>;
}

export interface ReplyRequest {
  threadId: string;
  text: string;
  clientRequestId: string;
}

export interface KernelPort {
  listExecutors(): Promise<ExecutorChoice[]>;
  startRun(input: StartRunInput): Promise<RunSnapshot>;
  getRun(runId: string): Promise<RunSnapshot>;
  listItems(runId: string, after: number): Promise<{ items: RunItemView[]; cursor: number }>;
  stopRun(runId: string): Promise<RunSnapshot>;
  answerRun(runId: string, input: AnswerInput): Promise<AnswerReceipt>;
  getAnswer(runId: string, clientRequestId: string): Promise<AnswerReceipt | null>;
  steerRun(runId: string, input: SteerInput): Promise<InputReceipt>;
  getInput(runId: string, clientRequestId: string): Promise<InputReceipt | null>;
  sendReply(input: ReplyRequest): Promise<{ accepted: true }>;
}

export class KernelRequestError extends Error {
  constructor(
    readonly httpStatus: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "KernelRequestError";
  }
}

const APP_ID = "regenic.agent";

export function createHttpKernel(options: {
  origin: string;
  personalKey: string;
  fetch?: typeof fetch;
}): KernelPort {
  const origin = options.origin.replace(/\/$/, "");
  const request = options.fetch ?? fetch;
  return {
    listExecutors: async () => {
      const body = await call(request, origin, options.personalKey, "GET", "/v1/me/executors");
      const rows = Array.isArray(body) ? body : [];
      return rows.flatMap((row) => {
        const choice = choiceFrom(row);
        return choice ? [choice] : [];
      });
    },
    startRun: async (input) => {
      const body = await call(request, origin, options.personalKey, "POST", "/v1/me/runs", {
        app_id: APP_ID,
        chain_id: input.chainId,
        executor_id: input.executorId,
        mode: "interactive",
        task: input.task,
        deliver: { kind: "none" },
        client_request_id: input.clientRequestId,
        ...(input.continue ? { continue: true } : {}),
      });
      return snapshotFrom(body);
    },
    listItems: async (runId, after) => {
      const body = asRecord(await call(
        request,
        origin,
        options.personalKey,
        "GET",
        `/v1/me/runs/${encodeURIComponent(runId)}/items?after=${encodeURIComponent(String(after))}`,
      ));
      const items = Array.isArray(body.items) ? body.items.flatMap((item) => {
        const record = asRecord(item);
        const seq = typeof record.seq === "number" ? record.seq : Number(record.seq);
        if (!Number.isInteger(seq)) return [];
        return [{
          seq,
          kind: stringField(record.kind),
          body: asRecord(record.body),
        }];
      }) : [];
      const cursor = typeof body.cursor === "number" ? body.cursor : after;
      return { items, cursor };
    },
    getRun: async (runId) => snapshotFrom(await call(
      request, origin, options.personalKey, "GET", `/v1/me/runs/${encodeURIComponent(runId)}`,
    )),
    stopRun: async (runId) => snapshotFrom(await call(
      request, origin, options.personalKey, "POST", `/v1/me/runs/${encodeURIComponent(runId)}/stop`,
    )),
    getAnswer: async (runId, clientRequestId) => {
      try {
        const body = await call(
          request,
          origin,
          options.personalKey,
          "GET",
          `/v1/me/runs/${encodeURIComponent(runId)}/answers/${encodeURIComponent(clientRequestId)}`,
        );
        return { status: receiptStatus(body) };
      } catch (error) {
        if (error instanceof KernelRequestError && error.httpStatus === 404) return null;
        throw error;
      }
    },
    getInput: async (runId, clientRequestId) => {
      try {
        const body = await call(
          request,
          origin,
          options.personalKey,
          "GET",
          `/v1/me/runs/${encodeURIComponent(runId)}/inputs/${encodeURIComponent(clientRequestId)}`,
        );
        return { status: inputReceiptStatus(body) };
      } catch (error) {
        if (error instanceof KernelRequestError && error.httpStatus === 404) return null;
        throw error;
      }
    },
    steerRun: async (runId, input) => {
      const body = await call(
        request,
        origin,
        options.personalKey,
        "POST",
        `/v1/me/runs/${encodeURIComponent(runId)}/input`,
        { text: input.text, client_request_id: input.clientRequestId },
      );
      return { status: inputReceiptStatus(body) };
    },
    answerRun: async (runId, input) => {
      const body = await call(
        request,
        origin,
        options.personalKey,
        "POST",
        `/v1/me/runs/${encodeURIComponent(runId)}/answer`,
        {
          question_id: input.questionId,
          client_request_id: input.clientRequestId,
          answers: input.answers,
        },
      );
      return { status: receiptStatus(body) };
    },
    sendReply: async (input) => {
      await call(request, origin, options.personalKey, "POST", "/v1/me/replies", {
        thread_id: input.threadId,
        text: input.text,
        client_request_id: input.clientRequestId,
      });
      return { accepted: true };
    },
  };
}

async function call(
  request: typeof fetch,
  origin: string,
  personalKey: string,
  method: "GET" | "POST",
  path: string,
  payload?: unknown,
): Promise<unknown> {
  const response = await request(`${origin}${path}`, {
    method,
    headers: {
      accept: "application/json",
      "x-regenic-personal-key": personalKey,
      ...(payload === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  });
  const text = await response.text();
  const body = text ? JSON.parse(text) as unknown : undefined;
  if (!response.ok) {
    const record = asRecord(body);
    const error = asRecord(record.error);
    throw new KernelRequestError(
      response.status,
      typeof error.code === "string" ? error.code : "kernel_error",
      typeof error.message === "string" ? error.message : response.statusText,
    );
  }
  return body;
}

function snapshotFrom(value: unknown): RunSnapshot {
  const record = asRecord(value);
  const result = asRecord(record.result);
  return {
    run_id: stringField(record.run_id),
    chain_id: stringField(record.chain_id),
    executor_id: stringField(record.executor_id),
    status: stringField(record.status),
    ...(typeof record.remote_stop === "string" ? { remote_stop: record.remote_stop } : {}),
    ...(typeof result.summary === "string" ? { summary: result.summary } : {}),
    questions: Array.isArray(record.questions)
      ? record.questions.flatMap((item) => {
          const question = questionFrom(item);
          return question ? [question] : [];
        })
      : [],
  };
}

function questionFrom(value: unknown): RunQuestion | null {
  const record = asRecord(value);
  const questionId = stringField(record.question_id);
  const prompt = asRecord(record.prompt);
  const items = Array.isArray(prompt.questions) ? prompt.questions.flatMap((item) => {
    const question = asRecord(item);
    const id = stringField(question.id);
    if (!id) return [];
    const options = optionLabels(question.options);
    return [{
      id,
      prompt: stringField(question.prompt),
      options,
      multi: question.multi_select === true,
      custom: question.allow_custom === true || options.length === 0,
    }];
  }) : [];
  if (!questionId || items.length === 0) return null;
  return {
    question_id: questionId,
    prompt: items.map((item) => item.prompt).filter((item) => item).join("\n"),
    options: items.flatMap((item) => item.options),
    items,
  };
}

function choiceFrom(value: unknown): ExecutorChoice | null {
  const record = asRecord(value);
  const id = stringField(record.executor_type) || stringField(record.id);
  if (!id) return null;
  const capabilities = asRecord(record.capabilities);
  return {
    id,
    label: labelOf(record.label) || id,
    interactive: capabilities.interactive === true,
    steer: capabilities.steer === true,
    continue: capabilities.continue === true,
    cancel: capabilities.cancel === true,
    prompts: capabilities.prompts === true,
  };
}

function labelOf(value: unknown): string {
  if (typeof value === "string") return value.trim();
  const record = asRecord(value);
  return stringField(record.literal) || stringField(record.zh) || stringField(record.en);
}

function optionLabels(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const label = stringField(asRecord(item).label);
    return label ? [label] : [];
  });
}

function receiptStatus(value: unknown): AnswerReceipt["status"] {
  const status = asRecord(value).status;
  return status === "accepted" || status === "rejected" ? status : "checking";
}

function inputReceiptStatus(value: unknown): InputReceipt["status"] {
  const status = asRecord(value).status;
  return status === "delivered" || status === "rejected" ? status : "checking";
}

function stringField(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}
