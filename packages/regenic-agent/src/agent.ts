import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { selectExecutor, type ExecutorChoice } from "./capabilities";
import { KernelRequestError, type AnswerReceipt, type InputReceipt, type KernelPort, type RunItemView, type RunQuestion, type RunSnapshot, type StartRunInput } from "./kernel";
import { MemoryFiles } from "./memory";
import { dropStoredOutgoing, readOutgoing, rememberOutgoing } from "./outbox";
import { chatEnvelope, composeInstruction, parseAgentText, type AgentAction } from "./protocol";
import {
  protocolFollowUp,
  protocolQuestion,
  questionItems,
  validateAnswers,
  type QuestionAnswer,
  type QuestionPayload,
} from "./questions";
import {
  AgentStore,
  type BubbleRecord,
  type CardRecord,
  type RunRecord,
  type TaskRecord,
} from "./store";

const TERMINAL = new Set(["completed", "failed", "cancelled"]);
const NEXT_TURN_NOTE = "这一轮结束后接着处理";
const CHECKING_NOTE = "正在核对";
const APPLY_WAIT_NOTE = "结果还没写完，正在重试";
const START_WAIT_NOTE = "还没发出去，正在重试";
const SEQUENCE_WAIT_NOTE = "等更早发出的消息";
const SEND_UNCONFIRMED_NOTE = "结果还没确认，先看原会话";
const UNCONFIRMED_SEND = new Set(["send_uncertain", "send_recovery_unavailable"]);
const FRONT_TURN_LIMIT = 200;

export class AgentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentError";
  }
}

export interface AgentSnapshot {
  executor_id: string | null;
  executors: ExecutorChoice[];
  bubbles: BubbleRecord[];
  tasks: TaskRecord[];
  cards: Array<Omit<CardRecord, "payload"> & { payload: unknown }>;
  memory: { about: string; rules: string; log: string };
}

/**
 * Chat, memory, and cards live here. The kernel only sees runs, answers, and replies.
 */
export class PersonalAgent {
  private readonly dataDir: string;
  private readonly store: AgentStore;
  private readonly memory: MemoryFiles;
  private readonly kernel: KernelPort;
  private gate: Promise<void> = Promise.resolve();
  private releaseCurrent: (() => void) | null = null;
  private scheduled: Promise<void> | null = null;
  private followUp = false;
  private readonly sending = new Set<string>();
  private readonly stopping = new Set<string>();
  private preferredExecutor: string | null = null;
  private executors: ExecutorChoice[] = [];
  private sequence = 0;

  constructor(options: {
    dataDir: string;
    kernel: KernelPort;
    now?: () => Date;
    createId?: () => string;
  }) {
    this.dataDir = options.dataDir;
    this.kernel = options.kernel;
    this.now = options.now ?? (() => new Date());
    this.createId = options.createId ?? randomUUID;
    this.store = new AgentStore(join(options.dataDir, "agent.db"));
    this.memory = new MemoryFiles(options.dataDir);
  }

  private readonly now: () => Date;
  private readonly createId: () => string;

  close(): void {
    this.store.close();
  }

  async start(): Promise<void> {
    await this.poll();
  }

  /** Store every message, in order, and return. Turns are scheduled after the caller is released. */
  async acceptMessages(entries: Array<{ text: string; clientId: string }>): Promise<void> {
    const items = entries.flatMap((item) => {
      const text = item.text.trim();
      const clientId = item.clientId.trim();
      return text && clientId ? [{ text, clientId }] : [];
    });
    if (items.length === 0) throw new AgentError("消息是空的");
    await this.enqueue(async () => {
      rememberOutgoing(this.dataDir, items);
      this.store.transaction(() => {
        for (const item of items) {
          if (this.store.bubbleByClient(item.clientId)) continue;
          this.store.insertBubble(this.userBubble(item.text, item.clientId, this.nextUserSeq()));
          this.followUp = true;
        }
      });
      this.dropCommittedOutgoing();
    });
    this.kick();
  }

  async acceptMessage(text: string, clientId: string): Promise<void> {
    await this.acceptMessages([{ text, clientId }]);
  }

  async postMessage(text: string, clientId: string): Promise<void> {
    await this.acceptMessage(text, clientId);
    await this.poll();
  }

  async poll(): Promise<void> {
    this.kick();
    if (this.scheduled) await this.scheduled;
  }

  async answer(cardId: string, answers: QuestionAnswer[]): Promise<void> {
    await this.enqueue(async () => {
      const card = this.requireCard(cardId, "question");
      if (card.status === "done" || card.status === "expired" || card.status === "cancelled") return;
      if (card.status === "checking" || card.status === "submitting" || card.status === "continuing") return;
      if (this.onStoppedTask(card)) {
        this.store.updateCard(card.id, { status: "expired" });
        this.saveQuestion(card.id, { notice: "任务已停止，这道题不用再答" });
        return;
      }
      const payload = this.readQuestion(card);
      const problems = validateAnswers(payload.items, answers);
      if (problems.length > 0) {
        this.saveQuestion(card.id, { notice: problems.join("；") });
        throw new AgentError(problems[0] ?? "请修改后再提交");
      }
      const clean = answers.map((item) => ({
        id: item.id,
        selected: item.selected ?? [],
        ...(item.custom?.trim() ? { custom: item.custom.trim() } : {}),
      }));
      this.saveQuestion(card.id, { notice: null, answer: clean });
      if (payload.source === "protocol") {
        const requestId = `follow-${card.id}-${this.createId()}`;
        this.store.updateCard(card.id, { status: "continuing", client_request_id: requestId });
        await this.continueProtocolAnswers();
        return;
      }
      if (!card.run_id || !card.question_id) throw new AgentError("这张卡片没有对应的运行");
      const requestId = `ans-${card.id}-${this.createId()}`;
      const runId = card.run_id;
      const questionId = card.question_id;
      this.store.updateCard(card.id, { status: "submitting", client_request_id: requestId });
      try {
        const receipt = await this.step(() => this.kernel.answerRun(runId, {
          questionId,
          clientRequestId: requestId,
          answers: clean,
        }));
        this.applyReceipt(card.id, receipt);
      } catch (error) {
        this.settleAnswerError(card.id, error);
      }
    });
  }

  async confirmSend(cardId: string): Promise<void> {
    await this.enqueue(async () => {
      const card = this.requireCard(cardId, "send");
      if (card.status === "cancelled" || card.status === "done") return;
      if (card.status === "submitting" || card.status === "checking") {
        await this.deliverSend(card.id);
        return;
      }
      const payload = JSON.parse(card.payload) as { thread_id?: string; text?: string };
      if (!payload.thread_id || !payload.text) throw new AgentError("发送草稿不完整");
      const requestId = card.client_request_id ?? `send-${card.id}`;
      this.store.updateCard(card.id, { status: "submitting", client_request_id: requestId });
      await this.deliverSend(card.id);
    });
  }

  async cancelSend(cardId: string): Promise<void> {
    await this.enqueue(async () => {
      const card = this.requireCard(cardId, "send");
      if (card.status === "done" || card.status === "cancelled") return;
      if (card.status === "submitting" || card.status === "checking" || this.sending.has(card.id)) return;
      this.store.updateCard(card.id, { status: "cancelled" });
    });
  }

  async switchExecutor(executorId: string): Promise<void> {
    await this.enqueue(async () => {
      this.preferredExecutor = executorId;
      let yielded = false;
      try {
        if (this.executors.length === 0) {
          this.executors = await this.step(() => this.kernel.listExecutors());
          yielded = true;
        }
        const chosen = selectExecutor(this.executors, executorId);
        if (!chosen) throw new AgentError("这个执行器不能用来对话");
        if (chosen.id === this.store.meta("executor_id")) {
          if (yielded) this.followUp = true;
          return;
        }
        this.store.setMeta("executor_id", chosen.id);
        this.store.setMeta("front_chain", `front-${this.createId()}`);
        this.store.setMeta("front_chain_day", chainDay(this.now()));
        this.store.setMeta("executor_notice", "");
        this.system("handover", `从这里起由 ${chosen.label} 接手`);
        this.followUp = true;
      } finally {
        this.preferredExecutor = null;
      }
    });
  }

  async stopTask(taskId: string): Promise<void> {
    await this.enqueue(async () => {
      const task = this.store.tasks().find((item) => item.id === taskId);
      if (!task || task.status === "stopped" || task.status === "done" || task.status === "failed" || task.status === "stopping") return;
      const run = task.run_id
        ? this.store.runs().find((item) => item.run_id === task.run_id)
        : undefined;
      if (!run || TERMINAL.has(run.status)) {
        this.releaseStoppedQuestions(task.id, run?.run_id ?? "");
        this.store.updateTask(task.id, { status: "stopped", status_line: "已停止" });
        return;
      }
      if (this.stopping.has(run.run_id)) return;
      this.stopping.add(run.run_id);
      this.store.updateTask(task.id, { status: "stopping", status_line: "已请求停止" });
      this.releaseStoppedQuestions(task.id, run.run_id);
      try {
        const stopped = await this.step(() => this.kernel.stopRun(run.run_id));
        this.store.updateRun(run.run_id, { status: stopped.status });
        this.releaseStoppedQuestions(task.id, run.run_id);
        if (TERMINAL.has(stopped.status)) this.finishRun(run);
        this.store.updateTask(task.id, {
          status: TERMINAL.has(stopped.status) ? "stopped" : "stopping",
          status_line: remoteStopLine(stopped.remote_stop),
        });
      } finally {
        this.stopping.delete(run.run_id);
      }
    });
  }

  /** A start that returned after the task was stopped must not put the task back into running. */
  private async keepStopped(taskId: string, started: RunSnapshot): Promise<void> {
    this.store.transaction(() => {
      if (!this.store.runs().some((item) => item.run_id === started.run_id)) {
        this.rememberRun(started, "task", null, taskId);
      }
      const task = this.store.task(taskId);
      if (!task || (task.status !== "stopped" && task.status !== "stopping")) return;
      this.store.updateTask(taskId, { run_id: started.run_id });
    });
    try {
      const stopped = await this.step(() => this.kernel.stopRun(started.run_id));
      this.store.updateRun(started.run_id, { status: stopped.status });
      const task = this.store.task(taskId);
      if (!task || (task.status !== "stopped" && task.status !== "stopping")) return;
      if (TERMINAL.has(stopped.status)) {
        this.store.updateTask(taskId, { status: "stopped", status_line: "已停止" });
        return;
      }
      this.store.updateTask(taskId, {
        status: "stopping",
        status_line: remoteStopLine(stopped.remote_stop),
      });
    } catch {
      // The run id and the stop stay stored. A later poll asks the kernel again.
    }
  }

  snapshot(): AgentSnapshot {
    return {
      executor_id: this.store.meta("executor_id"),
      executors: this.executors,
      bubbles: orderBubbles(this.store.bubbles()),
      tasks: this.store.tasks(),
      cards: this.store.cards().map((card) => ({
        ...card,
        payload: JSON.parse(card.payload) as unknown,
      })),
      memory: this.memory.page(),
    };
  }

  private async refreshOpenRuns(): Promise<void> {
    this.importOutgoing();
    this.executors = await this.step(() => this.kernel.listExecutors());
    this.ensureExecutor();
    for (const card of this.store.cards()) {
      if (card.type === "send") continue;
      if ((card.status !== "checking" && card.status !== "submitting") || !card.run_id || !card.client_request_id) {
        continue;
      }
      const receipt = await this.step(() => this.kernel.getAnswer(card.run_id!, card.client_request_id!));
      if (receipt) this.applyReceipt(card.id, receipt);
    }
    await this.resumeSends();
    for (const bubble of this.store.bubbles()) {
      if (bubble.turn_state !== "held" || !bubble.steer_run_id || !bubble.client_request_id) continue;
      const receipt = await this.step(() => this.kernel.getInput(bubble.steer_run_id!, bubble.client_request_id!));
      if (receipt) this.applySteer(bubble.id, receipt);
    }
    for (const task of this.store.tasks()) {
      if ((task.status !== "stopped" && task.status !== "stopping") || !task.run_id) continue;
      const run = this.store.runs().find((item) => item.run_id === task.run_id);
      if (!run || TERMINAL.has(run.status) || this.stopping.has(run.run_id)) continue;
      await this.keepStopped(task.id, {
        run_id: run.run_id,
        chain_id: run.chain_id,
        executor_id: run.executor_id,
        status: run.status,
        questions: [],
      });
    }
    for (const run of this.store.runs()) {
      if (TERMINAL.has(run.status) && run.applied) continue;
      try {
        await this.observe(await this.step(() => this.kernel.getRun(run.run_id)));
      } catch (error) {
        const current = this.store.runs().find((item) => item.run_id === run.run_id) ?? run;
        if (error instanceof KernelRequestError && error.httpStatus === 404 && !current.applied) {
          if (current.summary) await this.applyText(current, current.summary);
          this.finishRun(current);
          this.store.updateRun(current.run_id, { status: "failed", applied: 1 });
        } else if (TERMINAL.has(current.status) && !current.applied) {
          this.noteApplyWait(current, error);
        }
      }
    }
    await this.recoverFrontRuns();
    await this.continueProtocolAnswers();
    await this.pump();
  }

  private ensureExecutor(): void {
    if (this.preferredExecutor) return;
    if (!this.store.meta("front_chain")) {
      this.store.setMeta("front_chain", `front-${this.createId()}`);
      this.store.setMeta("front_chain_day", chainDay(this.now()));
    }
    const saved = this.store.meta("executor_id") ?? undefined;
    const chosen = (saved ? selectExecutor(this.executors, saved) : null)
      ?? selectExecutor(this.executors);
    if (!chosen) return;
    if (saved && saved !== chosen.id) {
      this.system("handover", `从这里起由 ${chosen.label} 接手`);
    }
    this.store.setMeta("executor_id", chosen.id);
  }

  private async pump(): Promise<void> {
    this.noteSequenceWait();
    const active = this.store.runs().find((run) => run.role === "front" && !TERMINAL.has(run.status));
    if (active) {
      await this.steerOrQueue(active);
      return;
    }
    const next = this.store.nextPending();
    if (!next) return;
    if (next.note === SEQUENCE_WAIT_NOTE) this.store.updateBubble(next.id, { note: null });
    const savedChain = next.start_request ? parseStartRequest(next.start_request)?.chainId : null;
    if (this.chainPending(savedChain ?? this.store.meta("front_chain"))) return;
    const request = this.frontStart(next);
    if (!request) return;
    try {
      const run = await this.step(() => this.kernel.startRun(request));
      this.commitFrontRun(next.id, run);
      await this.observe(run);
    } catch (error) {
      if (error instanceof KernelRequestError && error.code === "chain_busy") return;
      if (error instanceof KernelRequestError && error.httpStatus >= 400 && error.httpStatus < 500) {
        this.store.setTurn(next.id, "done");
        this.system("text", error.message || "这一轮没有开始");
        return;
      }
      const detail = error instanceof Error && error.message ? error.message : "连接中断";
      this.store.updateBubble(next.id, { note: `${START_WAIT_NOTE}：${detail}` });
    }
  }

  /** A finished run blocks only the next instruction on its own chain. */
  private chainPending(chainId: string | null): boolean {
    if (!chainId) return false;
    return this.store.runs().some((run) =>
      run.chain_id === chainId && TERMINAL.has(run.status) && !run.applied);
  }

  private commitFrontRun(bubbleId: string, run: RunSnapshot): void {
    this.store.transaction(() => {
      this.store.setTurn(bubbleId, "running");
      if (!this.store.runs().some((item) => item.run_id === run.run_id)) {
        this.rememberRun(run, "front", bubbleId, null);
      }
    });
  }

  /** A running message with no local run is retried from the request saved before the send. */
  private async recoverFrontRuns(): Promise<void> {
    for (const bubble of this.store.bubbles()) {
      if (bubble.role !== "user" || bubble.turn_state !== "running" || !bubble.start_request) continue;
      if (this.store.runs().some((run) => run.bubble_id === bubble.id)) continue;
      const request = parseStartRequest(bubble.start_request);
      if (!request) continue;
      try {
        const run = await this.step(() => this.kernel.startRun(request));
        this.commitFrontRun(bubble.id, run);
        await this.observe(run);
      } catch (error) {
        if (error instanceof KernelRequestError && error.httpStatus >= 400 && error.httpStatus < 500) {
          this.store.setTurn(bubble.id, "done");
          this.system("text", error.message || "这一轮没有开始");
          continue;
        }
        const detail = error instanceof Error && error.message ? error.message : "连接中断";
        this.store.updateBubble(bubble.id, { note: `${START_WAIT_NOTE}：${detail}` });
      }
    }
  }

  private noteSequenceWait(): void {
    for (const bubble of this.store.blockedPending()) {
      if (bubble.note === SEQUENCE_WAIT_NOTE) continue;
      this.store.updateBubble(bubble.id, { note: SEQUENCE_WAIT_NOTE });
    }
  }

  private frontStart(bubble: BubbleRecord): StartRunInput | null {
    if (this.preferredExecutor) return null;
    const stored = bubble.start_request ? parseStartRequest(bubble.start_request) : null;
    if (stored) return stored;
    const executor = selectExecutor(this.executors, this.store.meta("executor_id") ?? undefined);
    const turn = this.frontTurn(executor);
    if (!executor || !turn) {
      if (this.store.meta("executor_notice") !== "missing") {
        this.system("text", "还没有能对话的执行器");
        this.store.setMeta("executor_notice", "missing");
      }
      return null;
    }
    const envelope = chatEnvelope(this.now(), bubble.body);
    const request: StartRunInput = {
      chainId: turn.chainId,
      executorId: executor.id,
      task: turn.resume ? envelope : composeInstruction({ memory: this.memory.pack(), envelope }),
      clientRequestId: `turn-${bubble.id}`,
      ...(turn.resume ? { continue: true } : {}),
    };
    this.store.updateBubble(bubble.id, { start_request: JSON.stringify(request) });
    return request;
  }

  private noteApplyWait(run: RunRecord, error: unknown): void {
    const detail = error instanceof Error && error.message ? error.message : "连接中断";
    const line = `${APPLY_WAIT_NOTE}：${detail}`;
    if (run.bubble_id) {
      const bubble = this.store.bubble(run.bubble_id);
      if (bubble && bubble.turn_state !== "done") this.store.updateBubble(bubble.id, { note: line });
    }
    if (run.task_id) this.store.updateTask(run.task_id, { status_line: line });
    if (run.role !== "front") return;
    for (const bubble of this.store.bubbles()) {
      if (bubble.role !== "user" || bubble.turn_state !== "pending") continue;
      const saved = bubble.start_request ? parseStartRequest(bubble.start_request) : null;
      const chainId = saved?.chainId ?? this.store.meta("front_chain");
      if (chainId === run.chain_id) this.store.updateBubble(bubble.id, { note: "等上一轮结果写完" });
    }
  }

  private frontTurn(executor: ExecutorChoice | null): { chainId: string; resume: boolean } | null {
    const chainId = this.store.meta("front_chain");
    if (!chainId) return null;
    const day = chainDay(this.now());
    const turns = this.store.runs().filter((run) => run.role === "front" && run.chain_id === chainId).length;
    const opened = this.store.meta("front_chain_day");
    if (turns > 0 && (turns >= FRONT_TURN_LIMIT || opened !== day)) {
      const next = `front-${this.createId()}`;
      this.store.setMeta("front_chain", next);
      this.store.setMeta("front_chain_day", day);
      return { chainId: next, resume: false };
    }
    if (opened !== day) this.store.setMeta("front_chain_day", day);
    return { chainId, resume: Boolean(executor?.continue) && turns > 0 };
  }

  private async steerOrQueue(active: RunRecord): Promise<void> {
    const bound = this.executors.find((item) => item.id === active.executor_id);
    if (!bound?.steer) {
      this.markWaiting(active.run_id);
      return;
    }
    for (;;) {
      const current = this.store.runs().find((run) => run.run_id === active.run_id);
      if (!current || TERMINAL.has(current.status)) return;
      const next = this.store.nextPending();
      if (!next || (next.steer_run_id === current.run_id && next.note === NEXT_TURN_NOTE)) return;
      const requestId = next.client_request_id ?? `steer-${next.id}`;
      this.store.updateBubble(next.id, {
        client_request_id: requestId,
        steer_run_id: current.run_id,
      });
      try {
        const receipt = await this.step(() => this.kernel.steerRun(current.run_id, {
          text: next.body,
          clientRequestId: requestId,
        }));
        this.applySteer(next.id, receipt);
        if (receipt.status !== "delivered") return;
      } catch (error) {
        if (error instanceof KernelRequestError && error.code === "steer_unsupported") {
          this.markWaiting(current.run_id);
          return;
        }
        this.store.updateBubble(next.id, { turn_state: "held", note: CHECKING_NOTE });
        return;
      }
    }
  }

  private markWaiting(runId: string): void {
    const blocked = new Set(this.store.blockedPending().map((item) => item.id));
    for (const bubble of this.store.bubbles()) {
      if (bubble.role !== "user" || bubble.turn_state !== "pending" || blocked.has(bubble.id)) continue;
      this.store.updateBubble(bubble.id, { note: NEXT_TURN_NOTE, steer_run_id: runId });
    }
  }

  private applySteer(bubbleId: string, receipt: InputReceipt): void {
    if (receipt.status === "delivered") {
      this.store.updateBubble(bubbleId, { turn_state: "done", note: null });
      return;
    }
    if (receipt.status === "rejected") {
      this.store.updateBubble(bubbleId, { turn_state: "pending", note: NEXT_TURN_NOTE });
      return;
    }
    this.store.updateBubble(bubbleId, { turn_state: "held", note: CHECKING_NOTE });
  }

  /** A stopped task keeps the run record and drops every late product action. */
  private taskStopped(run: RunRecord): boolean {
    if (!run.task_id) return false;
    const task = this.store.task(run.task_id);
    return task?.status === "stopped" || task?.status === "stopping";
  }

  private async observe(snapshot: RunSnapshot): Promise<void> {
    const local = this.store.runs().find((run) => run.run_id === snapshot.run_id);
    if (!local) return;
    this.store.updateRun(local.run_id, {
      status: snapshot.status,
      summary: snapshot.summary ?? local.summary,
    });
    await this.pullItems(local);
    const stopped = this.taskStopped(local);
    if (!stopped) this.syncQuestions(local, snapshot.questions);
    if (!TERMINAL.has(snapshot.status) || local.applied) return;
    if (!stopped) await this.applyText(local, snapshot.summary ?? local.summary ?? "");
    const finished = this.store.runs().find((run) => run.run_id === local.run_id) ?? local;
    this.finishRun(finished);
    this.store.updateRun(local.run_id, { applied: 1, status: snapshot.status });
  }

  private syncQuestions(run: RunRecord, questions: RunQuestion[]): void {
    const open = new Set(questions.map((question) => question.question_id));
    const task = run.task_id ? this.store.tasks().find((item) => item.id === run.task_id) : undefined;
    for (const question of questions) {
      if (this.store.cardByQuestion(run.run_id, question.question_id)) continue;
      const items = questionItems({ items: question.items, prompt: question.prompt, options: question.options });
      const bubble = this.system(
        "card",
        task ? `${task.title}需要你确认` : (question.prompt || "需要你回答"),
        task?.id ?? null,
      );
      this.store.insertCard({
        id: `card-${this.createId()}`,
        bubble_id: bubble.id,
        type: "question",
        status: "open",
        run_id: run.run_id,
        question_id: question.question_id,
        client_request_id: null,
        payload: JSON.stringify({
          source: "run",
          task_id: task?.id ?? null,
          chain_id: run.chain_id,
          notice: null,
          prompt: question.prompt,
          options: question.options,
          items,
        }),
      });
    }
    for (const card of this.store.cards()) {
      if (card.run_id !== run.run_id || card.status !== "open" || !card.question_id) continue;
      if (!open.has(card.question_id)) this.store.updateCard(card.id, { status: "expired" });
    }
  }

  private async applyText(run: RunRecord, summary: string): Promise<void> {
    const actions = parseAgentText(summary);
    for (let index = 0; index < actions.length; index += 1) {
      const current = this.store.runs().find((item) => item.run_id === run.run_id);
      if (!current || current.apply_cursor > index) continue;
      const action = actions[index];
      if (action) await this.applyAction(run, action, index);
    }
  }

  private async applyAction(run: RunRecord, action: AgentAction, index: number): Promise<void> {
    const task = run.task_id ? this.store.tasks().find((item) => item.id === run.task_id) : undefined;
    if (task && (task.status === "stopped" || task.status === "stopping")) {
      this.advance(run.run_id, index);
      return;
    }
    const stepId = `${run.run_id}-${index}`;
    if (action.type === "quiet" || action.type === "note") {
      this.store.transaction(() => {
        if (task && task.status !== "stopped" && task.status !== "stopping") {
          this.store.updateTask(task.id, {
            status_line: action.type === "quiet" ? "无新内容" : action.text,
          });
        }
        this.advance(run.run_id, index);
      });
      return;
    }
    if (action.type === "say") {
      const origin = task?.origin_bubble_id
        ? this.store.bubbles().find((item) => item.id === task.origin_bubble_id)
        : undefined;
      const body = origin ? `${action.text}\n\n关于「${origin.body}」` : action.text;
      this.store.transaction(() => {
        this.system("text", body, task?.id ?? null, `b-${stepId}`);
        this.advance(run.run_id, index);
      });
      return;
    }
    if (action.type === "remember") {
      if (!this.store.bubble(`b-${stepId}`)) this.rememberOnce(action.kind, action.text, this.now());
      this.store.transaction(() => {
        this.system("memory", `已记住：${action.text}`, null, `b-${stepId}`);
        this.advance(run.run_id, index);
      });
      return;
    }
    if (action.type === "ask" || action.type === "send") {
      this.store.transaction(() => {
        const bubble = this.system(
          "card",
          action.type === "ask"
            ? (task ? `${task.title}需要你确认` : action.question)
            : `发给 ${action.threadId}`,
          action.type === "ask" ? (task?.id ?? null) : null,
          `b-${stepId}`,
        );
        const cardId = `card-${stepId}`;
        if (!this.store.card(cardId)) {
          this.store.insertCard({
            id: cardId,
            bubble_id: bubble.id,
            type: action.type === "ask" ? "question" : "send",
            status: "open",
            run_id: run.run_id,
            question_id: null,
            client_request_id: null,
            payload: JSON.stringify(action.type === "ask"
              ? {
                source: "protocol",
                task_id: task?.id ?? null,
                chain_id: run.chain_id,
                notice: null,
                items: [protocolQuestion(action.question, action.options)],
              }
              : { thread_id: action.threadId, text: action.text }),
          });
        }
        this.advance(run.run_id, index);
      });
      return;
    }
    const taskId = `task-${stepId}`;
    const chainId = `task-chain-${stepId}`;
    if (!this.store.task(taskId)) {
      this.store.insertTask({
        id: taskId,
        title: action.title,
        chain_id: chainId,
        origin_bubble_id: run.bubble_id,
        status: "running",
        status_line: "进行中",
        run_id: null,
        start_request: null,
      });
    }
    const saved = this.store.task(taskId);
    if (saved?.status === "failed" || saved?.status === "stopped" || saved?.status === "stopping") {
      this.advance(run.run_id, index);
      return;
    }
    if (saved?.run_id && this.store.runs().some((item) => item.run_id === saved.run_id)) {
      this.advance(run.run_id, index);
      return;
    }
    const request = this.taskStart(taskId, chainId, action);
    if (!request) {
      this.store.updateTask(taskId, { status: "failed", status_line: "没有能执行的执行器" });
      this.advance(run.run_id, index);
      return;
    }
    try {
      const started = await this.step(() => this.kernel.startRun(request));
      const taskNow = this.store.task(taskId);
      if (taskNow && (taskNow.status === "stopped" || taskNow.status === "stopping")) {
        await this.keepStopped(taskId, started);
        this.advance(run.run_id, index);
        return;
      }
      this.store.transaction(() => {
        if (!this.store.runs().some((item) => item.run_id === started.run_id)) {
          this.rememberRun(started, "task", null, taskId);
        }
        this.store.updateTask(taskId, { run_id: started.run_id, status: "running", status_line: "进行中" });
        this.advance(run.run_id, index);
      });
    } catch (error) {
      if (error instanceof KernelRequestError && error.httpStatus >= 400 && error.httpStatus < 500) {
        this.store.transaction(() => {
          this.store.updateTask(taskId, {
            status: "failed",
            status_line: error.message || "任务没有开始",
          });
          this.advance(run.run_id, index);
        });
        return;
      }
      throw error;
    }
  }

  /**
   * Save the first start before sending it. A later retry uses that copy,
   * even if memory or the selected executor has changed.
   */
  private taskStart(
    taskId: string,
    chainId: string,
    action: Extract<AgentAction, { type: "task" }>,
  ): StartRunInput | null {
    const saved = this.store.task(taskId);
    const stored = saved?.start_request ? parseStartRequest(saved.start_request) : null;
    if (stored) return stored;
    const executor = selectExecutor(this.executors, this.store.meta("executor_id") ?? undefined);
    if (!executor) return null;
    const request: StartRunInput = {
      chainId,
      executorId: executor.id,
      task: composeInstruction({
        memory: this.memory.pack(),
        envelope: `任务：${action.title}\n${action.instruction}`,
      }),
      clientRequestId: `task-${taskId}`,
    };
    this.store.updateTask(taskId, { start_request: JSON.stringify(request) });
    return request;
  }

  /** Commit one summary action. A crash before this leaves the run unapplied. */
  private advance(runId: string, index: number): void {
    const current = this.store.runs().find((run) => run.run_id === runId);
    if (!current || current.apply_cursor > index) return;
    this.store.updateRun(runId, { apply_cursor: index + 1 });
  }

  private rememberOnce(kind: "about" | "rule" | "log", text: string, now: Date): void {
    const page = this.memory.page();
    const current = kind === "about" ? page.about : kind === "rule" ? page.rules : page.log;
    const line = kind === "log" ? `- ${text.trim()}` : text.trim();
    const last = current.split("\n").filter((item) => item.length > 0).at(-1);
    if (last === line) return;
    this.memory.remember(kind, text, now);
  }

  private rememberRun(snapshot: RunSnapshot, role: "front" | "task", bubbleId: string | null, taskId: string | null): void {
    this.store.insertRun({
      run_id: snapshot.run_id,
      chain_id: snapshot.chain_id,
      role,
      bubble_id: bubbleId,
      task_id: taskId,
      executor_id: snapshot.executor_id,
      status: snapshot.status,
      applied: 0,
      apply_cursor: 0,
      summary: snapshot.summary ?? null,
      items_cursor: 0,
    });
  }

  private async pullItems(run: RunRecord): Promise<void> {
    const page = await this.step(() => this.kernel.listItems(run.run_id, run.items_cursor));
    if (page.cursor !== run.items_cursor) {
      this.store.updateRun(run.run_id, { items_cursor: page.cursor });
      run.items_cursor = page.cursor;
    }
    const task = run.task_id ? this.store.tasks().find((item) => item.id === run.task_id) : undefined;
    if (!task || task.status !== "running") return;
    const line = progressLine(page.items);
    if (line) this.store.updateTask(task.id, { status_line: line });
  }

  private finishRun(run: RunRecord): void {
    if (run.bubble_id) this.store.setTurn(run.bubble_id, "done");
    if (!run.task_id) return;
    const task = this.store.tasks().find((item) => item.id === run.task_id);
    if (!task || (task.status !== "running" && task.status !== "stopping")) return;
    if (task.status === "stopping") {
      const current = this.store.runs().find((item) => item.run_id === run.run_id) ?? run;
      this.store.updateTask(task.id, {
        status: "stopped",
        status_line: finishedStopLine(current.status),
      });
      return;
    }
    const waiting = this.store.cards().some((card) => {
      if (card.type !== "question" || card.run_id !== run.run_id) return false;
      if (card.status !== "open" && card.status !== "continuing") return false;
      return this.readQuestion(card).source === "protocol";
    });
    if (waiting) {
      this.store.updateTask(task.id, { status_line: "等你回复" });
      return;
    }
    this.store.updateTask(task.id, { status: "done" });
  }

  /** A send that has entered submitting stays there until the channel answers. Cancel no longer applies. */
  private async resumeSends(): Promise<void> {
    for (const card of this.store.cards()) {
      if (card.type !== "send") continue;
      if (card.status !== "submitting" && card.status !== "checking") continue;
      if (this.sendAwaitingReview(card)) continue;
      await this.deliverSend(card.id);
    }
  }

  private async deliverSend(cardId: string): Promise<void> {
    if (this.sending.has(cardId)) return;
    const card = this.store.card(cardId);
    if (!card || card.type !== "send") return;
    if (card.status !== "submitting" && card.status !== "checking") return;
    if (this.sendAwaitingReview(card)) return;
    const payload = JSON.parse(card.payload) as { thread_id?: string; text?: string };
    if (!payload.thread_id || !payload.text) throw new AgentError("发送草稿不完整");
    const requestId = card.client_request_id ?? `send-${card.id}`;
    const threadId = payload.thread_id;
    const text = payload.text;
    if (!card.client_request_id) this.store.updateCard(card.id, { client_request_id: requestId });
    this.sending.add(card.id);
    try {
      await this.step(() => this.kernel.sendReply({
        threadId,
        text,
        clientRequestId: requestId,
      }));
      const current = this.store.card(card.id);
      if (current && (current.status === "submitting" || current.status === "checking")) {
        this.store.updateCard(card.id, { status: "done" });
        this.savePayload(card.id, { notice: null });
      }
    } catch (error) {
      this.settleSendError(card.id, error);
    } finally {
      this.sending.delete(card.id);
    }
  }

  private settleSendError(cardId: string, error: unknown): void {
    const current = this.store.card(cardId);
    if (!current || current.status === "done" || current.status === "cancelled") return;
    if (error instanceof KernelRequestError && UNCONFIRMED_SEND.has(error.code)) {
      this.store.updateCard(cardId, { status: "checking" });
      this.savePayload(cardId, { notice: SEND_UNCONFIRMED_NOTE, review: true });
      return;
    }
    if (error instanceof KernelRequestError && error.httpStatus >= 400 && error.httpStatus < 500) {
      this.store.updateCard(cardId, { status: "failed" });
      this.savePayload(cardId, { notice: null, review: false });
      this.system("text", `发送失败：${error.message || "发送没有被接受"}`);
      return;
    }
    this.store.updateCard(cardId, { status: "checking" });
    this.savePayload(cardId, { notice: "发送结果还没确认，正在重试", review: false });
  }

  /** A journal written before the process stopped becomes a normal message on the next poll. */
  private importOutgoing(): void {
    const staged = readOutgoing(this.dataDir);
    const missing = staged.filter((item) => !this.store.bubbleByClient(item.clientId));
    if (missing.length > 0) {
      this.store.transaction(() => {
        for (const item of missing) {
          if (this.store.bubbleByClient(item.clientId)) continue;
          this.store.insertBubble(this.userBubble(item.text, item.clientId, this.nextUserSeq()));
          this.followUp = true;
        }
      });
    }
    if (staged.some((item) => this.store.bubbleByClient(item.clientId))) this.dropCommittedOutgoing();
  }

  private dropCommittedOutgoing(): void {
    try {
      dropStoredOutgoing(this.dataDir, (clientId) => this.store.bubbleByClient(clientId) != null);
    } catch {
      // The committed rows stay authoritative. A later poll retries the cleanup.
    }
  }

  /** An unsent question closes. A follow-up that was about to start does not stay “正在继续”. */
  private releaseStoppedQuestions(taskId: string, runId: string): void {
    for (const card of this.store.cards()) {
      if (card.type !== "question" || !this.questionBelongsTo(card, taskId, runId)) continue;
      if (card.status === "open") {
        this.store.updateCard(card.id, { status: "expired" });
        this.saveQuestion(card.id, { notice: "任务已停止，这道题不用再答" });
      } else if (card.status === "continuing") {
        this.store.updateCard(card.id, { status: "done" });
        this.saveQuestion(card.id, { notice: "任务已停止，不再继续" });
      }
    }
  }

  private questionBelongsTo(card: CardRecord, taskId: string, runId: string): boolean {
    if (card.run_id === runId) return true;
    return this.readQuestion(card).task_id === taskId;
  }

  private onStoppedTask(card: CardRecord): boolean {
    const taskId = this.readQuestion(card).task_id
      ?? (card.run_id ? this.store.runs().find((run) => run.run_id === card.run_id)?.task_id : null);
    if (!taskId) return false;
    const task = this.store.task(taskId);
    return task?.status === "stopping" || task?.status === "stopped";
  }

  /** The channel already said this attempt cannot be settled by sending it again. */
  private sendAwaitingReview(card: CardRecord): boolean {
    const payload = JSON.parse(card.payload) as { review?: boolean };
    return payload.review === true;
  }

  private nextUserSeq(): number {
    const seqs = this.store.bubbles()
      .filter((item) => item.role === "user" && item.seq != null)
      .map((item) => item.seq!);
    return seqs.length === 0 ? 1 : Math.max(...seqs) + 1;
  }

  private applyReceipt(cardId: string, receipt: AnswerReceipt): void {
    if (receipt.status === "accepted") {
      this.store.updateCard(cardId, { status: "done" });
      this.saveQuestion(cardId, { notice: null });
      return;
    }
    if (receipt.status === "rejected") {
      const card = this.store.card(cardId);
      if (card && this.onStoppedTask(card)) {
        this.store.updateCard(cardId, { status: "expired" });
        this.saveQuestion(cardId, { notice: "任务已停止，这道题不用再答" });
        return;
      }
      this.store.updateCard(cardId, { status: "open", client_request_id: null });
      this.saveQuestion(cardId, { notice: "回答没有被接受，可以修改后再提交" });
      return;
    }
    this.store.updateCard(cardId, { status: "checking" });
    this.saveQuestion(cardId, { notice: null });
  }

  private settleAnswerError(cardId: string, error: unknown): void {
    if (error instanceof KernelRequestError && (
      error.code === "question_closed" || error.code === "run_not_answerable"
    )) {
      this.store.updateCard(cardId, { status: "expired" });
      this.saveQuestion(cardId, { notice: error.message });
      return;
    }
    if (error instanceof KernelRequestError && error.httpStatus >= 400 && error.httpStatus < 500) {
      const card = this.store.card(cardId);
      if (card && this.onStoppedTask(card)) {
        this.store.updateCard(cardId, { status: "expired" });
        this.saveQuestion(cardId, { notice: "任务已停止，这道题不用再答" });
        return;
      }
      this.store.updateCard(cardId, { status: "open", client_request_id: null });
      this.saveQuestion(cardId, { notice: error.message || "回答没有被接受" });
      return;
    }
    this.store.updateCard(cardId, { status: "checking" });
  }

  /** A text-protocol answer starts the next turn on the chain that asked. */
  private async continueProtocolAnswers(): Promise<void> {
    if (this.executors.length === 0) this.executors = await this.step(() => this.kernel.listExecutors());
    for (const card of this.store.cards()) {
      if (card.type !== "question" || card.status !== "continuing") continue;
      const payload = this.readQuestion(card);
      if (payload.source !== "protocol" || !payload.answer) continue;
      const origin = card.run_id
        ? this.store.runs().find((run) => run.run_id === card.run_id)
        : undefined;
      const chainId = payload.chain_id ?? origin?.chain_id ?? null;
      const taskId = payload.task_id ?? origin?.task_id ?? null;
      if (!chainId) continue;
      const task = taskId ? this.store.task(taskId) : null;
      if (task && (task.status === "stopping" || task.status === "stopped")) {
        this.store.updateCard(card.id, { status: "done" });
        this.saveQuestion(card.id, { notice: "任务已停止，不再继续" });
        continue;
      }
      const onChain = this.store.runs().filter((run) => run.chain_id === chainId);
      if (onChain.some((run) => !TERMINAL.has(run.status))) continue;
      if (this.chainPending(chainId)) {
        this.saveQuestion(card.id, { notice: APPLY_WAIT_NOTE });
        continue;
      }
      const executorId = origin?.executor_id ?? this.store.meta("executor_id");
      if (!executorId) continue;
      const requestId = card.client_request_id ?? `follow-${card.id}-${this.createId()}`;
      if (!card.client_request_id) this.store.updateCard(card.id, { client_request_id: requestId });
      const request = this.protocolStart(card.id, chainId, executorId, requestId, payload);
      try {
        const started = await this.step(() => this.kernel.startRun(request));
        const taskNow = taskId ? this.store.task(taskId) : null;
        if (taskId && taskNow && (taskNow.status === "stopped" || taskNow.status === "stopping")) {
          await this.keepStopped(taskId, started);
          this.store.updateCard(card.id, { status: "done" });
          this.saveQuestion(card.id, { notice: "任务已停止，不再继续" });
          continue;
        }
        if (!this.store.runs().some((run) => run.run_id === started.run_id)) {
          this.rememberRun(started, taskId ? "task" : "front", null, taskId);
        }
        if (taskId) {
          this.store.updateTask(taskId, {
            status: "running",
            status_line: "正在继续",
            run_id: started.run_id,
          });
        }
        this.store.updateCard(card.id, { status: "done" });
        this.saveQuestion(card.id, { notice: null });
        await this.observe(started);
      } catch (error) {
        if (error instanceof KernelRequestError && error.code === "chain_busy") continue;
        if (error instanceof KernelRequestError && error.httpStatus >= 400 && error.httpStatus < 500) {
          this.store.updateCard(card.id, { status: "open", client_request_id: null });
          this.savePayload(card.id, { start_request: null });
          this.saveQuestion(card.id, { notice: error.message || "这一轮没有继续" });
          continue;
        }
        const detail = error instanceof Error && error.message ? error.message : "连接中断";
        this.saveQuestion(card.id, { notice: `${START_WAIT_NOTE}：${detail}` });
      }
    }
  }

  private protocolStart(
    cardId: string,
    chainId: string,
    executorId: string,
    requestId: string,
    payload: QuestionPayload,
  ): StartRunInput {
    const card = this.store.card(cardId);
    const raw = card ? (JSON.parse(card.payload) as { start_request?: unknown }).start_request : null;
    const stored = typeof raw === "string" ? parseStartRequest(raw) : null;
    if (stored && stored.clientRequestId === requestId) return stored;
    const executor = this.executors.find((item) => item.id === executorId);
    const prior = this.store.runs().some((run) => run.chain_id === chainId);
    const resume = Boolean(executor?.continue) && prior;
    const envelope = protocolFollowUp(payload.items, payload.answer ?? []);
    const request: StartRunInput = {
      chainId,
      executorId,
      task: resume ? envelope : composeInstruction({ memory: this.memory.pack(), envelope }),
      clientRequestId: requestId,
      ...(resume ? { continue: true } : {}),
    };
    this.savePayload(cardId, { start_request: JSON.stringify(request) });
    return request;
  }

  private savePayload(cardId: string, patch: Record<string, unknown>): void {
    const card = this.store.card(cardId);
    if (!card) return;
    const current = JSON.parse(card.payload) as Record<string, unknown>;
    this.store.updateCard(cardId, { payload: JSON.stringify({ ...current, ...patch }) });
  }

  private readQuestion(card: CardRecord): QuestionPayload {
    const parsed = JSON.parse(card.payload) as Partial<QuestionPayload> & {
      question?: string;
      prompt?: string;
      options?: string[];
    };
    return {
      source: parsed.source === "protocol" ? "protocol" : "run",
      task_id: parsed.task_id ?? null,
      chain_id: parsed.chain_id ?? null,
      notice: parsed.notice ?? null,
      items: questionItems(parsed),
      ...(parsed.answer ? { answer: parsed.answer } : {}),
    };
  }

  private saveQuestion(cardId: string, patch: Partial<QuestionPayload>): void {
    const card = this.store.card(cardId);
    if (!card) return;
    const current = JSON.parse(card.payload) as Record<string, unknown>;
    this.store.updateCard(cardId, { payload: JSON.stringify({ ...current, ...patch }) });
  }

  private requireCard(id: string, type: CardRecord["type"]): CardRecord {
    const card = this.store.card(id);
    if (!card || card.type !== type) throw new AgentError("找不到这张卡片");
    return card;
  }

  private userBubble(body: string, clientId: string, seq: number | null): BubbleRecord {
    return {
      id: `b-${this.createId()}`,
      role: "user",
      kind: "text",
      body,
      client_id: clientId,
      task_id: null,
      turn_state: "pending",
      note: null,
      client_request_id: null,
      steer_run_id: null,
      start_request: null,
      seq,
      created_at: this.stamp(),
    };
  }

  private system(
    kind: BubbleRecord["kind"],
    body: string,
    taskId: string | null = null,
    id?: string,
  ): BubbleRecord {
    if (id) {
      const existing = this.store.bubble(id);
      if (existing) return existing;
    }
    const row: BubbleRecord = {
      id: id ?? `b-${this.createId()}`,
      role: kind === "handover" || kind === "memory" ? "system" : "agent",
      kind,
      body,
      client_id: null,
      task_id: taskId,
      turn_state: "done",
      note: null,
      client_request_id: null,
      steer_run_id: null,
      start_request: null,
      seq: null,
      created_at: this.stamp(),
    };
    this.store.insertBubble(row);
    return row;
  }

  private stamp(): string {
    this.sequence += 1;
    return `${this.now().toISOString()}#${String(this.sequence).padStart(6, "0")}`;
  }

  private kick(): void {
    if (this.scheduled) return;
    this.scheduled = this.enqueue(async () => {
      try {
        do {
          this.followUp = false;
          await this.refreshOpenRuns();
        } while (this.followUp);
      } finally {
        this.scheduled = null;
        if (this.followUp) this.kick();
      }
    }).catch((error: unknown) => {
      console.error("agent poll failed", error);
    });
  }

  private async enqueue<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.gate;
    let release!: () => void;
    this.gate = new Promise((resolve) => { release = resolve; });
    await previous;
    this.releaseCurrent = release;
    try {
      return await work();
    } finally {
      const unlock = this.releaseCurrent ?? release;
      this.releaseCurrent = null;
      unlock();
    }
  }

  /** Let a stored message land while the executor call is still running. */
  private async step<T>(work: () => Promise<T>): Promise<T> {
    const unlock = this.releaseCurrent;
    if (!unlock) return work();
    this.releaseCurrent = null;
    unlock();
    try {
      return await work();
    } finally {
      const previous = this.gate;
      let release!: () => void;
      this.gate = new Promise((resolve) => { release = resolve; });
      await previous;
      this.releaseCurrent = release;
    }
  }
}

/** Keep the user's send order when a later message is stored first. */
function orderBubbles(rows: BubbleRecord[]): BubbleRecord[] {
  if (!rows.some((row) => row.seq != null)) return rows;
  const sequenced = rows
    .filter((row) => row.seq != null)
    .sort((left, right) => (left.seq! - right.seq!)
      || left.created_at.localeCompare(right.created_at)
      || left.id.localeCompare(right.id));
  const plain = rows.filter((row) => row.seq == null);
  const ordered: BubbleRecord[] = [];
  let index = 0;
  for (const bubble of plain) {
    while (index < sequenced.length && sequenced[index]!.created_at <= bubble.created_at) {
      ordered.push(sequenced[index]!);
      index += 1;
    }
    ordered.push(bubble);
  }
  while (index < sequenced.length) ordered.push(sequenced[index++]!);
  return ordered;
}

function chainDay(now: Date): string {
  const shifted = new Date(now.getTime() - 4 * 60 * 60 * 1000);
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(shifted);
}

function progressLine(items: RunItemView[]): string | undefined {
  const transcript = [...items].reverse().find((item) => item.kind === "transcript");
  if (!transcript) return undefined;
  const text = typeof transcript.body.text === "string" ? transcript.body.text.trim() : "";
  if (text) return text.length > 80 ? `${text.slice(0, 80)}…` : text;
  if (transcript.body.activity === "working") return "进行中";
  if (transcript.body.activity === "awaiting_user") return "等你回复";
  return undefined;
}

function parseStartRequest(raw: string): StartRunInput | null {
  let parsed: Partial<StartRunInput>;
  try {
    parsed = JSON.parse(raw) as Partial<StartRunInput>;
  } catch {
    return null;
  }
  if (!parsed.chainId || !parsed.executorId || !parsed.task || !parsed.clientRequestId) return null;
  return {
    chainId: parsed.chainId,
    executorId: parsed.executorId,
    task: parsed.task,
    clientRequestId: parsed.clientRequestId,
    ...(parsed.continue ? { continue: true } : {}),
  };
}

function remoteStopLine(value: string | undefined): string {
  if (value === "requested") return "已请求停止";
  if (value === "unsupported") return "本地已停止，远端可能还在收尾";
  if (value === "not_running") return "没有在跑";
  return "已停止";
}

function finishedStopLine(status: string): string {
  if (status === "completed") return "已完成";
  if (status === "failed") return "已结束";
  return "已停止";
}
