import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { ControlPlane } from '../src/control-plane.ts';
import { EvidenceStore } from '../src/evidence-store.ts';
import { InferenceBudgetLedger } from '../src/inference-budget.ts';
import { checkoutPath, createPiWorkerBroker } from '../src/pi-worker.ts';
import { sandboxAvailable } from '../src/sandbox.ts';
import { BrokerJournal } from '../src/worker-broker.ts';
import { collectCandidate } from '../src/workspace.ts';
import { createRedactor, createViewSink, viewPath } from '../src/view.ts';

/** Path to Pi's cli.js. The gateway below is a local script, so this never runs inference. */
const piCli = process.env.HC_TEST_PI_CLI;
const skip = !piCli ? 'set HC_TEST_PI_CLI to an installed Pi cli.js' : !sandboxAvailable() ? 'no enforceable sandbox on this host' : false;

test('real Pi commits through the sandbox, lease proxy, budget and evidence chain', { skip }, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hc-e2e-'))); t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'source'); execFileSync('git', ['init', '-q', source]);
  const git = (...args: string[]) => execFileSync('git', ['-C', source, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' }).trim();
  writeFileSync(join(source, 'value.txt'), 'before\n'); git('add', '.'); git('commit', '-qm', 'base'); const base = git('rev-parse', 'HEAD');

  const command = 'echo after > value.txt && git -c user.name=worker -c user.email=worker@example.invalid commit -qam "change value" && git rev-parse HEAD';
  const requests: { authorization: string; body: { messages: { role: string; content: unknown }[]; max_completion_tokens?: number; max_tokens?: number } }[] = [];
  const gateway = createServer((request, response) => {
    let raw = ''; request.on('data', chunk => raw += chunk); request.on('end', () => {
      requests.push({ authorization: String(request.headers.authorization), body: JSON.parse(raw) });
      const delta = requests.length === 1
        ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command }) } }] }
        : { role: 'assistant', content: 'done' };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const choice of [{ index: 0, delta, finish_reason: null }, { index: 0, delta: {}, finish_reason: requests.length === 1 ? 'tool_calls' : 'stop' }])
        response.write(`data: ${JSON.stringify({ id: 'mock', object: 'chat.completion.chunk', model: 'test/model', choices: [choice] })}\n\n`);
      response.end('data: [DONE]\n\n');
    });
  });
  gateway.listen(0, '127.0.0.1'); await once(gateway, 'listening'); t.after(() => { gateway.closeAllConnections(); gateway.close(); });

  const control = new ControlPlane(join(root, 'control.sqlite')); t.after(() => control.close());
  const journal = new BrokerJournal(join(root, 'broker.sqlite')); t.after(() => journal.close());
  const budget = new InferenceBudgetLedger(join(root, 'budget.sqlite'), (id, fence) => control.isLeaseCurrent(id, fence)); t.after(() => budget.close());
  const evidence = new EvidenceStore(join(root, 'evidence.sqlite'), { isCurrent: (id, _repo, attempt, fence) => control.isLeaseCurrent(id, fence, attempt) }); t.after(() => evidence.close());
  const controller = evidence.registerVerifier('controller', 'controller'), tester = evidence.registerVerifier('tester', 'tester');
  const worker = control.registerWorker('worker-a', ['implement']);
  control.submitGraph([{ id: 'task-1', stage: 'implement' }]); const lease = control.claim(worker, 'implement', 30_000)!;

  let candidate = '';
  const view = createViewSink({ stateRoot: root, taskId: 'task-1', redact: createRedactor(() => ['upstream-secret-marker']) });
  const broker = await createPiWorkerBroker({ control, journal, budget, stateRoot: join(root, 'state'),
    piCommand: [process.execPath, piCli!], runtimePaths: [dirname(dirname(realpathSync(process.execPath))), process.env.HC_TEST_PI_ROOT ?? dirname(dirname(realpathSync(piCli!)))],
    workerEnv: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, LANG: 'C.UTF-8' },
    gatewayUrl: `http://127.0.0.1:${(gateway.address() as { port: number }).port}/v1`, upstreamKey: () => 'upstream-secret-marker',
    route: () => ({ model: { id: 'test/model', name: 'Test', contextWindow: 32768, maxTokens: 4096, costPerMillion: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
      maxRequests: 5, maxOutputTokens: 5000, maxOutputTokensPerRequest: 1000 }),
    source: () => ({ repository: source, revision: base }), maxRuntimeMs: 45_000, observe: () => view.event,
    verify: async (current, attemptPath) => {
      candidate = await collectCandidate(checkoutPath(attemptPath), source, base, `refs/hc-attempts/${current.taskId}-${current.fence}`);
      evidence.setTaskRevision(current.taskId, 'local/source', candidate, controller);
      const passed = git('show', `${candidate}:value.txt`) === 'after';
      const record = evidence.record({ taskId: current.taskId, repositoryId: 'local/source', revision: candidate, attempt: 1, leaseFence: current.fence, evidenceType: 'test', outcome: passed ? 'passed' : 'failed', credential: tester });
      return { trusted: true, outcome: passed ? { kind: 'success', evidenceRef: record.evidenceId } : { kind: 'failure', retryable: true } };
    } });
  await broker.run(lease, 1, 'Change value.txt to say after, then commit.').catch((error: Error) => assert.fail(`${error.message}; gateway requests: ${JSON.stringify(requests.at(-1)?.body.messages.at(-1))}`));

  assert.equal(control.list()[0]?.status, 'done'); assert.equal(journal.list()[0]?.state, 'terminated');
  assert.equal(git('show', `${candidate}:value.txt`), 'after'); assert.equal(git('rev-parse', 'HEAD'), base);
  assert.equal(requests.length, 2); assert.ok(requests.every(item => item.authorization === 'Bearer upstream-secret-marker'));
  assert.ok(requests.every(item => (item.body.max_completion_tokens ?? item.body.max_tokens) === 1000));
  assert.deepEqual(budget.usage('task-1', lease.fence), { reservedRequests: 2, reservedOutputTokens: 2000 });
  assert.deepEqual(readdirSync(join(root, 'state', 'leases')), []);
  assert.throws(() => execFileSync('grep', ['-rlE', 'upstream-secret-marker', join(root, 'state')], { stdio: 'pipe' }));
  assert.ok(existsSync(join(root, 'state', 'attempts')));
  await view.end();
  const shown = readFileSync(viewPath(root, 'task-1'), 'utf8');
  assert.match(shown, /tool bash: .*change value/); assert.match(shown, /model: done/); assert.ok(!shown.includes('upstream-secret-marker'));
  if (process.env.HC_VIEW_SAVE) writeFileSync(process.env.HC_VIEW_SAVE, shown);
});
