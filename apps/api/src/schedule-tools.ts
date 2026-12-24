import { createHash, randomUUID } from "node:crypto";
import type { FlowConfig, Recipe, ReportTarget } from "@regenic/domain";
import { flowConfigFromRecipe, nextClockAtOrAfter } from "@regenic/domain";

export const SCHEDULE_TOOLS_CAPABILITY = "schedule_tools_v1";

export const SCHEDULE_TOOL_NAMES = [
  "list_schedules",
  "create_schedule",
  "update_schedule",
  "pause_schedule",
  "resume_schedule",
  "run_schedule",
  "get_schedule_history",
  "retarget_schedule",
] as const;

export type ScheduleToolName = (typeof SCHEDULE_TOOL_NAMES)[number];

export const SCHEDULE_WRITE_TOOLS = new Set<ScheduleToolName>([
  "create_schedule",
  "update_schedule",
  "pause_schedule",
  "resume_schedule",
  "run_schedule",
  "retarget_schedule",
]);

export const SCHEDULE_READ_TOOLS = new Set<ScheduleToolName>([
  "list_schedules",
  "get_schedule_history",
]);

export type ScheduleDestination =
  | "current_conversation"
  | "original_conversation"
  | "other_conversation"
  | "unbound";

export type ScheduleToolStatus =
  | "needs_input"
  | "needs_confirmation"
  | "committed"
  | "conflict"
  | "rejected"
  | "checking"
  | "unsupported";

export interface ScheduleOrigin {
  app_id: string;
  session_id: string;
  request_id?: string;
}

export interface ScheduleToolReceipt {
  status: ScheduleToolStatus;
  operation_id: string;
  tool: ScheduleToolName;
  schedule_id?: string;
  proposal_id?: string;
  version?: number;
  enabled?: boolean;
  timezone?: string;
  next_run_at?: string;
  dst?: "skipped" | "repeated";
  next_cursor?: string;
  destination?: ScheduleDestination;
  report_to?: ReportTarget | null;
  title?: string;
  schedule?: {
    frequency: "daily" | "weekly";
    time: string;
    weekdays?: number[];
    timezone: string;
  };
  question?: string;
  choices?: Array<{ id: string; label: string }>;
  schedules?: ScheduleSummary[];
  history?: unknown;
  trial?: { run_id?: string; work_item_id?: string };
  expires_at?: string;
  kept?: boolean;
  similar_id?: string;
  changes?: Record<string, unknown>;
  expected_destination?: ScheduleOrigin;
  message?: string;
}

export interface ScheduleSummary {
  ref: string;
  title: string;
  enabled: boolean;
  timezone?: string;
  next_run_at?: string;
  dst?: "skipped" | "repeated";
  destination?: ScheduleDestination;
  report_to?: ReportTarget | null;
  version: number;
  instruction?: string;
  schedule?: {
    frequency: "daily" | "weekly";
    time: string;
    weekdays?: number[];
    timezone: string;
  };
}

export interface ParsedSchedule {
  frequency: "daily" | "weekly";
  time: string;
  at_minute: number;
  weekdays?: number[];
  timezone: string;
}

const TIME = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const str = { type: "string", minLength: 1 };

export function isScheduleToolName(value: string): value is ScheduleToolName {
  return (SCHEDULE_TOOL_NAMES as readonly string[]).includes(value);
}

export function scheduleToolDefinitions(includeRunId: boolean) {
  const run = includeRunId ? { run_id: str } : {};
  const requiredRun = includeRunId ? ["run_id"] : [];
  return [
    tool("list_schedules", "List recurring schedules in this account. Use this before editing or creating a similar task.", {
      ...run,
      query: str,
      state: { type: "string", enum: ["all", "enabled", "paused"] },
      cursor: str,
      limit: { type: "integer", minimum: 1, maximum: 50 },
    }, requiredRun),
    tool("create_schedule", "Create a recurring schedule. Ask for a missing time. Bind the report to the current conversation. Do not invent a destination.", {
      ...run,
      title: str,
      instruction: str,
      schedule: {
        type: "object",
        additionalProperties: false,
        properties: {
          frequency: { type: "string", enum: ["daily", "weekly"] },
          time: str,
          weekdays: { type: "array", items: { type: "integer", minimum: 1, maximum: 7 } },
          timezone: str,
        },
      },
      delivery: { type: "string", enum: ["current_conversation"] },
      notify: { type: "string", enum: ["always", "on_change"] },
    }, [...requiredRun, "instruction"]),
    tool("update_schedule", "Change an existing schedule. Pass the ref from list_schedules. Ordinary edits cannot change the destination.", {
      ...run,
      ref: str,
      title: str,
      instruction: str,
      schedule: {
        type: "object",
        additionalProperties: false,
        properties: {
          frequency: { type: "string", enum: ["daily", "weekly"] },
          time: str,
          weekdays: { type: "array", items: { type: "integer", minimum: 1, maximum: 7 } },
          timezone: str,
        },
      },
      version: { type: "integer", minimum: 1 },
    }, [...requiredRun, "ref", "version"]),
    tool("pause_schedule", "Pause a schedule. Queued work stays unless queue is clear.", {
      ...run,
      ref: str,
      queue: { type: "string", enum: ["keep", "clear"] },
      version: { type: "integer", minimum: 1 },
    }, [...requiredRun, "ref", "version"]),
    tool("resume_schedule", "Resume a paused schedule.", {
      ...run,
      ref: str,
      version: { type: "integer", minimum: 1 },
    }, [...requiredRun, "ref", "version"]),
    tool("run_schedule", "Run a schedule once as a trial. This does not move the next occurrence.", {
      ...run,
      ref: str,
    }, [...requiredRun, "ref"]),
    tool("get_schedule_history", "Read occurrences, runs and delivery status for one schedule.", {
      ...run,
      ref: str,
      cursor: str,
      limit: { type: "integer", minimum: 1, maximum: 50 },
    }, [...requiredRun, "ref"]),
    tool("retarget_schedule", "Send future reports for this schedule to the current conversation. Do not pass a destination. Ordinary edits cannot change the destination.", {
      ...run,
      ref: str,
      version: { type: "integer", minimum: 1 },
    }, [...requiredRun, "ref", "version"]),
  ];
}

export function digestArgs(value: unknown): string {
  return createHash("sha256").update(stableJson(value)).digest("hex");
}

export function newOperationId(): string {
  return `op-${randomUUID()}`;
}

/** Stable operation id for one executor tool call. The model cannot choose it. */
export function operationIdForCall(runId: string, callId: string, tool = ""): string {
  const identity = tool ? `${runId}\n${tool}\n${callId}` : `${runId}\n${callId}`;
  const digest = createHash("sha256").update(identity).digest("hex").slice(0, 32);
  return `op-call-${digest}`;
}

export function newProposalId(): string {
  return `pr-${randomUUID()}`;
}

export function parseClock(value: unknown): { time: string; at_minute: number } | undefined {
  if (typeof value !== "string") return undefined;
  const match = TIME.exec(value.trim());
  if (!match) return undefined;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  return {
    time: `${String(hour).padStart(2, "0")}:${match[2]}`,
    at_minute: hour * 60 + minute,
  };
}

export function parseScheduleArg(
  value: unknown,
  fallbackZone: string,
): { schedule?: ParsedSchedule; missing_time: boolean; unsupported?: string } {
  if (value === undefined || value === null) return { missing_time: true };
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { missing_time: false, unsupported: "schedule must be an object" };
  }
  const record = value as Record<string, unknown>;
  const frequency = record.frequency === undefined || record.frequency === "daily"
    ? "daily"
    : record.frequency === "weekly" ? "weekly" : undefined;
  if (!frequency) return { missing_time: false, unsupported: "Only daily and weekly schedules are supported" };
  const clock = parseClock(record.time);
  if (!clock) return { missing_time: true };
  const timezone = typeof record.timezone === "string" && record.timezone.trim()
    ? record.timezone.trim()
    : fallbackZone;
  try {
    Intl.DateTimeFormat("en-US", { timeZone: timezone }).format(new Date());
  } catch {
    return { missing_time: false, unsupported: `Unsupported time zone: ${timezone}` };
  }
  const weekdays = Array.isArray(record.weekdays)
    ? record.weekdays.filter((day): day is number => Number.isInteger(day) && day >= 1 && day <= 7)
    : undefined;
  if (frequency === "weekly" && (!weekdays || weekdays.length === 0)) {
    return { missing_time: false, unsupported: "Weekly schedules need weekdays" };
  }
  return {
    missing_time: false,
    schedule: {
      frequency,
      time: clock.time,
      at_minute: clock.at_minute,
      timezone,
      ...(frequency === "weekly" ? { weekdays } : {}),
    },
  };
}

export function originFromRun(input: {
  executor_config?: Record<string, unknown>;
  recipe_id?: string;
}): ScheduleOrigin | undefined {
  const stored = asOrigin(input.executor_config?.schedule_origin)
    ?? asOrigin(input.executor_config?.report_to);
  if (stored) return stored;
  const appId = typeof input.executor_config?.app_id === "string"
    ? input.executor_config.app_id
    : undefined;
  const requestId = typeof input.executor_config?.client_request_id === "string"
    ? input.executor_config.client_request_id
    : undefined;
  if (appId && requestId?.startsWith("turn-") && requestId.length > 5) {
    const session = requestId.slice(5);
    return { app_id: appId, session_id: session, request_id: session };
  }
  return undefined;
}

export function isScheduledOccurrence(input: {
  trigger_kind?: string;
  executor_config?: Record<string, unknown>;
  unattended?: boolean;
}): boolean {
  if (input.unattended === true) return true;
  if (input.trigger_kind === "pull") return true;
  if (input.executor_config?.schedule_occurrence === true) return true;
  return false;
}

export function flowFromSchedule(input: {
  title: string;
  instruction: string;
  schedule: ParsedSchedule;
  origin: ScheduleOrigin;
  executor_type: string;
  notify?: string;
}): { name: string; config: FlowConfig } {
  return {
    name: input.title,
    config: {
      source: { installations: "all" },
      scope: { kind: "new_messages", match: { thread_id: `${input.origin.app_id}:${input.origin.session_id}` } },
      handler: { kind: "agent", executor_type: input.executor_type, task: input.instruction },
      trigger: {
        kind: "pull",
        interval_ms: 86_400_000,
        at_minute: input.schedule.at_minute,
        timezone: input.schedule.timezone,
        ...(input.schedule.weekdays ? { weekdays: input.schedule.weekdays } : {}),
      },
      hide_on_success: false,
      include_context: false,
      unattended: true,
      enabled: true,
      report_to: {
        app_id: input.origin.app_id,
        session_id: input.origin.session_id,
        ...(input.origin.request_id ? { request_id: input.origin.request_id } : {}),
      },
    },
  };
}

export function scheduleFromRecipe(recipe: Recipe): ScheduleToolReceipt["schedule"] | undefined {
  const trigger = flowConfigFromRecipe(recipe).trigger;
  if (trigger.kind !== "pull" || typeof trigger.at_minute !== "number") return undefined;
  const hour = Math.floor(trigger.at_minute / 60);
  const minute = trigger.at_minute % 60;
  const weekdays = Array.isArray(trigger.weekdays) ? trigger.weekdays : undefined;
  return {
    frequency: weekdays && weekdays.length > 0 ? "weekly" : "daily",
    time: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
    timezone: trigger.timezone || "UTC",
    ...(weekdays && weekdays.length > 0 ? { weekdays } : {}),
  };
}

export function destinationRelation(
  reportTo: ReportTarget | null | undefined,
  current: ScheduleOrigin | undefined,
  originalThread?: string,
): ScheduleDestination {
  if (!reportTo?.app_id || !reportTo.session_id) return "unbound";
  if (current && reportTo.app_id === current.app_id && reportTo.session_id === current.session_id) {
    return "current_conversation";
  }
  const reportThread = `${reportTo.app_id}:${reportTo.session_id}`;
  if (originalThread && originalThread === reportThread) return "original_conversation";
  return "other_conversation";
}

export function summarizeRecipe(
  recipe: Recipe,
  version: number,
  current?: ScheduleOrigin,
): ScheduleSummary {
  const flow = flowConfigFromRecipe(recipe);
  const trigger = flow.trigger;
  const schedule = scheduleFromRecipe(recipe);
  const originalThread = flow.scope.kind === "new_messages"
    ? flow.scope.match.thread_id
    : flow.scope.kind === "conversation" ? flow.scope.thread_id : undefined;
  return {
    ref: recipe.id,
    title: recipe.name,
    enabled: recipe.enabled !== false,
    ...(trigger.timezone ? { timezone: trigger.timezone } : {}),
    ...(recipe.next_run_at ? { next_run_at: recipe.next_run_at } : {}),
    ...(schedule ? dstPreview(schedule, recipe.next_run_at) : {}),
    destination: destinationRelation(flow.report_to, current, originalThread),
    report_to: flow.report_to ?? null,
    version,
    ...(schedule ? { schedule } : {}),
    ...(typeof flow.handler === "object" && flow.handler.kind === "agent" && flow.handler.task
      ? { instruction: flow.handler.task }
      : {}),
  };
}

export function similarRecipes(recipes: Recipe[], origin: ScheduleOrigin, instruction: string): Recipe[] {
  const needle = instruction.trim().toLowerCase();
  return recipes.filter((recipe) => {
    if (recipe.id.startsWith("system:")) return false;
    const flow = flowConfigFromRecipe(recipe);
    const target = flow.report_to;
    if (!target || target.app_id !== origin.app_id) {
      return false;
    }
    const task = flow.handler.kind === "agent" ? flow.handler.task ?? "" : "";
    return !needle || task.toLowerCase().includes(needle) || needle.includes(task.toLowerCase());
  });
}

function tool(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[],
) {
  return {
    name,
    description,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties,
      required,
    },
  };
}

export function defaultScheduleZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai";
}

export function proposalTtlMs(): number {
  const raw = Number(process.env.REGENIC_SCHEDULE_PROPOSAL_TTL_MS);
  return Number.isInteger(raw) && raw > 0 ? raw : 24 * 60 * 60 * 1000;
}

export function pageLimit(value: unknown, fallback = 20): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? Math.min(value, 50)
    : fallback;
}

export function previewScheduleClock(
  schedule: { time: string; timezone: string; weekdays?: number[] },
  nowMs = Date.now(),
): { next_run_at: string; dst?: "skipped" | "repeated" } {
  const clock = parseClock(schedule.time);
  if (!clock) throw new Error("Invalid schedule time");
  const next = nextClockAtOrAfter({
    at_minute: clock.at_minute,
    timezone: schedule.timezone,
    ...(schedule.weekdays?.length ? { weekdays: schedule.weekdays } : {}),
  }, nowMs);
  return {
    next_run_at: new Date(next).toISOString(),
    ...dstPreview(schedule, new Date(next).toISOString(), nowMs),
  };
}

export function scheduleDstFields(
  schedule: { time: string; timezone: string; weekdays?: number[] },
  nextRunAt?: string,
): { dst?: "skipped" | "repeated" } {
  return dstPreview(schedule, nextRunAt);
}

function dstPreview(
  schedule: { time: string; timezone: string; weekdays?: number[] },
  nextRunAt?: string,
  nowMs = Date.now(),
): { dst?: "skipped" | "repeated" } {
  if (!nextRunAt) return {};
  const clock = parseClock(schedule.time);
  if (!clock) return {};
  const nextMs = Date.parse(nextRunAt);
  if (!Number.isFinite(nextMs)) return {};
  if (localTimeRepeated(nextMs, schedule.timezone, clock.time)) return { dst: "repeated" };
  if (skippedGapBefore(schedule, clock.at_minute, nowMs, nextMs)) return { dst: "skipped" };
  return {};
}

function skippedGapBefore(
  schedule: { timezone: string; weekdays?: number[] },
  atMinute: number,
  nowMs: number,
  nextMs: number,
): boolean {
  const start = zonedDate(nowMs, schedule.timezone);
  const end = zonedDate(nextMs, schedule.timezone);
  const weekdays = schedule.weekdays?.length ? new Set(schedule.weekdays) : null;
  for (let offset = 0; offset < 21; offset += 1) {
    const date = addDays(start.year, start.month, start.day, offset);
    if (date.year === end.year && date.month === end.month && date.day === end.day) return false;
    if (weekdays && !weekdays.has(weekday(date.year, date.month, date.day))) continue;
    if (utcForLocal(date.year, date.month, date.day, atMinute, schedule.timezone) === null) return true;
  }
  return false;
}

function localTimeRepeated(utcMs: number, timeZone: string, time: string): boolean {
  const parts = zonedDate(utcMs, timeZone);
  if (`${pad(parts.hour)}:${pad(parts.minute)}` !== time) return false;
  const earlier = utcMs - 60 * 60 * 1000;
  const later = utcMs + 60 * 60 * 1000;
  return sameLocalMinute(earlier, timeZone, time) || sameLocalMinute(later, timeZone, time);
}

function sameLocalMinute(utcMs: number, timeZone: string, time: string): boolean {
  const parts = zonedDate(utcMs, timeZone);
  return `${pad(parts.hour)}:${pad(parts.minute)}` === time;
}

function utcForLocal(year: number, month: number, day: number, atMinute: number, timeZone: string): number | null {
  const hour = Math.floor(atMinute / 60);
  const minute = atMinute % 60;
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const offset = tzOffset(guess, timeZone);
  let utc = guess - offset;
  const offset2 = tzOffset(utc, timeZone);
  if (offset2 !== offset) utc = guess - offset2;
  const parts = zonedDate(utc, timeZone);
  if (parts.year !== year || parts.month !== month || parts.day !== day || parts.hour !== hour || parts.minute !== minute) {
    return null;
  }
  return utc;
}

function zonedDate(utcMs: number, timeZone: string): { year: number; month: number; day: number; hour: number; minute: number } {
  const bag: Record<string, string> = {};
  for (const part of new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(new Date(utcMs))) {
    if (part.type !== "literal") bag[part.type] = part.value;
  }
  let hour = Number(bag.hour);
  let year = Number(bag.year);
  let month = Number(bag.month);
  let day = Number(bag.day);
  if (hour === 24) {
    hour = 0;
    const next = addDays(year, month, day, 1);
    year = next.year;
    month = next.month;
    day = next.day;
  }
  return { year, month, day, hour, minute: Number(bag.minute) };
}

function tzOffset(utcMs: number, timeZone: string): number {
  const parts = zonedDate(utcMs, timeZone);
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, 0) - utcMs;
}

function addDays(year: number, month: number, day: number, days: number): { year: number; month: number; day: number } {
  const utc = new Date(Date.UTC(year, month - 1, day + days));
  return { year: utc.getUTCFullYear(), month: utc.getUTCMonth() + 1, day: utc.getUTCDate() };
}

function weekday(year: number, month: number, day: number): number {
  const sun0 = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return sun0 === 0 ? 7 : sun0;
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function asOrigin(value: unknown): ScheduleOrigin | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.app_id !== "string" || typeof record.session_id !== "string") return undefined;
  if (!record.app_id.trim() || !record.session_id.trim()) return undefined;
  return {
    app_id: record.app_id.trim(),
    session_id: record.session_id.trim(),
    ...(typeof record.request_id === "string" && record.request_id.trim()
      ? { request_id: record.request_id.trim() }
      : {}),
  };
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
}
