export class PersonalConnectorError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly httpStatus: number,
    /** Sent as `Retry-After` when the caller should back off. */
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "PersonalConnectorError";
  }
}

/** Only for failures known to precede channel acceptance. */
export class WorkDeliveryNotSentError extends PersonalConnectorError {}

export const STORE_BUSY_MESSAGE =
  "Cannot clear local data while the kernel is still syncing";

export function storeBusyError(): PersonalConnectorError {
  return new PersonalConnectorError("disabled", STORE_BUSY_MESSAGE, 409);
}

const WORKSPACE_START_CODES = new Set(["ENOSPC", "EDQUOT", "EROFS", "EACCES", "EPERM"]);

/** A local filesystem refusal before any executor identity exists. The run did not start. */
export function localWorkspaceStartError(error: unknown): PersonalConnectorError | undefined {
  const code = nodeErrorCode(error);
  if (!code || !WORKSPACE_START_CODES.has(code)) {
    return undefined;
  }
  const full = isDiskFullCode(code);
  return new PersonalConnectorError(
    "workspace_unavailable",
    full
      ? "This run did not start. The disk is full."
      : "This run did not start. The work folder could not be written.",
    full ? 507 : 500,
  );
}

const LOCAL_PROGRAM_START = /is not a function|is not defined/;

/**
 * The executor threw in this process before any session identity was saved.
 * That is a local crash, not an unconfirmed remote start.
 */
export function localProgramStartError(error: unknown): PersonalConnectorError | undefined {
  if (!(error instanceof TypeError) && !(error instanceof ReferenceError)) {
    return undefined;
  }
  if (!LOCAL_PROGRAM_START.test(error.message)) {
    return undefined;
  }
  return new PersonalConnectorError(
    "executor_start_failed",
    "This run did not start. The executor failed before opening a session.",
    409,
  );
}

export function isDiskFullError(error: unknown): boolean {
  if (isDiskFullCode(nodeErrorCode(error))) {
    return true;
  }
  return (
    error instanceof PersonalConnectorError &&
    error.message.includes("The disk is full")
  );
}

function isDiskFullCode(code: string | undefined): boolean {
  return code === "ENOSPC" || code === "EDQUOT";
}

function nodeErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && code.length > 0) {
    return code;
  }
  const cause = (error as { cause?: unknown }).cause;
  if (cause && cause !== error) {
    return nodeErrorCode(cause);
  }
  return undefined;
}
