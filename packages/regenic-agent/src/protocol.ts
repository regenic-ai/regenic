/** Text protocol the app teaches every executor. The kernel never parses it. */

export const PROTOCOL_GUIDE = [
  "用下面的行首回复。不要改用执行器自己的格式。",
  "SAY",
  "给用户看的一句回复",
  "QUIET",
  "不说话",
  "ASK",
  "问题正文",
  "- 选项",
  "没有选项时只写问题，用户填写一句回答。",
  "SEND <thread_id>",
  "确认后才会发出的草稿",
  "TASK <标题>",
  "后台任务说明",
  "REMEMBER about|rule|log",
  "要记住的一行",
  "NOTE",
  "只进活动、不给用户看的一行",
].join("\n");

export type AgentAction =
  | { type: "say"; text: string }
  | { type: "quiet" }
  | { type: "ask"; question: string; options: string[] }
  | { type: "send"; threadId: string; text: string }
  | { type: "task"; title: string; instruction: string }
  | { type: "remember"; kind: "about" | "rule" | "log"; text: string }
  | { type: "note"; text: string };

const DIRECTIVE = /^(SAY|QUIET|ASK|SEND|TASK|REMEMBER|NOTE)(?:[ \t]+(\S(?:.*\S)?))?[ \t]*$/;

export function parseAgentText(input: string): AgentAction[] {
  const lines = input.replace(/\r\n/g, "\n").split("\n");
  if (!lines.some((line) => DIRECTIVE.test(line.trim()))) {
    const text = input.trim();
    return text ? [{ type: "say", text }] : [{ type: "quiet" }];
  }
  const blocks: Array<{ name: string; rest: string; body: string[] }> = [];
  for (const line of lines) {
    const matched = DIRECTIVE.exec(line.trim());
    if (matched?.[1]) {
      blocks.push({ name: matched[1], rest: matched[2] ?? "", body: [] });
      continue;
    }
    blocks.at(-1)?.body.push(line);
  }
  return blocks.flatMap((block) => actionOf(block));
}

export function composeInstruction(input: { memory: string; envelope: string }): string {
  return `${input.memory}\n\n${PROTOCOL_GUIDE}\n\n${input.envelope}`.trim();
}

export function chatEnvelope(now: Date, text: string): string {
  const stamp = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(now);
  return `[${stamp} Asia/Shanghai · 主聊天]\n${text}`;
}

function actionOf(block: { name: string; rest: string; body: string[] }): AgentAction[] {
  const body = block.body.join("\n").trim();
  if (block.name === "QUIET") return [{ type: "quiet" }];
  if (block.name === "SAY") return body ? [{ type: "say", text: body }] : [];
  if (block.name === "NOTE") return body ? [{ type: "note", text: body }] : [];
  if (block.name === "ASK") {
    const lines = body.split("\n");
    const options = lines
      .filter((line) => line.trim().startsWith("- "))
      .map((line) => line.trim().slice(2).trim())
      .filter((line) => line.length > 0);
    const question = lines.filter((line) => !line.trim().startsWith("- ")).join("\n").trim();
    return question ? [{ type: "ask", question, options }] : [];
  }
  if (block.name === "SEND") {
    return block.rest && body ? [{ type: "send", threadId: block.rest, text: body }] : [];
  }
  if (block.name === "TASK") {
    return block.rest && body ? [{ type: "task", title: block.rest, instruction: body }] : [];
  }
  if (block.name === "REMEMBER") {
    const kind = block.rest === "about" || block.rest === "rule" || block.rest === "log"
      ? block.rest
      : null;
    const text = body.split("\n").map((line) => line.trim()).find((line) => line.length > 0) ?? "";
    return kind && text ? [{ type: "remember", kind, text }] : [];
  }
  return [];
}
