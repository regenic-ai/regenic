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
  /** Present when this attempt froze its receipt. `null` means it had none. */
  executor_config?: { report_to?: unknown };
}

interface DeliveryRecipe {
  id: string;
  report_to?: { app_id: string; session_id: string; request_id?: string };
}

interface DeliveryEvidence {
  run_id: string;
  kind?: string;
  purpose?: string;
  text?: string;
}

export interface ReportReceipt {
  app_id: string;
  session_id: string;
  request_id?: string;
}

/**
 * Copy the receipt onto this attempt. A later edit of the task does not
 * retarget an attempt that already started. `null` records that it had none.
 */
export function freezeReportConfig(
  config: Record<string, unknown> | undefined,
  report: ReportReceipt | undefined,
): Record<string, unknown> {
  const base = { ...(config ?? {}) };
  if (Object.prototype.hasOwnProperty.call(base, "report_to")) return base;
  if (!report) return { ...base, report_to: null };
  return {
    ...base,
    report_to: {
      app_id: report.app_id,
      session_id: report.session_id,
      ...(report.request_id ? { request_id: report.request_id } : {}),
    },
  };
}

/** The receipt is not part of the instruction sent to the executor. */
export function visibleExecutorConfig<T extends Record<string, unknown>>(
  config: T | undefined,
): T | undefined {
  if (!config || !Object.prototype.hasOwnProperty.call(config, "report_to")) return config;
  const rest = { ...config };
  delete rest.report_to;
  return rest;
}

export function planScheduleDeliveries(input: {
  runs: readonly DeliveryRun[];
  items: readonly { id: string }[];
  recipes: readonly DeliveryRecipe[];
  existing: readonly ScheduleDeliveryRecord[];
  evidence?: readonly DeliveryEvidence[];
}): ScheduleDeliveryAppend[] {
  const items = new Set(input.items.map((item) => item.id));
  const recipes = new Map(input.recipes.map((recipe) => [recipe.id, recipe.report_to]));
  const first = new Map<string, ScheduleDeliveryRecord>();
  const latest = new Map<string, ScheduleDeliveryRecord>();
  for (const row of input.existing) {
    if (!first.has(row.key)) first.set(row.key, row);
    latest.set(row.key, row);
  }
  const chosen = new Map<string, ScheduleDeliveryAppend & { updated_at: string }>();
  const runs = [...input.runs].sort(byObservation);
  for (const run of runs) {
    const decision = deliveryDecision(
      run,
      items.has(run.work_item_id),
      reportFor(run, recipes.get(run.recipe_id.trim())),
      input.evidence,
    );
    if (!decision) continue;
    const key = `${decision.scheduleId}/${run.work_item_id}`;
    const binding = first.get(key);
    chosen.set(key, {
      key,
      schedule_id: decision.scheduleId,
      run_id: run.id,
      destination_id: binding?.destination_id ?? decision.sessionId,
      app_id: binding?.app_id ?? decision.appId,
      request_id: binding?.request_id ?? decision.requestId,
      body: decision.body,
      disposition: decision.disposition,
      updated_at: run.updated_at,
    });
  }
  const pending: ScheduleDeliveryAppend[] = [];
  const ordered = [...chosen.values()].sort((left, right) => {
    if (left.updated_at < right.updated_at) return -1;
    if (left.updated_at > right.updated_at) return 1;
    if (left.run_id < right.run_id) return -1;
    if (left.run_id > right.run_id) return 1;
    return 0;
  });
  for (const row of ordered) {
    const saved = latest.get(row.key);
    if (saved && (saved.disposition === "quiet" || saved.disposition === "cancelled") && row.disposition === "notify") {
      continue;
    }
    if (
      saved
      && saved.run_id === row.run_id
      && saved.destination_id === row.destination_id
      && saved.body === row.body
      && saved.disposition === row.disposition
    ) continue;
    const { updated_at: _updated, ...fact } = row;
    pending.push(fact);
  }
  return pending;
}

export function applyScheduleDeliveries(input: {
  runs: readonly DeliveryRun[];
  items: readonly { id: string }[];
  recipes: readonly DeliveryRecipe[];
  evidence?: readonly DeliveryEvidence[];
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

function byObservation(left: DeliveryRun, right: DeliveryRun): number {
  if (left.updated_at < right.updated_at) return -1;
  if (left.updated_at > right.updated_at) return 1;
  if (left.id < right.id) return -1;
  if (left.id > right.id) return 1;
  return 0;
}

function reportFor(
  run: DeliveryRun,
  recipeReport: DeliveryRecipe["report_to"],
): ReportReceipt | null {
  const config = run.executor_config;
  if (config && Object.prototype.hasOwnProperty.call(config, "report_to")) {
    return frozenReport(config.report_to);
  }
  if (!recipeReport) return null;
  return frozenReport(recipeReport);
}

function frozenReport(value: unknown): ReportReceipt | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const appId = typeof record.app_id === "string" ? record.app_id.trim() : "";
  const sessionId = typeof record.session_id === "string" ? record.session_id.trim() : "";
  if (!appId || !sessionId) return null;
  const requestId = typeof record.request_id === "string" ? record.request_id.trim() : "";
  return { app_id: appId, session_id: sessionId, ...(requestId ? { request_id: requestId } : {}) };
}

function linkedAnswer(runId: string, evidence: readonly DeliveryEvidence[] | undefined): string | null {
  if (!evidence) return null;
  let text: string | null = null;
  for (const item of evidence) {
    if (item.run_id !== runId) continue;
    if (item.kind === "activity" || item.purpose === "progress") continue;
    if (item.kind !== "assistant" || item.purpose !== "message") continue;
    const body = item.text ?? "";
    if (!body.trim()) continue;
    text = body;
  }
  return text;
}

function deliveryDecision(
  run: DeliveryRun,
  knownItem: boolean,
  report: ReportReceipt | null,
  evidence: readonly DeliveryEvidence[] | undefined,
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
  if (!normalized) {
    const linked = linkedAnswer(run.id, evidence);
    if (!linked) return null;
    return {
      scheduleId,
      sessionId,
      appId,
      requestId: report?.request_id?.trim() || null,
      body: linked,
      disposition: "notify",
    };
  }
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
