import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { PiRpcClient, SUPPORTED_PI_RPC_VERSION, type PiRpcRecord } from '../src/pi-rpc.ts';

class MockPi extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  signalCode: NodeJS.Signals | null = null;
  requests: PiRpcRecord[] = [];
  constructor() {
    super();
    let buffer = '';
    this.stdin.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        const i = buffer.indexOf('\n'); if (i < 0) break;
        const request = JSON.parse(buffer.slice(0, i)) as PiRpcRecord; buffer = buffer.slice(i + 1);
        this.requests.push(request);
      }
    });
  }
  kill(signal: NodeJS.Signals) { this.signalCode = signal; this.emit('close', null, signal); return true; }
  respond(id: string, command: string, data?: unknown) { this.stdout.write(`${JSON.stringify({ id, type: 'response', command, success: true, data })}\n`); }
  event(record: PiRpcRecord) { this.stdout.write(`${JSON.stringify(record)}\n`); }
  exit(code = 0) { this.emit('close', code, null); }
}

test('pins the documented RPC version and correlates out-of-order responses', async () => {
  assert.equal(SUPPORTED_PI_RPC_VERSION, '1.11.0');
  const child = new MockPi(); const client = new PiRpcClient(child as never);
  const first = client.command('get_state'); const second = client.command('get_messages');
  await new Promise(resolve => setImmediate(resolve));
  const [a, b] = child.requests;
  child.respond(b!.id!, 'get_messages', { messages: [] });
  child.respond(a!.id!, 'get_state', { isStreaming: false });
  assert.equal((await first).command, 'get_state'); assert.equal((await second).command, 'get_messages');
});

test('prompt acceptance waits through agent_settled and drains stderr independently', async () => {
  const child = new MockPi(); const observed: string[] = [];
  const client = new PiRpcClient(child as never, record => observed.push(record.type ?? 'unknown'));
  const result = client.promptAndWait('safe synthetic prompt');
  await new Promise(resolve => setImmediate(resolve));
  const request = child.requests[0]!;
  child.stderr.write('provider diagnostics are not protocol');
  child.respond(request.id!, 'prompt', { disposition: 'started' });
  await new Promise(resolve => setImmediate(resolve));
  let done = false; void result.then(() => { done = true; });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(done, false);
  child.event({ type: 'agent_end' }); child.event({ type: 'agent_settled' });
  assert.equal((await result).command, 'prompt'); assert.deepEqual(observed, ['agent_end', 'agent_settled']);
});

test('handled prompt does not wait for a settlement event', async () => {
  const child = new MockPi(); const client = new PiRpcClient(child as never);
  const result = client.promptAndWait('synthetic'); await new Promise(resolve => setImmediate(resolve));
  child.respond(child.requests[0]!.id!, 'prompt', { disposition: 'handled' });
  assert.equal((await result).command, 'prompt');
});

test('accepts CRLF and keeps Unicode line separators inside strict JSONL strings', async () => {
  const child = new MockPi(); const client = new PiRpcClient(child as never);
  const request = client.command('get_state'); await new Promise(resolve => setImmediate(resolve));
  const id = child.requests[0]!.id;
  child.stdout.write(`{"id":"${id}","type":"response","command":"get_state","success":true,"data":{"text":"a\u2028b"}}\r\n`);
  assert.equal((await request).success, true);
});

test('malformed records reject pending requests and closed processes cannot accept commands', async () => {
  const child = new MockPi(); const client = new PiRpcClient(child as never);
  const pending = client.command('get_state'); await new Promise(resolve => setImmediate(resolve));
  child.stdout.write('{invalid}\n');
  await assert.rejects(pending, /Malformed Pi RPC record/);
  await assert.rejects(client.command('get_state'), /Malformed Pi RPC record/);
});

test('a broken stdin pipe and an endless record fail the client instead of crashing or growing without bound', async () => {
  const child = new MockPi(); const client = new PiRpcClient(child as never);
  const pending = client.command('get_state'); await new Promise(resolve => setImmediate(resolve));
  assert.equal(child.stdin.listenerCount('error') > 0, true);
  child.stdin.emit('error', new Error('write EPIPE')); await assert.rejects(pending, /EPIPE/);
  const flooded = new MockPi(); const other = new PiRpcClient(flooded as never);
  const waiting = other.command('get_state'); const rejected = assert.rejects(waiting, /size limit/);
  const block = Buffer.alloc(1024 * 1024, 97);
  for (let i = 0; i < 17; i++) flooded.stdout.write(block);
  await Promise.race([rejected, new Promise((_, no) => setTimeout(() => no(new Error('record was never bounded')), 1000).unref())]);
});
