/** Offline scheduling spike. Not a worker launcher, verifier, auth boundary, or merge service. */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export const stages = ['plan', 'implement', 'test', 'review', 'ci', 'authorize', 'merge'] as const;
export type Stage = typeof stages[number];
export type Status = 'queued' | 'leased' | 'done' | 'failed' | 'blocked' | 'cancelled';
export type NodeSpec = { id: string; stage: Stage; dependencies?: string[]; maxAttempts?: number };
export type Lease = { taskId: string; workerId: string; stage: Stage; fence: number; token: string; until: number };
export type WorkerCredential = { workerId: string; token: string };
/** Use canonical service IDs and target refs so aliases cannot bypass conflict serialization. */
export type ExternalOperationIdentity = {
  repositoryId: string; targetResource: string; operationType: string; logicalActionId: string;
};
export type ExternalOperationState =
  | 'prepared' | 'in_flight' | 'unknown_reconcile' | 'retry_ready' | 'succeeded' | 'failed_terminal' | 'superseded';
export type ExternalOperation = {
  logicalKey: string; taskId: string; repositoryId: string; targetResource: string;
  operationType: string; logicalActionId: string; requestHash: string; state: ExternalOperationState;
  attempt: number; fence: number; candidateSha: string | null; baseSha: string | null;
  remoteReference: string | null; errorClass: string | null; createdAt: number; updatedAt: number;
};
export type OperationDecision = 'dispatch' | 'reconcile' | 'complete' | 'terminal';
export type OperationResolution =
  | { kind: 'effect_found'; verifierId: string; sourceSystem: string; evidenceRef: string; remoteReference: string }
  | { kind: 'request_absent_terminal'; verifierId: string; sourceSystem: string; evidenceRef: string }
  | { kind: 'still_unknown'; verifierId: string; sourceSystem: string; evidenceRef: string }
  | { kind: 'terminal_failure'; verifierId: string; sourceSystem: string; evidenceRef: string; errorClass: string }
  | { kind: 'superseded'; verifierId: string; sourceSystem: string; evidenceRef: string };

// In the spike these are synthetic references. Production must obtain proof from trusted actors,
// validate exact candidate revision, authorize operations, and never accept a worker's assertion alone.
export type Outcome = { kind: 'success'; evidenceRef: string } | { kind: 'failure'; retryable: boolean };
type Row = { id: string; stage: Stage; status: Status; attempts: number; max_attempts: number;
  fence: number; worker_id: string | null; lease_token: string | null; lease_until: number | null;
  evidence_ref: string | null; completed_by: string | null };
export type TaskView = Omit<Row, 'lease_token'>;

function key(value: string) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(value)) throw Error('invalid identifier');
  return value;
}
function duration(value: number) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 3600_000) throw Error('invalid lease duration');
  return value;
}
function operationField(value: string) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 512 || !/^[A-Za-z0-9_.:/@+-]+$/.test(value))
    throw Error('invalid operation identity field');
  return value;
}
function operationErrorClass(value: string) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.:-]{1,64}$/.test(value)) throw Error('invalid operation error class');
  return value;
}
function operationDigest(value: string) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw Error('invalid operation request hash');
  return value;
}
function operationIdentity(taskId: string, identity: ExternalOperationIdentity) {
  const normalized = {
    taskId: key(taskId), repositoryId: operationField(identity.repositoryId),
    targetResource: operationField(identity.targetResource), operationType: operationField(identity.operationType),
    logicalActionId: operationField(identity.logicalActionId),
  };
  const logicalKey = createHash('sha256').update(JSON.stringify([
    normalized.taskId, normalized.repositoryId, normalized.targetResource,
    normalized.operationType, normalized.logicalActionId,
  ])).digest('hex');
  return { ...normalized, logicalKey };
}
function revision(value: string | undefined) {
  if (value === undefined) return null;
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value)) throw Error('invalid Git revision');
  return value.toLowerCase();
}
type ExternalOperationRow = {
  logical_key: string; task_id: string; repository_id: string; target_resource: string;
  operation_type: string; logical_action_id: string; request_hash: string; state: ExternalOperationState;
  attempt: number; fence: number; candidate_sha: string | null; base_sha: string | null;
  remote_reference: string | null; error_class: string | null; created_at: number; updated_at: number;
};
function operationView(row: ExternalOperationRow): ExternalOperation {
  return {
    logicalKey: row.logical_key, taskId: row.task_id, repositoryId: row.repository_id,
    targetResource: row.target_resource, operationType: row.operation_type,
    logicalActionId: row.logical_action_id, requestHash: row.request_hash, state: row.state,
    attempt: row.attempt, fence: row.fence, candidateSha: row.candidate_sha, baseSha: row.base_sha,
    remoteReference: row.remote_reference, errorClass: row.error_class,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

export class ControlPlane {
  private db: DatabaseSync;
  private clock: () => number;

  constructor(path: string, clock = Date.now) {
    this.clock = clock;
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;');
    try { this.initializeSchema(); }
    catch (error) { this.db.close(); throw error; }
  }

  private initializeSchema(): void {
    const version = (this.db.prepare('PRAGMA user_version').get() as {user_version:number}).user_version;
    const hasTasks = Boolean(this.db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type='table' AND name='tasks'").get());
    if (version > 4) throw Error('database schema is newer than this controller');
    if (version === 0 && hasTasks) throw Error('unversioned nonempty database is unsupported');
    this.db.exec('PRAGMA foreign_keys=ON;');
    if (version === 1) {
      // Version 1 has no cancelled status in its CHECK constraint. Rebuild only the
      // tasks table while foreign-key enforcement is paused, then validate every ref.
      this.db.exec('PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE;');
      let transactionOpen=true;
      try {
        this.db.exec(`CREATE TABLE tasks_v2 (
          id TEXT PRIMARY KEY, stage TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued'
            CHECK(status IN ('queued','leased','done','failed','blocked','cancelled')),
          attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL CHECK(max_attempts BETWEEN 1 AND 10),
          fence INTEGER NOT NULL DEFAULT 0, worker_id TEXT, lease_token TEXT, lease_until INTEGER,
          evidence_ref TEXT, completed_by TEXT
        );
        INSERT INTO tasks_v2 SELECT id,stage,status,attempts,max_attempts,fence,worker_id,lease_token,lease_until,evidence_ref,completed_by FROM tasks;
        DROP TABLE tasks;
        ALTER TABLE tasks_v2 RENAME TO tasks;
        CREATE INDEX task_queue ON tasks(status,stage,id);
        CREATE TABLE IF NOT EXISTS submissions (idempotency_key TEXT PRIMARY KEY, request_hash TEXT NOT NULL);
        CREATE TABLE workers (worker_id TEXT PRIMARY KEY, token_hash TEXT NOT NULL, stages_json TEXT NOT NULL, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)));
        `);
        this.revokeLegacyLeases();
        this.verifyMigrationIntegrity();
        this.db.exec('PRAGMA user_version=3; COMMIT;');
        transactionOpen=false;
      } catch (error) {
        if (transactionOpen) this.db.exec('ROLLBACK;');
        throw error;
      } finally {
        this.db.exec('PRAGMA foreign_keys=ON;');
      }
      this.upgradeOperations();
      return;
    }
    if (version === 2) {
      this.db.exec('BEGIN IMMEDIATE;');
      let transactionOpen=true;
      try {
        this.db.exec('CREATE TABLE workers (worker_id TEXT PRIMARY KEY, token_hash TEXT NOT NULL, stages_json TEXT NOT NULL, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)));');
        this.revokeLegacyLeases();
        this.verifyMigrationIntegrity();
        this.db.exec('PRAGMA user_version=3; COMMIT;');
        transactionOpen=false;
      } catch (error) {
        if (transactionOpen) this.db.exec('ROLLBACK;');
        throw error;
      }
      const violations=this.db.prepare('PRAGMA foreign_key_check').all();
      if (violations.length) throw Error('database contains foreign-key violations');
      this.upgradeOperations();
      return;
    }
    if (version === 3) {
      const violations=this.db.prepare('PRAGMA foreign_key_check').all();
      if (violations.length) throw Error('database contains foreign-key violations');
      this.upgradeOperations();
      return;
    }
    if (version === 4) {
      const violations=this.db.prepare('PRAGMA foreign_key_check').all();
      if (violations.length) throw Error('database contains foreign-key violations');
      return;
    }
    this.db.exec('BEGIN IMMEDIATE;');
    // Another process may have created the schema while this one waited for the lock.
    if ((this.db.prepare('PRAGMA user_version').get() as {user_version:number}).user_version !== 0) {
      this.db.exec('ROLLBACK;');
      return this.initializeSchema();
    }
    this.db.exec(`
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY, stage TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued'
          CHECK(status IN ('queued','leased','done','failed','blocked','cancelled')),
        attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL CHECK(max_attempts BETWEEN 1 AND 10),
        fence INTEGER NOT NULL DEFAULT 0, worker_id TEXT, lease_token TEXT, lease_until INTEGER,
        evidence_ref TEXT, completed_by TEXT
      );
      CREATE TABLE deps (task_id TEXT NOT NULL REFERENCES tasks(id),
        depends_on TEXT NOT NULL REFERENCES tasks(id), PRIMARY KEY(task_id,depends_on));
      CREATE TABLE events (seq INTEGER PRIMARY KEY, at INTEGER NOT NULL,
        task_id TEXT NOT NULL REFERENCES tasks(id), event TEXT NOT NULL, fence INTEGER NOT NULL);
      CREATE TABLE submissions (idempotency_key TEXT PRIMARY KEY, request_hash TEXT NOT NULL);
      CREATE TABLE workers (worker_id TEXT PRIMARY KEY, token_hash TEXT NOT NULL, stages_json TEXT NOT NULL, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)));
      CREATE INDEX task_queue ON tasks(status,stage,id);
      CREATE INDEX dep_reverse ON deps(depends_on);
      PRAGMA user_version=3;
      COMMIT;`);
    this.upgradeOperations();
  }

  private upgradeOperations() {
    const version=(this.db.prepare('PRAGMA user_version').get() as {user_version:number}).user_version;
    if (version===4) return;
    if (version!==3) throw Error('unsupported operation-ledger migration source');
    this.db.exec('BEGIN IMMEDIATE;');
    if ((this.db.prepare('PRAGMA user_version').get() as {user_version:number}).user_version===4) { this.db.exec('ROLLBACK;'); return; }
    let transactionOpen=true;
    try {
      this.db.exec(`CREATE TABLE external_operations (
        logical_key TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id),
        repository_id TEXT NOT NULL, target_resource TEXT NOT NULL, operation_type TEXT NOT NULL,
        logical_action_id TEXT NOT NULL, request_hash TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('prepared','in_flight','unknown_reconcile','retry_ready','succeeded','failed_terminal','superseded')),
        attempt INTEGER NOT NULL CHECK(attempt > 0), fence INTEGER NOT NULL CHECK(fence > 0),
        candidate_sha TEXT, base_sha TEXT, remote_reference TEXT, error_class TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE INDEX external_operations_state ON external_operations(state,updated_at);
      CREATE INDEX external_operations_target ON external_operations(repository_id,target_resource,operation_type,state);
      CREATE TABLE external_operation_events (
        seq INTEGER PRIMARY KEY, logical_key TEXT NOT NULL REFERENCES external_operations(logical_key),
        task_id TEXT NOT NULL REFERENCES tasks(id), event TEXT NOT NULL, attempt INTEGER NOT NULL,
        fence INTEGER NOT NULL, at INTEGER NOT NULL, verifier_id TEXT, source_system TEXT, evidence_ref TEXT
      );
      `);
      this.verifyMigrationIntegrity();
      this.db.exec('PRAGMA user_version=4; COMMIT;');
      transactionOpen=false;
    } catch (error) {
      if (transactionOpen) this.db.exec('ROLLBACK;');
      throw error;
    }
  }

  private verifyMigrationIntegrity() {
    const violations=this.db.prepare('PRAGMA foreign_key_check').all();
    if (violations.length) throw Error('database migration produced foreign-key violations');
    const checks=this.db.prepare('PRAGMA integrity_check').all() as {integrity_check:string}[];
    if (checks.length!==1 || checks[0]?.integrity_check!=='ok')
      throw Error('database migration produced integrity violations');
  }

  private revokeLegacyLeases() {
    const active=this.db.prepare("SELECT id,fence FROM tasks WHERE status='leased'").all() as {id:string;fence:number}[];
    for (const task of active) {
      this.db.prepare("UPDATE tasks SET status='cancelled',fence=fence+1,worker_id=NULL,lease_token=NULL,lease_until=NULL WHERE id=?").run(task.id);
      this.event(task.id,'legacy_lease_revoked',task.fence+1,this.clock());
    }
    this.reconcileLocked(this.clock());
  }

  close() { this.db.close(); }

  /** Provisioning is an operator-side action. Return the bearer credential once. */
  registerWorker(workerId: string, allowedStages: Stage[]): WorkerCredential {
    key(workerId);
    if (!Array.isArray(allowedStages) || allowedStages.length===0 ||
        allowedStages.some(stage=>!stages.includes(stage)) || new Set(allowedStages).size!==allowedStages.length)
      throw Error('invalid worker stage scope');
    const token=randomBytes(32).toString('base64url');
    const tokenHash=createHash('sha256').update(token).digest('hex');
    this.tx(()=>{
      const previous=this.db.prepare('SELECT stages_json FROM workers WHERE worker_id=? AND enabled=1').get(workerId) as {stages_json:string}|undefined;
      if (previous) {
        const prior=JSON.parse(previous.stages_json) as Stage[];
        const removed=prior.filter(stage=>!allowedStages.includes(stage));
        if (removed.length) {
          const active=this.db.prepare("SELECT id,fence FROM tasks WHERE status='leased' AND worker_id=? AND stage IN ("+removed.map(()=>'?').join(',')+")").all(workerId,...removed) as {id:string;fence:number}[];
          for (const task of active) {
            this.db.prepare("UPDATE tasks SET status='cancelled',fence=fence+1,worker_id=NULL,lease_token=NULL,lease_until=NULL WHERE id=?").run(task.id);
            this.event(task.id,'worker_scope_revoked',task.fence+1,this.clock());
          }
          this.reconcileLocked(this.clock());
        }
      }
      this.db.prepare(`INSERT INTO workers(worker_id,token_hash,stages_json,enabled) VALUES(?,?,?,1)
        ON CONFLICT(worker_id) DO UPDATE SET token_hash=excluded.token_hash,stages_json=excluded.stages_json,enabled=1`)
        .run(workerId,tokenHash,JSON.stringify(allowedStages));
    });
    return {workerId,token};
  }

  revokeWorker(workerId: string): void {
    key(workerId);
    this.tx(()=>{
      this.db.prepare('UPDATE workers SET enabled=0 WHERE worker_id=?').run(workerId);
      const active=this.db.prepare("SELECT id,fence FROM tasks WHERE status='leased' AND worker_id=?").all(workerId) as {id:string;fence:number}[];
      for (const task of active) {
        this.db.prepare("UPDATE tasks SET status='cancelled',fence=fence+1,worker_id=NULL,lease_token=NULL,lease_until=NULL WHERE id=?").run(task.id);
        this.event(task.id,'worker_revoked',task.fence+1,this.clock());
      }
      this.reconcileLocked(this.clock());
    });
  }

  private authorizeWorker(credential: WorkerCredential, stage: Stage): string {
    key(credential.workerId);
    if (typeof credential.token!=='string' || credential.token.length<40) throw Error('invalid worker credential');
    const row=this.db.prepare('SELECT token_hash,stages_json,enabled FROM workers WHERE worker_id=?').get(credential.workerId) as
      {token_hash:string;stages_json:string;enabled:number}|undefined;
    const supplied=Buffer.from(createHash('sha256').update(credential.token).digest('hex'));
    const expected=Buffer.from(row?.token_hash ?? '0'.repeat(64));
    const valid=timingSafeEqual(supplied,expected);
    if (!row || row.enabled!==1 || !valid) throw Error('unauthorized worker');
    let scope: unknown;
    try { scope=JSON.parse(row.stages_json); } catch { throw Error('invalid stored worker scope'); }
    if (!Array.isArray(scope) || !scope.includes(stage)) throw Error('worker lacks stage capability');
    return credential.workerId;
  }

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  private event(id: string, event: string, fence: number, at: number) {
    this.db.prepare('INSERT INTO events(at,task_id,event,fence) VALUES(?,?,?,?)').run(at,id,event,fence);
  }

  private operationEvent(operation: ExternalOperationRow, event: string, at: number,
    resolution?: Pick<OperationResolution, 'verifierId' | 'sourceSystem' | 'evidenceRef'>) {
    this.db.prepare(`INSERT INTO external_operation_events(
      logical_key,task_id,event,attempt,fence,at,verifier_id,source_system,evidence_ref
    ) VALUES(?,?,?,?,?,?,?,?,?)`).run(operation.logical_key,operation.task_id,event,
      operation.attempt,operation.fence,at,resolution?.verifierId ?? null,
      resolution?.sourceSystem ?? null,resolution?.evidenceRef ?? null);
  }

  /**
   * Reserve a stable logical effect before dispatch. The logical identity excludes attempt and
   * fence, so a successor attempt cannot create a second row around an unresolved old outcome.
   * The caller must not send the external request unless this returns `dispatch` and
   * markExternalOperationInFlight returns true.
   */
  prepareExternalOperation(lease: Lease, identity: ExternalOperationIdentity, requestHash: string,
    revisions: { candidateSha?: string; baseSha?: string } = {}): { decision: OperationDecision; operation: ExternalOperation } {
    const hash=operationDigest(requestHash);
    const normalized=operationIdentity(lease.taskId,identity);
    const candidateSha=revision(revisions.candidateSha), baseSha=revision(revisions.baseSha);
    return this.tx(()=>{
      const now=this.clock();
      const task=this.owned(lease,now);
      let row=this.db.prepare('SELECT * FROM external_operations WHERE logical_key=?').get(normalized.logicalKey) as ExternalOperationRow|undefined;
      if (!row) {
        const unresolved=this.db.prepare(`SELECT * FROM external_operations
          WHERE repository_id=? AND target_resource=? AND operation_type=?
            AND state IN ('prepared','in_flight','unknown_reconcile')
          ORDER BY created_at,logical_key LIMIT 1`).get(
            normalized.repositoryId,normalized.targetResource,normalized.operationType) as ExternalOperationRow|undefined;
        if (unresolved) return { decision:'reconcile', operation:operationView(unresolved) };
        this.db.prepare(`INSERT INTO external_operations(
          logical_key,task_id,repository_id,target_resource,operation_type,logical_action_id,
          request_hash,state,attempt,fence,candidate_sha,base_sha,created_at,updated_at
        ) VALUES(?,?,?,?,?,?,?,'prepared',?,?,?,?,?,?)`).run(normalized.logicalKey,normalized.taskId,
          normalized.repositoryId,normalized.targetResource,normalized.operationType,normalized.logicalActionId,
          hash,task.attempts,lease.fence,candidateSha,baseSha,now,now);
        row=this.db.prepare('SELECT * FROM external_operations WHERE logical_key=?').get(normalized.logicalKey) as ExternalOperationRow;
        this.operationEvent(row,'prepared',now);
        return { decision:'dispatch', operation:operationView(row) };
      }
      if (row.request_hash!==hash) throw Error('logical operation reused with different request hash');
      if (row.task_id!==lease.taskId) throw Error('logical operation belongs to a different task');
      if (row.state==='succeeded') return { decision:'complete', operation:operationView(row) };
      if (row.state==='failed_terminal' || row.state==='superseded') return { decision:'terminal', operation:operationView(row) };
      if (row.state==='retry_ready') {
        const unresolved=this.db.prepare(`SELECT * FROM external_operations
          WHERE repository_id=? AND target_resource=? AND operation_type=? AND logical_key<>?
            AND state IN ('prepared','in_flight','unknown_reconcile')
          ORDER BY created_at,logical_key LIMIT 1`).get(
            normalized.repositoryId,normalized.targetResource,normalized.operationType,normalized.logicalKey) as ExternalOperationRow|undefined;
        if (unresolved) return { decision:'reconcile', operation:operationView(unresolved) };
        this.db.prepare(`UPDATE external_operations SET state='prepared',attempt=?,fence=?,candidate_sha=?,base_sha=?,
          remote_reference=NULL,error_class=NULL,updated_at=? WHERE logical_key=? AND state='retry_ready'`)
          .run(task.attempts,lease.fence,candidateSha,baseSha,now,normalized.logicalKey);
        row=this.db.prepare('SELECT * FROM external_operations WHERE logical_key=?').get(normalized.logicalKey) as ExternalOperationRow;
        this.operationEvent(row,'retry_prepared',now);
        return { decision:'dispatch', operation:operationView(row) };
      }
      return { decision:'reconcile', operation:operationView(row) };
    });
  }

  /** Commit the intent before making the network call. False means another call already advanced it. */
  markExternalOperationInFlight(lease: Lease, identity: ExternalOperationIdentity): boolean {
    const normalized=operationIdentity(lease.taskId,identity);
    return this.tx(()=>{
      const now=this.clock(), task=this.owned(lease,now);
      const row=this.db.prepare('SELECT * FROM external_operations WHERE logical_key=?').get(normalized.logicalKey) as ExternalOperationRow|undefined;
      if (!row || row.task_id!==lease.taskId || row.attempt!==task.attempts || row.fence!==lease.fence)
        throw Error('stale operation authorization');
      if (row.state==='in_flight') return false;
      if (row.state!=='prepared') throw Error('operation is not prepared for dispatch');
      const unresolved=this.db.prepare(`SELECT logical_key FROM external_operations
        WHERE repository_id=? AND target_resource=? AND operation_type=? AND logical_key<>?
          AND state IN ('prepared','in_flight','unknown_reconcile') LIMIT 1`).get(
            normalized.repositoryId,normalized.targetResource,normalized.operationType,normalized.logicalKey);
      if (unresolved) throw Error('another logical operation for this target must be reconciled first');
      this.db.prepare("UPDATE external_operations SET state='in_flight',updated_at=? WHERE logical_key=? AND state='prepared'")
        .run(now,normalized.logicalKey);
      const updated=this.db.prepare('SELECT * FROM external_operations WHERE logical_key=?').get(normalized.logicalKey) as ExternalOperationRow;
      this.operationEvent(updated,'dispatch_committed',now);
      return true;
    });
  }

  /** Record a sanitized transport failure while the authorizing lease is still current. */
  markExternalOperationUnknown(lease: Lease, identity: ExternalOperationIdentity, errorClass: string): ExternalOperation {
    const normalized=operationIdentity(lease.taskId,identity), safeError=operationErrorClass(errorClass);
    return this.tx(()=>{
      const now=this.clock(), task=this.owned(lease,now);
      const row=this.db.prepare('SELECT * FROM external_operations WHERE logical_key=?').get(normalized.logicalKey) as ExternalOperationRow|undefined;
      if (!row || row.task_id!==lease.taskId || row.attempt!==task.attempts || row.fence!==lease.fence || row.state!=='in_flight')
        throw Error('stale operation authorization');
      this.db.prepare("UPDATE external_operations SET state='unknown_reconcile',error_class=?,updated_at=? WHERE logical_key=?")
        .run(safeError,now,normalized.logicalKey);
      const updated=this.db.prepare('SELECT * FROM external_operations WHERE logical_key=?').get(normalized.logicalKey) as ExternalOperationRow;
      this.operationEvent(updated,'dispatch_ambiguous',now);
      return operationView(updated);
    });
  }

  /**
   * Resolve a durable ambiguous operation. This method is a trusted-controller primitive, not a
   * worker API. A `request_absent_terminal` resolution means the source proves the old request
   * cannot later complete, not merely that an immediate lookup returned no match.
   */
  resolveExternalOperation(taskId: string, identity: ExternalOperationIdentity,
    resolution: OperationResolution): ExternalOperation {
    if (!resolution || !['effect_found','request_absent_terminal','still_unknown','terminal_failure','superseded'].includes(resolution.kind))
      throw Error('invalid operation resolution');
    const normalized=operationIdentity(taskId,identity);
    const verifierId=key(resolution.verifierId), sourceSystem=operationField(resolution.sourceSystem),
      evidenceRef=operationField(resolution.evidenceRef);
    const remoteReference=resolution.kind==='effect_found' ? operationField(resolution.remoteReference) : null;
    const errorClass=resolution.kind==='terminal_failure' ? operationErrorClass(resolution.errorClass) : null;
    return this.tx(()=>{
      const now=this.clock();
      const row=this.db.prepare('SELECT * FROM external_operations WHERE logical_key=?').get(normalized.logicalKey) as ExternalOperationRow|undefined;
      if (!row) throw Error('unknown logical operation');
      if (row.task_id!==taskId) throw Error('logical operation belongs to a different task');
      if (row.state==='succeeded' && resolution.kind==='effect_found') return operationView(row);
      const canResolvePrepared=row.state==='prepared' && resolution.kind==='request_absent_terminal';
      const canSupersede=row.state==='retry_ready' && resolution.kind==='superseded';
      if (row.state!=='in_flight' && row.state!=='unknown_reconcile' &&
          !canResolvePrepared && !canSupersede)
        throw Error('operation is not awaiting reconciliation');
      const state: ExternalOperationState = resolution.kind==='effect_found' ? 'succeeded' :
        resolution.kind==='request_absent_terminal' ? 'retry_ready' :
        resolution.kind==='still_unknown' ? 'unknown_reconcile' :
        resolution.kind==='superseded' ? 'superseded' : 'failed_terminal';
      this.db.prepare('UPDATE external_operations SET state=?,remote_reference=?,error_class=?,updated_at=? WHERE logical_key=?')
        .run(state,remoteReference,errorClass,now,normalized.logicalKey);
      const updated=this.db.prepare('SELECT * FROM external_operations WHERE logical_key=?').get(normalized.logicalKey) as ExternalOperationRow;
      this.operationEvent(updated,`reconciled_${resolution.kind}`,now,{verifierId,sourceSystem,evidenceRef});
      return operationView(updated);
    });
  }

  externalOperation(taskId: string, identity: ExternalOperationIdentity): ExternalOperation | null {
    const normalized=operationIdentity(taskId,identity);
    const row=this.db.prepare('SELECT * FROM external_operations WHERE logical_key=?').get(normalized.logicalKey) as ExternalOperationRow|undefined;
    return row ? operationView(row) : null;
  }

  externalOperationDispatchedAt(taskId: string, identity: ExternalOperationIdentity): number | null {
    const normalized=operationIdentity(taskId,identity);
    return (this.db.prepare("SELECT MAX(at) AS at FROM external_operation_events WHERE logical_key=? AND event='dispatch_committed'")
      .get(normalized.logicalKey) as {at:number|null}).at;
  }

  externalOperationEvents(taskId: string, identity: ExternalOperationIdentity) {
    const normalized=operationIdentity(taskId,identity);
    return this.db.prepare(`SELECT seq,event,attempt,fence,at,verifier_id,source_system,evidence_ref
      FROM external_operation_events WHERE logical_key=? ORDER BY seq`).all(normalized.logicalKey);
  }

  /** Atomic insertion of a fixed DAG. Dependencies may only refer to this submission.
   * A plan must be approved and compiled into a graph externally; arbitrary agent-created graphs are not trusted.
   */
  submitGraph(nodes: NodeSpec[], idempotencyKey?: string) {
    if (!Array.isArray(nodes) || nodes.length === 0 || nodes.length > 1000) throw Error('invalid graph size');
    const map = new Map<string, NodeSpec>();
    for (const n of nodes) {
      key(n.id);
      if (!stages.includes(n.stage) || map.has(n.id)) throw Error('invalid stage or duplicate task');
      const max = n.maxAttempts ?? 2;
      if (!Number.isSafeInteger(max) || max < 1 || max > 10) throw Error('invalid attempt limit');
      if (n.dependencies !== undefined && !Array.isArray(n.dependencies)) throw Error('invalid dependencies');
      map.set(n.id,n);
    }
    const visiting = new Set<string>(), visited = new Set<string>();
    const visit = (id: string) => {
      if (visiting.has(id)) throw Error('dependency cycle');
      if (visited.has(id)) return;
      const n = map.get(id);
      if (!n) throw Error('unknown dependency');
      visiting.add(id);
      const deps = n.dependencies ?? [];
      if (new Set(deps).size !== deps.length) throw Error('duplicate dependency');
      for (const d of deps) visit(d);
      visiting.delete(id); visited.add(id);
    };
    for (const id of map.keys()) visit(id);
    const normalized = nodes.map(n => ({ id:n.id, stage:n.stage,
      dependencies:[...(n.dependencies ?? [])].sort(), maxAttempts:n.maxAttempts ?? 2 }));
    const requestHash = createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
    const submissionKey = idempotencyKey === undefined ? undefined : key(idempotencyKey);
    this.tx(() => {
      if (submissionKey) {
        const previous = this.db.prepare('SELECT request_hash FROM submissions WHERE idempotency_key=?').get(submissionKey) as {request_hash:string} | undefined;
        if (previous) {
          if (previous.request_hash !== requestHash) throw Error('idempotency key reused with different graph');
          return;
        }
        this.db.prepare('INSERT INTO submissions(idempotency_key,request_hash) VALUES(?,?)').run(submissionKey,requestHash);
      }
      const insert = this.db.prepare('INSERT INTO tasks(id,stage,max_attempts) VALUES(?,?,?)');
      const dep = this.db.prepare('INSERT INTO deps(task_id,depends_on) VALUES(?,?)');
      const now = this.clock();
      for (const n of nodes) { insert.run(n.id,n.stage,n.maxAttempts ?? 2); this.event(n.id,'queued',0,now); }
      for (const n of nodes) for (const d of n.dependencies ?? []) dep.run(n.id,d);
    });
  }

  /** Cancels controller work and invalidates its lease. A future worker broker must also
   * signal the Pi process and reject brokered side effects before reporting cancellation settled.
   */
  cancel(taskId: string): Status {
    key(taskId);
    return this.tx(() => {
      const row = this.db.prepare('SELECT status,fence FROM tasks WHERE id=?').get(taskId) as {status:Status;fence:number} | undefined;
      if (!row) throw Error('unknown task');
      if (row.status === 'done' || row.status === 'failed' || row.status === 'blocked' || row.status === 'cancelled') return row.status;
      this.db.prepare("UPDATE tasks SET status='cancelled',worker_id=NULL,lease_token=NULL,lease_until=NULL WHERE id=?").run(taskId);
      this.event(taskId,'cancelled',row.fence,this.clock());
      this.reconcileLocked(this.clock());
      return 'cancelled';
    });
  }

  private reconcileLocked(now: number) {
    const expired = this.db.prepare("SELECT * FROM tasks WHERE status='leased' AND lease_until<=?").all(now) as Row[];
    const update = this.db.prepare("UPDATE tasks SET status=?,worker_id=NULL,lease_token=NULL,lease_until=NULL WHERE id=?");
    for (const row of expired) {
      const status = row.attempts < row.max_attempts ? 'queued' : 'failed';
      update.run(status,row.id); this.event(row.id,status === 'queued' ? 'lease_expired_retry' : 'lease_expired_failed',row.fence,now);
    }
    // Propagate terminal upstream failures to a fixed point; no descendants may be scheduled.
    while (true) {
      const blocked = this.db.prepare(`SELECT DISTINCT t.id,t.fence FROM tasks t JOIN deps d ON d.task_id=t.id
        JOIN tasks parent ON parent.id=d.depends_on WHERE t.status='queued' AND parent.status IN ('failed','blocked','cancelled')`).all() as {id:string;fence:number}[];
      if (!blocked.length) break;
      for (const row of blocked) { update.run('blocked',row.id); this.event(row.id,'dependency_blocked',row.fence,now); }
    }
  }

  reconcile() { this.tx(() => this.reconcileLocked(this.clock())); }

  /** The future authenticated worker broker assigns stage capabilities; callers are trusted in this spike. */
  claim(credential: WorkerCredential, stage: Stage, ttlMs: number): Lease | null {
    duration(ttlMs);
    if (!stages.includes(stage)) throw Error('invalid stage');
    return this.tx(() => {
      const workerId=this.authorizeWorker(credential,stage);
      const now = this.clock(); this.reconcileLocked(now);
      const row = this.db.prepare(`SELECT t.* FROM tasks t WHERE t.status='queued' AND t.stage=?
        AND t.attempts<t.max_attempts AND NOT EXISTS (SELECT 1 FROM deps d JOIN tasks p ON p.id=d.depends_on
          WHERE d.task_id=t.id AND p.status<>'done')
        ORDER BY t.rowid LIMIT 1`).get(stage) as Row | undefined;
      if (!row) return null;
      const token = randomUUID(), fence = row.fence + 1, until = now + ttlMs;
      this.db.prepare("UPDATE tasks SET status='leased',attempts=attempts+1,fence=?,worker_id=?,lease_token=?,lease_until=? WHERE id=?")
        .run(fence,workerId,token,until,row.id);
      this.event(row.id,'claimed',fence,now);
      return { taskId:row.id,workerId,stage:row.stage,fence,token,until };
    });
  }

  private owned(lease: Lease, now: number): Row {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id=?').get(lease.taskId) as Row | undefined;
    if (!row || row.status !== 'leased' || row.stage !== lease.stage || row.fence !== lease.fence ||
        row.worker_id !== lease.workerId || row.lease_token !== lease.token || row.lease_until === null || row.lease_until <= now)
      throw Error('stale or invalid lease');
    return row;
  }

  /** Read-only authority check for the proxy, budget ledger and evidence store. */
  isLeaseCurrent(taskId: string, fence: number, attempt?: number): boolean {
    const row = this.db.prepare("SELECT attempts FROM tasks WHERE id=? AND fence=? AND status='leased' AND lease_until>?")
      .get(taskId,fence,this.clock()) as {attempts:number} | undefined;
    return row !== undefined && (attempt === undefined || row.attempts === attempt);
  }

  heartbeat(lease: Lease, ttlMs: number): Lease {
    duration(ttlMs);
    return this.tx(() => {
      const now = this.clock(); const row = this.owned(lease,now);
      // Never shorten a still-valid lease when a heartbeat arrives early.
      const until = Math.max(row.lease_until!, now + ttlMs);
      this.db.prepare('UPDATE tasks SET lease_until=? WHERE id=?').run(until,row.id);
      this.event(row.id,'heartbeat',row.fence,now);
      return {...lease,until};
    });
  }

  /** Only a trusted verifier/worker broker may call this in a future deployment. There is no network API. */
  finish(lease: Lease, outcome: Outcome): Status {
    if (outcome.kind === 'success') key(outcome.evidenceRef);
    else if (outcome.kind !== 'failure' || typeof outcome.retryable !== 'boolean') throw Error('invalid outcome');
    return this.tx(() => {
      const now = this.clock(); const row = this.owned(lease,now);
      if (outcome.kind==='success') {
        const unresolved=this.db.prepare(`SELECT 1 AS found FROM external_operations WHERE task_id=?
          AND state IN ('prepared','in_flight','unknown_reconcile','retry_ready') LIMIT 1`)
          .get(row.id);
        if (unresolved) throw Error('task has an external operation that is not confirmed successful');
      }
      const status: Status = outcome.kind === 'success' ? 'done' :
        outcome.retryable && row.attempts < row.max_attempts ? 'queued' : 'failed';
      this.db.prepare(`UPDATE tasks SET status=?,worker_id=NULL,lease_token=NULL,lease_until=NULL,
        evidence_ref=?,completed_by=? WHERE id=?`).run(status,
          outcome.kind === 'success' ? outcome.evidenceRef : null,
          outcome.kind === 'success' ? lease.workerId : null,row.id);
      this.event(row.id,status === 'queued' ? 'retry_queued' : status,row.fence,now);
      this.reconcileLocked(now);
      return status;
    });
  }

  list(): TaskView[] {
    return this.db.prepare(`SELECT id,stage,status,attempts,max_attempts,fence,worker_id,lease_until,
      evidence_ref,completed_by FROM tasks ORDER BY rowid`).all() as TaskView[];
  }
  events() { return this.db.prepare('SELECT seq,at,task_id,event,fence FROM events ORDER BY seq').all(); }
}
