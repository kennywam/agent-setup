import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlPlane, type NodeSpec } from '../src/control-plane.ts';

function setup(t: { after: (fn: () => void) => void }) {
  let time = 1000;
  const db = new ControlPlane(':memory:',()=>time);
  t.after(()=>db.close());
  return { db, advance: (ms:number)=>{time+=ms;} };
}
const graph: NodeSpec[] = [
  {id:'plan',stage:'plan'}, {id:'impl',stage:'implement',dependencies:['plan']},
  {id:'tests',stage:'test',dependencies:['impl']}, {id:'review',stage:'review',dependencies:['impl']},
  {id:'ci',stage:'ci',dependencies:['tests','review']}, {id:'auth',stage:'authorize',dependencies:['ci']},
  {id:'merge',stage:'merge',dependencies:['auth']},
];
const ok = (evidenceRef:string) => ({kind:'success',evidenceRef} as const);

test('DAG with independent checks, join, and explicit authorization gate', t => {
  const {db}=setup(t); db.submitGraph(graph);
  assert.equal(db.claim('w','implement',100),null);
  assert.equal(db.claim('w','merge',100),null);
  db.finish(db.claim('planner','plan',100)!,ok('plan-doc'));
  db.finish(db.claim('w','implement',100)!,ok('commit-1'));
  const tests=db.claim('tester','test',100)!; const review=db.claim('reviewer','review',100)!;
  db.finish(review,ok('review-1'));
  assert.equal(db.claim('ci','ci',100),null);
  db.finish(tests,ok('test-1'));
  db.finish(db.claim('ci','ci',100)!,ok('checks-1'));
  assert.equal(db.claim('merger','merge',100),null);
  db.finish(db.claim('operator','authorize',100)!,ok('authorization-1'));
  db.finish(db.claim('merger','merge',100)!,ok('merge-1'));
  assert.ok(db.list().every(task=>task.status==='done'));
});
test('cycles, missing dependencies, duplicate IDs and invalid stages rejected with no writes',t=>{
  const {db}=setup(t);
  assert.throws(()=>db.submitGraph([{id:'a',stage:'plan',dependencies:['b']},{id:'b',stage:'plan',dependencies:['a']}]),/cycle/);
  assert.throws(()=>db.submitGraph([{id:'a',stage:'plan',dependencies:['missing']}]),/unknown/);
  assert.throws(()=>db.submitGraph([{id:'a',stage:'plan'},{id:'a',stage:'test'}]),/duplicate/);
  assert.throws(()=>db.submitGraph([{id:'a',stage:'bogus' as never}]),/stage/);
  assert.equal(db.list().length,0); assert.equal(db.events().length,0);
});
test('duplicate persisted ID aborts whole new graph',t=>{
  const {db}=setup(t); db.submitGraph([{id:'existing',stage:'plan'}]);
  assert.throws(()=>db.submitGraph([{id:'new',stage:'plan'},{id:'existing',stage:'review'}]));
  assert.deepEqual(db.list().map(t=>t.id),['existing']); assert.equal(db.events().length,1);
});
test('expired lease is recovered with higher fence and stale completion rejected',t=>{
  const {db,advance}=setup(t); db.submitGraph([{id:'a',stage:'implement'}]);
  const old=db.claim('worker1','implement',100)!; assert.equal(db.claim('worker2','implement',100),null);
  advance(100); const next=db.claim('worker2','implement',100)!;
  assert.ok(next.fence>old.fence); assert.notEqual(next.token,old.token);
  assert.throws(()=>db.finish(old,ok('old')),/stale/);
  assert.throws(()=>db.heartbeat(old,100),/stale/);
  assert.equal(db.finish(next,ok('current')),'done');
});
test('heartbeat extends lease and invalid lease token is rejected',t=>{
  const {db,advance}=setup(t); db.submitGraph([{id:'a',stage:'review'}]);
  const lease=db.claim('worker','review',100)!; advance(50); db.heartbeat(lease,100);
  assert.throws(()=>db.finish({...lease,token:'wrong'},ok('proof')),/stale/);
  advance(51); assert.equal(db.claim('other','review',100),null);
  assert.equal(db.finish(lease,ok('proof')),'done');
});
test('failure retries boundedly and blocks all descendants',t=>{
  const {db}=setup(t); db.submitGraph(graph);
  for (let i=0;i<2;i++) assert.equal(db.finish(db.claim('w','plan',100)!,{kind:'failure',retryable:true}),i===0?'queued':'failed');
  assert.equal(db.claim('w','plan',100),null);
  assert.deepEqual(db.list().map(x=>x.status),['failed','blocked','blocked','blocked','blocked','blocked','blocked']);
});
test('lease exhaustion without worker response blocks descendants',t=>{
  const {db,advance}=setup(t); db.submitGraph([{id:'a',stage:'plan',maxAttempts:1},{id:'b',stage:'implement',dependencies:['a']}]);
  db.claim('worker','plan',100); advance(101); db.reconcile();
  assert.deepEqual(db.list().map(x=>x.status),['failed','blocked']);
});
test('completion requires nonempty evidence and cannot be replayed',t=>{
  const {db}=setup(t);db.submitGraph([{id:'a',stage:'plan'}]);
  const lease=db.claim('worker','plan',100)!;
  assert.throws(()=>db.finish(lease,ok('')),/identifier/);
  assert.equal(db.finish(lease,ok('evidence-1')),'done');
  assert.throws(()=>db.finish(lease,ok('evidence-2')),/stale/);
});
test('event log and task view do not expose lease token',t=>{
  const {db}=setup(t); db.submitGraph([{id:'a',stage:'plan'}]); const lease=db.claim('w','plan',100)!;
  assert.ok(!JSON.stringify(db.events()).includes(lease.token));
  assert.ok(!JSON.stringify(db.list()).includes(lease.token));
  assert.deepEqual(db.events().map(x=>x.event),['queued','claimed']);
});
test('two database connections cannot claim same task; restart recovers durable state',t=>{
  const dir=mkdtempSync(join(tmpdir(),'agent-setup-v2-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'state.sqlite'); let now=1000;
  const first=new ControlPlane(file,()=>now); first.submitGraph([{id:'a',stage:'plan'}]);
  const old=first.claim('a','plan',100)!;
  const second=new ControlPlane(file,()=>now); assert.equal(second.claim('b','plan',100),null); second.close(); first.close();
  now=1101; const restarted=new ControlPlane(file,()=>now);
  try {
    const next=restarted.claim('b','plan',100)!;
    assert.equal(next.fence,2); assert.throws(()=>restarted.finish(old,ok('old')),/stale/);
    restarted.finish(next,ok('new')); assert.equal(restarted.list()[0].status,'done');
    assert.deepEqual(restarted.events().map(x=>x.event),['queued','claimed','lease_expired_retry','claimed','done']);
  } finally { restarted.close(); }
});

test('terminal failure only blocks its dependency branch, other work continues',t=>{
  const {db}=setup(t); db.submitGraph([{id:'a',stage:'plan'},{id:'b',stage:'implement',dependencies:['a']},
    {id:'independent',stage:'plan'}]);
  db.finish(db.claim('planner','plan',100)!,{kind:'failure',retryable:false});
  assert.equal(db.claim('worker','implement',100),null);
  const remaining=db.claim('planner','plan',100)!;
  assert.equal(remaining.taskId,'independent'); db.finish(remaining,ok('independent-evidence'));
  assert.deepEqual(db.list().map(x=>x.status),['failed','blocked','done']);
});
test('expired completion is rejected even before a reconciliation pass',t=>{
  const {db,advance}=setup(t); db.submitGraph([{id:'a',stage:'plan'}]);
  const lease=db.claim('w','plan',100)!; advance(100);
  assert.throws(()=>db.finish(lease,ok('late')),/stale/);
  assert.throws(()=>db.heartbeat(lease,100),/stale/);
});

test('graph submission is idempotent and rejects key reuse with different input',t=>{
  const {db}=setup(t); const nodes=[{id:'a',stage:'plan' as const}];
  db.submitGraph(nodes,'submit-1'); db.submitGraph(nodes,'submit-1');
  assert.equal(db.list().length,1);
  assert.throws(()=>db.submitGraph([{id:'b',stage:'plan'}],'submit-1'),/idempotency key reused/);
  assert.deepEqual(db.list().map(row=>row.id),['a']);
});

test('cancellation invalidates an active lease and blocks dependent work',t=>{
  const {db}=setup(t);
  db.submitGraph([{id:'a',stage:'implement'},{id:'b',stage:'test',dependencies:['a']}]);
  const lease=db.claim('worker','implement',100)!;
  assert.equal(db.cancel('a'),'cancelled');
  assert.throws(()=>db.finish(lease,ok('late-result')),/stale/);
  assert.equal(db.claim('tester','test',100),null);
  assert.deepEqual(db.list().map(row=>row.status),['cancelled','blocked']);
});
