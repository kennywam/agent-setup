import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ControlPlane } from '../src/control-plane.ts';
import { sandboxAvailable } from '../src/sandbox.ts';

const skip = sandboxAvailable() || process.env.HC_REQUIRE_SANDBOX === '1' ? false : 'no enforceable sandbox on this host';
const cli = fileURLToPath(new URL('../bin/hc-pi.ts', import.meta.url));

/** Speaks Pi's RPC protocol without a model. The prompt says what to do. */
const FAKE_PI = `const fs=require('fs'),cp=require('child_process');
if(process.argv.includes('--version')){console.log('1.10.0');process.exit()}
let raw='';const say=x=>process.stdout.write(JSON.stringify(x)+'\\n');
process.stdin.on('data',d=>{raw+=d;let i;while((i=raw.indexOf('\\n'))>=0){const r=JSON.parse(raw.slice(0,i));raw=raw.slice(i+1);say({id:r.id,type:'response',command:r.type,success:true});if(r.type==='prompt')work(r.message)}});
process.stdin.on('end',()=>{if(!hang)process.exit()});let hang=false;
function work(prompt){const m=prompt.split('Task:')[1];const write=/write (\\w+)/.exec(m);
 if(/hang/.test(m)){hang=true;setInterval(()=>{},1000);return}
 if(/broke/.test(m)){say({type:'message_end',message:{role:'assistant',stopReason:'error',errorMessage:'402: more credits needed'}});return say({type:'agent_settled'})}
 if(write){fs.writeFileSync('value.txt',write[1]);cp.execFileSync('git',['commit','-qam','feat: write value'])}
 say({type:'agent_settled'})}`;

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hc-controller-')));
  const repository = join(root, 'repo'), pi = join(root, 'fake-pi.cjs'), configPath = join(root, 'config.json'), stateRoot = join(root, 'state');
  execFileSync('git', ['init', '-q', '-b', 'main', repository]);
  const git = (...args: string[]) => execFileSync('git', ['-C', repository, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' }).trim();
  writeFileSync(join(repository, 'value.txt'), 'before'); git('add', '.'); git('commit', '-qm', 'base');
  writeFileSync(pi, FAKE_PI);
  const model = { id: 'test/model', name: 'Test', contextWindow: 32768, maxTokens: 4096, costPerMillion: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, maxRequests: 5, maxOutputTokens: 5000, maxOutputTokensPerRequest: 1000 };
  const config = { stateRoot, piCommand: [process.execPath, pi], readOnly: [process.execPath, pi], path: '/usr/bin:/bin', author: { name: 'worker', email: 'worker@example.invalid' }, gatewayUrl: 'http://127.0.0.1:9/v1', gatewayKeyEnv: 'TEST_GATEWAY_KEY',
    maxWorkers: 2, maxRuntimeMinutes: 1, leaseMs: 2000, models: { test: model },
    projects: { demo: { repository, baseBranch: 'main', checks: [{ name: 'value', command: [process.execPath, '-e', "const v=require('fs').readFileSync('value.txt','utf8');console.log('value is '+v);process.exit(v==='good'?0:1)"] }] } } };
  writeFileSync(configPath, JSON.stringify(config));
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, HC_PI_CONFIG: configPath, TEST_GATEWAY_KEY: 'gateway-key-marker' };
  const command = (...args: string[]) => { const result = spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8' }); return { code: result.status, out: result.stdout.trim(), err: result.stderr.trim() }; };
  /** Resolves to the error output. */
  const background = async (...args: string[]) => { const child = spawn(process.execPath, [cli, ...args], { env }); let err = ''; child.stderr.on('data', chunk => err += chunk); await once(child, 'close'); return err; };
  const status = () => JSON.parse(command('status', '--json').out) as { controller: string; paused: boolean; tasks: { taskId: string; status: string; attempts: number; candidate: string | null; error: string | null }[] };
  const started: ChildProcess[] = [];
  const serve = async () => {
    const child = spawn(process.execPath, [cli, 'serve'], { env, stdio: ['ignore', 'pipe', 'pipe'] }); started.push(child);
    let log = ''; child.stdout.on('data', chunk => log += chunk); child.stderr.on('data', chunk => log += chunk);
    const closed = once(child, 'close');
    await until(() => log.includes('controller ready') || child.exitCode !== null, () => log);
    return { child, closed, log: () => log };
  };
  t.after(async () => { for (const child of started) if (child.exitCode === null && child.signalCode === null) { child.kill('SIGTERM'); await once(child, 'close'); } rmSync(root, { recursive: true, force: true }); });
  const submit = (id: string, prompt: string) => { const result = command('submit', id, '--project', 'demo', '--model', 'test', '--title', `Task ${id}`, '--prompt', prompt); assert.equal(result.code, 0, result.err); };
  const task = (id: string) => status().tasks.find(item => item.taskId === id)!;
  /** Only processes whose command line names this test's attempt directories. */
  const workers = () => execFileSync('/bin/ps', ['-axww', '-o', 'args='], { encoding: 'utf8', maxBuffer: 32 << 20 }).split('\n').filter(line => line.includes(join(stateRoot, 'attempts'))).length;
  return { root, stateRoot, git, command, background, status, serve, submit, task, workers };
}
async function until(check: () => unknown, detail: () => string, ms = 20_000) {
  for (const end = Date.now() + ms; !check();) { if (Date.now() > end) assert.fail(`timed out: ${detail()}`); await new Promise(resolve => setTimeout(resolve, 100)); }
}

test('submitted tasks run to a verified commit, and failed checks are reported', { skip }, async t => {
  const f = fixture(t); f.submit('good', 'write good'); f.submit('bad', 'write wrong');
  assert.equal(f.status().controller, 'stopped');
  const controller = await f.serve();
  await until(() => f.status().tasks.every(item => ['done', 'failed'].includes(item.status)), controller.log);
  assert.equal(f.task('good').status, 'done'); assert.equal(f.git('show', `${f.task('good').candidate}:value.txt`), 'good');
  assert.equal(f.task('bad').status, 'failed'); assert.equal(f.task('bad').attempts, 2); assert.match(f.task('bad').error!, /check "value" failed: exit 1\nvalue is wrong/);
  assert.equal(f.git('show', 'main:value.txt'), 'before');
  assert.equal(controller.log().includes('gateway-key-marker'), false);
  const second = await f.serve(); assert.match(second.log(), /another controller/); assert.equal(controller.child.exitCode, null);
});

test('pause holds new work and cancel kills a running worker', { skip }, async t => {
  const f = fixture(t); f.submit('stuck', 'hang'); const controller = await f.serve();
  await until(() => f.workers() > 0, controller.log);
  assert.equal(f.command('pause').code, 0); f.submit('later', 'write good');
  assert.equal(f.command('cancel', 'stuck').out, 'stuck cancelled');
  await until(() => f.workers() === 0, controller.log);
  await new Promise(resolve => setTimeout(resolve, 1200)); assert.equal(f.task('later').status, 'queued'); assert.equal(f.status().paused, true);
  f.command('resume'); await until(() => f.task('later').status === 'done', controller.log); assert.equal(f.task('stuck').status, 'cancelled');
});

test('a killed controller leaves no worker behind and its task is retried', { skip }, async t => {
  const f = fixture(t); f.submit('stuck', 'hang'); const first = await f.serve();
  await until(() => f.workers() > 0, first.log); first.child.kill('SIGKILL'); await first.closed;
  const second = await f.serve(); assert.match(second.log(), /stuck: earlier worker confirmed gone/);
  await until(() => f.task('stuck').attempts === 2 && f.workers() > 0, second.log); assert.equal(f.task('stuck').status, 'leased');
});

test('a stopped controller ends its workers and keeps the task for the next start', { skip }, async t => {
  const f = fixture(t); f.submit('stuck', 'hang'); const first = await f.serve();
  await until(() => f.workers() > 0, first.log); first.child.kill('SIGTERM'); await first.closed;
  assert.equal(first.child.exitCode, 0, first.log()); assert.equal(f.workers(), 0); assert.equal(f.status().controller, 'stopped');
  const second = await f.serve(); await until(() => f.task('stuck').attempts === 2, second.log);
});

test('a refused model request is reported and pauses new work', { skip }, async t => {
  const f = fixture(t); f.submit('unpaid', 'broke'); const controller = await f.serve();
  await until(() => f.status().paused, controller.log); assert.match(f.task('unpaid').error!, /model request failed: 402: more credits needed/);
  await until(() => f.task('unpaid').status === 'queued', controller.log); assert.equal(f.task('unpaid').attempts, 1);
});

test('two processes can create the state folder at the same moment', async t => {
  const f = fixture(t), template = join(f.root, 'template.sqlite'); new ControlPlane(template).close();
  const source = new DatabaseSync(template), schema = (source.prepare('SELECT sql FROM sqlite_master WHERE sql IS NOT NULL').all() as { sql: string }[]).map(row => row.sql).join(';\n'); source.close();
  mkdirSync(f.stateRoot); const first = new DatabaseSync(join(f.stateRoot, 'control.sqlite')); first.exec('PRAGMA journal_mode=WAL; BEGIN IMMEDIATE;');
  // The command reads an empty database, then waits for the lock while the first process creates the schema.
  const second = f.background('submit', 'one', '--project', 'demo', '--model', 'test', '--title', 'x', '--prompt', 'x');
  await new Promise(resolve => setTimeout(resolve, 1500)); first.exec(`${schema}; PRAGMA user_version=4; COMMIT;`); first.close();
  assert.equal(await second, ''); assert.equal(f.status().tasks.length, 1);
});

test('commands refuse unknown or conflicting work', t => {
  const f = fixture(t); f.submit('one', 'write good'); f.submit('one', 'write good');
  assert.match(f.command('submit', 'one', '--project', 'demo', '--model', 'test', '--title', 'Task one', '--prompt', 'other').err, /already exists/);
  assert.match(f.command('submit', 'two', '--project', 'toString', '--model', 'test', '--title', 'x', '--prompt', 'x').err, /unknown project/);
  assert.match(f.command('cancel', 'missing').err, /unknown task/); assert.equal(f.status().tasks.length, 1);
});
