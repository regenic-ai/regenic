/** Keep checked answers when a poll redraws the chat. Identical markup is left alone. */
export function retainCardChoices(
  chat: {
    getAttribute(name: string): string | null;
    setAttribute(name: string, value: string): void;
    innerHTML: string;
    querySelectorAll(selector: string): Iterable<{
      value: string;
      closest(selector: string): { getAttribute(name: string): string | null } | null;
    }>;
    querySelector(selector: string): null | {
      querySelector(selector: string): null | {
        querySelectorAll(selector: string): Iterable<{ value: string; checked: boolean }>;
      };
    };
  },
  html: string,
): void {
  const checks = [];
  for (const input of chat.querySelectorAll("input:checked")) {
    const card = input.closest("[data-card]");
    const question = input.closest("[data-question]");
    const cardId = card ? card.getAttribute("data-card") : "";
    const questionId = question ? question.getAttribute("data-question") : "";
    if (!cardId || !questionId) continue;
    checks.push({ card: cardId, question: questionId, value: input.value });
  }
  if (chat.getAttribute("data-markup") === html) return;
  chat.setAttribute("data-markup", html);
  chat.innerHTML = html;
  for (const item of checks) {
    const card = chat.querySelector('[data-card="' + item.card.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"]');
    const question = card
      ? card.querySelector('[data-question="' + item.question.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"]')
      : null;
    if (!question) continue;
    for (const option of question.querySelectorAll("input")) {
      if (option.value === item.value) option.checked = true;
    }
  }
}

export function agentPageHtml(): string {
  return `<!doctype html>
<html lang="zh">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>个人代理</title>
  <style>
    :root { color-scheme: light; font-family: "Segoe UI", "PingFang SC", sans-serif; }
    body { margin: 0; background: #f6f7f9; color: #1c1f24; }
    header, main, form { max-width: 760px; margin: 0 auto; }
    header { display: flex; justify-content: space-between; align-items: center; padding: 16px; }
    button, select, textarea { font: inherit; }
    button { border: 0; border-radius: 8px; padding: 8px 12px; background: #1f6feb; color: white; }
    button.quiet { background: #e7ebf0; color: #1c1f24; }
    .bubble { max-width: 78%; margin: 8px 16px; padding: 10px 12px; border-radius: 12px; white-space: pre-wrap; }
    .note { display: block; margin-top: 4px; font-size: 12px; opacity: 0.75; }
    .user { margin-left: auto; background: #1f6feb; color: white; }
    .agent, .system { background: white; }
    .card { max-width: 560px; border: 1px solid #d8dee6; }
    .task { font: 12px/16px ui-monospace, monospace; color: #57606a; padding: 0 16px; }
    form { display: flex; gap: 8px; padding: 16px; }
    textarea { flex: 1; min-height: 48px; border-radius: 8px; border: 1px solid #d8dee6; padding: 8px; }
    #memory { padding: 0 16px 24px; }
    pre { white-space: pre-wrap; background: white; border-radius: 8px; padding: 12px; }
  </style>
</head>
<body>
  <header>
    <strong>个人代理</strong>
    <span>
      <select id="executor"></select>
      <button class="quiet" id="memory-toggle" type="button">记忆</button>
    </span>
  </header>
  <main id="chat"></main>
  <section id="memory" hidden></section>
  <form id="composer">
    <textarea id="draft" placeholder="交代一件事"></textarea>
    <button type="submit">发送</button>
  </form>
  <script>
    const retainCardChoices = ${retainCardChoices.toString()};
    const chat = document.querySelector("#chat");
    const memory = document.querySelector("#memory");
    const executor = document.querySelector("#executor");
    const draft = document.querySelector("#draft");
    draft.focus();
    document.querySelector("#memory-toggle").onclick = () => {
      memory.hidden = !memory.hidden;
    };
    executor.onchange = async () => {
      await fetch("/api/executor", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ executor_id: executor.value }),
      });
      await refresh();
    };
    document.querySelector("#composer").onsubmit = async (event) => {
      event.preventDefault();
      const text = draft.value.trim();
      if (!text) return;
      draft.value = "";
      await fetch("/api/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text, client_id: crypto.randomUUID() }),
      });
      await refresh();
    };
    chat.onclick = async (event) => {
      const button = event.target.closest("button[data-act]");
      if (!button) return;
      const card = button.closest("[data-card]");
      const path = "/api/cards/" + card.dataset.card + "/" + button.dataset.act;
      const answers = [...card.querySelectorAll("[data-question]")].map((item) => ({
        id: item.dataset.question,
        selected: [...item.querySelectorAll("input:checked")].map((input) => input.value),
      }));
      await fetch(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ answers }),
      });
      await refresh();
    };
    async function refresh() {
      const state = await (await fetch("/api/state")).json();
      const options = state.executors.filter((item) => item.interactive).map((item) =>
        '<option value="' + escapeAttr(item.id) + '">' + escapeText(item.label) + "</option>"
      ).join("");
      if (executor.getAttribute("data-markup") !== options) {
        const known = executor.value;
        executor.innerHTML = options;
        executor.setAttribute("data-markup", options);
        if ([...executor.options].some((option) => option.value === (known || state.executor_id))) {
          executor.value = known || state.executor_id;
        }
      }
      retainCardChoices(chat, state.tasks.map((task) =>
        '<div class="task">' + escapeText(task.title) + " · " + escapeText(task.status_line || task.status) + "</div>"
      ).join("") + state.bubbles.map((bubble) => renderBubble(bubble, state.cards)).join(""));
      const nextMemory = "<h2>关于</h2><pre>" + escapeText(state.memory.about || "（空）")
        + "</pre><h2>规则</h2><pre>" + escapeText(state.memory.rules || "（空）")
        + "</pre><h2>今天</h2><pre>" + escapeText(state.memory.log || "（空）") + "</pre>";
      if (memory.getAttribute("data-markup") !== nextMemory) {
        memory.innerHTML = nextMemory;
        memory.setAttribute("data-markup", nextMemory);
      }
    }
    function renderBubble(bubble, cards) {
      const card = cards.find((item) => item.bubble_id === bubble.id);
      const klass = bubble.role === "user" ? "user" : "agent";
      const note = bubble.note ? '<span class="note">' + escapeText(bubble.note) + "</span>" : "";
      if (!card) return '<div class="bubble ' + klass + '">' + escapeText(bubble.body) + note + "</div>";
      return '<div class="bubble card" data-card="' + escapeAttr(card.id) + '"><div>'
        + escapeText(bubble.body) + "</div>" + renderCard(card) + "</div>";
    }
    function renderCard(card) {
      if (card.status !== "open" && card.status !== "failed") return "<div>" + escapeText(card.status) + "</div>";
      if (card.type === "send") {
        return "<p>" + escapeText(card.payload.text || "") + '</p><button data-act="confirm" type="button">发送</button> <button class="quiet" data-act="cancel" type="button">不发</button>';
      }
      const items = card.payload.items || [{ id: "choice", prompt: card.payload.question, options: card.payload.options || [] }];
      return items.map((item) =>
        '<div data-question="' + escapeAttr(item.id) + '"><div>' + escapeText(item.prompt || "") + "</div>"
        + (item.options || []).map((option) =>
          '<label><input type="checkbox" value="' + escapeAttr(option) + '"> ' + escapeText(option) + "</label>"
        ).join(" ") + "</div>"
      ).join("") + '<button data-act="answer" type="button">回答</button>';
    }
    function escapeText(value) {
      return String(value ?? "").replace(/[&<>]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[char]));
    }
    function escapeAttr(value) { return escapeText(value).replace(/"/g, "&quot;"); }
    refresh();
    setInterval(refresh, 1000);
  </script>
</body>
</html>`;
}
