# Context Search MCP

The Context Search MCP server lets Cursor and other MCP clients retrieve authorized conversation context directly from Regenic. It returns bounded conversation windows rather than isolated search snippets, including the identifiers an Agent needs to cite and continue the read safely.

## Build and configure

Build the local CLI:

```powershell
pnpm --filter @regenic/local-cli... build
```

Add this stdio server to the MCP client. Replace the checkout path, API URL, and key:

```json
{
  "mcpServers": {
    "regenic-context-search": {
      "command": "node",
      "args": [
        "C:\\path\\to\\regenic\\packages\\local-cli\\dist\\main.js",
        "context-search-mcp",
        "--base-url",
        "http://127.0.0.1:4370"
      ],
      "env": {
        "REGENIC_PERSONAL_API_KEY": "<personal API key>"
      }
    }
  }
}
```

The server accepts HTTPS or loopback HTTP. The key may be omitted only when the loopback Personal API does not require one.

## Tools

### `search_conversations`

Accepts optional `kind: "all" | "messages" | "files"` (default `all`). File
matches are in `items[].matches`, with immutable Event/hash + part identity and
verified text ranges when available. File-only hits have no conversation window;
do not infer a message or page match from them. Legacy unlocated semantic hits
remain Event-level evidence. Conversation windows and continuation rules below
apply only to returned message/Event anchors.

Searches current authorized text and expands each hit into a bounded conversation window. Ordinary apps are searched by default. Agent and executor sessions, including earlier executor answers, stay out unless `app_class` is `agent` or `all` (`app` is the default).

```json
{
  "query": "Did all previously selected creators reply?",
  "limit": 10,
  "filters": {
    "sources": ["slack"]
  },
  "context": {
    "before": 4,
    "after": 4,
    "reply_depth": 8,
    "max_messages": 40
  },
  "locale": "en"
}
```

The structured result includes:

- conversation `thread_id`, `read_epoch`, title and channel label;
- `anchor_event_ids` selected by search;
- message `event_id`, source-native `external_id`, `content_hash`, actor, timestamp and full selected text;
- `parent_external_id` and resolved `reply_to_event_id`;
- `selection_reason`: `hit`, `neighbor`, or `reply_target`;
- `truncated` plus `continuation.before`, `continuation.after`, and `continuation.gaps`;
- `has_more`, `next_cursor`, `exhausted`, and optional `result_limit` for later hit pages;
- retrieval degradation and bounded-completeness metadata.

Each call returns one page (`limit`, max 20). If `has_more` is true, call again with the same query, sort, filters, kind, `app_class`, and context, and pass `next_cursor` as `cursor`. newest and oldest can continue until `exhausted` is true. relevance stops after the top 100; `result_limit` then names that bound. Treat `cursor` as an opaque string. If the cursor is rejected because results changed, search again without a cursor.

### `read_conversation_window`

Reads omitted context from a continuation returned by `search_conversations`. Always copy `thread_id` and `read_epoch` from the same conversation result.

For a `before` or `after` continuation, pass that boundary and its direction. For a gap, read forward from `gap.after` and set `until` to `gap.before`:

```json
{
  "thread_id": "slack:C123",
  "read_epoch": "authorized:...",
  "direction": "after",
  "boundary": {
    "occurred_at": "2026-10-24T08:00:00.000Z",
    "event_id": "event-before-gap"
  },
  "until": {
    "occurred_at": "2026-10-24T09:00:00.000Z",
    "event_id": "event-after-gap"
  },
  "limit": 40,
  "locale": "en"
}
```

If the underlying conversation changed, Regenic rejects the stale `read_epoch`; run `search_conversations` again instead of combining old and new evidence.

## Agent run endpoint

Work runs do not need the stdio server. When a recipe includes context and the local executor can mount MCP, Regenic exposes a streamable HTTP endpoint on the Personal API:

```text
POST http://127.0.0.1:4370/v1/agent/context/mcp
Authorization: Bearer <credential>
```

- **Run token** (`rgc1.…`): scoped to one run. Cursor and other executors that accept MCP servers at session creation get it automatically as the `regenic-context` server.
- **Agent key** (`rgk1.…`): for DSH, which loads MCP servers from config. Regenic adds a `regenic-context` entry (between `# BEGIN regenic-context` / `# END regenic-context` markers) to `$DSH_HOME/cordis.patch.yml` (default `~/.dsh`). With this key every tool call must pass the `run_id` written in `AGENTS.md`. Regenic leaves files it cannot edit safely untouched and falls back to pushing the chat. After writing the entry, Regenic waits up to 5 seconds for DSH to reload it and list the tools; if DSH does not, that run gets the chat pushed and later runs read it. The key is derived from `.regenic-agent-context-secret` in the data directory, so it survives kernel restarts and the entry stays unchanged.

Both credentials are read-only and work only while the run is `running` or `waiting_human` and less than 24 hours old. Requests with an `Origin` header are rejected. The endpoint needs the Personal API to be enabled.

Tools:

| Tool | Purpose |
|---|---|
| `read_task_conversation` | Read the run's own conversation around the task message (`before`, `after`, optional `event_id`). Call this first. |
| `read_conversation_window` | Continue reading before, after or between returned boundaries, as above. |
| `search_conversations` | Search all conversations. One page per call (`limit` max 20). If `has_more`, continue with `next_cursor`. Hits may be about someone else; confirm before relying on them. |

Each call is recorded on the run and shown in the desktop thread as "Agent looked up chat history".

## Agent guidance

1. Treat search hits as anchors, not as complete answers.
2. Keep `event_id` and `content_hash` with every factual citation.
3. When `has_more` is true, continue with `next_cursor` before concluding.
4. Read window continuations when `truncated` is true and the omitted area can affect the answer.
5. Do not interpret absence from conversation context as a negative business fact.
6. Query the authorized business system for current status before making customer-facing claims.

The server exposes read-only context tools. It does not grant new authorization, execute business queries, approve drafts, or send messages.
