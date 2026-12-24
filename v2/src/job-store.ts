import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ControlPlane } from './control-plane.ts';

export type JobSpec = { taskId: string; project: string; model: string; title: string; prompt: string };
export type Job = JobSpec & { baseRevision: string | null; candidate: string | null; pullRequest: number | null; error: string | null };

/** What each task asks for and what came of it. Task status stays in the control plane. Commands and the controller share this file. */
export class JobStore {
  readonly control: ControlPlane;
  private readonly db: DatabaseSync;
  constructor(stateRoot: string) {
    mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
    this.control = new ControlPlane(join(stateRoot, 'control.sqlite'));
    this.db = new DatabaseSync(join(stateRoot, 'jobs.sqlite'));
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS jobs(task_id TEXT PRIMARY KEY, project TEXT NOT NULL, model TEXT NOT NULL, title TEXT NOT NULL, prompt TEXT NOT NULL,
        base_revision TEXT, candidate TEXT, pull_request INTEGER, error TEXT);
      CREATE TABLE IF NOT EXISTS settings(name TEXT PRIMARY KEY, value TEXT NOT NULL);`);
  }
  close() { this.db.close(); this.control.close(); }

  /** Repeating the same submission is harmless; reusing an ID for different work is refused. */
  submit(spec: JobSpec, maxAttempts = 2) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(spec.taskId)) throw new Error('task ID may use letters, digits, - and _');
    if (!spec.title.trim() || !spec.prompt.trim() || spec.title.length > 200 || spec.prompt.length > 200_000) throw new Error('title or prompt is empty or too long');
    this.db.prepare('INSERT OR IGNORE INTO jobs(task_id,project,model,title,prompt) VALUES(?,?,?,?,?)').run(spec.taskId, spec.project, spec.model, spec.title, spec.prompt);
    const saved = this.job(spec.taskId);
    if ((['project', 'model', 'title', 'prompt'] as const).some(field => saved[field] !== spec[field])) throw new Error(`task ${spec.taskId} already exists with different work`);
    if (!this.control.list().some(task => task.id === spec.taskId)) this.control.submitGraph([{ id: spec.taskId, stage: 'implement', maxAttempts }]);
  }
  job(taskId: string): Job {
    const row = this.db.prepare(`SELECT task_id AS taskId,project,model,title,prompt,base_revision AS baseRevision,candidate,pull_request AS pullRequest,error FROM jobs WHERE task_id=?`).get(taskId) as Job | undefined;
    if (!row) throw new Error(`unknown task ${taskId}`);
    return { ...row };
  }
  start(taskId: string, baseRevision: string) { this.db.prepare('UPDATE jobs SET base_revision=?,candidate=NULL,error=NULL WHERE task_id=?').run(baseRevision, taskId); }
  verified(taskId: string, candidate: string, pullRequest: number | null) { this.db.prepare('UPDATE jobs SET candidate=?,pull_request=COALESCE(?,pull_request) WHERE task_id=?').run(candidate, pullRequest, taskId); }
  failed(taskId: string, error: string) { this.db.prepare('UPDATE jobs SET error=? WHERE task_id=?').run(error.slice(0, 2000), taskId); }
  setting(name: string): string | null { return (this.db.prepare('SELECT value FROM settings WHERE name=?').get(name) as { value: string } | undefined)?.value ?? null; }
  set(name: string, value: string) { this.db.prepare('INSERT INTO settings(name,value) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value').run(name, value); }

  status() {
    const seen = Number(this.setting('controller_seen_at') ?? 0);
    return { controller: Date.now() - seen < 15_000 ? 'running' : 'stopped', paused: this.setting('paused') === '1',
      tasks: this.control.list().map(task => { const { prompt: _prompt, ...job } = this.job(task.id); return { ...job, status: task.status, attempts: task.attempts, maxAttempts: task.max_attempts }; }) };
  }
}
