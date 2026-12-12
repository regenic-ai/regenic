export type AppPurpose = "chat" | "tasks" | "board" | "tools";
export type AppBrand = "feishu" | "dingtalk" | "cursor" | "copilot" | "dsh" | "insights" | "server";

export type PrimaryAction =
  | "add"
  | "adding"
  | "setup"
  | "open"
  | "fix"
  | "restart"
  | "incompatible"
  | "blocked";

const CHAT = /feishu|lark|dingtalk|wecom|wechat|slack|telegram|whatsapp|chat|message|飞书|钉钉|企微/;
const TASKS = /calendar|todo|schedule|jira|linear|日程|待办/;
const BOARD = /insight|dashboard|analytics|stats|看板|统计|观测/;
const TOOLS = /copilot|cursor|\bdsh\b|github/;

export function appPurpose(input: {
  id: string;
  name: string;
  description: string;
  kind: string;
  keywords?: string[];
}): AppPurpose {
  if (input.kind === "app") return "board";
  const hay = [
    input.id,
    input.name,
    input.description,
    ...(input.keywords ?? []),
  ].join(" ").toLowerCase();
  if (BOARD.test(hay)) return "board";
  if (CHAT.test(hay)) return "chat";
  if (TASKS.test(hay)) return "tasks";
  if (TOOLS.test(hay) || input.kind === "executor") return "tools";
  return "tools";
}

export const PURPOSE_ORDER: AppPurpose[] = ["chat", "tasks", "board", "tools"];

const BRAND_NAME_ZH: Record<AppBrand, string> = {
  feishu: "飞书",
  dingtalk: "钉钉",
  cursor: "Cursor",
  copilot: "Copilot",
  dsh: "DSH",
  insights: "观测统计",
  server: "团队服务",
};

const BRAND_NAME_EN: Record<AppBrand, string> = {
  feishu: "Feishu",
  dingtalk: "DingTalk",
  cursor: "Cursor",
  copilot: "Copilot",
  dsh: "DSH",
  insights: "Insights",
  server: "Team service",
};

const BRAND_SUMMARY_ZH: Record<AppBrand, string> = {
  feishu: "把飞书里的聊天同步过来，也可以在这里回复。",
  dingtalk: "把钉钉里的聊天同步过来，也可以在这里回复。",
  cursor: "从收件箱打开本机的 Cursor。",
  copilot: "用 Copilot 在这台电脑上处理任务。",
  dsh: "把 DSH 会话同步过来，也可以交给它处理工作。",
  insights: "查看同步量、运行结果和耗时。",
  server: "把团队服务里的消息接到这里。",
};

const BRAND_SUMMARY_EN: Record<AppBrand, string> = {
  feishu: "Sync Feishu chats here and reply from this Mac.",
  dingtalk: "Sync DingTalk chats here and reply from this Mac.",
  cursor: "Open a local Cursor agent from the inbox.",
  copilot: "Hand work to Copilot on this Mac.",
  dsh: "Sync DSH sessions here and hand work to DSH.",
  insights: "See sync volume, run results, and timing.",
  server: "Bring messages from a team service into the inbox.",
};

export function appBrand(id: string, keywords: string[] = []): AppBrand | null {
  const hay = `${id} ${keywords.join(" ")}`.toLowerCase();
  if (/feishu|\blark\b/.test(hay)) return "feishu";
  if (/dingtalk/.test(hay)) return "dingtalk";
  if (/copilot/.test(hay)) return "copilot";
  if (/cursor/.test(hay)) return "cursor";
  if (/\bdsh\b/.test(hay)) return "dsh";
  if (/insight/.test(hay)) return "insights";
  if (/server-app|server app/.test(hay)) return "server";
  return null;
}

export function friendlyAppName(id: string, fallback: string, locale: string, keywords: string[] = []): string {
  const brand = appBrand(id, keywords);
  if (!brand) return fallback;
  return (locale.startsWith("zh") ? BRAND_NAME_ZH : BRAND_NAME_EN)[brand];
}

const PURPOSE_SUMMARY_ZH: Record<AppPurpose, string> = {
  chat: "把聊天同步到这里，也可以在这里回复。",
  tasks: "把日程和任务同步过来，在这里查看。",
  board: "查看已经在 Regenic 里的活动。",
  tools: "使用这台电脑上已有的工具。",
};

const PURPOSE_SUMMARY_EN: Record<AppPurpose, string> = {
  chat: "Sync chats here and reply from this Mac.",
  tasks: "Sync calendar and tasks and see them here.",
  board: "See activity already in Regenic.",
  tools: "Use a tool already on this Mac.",
};

export function friendlyAppSummary(id: string, fallback: string, locale: string, keywords: string[] = []): string {
  const brand = appBrand(id, keywords);
  const zh = locale.startsWith("zh");
  if (brand) return (zh ? BRAND_SUMMARY_ZH : BRAND_SUMMARY_EN)[brand];
  const trimmed = fallback.trim();
  if (trimmed && !isJargonCopy(trimmed)) return trimmed;
  const purpose = appPurpose({ id, name: trimmed, description: trimmed, kind: "connector", keywords });
  return (zh ? PURPOSE_SUMMARY_ZH : PURPOSE_SUMMARY_EN)[purpose];
}

const CAP_ZH: Record<AppBrand, string[]> = {
  feishu: ["把飞书聊天同步到这里", "在这里回复消息", "数据保存在这台电脑上"],
  dingtalk: ["把钉钉聊天同步到这里", "在这里回复消息", "数据保存在这台电脑上"],
  cursor: ["从收件箱打开本机 Cursor", "把对话留在这台电脑上", "不用离开 Regenic"],
  copilot: ["把任务交给本机 Copilot", "结果回到收件箱", "数据留在这台电脑上"],
  dsh: ["把 DSH 会话同步过来", "把工作交给 DSH", "数据保存在这台电脑上"],
  insights: ["查看同步量", "查看运行结果", "查看耗时"],
  server: ["把团队服务的消息接到这里", "在这里继续处理", "数据保存在这台电脑上"],
};

const CAP_EN: Record<AppBrand, string[]> = {
  feishu: ["Sync Feishu chats here", "Reply from this Mac", "Keep data on this computer"],
  dingtalk: ["Sync DingTalk chats here", "Reply from this Mac", "Keep data on this computer"],
  cursor: ["Open local Cursor from the inbox", "Keep the thread on this Mac", "No need to leave Regenic"],
  copilot: ["Hand work to Copilot on this Mac", "See results in the inbox", "Keep data on this computer"],
  dsh: ["Sync DSH sessions here", "Hand work to DSH", "Keep data on this computer"],
  insights: ["See sync volume", "See run results", "See timing"],
  server: ["Bring team-service messages here", "Keep working in Regenic", "Keep data on this computer"],
};

const CAP_PURPOSE_ZH: Record<AppPurpose, string[]> = {
  chat: ["把聊天同步到这里", "在这里回复", "数据保存在这台电脑上"],
  tasks: ["把日程和任务同步过来", "在这里查看待办", "数据保存在这台电脑上"],
  board: ["查看已经在 Regenic 里的活动", "用图表看趋势", "数据留在这台电脑上"],
  tools: ["使用这台电脑上已有的工具", "在收件箱里继续处理", "数据留在本机"],
};

const CAP_PURPOSE_EN: Record<AppPurpose, string[]> = {
  chat: ["Sync chats here", "Reply from this Mac", "Keep data on this computer"],
  tasks: ["Sync calendar and tasks", "See what’s due here", "Keep data on this computer"],
  board: ["See activity already in Regenic", "Spot trends in a dashboard", "Keep data on this computer"],
  tools: ["Use a tool already on this Mac", "Keep working from the inbox", "Keep data here"],
};

export function appCapabilities(input: {
  id: string;
  purpose: AppPurpose;
  locale: string;
  keywords?: string[];
}): string[] {
  const brand = appBrand(input.id, input.keywords);
  const table = input.locale.startsWith("zh")
    ? (brand ? CAP_ZH[brand] : CAP_PURPOSE_ZH[input.purpose])
    : (brand ? CAP_EN[brand] : CAP_PURPOSE_EN[input.purpose]);
  return table.slice(0, 3);
}

const SKIP_CHANGE = /首个独立发布|通过应用市场按\s*npm|插件 ID|regenic-extension|connector_protocol|package\.json/i;
const KEEP_CHANGE = /同步|显示|回复|安装|登录|稳定|耗时|看板|筛选|白屏|步骤|会话|消息/;

export function humanizeChange(text: string | null | undefined): string | null {
  if (!text?.trim()) return null;
  const kept: string[] = [];
  for (const raw of text.split(/\n+/)) {
    const line = raw.replace(/^[-*•]\s*/, "").trim();
    if (!line || SKIP_CHANGE.test(line)) continue;
    if (isJargonCopy(line) && !KEEP_CHANGE.test(line)) continue;
    const cleaned = cleanJargon(line);
    if (cleaned.length >= 4) kept.push(cleaned);
  }
  if (kept.length === 0) return null;
  return kept.slice(0, 2).join(kept[0].endsWith("。") || kept[0].endsWith(".") ? " " : "。");
}

export function isJargonCopy(line: string): boolean {
  return /内核|插件|npm|plugin|kernel|@[\w.-]+\/[\w.-]+|connector[_\s]?type|完整性|摘要|ECONN|ENOENT|TypeError|status \d+/i.test(line);
}

export function friendlyActionError(text: string | null | undefined, fallback: string): string {
  const trimmed = text?.trim() ?? "";
  if (!trimmed || isJargonCopy(trimmed) || /^(Error|error):/.test(trimmed)) return fallback;
  return trimmed;
}

export function showAppInTab(
  tab: "discover" | "mine",
  added: boolean,
  searching: boolean,
): boolean {
  if (tab === "mine") return added;
  return !added || searching;
}

function cleanJargon(line: string): string {
  return line
    .replace(/`[^`]+`/g, "")
    .replace(/@[\w.-]+\/[\w.-]+/g, "")
    .replace(/插件/g, "应用")
    .replace(/连接器/g, "应用")
    .replace(/Regenic 内核/g, "Regenic")
    .replace(/内核/g, "")
    .replace(/\bnpm\b/gi, "")
    .replace(/\s{2,}/g, " ")
    .replace(/[，,、\s]+$/g, "")
    .trim();
}

export function shouldRestartAfterAdd(input: {
  wasAdded: boolean;
  restartRequired: boolean;
  runtimeReady: boolean;
}): boolean {
  if (input.wasAdded) return input.restartRequired;
  return !input.runtimeReady;
}

export function isDevLinked(source?: {
  type?: string;
  mode?: string;
} | null): boolean {
  if (!source) return false;
  return source.mode === "link" || source.type === "directory" || source.type === "env";
}

export function isAdded(entry?: { uninstalled?: boolean } | null): boolean {
  return Boolean(entry && !entry.uninstalled);
}

export function primaryAction(input: {
  added: boolean;
  enabled: boolean;
  compatible: boolean;
  blocked?: string | null;
  busy?: boolean;
  restartPending?: boolean;
  runtimeFailed?: boolean;
  needsSetup?: boolean;
  needsAttention?: boolean;
}): PrimaryAction {
  if (input.busy) return "adding";
  if (input.blocked) return "blocked";
  if (!input.compatible) return "incompatible";
  if (!input.added) return "add";
  if (input.restartPending) return "restart";
  if (!input.enabled || input.runtimeFailed || input.needsAttention) return "fix";
  if (input.needsSetup) return "setup";
  return "open";
}

export type FixKind = "enable" | "reload" | "setup" | "retry" | "restart";

export function fixKind(input: {
  enabled: boolean;
  runtimeFailed?: boolean;
  restartPending?: boolean;
  needsSetup?: boolean;
  needsAttention?: boolean;
}): FixKind {
  if (input.restartPending) return "restart";
  if (!input.enabled) return "enable";
  if (input.runtimeFailed) return "reload";
  if (input.needsSetup) return "setup";
  if (input.needsAttention) return "retry";
  return "reload";
}

export function pickSetupFields<T extends { advanced?: boolean }>(
  fields: T[],
  limit = 3,
): { shown: T[]; extra: T[] } {
  const basic = fields.filter((field) => !field.advanced);
  const advanced = fields.filter((field) => field.advanced);
  return {
    shown: basic.slice(0, limit),
    extra: [...basic.slice(limit), ...advanced],
  };
}

export async function waitUntil(
  check: () => Promise<boolean>,
  options: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? 12_000;
  const intervalMs = options.intervalMs ?? 400;
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return check();
}

export function latestChange(releases: Array<{ changelog?: string | null; version: string }>, fallback: Array<{ subject: string }>): string | null {
  for (const release of releases) {
    const line = humanizeChange(release.changelog);
    if (line) return line;
  }
  for (const item of fallback) {
    const line = humanizeChange(item.subject);
    if (line) return line;
  }
  return null;
}

export function humanizedChanges(releases: Array<{ changelog?: string | null; version: string }>): string[] {
  return releases.flatMap((release) => {
    const line = humanizeChange(release.changelog);
    return line ? [line] : [];
  });
}
