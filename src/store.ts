import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type TaskStatus =
  | "queued"
  | "running"
  | "awaiting_plan_approval"
  | "awaiting_publish_approval"
  | "succeeded"
  | "failed"
  | "rejected"
  | "cancelled";

export interface TaskRow {
  id: string;
  repo: string;
  issueNumber: number;
  title: string;
  priority: number;
  status: TaskStatus;
  attempts: number;
  workflowRunId: string | null;
  checkpoint: string | null;
  previousSteps: string | null;
  result: string | null;
  error: string | null;
  instructions: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * Durable task queue and per-task Omega checkpoint store on node:sqlite. Every write is synchronous
 * (WAL, synchronous=FULL), so a checkpoint is on disk before the workflow's next superstep starts.
 */
export class TaskStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        repo TEXT NOT NULL,
        issue_number INTEGER NOT NULL,
        title TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        workflow_run_id TEXT,
        checkpoint TEXT,
        previous_steps TEXT,
        result TEXT,
        error TEXT,
        instructions TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS effects (
        key TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        value TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS artifacts (
        task_id TEXT NOT NULL,
        step TEXT NOT NULL,
        value TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (task_id, step)
      );
      CREATE TABLE IF NOT EXISTS controls (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        target TEXT NOT NULL,
        action TEXT NOT NULL,
        created_at TEXT NOT NULL,
        handled_at TEXT
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  /** Adds a task once; re-enqueueing the same issue is a no-op (returns false). */
  enqueue(t: { repo: string; issueNumber: number; title: string; priority: number }): boolean {
    const id = taskId(t.repo, t.issueNumber);
    const now = new Date().toISOString();
    const r = this.db
      .prepare(`INSERT OR IGNORE INTO tasks (id, repo, issue_number, title, priority, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'queued', ?, ?)`)
      .run(id, t.repo, t.issueNumber, t.title, t.priority, now, now);
    return Number(r.changes) > 0;
  }

  get(id: string): TaskRow | undefined {
    const row = this.db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(id);
    return row ? toTask(row) : undefined;
  }

  list(status?: TaskStatus): TaskRow[] {
    const rows = status
      ? this.db.prepare(`SELECT * FROM tasks WHERE status = ? ORDER BY priority DESC, created_at`).all(status)
      : this.db.prepare(`SELECT * FROM tasks ORDER BY priority DESC, created_at`).all();
    return rows.map(toTask);
  }

  /** Atomically claims the highest-priority queued task. */
  claimNext(): TaskRow | undefined {
    const row = this.db.prepare(`SELECT id FROM tasks WHERE status = 'queued' ORDER BY priority DESC, created_at LIMIT 1`).get() as { id: string } | undefined;
    if (!row) return undefined;
    const r = this.db.prepare(`UPDATE tasks SET status = 'running', attempts = attempts + 1, updated_at = ? WHERE id = ? AND status = 'queued'`).run(new Date().toISOString(), row.id);
    return Number(r.changes) > 0 ? this.get(row.id) : undefined;
  }

  update(id: string, patch: Partial<Pick<TaskRow, "status" | "workflowRunId" | "checkpoint" | "previousSteps" | "result" | "error" | "attempts">>): void {
    const cols: Record<string, string> = { status: "status", workflowRunId: "workflow_run_id", checkpoint: "checkpoint", previousSteps: "previous_steps", result: "result", error: "error", attempts: "attempts" };
    const sets: string[] = [];
    const vals: Array<string | number | null> = [];
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      sets.push(`${cols[k]} = ?`);
      vals.push(v as string | number | null);
    }
    if (!sets.length) return;
    sets.push("updated_at = ?");
    vals.push(new Date().toISOString(), id);
    this.db.prepare(`UPDATE tasks SET ${sets.join(", ")} WHERE id = ?`).run(...vals);
  }

  addInstruction(id: string, text: string): void {
    const t = this.get(id);
    if (!t) throw new Error(`no task ${id}`);
    const list = JSON.parse(t.instructions) as string[];
    list.push(text);
    this.db.prepare(`UPDATE tasks SET instructions = ?, updated_at = ? WHERE id = ?`).run(JSON.stringify(list), new Date().toISOString(), id);
  }

  /** Records an external side effect under an idempotency key; returns the earlier value if it already happened. */
  effect<T>(key: string): T | undefined {
    const row = this.db.prepare(`SELECT value FROM effects WHERE key = ?`).get(key) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as T) : undefined;
  }

  recordEffect(key: string, taskId: string, kind: string, value: unknown): void {
    this.db.prepare(`INSERT OR REPLACE INTO effects (key, task_id, kind, value, created_at) VALUES (?, ?, ?, ?, ?)`).run(key, taskId, kind, JSON.stringify(value), new Date().toISOString());
  }

  /** Latest structured output of a workflow step, for reports and the dashboard. */
  saveArtifact(taskId: string, step: string, value: unknown): void {
    this.db.prepare(`INSERT OR REPLACE INTO artifacts (task_id, step, value, created_at) VALUES (?, ?, ?, ?)`).run(taskId, step, JSON.stringify(value), new Date().toISOString());
  }

  artifacts(taskId: string): Record<string, { value: unknown; createdAt: string }> {
    const rows = this.db.prepare(`SELECT step, value, created_at FROM artifacts WHERE task_id = ? ORDER BY created_at`).all(taskId) as Array<{ step: string; value: string; created_at: string }>;
    return Object.fromEntries(rows.map((r) => [r.step, { value: JSON.parse(r.value), createdAt: r.created_at }]));
  }

  /** Cross-process control requests (pause, resume, cancel) written by the CLI and read by the running worker. */
  requestControl(target: string, action: string): void {
    this.db.prepare(`INSERT INTO controls (target, action, created_at) VALUES (?, ?, ?)`).run(target, action, new Date().toISOString());
  }

  takeControls(): Array<{ target: string; action: string }> {
    const rows = this.db.prepare(`SELECT id, target, action FROM controls WHERE handled_at IS NULL ORDER BY id`).all() as Array<{ id: number; target: string; action: string }>;
    const mark = this.db.prepare(`UPDATE controls SET handled_at = ? WHERE id = ?`);
    for (const r of rows) mark.run(new Date().toISOString(), r.id);
    return rows.map(({ target, action }) => ({ target, action }));
  }

  setFlag(name: string, on: boolean): void {
    this.setCounter(name, on ? 1 : 0);
  }

  setCounter(name: string, value: number): void {
    this.db.prepare(`INSERT INTO counters (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value`).run(name, value);
  }

  /** Persistent counters (model calls, elapsed run time) so limits hold across restarts. */
  bump(name: string, by = 1): number {
    this.db.prepare(`INSERT INTO counters (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = value + excluded.value`).run(name, by);
    return this.counter(name);
  }

  counter(name: string): number {
    const row = this.db.prepare(`SELECT value FROM counters WHERE name = ?`).get(name) as { value: number } | undefined;
    return row?.value ?? 0;
  }
}

export const taskId = (repo: string, issue: number) => `${repo}#${issue}`;

function toTask(r: unknown): TaskRow {
  const row = r as Record<string, unknown>;
  return {
    id: row.id as string,
    repo: row.repo as string,
    issueNumber: Number(row.issue_number),
    title: row.title as string,
    priority: Number(row.priority),
    status: row.status as TaskStatus,
    attempts: Number(row.attempts),
    workflowRunId: (row.workflow_run_id as string | null) ?? null,
    checkpoint: (row.checkpoint as string | null) ?? null,
    previousSteps: (row.previous_steps as string | null) ?? null,
    result: (row.result as string | null) ?? null,
    error: (row.error as string | null) ?? null,
    instructions: row.instructions as string,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string
  };
}
