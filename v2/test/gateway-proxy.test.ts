import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { startLeaseScopedGatewayProxy } from '../src/gateway-proxy.ts';

const approvedModel = 'llmtrack/test-model';
function auth(token: string) { return { authorization: `Bearer ${token}` }; }
async function mockGateway(handler: (request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => void) {
  const server: Server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  return { url: `http://127.0.0.1:${address.port}/v1/`, close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) };
}
async function proxyOptions(gateway: string, extra: Partial<Parameters<typeof startLeaseScopedGatewayProxy>[0]> = {}) {
  return startLeaseScopedGatewayProxy({
    taskId: 'task-test', leaseFence: 7, approvedGatewayUrl: gateway, models: [approvedModel],
    maxRequests: 2, maxOutputTokens: 80, maxOutputTokensPerRequest: 50,
    isLeaseActive: () => true, upstreamKey: () => 'upstream-secret-test-only', ...extra,
  });
}
async function post(proxy: Awaited<ReturnType<typeof proxyOptions>>, body: unknown, token = proxy.localToken) {
  return fetch(`${proxy.baseUrl}/v1/chat/completions`, { method: 'POST', headers: { ...auth(token), 'content-type': 'application/json' }, body: JSON.stringify(body) });
}
const validBody = { model: approvedModel, max_tokens: 20, messages: [{ role: 'user', content: 'synthetic' }] };

test('exposes an allowlisted catalogue and forwards only through the approved gateway credential', async () => {
  let receivedAuth = '';
  const upstream = await mockGateway((request, response) => {
    receivedAuth = String(request.headers.authorization);
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{"id":"mock","choices":[]}');
  });
  const proxy = await proxyOptions(upstream.url);
  try {
    const models = await fetch(`${proxy.baseUrl}/v1/models`, { headers: auth(proxy.localToken) });
    assert.deepEqual((await models.json() as { data: { id: string }[] }).data.map(item => item.id), [approvedModel]);
    const result = await post(proxy, validBody);
    assert.equal(result.status, 200);
    assert.match(receivedAuth, /^Bearer upstream-secret-test-only$/);
    assert.equal(proxy.usage().reservedRequests, 1);
  } finally { await proxy.close(); await upstream.close(); }
});

test('rejects missing local credentials, non-allowlisted models and excessive output limits', async () => {
  const upstream = await mockGateway((_request, response) => response.end('{}'));
  const proxy = await proxyOptions(upstream.url);
  try {
    assert.equal((await fetch(`${proxy.baseUrl}/v1/models`)).status, 401);
    assert.equal((await post(proxy, { ...validBody, model: 'other/model' })).status, 403);
    assert.equal((await post(proxy, { ...validBody, max_tokens: 51 })).status, 400);
    assert.equal((await post(proxy, { ...validBody, max_tokens: 20, max_completion_tokens: 51 })).status, 400);
    assert.equal((await post(proxy, { ...validBody, n: 2 })).status, 400);
    assert.equal(proxy.usage().reservedRequests, 0);
  } finally { await proxy.close(); await upstream.close(); }
});

test('enforces aggregate request and output reservations without automatic retries', async () => {
  const upstream = await mockGateway((_request, response) => { response.writeHead(503); response.end('{}'); });
  const proxy = await proxyOptions(upstream.url);
  try {
    assert.equal((await post(proxy, { ...validBody, max_tokens: 50 })).status, 503);
    assert.equal((await post(proxy, { ...validBody, max_tokens: 40 })).status, 429);
    assert.equal(proxy.usage().reservedRequests, 1);
    assert.equal(proxy.usage().reservedOutputTokens, 50);
  } finally { await proxy.close(); await upstream.close(); }
});

test('rechecks the lease after body receipt and before reserving an upstream call', async () => {
  let checks = 0;
  let forwarded = false;
  const upstream = await mockGateway((_request, response) => { forwarded = true; response.end('{}'); });
  const proxy = await proxyOptions(upstream.url, { isLeaseActive: () => ++checks === 1 });
  try {
    assert.equal((await post(proxy, validBody)).status, 403);
    assert.equal(checks, 2);
    assert.equal(forwarded, false);
    assert.equal(proxy.usage().reservedRequests, 0);
  } finally { await proxy.close(); await upstream.close(); }
});

test('rejects oversized request bodies and non-loopback gateway URLs', async () => {
  const upstream = await mockGateway((_request, response) => response.end('{}'));
  const proxy = await proxyOptions(upstream.url, { maxRequestBytes: 80 });
  try { assert.equal((await post(proxy, validBody)).status, 413); }
  finally { await proxy.close(); await upstream.close(); }
  await assert.rejects(() => proxyOptions('http://example.com/v1/'), /HTTPS/);
});

test('streams gateway responses through the proxy', async () => {
  const upstream = await mockGateway((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write('data: first\n\n');
    setTimeout(() => response.end('data: [DONE]\n\n'), 10);
  });
  const proxy = await proxyOptions(upstream.url);
  try {
    const response = await post(proxy, { ...validBody, stream: true });
    assert.equal(response.headers.get('content-type'), 'text/event-stream');
    assert.equal(await response.text(), 'data: first\n\ndata: [DONE]\n\n');
  } finally { await proxy.close(); await upstream.close(); }
});


test('marks disconnected upstream work uncertain and keeps its reservation', async () => {
  const upstream = await mockGateway((_request, response) => {
    setTimeout(() => { if (!response.destroyed) response.end('{}'); }, 100);
  });
  const proxy = await proxyOptions(upstream.url);
  const controller = new AbortController();
  const pending = fetch(`${proxy.baseUrl}/v1/chat/completions`, {
    method: 'POST', headers: { ...auth(proxy.localToken), 'content-type': 'application/json' },
    body: JSON.stringify(validBody), signal: controller.signal,
  }).catch(() => undefined);
  try {
    await new Promise(resolve => setTimeout(resolve, 20));
    controller.abort();
    await pending;
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(proxy.usage().reservedRequests, 1);
    assert.equal(proxy.usage().uncertainUpstreamOperations, 1);
  } finally { await proxy.close(); await upstream.close(); }
});

test('rejects gateway routing and billable server-tool fields that could escape the model allowlist', async () => {
  let forwarded = 0;
  const upstream = await mockGateway((_request, response) => { forwarded += 1; response.end('{}'); });
  const proxy = await proxyOptions(upstream.url);
  try {
    for (const extra of [{ models: ['premium/model'] }, { route: 'fallback' }, { provider: { order: ['x'] } }, { plugins: [{ id: 'web' }] },
      { tools: [{ type: 'openrouter:web_search' }] }])
      assert.equal((await post(proxy, { ...validBody, ...extra })).status, 400, JSON.stringify(extra));
    assert.equal(forwarded, 0); assert.equal(proxy.usage().reservedRequests, 0);
    assert.equal((await post(proxy, { ...validBody, store: false, stream_options: { include_usage: true }, tools: [{ type: 'function', function: { name: 'bash' } }] })).status, 200);
  } finally { await proxy.close(); await upstream.close(); }
});

test('delivers compressed gateway responses intact and calls the documented v1 path', async () => {
  const { gzipSync } = await import('node:zlib'); let path = '';
  const text = JSON.stringify({ id: 'mock', choices: [], filler: 'x'.repeat(5000) }); const body = gzipSync(text);
  const upstream = await mockGateway((request, response) => { path = String(request.url);
    response.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': String(body.length) }); response.end(body); });
  const proxy = await proxyOptions(upstream.url);
  try { assert.equal(await (await post(proxy, validBody)).text(), text); assert.equal(path, '/v1/chat/completions'); }
  finally { await proxy.close(); await upstream.close(); }
  await assert.rejects(() => proxyOptions('https://gateway.example/'), /v1/);
});

test('a malformed target or failing lease authority returns an error without crashing the broker', async () => {
  const { request } = await import('node:http');
  const upstream = await mockGateway((_request, response) => response.end('{}'));
  let broken = false;
  const proxy = await proxyOptions(upstream.url, { isLeaseActive: () => { if (broken) throw new Error('database is locked'); return true; } });
  const crashes: unknown[] = []; const record = (error: unknown) => { crashes.push(error); };
  process.on('unhandledRejection', record);
  const raw = (path: string) => new Promise<number | string>(resolve => {
    const call = request(`${proxy.baseUrl}`, { path, headers: auth(proxy.localToken), timeout: 500 }, response => { response.resume(); resolve(response.statusCode!); });
    call.on('timeout', () => { call.destroy(); resolve('timeout'); }); call.on('error', () => resolve('error')); call.end(); });
  try {
    assert.equal(await raw('//'), 400); broken = true; assert.equal(await raw('/v1/models'), 503); assert.deepEqual(crashes, []);
  } finally { process.off('unhandledRejection', record); await proxy.close(); await upstream.close(); }
});
