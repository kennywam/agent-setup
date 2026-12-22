import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Lease, Outcome } from '../src/control-plane.ts';
import { BrokerJournal, PiWorkerBroker, type ManagedPiProcess, type PiRpcSession } from '../src/worker-broker.ts';

const lease: Lease = { taskId:'task-7', workerId:'worker-1', stage:'implement', fence:1, token:'opaque-token', until:Date.now()+30_000 };
const success: Outcome = { kind:'success', evidenceRef:'verifier:sha256:'+'a'.repeat(64) };
function deferred<T>() { let resolve!: (value:T)=>void; let reject!: (error:Error)=>void; const promise=new Promise<T>((yes,no)=>{resolve=yes;reject=no;}); return {promise,resolve,reject}; }
class FakeProcess {
  prompt = deferred<{command:string}>();
  exited = deferred<{code:number|null;signal:NodeJS.Signals|null}>();
  aborted = false; terminated = false; closed = false;
  client: PiRpcSession = {
    promptAndWait: () => this.prompt.promise,
    command: async () => { this.aborted=true; return {type:'response',success:true,command:'abort'}; },
    close: async () => { this.closed=true; this.prompt.reject(new Error('process closed')); this.exit(); return {exited:true,signal:null}; },
  } as never;
  managed():ManagedPiProcess { return {client:this.client,pid:12345,waitForExit:()=>this.exited.promise,terminate:()=>{this.terminated=true;this.exit();}}; }
  exit() { this.exited.resolve({code:0,signal:null}); }
}
function fixture(t:{after:(fn:()=>void)=>void}) {
  const dir=mkdtempSync(join(tmpdir(),'hc-broker-')); t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const journal=new BrokerJournal(join(dir,'broker.sqlite')); t.after(()=>journal.close());
  const calls={finished:0,cancelled:0,heartbeats:0};
  const control={heartbeat:(current:Lease)=>{calls.heartbeats++;return current;},finish:()=>{calls.finished++;},cancel:()=>{calls.cancelled++;}};
  return {dir,journal,calls,control};
}

test('attempts use separate workspaces and trusted verification is required before completion', async t=>{
  const f=fixture(t); const process=new FakeProcess(); let launchInput:{cwd:string;sessionDir:string}|undefined;
  const broker=new PiWorkerBroker(f.control,f.journal,join(f.dir,'workspaces'),async input=>{launchInput=input;return process.managed();},async()=>({outcome:success,trusted:true}),5000,1000);
  const running=broker.run(lease,1,'synthetic task'); await new Promise(resolve=>setImmediate(resolve));
  assert.ok(launchInput?.cwd.includes('attempt-1-fence-1')); assert.equal(launchInput?.sessionDir,join(launchInput!.cwd,'pi-session'));
  process.prompt.resolve({command:'prompt'});
  assert.deepEqual(await running,{outcome:success,trusted:true});
  assert.equal(f.calls.finished,1); assert.equal(f.journal.list()[0]?.state,'terminated');
  const next={...lease,fence:2,token:'second'}; const other=new FakeProcess();
  const secondBroker=new PiWorkerBroker(f.control,f.journal,join(f.dir,'workspaces'),async input=>{assert.notEqual(input.cwd,launchInput!.cwd); return other.managed();},async()=>({outcome:success,trusted:true}),5000,1000);
  const second=secondBroker.run(next,2,'synthetic task'); await new Promise(resolve=>setImmediate(resolve)); other.prompt.resolve({command:'prompt'}); await second;
});

test('worker assertion without verifier trust cannot finish task',async t=>{
  const f=fixture(t); const process=new FakeProcess();
  const broker=new PiWorkerBroker(f.control,f.journal,join(f.dir,'workspaces'),async()=>process.managed(),async()=>({outcome:success,trusted:false}),5000,1000);
  const running=broker.run(lease,1,'synthetic'); await new Promise(resolve=>setImmediate(resolve)); process.prompt.resolve({command:'prompt'});
  await assert.rejects(running,/trusted verification/); assert.equal(f.calls.finished,0); assert.equal(f.journal.list()[0]?.state,'terminated');
});

test('controller cancellation is distinct from process and external-operation cancellation',async t=>{
  const f=fixture(t); const process=new FakeProcess();
  const broker=new PiWorkerBroker(f.control,f.journal,join(f.dir,'workspaces'),async()=>process.managed(),async()=>({outcome:success,trusted:true}),5000,1000);
  const running=broker.run(lease,1,'synthetic'); await new Promise(resolve=>setImmediate(resolve));
  const result=await broker.cancelLease(lease);
  assert.deepEqual(result,{controllerCancelled:true,processTerminated:true,externalOperationsCancelled:false});
  await assert.rejects(running); assert.equal(f.calls.cancelled,1); assert.equal(process.aborted,true); assert.equal(f.journal.list()[0]?.state,'terminated');
});

test('restart fails closed until orphan termination is independently confirmed',t=>{
  const f=fixture(t); f.journal.begin(lease,1,join(f.dir,'old-workspace')); f.journal.update(lease,'running',12345); f.journal.close();
  const restarted=new BrokerJournal(join(f.dir,'broker.sqlite')); t.after(()=>restarted.close());
  assert.equal(restarted.list()[0]?.state,'termination_unconfirmed');
  assert.throws(()=>restarted.begin({...lease,fence:2},2,join(f.dir,'new-workspace')),/termination is unconfirmed/);
  assert.throws(()=>restarted.confirmTerminated(lease.taskId,lease.fence,null),/termination evidence is required/);
  restarted.confirmTerminated(lease.taskId,lease.fence,{verifierId:'supervisor',evidenceRef:'process-exit:12345'});
  assert.doesNotThrow(()=>restarted.begin({...lease,fence:2},2,join(f.dir,'new-workspace')));
});
