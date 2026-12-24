import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Lease } from '../src/control-plane.ts';
import { createPiProcessLauncher } from '../src/pi-process.ts';
import { confine } from '../src/sandbox.ts';
import { BrokerJournal, PiWorkerBroker } from '../src/worker-broker.ts';
import { createRedactor, createViewSink, END_MARKER, followView, openView, renderEvent, viewDirectory, viewPath } from '../src/view.ts';

// These are made-up values for the tests. None of them is a real credential.
const FAKE_GATEWAY_KEY = 'fake-gateway-key-0123456789';
const FAKE_GITHUB = 'ghp_FAKEFAKEFAKEFAKEFAKE0123456789';
const FAKE_LEASE = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789AbCdEf';
const temp = (t: { after(fn: () => void): void }) => { const dir = realpathSync(mkdtempSync(join(tmpdir(), 'hc-view-'))); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };

test('redaction removes known secrets and common token shapes', () => {
  const redact = createRedactor(() => [FAKE_GATEWAY_KEY]);
  const samples = [`key is ${FAKE_GATEWAY_KEY} ok`, `Authorization: Bearer ${FAKE_LEASE}`, `curl -H "Authorization: token ${FAKE_GITHUB}"`, `export HC_PI_GITHUB_TOKEN=${FAKE_GITHUB}`,
    `apiKey: "${FAKE_LEASE}"`, `models.json has ${FAKE_LEASE} inside`, 'sk-fakefakefakefake1234'];
  for (const sample of samples) {
    const out = redact(sample);
    for (const secret of [FAKE_GATEWAY_KEY, FAKE_GITHUB, FAKE_LEASE, 'sk-fakefakefakefake1234']) assert.ok(!out.includes(secret), `leaked in: ${out}`);
    assert.match(out, /\[redacted\]/);
  }
  // Ordinary text, short words and git hashes stay readable.
  assert.equal(redact('commit 0123456789abcdef0123456789abcdef01234567 fixed the bug'), 'commit 0123456789abcdef0123456789abcdef01234567 fixed the bug');
  // A failing secret source never lets the text through unredacted by pattern.
  assert.ok(!createRedactor(() => { throw new Error('boom'); })(`Bearer ${FAKE_LEASE}`).includes(FAKE_LEASE));
});

test('sink redacts before anything is written, including secrets inside tool results', async t => {
  const stateRoot = temp(t), redact = createRedactor(() => [FAKE_GATEWAY_KEY]);
  const sink = createViewSink({ stateRoot, taskId: 'task-1', redact });
  sink.event({ type: 'tool_execution_end', toolName: 'bash', isError: false, result: { content: [{ type: 'text', text: `HC_PI_GATEWAY_KEY=${FAKE_GATEWAY_KEY} and ${FAKE_GITHUB} and ${FAKE_LEASE}` }] } });
  sink.event({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: `my token: Bearer ${FAKE_LEASE}` }] } });
  sink.line(`failed: ${FAKE_GATEWAY_KEY}`);
  await sink.end();
  const text = readFileSync(viewPath(stateRoot, 'task-1'), 'utf8');
  for (const secret of [FAKE_GATEWAY_KEY, FAKE_GITHUB, FAKE_LEASE]) assert.ok(!text.includes(secret));
  assert.match(text, /tool bash ok/); assert.match(text, /model: my token/); assert.ok(text.trimEnd().endsWith(END_MARKER));
  assert.equal(statSync(viewPath(stateRoot, 'task-1')).mode & 0o777, 0o600);
  assert.equal(statSync(viewDirectory(stateRoot)).mode & 0o777, 0o700);
});

test('events render as short lines and unknown events render nothing', () => {
  assert.deepEqual(renderEvent({ type: 'tool_execution_start', toolName: 'bash', args: { command: 'npm test' } }), ['tool bash: {"command":"npm test"}']);
  assert.deepEqual(renderEvent({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'rate limited' } }), ['model error: rate limited']);
  assert.deepEqual(renderEvent({ type: 'message_end', message: { role: 'user', content: 'x' } }), []);
  assert.deepEqual(renderEvent({ type: 'something_new' }), []);
  assert.ok(renderEvent({ type: 'tool_execution_end', toolName: 'read', result: 'x'.repeat(5000) })[0]!.length < 450);
});

test('a new attempt replaces the previous view, so a viewer never sees an old end marker', async t => {
  const stateRoot = temp(t);
  const first = createViewSink({ stateRoot, taskId: 'again', redact: x => x }); first.line('attempt 1'); await first.end();
  const second = createViewSink({ stateRoot, taskId: 'again', redact: x => x }); second.line('attempt 2'); await sleep(50);
  const text = readFileSync(viewPath(stateRoot, 'again'), 'utf8');
  assert.match(text, /attempt 2/); assert.ok(!text.includes('attempt 1')); assert.ok(!text.includes(END_MARKER));
});

test('a view that cannot write never throws and never waits', async t => {
  const stateRoot = temp(t); const logged: string[] = [];
  writeFileSync(join(stateRoot, 'view'), 'a file where the directory should be');
  const sink = createViewSink({ stateRoot, taskId: 'task-2', redact: x => x, log: line => logged.push(line) });
  const started = Date.now();
  for (let i = 0; i < 5000; i++) sink.line(`line ${i}`);
  sink.event({ type: 'tool_execution_start', toolName: 'bash', args: {} });
  await sink.end();
  assert.ok(Date.now() - started < 2000);
  assert.equal(logged.length, 1, 'failure is logged once');
  // A throwing logger, a throwing redactor and a malformed event are also swallowed.
  const hostile = createViewSink({ stateRoot, taskId: 'task-3', redact: () => { throw new Error('redactor'); }, log: () => { throw new Error('logger'); } });
  hostile.line('x'); hostile.event({ type: 'tool_execution_start', args: { toJSON() { throw new Error('bad'); } } } as never); await hostile.end();
  // An invalid task ID disables the view instead of escaping the view directory.
  const bad = createViewSink({ stateRoot, taskId: '../evil', redact: x => x }); bad.line('x'); await bad.end();
  assert.ok(!existsSync(join(stateRoot, '..', 'evil.log')));
});

test('the queue is bounded while the disk is slow', async t => {
  const stateRoot = temp(t); const sink = createViewSink({ stateRoot, taskId: 'busy', redact: x => x });
  for (let i = 0; i < 100_000; i++) sink.line(`line ${i}`);
  await sink.end();
  const lines = readFileSync(viewPath(stateRoot, 'busy'), 'utf8').split('\n');
  assert.ok(lines.length < 2000); assert.ok(lines.includes(END_MARKER));
});

test('view command is argv only, validated, and a missing program is harmless', async t => {
  const stateRoot = temp(t), logged: string[] = [], out = join(stateRoot, 'out.txt');
  openView(['/definitely/not/a/program', '{task}'], 'task-4', line => logged.push(line));
  openView(['/bin/echo', '{task}'], '../bad;rm -rf x', line => logged.push(line));
  openView([process.execPath, '-e', 'require("fs").writeFileSync(process.argv[1], process.argv[2])', out, 'id={task};echo hacked'], 'task-5', line => logged.push(line));
  openView(undefined, 'task-6'); openView([], 'task-6');
  await sleep(500);
  assert.equal(readFileSync(out, 'utf8'), 'id=task-5;echo hacked', 'no shell: the text stays one argument');
  assert.ok(logged.some(line => /opener failed/.test(line)));
  assert.ok(logged.length >= 2);
});

test('the viewer only reads: it follows a read-only file to the end marker', async t => {
  const stateRoot = temp(t); mkdirSync(viewDirectory(stateRoot), { recursive: true });
  const path = viewPath(stateRoot, 'task-7'); writeFileSync(path, 'one\ntwo\n'); chmodSync(path, 0o400);
  const seen: string[] = []; const done = followView(stateRoot, 'task-7', text => seen.push(text), { pollMs: 10 });
  await sleep(50); chmodSync(path, 0o600); writeFileSync(path, `one\ntwo\n${END_MARKER}\n`); chmodSync(path, 0o400);
  assert.equal(await done, true); assert.deepEqual(seen.join('').split('\n').slice(0, 2), ['one', 'two']);
  assert.equal(await followView(stateRoot, 'missing', () => {}, { pollMs: 10, waitMs: 50 }), false);
  await assert.rejects(async () => followView(stateRoot, '../x', () => {}), /invalid task ID/);
  // Source check: the viewer module never opens a file for writing or touches stdin.
  const source = readFileSync(fileURLToPath(new URL('../src/view.ts', import.meta.url)), 'utf8');
  const viewer = source.slice(source.indexOf('export async function followView'));
  assert.ok(!/stdin|writeFile|appendFile|openSync\([^)]*'[wa]|net\b|connect\(/.test(viewer));
});

test('the view directory is not in any sandbox mount of the worker', { skip: process.platform !== 'linux' }, async t => {
  const stateRoot = temp(t);
  const attempt = join(stateRoot, 'attempts', 'h', 'attempt-1-fence-1'), lease = join(stateRoot, 'leases', 'x');
  for (const dir of [join(attempt, 'repo'), join(attempt, 'pi-session'), lease, viewDirectory(stateRoot)]) mkdirSync(dir, { recursive: true });
  const confined = await confine({ executable: process.execPath, args: ['pi'], cwd: join(attempt, 'repo'), writable: [join(attempt, 'repo'), join(attempt, 'pi-session')] },
    { proxyBaseUrl: null, readOnly: [process.execPath.replace(/\/bin\/node$/, '')], writable: [lease] });
  const mounts = confined.args.flatMap((arg, index) => ['--bind', '--ro-bind'].includes(confined.args[index - 1] ?? '') ? [arg] : []);
  assert.ok(mounts.length > 0);
  for (const mount of mounts) {
    const covers = (path: string) => path === mount || path.startsWith(`${mount}/`);
    assert.ok(!covers(viewDirectory(stateRoot)) && !covers(viewPath(stateRoot, 'task-1')), `mount ${mount} exposes the view`);
  }
  await confined.dispose();
});

test('a throwing observer does not stop the worker, and events reach a working one', async t => {
  const dir = temp(t); const journal = new BrokerJournal(join(dir, 'broker.sqlite')); t.after(() => journal.close());
  const fixture = fileURLToPath(new URL('./fixtures/mock-pi-rpc.ts', import.meta.url));
  const lease: Lease = { taskId: 'view-task', workerId: 'w', stage: 'implement', fence: 1, token: 'opaque', until: Date.now() + 30_000 };
  const control = { heartbeat: (current: Lease) => current, finish: () => undefined, cancel: () => undefined };
  const run = async (onEvent: (record: unknown) => void, name: string) => {
    const launcher = createPiProcessLauncher({ executable: process.execPath, executableArgs: [fixture], env: { PATH: process.env.PATH ?? '' }, onEvent });
    const broker = new PiWorkerBroker(control, journal, join(dir, name), launcher, async () => ({ trusted: true, outcome: { kind: 'success', evidenceRef: 'v:1' } }), 5000, 1000);
    return broker.run({ ...lease, fence: name === 'a' ? 1 : 2 }, 1, 'synthetic prompt');
  };
  assert.equal((await run(() => { throw new Error('observer failed'); }, 'a')).trusted, true);
  const types: unknown[] = [];
  assert.equal((await run(record => types.push((record as { type: string }).type), 'b')).trusted, true);
  assert.ok(types.includes('agent_settled'));
});
