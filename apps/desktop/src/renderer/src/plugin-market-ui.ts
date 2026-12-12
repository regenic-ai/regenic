export type AppPurpose = "chat" | "tasks" | "board" | "tools";

export type PrimaryAction =
  | "add"
  | "adding"
  | "setup"
  | "open"
  | "fix"
  | "restart"
  | "incompatible"
  | "blocked";

const CHAT = /chat|message|messaging|\bim\b|聊天|消息|通讯/;
const TASKS = /calendar|todo|schedule|task|日程|待办|任务/;
const BOARD = /insight|dashboard|analytics|stats|看板|统计|观测/;
const TOOLS = /agent|tool|executor|automation|工具|自动化/;

export function appPurpose(input: {
  id: string;
  name: string;
  description: string;
  kind: string;
  keywords?: string[];
  categories?: string[];
}): AppPurpose {
  if (input.kind === "app") return "board";
  const hay = [
    input.id,
    input.name,
    input.description,
    ...(input.keywords ?? []),
    ...(input.categories ?? []),
  ].join(" ").toLowerCase();
  if (BOARD.test(hay)) return "board";
  if (CHAT.test(hay)) return "chat";
  if (TASKS.test(hay)) return "tasks";
  if (TOOLS.test(hay) || input.kind === "executor") return "tools";
  return "tools";
}

export const PURPOSE_ORDER: AppPurpose[] = ["chat", "tasks", "board", "tools"];

export function localizedAppText(
  values: Record<string, string> | undefined,
  locale: string,
  fallback = "",
): string {
  return localizedValue(values, locale)?.trim() || fallback.trim();
}

export function localizedAppList(
  values: Record<string, string[]> | undefined,
  locale: string,
): string[] {
  return (localizedValue(values, locale) ?? [])
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, 3);
}

function localizedValue<T>(values: Record<string, T> | undefined, locale: string): T | undefined {
  if (!values) return undefined;
  return values[locale] ?? values[locale.split("-")[0]] ?? values.en ?? Object.values(values)[0];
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
