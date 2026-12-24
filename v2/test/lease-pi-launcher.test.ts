import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { createLeasePiProcessLauncher, type ManagedPiProcessLike, type PiLeaseIdentity } from '../src/lease-pi-launcher.ts';
import type { ProcessExit } from '../src/worker-broker.ts';
import type { PiProxyModel } from '../src/pi-proxy-config.ts';

const lease: PiLeaseIdentity = { taskId: 'task-1', workerId: 'worker-1', stage: 'implement', fence: 4, token: 'controller-lease-token', until: Date.now() + 10_000 };
const model: PiProxyModel = { id: 'llmtrack/test-model', name: 'Test model', contextWindow: 32768, maxTokens: 8192,
  costPerMillion: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 } };
async function mockGateway() {
  let seenAuthorization = '';
  const server: Server = createServer((request, response) => {
    seenAuthorization = String(request.headers.authorization);
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{"id":"local-mock","choices":[]}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  return { baseUrl: `http://127.0.0.1:${address.port}`, seenAuthorization: () => seenAuthorization,
    close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) };
}
function fakeProcess() {
  let finish!: (value: ProcessExit) => void;
  const exit = new Promise<ProcessExit>(resolve => { finish = resolve; });
  const process: ManagedPiProcessLike = { client: {}, pid: 42, waitForExit: () => exit, terminate: () => finish({ code: null, signal: 'SIGTERM' }) };
  return { process, finish: () => finish({ code: 0, signal: null }) };
}

test('launches with only an ephemeral Pi agent dir and closes proxy/config after confirmed process exit', async () => {
  const state = await mkdtemp(join(tmpdir(), 'hc-lease-pi-test-'));
  const gateway = await mockGateway();
  let capturedEnv: NodeJS.ProcessEnv = {};
  const fake = fakeProcess();
  let active = true;
  const launch = createLeasePiProcessLauncher({
    privateStateDirectory: () => state,
    gatewayPolicy: () => ({ approvedGatewayUrl: `${gateway.baseUrl}/v1`, models: [model.id], maxRequests: 3,
      maxOutputTokens: 200, maxOutputTokensPerRequest: 100,
      isLeaseActive: () => active, upstreamKey: () => 'upstream-mock-secret-only' }),
    modelMetadata: [model], workerEnv: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
    createProcessLauncher: env => { capturedEnv = env; return async () => fake.process; },
  });
  try {
    const managed = await launch({ cwd: state, sessionDir: join(state, 'session'), lease });
    assert.deepEqual(Object.keys(capturedEnv).sort(), ['LANG', 'PATH', 'PI_CODING_AGENT_DIR'].sort());
    assert.equal(capturedEnv.OPENAI_API_KEY, undefined);
    const agentDir = capturedEnv.PI_CODING_AGENT_DIR;
    assert(agentDir);
    const config = JSON.parse(await readFile(join(agentDir, 'models.json'), 'utf8')) as {
      providers: Record<string, { baseUrl: string; apiKey: string; models: { maxTokens: number }[] }>;
    };
    const provider = config.providers['hc-lease-proxy'];
    assert.equal(provider.models[0]?.maxTokens, 100);
    assert.notEqual(provider.apiKey, 'upstream-mock-secret-only');
    const proxyBase = provider.baseUrl.replace(/\/v1$/, '');
    assert.equal((await fetch(`${proxyBase}/v1/models`, { headers: { authorization: `Bearer ${provider.apiKey}` } })).status, 200);
    const upstream = await fetch(`${proxyBase}/v1/chat/completions`, {
      method: 'POST', headers: { authorization: `Bearer ${provider.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: model.id, max_tokens: 50, messages: [] }),
    });
    assert.equal(upstream.status, 200);
    assert.match(gateway.seenAuthorization(), /^Bearer upstream-mock-secret-only$/);
    active = false;
    await new Promise(resolve => setTimeout(resolve, 300));
    await assert.rejects(() => fetch(`${proxyBase}/v1/models`, { headers: { authorization: `Bearer ${provider.apiKey}` } }));
    fake.finish();
    await managed.waitForExit();
    await assert.rejects(() => readdir(agentDir));
  } finally { active = false; await gateway.close(); await rm(state, { recursive: true, force: true }); }
});


test('does not launch with credential-like ambient variables or mismatched model policy', async () => {
  const state = await mkdtemp(join(tmpdir(), 'hc-lease-pi-test-'));
  try {
    assert.throws(() => createLeasePiProcessLauncher({ privateStateDirectory: () => state,
      gatewayPolicy: () => ({ approvedGatewayUrl: 'http://127.0.0.1:8000/v1', models: [model.id], maxRequests: 1,
        maxOutputTokens: 10, maxOutputTokensPerRequest: 10, isLeaseActive: () => true, upstreamKey: () => 'secret' }),
      modelMetadata: [model], workerEnv: { PATH: '/bin', OPENAI_API_KEY: 'unexpected' }, createProcessLauncher: () => async () => fakeProcess().process }), /not allowed/);
    const launch = createLeasePiProcessLauncher({ privateStateDirectory: () => state,
      gatewayPolicy: () => ({ approvedGatewayUrl: 'http://127.0.0.1:8000/v1', models: ['unmatched'], maxRequests: 1,
        maxOutputTokens: 10, maxOutputTokensPerRequest: 10, isLeaseActive: () => true, upstreamKey: () => 'secret' }),
      modelMetadata: [model], workerEnv: { PATH: '/bin' }, createProcessLauncher: () => async () => fakeProcess().process });
    await assert.rejects(() => launch({ cwd: state, sessionDir: state, lease }), /exactly match/);
  } finally { await rm(state, { recursive: true, force: true }); }
});

test('cleans ephemeral resources when Pi process launch fails', async () => {
  const state = await mkdtemp(join(tmpdir(), 'hc-lease-pi-test-'));
  const gateway = await mockGateway();
  const launch = createLeasePiProcessLauncher({ privateStateDirectory: () => state,
    gatewayPolicy: () => ({ approvedGatewayUrl: `${gateway.baseUrl}/v1`, models: [model.id], maxRequests: 1,
      maxOutputTokens: 10, maxOutputTokensPerRequest: 10, isLeaseActive: () => true, upstreamKey: () => 'secret' }),
    modelMetadata: [model], workerEnv: { PATH: '/bin' }, createProcessLauncher: () => async () => { throw new Error('mock spawn failed'); } });
  try {
    await assert.rejects(() => launch({ cwd: state, sessionDir: state, lease }), /mock spawn failed/);
    assert.deepEqual((await readdir(state)), []);
  } finally { await gateway.close(); await rm(state, { recursive: true, force: true }); }
});
