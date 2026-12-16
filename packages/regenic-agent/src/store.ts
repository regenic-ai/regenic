import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface BubbleRecord {
  id: string;
  role: "user" | "agent" | "system";
  kind: "text" | "card" | "handover" | "memory";
  body: string;
  client_id: string | null;
  task_id: string | null;
  turn_state: "pending" | "running" | "held" | "done";
  note: string | null;
  client_request_id: string | null;
  steer_run_id: string | null;
  /** Exact front-turn start saved before the first send. */
  start_request: string | null;
  /** Send order assigned by the page. Null when the caller did not choose one. */
  seq: number | null;
  created_at: string;
}

export interface RunRecord {
  run_id: string;
  chain_id: string;
  role: "front" | "task";
  bubble_id: string | null;
  task_id: string | null;
  executor_id: string;
  status: string;
  applied: number;
  /** How many summary actions have been committed. `applied` stays 0 until all of them are. */
  apply_cursor: number;
  summary: string | null;
  items_cursor: number;
}

export interface TaskRecord {
  id: string;
  title: string;
  chain_id: string;
  origin_bubble_id: string | null;
  status: string;
  status_line: string | null;
  run_id: string | null;
  /** Exact kernel start saved before the first send, so a retry does not rebuild it. */
  start_request: string | null;
}

export interface CardRecord {
  id: string;
  bubble_id: string;
  type: "question" | "send";
  status: string;
  run_id: string | null;
  question_id: string | null;
  client_request_id: string | null;
  payload: string;
}

export class AgentStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS bubbles (
        id TEXT PRIMARY KEY,
        role TEXT NOT NULL,
        kind TEXT NOT NULL,
        body TEXT NOT NULL,
        client_id TEXT,
        task_id TEXT,
        turn_state TEXT NOT NULL,
        note TEXT,
        client_request_id TEXT,
        steer_run_id TEXT,
        start_request TEXT,
        seq INTEGER,
        created_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS bubbles_client
        ON bubbles (client_id) WHERE client_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS runs (
        run_id TEXT PRIMARY KEY,
        chain_id TEXT NOT NULL,
        role TEXT NOT NULL,
        bubble_id TEXT,
        task_id TEXT,
        executor_id TEXT NOT NULL,
        status TEXT NOT NULL,
        applied INTEGER NOT NULL,
        apply_cursor INTEGER NOT NULL DEFAULT 0,
        summary TEXT,
        items_cursor INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        chain_id TEXT NOT NULL,
        origin_bubble_id TEXT,
        status TEXT NOT NULL,
        status_line TEXT,
        run_id TEXT,
        start_request TEXT
      );
      CREATE TABLE IF NOT EXISTS cards (
        id TEXT PRIMARY KEY,
        bubble_id TEXT NOT NULL,
        type TEXT NOT NULL,
        status TEXT NOT NULL,
        run_id TEXT,
        question_id TEXT,
        client_request_id TEXT,
        payload TEXT NOT NULL
      );
    `);
    this.ensureColumn(
      "runs",
      "apply_cursor",
      "ALTER TABLE runs ADD COLUMN apply_cursor INTEGER NOT NULL DEFAULT 0",
    );
    this.ensureColumn("tasks", "start_request", "ALTER TABLE tasks ADD COLUMN start_request TEXT");
    this.ensureColumn("bubbles", "start_request", "ALTER TABLE bubbles ADD COLUMN start_request TEXT");
    this.ensureColumn("bubbles", "seq", "ALTER TABLE bubbles ADD COLUMN seq INTEGER");
  }

  transaction(work: () => void): void {
    this.db.exec("BEGIN");
    try {
      work();
      this.db.exec("COMMIT");
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Keep the error raised by the work itself.
      }
      throw error;
    }
  }

  private ensureColumn(table: string, column: string, statement: string): void {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!columns.some((item) => item.name === column)) this.db.exec(statement);
  }

  close(): void {
    this.db.close();
  }

  meta(key: string): string | null {
    const row = this.db.prepare(`SELECT value FROM meta WHERE key = ?`).get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare(`
      INSERT INTO meta (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(key, value);
  }

  bubbleByClient(clientId: string): BubbleRecord | null {
    return this.one<BubbleRecord>(`SELECT * FROM bubbles WHERE client_id = ?`, clientId);
  }

  bubble(id: string): BubbleRecord | null {
    return this.one<BubbleRecord>(`SELECT * FROM bubbles WHERE id = ?`, id);
  }

  insertBubble(row: BubbleRecord): void {
    this.db.prepare(`
      INSERT INTO bubbles (
        id, role, kind, body, client_id, task_id, turn_state, note, client_request_id, steer_run_id,
        start_request, seq, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.id, row.role, row.kind, row.body, row.client_id, row.task_id,
      row.turn_state, row.note, row.client_request_id, row.steer_run_id, row.start_request,
      row.seq, row.created_at,
    );
  }

  bubbles(): BubbleRecord[] {
    return this.db.prepare(`SELECT * FROM bubbles ORDER BY created_at, id`).all() as unknown as BubbleRecord[];
  }

  setTurn(id: string, turn: BubbleRecord["turn_state"]): void {
    const note = turn === "running" || turn === "done" ? null : undefined;
    this.updateBubble(id, { turn_state: turn, ...(note === null ? { note } : {}) });
  }

  updateBubble(
    id: string,
    patch: Partial<Pick<BubbleRecord, "turn_state" | "note" | "client_request_id" | "steer_run_id" | "start_request">>,
  ): void {
    const current = this.one<BubbleRecord>(`SELECT * FROM bubbles WHERE id = ?`, id);
    if (!current) return;
    this.db.prepare(`
      UPDATE bubbles
      SET turn_state = ?, note = ?, client_request_id = ?, steer_run_id = ?, start_request = ?
      WHERE id = ?
    `).run(
      patch.turn_state ?? current.turn_state,
      patch.note === undefined ? current.note : patch.note,
      patch.client_request_id === undefined ? current.client_request_id : patch.client_request_id,
      patch.steer_run_id === undefined ? current.steer_run_id : patch.steer_run_id,
      patch.start_request === undefined ? current.start_request : patch.start_request,
      id,
    );
  }

  /** The next user message that may run. A later sequence waits until every earlier one is stored. */
  nextPending(): BubbleRecord | null {
    return this.pendingPlan().next;
  }

  /** Messages whose earlier sequence has not arrived yet. */
  blockedPending(): BubbleRecord[] {
    return this.pendingPlan().waiting;
  }

  private pendingPlan(): { next: BubbleRecord | null; waiting: BubbleRecord[] } {
    const pending = this.bubbles().filter((row) => row.role === "user" && row.turn_state === "pending");
    const seqs = this.bubbles()
      .filter((row) => row.role === "user" && row.seq != null)
      .map((row) => row.seq!);
    let missing: number | null = null;
    if (seqs.length > 0) {
      const have = new Set(seqs);
      const max = Math.max(...seqs);
      for (let value = 1; value <= max; value += 1) {
        if (!have.has(value)) {
          missing = value;
          break;
        }
      }
    }
    const waiting = missing == null
      ? []
      : pending.filter((row) => row.seq != null && row.seq >= missing);
    const waitingIds = new Set(waiting.map((row) => row.id));
    const runnable = pending.filter((row) => !waitingIds.has(row.id));
    runnable.sort((left, right) => comparePending(left, right));
    return { next: runnable[0] ?? null, waiting };
  }

  insertRun(row: RunRecord): void {
    this.db.prepare(`
      INSERT INTO runs (
        run_id, chain_id, role, bubble_id, task_id, executor_id, status, applied, apply_cursor, summary, items_cursor
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.run_id, row.chain_id, row.role, row.bubble_id, row.task_id,
      row.executor_id, row.status, row.applied, row.apply_cursor, row.summary, row.items_cursor,
    );
  }

  runs(): RunRecord[] {
    return this.db.prepare(`SELECT * FROM runs`).all() as unknown as RunRecord[];
  }

  updateRun(
    runId: string,
    patch: Partial<Pick<RunRecord, "status" | "applied" | "apply_cursor" | "summary" | "items_cursor">>,
  ): void {
    const current = this.one<RunRecord>(`SELECT * FROM runs WHERE run_id = ?`, runId);
    if (!current) return;
    this.db.prepare(`
      UPDATE runs SET status = ?, applied = ?, apply_cursor = ?, summary = ?, items_cursor = ? WHERE run_id = ?
    `).run(
      patch.status ?? current.status,
      patch.applied ?? current.applied,
      patch.apply_cursor ?? current.apply_cursor,
      patch.summary === undefined ? current.summary : patch.summary,
      patch.items_cursor ?? current.items_cursor,
      runId,
    );
  }

  insertTask(row: TaskRecord): void {
    this.db.prepare(`
      INSERT INTO tasks (
        id, title, chain_id, origin_bubble_id, status, status_line, run_id, start_request
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.id, row.title, row.chain_id, row.origin_bubble_id,
      row.status, row.status_line, row.run_id, row.start_request,
    );
  }

  task(id: string): TaskRecord | null {
    return this.one<TaskRecord>(`SELECT * FROM tasks WHERE id = ?`, id);
  }

  tasks(): TaskRecord[] {
    return this.db.prepare(`SELECT * FROM tasks ORDER BY id`).all() as unknown as TaskRecord[];
  }

  updateTask(
    id: string,
    patch: Partial<Pick<TaskRecord, "status" | "status_line" | "run_id" | "start_request">>,
  ): void {
    const current = this.one<TaskRecord>(`SELECT * FROM tasks WHERE id = ?`, id);
    if (!current) return;
    this.db.prepare(`
      UPDATE tasks SET status = ?, status_line = ?, run_id = ?, start_request = ? WHERE id = ?
    `).run(
      patch.status ?? current.status,
      patch.status_line === undefined ? current.status_line : patch.status_line,
      patch.run_id === undefined ? current.run_id : patch.run_id,
      patch.start_request === undefined ? current.start_request : patch.start_request,
      id,
    );
  }

  insertCard(row: CardRecord): void {
    this.db.prepare(`
      INSERT INTO cards (
        id, bubble_id, type, status, run_id, question_id, client_request_id, payload
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.id, row.bubble_id, row.type, row.status, row.run_id,
      row.question_id, row.client_request_id, row.payload,
    );
  }

  cards(): CardRecord[] {
    return this.db.prepare(`SELECT * FROM cards ORDER BY id`).all() as unknown as CardRecord[];
  }

  card(id: string): CardRecord | null {
    return this.one<CardRecord>(`SELECT * FROM cards WHERE id = ?`, id);
  }

  cardByQuestion(runId: string, questionId: string): CardRecord | null {
    return this.one<CardRecord>(
      `SELECT * FROM cards WHERE run_id = ? AND question_id = ?`,
      runId,
      questionId,
    );
  }

  updateCard(
    id: string,
    patch: Partial<Pick<CardRecord, "status" | "client_request_id" | "payload">>,
  ): void {
    const current = this.card(id);
    if (!current) return;
    this.db.prepare(`UPDATE cards SET status = ?, client_request_id = ?, payload = ? WHERE id = ?`).run(
      patch.status ?? current.status,
      patch.client_request_id === undefined ? current.client_request_id : patch.client_request_id,
      patch.payload ?? current.payload,
      id,
    );
  }

  private one<T>(sql: string, ...params: string[]): T | null {
    return (this.db.prepare(sql).get(...params) as T | undefined) ?? null;
  }
}

function comparePending(left: BubbleRecord, right: BubbleRecord): number {
  if (left.seq != null && right.seq != null && left.seq !== right.seq) return left.seq - right.seq;
  if (left.seq != null && right.seq == null) return -1;
  if (left.seq == null && right.seq != null) return 1;
  if (left.created_at !== right.created_at) return left.created_at < right.created_at ? -1 : 1;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}
