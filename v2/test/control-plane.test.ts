import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ControlPlane, type ExternalOperationIdentity, type Lease, type NodeSpec } from '../src/control-plane.ts';

const credentials = new WeakMap<ControlPlane, Map<string, ReturnType<ControlPlane['registerWorker']>>>();
function claimFor(db: ControlPlane, workerId: string, stage: 'plan'|'implement'|'test'|'review'|'ci'|'authorize'|'merge', ttl: number) {
  let registered=credentials.get(db);
  if (!registered) { registered=new Map(); credentials.set(db,registered); }
  let credential=registered.get(workerId);
  if (!credential) { credential=db.registerWorker(workerId,['plan','implement','test','review','ci','authorize','merge']); registered.set(workerId,credential); }
  return db.claim(credential,stage,ttl);
}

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
const externalEffect: ExternalOperationIdentity = {
  repositoryId:'kennywam/agent-setup', targetResource:'refs/heads/task-42',
  operationType:'git-push', logicalActionId:'publish-candidate-42',
};
const requestHash='a'.repeat(64);

test('DAG with independent checks, join, and explicit authorization gate', t => {
  const {db}=setup(t); db.submitGraph(graph);
  assert.equal(claimFor(db,'w','implement',100),null);
  assert.equal(claimFor(db,'w','merge',100),null);
  db.finish(claimFor(db,'planner','plan',100)!,ok('plan-doc'));
  db.finish(claimFor(db,'w','implement',100)!,ok('commit-1'));
  const tests=claimFor(db,'tester','test',100)!; const review=claimFor(db,'reviewer','review',100)!;
  db.finish(review,ok('review-1'));
  assert.equal(claimFor(db,'ci','ci',100),null);
  db.finish(tests,ok('test-1'));
  db.finish(claimFor(db,'ci','ci',100)!,ok('checks-1'));
  assert.equal(claimFor(db,'merger','merge',100),null);
  db.finish(claimFor(db,'operator','authorize',100)!,ok('authorization-1'));
  db.finish(claimFor(db,'merger','merge',100)!,ok('merge-1'));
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
  const old=claimFor(db,'worker1','implement',100)!; assert.equal(claimFor(db,'worker2','implement',100),null);
  advance(100); const next=claimFor(db,'worker2','implement',100)!;
  assert.ok(next.fence>old.fence); assert.notEqual(next.token,old.token);
  assert.throws(()=>db.finish(old,ok('old')),/stale/);
  assert.throws(()=>db.heartbeat(old,100),/stale/);
  assert.equal(db.finish(next,ok('current')),'done');
});
test('heartbeat extends lease and invalid lease token is rejected',t=>{
  const {db,advance}=setup(t); db.submitGraph([{id:'a',stage:'review'}]);
  const lease=claimFor(db,'worker','review',100)!; advance(50); db.heartbeat(lease,100);
  assert.throws(()=>db.finish({...lease,token:'wrong'},ok('proof')),/stale/);
  advance(51); assert.equal(claimFor(db,'other','review',100),null);
  assert.equal(db.finish(lease,ok('proof')),'done');
});
test('failure retries boundedly and blocks all descendants',t=>{
  const {db}=setup(t); db.submitGraph(graph);
  for (let i=0;i<2;i++) assert.equal(db.finish(claimFor(db,'w','plan',100)!,{kind:'failure',retryable:true}),i===0?'queued':'failed');
  assert.equal(claimFor(db,'w','plan',100),null);
  assert.deepEqual(db.list().map(x=>x.status),['failed','blocked','blocked','blocked','blocked','blocked','blocked']);
});
test('lease exhaustion without worker response blocks descendants',t=>{
  const {db,advance}=setup(t); db.submitGraph([{id:'a',stage:'plan',maxAttempts:1},{id:'b',stage:'implement',dependencies:['a']}]);
  claimFor(db,'worker','plan',100); advance(101); db.reconcile();
  assert.deepEqual(db.list().map(x=>x.status),['failed','blocked']);
});
test('completion requires nonempty evidence and cannot be replayed',t=>{
  const {db}=setup(t);db.submitGraph([{id:'a',stage:'plan'}]);
  const lease=claimFor(db,'worker','plan',100)!;
  assert.throws(()=>db.finish(lease,ok('')),/identifier/);
  assert.equal(db.finish(lease,ok('evidence-1')),'done');
  assert.throws(()=>db.finish(lease,ok('evidence-2')),/stale/);
});
test('event log and task view do not expose lease token',t=>{
  const {db}=setup(t); db.submitGraph([{id:'a',stage:'plan'}]); const lease=claimFor(db,'w','plan',100)!;
  assert.ok(!JSON.stringify(db.events()).includes(lease.token));
  assert.ok(!JSON.stringify(db.list()).includes(lease.token));
  assert.deepEqual(db.events().map(x=>x.event),['queued','claimed']);
});
test('two database connections cannot claim same task; restart recovers durable state',t=>{
  const dir=mkdtempSync(join(tmpdir(),'agent-setup-v2-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'state.sqlite'); let now=1000;
  const first=new ControlPlane(file,()=>now); first.submitGraph([{id:'a',stage:'plan'}]);
  const old=claimFor(first,'a','plan',100)!;
  const second=new ControlPlane(file,()=>now); assert.equal(claimFor(second,'b','plan',100),null); second.close(); first.close();
  now=1101; const restarted=new ControlPlane(file,()=>now);
  try {
    const next=claimFor(restarted,'b','plan',100)!;
    assert.equal(next.fence,2); assert.throws(()=>restarted.finish(old,ok('old')),/stale/);
    restarted.finish(next,ok('new')); assert.equal(restarted.list()[0].status,'done');
    assert.deepEqual(restarted.events().map(x=>x.event),['queued','claimed','lease_expired_retry','claimed','done']);
  } finally { restarted.close(); }
});

test('terminal failure only blocks its dependency branch, other work continues',t=>{
  const {db}=setup(t); db.submitGraph([{id:'a',stage:'plan'},{id:'b',stage:'implement',dependencies:['a']},
    {id:'independent',stage:'plan'}]);
  db.finish(claimFor(db,'planner','plan',100)!,{kind:'failure',retryable:false});
  assert.equal(claimFor(db,'worker','implement',100),null);
  const remaining=claimFor(db,'planner','plan',100)!;
  assert.equal(remaining.taskId,'independent'); db.finish(remaining,ok('independent-evidence'));
  assert.deepEqual(db.list().map(x=>x.status),['failed','blocked','done']);
});
test('expired completion is rejected even before a reconciliation pass',t=>{
  const {db,advance}=setup(t); db.submitGraph([{id:'a',stage:'plan'}]);
  const lease=claimFor(db,'w','plan',100)!; advance(100);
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

test('external operation identity is stable across attempts and unresolved outcomes block redispatch',t=>{
  const {db}=setup(t); db.submitGraph([{id:'publish',stage:'implement',maxAttempts:2}]);
  const first=claimFor(db,'builder','implement',100)!;
  const created=db.prepareExternalOperation(first,externalEffect,requestHash,{candidateSha:'a'.repeat(40)});
  assert.equal(created.decision,'dispatch');
  assert.equal(db.markExternalOperationInFlight(first,externalEffect),true);
  assert.equal(db.markExternalOperationInFlight(first,externalEffect),false);
  db.markExternalOperationUnknown(first,externalEffect,'connection_reset');
  assert.throws(()=>db.finish(first,ok('worker-claims-push-finished')),/external operation that is not confirmed/);
  assert.equal(db.finish(first,{kind:'failure',retryable:true}),'queued');

  const second=claimFor(db,'builder','implement',100)!;
  const unresolved=db.prepareExternalOperation(second,externalEffect,requestHash,{candidateSha:'a'.repeat(40)});
  assert.equal(unresolved.operation.logicalKey,created.operation.logicalKey);
  assert.equal(unresolved.decision,'reconcile');
  assert.throws(()=>db.markExternalOperationInFlight(second,externalEffect),/stale operation authorization/);
  assert.throws(()=>db.prepareExternalOperation(second,externalEffect,'b'.repeat(64)),/different request hash/);
  const newerRevisionEffect={...externalEffect,logicalActionId:'publish-candidate-43'};
  assert.equal(db.prepareExternalOperation(second,newerRevisionEffect,'c'.repeat(64),{candidateSha:'b'.repeat(40)}).decision,'reconcile');

  db.resolveExternalOperation('publish',externalEffect,{
    kind:'still_unknown',verifierId:'reconciler',sourceSystem:'github',evidenceRef:'lookup-1',
  });
  assert.equal(db.prepareExternalOperation(second,externalEffect,requestHash).decision,'reconcile');
  db.resolveExternalOperation('publish',externalEffect,{
    kind:'request_absent_terminal',verifierId:'reconciler',sourceSystem:'github',evidenceRef:'terminal-absence-1',
  });
  assert.equal(db.resolveExternalOperation('publish',externalEffect,{
    kind:'superseded',verifierId:'controller',sourceSystem:'controller',evidenceRef:'candidate-replaced-1',
  }).state,'superseded');
  const newer=db.prepareExternalOperation(second,newerRevisionEffect,'c'.repeat(64),{candidateSha:'b'.repeat(40)});
  assert.equal(newer.decision,'dispatch');
  const retried=db.prepareExternalOperation(second,externalEffect,requestHash,{candidateSha:'a'.repeat(40)});
  assert.equal(retried.operation.logicalKey,created.operation.logicalKey);
  assert.equal(retried.operation.state,'superseded');
  assert.equal(retried.decision,'terminal');
  assert.equal(db.markExternalOperationInFlight(second,newerRevisionEffect),true);
  assert.equal(db.externalOperation('publish',externalEffect)?.state,'superseded');
  assert.equal(db.externalOperationEvents('publish',externalEffect).length,6);
});

test('confirmed external success is reused and a stale lease cannot change operation state',t=>{
  const {db,advance}=setup(t); db.submitGraph([{id:'publish',stage:'implement'}]);
  const lease=claimFor(db,'builder','implement',100)!;
  const pending=db.prepareExternalOperation(lease,externalEffect,requestHash);
  assert.equal(pending.decision,'dispatch');
  db.markExternalOperationInFlight(lease,externalEffect);
  advance(100);
  assert.throws(()=>db.markExternalOperationUnknown(lease,externalEffect,'timeout'),/stale/);
  const successor=claimFor(db,'builder','implement',100)!;
  assert.equal(db.prepareExternalOperation(successor,externalEffect,requestHash).decision,'reconcile');
  const resolved=db.resolveExternalOperation('publish',externalEffect,{
    kind:'effect_found',verifierId:'reconciler',sourceSystem:'github',
    evidenceRef:'remote-query-1',remoteReference:'push-commit-42',
  });
  assert.equal(resolved.state,'succeeded');
  assert.equal(db.prepareExternalOperation(successor,externalEffect,requestHash).decision,'complete');
  assert.equal(db.finish(successor,ok('verified-task-result')),'done');
});

test('terminal remote absence rearms the same logical effect without changing its key',t=>{
  const {db}=setup(t); db.submitGraph([{id:'publish',stage:'implement',maxAttempts:2}]);
  const first=claimFor(db,'builder','implement',100)!;
  const prepared=db.prepareExternalOperation(first,externalEffect,requestHash);
  db.markExternalOperationInFlight(first,externalEffect);
  db.markExternalOperationUnknown(first,externalEffect,'connection_reset');
  db.finish(first,{kind:'failure',retryable:true});
  const second=claimFor(db,'builder','implement',100)!;
  db.resolveExternalOperation('publish',externalEffect,{
    kind:'request_absent_terminal',verifierId:'reconciler',sourceSystem:'github',evidenceRef:'terminal-absence-2',
  });
  const retried=db.prepareExternalOperation(second,externalEffect,requestHash);
  assert.equal(retried.decision,'dispatch');
  assert.equal(retried.operation.logicalKey,prepared.operation.logicalKey);
  assert.equal(retried.operation.attempt,2);
  assert.equal(db.markExternalOperationInFlight(second,externalEffect),true);
});

test('two controller connections cannot authorize duplicate dispatch for one logical effect',t=>{
  const dir=mkdtempSync(join(tmpdir(),'agent-setup-operation-race-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'state.sqlite'), first=new ControlPlane(file,()=>1000), second=new ControlPlane(file,()=>1000);
  t.after(()=>{ first.close(); second.close(); });
  first.submitGraph([{id:'publish',stage:'implement'}]);
  const lease=claimFor(first,'builder','implement',100)!;
  assert.equal(first.prepareExternalOperation(lease,externalEffect,requestHash).decision,'dispatch');
  assert.equal(second.prepareExternalOperation(lease,externalEffect,requestHash).decision,'reconcile');
  assert.equal(first.markExternalOperationInFlight(lease,externalEffect),true);
  assert.equal(second.markExternalOperationInFlight(lease,externalEffect),false);
});

test('in-flight operation survives controller restart and cannot be redispatched',t=>{
  const dir=mkdtempSync(join(tmpdir(),'agent-setup-operation-restart-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'state.sqlite');
  const first=new ControlPlane(file,()=>1000);
  first.submitGraph([{id:'publish',stage:'implement'}]);
  const lease=claimFor(first,'builder','implement',100)!;
  first.prepareExternalOperation(lease,externalEffect,requestHash);
  first.markExternalOperationInFlight(lease,externalEffect);
  first.close();

  const restarted=new ControlPlane(file,()=>1050);
  try {
    const result=restarted.prepareExternalOperation(lease,externalEffect,requestHash);
    assert.equal(result.decision,'reconcile');
    assert.equal(result.operation.state,'in_flight');
    assert.equal(restarted.markExternalOperationInFlight(lease,externalEffect),false);
    assert.equal(restarted.resolveExternalOperation('publish',externalEffect,{
      kind:'still_unknown',verifierId:'reconciler',sourceSystem:'github',evidenceRef:'restart-check-1',
    }).state,'unknown_reconcile');
  } finally { restarted.close(); }
});

test('cancellation fences worker writes but keeps an in-flight external effect unresolved',t=>{
  const {db}=setup(t); db.submitGraph([{id:'publish',stage:'implement'}]);
  const lease=claimFor(db,'builder','implement',100)!;
  db.prepareExternalOperation(lease,externalEffect,requestHash);
  db.markExternalOperationInFlight(lease,externalEffect);
  assert.equal(db.cancel('publish'),'cancelled');
  assert.throws(()=>db.markExternalOperationUnknown(lease,externalEffect,'timeout'),/stale/);
  assert.equal(db.externalOperation('publish',externalEffect)?.state,'in_flight');
  const resolved=db.resolveExternalOperation('publish',externalEffect,{
    kind:'effect_found',verifierId:'reconciler',sourceSystem:'github',
    evidenceRef:'remote-query-cancel-race',remoteReference:'push-commit-42',
  });
  assert.equal(resolved.state,'succeeded');
  assert.equal(db.list()[0]?.status,'cancelled');
});

test('v3 operation-ledger migration preserves existing task and event data',t=>{
  const dir=mkdtempSync(join(tmpdir(),'agent-setup-v3-upgrade-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'state.sqlite');
  const initial=new ControlPlane(file,()=>1000);
  initial.submitGraph([{id:'preserved',stage:'plan'}]);
  initial.close();
  const legacy=new DatabaseSync(file);
  legacy.exec('DROP TABLE external_operation_events; DROP TABLE external_operations; PRAGMA user_version=3;');
  legacy.close();

  const upgraded=new ControlPlane(file,()=>1100);
  try {
    assert.equal(upgraded.list()[0]?.id,'preserved');
    assert.deepEqual(upgraded.events().map(event=>event.event),['queued']);
    const internal=(upgraded as unknown as {db:DatabaseSync}).db;
    assert.equal((internal.prepare('PRAGMA user_version').get() as {user_version:number}).user_version,4);
    assert.equal(internal.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='external_operations'").get()?.n,1);
  } finally { upgraded.close(); }
});

test('cancellation invalidates an active lease and blocks dependent work',t=>{
  const {db}=setup(t);
  db.submitGraph([{id:'a',stage:'implement'},{id:'b',stage:'test',dependencies:['a']}]);
  const lease=claimFor(db,'worker','implement',100)!;
  assert.equal(db.cancel('a'),'cancelled');
  assert.throws(()=>db.finish(lease,ok('late-result')),/stale/);
  assert.equal(claimFor(db,'tester','test',100),null);
  assert.deepEqual(db.list().map(row=>row.status),['cancelled','blocked']);
});

test('v1 upgrade preserves data and audit while revoking unauthenticated active leases',t=>{
  const dir=mkdtempSync(join(tmpdir(),'agent-setup-v1-upgrade-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'state.sqlite'); const token='legacy-lease-token';
  const legacy=new DatabaseSync(file);
  legacy.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY, stage TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued'
        CHECK(status IN ('queued','leased','done','failed','blocked')),
      attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL CHECK(max_attempts BETWEEN 1 AND 10),
      fence INTEGER NOT NULL DEFAULT 0, worker_id TEXT, lease_token TEXT, lease_until INTEGER,
      evidence_ref TEXT, completed_by TEXT
    );
    CREATE TABLE deps (task_id TEXT NOT NULL REFERENCES tasks(id), depends_on TEXT NOT NULL REFERENCES tasks(id), PRIMARY KEY(task_id,depends_on));
    CREATE TABLE events (seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, task_id TEXT NOT NULL REFERENCES tasks(id), event TEXT NOT NULL, fence INTEGER NOT NULL);
    CREATE INDEX task_queue ON tasks(status,stage,id); CREATE INDEX dep_reverse ON deps(depends_on);
    INSERT INTO tasks VALUES ('a','implement','leased',1,2,1,'worker','${token}',2000,NULL,NULL);
    INSERT INTO tasks VALUES ('b','test','queued',0,2,0,NULL,NULL,NULL,NULL,NULL);
    INSERT INTO deps VALUES ('b','a');
    INSERT INTO events VALUES (1,1000,'a','queued',0);
    INSERT INTO events VALUES (2,1000,'a','claimed',1);
    PRAGMA user_version=1;`);
  legacy.close();

  const upgraded=new ControlPlane(file,()=>1100);
  try {
    const tasks=upgraded.list();
    assert.deepEqual(tasks.map(row=>[row.id,row.status,row.fence,row.worker_id,row.lease_until]),[
      ['a','cancelled',2,null,null],['b','blocked',0,null,null],
    ]);
    assert.deepEqual(upgraded.events().map(event=>event.event),['queued','claimed','legacy_lease_revoked','dependency_blocked']);
    assert.equal((upgraded as unknown as {db:DatabaseSync}).db.prepare('PRAGMA user_version').get()?.user_version,4);
    const legacyLease: Lease={taskId:'a',workerId:'worker',stage:'implement',fence:1,token,until:2000};
    assert.throws(()=>upgraded.finish(legacyLease,ok('late')),/stale/);
    assert.throws(()=>upgraded.heartbeat(legacyLease,100),/stale/);
  } finally { upgraded.close(); }
});

test('v2 upgrade revokes old active leases and permits a newly authenticated claim',t=>{
  const dir=mkdtempSync(join(tmpdir(),'agent-setup-v2-upgrade-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'state.sqlite'); const token='v2-old-lease-token';
  const legacy=new DatabaseSync(file);
  legacy.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE tasks (id TEXT PRIMARY KEY, stage TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued'
      CHECK(status IN ('queued','leased','done','failed','blocked','cancelled')), attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL CHECK(max_attempts BETWEEN 1 AND 10), fence INTEGER NOT NULL DEFAULT 0,
      worker_id TEXT, lease_token TEXT, lease_until INTEGER, evidence_ref TEXT, completed_by TEXT);
    CREATE TABLE deps (task_id TEXT NOT NULL REFERENCES tasks(id), depends_on TEXT NOT NULL REFERENCES tasks(id), PRIMARY KEY(task_id,depends_on));
    CREATE TABLE events (seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, task_id TEXT NOT NULL REFERENCES tasks(id), event TEXT NOT NULL, fence INTEGER NOT NULL);
    CREATE TABLE submissions (idempotency_key TEXT PRIMARY KEY, request_hash TEXT NOT NULL);
    CREATE INDEX task_queue ON tasks(status,stage,id); CREATE INDEX dep_reverse ON deps(depends_on);
    INSERT INTO tasks VALUES ('old','review','leased',1,2,4,'legacy','${token}',2000,NULL,NULL);
    INSERT INTO tasks VALUES ('new','plan','queued',0,2,0,NULL,NULL,NULL,NULL,NULL);
    INSERT INTO events VALUES (1,1000,'old','claimed',4);
    PRAGMA user_version=2;`);
  legacy.close();
  const upgraded=new ControlPlane(file,()=>1100);
  try {
    const oldLease:Lease={taskId:'old',workerId:'legacy',stage:'review',fence:4,token,until:2000};
    assert.equal(upgraded.list()[0].status,'cancelled');
    assert.equal(upgraded.list()[0].fence,5);
    assert.equal(((upgraded as unknown as {db:DatabaseSync}).db.prepare('PRAGMA user_version').get() as {user_version:number}).user_version,4);
    assert.throws(()=>upgraded.finish(oldLease,ok('fake')),/stale/);
    assert.throws(()=>upgraded.heartbeat(oldLease,100),/stale/);
    const planner=upgraded.registerWorker('planner',['plan']);
    assert.equal(upgraded.claim(planner,'plan',100)?.taskId,'new');
    assert.deepEqual(upgraded.events().map(event=>event.event),['claimed','legacy_lease_revoked','claimed']);
  } finally { upgraded.close(); }
});

test('scope narrowing cancels only leases whose stage capability was removed',t=>{
  const {db}=setup(t); db.submitGraph([{id:'impl',stage:'implement'},{id:'review',stage:'review'}]);
  const broad=db.registerWorker('w',['implement','review']);
  const implement=db.claim(broad,'implement',100)!; const review=db.claim(broad,'review',100)!;
  const narrow=db.registerWorker('w',['implement']);
  assert.throws(()=>db.finish(review,ok('removed-scope')),/stale/);
  assert.equal(db.finish(implement,ok('retained-scope')),'done');
  assert.equal(db.claim(narrow,'implement',100),null);
  assert.deepEqual(db.list().map(row=>row.status),['done','cancelled']);
});

test('worker credentials are stage scoped, hash stored and revocable',t=>{
  const {db}=setup(t); db.submitGraph([{id:'a',stage:'implement'}]);
  const worker=db.registerWorker('builder',['implement']);
  assert.throws(()=>db.claim({workerId:'builder',token:'x'.repeat(48)},'implement',100),/unauthorized/);
  assert.throws(()=>db.claim(worker,'review',100),/lacks stage capability/);
  const lease=db.claim(worker,'implement',100)!;
  const stored=(db as unknown as {db:DatabaseSync}).db.prepare('SELECT token_hash FROM workers WHERE worker_id=?').get('builder') as {token_hash:string};
  assert.notEqual(stored.token_hash,worker.token);
  db.revokeWorker('builder');
  assert.throws(()=>db.claim(worker,'implement',100),/unauthorized/);
  assert.throws(()=>db.finish(lease,ok('late')),/stale/);
});

test('invalid legacy dependencies roll back migration and fail closed on repeated startup',t=>{
  const dir=mkdtempSync(join(tmpdir(),'agent-setup-v1-invalid-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'state.sqlite'); const legacy=new DatabaseSync(file);
  legacy.exec(`PRAGMA foreign_keys=OFF;
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY, stage TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued'
        CHECK(status IN ('queued','leased','done','failed','blocked')),
      attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL CHECK(max_attempts BETWEEN 1 AND 10),
      fence INTEGER NOT NULL DEFAULT 0, worker_id TEXT, lease_token TEXT, lease_until INTEGER,
      evidence_ref TEXT, completed_by TEXT
    );
    CREATE TABLE deps (task_id TEXT NOT NULL REFERENCES tasks(id), depends_on TEXT NOT NULL REFERENCES tasks(id), PRIMARY KEY(task_id,depends_on));
    CREATE TABLE events (seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, task_id TEXT NOT NULL REFERENCES tasks(id), event TEXT NOT NULL, fence INTEGER NOT NULL);
    CREATE INDEX task_queue ON tasks(status,stage,id); CREATE INDEX dep_reverse ON deps(depends_on);
    INSERT INTO tasks VALUES ('child','test','queued',0,2,0,NULL,NULL,NULL,NULL,NULL);
    INSERT INTO deps VALUES ('child','missing-parent');
    PRAGMA user_version=1;`);
  legacy.close();

  for (let attempt=0;attempt<2;attempt++) assert.throws(()=>new ControlPlane(file),/foreign-key violations/);
  const check=new DatabaseSync(file);
  try {
    assert.equal((check.prepare('PRAGMA user_version').get() as {user_version:number}).user_version,1);
    assert.equal(check.prepare("SELECT COUNT(*) AS n FROM tasks WHERE id='child'").get()?.n,1);
    assert.equal(check.prepare('SELECT COUNT(*) AS n FROM deps').get()?.n,1);
    assert.equal(check.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='tasks_v2'").get()?.n,0);
    assert.equal(check.prepare('PRAGMA foreign_key_check').all().length,1);
  } finally { check.close(); }
});
