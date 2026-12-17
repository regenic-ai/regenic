/** Stored states. `claimed` and `uncertain` are both unfinished to callers. */
export const RUN_INPUT_STATUSES = [
  "claimed",
  "delivered",
  "rejected",
  "uncertain",
] as const;

export type RunInputStatus = (typeof RUN_INPUT_STATUSES)[number];

export interface RunInputRequest {
  org_id: string;
  run_id: string;
  client_request_id: string;
  text: string;
  status: RunInputStatus;
  detail?: string;
  created_at: string;
  updated_at: string;
}

export interface ClaimRunInput {
  org_id: string;
  run_id: string;
  client_request_id: string;
  text: string;
  now: string;
}

export type ClaimRunInputResult =
  | { outcome: "claimed"; request: RunInputRequest }
  | { outcome: "replay"; request: RunInputRequest }
  | { outcome: "conflict"; request: RunInputRequest };

export interface SettleRunInput {
  org_id: string;
  run_id: string;
  client_request_id: string;
  status: Exclude<RunInputStatus, "claimed">;
  detail?: string;
  now: string;
}

export function sameRunInputBody(
  request: Pick<RunInputRequest, "text">,
  input: Pick<ClaimRunInput, "text">,
): boolean {
  return request.text === input.text;
}
