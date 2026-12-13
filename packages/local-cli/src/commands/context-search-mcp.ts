import { THREAD_WINDOW_PAGE_LIMIT } from "@regenic/domain";
import {
  assertObjectKeys,
  optionString,
  type CliOutput,
  type CommandOptions,
} from "../cli-runtime";
import {
  arrayProperty,
  asObject,
  integerProperty,
  requestPersonalApi,
  requiredString,
  runMcpStdio,
  safeMcpBaseUrl,
  stringProperty,
  tool,
} from "./mcp-runtime";

const boundaryProperty = {
  type: "object",
  additionalProperties: false,
  properties: {
    occurred_at: stringProperty(),
    event_id: stringProperty(),
  },
  required: ["occurred_at", "event_id"],
};

const TOOLS = [
  tool(
    "search_conversations",
    "Search ordinary app chats and files. Agent and executor sessions are left out unless app_class is \"agent\" or \"all\". Returns bounded conversation windows plus exact file matches in items[].matches; file-only hits have no message anchor. Unlocated semantic hits remain Event-level evidence. newest and oldest return only messages that share the query words, ordered by time, so a paraphrase is missing. relevance (the default) also matches by meaning, and the list is not in time order. Each call returns one page (limit, max 20). If has_more is true, call again with the same query, sort, filters, kind, app_class, and context, and pass next_cursor as cursor. newest and oldest can continue until exhausted is true. relevance stops after the top 100; result_limit then names that bound. Treat cursor as an opaque string. If the cursor is rejected because results changed, search again without a cursor. When the question names a source, conversation, sender, or time window, pass that in filters instead of leaving it only in the query. Times are ISO-8601.",
    {
      query: stringProperty(),
      app_class: { type: "string", enum: ["app", "agent", "all"] },
      kind: { type: "string", enum: ["all", "messages", "files"] },
      sort: {
        type: "string",
        enum: ["relevance", "newest", "oldest"],
        description: "relevance (default) also matches by meaning, so a paraphrase can appear, and the list is not in time order. newest and oldest return only messages that share the query words, at that end of time.",
      },
      cursor: {
        ...stringProperty(),
        maxLength: 512,
        description: "Opaque next_cursor from the previous page. Reuse the same query, sort, filters, kind, app_class, and context.",
      },
      limit: integerProperty(1, 20),
      filters: {
        type: "object",
        additionalProperties: false,
        description: "Bounds applied before ranking.",
        properties: {
          sources: { ...arrayProperty(stringProperty()), description: "Connector sources." },
          thread_ids: { ...arrayProperty(stringProperty()), description: "Limit to these conversations." },
          actor_ids: { ...arrayProperty(stringProperty()), description: "Limit to these senders." },
          occurred_after: { ...stringProperty(), description: "Inclusive start, ISO-8601." },
          occurred_before: { ...stringProperty(), description: "Inclusive end, ISO-8601." },
        },
      },
      context: {
        type: "object",
        additionalProperties: false,
        properties: {
          before: integerProperty(0, 12),
          after: integerProperty(0, 12),
          reply_depth: integerProperty(0, 8),
          max_messages: integerProperty(1, 100),
        },
      },
      locale: stringProperty(),
    },
    ["query"],
  ),
  tool(
    "read_conversation_window",
    "Continue a search_conversations result from a returned before, after or gap boundary using the same conversation read_epoch.",
    {
      thread_id: stringProperty(),
      read_epoch: stringProperty(),
      direction: { type: "string", enum: ["before", "after"] },
      boundary: boundaryProperty,
      until: boundaryProperty,
      limit: integerProperty(1, THREAD_WINDOW_PAGE_LIMIT),
      locale: stringProperty(),
    },
    ["thread_id", "read_epoch", "direction", "boundary"],
  ),
];

export async function runContextSearchMcp(
  options: CommandOptions,
  env: NodeJS.ProcessEnv,
  stdout: CliOutput,
): Promise<void> {
  assertObjectKeys(options, new Set(["base-url"]), "context-search-mcp option");
  const baseUrl = safeMcpBaseUrl(
    optionString(options, "base-url")
      ?? env.REGENIC_API_URL
      ?? "http://127.0.0.1:4370",
    "Context search MCP",
  );
  const apiKey = env.REGENIC_PERSONAL_API_KEY?.trim();
  await runMcpStdio({
    name: "regenic-context-search",
    tools: TOOLS,
    stdout,
    callTool: (params) => callTool(baseUrl, apiKey, params),
    errorFallback: "Context search MCP request failed",
  });
}

async function callTool(
  baseUrl: URL,
  apiKey: string | undefined,
  params: unknown,
): Promise<unknown> {
  const object = asObject(params, "tools/call params");
  const name = requiredString(object.name, "tool name");
  const args = asObject(object.arguments ?? {}, "tool arguments");
  const locale = typeof args.locale === "string" && args.locale.trim()
    ? args.locale.trim()
    : "en";
  if (locale.length > 64) {
    throw new Error("locale must not exceed 64 characters");
  }
  const payload = Object.fromEntries(
    Object.entries(args).filter(([key]) => key !== "locale"),
  );
  if (name === "search_conversations") {
    return requestPersonalApi({
      baseUrl,
      apiKey,
      method: "POST",
      path: `/v1/me/context/search/expand?locale=${encodeURIComponent(locale)}`,
      payload,
    });
  }
  if (name === "read_conversation_window") {
    return requestPersonalApi({
      baseUrl,
      apiKey,
      method: "POST",
      path: `/v1/me/context/search/window?locale=${encodeURIComponent(locale)}`,
      payload,
    });
  }
  throw new Error(`Unknown tool: ${name}`);
}
