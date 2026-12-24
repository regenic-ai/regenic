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

export function clientToolResultText(calls: readonly ClientToolCall[]): string {
  const lines = calls.map((call) => {
    if (call.error) return `${call.call_id} ${call.name} error: ${call.error}`;
    return `${call.call_id} ${call.name} ${JSON.stringify(call.result ?? null)}`;
  });
  return [
    "客户端工具已经返回结果。根据结果继续，不要重复调用已经完成的工具。",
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
