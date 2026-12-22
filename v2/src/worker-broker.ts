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

/** Broker process lifecycle. Workspace separation is defense-in-depth and is not an OS sandbox. */
export class PiWorkerBroker {
  private readonly active = new Map<string,{lease:Lease;process:ManagedPiProcess;workspace:string;timer:NodeJS.Timeout;settled:boolean}>();
  private readonly root: string;
  private readonly control: BrokerControl;
  private readonly journal: BrokerJournal;
  private readonly launch: ProcessLauncher;
  private readonly verify: WorkerVerifier;
  private readonly leaseTtlMs: number;
  private readonly heartbeatEveryMs: number;
  constructor(control: BrokerControl, journal: BrokerJournal, workspaceRoot: string,
    launch: ProcessLauncher, verify: WorkerVerifier, leaseTtlMs = 30_000, heartbeatEveryMs = 10_000) {
    if (leaseTtlMs < 1000 || heartbeatEveryMs < 100 || heartbeatEveryMs >= leaseTtlMs) throw new Error('invalid broker heartbeat bounds');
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
    const active={lease,process,workspace:attemptPath,settled:false,timer:setInterval(()=>{
      try { active.lease=this.control.heartbeat(active.lease,this.leaseTtlMs); }
      catch { void this.cancelLease(lease,'lease_revoked'); }
    },this.heartbeatEveryMs)};
    this.active.set(id,active);
    let stopped=false;
    try {
      const response=await process.client.promptAndWait(prompt);
      if (response.command!=='prompt') throw new Error('Pi did not acknowledge prompt command');
      active.settled=true; this.journal.update(lease,'settled');
      const terminated=await this.stopProcess(active); stopped=true;
      if (!terminated) throw new Error('Pi process termination is unconfirmed');
      const verified=await this.verify(active.lease,attemptPath);
      if (!verified.trusted) throw new Error('worker result lacks trusted verification');
      this.control.finish(active.lease,verified.outcome);
      return verified;
    } catch(error) {
      if (!active.settled) this.journal.update(lease,'failed');
      throw error;
    } finally {
      clearInterval(active.timer); this.active.delete(id);
      if (!stopped) await this.stopProcess(active);
    }
  }
  private async stopProcess(active:{lease:Lease;process:ManagedPiProcess;workspace:string;timer:NodeJS.Timeout;settled:boolean}) {
    void active.process.client.close(1000).catch(() => {});
    let exited=await Promise.race([active.process.waitForExit().then(()=>true),new Promise<boolean>(resolve=>setTimeout(()=>resolve(false),1200))]);
    if (!exited) active.process.terminate('SIGTERM');
    exited=await Promise.race([active.process.waitForExit().then(()=>true),new Promise<boolean>(resolve=>setTimeout(()=>resolve(false),3000))]);
    this.journal.update(active.lease,exited?'terminated':'termination_unconfirmed',active.process.pid);
    return exited;
  }
  async cancelLease(lease: Lease, reason = 'controller_cancelled'): Promise<{controllerCancelled:boolean;processTerminated:boolean;externalOperationsCancelled:false}> {
    this.control.cancel(lease.taskId);
    const active=this.active.get(this.id(lease));
    if (!active) return {controllerCancelled:true,processTerminated:false,externalOperationsCancelled:false};
    this.journal.update(lease,'cancel_requested',active.process.pid);
    try { await active.process.client.command('abort'); } catch { /* process exit may race with abort */ }
    const confirmed=await this.stopProcess(active);
    return {controllerCancelled:true,processTerminated:confirmed,externalOperationsCancelled:false};
  }
  recoverOrphans(confirm: (session:SessionRecord)=>Promise<TerminationEvidence|null>) {
    return Promise.all(this.journal.list().filter(x=>x.state==='termination_unconfirmed').map(async session=>{
      const evidence=await confirm(session);
      const confirmed=evidence!==null;
      if (evidence) this.journal.confirmTerminated(session.taskId,session.fence,evidence);
      return {taskId:session.taskId,fence:session.fence,confirmed};
    }));
  }
}
