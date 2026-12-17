import type { RunInputRequest } from "@regenic/domain";
import { PersonalConnectorError } from "./personal-errors";

const REQUEST_ID = /^[^\s]{1,128}$/;

export interface ParsedRunInput {
  text: string;
  clientRequestId: string;
}

export interface RunInputView {
  run_id: string;
  client_request_id: string;
  text: string;
  status: "delivered" | "rejected" | "checking";
  created_at: string;
  updated_at: string;
}

export function parseRunInput(body: unknown): ParsedRunInput {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw invalid("Input request must be an object");
  }
  const record = body as Record<string, unknown>;
  if (typeof record.text !== "string") {
    throw invalid("text is required");
  }
  const text = record.text.trim();
  if (!text || text.length > 32_000) {
    throw invalid("text must be 1 to 32000 characters");
  }
  if (typeof record.client_request_id !== "string" || !REQUEST_ID.test(record.client_request_id)) {
    throw invalid("client_request_id is invalid");
  }
  return { text, clientRequestId: record.client_request_id };
}

export function runInputView(request: RunInputRequest): RunInputView {
  return {
    run_id: request.run_id,
    client_request_id: request.client_request_id,
    text: request.text,
    status: request.status === "delivered" || request.status === "rejected"
      ? request.status
      : "checking",
    created_at: request.created_at,
    updated_at: request.updated_at,
  };
}

export function inputWasRejected(error: unknown): boolean {
  const message = error instanceof Error ? error.message : "";
  if (/rejected the input/i.test(message)) return true;
  if (/channel rejected the outbound request/i.test(message)) return true;
  const status = /HTTP executor returned HTTP (\d+)/.exec(message);
  return status ? Number(status[1]) >= 400 && Number(status[1]) < 500 : false;
}

function invalid(message: string): PersonalConnectorError {
  return new PersonalConnectorError("invalid_config", message, 400);
}
