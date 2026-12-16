import { validateAnswers } from "./questions";

/** Keep checked and typed answers when a poll redraws the chat. Identical markup is left alone. */
export function retainCardChoices(
  chat: {
    getAttribute(name: string): string | null;
    setAttribute(name: string, value: string): void;
    innerHTML: string;
    querySelectorAll(selector: string): Iterable<{
      value: string;
      checked?: boolean;
      getAttribute(name: string): string | null;
      closest(selector: string): { getAttribute(name: string): string | null } | null;
    }>;
    querySelector(selector: string): null | {
      querySelector(selector: string): null | {
        querySelector(selector: string): null | { value: string };
        querySelectorAll(selector: string): Iterable<{
          value: string;
          checked: boolean;
          getAttribute(name: string): string | null;
        }>;
      };
    };
  },
  html: string,
): void {
  const checks = [];
  const texts = [];
  for (const input of chat.querySelectorAll("input")) {
    const card = input.closest("[data-card]");
    const question = input.closest("[data-question]");
    const cardId = card ? card.getAttribute("data-card") : "";
    const questionId = question ? question.getAttribute("data-question") : "";
    if (!cardId || !questionId) continue;
    if (input.checked) checks.push({ card: cardId, question: questionId, value: input.value });
    if (input.getAttribute("data-custom") != null) {
      texts.push({ card: cardId, question: questionId, value: input.value });
    }
  }
  if (chat.getAttribute("data-markup") === html) return;
  chat.setAttribute("data-markup", html);
  chat.innerHTML = html;
  const quoted = (value: string) => value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const locate = (item: { card: string; question: string }) => {
    const card = chat.querySelector('[data-card="' + quoted(item.card) + '"]');
    return card ? card.querySelector('[data-question="' + quoted(item.question) + '"]') : null;
  };
  for (const item of checks) {
    const question = locate(item);
    if (!question) continue;
    for (const option of question.querySelectorAll("input")) {
      if (option.getAttribute("data-custom") != null) continue;
      if (option.value === item.value) option.checked = true;
    }
  }
  for (const item of texts) {
    const question = locate(item);
    const field = question ? question.querySelector("input[data-custom]") : null;
    if (field) field.value = item.value;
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
    button, select, textarea, input { font: inherit; }
    .card input[data-custom] { display: block; width: 100%; box-sizing: border-box; margin-top: 8px; border: 1px solid #d8dee6; border-radius: 8px; padding: 8px; }
    .card .note { color: #9a3412; opacity: 1; }
    button { border: 0; border-radius: 8px; padding: 8px 12px; background: #1f6feb; color: white; }
    button.quiet { background: #e7ebf0; color: #1c1f24; }
    .bubble { max-width: 78%; margin: 8px 16px; padding: 10px 12px; border-radius: 12px; white-space: pre-wrap; }
    .note { display: block; margin-top: 4px; font-size: 12px; opacity: 0.75; }
    .user { margin-left: auto; background: #1f6feb; color: white; }
    .agent, .system { background: white; }
    .card { max-width: 560px; border: 1px solid #d8dee6; }
    .task { font: 12px/16px ui-monospace, monospace; color: #57606a; padding: 0 16px; }
    form { display: flex; flex-wrap: wrap; gap: 8px; padding: 16px; }
    .bubble.user button { margin-top: 8px; }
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
    <button id="send" type="submit" disabled>发送</button>
    <span id="send-wait" class="note">正在连接</span>
  </form>
  <script>
    const retainCardChoices = ${retainCardChoices.toString()};
    const validateAnswers = ${validateAnswers.toString()};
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
    const sendButton = document.querySelector("#send");
    const sendWait = document.querySelector("#send-wait");
    let known = [];
    let outgoing = [];
    let ready = false;
    document.querySelector("#composer").onsubmit = (event) => {
      event.preventDefault();
      const text = draft.value.trim();
      if (!text || !ready) return;
      outgoing.push({
        clientId: crypto.randomUUID(),
        text,
        failed: false,
        inflight: false,
        acked: false,
        saved: false,
      });
      draft.value = "";
      renderOutgoing();
      void deliverQueue();
    };
    function pendingMessages() {
      return outgoing.filter((item) => !item.acked);
    }
    function queueBody() {
      return JSON.stringify({
        messages: pendingMessages().map((item) => ({ text: item.text, client_id: item.clientId })),
      });
    }
    function deliverableMessages() {
      const batch = [];
      for (const item of outgoing) {
        if (item.acked) continue;
        if (item.failed) break;
        batch.push(item);
      }
      return batch;
    }
    async function deliverQueue() {
      const batch = deliverableMessages();
      if (!batch.length) return;
      for (const item of batch) item.inflight = true;
      renderOutgoing();
      const bridge = window.regenic;
      const unsaved = batch.filter((item) => !item.saved);
      if (unsaved.length && bridge && typeof bridge.rememberOutgoing === "function") {
        try {
          await bridge.rememberOutgoing(unsaved.map((item) => ({
            client_id: item.clientId,
            text: item.text,
          })));
          for (const item of unsaved) item.saved = true;
          renderOutgoing();
        } catch {
          for (const item of unsaved) {
            if (item.saved || item.acked) continue;
            item.failed = true;
            item.inflight = false;
          }
          renderOutgoing();
          return;
        }
      }
      try {
        const response = await fetch("/api/messages", {
          method: "POST",
          keepalive: true,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            messages: batch.map((item) => ({ text: item.text, client_id: item.clientId })),
          }),
        });
        if (!response.ok) throw new Error("send failed");
        for (const item of batch) {
          item.acked = true;
          item.saved = true;
        }
        await refresh();
        if (deliverableMessages().length) void deliverQueue();
      } catch {
        for (const item of batch) {
          if (item.acked) continue;
          item.inflight = false;
          if (!item.saved) item.failed = true;
        }
        renderOutgoing();
      }
    }
    window.addEventListener("pagehide", () => {
      const pending = pendingMessages();
      if (!pending.length) return;
      const bridge = window.regenic;
      const unsaved = pending.filter((item) => !item.saved);
      if (unsaved.length && bridge && typeof bridge.rememberOutgoing === "function") {
        const saving = bridge.rememberOutgoing(unsaved.map((item) => ({
          client_id: item.clientId,
          text: item.text,
        })));
        if (saving && typeof saving.catch === "function") saving.catch(() => {});
      }
      fetch("/api/messages", {
        method: "POST",
        keepalive: true,
        headers: { "content-type": "application/json" },
        body: queueBody(),
      });
    });
    function renderOutgoing() {
      for (const node of chat.querySelectorAll("[data-outgoing]")) node.remove();
      for (const item of outgoing) {
        if ([...chat.querySelectorAll("[data-client]")].some((node) => node.getAttribute("data-client") === item.clientId)) {
          continue;
        }
        const node = document.createElement("div");
        node.className = "bubble user";
        node.dataset.outgoing = item.clientId;
        node.textContent = item.text;
        if (item.failed) {
          const retry = document.createElement("button");
          retry.type = "button";
          retry.className = "quiet";
          retry.textContent = "没有发出去，重试";
          retry.onclick = () => {
            item.failed = false;
            renderOutgoing();
            void deliverQueue();
          };
          node.appendChild(retry);
        } else {
          const note = document.createElement("span");
          note.className = "note";
          const earlierFailed = outgoing.slice(0, outgoing.indexOf(item)).some((earlier) => !earlier.acked && earlier.failed);
          note.textContent = earlierFailed ? "等前面的消息" : (item.saved ? "已交给应用" : "正在保存");
          node.appendChild(note);
        }
        chat.appendChild(node);
      }
    }
    chat.onclick = async (event) => {
      const button = event.target.closest("button[data-act]");
      if (!button) return;
      if (button.dataset.act === "stop") {
        button.disabled = true;
        await fetch("/api/tasks/" + encodeURIComponent(button.dataset.task || "") + "/stop", { method: "POST" });
        await refresh();
        return;
      }
      const card = button.closest("[data-card]");
      if (button.dataset.act === "thread") {
        const threadId = card.dataset.thread || "";
        const bridge = window.regenic;
        if (threadId && bridge && typeof bridge.openRecord === "function") {
          bridge.openRecord({ target: "thread", record_id: threadId, thread_id: threadId });
        }
        return;
      }
      const path = "/api/cards/" + card.dataset.card + "/" + button.dataset.act;
      const answers = [...card.querySelectorAll("[data-question]")].map((item) => {
        const field = item.querySelector("input[data-custom]");
        const custom = field ? field.value.trim() : "";
        return {
          id: item.dataset.question,
          selected: [...item.querySelectorAll("input:checked")].map((input) => input.value),
          ...(custom ? { custom } : {}),
        };
      });
      if (button.dataset.act === "answer") {
        const problems = validateAnswers([...card.querySelectorAll("[data-question]")].map((item) => ({
          id: item.dataset.question,
          options: [...item.querySelectorAll("input[type=radio], input[type=checkbox]")].map((input) => input.value),
          multi: Boolean(item.querySelector("input[type=checkbox]")),
          custom: Boolean(item.querySelector("input[data-custom]")),
        })), answers);
        if (problems.length) {
          let note = card.querySelector(".note");
          if (!note) {
            note = document.createElement("div");
            note.className = "note";
            card.insertBefore(note, card.firstChild);
          }
          note.textContent = problems.join("；");
          return;
        }
      }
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
      known = state.bubbles;
      ready = true;
      sendButton.disabled = false;
      sendWait.hidden = true;
      retainCardChoices(chat, state.tasks.map((task) => {
        const stop = task.status === "running"
          ? ' <button class="quiet" data-act="stop" data-task="' + escapeAttr(task.id) + '" type="button">停止</button>'
          : "";
        return '<div class="task">' + escapeText(task.title) + " · " + escapeText(task.status_line || task.status) + stop + "</div>";
      }).join("") + state.bubbles.map((bubble) => renderBubble(bubble, state.cards)).join(""));
      outgoing = outgoing.filter((item) => !state.bubbles.some((bubble) => bubble.client_id === item.clientId));
      renderOutgoing();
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
      const client = bubble.client_id ? ' data-client="' + escapeAttr(bubble.client_id) + '"' : "";
      if (!card) return '<div class="bubble ' + klass + '"' + client + ">" + escapeText(bubble.body) + note + "</div>";
      const thread = card.payload && card.payload.thread_id
        ? ' data-thread="' + escapeAttr(card.payload.thread_id) + '"'
        : "";
      return '<div class="bubble card" data-card="' + escapeAttr(card.id) + '"' + thread + '><div>'
        + escapeText(bubble.body) + "</div>" + renderCard(card) + "</div>";
    }
    function renderCard(card) {
      const notice = card.payload && card.payload.notice
        ? '<div class="note">' + escapeText(card.payload.notice) + "</div>"
        : "";
      if (card.status !== "open" && card.status !== "failed") {
        const openThread = card.type === "send" && card.status === "checking" && card.payload && card.payload.review
          ? ' <button class="quiet" data-act="thread" type="button">查看原会话</button>'
          : "";
        return "<div>" + escapeText(statusLabel(card)) + "</div>" + notice + openThread;
      }
      if (card.type === "send") {
        return notice + "<p>" + escapeText(card.payload.text || "") + '</p><button data-act="confirm" type="button">发送</button> <button class="quiet" data-act="cancel" type="button">不发</button>';
      }
      const items = card.payload && card.payload.items && card.payload.items.length
        ? card.payload.items
        : [{
          id: "choice",
          prompt: card.payload.question || card.payload.prompt || "",
          options: card.payload.options || [],
          multi: false,
          custom: !(card.payload.options || []).length,
        }];
      return notice + items.map((item) => {
        const options = item.options || [];
        const multi = item.multi === true;
        const custom = item.custom === true || options.length === 0;
        const choices = options.map((option) =>
          '<label><input type="' + (multi ? "checkbox" : "radio") + '" name="'
          + escapeAttr(card.id + ":" + item.id) + '" value="' + escapeAttr(option) + '"> '
          + escapeText(option) + "</label>"
        ).join(" ");
        const field = custom
          ? '<input data-custom type="text" value="" placeholder="' + (options.length ? "其他" : "填写回答") + '">'
          : "";
        return '<div data-question="' + escapeAttr(item.id) + '"><div>' + escapeText(item.prompt || "")
          + "</div>" + choices + field + "</div>";
      }).join("") + '<button data-act="answer" type="button">回答</button>';
    }
    function statusLabel(card) {
      if (card.type !== "question") {
        if (card.status === "done") return "已发送";
        if (card.status === "cancelled") return "已取消";
        if (card.status === "submitting") return "正在发送";
        if (card.status === "checking") return card.payload && card.payload.review ? "结果还没确认" : "正在重试";
        return card.status;
      }
      const labels = {
        checking: "正在核对",
        submitting: "正在核对",
        continuing: "已收到，正在继续任务",
        done: "已回答",
        expired: "这道题已经结束",
        cancelled: "已取消",
      };
      return labels[card.status] || card.status;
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
