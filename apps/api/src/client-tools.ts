import type { JsonValue } from "@regenic/domain";
import { PersonalConnectorError } from "./personal-errors";
import { isScheduleToolName } from "./schedule-tools";

export const CLIENT_TOOLS_CAPABILITY = "client_tools_v1";

const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const TOOL_LIMIT = 16;
const SCHEMA_LIMIT = 8_000;
const RESERVED = new Set([
  "read_task_conversation",
  "read_conversation_window",
  "search_conversations",
]);

export interface ClientToolDefinition {
  name: string;
  description: string;
  input_schema: Record<string, JsonValue>;
}

export interface ClientToolCall {
  call_id: string;
  run_id: string;
  name: string;
  arguments: Record<string, unknown>;
  created_at: string;
  result?: unknown;
  error?: string;
  client_request_id?: string;
}

export interface ClientToolState {
  calls: ClientToolCall[];
  resume_needed?: boolean;
  /** Call ids whose results already went out on a successful resume. */
  delivered?: string[];
  /** Call ids included in the resume that is in flight. */
  resuming?: string[];
  /** The client marked this run as having no user-facing result. */
  quiet?: boolean;
}

export function appClientToolsKey(appId: string): string {
  return `app-client-tools:${appId}`;
}

export function reportAppId(config: Record<string, unknown> | undefined): string | undefined {
  const report = config?.report_to;
  if (!report || typeof report !== "object" || Array.isArray(report)) return undefined;
  const appId = (report as { app_id?: unknown }).app_id;
  return typeof appId === "string" && appId.trim() ? appId.trim() : undefined;
}

export function clientToolStateKey(runId: string): string {
  return `client-tools:${runId}`;
}

export function parseClientTools(value: unknown): ClientToolDefinition[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > TOOL_LIMIT) {
    throw invalid("client_tools must be a list of at most 16 tools");
  }
  const seen = new Set<string>();
  const tools = value.map((item) => parseClientTool(item, seen));
  if (JSON.stringify(tools).length > SCHEMA_LIMIT) {
    throw invalid("client_tools is too long");
  }
  return tools;
}

export function clientToolsFromConfig(
  config: Record<string, unknown> | undefined,
): ClientToolDefinition[] {
  const parsed = parseClientTools(config?.client_tools);
  return parsed ?? [];
}

/** Copy the tools an app last declared onto a run that reports to that app. */
export function withDeclaredClientTools(
  config: Record<string, unknown> | undefined,
  tools: ClientToolDefinition[] | undefined,
): Record<string, unknown> | undefined {
  if (!config || Array.isArray(config.client_tools) || !tools?.length) return config;
  return { ...config, client_tools: tools };
}

/** Names whose definitions disagree across active runs are omitted. */
export function unionDeclaredTools(groups: readonly ClientToolDefinition[][]): ClientToolDefinition[] {
  const chosen = new Map<string, ClientToolDefinition | null>();
  for (const tools of groups) {
    for (const tool of tools) {
      const prior = chosen.get(tool.name);
      if (prior === undefined) chosen.set(tool.name, tool);
      else if (prior && canonicalJson(prior) !== canonicalJson(tool)) chosen.set(tool.name, null);
    }
  }
  return [...chosen.values()].filter((tool): tool is ClientToolDefinition => tool !== null);
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(sortJson(value));
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, sortJson(item)]),
  );
}

export function argumentProblem(
  tool: ClientToolDefinition,
  args: Record<string, unknown>,
): string | undefined {
  const required = asRequired(tool.input_schema.required);
  const properties = asProperties(tool.input_schema.properties);
  return required.find((key) => !requiredValue(args[key], properties[key]));
}

function requiredValue(value: unknown, schema: unknown): boolean {
  if (value === undefined || value === null || value === "") return false;
  const type = schema && typeof schema === "object" && !Array.isArray(schema)
    ? (schema as { type?: unknown }).type
    : undefined;
  const record = schema && typeof schema === "object" && !Array.isArray(schema)
    ? schema as { minItems?: unknown; minLength?: unknown }
    : undefined;
  if (type === "string") {
    if (typeof value !== "string") return false;
    const min = typeof record?.minLength === "number" ? record.minLength : 1;
    return value.trim().length >= min;
  }
  if (type === "array") {
    if (!Array.isArray(value)) return false;
    const min = typeof record?.minItems === "number" ? record.minItems : 0;
    return value.length >= min;
  }
  if (type === "object") return Boolean(value) && typeof value === "object" && !Array.isArray(value);
  if (type === "boolean") return typeof value === "boolean";
  if (type === "number") return typeof value === "number";
  if (typeof value === "string") return value.trim().length > 0;
  return true;
}

export function pendingClientCalls(state: ClientToolState | null): ClientToolCall[] {
  return (state?.calls ?? []).filter((call) => call.result === undefined && call.error === undefined);
}

export function clientToolDefinitions(tools: readonly ClientToolDefinition[], agent: boolean) {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: {
      ...tool.input_schema,
      type: "object",
      properties: agent
        ? { run_id: { type: "string", minLength: 1 }, ...(asProperties(tool.input_schema.properties)) }
        : asProperties(tool.input_schema.properties),
      required: agent
        ? ["run_id", ...asRequired(tool.input_schema.required)]
        : asRequired(tool.input_schema.required),
    },
  }));
}

export function clientToolResultText(calls: readonly ClientToolCall[], quiet = false): string {
  const lines = calls.map((call) => {
    if (call.error) return `${call.call_id} ${call.name} error: ${call.error}`;
    return `${call.call_id} ${call.name} ${JSON.stringify(call.result ?? null)}`;
  });
  return [
    quiet
      ? "客户端工具已经返回结果。这一轮没有需要告诉用户的内容，不要再写给用户。"
      : "客户端工具已经返回结果。根据结果继续，不要重复调用已经完成的工具。",
    ...lines,
  ].join("\n");
}

export function sameClientResult(
  call: ClientToolCall,
  input: { result?: unknown; error?: string },
): boolean {
  return JSON.stringify(call.result ?? null) === JSON.stringify(input.result ?? null)
    && (call.error ?? "") === (input.error ?? "");
}

function parseClientTool(value: unknown, seen: Set<string>): ClientToolDefinition {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw invalid("Each client tool must be an object");
  }
  const record = value as Record<string, unknown>;
  if (typeof record.name !== "string" || !TOOL_NAME.test(record.name)) {
    throw invalid("client tool name is invalid");
  }
  if (RESERVED.has(record.name) || isScheduleToolName(record.name)) {
    throw invalid(`client tool name is reserved: ${record.name}`);
  }
  if (seen.has(record.name)) throw invalid("client tool names must be unique");
  seen.add(record.name);
  if (typeof record.description !== "string" || !record.description.trim() || record.description.length > 500) {
    throw invalid("client tool description is invalid");
  }
  const schema = record.input_schema;
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    throw invalid("client tool input_schema must be an object");
  }
  return {
    name: record.name,
    description: record.description.trim(),
    input_schema: schema as Record<string, JsonValue>,
  };
}

function asProperties(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function asRequired(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function invalid(message: string): PersonalConnectorError {
  return new PersonalConnectorError("invalid_config", message, 400);
}
