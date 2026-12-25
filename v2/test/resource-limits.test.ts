import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { validLimits, type ResourceLimits } from '../src/resource-limits.ts';
import { confine, sandboxAvailable } from '../src/sandbox.ts';
import { runChecks, type Check } from '../src/verify.ts';

const available = sandboxAvailable() || process.env.HC_REQUIRE_SANDBOX === '1';
const skip = available ? false : 'no enforceable sandbox on this host';
const mac = process.platform === 'darwin';
const node = process.execPath;
const base: ResourceLimits = { memoryMb: 300, processes: 40, cpuPercent: 200, diskMb: 50 };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** Each script exits 0 only if nothing stopped it. */
async function confinedRun(script: string, limits = base) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'hc-limits-')));
  const confined = await confine({ executable: node, args: ['-e', script], cwd, writable: [cwd] },
    { proxyBaseUrl: null, readOnly: [node], writable: [], limits });
  try {
    const child = spawn(confined.executable, confined.args, { cwd, detached: true, stdio: 'ignore', env: { PATH: '/usr/bin:/bin', ...confined.env } });
    const exited = new Promise<number | null>(resolve => child.once('exit', code => resolve(code)));
    const supervision = confined.supervise(child.pid!);
    const code = await exited;
    await supervision.stop();
    return { code, reason: supervision.reason() };
  } finally { await confined.dispose(); await rm(cwd, { recursive: true, force: true }); }
}

test('a command within its limits is left alone', { skip }, async () => {
  assert.deepEqual(await confinedRun('setTimeout(()=>{},1500)'), { code: 0, reason: null });
});

test('a memory hog is stopped', { skip }, async () => {
  const result = await confinedRun('const a=[];const t=setInterval(()=>{if(a.length<30)a.push(Buffer.alloc(20<<20,1));else{clearInterval(t);setTimeout(()=>a.length,4000)}},20)');
  assert.notEqual(result.code, 0);
  if (mac) assert.match(result.reason!, /300 MB of memory/);
});

test('memory is counted across child processes', { skip }, async () => {
  const child = 'const b=Buffer.alloc(120<<20,1);setTimeout(()=>b.length,4000)';
  const result = await confinedRun(`let bad=0,n=4;for(let i=0;i<4;i++)require('child_process').spawn(process.execPath,['-e',${JSON.stringify(child)}]).on('exit',c=>{if(c!==0)bad=1;if(!--n)process.exit(bad)})`);
  assert.notEqual(result.code, 0);
  if (mac) assert.match(result.reason!, /300 MB of memory/);
});

test('a process flood is stopped', { skip }, async () => {
  const result = await confinedRun(`let bad=0;for(let i=0;i<60;i++){try{require('child_process').spawn('/bin/sleep',['4']).on('error',()=>{bad=1})}catch{bad=1}}setTimeout(()=>process.exit(bad),4500)`);
  assert.notEqual(result.code, 0);
  if (mac) assert.match(result.reason!, /40 processes/);
});

test('a disk filler is stopped', { skip }, async () => {
  const result = await confinedRun(`let i=0;setInterval(()=>{if(i<8)require('fs').writeFileSync('f'+i++,Buffer.alloc(10<<20,1))},20);setTimeout(()=>process.exit(0),5000)`);
  assert.match(result.reason!, /50 MB of disk/);
  assert.notEqual(result.code, 0);
});

test('invalid limits are refused', () => {
  for (const value of [0, -1, 1.5, Number.NaN, Infinity]) assert.throws(() => validLimits({ ...base, memoryMb: value }), /invalid resource limit/);
});

test('checks are refused before running when names are empty or duplicated', async () => {
  const options = { repository: '', revision: '', stateRoot: '', env: {}, readOnly: [] };
  const check = (name: string): Check => ({ name, command: [node, '-e', ''] });
  await assert.rejects(runChecks({ ...options, checks: [check('')] }), /needs a name/);
  await assert.rejects(runChecks({ ...options, checks: [check('   ')] }), /needs a name/);
  await assert.rejects(runChecks({ ...options, checks: [check('same'), check('same')] }), /duplicate check name/);
});

test('checks run the exact candidate without network and cannot affect the host', { skip }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'hc-verify-')));
  const server = createServer(socket => socket.destroy());
  try {
    const repository = join(root, 'repo'), stateRoot = join(root, 'state'), secret = join(root, 'secret.txt'), outside = join(root, 'planted');
    await mkdir(repository); await mkdir(stateRoot); await writeFile(secret, 'secret-value');
    const git = (...args: string[]) => execFileSync('git', ['-C', repository, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' }).trim();
    git('init', '-q');
    await writeFile(join(repository, 'probe.cjs'), `const fs=require('fs'),bad=[];
try{fs.readFileSync(${JSON.stringify(secret)});bad.push('read')}catch{}
try{fs.writeFileSync(${JSON.stringify(outside)},'x');bad.push('write')}catch{}
const done=()=>{console.log('bad='+bad);process.exit(bad.length)};
require('net').connect(Number(process.argv[2]),'127.0.0.1').on('connect',()=>{bad.push('net');done()}).on('error',done);`);
    await writeFile(join(repository, 'value.txt'), 'committed');
    git('add', '.'); git('commit', '-qm', 'candidate');
    const revision = git('rev-parse', 'HEAD');
    await writeFile(join(repository, 'value.txt'), 'uncommitted');
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = String((server.address() as { port: number }).port);
    const run = (checks: Check[], timeoutMs = 20_000) => runChecks({ repository, revision, checks, stateRoot,
      env: { PATH: '/usr/bin:/bin' }, readOnly: [node], limits: { ...base, memoryMb: 1000 }, timeoutMs });
    const isCommitted = "if(require('fs').readFileSync('value.txt','utf8')!=='committed')process.exit(1);";

    const good = await run([
      { name: 'hostile', command: [node, 'probe.cjs', port] },
      { name: 'exact revision', command: [node, '-e', `${isCommitted}require('fs').writeFileSync('value.txt','changed')`] },
      { name: 'fresh checkout', command: [node, '-e', isCommitted] },
    ]);
    assert.deepEqual(good.results.map(result => result.exitCode), [0, 0, 0], JSON.stringify(good));
    assert.equal(good.passed, true);
    assert.equal(existsSync(outside), false);

    const failed = await run([{ name: 'ok', command: [node, '-e', ''] }, { name: 'fails', command: [node, '-e', 'process.exit(3)'] }]);
    assert.equal(failed.passed, false);
    assert.equal(failed.results[1]!.exitCode, 3);

    const slow = await run([{ name: 'slow', command: [node, '-e', 'setInterval(()=>{},1000)'] }], 1500);
    assert.equal(slow.passed, false);
    assert.match(slow.results[0]!.reason!, /time limit/);

    // A detached process in its own session keeps the output pipe open after the check ends.
    const began = Date.now();
    const leaked = await run([{ name: 'leak', command: [node, '-e', "const c=require('child_process').spawn('/bin/sleep',['30'],{detached:true,stdio:'inherit'});c.unref();console.log('pid='+c.pid);setTimeout(()=>process.exit(0),1500)"] }]);
    assert.ok(Date.now() - began < 15_000, 'a leaked process delayed the check');
    if (mac) assert.equal(alive(Number(/pid=(\d+)/.exec(leaked.results[0]!.output)![1])), false);

    await assert.rejects(run([]), /at least one check/);
  } finally { server.close(); await rm(root, { recursive: true, force: true }); }
});
