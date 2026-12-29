import type { InboxViewItem } from "./types";
import type { InboxThread } from "./inbox";

/**
 * Desktop renderer does not import @regenic/domain. Keep this in sync with
 * packages/domain/src/agent-prompt.ts.
 */

const USER_TURN_MARK =
  /(?:^|\n)(?:用户消息|User message)(?:[（(][^）)\n]*[）)])?[：:]\s*\n/i;

const PROTOCOL_USER =
  /^(?:客户端工具已经返回结果|Client tools? (?:have |has )?returned)/i;

const BRIEF_HEADING = /^#{1,3}\s+\S+/;

const BRIEF_HINT =
  /(?:^|\n)#\s*(?:你的角色|角色|工具|本轮|关于用户|Role|Tools|Turn)(?:\s|$)|你是用户的个人助手|You are the user's personal assistant/i;

const TRAILER =
  /(?:^|\n)(?:Regenic scheduling tools are unavailable|Client tools \(|Available tools:|Pass run_id |Use only the regenic-context tools|\{"type":"assistant_context")/i;

export function isAgentTranscript(thread: {
  list_title?: string | null;
  thread_facet?: string | null;
}): boolean {
  return thread.list_title === "prompt" || thread.thread_facet === "agent";
}

export function isAgentProtocolUserText(text: string | undefined): boolean {
  return PROTOCOL_USER.test((text ?? "").trim());
}

const PROTOCOL_ASSISTANT =
  /^(?:User answered:|Continuing from that result\b)/i;

export function isAgentProtocolAssistantText(text: string | undefined): boolean {
  const value = (text ?? "").replace(/\s+/g, " ").trim();
  return PROTOCOL_ASSISTANT.test(value) || /Continuing from that result with /i.test(value);
}

export function looksLikeAgentBrief(text: string | undefined): boolean {
  const value = (text ?? "").replace(/\r\n/g, "\n").trim();
  if (!value) {
    return false;
  }
  return BRIEF_HEADING.test(value) && BRIEF_HINT.test(value);
}

export function agentUserFaceText(text: string | undefined): string | undefined {
  const value = (text ?? "").replace(/\r\n/g, "\n").trim();
  if (!value || isAgentProtocolUserText(value)) {
    return undefined;
  }
  if (!looksLikeAgentBrief(value)) {
    return value;
  }
  const marked = USER_TURN_MARK.exec(value);
  if (!marked || marked.index === undefined) {
    return value;
  }
  const rest = value.slice(marked.index + marked[0].length);
  const cut = TRAILER.exec(rest);
  const face = (cut ? rest.slice(0, cut.index) : rest).trim();
  return face || value;
}

export function agentPromptTitle(
  text: string | undefined,
  max = 120,
): string | undefined {
  const face = agentUserFaceText(text);
  if (!face) {
    return undefined;
  }
  const line = face
    .split("\n")
    .map((part) => part.trim())
    .find((part) => part.length > 0);
  if (!line) {
    return undefined;
  }
  return line.length > max ? `${line.slice(0, Math.max(1, max - 1))}…` : line;
}

export type ActivityKind = "thought" | "tool" | "result" | "quiet" | "note";

const THOUGHT_NATIVE = /^(thinking(?:message)?|thought|reasoning)$/i;
const TOOL_NATIVE = /^(tool(?:\/?call)?|tool_call)$/i;
const RESULT_NATIVE = /^(tool(?:\/?result)?|tool_result)$/i;
const QUIET_NATIVE =
  /^(?:step\/(?:start|end)|turn\/(?:start|end)|session(?:\/|-)|agent\/|job\/|request\/|permission\/|sandbox\/|approval\/|system\/message|user\/message|assistant\/(?:message|attempt)|dsh\/)/i;

export function activityKind(item: {
  native_type?: string;
  body_text?: string;
  purpose?: string;
}): ActivityKind {
  const native = item.native_type?.trim() ?? "";
  const body = item.body_text?.replace(/\s+/g, " ").trim() ?? "";
  if (THOUGHT_NATIVE.test(native) || native === "thinkingMessage") {
    return "thought";
  }
  if (RESULT_NATIVE.test(native) || body === "tool/result") {
    return "result";
  }
  if (
    TOOL_NATIVE.test(native) ||
    item.purpose === "tool" ||
    native === "toolCall" ||
    body === "toolCall" ||
    body === "tool/call"
  ) {
    return "tool";
  }
  if (QUIET_NATIVE.test(native) || QUIET_NATIVE.test(body) || body === native) {
    if (
      /^(?:step\/|turn\/|session|agent\/|job\/|request\/|permission\/|sandbox\/|approval\/|system\/message|user\/message|assistant\/)/i.test(
        native || body,
      )
    ) {
      return "quiet";
    }
  }
  if (
    /^(?:step\/(?:start|end)|turn\/(?:start|end)|session-log-|agent\/inbox\/|job\/|request\/|permission\/preset|sandbox\/mode|approval\/policy|system\/message|user\/message|assistant\/message|dsh\/internal)/i.test(
      native || body,
    )
  ) {
    return "quiet";
  }
  return "note";
}

export function activityStepLabel(item: {
  native_type?: string;
  body_text?: string;
  purpose?: string;
  event?: { attrs?: { payload?: unknown } };
}): string {
  const kind = activityKind(item);
  const body = item.body_text?.replace(/\s+/g, " ").trim() ?? "";
  if (kind === "thought") {
    return "thought";
  }
  if (kind === "result") {
    return "result";
  }
  if (kind === "tool") {
    const fromPayload = toolNameFromPayload(item.event?.attrs?.payload);
    if (fromPayload) {
      return fromPayload;
    }
    if (body && body !== item.native_type && body !== "toolCall" && body !== "tool/call") {
      return humanToolName(body);
    }
    const native = item.native_type?.trim() ?? "";
    if (native && native !== "toolCall" && native !== "tool/call") {
      return humanToolName(native);
    }
    return "tool";
  }
  return body || item.native_type?.trim() || "activity";
}

export function humanToolName(raw: string | undefined): string {
  const value = (raw ?? "").trim();
  if (!value) {
    return "tool";
  }
  const stripped = value
    .replace(/^mcp(?:__|:)/i, "")
    .replace(/^regenic-context[-_:]/i, "");
  const parts = stripped.split(/__|\/|:/).filter(Boolean);
  const last = parts[parts.length - 1] ?? stripped;
  const named = last.replace(/^v1_/, "");
  if (named.includes("-") && /(?:^|-)(?:ask_user|send_message|start_task|remember|stay_quiet)$/i.test(named)) {
    return named.slice(named.lastIndexOf("-") + 1);
  }
  return named || value;
}

function toolNameFromPayload(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return undefined;
  }
  const record = payload as Record<string, unknown>;
  if (typeof record.name === "string" && record.name.trim()) {
    return humanToolName(record.name);
  }
  const toolCall = record.toolCall;
  if (!toolCall || typeof toolCall !== "object" || Array.isArray(toolCall)) {
    return undefined;
  }
  const call = toolCall as Record<string, unknown>;
  const mcp = asRecord(call.mcpToolCall);
  const mcpArgs = asRecord(mcp?.args);
  const mcpName =
    stringField(mcpArgs, "name") ?? stringField(mcpArgs, "toolName");
  if (mcpName) {
    return humanToolName(mcpName);
  }
  const listed = asRecord(call.getMcpToolsToolCall);
  const listedArgs = asRecord(listed?.args);
  const listedName = stringField(listedArgs, "toolName");
  if (listedName) {
    return humanToolName(listedName);
  }
  if (listed) {
    return "getMcpTools";
  }
  const key = Object.keys(call).find((name) => /ToolCall$/i.test(name));
  if (!key) {
    return undefined;
  }
  return key.replace(/ToolCall$/i, "") || "tool";
}

const HINT_FIELDS = [
  "question",
  "text",
  "message",
  "title",
  "query",
  "command",
  "path",
  "url",
  "key",
] as const;

export function activityStepHint(
  item: {
    native_type?: string;
    body_text?: string;
    purpose?: string;
    event?: { attrs?: { payload?: unknown } };
  },
  max = 80,
): string | undefined {
  const kind = activityKind(item);
  const raw =
    kind === "thought"
      ? item.body_text
      : kind === "tool"
        ? toolArgsHint(item.event?.attrs?.payload)
        : undefined;
  const line = raw
    ?.split("\n")
    .map((part) => part.replace(/\s+/g, " ").trim())
    .find((part) => part.length > 0);
  if (!line) {
    return undefined;
  }
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function toolArgsHint(payload: unknown): string | undefined {
  const record = asRecord(payload);
  const call = asRecord(record?.toolCall);
  const args = call
    ? asRecord(asRecord(asRecord(call.mcpToolCall)?.args)?.args) ??
      asRecord(
        asRecord(
          call[Object.keys(call).find((name) => /ToolCall$/i.test(name)) ?? ""],
        )?.args,
      )
    : asRecord(record?.args) ?? asRecord(record?.input);
  for (const field of HINT_FIELDS) {
    const value = stringField(args, field);
    if (value) {
      return value;
    }
  }
  return undefined;
}

export function activityGroupSeconds(items: InboxViewItem[]): number {
  const times = items
    .map((item) => Date.parse(item.event.occurred_at))
    .filter((time) => Number.isFinite(time));
  if (times.length < 2) {
    return 0;
  }
  return Math.round((Math.max(...times) - Math.min(...times)) / 1000);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function stringField(
  record: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export type ThreadDisplayRow =
  | { kind: "item"; id: string; item: InboxViewItem }
  | { kind: "activity"; id: string; items: InboxViewItem[] };

export function threadDisplayRows(
  items: InboxViewItem[],
  agent: boolean,
): ThreadDisplayRow[] {
  if (!agent) {
    return items.map((item) => ({ kind: "item", id: item.event.id, item }));
  }
  const rows: ThreadDisplayRow[] = [];
  let group: InboxViewItem[] = [];
  const flush = () => {
    if (group.length === 0) {
      return;
    }
    const visible = group.filter((item) => activityKind(item) !== "quiet");
    if (visible.length > 0) {
      rows.push({
        kind: "activity",
        id: `activity:${group[0]!.event.id}`,
        items: group,
      });
    }
    group = [];
  };
  for (const item of items) {
    if (item.record_class === "activity") {
      group.push(item);
      continue;
    }
    flush();
    if (
      (item.kind === "user" && isAgentProtocolUserText(item.body_text)) ||
      (item.kind === "assistant" && isAgentProtocolAssistantText(item.body_text))
    ) {
      continue;
    }
    rows.push({ kind: "item", id: item.event.id, item });
  }
  flush();
  return rows;
}

export function displayRowEventIds(row: ThreadDisplayRow): string[] {
  return row.kind === "activity"
    ? row.items.map((item) => item.event.id)
    : [row.item.event.id];
}

export function activityGroupSummary(items: InboxViewItem[]): {
  tools: string[];
  toolCount: number;
  thoughtCount: number;
  quietCount: number;
} {
  const tools: string[] = [];
  const seen = new Set<string>();
  let toolCount = 0;
  let thoughtCount = 0;
  let quietCount = 0;
  for (const item of items) {
    const kind = activityKind(item);
    if (kind === "quiet") {
      quietCount += 1;
      continue;
    }
    if (kind === "thought") {
      thoughtCount += 1;
      continue;
    }
    if (kind === "tool") {
      toolCount += 1;
      const label = activityStepLabel(item);
      if (!seen.has(label)) {
        seen.add(label);
        tools.push(label);
      }
    }
  }
  return { tools, toolCount, thoughtCount, quietCount };
}

export function agentDisplayText(item: InboxViewItem, agent: boolean): string {
  const raw = item.body_text ?? "";
  if (!agent || item.kind !== "user") {
    return raw;
  }
  return agentUserFaceText(raw) ?? raw;
}

export function firstAgentUserTitle(thread: InboxThread): string | undefined {
  for (const item of thread.messages) {
    if (item.kind !== "user") {
      continue;
    }
    const title = agentPromptTitle(item.body_text);
    if (title) {
      return title;
    }
  }
  return agentPromptTitle(thread.conversation_label ?? undefined);
}
