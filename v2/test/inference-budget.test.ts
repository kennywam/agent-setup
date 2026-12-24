import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { startLeaseScopedGatewayProxy } from '../src/gateway-proxy.ts';
import { InferenceBudgetLedger } from '../src/inference-budget.ts';

const lease = { taskId: 'task-budget', fence: 9, maxRequests: 2, maxOutputTokens: 60, maxOutputTokensPerRequest: 40 };

test('persists reservations across restart and refuses changed or widened lease allowances', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hc-inference-budget-'));
  const path = join(root, 'budget.sqlite');
  let active = true;
  try {
    let ledger = new InferenceBudgetLedger(path, () => active);
    ledger.provision(lease);
    assert.deepEqual(ledger.reserve(lease.taskId, lease.fence, 40), { reservedRequests: 1, reservedOutputTokens: 40 });
    ledger.close();
    ledger = new InferenceBudgetLedger(path, () => active);
    ledger.provision(lease);
    assert.deepEqual(ledger.reserve(lease.taskId, lease.fence, 20), { reservedRequests: 2, reservedOutputTokens: 60 });
    assert.equal(ledger.reserve(lease.taskId, lease.fence, 1), null);
    assert.deepEqual(ledger.usage(lease.taskId, lease.fence), { reservedRequests: 2, reservedOutputTokens: 60 });
    assert.throws(() => ledger.provision({ ...lease, maxOutputTokens: 100 }), /cannot be widened or changed/);
    assert.throws(() => ledger.provision({ ...lease, maxRequests: 3 }), /cannot be widened or changed/);
    ledger.close();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('denies revoked and inactive leases and never refunds reservations', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hc-inference-budget-'));
  const path = join(root, 'budget.sqlite');
  let active = true;
  try {
    const ledger = new InferenceBudgetLedger(path, () => active);
    ledger.provision(lease);
    assert.deepEqual(ledger.reserve(lease.taskId, lease.fence, 10), { reservedRequests: 1, reservedOutputTokens: 10 });
    ledger.revoke(lease.taskId, lease.fence);
    active = false;
    assert.equal(ledger.reserve(lease.taskId, lease.fence, 10), null);
    assert.deepEqual(ledger.usage(lease.taskId, lease.fence), { reservedRequests: 1, reservedOutputTokens: 10 });
    ledger.close();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('rejects an incomplete or corrupt legacy schema without modifying it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hc-inference-budget-'));
  const path = join(root, 'budget.sqlite');
  try {
    const db = new DatabaseSync(path);
    db.exec("CREATE TABLE inference_budget_leases(task_id TEXT PRIMARY KEY); PRAGMA user_version=1;");
    db.close();
    assert.throws(() => new InferenceBudgetLedger(path, () => true), /schema is incomplete/);
    const verify = new DatabaseSync(path);
    assert.equal((verify.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 1);
    assert.deepEqual(verify.prepare('PRAGMA table_info(inference_budget_leases)').all().map(row => (row as { name: string }).name), ['task_id']);
    verify.close();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('enforces the durable ledger at the local proxy before forwarding', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hc-inference-budget-'));
  const upstream = createServer((_request, response) => { response.writeHead(200); response.end('{}'); });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const address = upstream.address();
  assert(address && typeof address !== 'string');
  const ledger = new InferenceBudgetLedger(join(root, 'budget.sqlite'), () => true);
  ledger.provision(lease);
  const proxy = await startLeaseScopedGatewayProxy({ taskId: lease.taskId, leaseFence: lease.fence,
      approvedGatewayUrl: `http://127.0.0.1:${address.port}/v1/`, models: ['model'],
      maxRequests: lease.maxRequests, maxOutputTokens: lease.maxOutputTokens,
      maxOutputTokensPerRequest: lease.maxOutputTokensPerRequest, isLeaseActive: () => true,
      upstreamKey: () => 'local-test-key', reserveOutput: (taskId, fence, tokens) => ledger.reserve(taskId, fence, tokens) });
  try {
    const send = (tokens: number) => fetch(`${proxy.baseUrl}/v1/chat/completions`, {
      method: 'POST', headers: { authorization: `Bearer ${proxy.localToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'model', max_tokens: tokens, messages: [] }),
    });
    assert.equal((await send(40)).status, 200);
    assert.equal((await send(20)).status, 200);
    assert.equal((await send(1)).status, 429);
    assert.deepEqual(proxy.usage(), { reservedRequests: 2, reservedOutputTokens: 60, uncertainUpstreamOperations: 0 });
    assert.deepEqual(ledger.usage(lease.taskId, lease.fence), { reservedRequests: 2, reservedOutputTokens: 60 });
  } finally {
    await proxy.close();
    ledger.close();
    await new Promise<void>((resolve, reject) => upstream.close(error => error ? reject(error) : resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
