import { DatabaseSync } from 'node:sqlite';

export type LeaseBudget = {
  taskId: string;
  fence: number;
  maxRequests: number;
  maxOutputTokens: number;
  maxOutputTokensPerRequest: number;
};
export type BudgetUsage = { reservedRequests: number; reservedOutputTokens: number };

function positiveInt(value: number, maximum: number, label: string) {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw Error(`invalid ${label}`);
}
function validIdentity(taskId: string, fence: number) {
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(taskId) || !Number.isSafeInteger(fence) || fence < 1) throw Error('invalid lease identity');
}

/** Durable output-token reservation ledger. Budget values are provisioned by trusted policy and never widened in place. */
export class InferenceBudgetLedger {
  private readonly db: DatabaseSync;
  private readonly isLeaseActive: (taskId: string, fence: number) => boolean;
  private closed = false;

  /** isLeaseActive must consult authoritative controller state. It is invoked inside each reservation transaction. */
  constructor(path: string, isLeaseActive: (taskId: string, fence: number) => boolean) {
    this.isLeaseActive = isLeaseActive;
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');
    try { this.initialize(); }
    catch (error) { this.db.close(); throw error; }
  }

  private initialize() {
    const version = (this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    const tables = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('inference_budget_leases','inference_budget_reservations')").all();
    if (version > 1 || (version === 0 && tables.length > 0)) throw Error('unsupported inference budget database schema');
    if (version === 1) {
      if (tables.length !== 2) throw Error('inference budget schema is incomplete');
      const violations = this.db.prepare('PRAGMA foreign_key_check').all();
      if (violations.length) throw Error('inference budget database integrity check failed');
      return;
    }
    this.db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE inference_budget_leases (
        task_id TEXT NOT NULL, fence INTEGER NOT NULL CHECK(fence > 0),
        max_requests INTEGER NOT NULL CHECK(max_requests BETWEEN 1 AND 100),
        max_output_tokens INTEGER NOT NULL CHECK(max_output_tokens BETWEEN 1 AND 1000000),
        max_output_tokens_per_request INTEGER NOT NULL CHECK(max_output_tokens_per_request BETWEEN 1 AND max_output_tokens),
        reserved_requests INTEGER NOT NULL DEFAULT 0 CHECK(reserved_requests BETWEEN 0 AND max_requests),
        reserved_output_tokens INTEGER NOT NULL DEFAULT 0 CHECK(reserved_output_tokens BETWEEN 0 AND max_output_tokens),
        active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
        PRIMARY KEY(task_id,fence)
      );
      CREATE TABLE inference_budget_reservations (
        id INTEGER PRIMARY KEY, task_id TEXT NOT NULL, fence INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL CHECK(output_tokens > 0), reserved_at INTEGER NOT NULL,
        FOREIGN KEY(task_id,fence) REFERENCES inference_budget_leases(task_id,fence)
      );
      CREATE INDEX inference_budget_reservations_lease ON inference_budget_reservations(task_id,fence,id);
      PRAGMA user_version=1;
      COMMIT;`);
    const violations = this.db.prepare('PRAGMA foreign_key_check').all();
    if (violations.length) throw Error('inference budget database integrity check failed');
  }

  private transaction<T>(work: () => T): T {
    this.ensureOpen();
    this.db.exec('BEGIN IMMEDIATE;');
    try { const value = work(); this.db.exec('COMMIT;'); return value; }
    catch (error) { this.db.exec('ROLLBACK;'); throw error; }
  }

  private ensureOpen() { if (this.closed) throw Error('inference budget ledger is closed'); }

  /** Idempotent provisioning. Re-provisioning must repeat identical limits. A fenced lease cannot be reactivated. */
  provision(budget: LeaseBudget): void {
    validIdentity(budget.taskId, budget.fence);
    positiveInt(budget.maxRequests, 100, 'request allowance');
    positiveInt(budget.maxOutputTokens, 1_000_000, 'output token allowance');
    positiveInt(budget.maxOutputTokensPerRequest, budget.maxOutputTokens, 'per-request output limit');
    this.transaction(() => {
      const existing = this.db.prepare('SELECT max_requests,max_output_tokens,max_output_tokens_per_request FROM inference_budget_leases WHERE task_id=? AND fence=?')
        .get(budget.taskId,budget.fence) as {max_requests:number;max_output_tokens:number;max_output_tokens_per_request:number}|undefined;
      if (existing) {
        if (existing.max_requests !== budget.maxRequests || existing.max_output_tokens !== budget.maxOutputTokens || existing.max_output_tokens_per_request !== budget.maxOutputTokensPerRequest)
          throw Error('lease budget cannot be widened or changed');
        return;
      }
      this.db.prepare('INSERT INTO inference_budget_leases(task_id,fence,max_requests,max_output_tokens,max_output_tokens_per_request) VALUES(?,?,?,?,?)')
        .run(budget.taskId,budget.fence,budget.maxRequests,budget.maxOutputTokens,budget.maxOutputTokensPerRequest);
    });
  }

  /** Atomically reserve requested output before forwarding. Null means revoked, fenced, or exhausted. */
  reserve(taskId: string, fence: number, outputTokens: number): BudgetUsage | null {
    validIdentity(taskId,fence);
    positiveInt(outputTokens,1_000_000,'requested output tokens');
    return this.transaction(() => {
      if (!this.isLeaseActive(taskId,fence)) return null;
      const row = this.db.prepare('SELECT max_requests,max_output_tokens,max_output_tokens_per_request,reserved_requests,reserved_output_tokens,active FROM inference_budget_leases WHERE task_id=? AND fence=?')
        .get(taskId,fence) as {max_requests:number;max_output_tokens:number;max_output_tokens_per_request:number;reserved_requests:number;reserved_output_tokens:number;active:number}|undefined;
      if (!row || row.active !== 1 || outputTokens > row.max_output_tokens_per_request || row.reserved_requests >= row.max_requests || row.reserved_output_tokens + outputTokens > row.max_output_tokens)
        return null;
      const updated = this.db.prepare('UPDATE inference_budget_leases SET reserved_requests=reserved_requests+1,reserved_output_tokens=reserved_output_tokens+? WHERE task_id=? AND fence=? AND active=1')
        .run(outputTokens,taskId,fence);
      if (Number(updated.changes) !== 1) throw Error('budget reservation lost its lease fence');
      this.db.prepare('INSERT INTO inference_budget_reservations(task_id,fence,output_tokens,reserved_at) VALUES(?,?,?,?)')
        .run(taskId,fence,outputTokens,Date.now());
      return { reservedRequests: row.reserved_requests + 1, reservedOutputTokens: row.reserved_output_tokens + outputTokens };
    });
  }

  /** Revocation is monotonic and reservations are never refunded, including uncertain upstream outcomes. */
  revoke(taskId: string, fence: number): void {
    validIdentity(taskId,fence);
    this.transaction(() => { this.db.prepare('UPDATE inference_budget_leases SET active=0 WHERE task_id=? AND fence=?').run(taskId,fence); });
  }

  usage(taskId: string, fence: number): BudgetUsage | null {
    this.ensureOpen();
    validIdentity(taskId,fence);
    const row = this.db.prepare('SELECT reserved_requests,reserved_output_tokens FROM inference_budget_leases WHERE task_id=? AND fence=?')
      .get(taskId,fence) as {reserved_requests:number;reserved_output_tokens:number}|undefined;
    return row ? { reservedRequests: row.reserved_requests, reservedOutputTokens: row.reserved_output_tokens } : null;
  }

  close() { if (this.closed) return; this.db.close(); this.closed = true; }
}
