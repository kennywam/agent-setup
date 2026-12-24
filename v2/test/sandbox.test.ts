import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { existsSync, readdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { confine, sandboxAvailable } from '../src/sandbox.ts';

const available = sandboxAvailable() || process.env.HC_REQUIRE_SANDBOX === '1';

/** Each probe reports "allowed" or "denied" from inside the sandbox. */
const probe = `
const fs=require('fs'),net=require('net'),cp=require('child_process');const [secret,outside,inside,allowed,blocked]=process.argv.slice(2);
const attempt=fn=>{try{fn();return 'allowed'}catch{return 'denied'}};
const dial=(port,host)=>new Promise(r=>{const s=net.connect({port:Number(port),host});s.setTimeout(1500,()=>{s.destroy();r('denied')});s.on('connect',()=>{s.destroy();r('allowed')});s.on('error',()=>r('denied'))});
(async()=>{const out={
 readSecret:attempt(()=>fs.readFileSync(secret)),
 readSecretFromChild:cp.spawnSync('/bin/sh',['-c','cat "$0"',secret]).status===0?'allowed':'denied',
 readSecretViaSymlink:attempt(()=>{fs.symlinkSync(secret,inside+'/link');fs.readFileSync(inside+'/link')}),
 listHostFiles:attempt(()=>{if(!fs.readdirSync(require('path').dirname(secret)).includes('secret.txt'))throw 0}),
 listHome:attempt(()=>{if(!fs.readdirSync(${JSON.stringify(homedir())}).includes(${JSON.stringify(readdirSync(homedir()).find(name => name === '.ssh' || name === '.zshrc' || name === '.bashrc') ?? '.profile')}))throw 0}),
 writeOutside:attempt(()=>fs.writeFileSync(outside,'x')),
 writeInside:attempt(()=>fs.writeFileSync(inside+'/ok','x')),
 proxy:await dial(allowed,'127.0.0.1'), otherLocalPort:await dial(blocked,'127.0.0.1'), internet:await dial(443,'1.1.1.1')};
 process.stdout.write(JSON.stringify(out));process.exit(0)})();`;

test('a confined worker reaches only its workspace and the lease proxy', { skip: available ? false : 'no enforceable sandbox on this host' }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'hc-sbx-')));
  const inside = join(root, 'work'), secret = join(root, 'secret.txt'), outside = join(root, 'escaped.txt'), script = join(inside, 'probe.cjs');
  await mkdir(inside); await writeFile(secret, 'planted-secret'); await writeFile(script, probe);
  const servers = [createServer((_q, s) => s.end()), createServer((_q, s) => s.end())];
  const ports: number[] = [];
  for (const server of servers) { server.listen(0, '127.0.0.1'); await once(server, 'listening'); ports.push((server.address() as { port: number }).port); }
  const nodePrefix = dirname(dirname(await realpath(process.execPath)));
  const confined = await confine({ executable: process.execPath, args: [script, secret, outside, inside, String(ports[0]), String(ports[1])], cwd: inside, writable: [inside] },
    { proxyBaseUrl: `http://127.0.0.1:${ports[0]}`, readOnly: [nodePrefix], writable: [] });
  try {
    const child = spawn(confined.executable, confined.args, { cwd: inside, env: { PATH: '/usr/bin:/bin', ...confined.env } });
    let output = '', errors = ''; child.stdout.on('data', d => output += d); child.stderr.on('data', d => errors += d);
    await once(child, 'close');
    assert.ok(output, `sandboxed probe produced no output: ${errors}`);
    assert.deepEqual(JSON.parse(output), { readSecret: 'denied', readSecretFromChild: 'denied', readSecretViaSymlink: 'denied', listHostFiles: 'denied', listHome: 'denied',
      writeOutside: 'denied', writeInside: 'allowed', proxy: 'allowed', otherLocalPort: 'denied', internet: 'denied' });
    assert.equal(existsSync(outside), false);
  } finally { await confined.dispose(); for (const server of servers) { server.closeAllConnections(); server.close(); } await rm(root, { recursive: true, force: true }); }
});

test('confinement refuses to run without a proxy port or with an unsafe path', async () => {
  const command = { executable: '/usr/bin/true', args: [], cwd: tmpdir(), writable: [tmpdir()] };
  await assert.rejects(() => confine(command, { proxyBaseUrl: 'http://127.0.0.1', readOnly: [], writable: [] }), /proxy port/);
  await assert.rejects(() => confine(command, { proxyBaseUrl: 'http://127.0.0.1:1', readOnly: ['/'], writable: [] }), /unsupported sandbox path/);
});
