import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlPlane, type Lease, type Outcome } from '../src/control-plane.ts';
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

test('a worker that lost its lease is stopped without cancelling the successor attempt',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'hc-broker-fence-')); t.after(()=>rmSync(dir,{recursive:true,force:true}));
  let now=1000; const control=new ControlPlane(join(dir,'control.sqlite'),()=>now); t.after(()=>control.close());
  const journal=new BrokerJournal(join(dir,'broker.sqlite')); t.after(()=>journal.close());
  const first=control.registerWorker('worker-a',['implement']); const second=control.registerWorker('worker-b',['implement']);
  control.submitGraph([{id:'task-1',stage:'implement',maxAttempts:2}]);
  const stale=control.claim(first,'implement',1000)!; const process=new FakeProcess();
  const broker=new PiWorkerBroker(control,journal,join(dir,'workspaces'),async()=>process.managed(),async()=>({outcome:success,trusted:true}),1000,100);
  const running=broker.run(stale,1,'synthetic'); const failed=assert.rejects(running);
  await new Promise(resolve=>setImmediate(resolve));
  now+=5000; const successor=control.claim(second,'implement',60_000)!; assert.equal(successor.fence,2);
  await failed;
  assert.equal(control.list()[0]?.status,'leased'); assert.equal(control.list()[0]?.fence,2);
  assert.equal(journal.list()[0]?.state,'terminated');
});

test('cancellation terminates a worker that never answers abort',async t=>{
  const f=fixture(t); const process=new FakeProcess(); process.client.command=()=>new Promise(()=>{});
  const broker=new PiWorkerBroker(f.control,f.journal,join(f.dir,'workspaces'),async()=>process.managed(),async()=>({outcome:success,trusted:true}),5000,1000);
  const failed=assert.rejects(broker.run(lease,1,'synthetic')); await new Promise(resolve=>setImmediate(resolve));
  const result=await Promise.race([broker.cancelLease(lease),new Promise(resolve=>setTimeout(()=>resolve('hung'),4000).unref())]);
  assert.deepEqual(result,{controllerCancelled:true,processTerminated:true,externalOperationsCancelled:false}); await failed;
});

test('a failed prompt keeps blocking successors until the process has really exited',async t=>{
  const f=fixture(t); const process=new FakeProcess(); process.client.close=async()=>({exited:false,signal:null});
  const signals:string[]=[]; const managed={...process.managed(),terminate:(signal:NodeJS.Signals)=>{signals.push(signal); if(signal==='SIGKILL') process.exit();}};
  const broker=new PiWorkerBroker(f.control,f.journal,join(f.dir,'workspaces'),async()=>managed,async()=>({outcome:success,trusted:true}),5000,1000);
  const failed=assert.rejects(broker.run(lease,1,'synthetic'),/provider failed/); await new Promise(resolve=>setImmediate(resolve));
  process.prompt.reject(new Error('provider failed')); await new Promise(resolve=>setTimeout(resolve,50));
  assert.throws(()=>f.journal.begin({...lease,fence:2},2,join(f.dir,'next')),/termination is unconfirmed/);
  await failed; assert.deepEqual(signals,['SIGTERM','SIGKILL']); assert.equal(f.journal.list()[0]?.state,'terminated');
});

test('a resource-limit stop is reported as the reason and never finishes the task',async t=>{
  const f=fixture(t); const process=new FakeProcess();
  const broker=new PiWorkerBroker(f.control,f.journal,join(f.dir,'workspaces'),async()=>({...process.managed(),stopReason:()=>'worker stopped: more than 40 processes'}),async()=>({outcome:success,trusted:true}),5000,1000);
  const running=broker.run(lease,1,'synthetic task'); await new Promise(resolve=>setImmediate(resolve));
  process.prompt.reject(new Error('process closed')); process.exit();
  await assert.rejects(running,/more than 40 processes/); assert.equal(f.calls.finished,0);
});

test('a worker that never settles is stopped at its runtime limit',async t=>{
  const f=fixture(t); const process=new FakeProcess(); process.client.close=async()=>{process.exit();return {exited:true,signal:null};};
  const broker=new PiWorkerBroker(f.control,f.journal,join(f.dir,'workspaces'),async()=>process.managed(),async()=>({outcome:success,trusted:true}),5000,1000,200);
  const outcome=await Promise.race([broker.run(lease,1,'synthetic').then(()=>'finished',(error:Error)=>error.message),new Promise(resolve=>setTimeout(()=>resolve('hung'),3000).unref())]);
  assert.match(String(outcome),/runtime limit/); assert.equal(f.journal.list()[0]?.state,'terminated');
});
