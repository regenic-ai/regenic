/**
 * Agent session user turns often arrive wrapped in an executor brief.
 * Titles and the workbench face should show the person's words, not the brief.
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

export function isAgentProtocolUserText(text: string | undefined): boolean {
  return PROTOCOL_USER.test((text ?? "").trim());
}

export function looksLikeAgentBrief(text: string | undefined): boolean {
  const value = (text ?? "").replace(/\r\n/g, "\n").trim();
  if (!value) {
    return false;
  }
  return BRIEF_HEADING.test(value) && BRIEF_HINT.test(value);
}

/** Visible user words from an agent-session prompt, or the original text. */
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
