/**
 * One page of schedule triggers for the assistant.
 * Each row is a pull occurrence that already finished. The destination is the
 * conversation stored on that occurrence, not a guess from the report text.
 * A later status for the same occurrence keeps the same key and a later cursor.
 * This does not start a run.
 */
export interface ScheduleDeliveryFact {
  key: string;
  schedule_id: string;
  run_id: string;
  destination_id: string;
  body: string | null;
  disposition: "notify" | "quiet" | "cancelled";
}

export interface ScheduleDeliveryPage {
  deliveries: ScheduleDeliveryFact[];
  cursor: string | null;
}

const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const TOKEN = /^[\x21-\x7e]{1,200}$/;

/** `null` starts at the beginning. `undefined` means the caller sent a bad cursor. */
export function parseScheduleCursor(value: unknown): string | null | undefined {
  if (value == null || value === "") return null;
  if (typeof value !== "string") return undefined;
  const split = value.split("\u0000");
  if (split.length !== 2 || !STAMP.test(split[0] ?? "") || !TOKEN.test(split[1] ?? "")) {
    return undefined;
  }
  return value;
}

export function projectScheduleDeliveries(input: {
  runs: readonly {
    id: string;
    work_item_id: string;
    recipe_id: string;
    status: string;
    trigger_kind?: string;
    result?: { summary?: string };
    updated_at: string;
  }[];
  items: readonly { id: string; thread_id?: string }[];
  after?: string | null;
  limit: number;
}): ScheduleDeliveryPage {
  const threads = new Map<string, string>();
  for (const item of input.items) {
    const threadId = item.thread_id?.trim();
    if (threadId) threads.set(item.id, threadId);
  }
  const after = input.after ?? null;
  const rows = input.runs.flatMap((run) => {
    const fact = deliveryFact(run, threads.get(run.work_item_id));
    return fact ? [fact] : [];
  }).sort((left, right) => left.cursor < right.cursor ? -1 : left.cursor > right.cursor ? 1 : 0);
  const page = rows.filter((row) => !after || row.cursor > after).slice(0, input.limit);
  const last = page[page.length - 1];
  return {
    deliveries: page.map((row) => row.fact),
    cursor: last?.cursor ?? null,
  };
}

function deliveryFact(
  run: {
    id: string;
    work_item_id: string;
    recipe_id: string;
    status: string;
    trigger_kind?: string;
    result?: { summary?: string };
    updated_at: string;
  },
  threadId: string | undefined,
): { cursor: string; fact: ScheduleDeliveryFact } | null {
  if (run.trigger_kind !== "pull") return null;
  if (run.status !== "completed" && run.status !== "failed" && run.status !== "cancelled") return null;
  const scheduleId = run.recipe_id.trim();
  const destinationId = threadId?.trim() ?? "";
  if (!scheduleId || !destinationId || !TOKEN.test(run.id) || !STAMP.test(run.updated_at)) return null;
  const body = run.status === "completed" ? reportBody(run.result?.summary) : null;
  const disposition = run.status === "cancelled"
    ? "cancelled"
    : body ? "notify" : "quiet";
  return {
    cursor: `${run.updated_at}\u0000${run.id}`,
    fact: {
      key: `${scheduleId}/${run.work_item_id}`,
      schedule_id: scheduleId,
      run_id: run.id,
      destination_id: destinationId,
      body,
      disposition,
    },
  };
}

/** Visible report text. A protocol record contributes only its SAY lines. */
function reportBody(summary: string | undefined): string | null {
  const trimmed = summary?.trim() ?? "";
  if (!trimmed || trimmed === "QUIET") return null;
  if (!/^(?:SAY|NOTE|QUIET|ASK|SEND|TASK|REMEMBER)(?:\n| )/m.test(trimmed)) return trimmed;
  const says: string[] = [];
  let current: string[] | null = null;
  for (const line of trimmed.split("\n")) {
    const head = /^(SAY|NOTE|QUIET|ASK|SEND|TASK|REMEMBER)(?:\s(.*))?$/.exec(line);
    if (head) {
      if (current) says.push(current.join("\n").trim());
      current = head[1] === "SAY" ? [head[2] ?? ""] : null;
      continue;
    }
    if (current) current.push(line);
  }
  if (current) says.push(current.join("\n").trim());
  const text = says.filter(Boolean).join("\n\n");
  return text || null;
}
