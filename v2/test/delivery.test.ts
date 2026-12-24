import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ControlPlane, type Lease, type Stage } from '../src/control-plane.ts';
import { createPublishingVerifier, mergeAuthorized, publishCandidate, type DeliveryTarget } from '../src/delivery.ts';
import { EvidenceStore } from '../src/evidence-store.ts';
import { GitHub } from '../src/github.ts';
import { checkoutPath } from '../src/pi-worker.ts';
import { sandboxAvailable } from '../src/sandbox.ts';
import { prepareWorkspace } from '../src/workspace.ts';

const REPO = 'example/project', TOKEN = 'github-token-marker';
type Pull = { number: number; state: string; merged_at: string | null; merge_commit_sha: string | null; head: { sha: string; ref: string; repo: { full_name: string } }; base: { ref: string; repo: { full_name: string } }; body: string };

/** A scripted GitHub API over a real bare repository. `drop` loses one response, before or after the effect. */
async function fixture(t: TestContext, stage: Stage = 'implement', settleMs = 0) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hc-delivery-'))); t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = join(root, 'remote.git'), local = join(root, 'local');
  execFileSync('git', ['init', '-q', '--bare', remote]); execFileSync('git', ['init', '-q', '-b', 'main', local]);
  const git = (...args: string[]) => execFileSync('git', ['-C', local, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
  const commit = (parent: string, file: string, content: string) => {
    git('checkout', '-q', '--detach', parent); mkdirSync(dirname(join(local, file)), { recursive: true }); writeFileSync(join(local, file), content);
    git('add', '.'); git('commit', '-qm', `change ${file}`); return git('rev-parse', 'HEAD');
  };
  writeFileSync(join(local, 'value.txt'), 'before'); git('add', '.'); git('commit', '-qm', 'base'); const base = git('rev-parse', 'HEAD');
  const remoteRef = (branch: string) => git('ls-remote', remote, `refs/heads/${branch}`).split('\t')[0] || null;

  const state = {
    pulls: [] as Pull[], writes: [] as string[], drop: null as null | { path: RegExp; when: 'before' | 'after' }, onRequest: (_method: string, _path: string) => {},
    rules: [{ type: 'required_status_checks', ruleset_id: 7, parameters: { strict_required_status_checks_policy: true, required_status_checks: [{ context: 'test' }] } }] as object[],
    ruleset: { enforcement: 'active', current_user_can_bypass: 'never' }, checks: {} as Record<string, object[]>, refuse: 0,
  };
  const repo = { full_name: REPO };
  const server = createServer((request, response) => {
    let raw = ''; request.on('data', chunk => raw += chunk); request.on('end', () => {
      const url = new URL(request.url!, 'http://x'), path = url.pathname.replace(`/repos/${REPO}`, ''), method = request.method!;
      assert.equal(request.headers.authorization, `Bearer ${TOKEN}`);
      state.onRequest(method, path);
      const drop = method !== 'GET' && state.drop?.path.test(path) ? state.drop.when : null;
      if (drop) state.drop = null;
      if (drop === 'before') return request.socket.destroy();
      const send = (status: number, body: unknown) => { if (drop === 'after') return request.socket.destroy(); response.writeHead(status); response.end(JSON.stringify(body)); };
      if (method !== 'GET') { state.writes.push(`${method} ${path}`); if (state.refuse) return send(state.refuse, { message: 'refused' }); }
      const pull = state.pulls.find(item => path.startsWith(`/pulls/${item.number}`));
      if (method === 'GET' && path === '/pulls') return send(200, state.pulls.filter(item => `example:${item.head.ref}` === url.searchParams.get('head') && item.base.ref === url.searchParams.get('base')));
      if (method === 'POST' && path === '/pulls') {
        const input = JSON.parse(raw);
        if (state.pulls.some(item => item.state === 'open' && item.head.ref === input.head)) return send(422, { message: 'already exists' });
        const created: Pull = { number: state.pulls.length + 1, state: 'open', merged_at: null, merge_commit_sha: null, head: { sha: remoteRef(input.head)!, ref: input.head, repo }, base: { ref: input.base, repo }, body: input.body };
        state.pulls.push(created); return send(201, created);
      }
      if (method === 'PUT' && pull) {
        if (JSON.parse(raw).sha !== pull.head.sha) return send(409, { message: 'Head branch was modified' });
        Object.assign(pull, { state: 'closed', merged_at: 'now', merge_commit_sha: 'c'.repeat(40) }); return send(200, { merged: true, sha: 'c'.repeat(40) });
      }
      if (pull) return send(200, pull);
      if (path === '/rules/branches/main') return send(200, state.rules);
      if (path === '/rulesets/7') return send(200, state.ruleset);
      if (path.endsWith('/check-runs')) return send(200, { check_runs: state.checks[url.searchParams.get('check_name')!] ?? [] });
      send(404, {});
    });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => { server.closeAllConnections(); server.close(); });

  const control = new ControlPlane(join(root, 'control.sqlite')); t.after(() => control.close());
  const evidence = new EvidenceStore(join(root, 'evidence.sqlite'), { isCurrent: (id, _repo, attempt, fence) => control.isLeaseCurrent(id, fence, attempt) }); t.after(() => evidence.close());
  const worker = control.registerWorker('worker-a', [stage]); control.submitGraph([{ id: 'task-1', stage }]);
  const lease = control.claim(worker, stage, 60_000)!;
  const github = new GitHub({ token: () => TOKEN, apiUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, gitUrl: () => remote, timeoutMs: 10_000, settleMs });
  const options = { control, github, pollMs: 20, resolveMs: 5000 };
  const target: DeliveryTarget = { repository: local, revision: base, repositoryId: REPO, baseBranch: 'main', branch: 'hc/task-1', title: 'Change value', body: 'Synthetic' };
  return { root, remote, local, git, commit, base, remoteRef, state, control, evidence, lease, github, options, target };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

test('publishing pushes the exact commit, opens one pull request and can be repeated', async t => {
  const f = await fixture(t), candidate = f.commit(f.base, 'value.txt', 'after');
  assert.deepEqual(await publishCandidate(f.options, f.lease, f.target, candidate), { pullRequest: 1 });
  assert.deepEqual(await publishCandidate(f.options, f.lease, f.target, candidate), { pullRequest: 1 });
  assert.equal(f.remoteRef('hc/task-1'), candidate); assert.deepEqual(f.state.writes, ['POST /pulls']);
  for (const file of readdirSync(f.root).filter(name => name.includes('.sqlite'))) assert.equal(readFileSync(join(f.root, file)).includes(TOKEN), false);
});

for (const when of ['before', 'after'] as const) test(`a pull request response lost ${when} the effect never creates a duplicate`, async t => {
  const f = await fixture(t), candidate = f.commit(f.base, 'value.txt', 'after');
  f.state.drop = { path: /^\/pulls$/, when };
  assert.deepEqual(await publishCandidate(f.options, f.lease, f.target, candidate), { pullRequest: 1 });
  assert.equal(f.state.pulls.length, 1); assert.equal(f.state.writes.length, 1);
});

test('"not found" is not trusted while a lost request could still take effect', async t => {
  const f = await fixture(t, 'implement', 60_000), candidate = f.commit(f.base, 'value.txt', 'after');
  f.state.drop = { path: /^\/pulls$/, when: 'before' };
  await assert.rejects(publishCandidate({ ...f.options, resolveMs: 200 }, f.lease, f.target, candidate), /still unresolved/);
  assert.equal(f.state.writes.length, 0);
});

test('a push that landed before a crash is recognised instead of sent again', async t => {
  const f = await fixture(t), candidate = f.commit(f.base, 'value.txt', 'after');
  const identity = { repositoryId: REPO, targetResource: 'refs/heads/hc/task-1', operationType: 'git-push', logicalActionId: candidate };
  const hash = createHash('sha256').update(JSON.stringify({ ref: identity.targetResource, candidate })).digest('hex');
  f.control.prepareExternalOperation(f.lease, identity, hash, { candidateSha: candidate, baseSha: f.base }); f.control.markExternalOperationInFlight(f.lease, identity);
  f.git('push', '-q', f.remote, `${candidate}:refs/heads/hc/task-1`);
  await publishCandidate(f.options, f.lease, f.target, candidate);
  assert.deepEqual(f.control.externalOperationEvents('task-1', identity).map(item => (item as { event: string }).event), ['prepared', 'dispatch_committed', 'reconciled_effect_found']);
});

test('publishing never overwrites other work, leaves hc/* or ships CI changes', async t => {
  const f = await fixture(t), other = f.commit(f.base, 'other.txt', 'someone else'), candidate = f.commit(f.base, 'value.txt', 'after');
  f.git('push', '-q', f.remote, `${other}:refs/heads/hc/task-1`);
  await assert.rejects(publishCandidate(f.options, f.lease, f.target, candidate), /push_rejected/);
  assert.equal(f.remoteRef('hc/task-1'), other);
  for (const branch of ['main', 'hc/../main', 'hc/a:refs/heads/main']) await assert.rejects(publishCandidate(f.options, f.lease, { ...f.target, branch }, candidate), /hc\/\*/);
  const workflow = f.commit(f.base, '.github/workflows/ci.yml', 'on: push');
  await assert.rejects(publishCandidate(f.options, f.lease, { ...f.target, branch: 'hc/task-2' }, workflow), /\.github/);
  // Changed and reverted would still be in the pushed history.
  const reverted = f.commit(workflow, '.github/workflows/ci.yml', 'x'); f.git('rm', '-q', '.github/workflows/ci.yml'); f.git('commit', '-qm', 'revert'); assert.notEqual(reverted, workflow);
  await assert.rejects(publishCandidate(f.options, f.lease, { ...f.target, branch: 'hc/task-2' }, f.git('rev-parse', 'HEAD')), /\.github/);
  assert.equal(f.remoteRef('hc/task-2'), null); assert.equal(f.state.writes.length, 0);
});

test('a refused pull request stays retryable for credentials and does not leak the token', async t => {
  const f = await fixture(t), candidate = f.commit(f.base, 'value.txt', 'after');
  f.state.refuse = 403;
  await assert.rejects(publishCandidate({ ...f.options, resolveMs: 100 }, f.lease, f.target, candidate), (error: Error) => /unresolved/.test(error.message) && !String(error.stack).includes(TOKEN));
  f.state.refuse = 0; assert.deepEqual(await publishCandidate(f.options, f.lease, f.target, candidate), { pullRequest: 1 });
});

async function mergeable(t: TestContext) {
  const f = await fixture(t, 'merge'), revision = f.commit(f.base, 'value.txt', 'after');
  const repo = { full_name: REPO };
  f.state.pulls.push({ number: 1, state: 'open', merged_at: null, merge_commit_sha: 'd'.repeat(40), head: { sha: revision, ref: 'hc/task-1', repo }, base: { ref: 'main', repo }, body: '' });
  const roles = Object.fromEntries((['controller', 'reviewer', 'ci', 'operator'] as const).map(role => [role, f.evidence.registerVerifier(role, role)]));
  f.evidence.setTaskRevision('task-1', REPO, revision, roles.controller!);
  const record = (evidenceType: 'review' | 'ci' | 'authorization', outcome: 'passed' | 'failed', dependencies: string[] = []) => f.evidence.record({ taskId: 'task-1', repositoryId: REPO, revision, attempt: 1, leaseFence: f.lease.fence,
    evidenceType, outcome, dependencies, credential: roles[{ review: 'reviewer', ci: 'ci', authorization: 'operator' }[evidenceType]]! }).evidenceId;
  const authorize = () => record('authorization', 'passed', [record('review', 'passed'), record('ci', 'passed')]);
  const merge = (lease: Lease = f.lease) => mergeAuthorized({ ...f.options, evidence: f.evidence }, lease, { repositoryId: REPO, pullRequest: 1, revision, baseBranch: 'main' });
  return { ...f, revision, record, authorize, merge };
}
const puts = (f: Fixture) => f.state.writes.filter(item => item.startsWith('PUT')).length;

test('an authorized revision is merged exactly once', async t => {
  const f = await mergeable(t); f.authorize();
  assert.deepEqual(await f.merge(), { mergeCommit: 'c'.repeat(40) }); assert.deepEqual(await f.merge(), { mergeCommit: 'c'.repeat(40) });
  assert.equal(puts(f), 1);
});

for (const when of ['before', 'after'] as const) test(`a merge response lost ${when} the effect is resolved without merging twice`, async t => {
  const f = await mergeable(t); f.authorize(); f.state.drop = { path: /merge$/, when };
  assert.deepEqual(await f.merge(), { mergeCommit: 'c'.repeat(40) }); assert.equal(puts(f), 1);
});

test('nothing is sent without authorization, enforced checks or the exact open revision', async t => {
  const f = await mergeable(t);
  await assert.rejects(f.merge(), /lacks current merge authorization/);
  f.authorize();
  const pull = f.state.pulls[0]!, rules = f.state.rules;
  const cases: [string, () => void, () => void, RegExp][] = [
    ['no rules', () => { f.state.rules = []; }, () => { f.state.rules = rules; }, /does not enforce/],
    ['base may be stale', () => { f.state.rules = [{ type: 'required_status_checks', ruleset_id: 7, parameters: { strict_required_status_checks_policy: false, required_status_checks: [{ context: 'test' }] } }]; }, () => { f.state.rules = rules; }, /does not enforce/],
    ['credential can bypass', () => { f.state.ruleset.current_user_can_bypass = 'always'; }, () => { f.state.ruleset.current_user_can_bypass = 'never'; }, /does not enforce/],
    ['head moved', () => { pull.head.sha = f.base; }, () => { pull.head.sha = f.revision; }, /not the authorized revision/],
    ['fork', () => { pull.head.repo = { full_name: 'other/project' }; }, () => { pull.head.repo = { full_name: REPO }; }, /approved base/],
    ['other base', () => { pull.base.ref = 'release'; }, () => { pull.base.ref = 'main'; }, /approved base/],
    ['closed', () => { pull.state = 'closed'; }, () => { pull.state = 'open'; }, /not open/],
  ];
  for (const [name, change, restore, expected] of cases) { change(); await assert.rejects(f.merge(), expected, name); restore(); }
  assert.equal(puts(f), 0);
  // A review that fails while the preflight reads are running still stops the merge.
  f.state.onRequest = (_method, path) => { if (path === '/rulesets/7') { f.state.onRequest = () => {}; f.record('review', 'failed'); } };
  await assert.rejects(f.merge(), /unresolved failed verification/); assert.equal(puts(f), 0);
  await assert.rejects(f.merge({ ...f.lease, stage: 'implement' }), /merge-stage lease/);
});

test('a head that moves after the preflight is refused by GitHub and not reported as merged', async t => {
  const f = await mergeable(t); f.authorize();
  f.state.onRequest = method => { if (method === 'PUT') f.state.pulls[0]!.head.sha = f.base; };
  await assert.rejects(f.merge(), /refused the merge with 409/); assert.equal(f.state.pulls[0]!.merged_at, null);
});

test('CI evidence needs every named check to succeed on the exact commit', async t => {
  const f = await fixture(t), done = (conclusion: string) => ({ status: 'completed', conclusion });
  f.state.checks = { a: [done('success')] };
  assert.equal(await f.github.ciOutcome(REPO, f.base, ['a']), 'passed'); assert.equal(await f.github.ciOutcome(REPO, f.base, ['a', 'missing']), 'pending');
  for (const conclusion of ['failure', 'skipped', 'cancelled']) { f.state.checks.b = [done('success'), done(conclusion)]; assert.equal(await f.github.ciOutcome(REPO, f.base, ['a', 'b']), 'failed'); }
  await assert.rejects(f.github.ciOutcome(REPO, f.base, []), /named checks/);
});

test('the verify step publishes only a commit whose sandboxed checks passed', { skip: sandboxAvailable() || process.env.HC_REQUIRE_SANDBOX === '1' ? false : 'no enforceable sandbox on this host' }, async t => {
  const f = await fixture(t), stateRoot = join(f.root, 'state'); mkdirSync(stateRoot);
  const verify = createPublishingVerifier({ ...f.options, github: () => f.github, evidence: f.evidence, controller: f.evidence.registerVerifier('controller', 'controller'), tester: f.evidence.registerVerifier('tester', 'tester'), target: () => f.target,
    checks: () => [{ name: 'value', command: [process.execPath, '-e', "process.exit(require('fs').readFileSync('value.txt','utf8')==='after'?0:1)"] }], stateRoot, env: { PATH: '/usr/bin:/bin' }, readOnly: [process.execPath] });
  const attempt = async (name: string, content: string) => {
    const path = join(f.root, name); mkdirSync(path); const checkout = checkoutPath(path); await prepareWorkspace(f.local, f.base, checkout); writeFileSync(join(checkout, 'value.txt'), content);
    execFileSync('git', ['-C', checkout, '-c', 'user.name=w', '-c', 'user.email=w@example.invalid', 'commit', '-qam', 'work']); return path;
  };
  const bad = await verify(f.lease, await attempt('bad', 'wrong'));
  assert.deepEqual(bad, { trusted: true, outcome: { kind: 'failure', retryable: true } }); assert.equal(f.remoteRef('hc/task-1'), null); assert.equal(f.state.writes.length, 0);
  f.git('update-ref', '-d', `refs/hc-attempts/task-1-${f.lease.fence}`);
  const good = await verify(f.lease, await attempt('good', 'after'));
  assert.equal(good.outcome.kind, 'success'); assert.equal(f.git('show', `${f.git('ls-remote', f.remote, 'refs/heads/hc/task-1').split('\t')[0]}:value.txt`), 'after'); assert.equal(f.state.pulls.length, 1);
});
