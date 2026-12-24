import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { collectCandidate, prepareWorkspace } from '../src/workspace.ts';

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], { cwd, encoding: 'utf8' }).trim();
function repository(t: { after(fn: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), 'hc-workspace-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'source'); execFileSync('git', ['init', '-q', source]);
  writeFileSync(join(source, 'a.txt'), 'one\n'); git(source, 'add', '.'); git(source, 'commit', '-qm', 'base');
  return { root, source, base: git(source, 'rev-parse', 'HEAD') };
}

test('attempts get independent clones and only a descendant commit is collected', async t => {
  const { root, source, base } = repository(t); const one = join(root, 'one'), two = join(root, 'two');
  await prepareWorkspace(source, base, one); await prepareWorkspace(source, base, two);
  assert.equal(git(one, 'remote'), ''); assert.equal(existsSync(join(one, '.git', 'objects', 'info', 'alternates')), false);
  await assert.rejects(() => collectCandidate(one, source, base, 'refs/hc-attempts/one'), /no commit/);
  writeFileSync(join(one, 'a.txt'), 'two\n'); git(one, 'commit', '-qam', 'change');
  const candidate = await collectCandidate(one, source, base, 'refs/hc-attempts/one');
  assert.equal(candidate, git(one, 'rev-parse', 'HEAD')); assert.equal(git(two, 'rev-parse', 'HEAD'), base);
  git(two, 'checkout', '-q', '--orphan', 'unrelated'); git(two, 'commit', '-qm', 'unrelated');
  await assert.rejects(() => collectCandidate(two, source, base, 'refs/hc-attempts/two'));
  await assert.rejects(() => prepareWorkspace(source, base, one), /already exists/);
});

test('collecting a commit never runs hooks or config planted by the worker', async t => {
  const { root, source, base } = repository(t); const work = join(root, 'work'), marker = join(root, 'executed');
  await prepareWorkspace(source, base, work); writeFileSync(join(work, 'b.txt'), 'x'); git(work, 'add', '.'); git(work, 'commit', '-qm', 'change');
  const payload = join(root, 'payload.sh'); writeFileSync(payload, `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
  for (const key of ['core.fsmonitor', 'uploadpack.packObjectsHook', 'core.sshCommand', 'core.pager']) git(work, 'config', key, payload);
  for (const hook of ['post-checkout', 'reference-transaction', 'pre-push']) writeFileSync(join(work, '.git', 'hooks', hook), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
  await collectCandidate(work, source, base, 'refs/hc-attempts/hostile');
  assert.equal(existsSync(marker), false);
});
