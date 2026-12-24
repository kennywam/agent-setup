import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Lease, Outcome } from './control-plane.ts';
import { PiRpcClient } from './pi-rpc.ts';

export type ProcessExit = { code: number | null; signal: NodeJS.Signals | null };
export type PiRpcSession = Pick<PiRpcClient, 'command'|'promptAndWait'|'close'>;
export type ManagedPiProcess = {
  client: PiRpcSession;
  pid: number;
  waitForExit: () => Promise<ProcessExit>;
  terminate: (signal: NodeJS.Signals) => void;
  /** Set when a resource limit stopped the process. */
  stopReason?: () => string | null;
};
export type BrokerControl = {
  heartbeat(lease: Lease, ttlMs: number): Lease;
  finish(lease: Lease, outcome: Outcome): unknown;
  cancel(taskId: string): unknown;
};
export type VerifiedWorkerResult = { outcome: Outcome; trusted: boolean };
export type WorkerVerifier = (lease: Lease, workspace: string) => Promise<VerifiedWorkerResult>;
export type ProcessLauncher = (input: { cwd: string; sessionDir: string; lease: Lease }) => Promise<ManagedPiProcess>;
export type SessionState = 'starting'|'running'|'settled'|'cancel_requested'|'termination_unconfirmed'|'terminated'|'failed';
export type TerminationEvidence = { verifierId:string; evidenceRef:string };
export type SessionRecord = { taskId:string; fence:number; attempt:number; workspace:string; pid:number|null; state:SessionState; updatedAt:number; terminationVerifier:string|null; terminationEvidence:string|null };

/** Durable local journal. Any unresolved prior process blocks a successor attempt for that task. */
export class BrokerJournal {
  private readonly db: DatabaseSync;
  private closed = false;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS worker_sessions (
        task_id TEXT NOT NULL, fence INTEGER NOT NULL, attempt INTEGER NOT NULL,
        workspace TEXT NOT NULL UNIQUE, pid INTEGER, state TEXT NOT NULL CHECK(state IN
        ('starting','running','settled','cancel_requested','termination_unconfirmed','terminated','failed')),
        updated_at INTEGER NOT NULL, termination_verifier TEXT, termination_evidence TEXT, PRIMARY KEY(task_id,fence)
      );
      CREATE INDEX IF NOT EXISTS worker_sessions_task_state ON worker_sessions(task_id,state);`);
    this.db.prepare("UPDATE worker_sessions SET state='termination_unconfirmed',updated_at=? WHERE state IN ('starting','running','settled','cancel_requested')").run(Date.now());
  }
  close() { if (this.closed) return; this.db.close(); this.closed = true; }
  begin(lease: Lease, attempt: number, workspace: string) {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const unresolved = this.db.prepare("SELECT 1 AS found FROM worker_sessions WHERE task_id=? AND state NOT IN ('terminated','failed') LIMIT 1").get(lease.taskId);
      if (unresolved) throw new Error('prior worker termination is unconfirmed');
      this.db.prepare('INSERT INTO worker_sessions(task_id,fence,attempt,workspace,pid,state,updated_at) VALUES(?,?,?,?,NULL,?,?)')
        .run(lease.taskId, lease.fence, attempt, workspace, 'starting', Date.now());
      this.db.exec('COMMIT;');
    } catch (error) { this.db.exec('ROLLBACK;'); throw error; }
  }
  update(lease: Lease, state: SessionState, pid?: number) {
    const result = this.db.prepare('UPDATE worker_sessions SET state=?,pid=COALESCE(?,pid),updated_at=? WHERE task_id=? AND fence=?')
      .run(state, pid ?? null, Date.now(), lease.taskId, lease.fence);
    if (Number(result.changes) !== 1) throw new Error('worker session journal fence mismatch');
  }
  list(): SessionRecord[] {
    const rows = this.db.prepare('SELECT task_id,fence,attempt,workspace,pid,state,updated_at,termination_verifier,termination_evidence FROM worker_sessions ORDER BY task_id,fence').all() as
      {task_id:string;fence:number;attempt:number;workspace:string;pid:number|null;state:SessionState;updated_at:number;termination_verifier:string|null;termination_evidence:string|null}[];
    return rows.map(row=>({taskId:row.task_id,fence:row.fence,attempt:row.attempt,workspace:row.workspace,pid:row.pid,state:row.state,updatedAt:row.updated_at,terminationVerifier:row.termination_verifier,terminationEvidence:row.termination_evidence}));
  }
  confirmTerminated(taskId: string, fence: number, evidence: TerminationEvidence | null) {
    if (!evidence || !/^[A-Za-z0-9_.:@+-]{1,128}$/.test(evidence.verifierId) || !/^[A-Za-z0-9_.:@+-]{1,512}$/.test(evidence.evidenceRef))
      throw new Error('trusted termination evidence is required');
    const result=this.db.prepare("UPDATE worker_sessions SET state='terminated',termination_verifier=?,termination_evidence=?,updated_at=? WHERE task_id=? AND fence=? AND state='termination_unconfirmed'")
      .run(evidence.verifierId,evidence.evidenceRef,Date.now(),taskId,fence);
    if (Number(result.changes)!==1) throw new Error('no orphaned worker session matches this fence');
  }
}

type ActiveWorker = {lease:Lease;process:ManagedPiProcess;workspace:string;timer:NodeJS.Timeout;stopping?:Promise<boolean>};

function within<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer!: NodeJS.Timeout;
  return Promise.race([work,new Promise<T>(resolve=>{timer=setTimeout(()=>resolve(fallback),ms);})]).finally(()=>clearTimeout(timer));
}

/** Broker process lifecycle. Workspace separation is defense-in-depth and is not an OS sandbox. */
export class PiWorkerBroker {
  private readonly active = new Map<string,ActiveWorker>();
  private readonly root: string;
  private readonly control: BrokerControl;
  private readonly journal: BrokerJournal;
  private readonly launch: ProcessLauncher;
  private readonly verify: WorkerVerifier;
  private readonly leaseTtlMs: number;
  private readonly heartbeatEveryMs: number;
  private readonly maxRuntimeMs: number;
  constructor(control: BrokerControl, journal: BrokerJournal, workspaceRoot: string,
    launch: ProcessLauncher, verify: WorkerVerifier, leaseTtlMs = 30_000, heartbeatEveryMs = 10_000, maxRuntimeMs = 3_600_000) {
    if (leaseTtlMs < 1000 || heartbeatEveryMs < 100 || heartbeatEveryMs >= leaseTtlMs) throw new Error('invalid broker heartbeat bounds');
    if (!Number.isSafeInteger(maxRuntimeMs) || maxRuntimeMs < 1 || maxRuntimeMs > 86_400_000) throw new Error('invalid worker runtime limit');
    this.maxRuntimeMs=maxRuntimeMs;
    this.control=control; this.journal=journal; this.launch=launch; this.verify=verify;
    this.leaseTtlMs=leaseTtlMs; this.heartbeatEveryMs=heartbeatEveryMs;
    this.root=resolve(workspaceRoot);
  }
  private id(lease:Lease) { return `${lease.taskId}:${lease.fence}`; }
  async run(lease: Lease, attempt: number, prompt: string): Promise<VerifiedWorkerResult> {
    if (!Number.isSafeInteger(attempt) || attempt < 1 || attempt > 10) throw new Error('invalid worker attempt');
    lease=this.control.heartbeat(lease,this.leaseTtlMs);
    const id=this.id(lease);
    if (this.active.has(id)) throw new Error('worker session already active for lease');
    const taskDirectory=createHash('sha256').update(lease.taskId).digest('hex');
    const attemptPath=join(this.root,taskDirectory,`attempt-${attempt}-fence-${lease.fence}`);
    const sessionDir=join(attemptPath,'pi-session');
    mkdirSync(sessionDir,{recursive:true,mode:0o700});
    this.journal.begin(lease,attempt,attemptPath);
    let process:ManagedPiProcess;
    try { process=await this.launch({cwd:attemptPath,sessionDir,lease}); }
    catch(error) { this.journal.update(lease,'failed'); throw error; }
    this.journal.update(lease,'running',process.pid);
    const active:ActiveWorker={lease,process,workspace:attemptPath,timer:setInterval(()=>{
      try { active.lease=this.control.heartbeat(active.lease,this.leaseTtlMs); }
      // Stop only this process: the task may already belong to a successor attempt.
      catch { clearInterval(active.timer); this.abortAndStop(active).catch(()=>{}); }
    },this.heartbeatEveryMs)};
    this.active.set(id,active);
    let deadline!:NodeJS.Timeout;
    try {
      const response=await Promise.race([process.client.promptAndWait(prompt),new Promise<never>((_,reject)=>{
        deadline=setTimeout(()=>reject(new Error('worker exceeded its runtime limit')),this.maxRuntimeMs);
      })]);
      if (response.command!=='prompt') throw new Error('Pi did not acknowledge prompt command');
      this.journal.update(lease,'settled');
      const terminated=await this.stopProcess(active);
      if (!terminated) throw new Error('Pi process termination is unconfirmed');
      const verified=await this.verify(active.lease,attemptPath);
      if (!verified.trusted) throw new Error('worker result lacks trusted verification');
      this.control.finish(active.lease,verified.outcome);
      return verified;
    } catch (error) {
      const reason=process.stopReason?.();
      throw reason ? new Error(reason,{cause:error}) : error;
    } finally {
      clearTimeout(deadline); clearInterval(active.timer);
      // The journal keeps blocking successors until this confirms that the process is gone.
      try { await this.stopProcess(active); } finally { this.active.delete(id); }
    }
  }
  private stopProcess(active:ActiveWorker) { return active.stopping??=this.stopOnce(active); }
  private async stopOnce(active:ActiveWorker) {
    void active.process.client.close(1000).catch(() => {});
    const exit=active.process.waitForExit().then(()=>true);
    let exited=await within(exit,1200,false);
    for (const signal of ['SIGTERM','SIGKILL'] as const) {
      if (exited) break;
      active.process.terminate(signal);
      exited=await within(exit,3000,false);
    }
    this.journal.update(active.lease,exited?'terminated':'termination_unconfirmed',active.process.pid);
    return exited;
  }
  private async abortAndStop(active:ActiveWorker) {
    if (!active.stopping) {
      this.journal.update(active.lease,'cancel_requested',active.process.pid);
      // Pi may be hung, so its answer is optional.
      await within(active.process.client.command('abort').then(()=>{},()=>{}),1000,undefined);
    }
    return this.stopProcess(active);
  }
  async cancelLease(lease: Lease): Promise<{controllerCancelled:boolean;processTerminated:boolean;externalOperationsCancelled:false}> {
    this.control.cancel(lease.taskId);
    const active=this.active.get(this.id(lease));
    if (!active) return {controllerCancelled:true,processTerminated:false,externalOperationsCancelled:false};
    const confirmed=await this.abortAndStop(active);
    return {controllerCancelled:true,processTerminated:confirmed,externalOperationsCancelled:false};
  }
  /** Stop every worker without cancelling its task: the lease expires and the task can be retried. */
  async shutdown() { await Promise.all([...this.active.values()].map(active=>this.abortAndStop(active))); }
  recoverOrphans(confirm: (session:SessionRecord)=>Promise<TerminationEvidence|null>) {
    return Promise.all(this.journal.list().filter(x=>x.state==='termination_unconfirmed').map(async session=>{
      const evidence=await confirm(session);
      const confirmed=evidence!==null;
      if (evidence) this.journal.confirmTerminated(session.taskId,session.fence,evidence);
      return {taskId:session.taskId,fence:session.fence,confirmed};
    }));
  }
}
