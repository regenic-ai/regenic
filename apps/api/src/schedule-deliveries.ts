/**
 * Schedule reports for one assistant.
 * The receiving session is saved with the task. The conversation being analyzed
 * is not that session. A pull without this receipt is not published.
 * Each change gets the next commit position. A confirmed failure is its own
 * replayable status event. An explicit quiet, an empty result, and a truncated
 * answer stay distinct from that event and from an ordinary report. The body
 * is the executor summary; the assistant protocol module decides which lines
 * are visible.
 */
import { failureReason, normalizeResult, resultText } from "@regenic/domain";
import type { ScheduleDeliveryAppend, ScheduleDeliveryRecord } from "@regenic/domain";

export interface ScheduleDeliveryFact {
  key: string;
  schedule_id: string;
  run_id: string;
  destination_id: string;
  app_id: string;
  request_id: string | null;
  message_id: string | null;
  revision: number | null;
  occurrence_id: string | null;
  scope: "occurrence" | "message" | null;
  body: string | null;
  disposition: "notify" | "quiet" | "cancelled" | "failed";
  result_kind?: "message" | "quiet" | "empty" | "error" | "truncated";
  /** Commit position of this fact. The page cursor is the last position returned. */
  seq: number;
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
  result?: { summary?: string; kind?: string; reason?: string };
  created_at?: string;
  updated_at: string;
  /** Present when this attempt froze its receipt. `null` means it had none. */
  executor_config?: { report_to?: unknown };
}

interface DeliveryEvidence {
  run_id: string;
  kind?: string;
  purpose?: string;
  text?: string;
  message_id?: string;
  revision?: number;
}

export interface ReportReceipt {
  app_id: string;
  session_id: string;
  request_id?: string;
}

/**
 * Copy the formal receipt onto this attempt. A field of the same name inside
 * the executor parameters is not a receipt and is removed. `null` records
 * that this attempt had none, so a later edit cannot retarget it.
 */
export function freezeReportConfig(
  config: Record<string, unknown> | undefined,
  report: ReportReceipt | undefined,
): Record<string, unknown> {
  const base = { ...(config ?? {}) };
  delete base.report_to;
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

/**
 * The earliest receipt recorded for an occurrence.
 * `undefined` means no attempt recorded one. `null` means that record had none.
 * A later attempt does not supply a new address.
 */
export function inheritedReport(
  runs: readonly {
    id: string;
    created_at?: string;
    updated_at?: string;
    executor_config?: { report_to?: unknown };
  }[],
): ReportReceipt | null | undefined {
  for (const run of [...runs].sort(byStart)) {
    const config = run.executor_config;
    if (!config || !Object.prototype.hasOwnProperty.call(config, "report_to")) continue;
    return frozenReport(config.report_to);
  }
  return undefined;
}

/**
 * A new occurrence takes the recipe's current receipt.
 * A retry copies the receipt recorded on the first attempt, including an
 * explicit empty receipt. It does not read a recipe that was edited later.
 */
export function receiptForAttempt(
  priorRuns: readonly {
    id: string;
    created_at?: string;
    updated_at?: string;
    executor_config?: { report_to?: unknown };
  }[],
  recipeReport: ReportReceipt | null | undefined,
): ReportReceipt | undefined {
  if (priorRuns.length === 0) return recipeReport ?? undefined;
  return inheritedReport(priorRuns) ?? undefined;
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
  recipes?: readonly unknown[];
  existing: readonly ScheduleDeliveryRecord[];
  evidence?: readonly DeliveryEvidence[];
}): ScheduleDeliveryAppend[] {
  const items = new Set(input.items.map((item) => item.id));
  const first = new Map<string, ScheduleDeliveryRecord>();
  const latest = new Map<string, ScheduleDeliveryRecord>();
  for (const row of input.existing) {
    if (!first.has(row.key)) first.set(row.key, row);
    latest.set(row.key, row);
  }
  const chosen = new Map<string, ScheduleDeliveryAppend & { updated_at: string }>();
  const runs = [...input.runs].sort(byObservation);
  const runsByItem = new Map<string, DeliveryRun[]>();
  for (const run of input.runs) {
    const group = runsByItem.get(run.work_item_id) ?? [];
    group.push(run);
    runsByItem.set(run.work_item_id, group);
  }
  for (const run of runs) {
    const config = run.executor_config;
    const ownReceipt = Boolean(config && Object.prototype.hasOwnProperty.call(config, "report_to"));
    const report = ownReceipt
      ? inheritedReport(runsByItem.get(run.work_item_id) ?? [run]) ?? null
      : null;
    const occurrenceKey = `${run.recipe_id.trim()}/${run.work_item_id}`;
    const prior = input.existing.filter((row) =>
      row.occurrence_id === run.work_item_id
      || row.key === occurrenceKey
      || row.key.startsWith(`${occurrenceKey}/`),
    );
    for (const decision of deliveryDecisions(run, items.has(run.work_item_id), report, input.evidence, prior)) {
      const summaryKey = `${decision.scheduleId}/${run.work_item_id}`;
      const remembered = rememberedKey(prior, decision.messageId);
      const key = decision.slot === "occurrence" || !decision.messageId
        ? summaryKey
        : remembered ?? (decision.slot === "summary" ? summaryKey : `${summaryKey}/${decision.messageId}`);
      const binding = first.get(key);
      const previous = chosen.get(key);
      if (
        previous
        && (previous.disposition === "quiet" || previous.disposition === "cancelled")
        && decision.disposition === "notify"
      ) continue;
      if (
        previous
        && previous.disposition === "notify"
        && decision.disposition === "notify"
        && (previous.revision ?? 0) > decision.revision
      ) continue;
      chosen.set(key, {
        key,
        schedule_id: decision.scheduleId,
        run_id: run.id,
        destination_id: binding?.destination_id ?? decision.sessionId,
        app_id: binding?.app_id ?? decision.appId,
        request_id: binding?.request_id ?? decision.requestId,
        message_id: decision.messageId,
        revision: decision.revision,
        occurrence_id: run.work_item_id,
        scope: decision.scope,
        body: decision.body,
        disposition: decision.disposition,
        ...(decision.resultKind ? { result_kind: decision.resultKind } : {}),
        updated_at: run.updated_at,
      });
    }
  }
  const terminated = new Set<string>();
  for (const row of [...input.existing, ...chosen.values()]) {
    if (row.scope !== "occurrence") continue;
    if (row.disposition !== "quiet" && row.disposition !== "cancelled") continue;
    const id = occurrenceTerminalId(row);
    if (id) terminated.add(id);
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
    const terminal = occurrenceTerminalId(row);
    if (row.disposition === "notify" && terminal && terminated.has(terminal)) continue;
    if (saved && (saved.disposition === "quiet" || saved.disposition === "cancelled") && row.disposition === "notify") {
      continue;
    }
    if (saved && (saved.revision ?? 0) > (row.revision ?? 0) && row.disposition === "notify") continue;
    if (
      saved
      && saved.disposition === "notify"
      && row.disposition === "notify"
      && saved.body === row.body
      && saved.message_id
      && !row.message_id
    ) continue;
    if (
      saved
      && saved.run_id === row.run_id
      && saved.destination_id === row.destination_id
      && saved.body === row.body
      && saved.disposition === row.disposition
      && (saved.message_id ?? null) === (row.message_id ?? null)
      && (saved.revision ?? null) === (row.revision ?? null)
    ) continue;
    const { updated_at: _updated, ...fact } = row;
    pending.push(fact);
  }
  return pending;
}

export function applyScheduleDeliveries(input: {
  runs: readonly DeliveryRun[];
  items: readonly { id: string }[];
  recipes?: readonly unknown[];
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
    existing.push({
      ...row,
      message_id: row.message_id ?? null,
      revision: row.revision ?? null,
      occurrence_id: row.occurrence_id ?? null,
      scope: row.scope ?? null,
      seq,
    });
  }
  const after = parseScheduleCursor(input.after);
  const page = after === undefined
    ? []
    : existing.filter((row) => row.seq > (after ?? 0)).slice(0, input.limit);
  const last = page[page.length - 1];
  return {
    deliveries: page.map(publicScheduleDelivery),
    cursor: last ? String(last.seq) : null,
    log: existing,
  };
}

/** Public feed row. Production HTTP and tests share this mapping. */
export function publicScheduleDelivery(row: ScheduleDeliveryRecord): ScheduleDeliveryFact {
  return {
    key: row.key,
    schedule_id: row.schedule_id,
    run_id: row.run_id,
    destination_id: row.destination_id,
    app_id: row.app_id,
    request_id: row.request_id,
    message_id: row.message_id,
    revision: row.revision,
    occurrence_id: row.occurrence_id,
    scope: row.scope,
    body: row.body,
    disposition: row.disposition,
    seq: row.seq,
    ...(row.result_kind ? { result_kind: row.result_kind } : {}),
  };
}

function byStart(
  left: { id: string; created_at?: string; updated_at?: string },
  right: { id: string; created_at?: string; updated_at?: string },
): number {
  const leftAt = left.created_at ?? left.updated_at ?? "";
  const rightAt = right.created_at ?? right.updated_at ?? "";
  if (leftAt < rightAt) return -1;
  if (leftAt > rightAt) return 1;
  if (left.id < right.id) return -1;
  if (left.id > right.id) return 1;
  return 0;
}

function byObservation(left: DeliveryRun, right: DeliveryRun): number {
  if (left.updated_at < right.updated_at) return -1;
  if (left.updated_at > right.updated_at) return 1;
  if (left.id < right.id) return -1;
  if (left.id > right.id) return 1;
  return 0;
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

interface LinkedMessage {
  id: string | null;
  revision: number;
  text: string;
}

function linkedMessages(runId: string, evidence: readonly DeliveryEvidence[] | undefined): LinkedMessage[] {
  if (!evidence) return [];
  const named = new Map<string, LinkedMessage>();
  let anonymous: LinkedMessage | null = null;
  for (const item of evidence) {
    if (item.run_id !== runId) continue;
    if (item.kind === "activity" || item.purpose === "progress") continue;
    if (item.kind !== "assistant" || item.purpose !== "message") continue;
    const text = item.text ?? "";
    if (!text.trim()) continue;
    const id = item.message_id?.trim() || "";
    const revision = Number.isInteger(item.revision) && (item.revision ?? 0) >= 0 ? item.revision ?? 0 : 0;
    if (!id) {
      anonymous = { id: null, revision: 0, text };
      continue;
    }
    const previous = named.get(id);
    if (!previous || revision >= previous.revision) named.set(id, { id, revision, text });
  }
  return [...named.values(), ...(anonymous ? [anonymous] : [])];
}

function sameAnswer(left: string, right: string): boolean {
  return left.replace(/\r\n/g, "\n").trim() === right.replace(/\r\n/g, "\n").trim();
}

function occurrenceTerminalId(row: {
  app_id: string;
  destination_id: string;
  schedule_id: string;
  occurrence_id?: string | null;
}): string | null {
  if (!row.occurrence_id) return null;
  return `${row.app_id}\0${row.destination_id}\0${row.schedule_id}\0${row.occurrence_id}`;
}

function rememberedKey(prior: readonly ScheduleDeliveryRecord[], messageId: string | null): string | undefined {
  if (!messageId) return undefined;
  const saved = [...prior].reverse().find((row) => row.message_id === messageId && row.disposition === "notify");
  return saved?.key;
}

function matchedMessageIds(
  runId: string,
  evidence: readonly DeliveryEvidence[] | undefined,
  summary: string,
): Set<string> {
  const matched = new Set<string>();
  for (const item of evidence ?? []) {
    if (item.run_id !== runId || item.kind !== "assistant" || item.purpose !== "message") continue;
    const id = item.message_id?.trim() || "";
    if (id && sameAnswer(item.text ?? "", summary)) matched.add(id);
  }
  return matched;
}

function deliveryDecisions(
  run: DeliveryRun,
  knownItem: boolean,
  report: ReportReceipt | null,
  evidence: readonly DeliveryEvidence[] | undefined,
  prior: readonly ScheduleDeliveryRecord[] = [],
): Array<{
  scheduleId: string;
  sessionId: string;
  appId: string;
  requestId: string | null;
  messageId: string | null;
  revision: number;
  scope: "occurrence" | "message";
  /** Summary slot shares one delivery key with the message that is that summary. */
  slot: "summary" | "message" | "occurrence";
  body: string | null;
  disposition: "notify" | "quiet" | "cancelled" | "failed";
  resultKind?: "message" | "quiet" | "empty" | "error" | "truncated";
}> {
  if (run.trigger_kind !== "pull" || !knownItem) return [];
  const scheduleId = run.recipe_id.trim();
  const sessionId = report?.session_id.trim() ?? "";
  const appId = report?.app_id.trim() ?? "";
  if (!scheduleId || !sessionId || !appId || !run.id.trim()) return [];
  const requestId = report?.request_id?.trim() || null;
  const shared = { scheduleId, sessionId, appId, requestId };
  if (run.status !== "completed" && run.status !== "cancelled" && run.status !== "failed") return [];
  if (run.status === "cancelled") {
    return [{ ...shared, messageId: null, revision: 0, scope: "occurrence", slot: "occurrence", body: null, disposition: "cancelled" }];
  }
  const result = normalizeResult(run.result, run.status);
  const kind = result?.kind;
  if (run.status === "failed" || kind === "error") {
    const reason = failureReason(result) ?? resultText(result) ?? "failed";
    return [{ ...shared, messageId: run.id, revision: 0, scope: "message", slot: "message", body: reason, disposition: "failed", resultKind: "error" }];
  }
  const summary = resultText(result) ?? "";
  const normalized = summary.replace(/\r\n/g, "\n").trim();
  if (kind === "quiet") {
    return [{ ...shared, messageId: null, revision: 0, scope: "occurrence", slot: "occurrence", body: null, disposition: "quiet", resultKind: "quiet" }];
  }
  if (kind === "truncated" && !normalized) return [];
  if (kind === "truncated") {
    return [{ ...shared, messageId: null, revision: 0, scope: "message", slot: "summary", body: summary, disposition: "notify", resultKind: "truncated" }];
  }
  const linked = linkedMessages(run.id, evidence).map((message) => ({
    ...shared,
    messageId: message.id,
    revision: message.revision,
    scope: "message" as const,
    slot: "message" as const,
    body: message.text,
    disposition: "notify" as const,
  }));
  if (kind === "empty" || !normalized) return linked;
  const summaryKey = `${scheduleId}/${run.work_item_id}`;
  const saved = [...prior].reverse().find((row) => row.key === summaryKey && row.disposition === "notify");
  const matched = matchedMessageIds(run.id, evidence, normalized);
  const bound = saved?.message_id
    ? linked.find((row) => row.messageId === saved.message_id)
    : undefined;
  const textMatch = linked.find((row) => {
    if (!row.messageId || !matched.has(row.messageId)) return false;
    const placed = rememberedKey(prior, row.messageId);
    return !placed || placed === summaryKey;
  });
  const claimant = bound ?? (saved?.message_id ? undefined : textMatch);
  const rest = linked.filter((row) => row !== claimant);
  if (claimant) return [{ ...claimant, slot: "summary" }, ...rest];
  return [{
    ...shared,
    messageId: null,
    revision: 0,
    scope: "message",
    slot: "summary",
    body: summary,
    disposition: "notify",
  }, ...linked];
}
