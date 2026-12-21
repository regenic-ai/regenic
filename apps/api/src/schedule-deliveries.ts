/**
 * Schedule reports for one assistant.
 * The receiving session is saved with the task. The conversation being analyzed
 * is not that session. A pull without this receipt is not published.
 * Each change gets the next commit position. A failure is not a quiet decision,
 * and an empty summary stays unpublished until a visible answer or an explicit
 * QUIET arrives. The body is the executor summary; the assistant protocol
 * module decides which lines are visible.
 */
import type { ScheduleDeliveryAppend, ScheduleDeliveryRecord } from "@regenic/domain";

export interface ScheduleDeliveryFact {
  key: string;
  schedule_id: string;
  run_id: string;
  destination_id: string;
  app_id: string;
  request_id: string | null;
  body: string | null;
  disposition: "notify" | "quiet" | "cancelled";
}

export interface ScheduleDeliveryPage {
  deliveries: ScheduleDeliveryFact[];
  cursor: string | null;
}

const LEGACY_CURSOR = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z[\x21-\x7e]{1,200}$/;
const SEQ_CURSOR = /^[1-9]\d{0,15}$/;

/**
 * `null` starts at the beginning. A previously saved timestamp cursor also
 * starts over; the assistant dedupes by key. `undefined` means the caller
 * sent a cursor this feed cannot replay.
 */
export function parseScheduleCursor(value: unknown): number | null | undefined {
  if (value == null || value === "") return null;
  if (typeof value !== "string") return undefined;
  if (SEQ_CURSOR.test(value)) {
    const seq = Number(value);
    return Number.isSafeInteger(seq) ? seq : undefined;
  }
  if (LEGACY_CURSOR.test(value)) return null;
  return undefined;
}

interface DeliveryRun {
  id: string;
  work_item_id: string;
  recipe_id: string;
  status: string;
  trigger_kind?: string;
  result?: { summary?: string };
  updated_at: string;
}

interface DeliveryRecipe {
  id: string;
  report_to?: { app_id: string; session_id: string; request_id?: string };
}

export function planScheduleDeliveries(input: {
  runs: readonly DeliveryRun[];
  items: readonly { id: string }[];
  recipes: readonly DeliveryRecipe[];
  existing: readonly ScheduleDeliveryRecord[];
}): ScheduleDeliveryAppend[] {
  const items = new Set(input.items.map((item) => item.id));
  const recipes = new Map(input.recipes.map((recipe) => [recipe.id, recipe.report_to]));
  const first = new Map<string, ScheduleDeliveryRecord>();
  const latest = new Map<string, ScheduleDeliveryRecord>();
  for (const row of input.existing) {
    if (!first.has(row.key)) first.set(row.key, row);
    latest.set(row.key, row);
  }
  const pending: ScheduleDeliveryAppend[] = [];
  const runs = [...input.runs].sort((left, right) => {
    if (left.updated_at < right.updated_at) return -1;
    if (left.updated_at > right.updated_at) return 1;
    if (left.id < right.id) return -1;
    if (left.id > right.id) return 1;
    return 0;
  });
  for (const run of runs) {
    const decision = deliveryDecision(run, items.has(run.work_item_id), recipes.get(run.recipe_id.trim()));
    if (!decision) continue;
    const key = `${decision.scheduleId}/${run.work_item_id}`;
    const saved = latest.get(key);
    if (saved && (saved.disposition === "quiet" || saved.disposition === "cancelled") && decision.disposition === "notify") {
      continue;
    }
    const binding = first.get(key);
    const row: ScheduleDeliveryAppend = {
      key,
      schedule_id: decision.scheduleId,
      run_id: run.id,
      destination_id: binding?.destination_id ?? decision.sessionId,
      app_id: binding?.app_id ?? decision.appId,
      request_id: binding?.request_id ?? decision.requestId,
      body: decision.body,
      disposition: decision.disposition,
    };
    if (
      saved
      && saved.run_id === row.run_id
      && saved.destination_id === row.destination_id
      && saved.body === row.body
      && saved.disposition === row.disposition
    ) continue;
    pending.push(row);
    const recorded: ScheduleDeliveryRecord = { ...row, seq: 0 };
    if (!first.has(key)) first.set(key, recorded);
    latest.set(key, recorded);
  }
  return pending;
}

export function applyScheduleDeliveries(input: {
  runs: readonly DeliveryRun[];
  items: readonly { id: string }[];
  recipes: readonly DeliveryRecipe[];
  log?: readonly ScheduleDeliveryRecord[];
  after?: string | null;
  limit: number;
}): ScheduleDeliveryPage & { log: ScheduleDeliveryRecord[] } {
  const existing = [...(input.log ?? [])];
  const appended = planScheduleDeliveries({ ...input, existing });
  let seq = existing.reduce((max, row) => Math.max(max, row.seq), 0);
  for (const row of appended) {
    seq += 1;
    existing.push({ ...row, seq });
  }
  const after = parseScheduleCursor(input.after);
  const page = after === undefined
    ? []
    : existing.filter((row) => row.seq > (after ?? 0)).slice(0, input.limit);
  const last = page[page.length - 1];
  return {
    deliveries: page.map(publicFact),
    cursor: last ? String(last.seq) : null,
    log: existing,
  };
}

function publicFact(row: ScheduleDeliveryRecord): ScheduleDeliveryFact {
  return {
    key: row.key,
    schedule_id: row.schedule_id,
    run_id: row.run_id,
    destination_id: row.destination_id,
    app_id: row.app_id,
    request_id: row.request_id,
    body: row.body,
    disposition: row.disposition,
  };
}

function deliveryDecision(
  run: DeliveryRun,
  knownItem: boolean,
  report: DeliveryRecipe["report_to"],
): {
  scheduleId: string;
  sessionId: string;
  appId: string;
  requestId: string | null;
  body: string | null;
  disposition: "notify" | "quiet" | "cancelled";
} | null {
  if (run.trigger_kind !== "pull" || !knownItem) return null;
  const scheduleId = run.recipe_id.trim();
  const sessionId = report?.session_id.trim() ?? "";
  const appId = report?.app_id.trim() ?? "";
  if (!scheduleId || !sessionId || !appId || !run.id.trim()) return null;
  if (run.status === "failed" || (run.status !== "completed" && run.status !== "cancelled")) return null;
  if (run.status === "cancelled") {
    return { scheduleId, sessionId, appId, requestId: report?.request_id?.trim() || null, body: null, disposition: "cancelled" };
  }
  const summary = run.result?.summary ?? "";
  const normalized = summary.replace(/\r\n/g, "\n").trim();
  if (!normalized) return null;
  if (normalized === "QUIET") {
    return { scheduleId, sessionId, appId, requestId: report?.request_id?.trim() || null, body: null, disposition: "quiet" };
  }
  return {
    scheduleId,
    sessionId,
    appId,
    requestId: report?.request_id?.trim() || null,
    body: summary,
    disposition: "notify",
  };
}
