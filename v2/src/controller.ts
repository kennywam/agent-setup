import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { Lease } from './control-plane.ts';
import type { ControllerConfig } from './controller-config.ts';
import { createPublishingVerifier } from './delivery.ts';
import { EvidenceStore } from './evidence-store.ts';
import type { GitHub } from './github.ts';
import { InferenceBudgetLedger } from './inference-budget.ts';
import { JobStore } from './job-store.ts';
import { createPiWorkerBroker } from './pi-worker.ts';
import { sandboxAvailable } from './sandbox.ts';
import { createRedactor, createViewSink, openView, type ViewSink } from './view.ts';
import { BrokerJournal, type SessionRecord, type TerminationEvidence } from './worker-broker.ts';

const run = promisify(execFile);
const RULES = `You work in a Git checkout in your current directory. Finish the task, then commit all of your work with a Conventional Commits message.
Only committed work counts. You have no network access and no GitHub access. Do not change anything under .github/.
Your commit is checked and published for you.

Task:
`;

/** Kill what is left of an earlier controller's worker. Its command line always names its unique attempt directory. */
export async function confirmWorkerGone(session: SessionRecord): Promise<TerminationEvidence | null> {
  const find = async () => (await run('/bin/ps', ['-axww', '-o', 'pid=,pgid=,args='], { maxBuffer: 32 * 1024 * 1024 })).stdout.split('\n')
    .filter(line => line.includes(session.workspace)).map(line => Number(line.trim().split(/\s+/)[1])).filter(group => group > 1);
  for (let round = 0; round < 10; round++) {
    const groups = await find();
    if (!groups.length) {
      // The leader is gone, but its group can still hold children.
      if (session.pid !== null && groupExists(session.pid) && !groupExists(session.pid, true)) return null;
      return { verifierId: 'hc-controller', evidenceRef: 'process-table:absent' };
    }
    for (const group of new Set(groups)) try { process.kill(-group, 'SIGKILL'); } catch { /* already gone */ }
    await sleep(200);
  }
  return null;
}
function groupExists(pid: number, leaderOnly = false) {
  try { process.kill(leaderOnly ? pid : -pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

export type Controller = { stop(): Promise<void>; done: Promise<void> };

/** Run queued tasks until stopped. One controller per state directory. */
export async function startController(config: ControllerConfig, secrets: { gatewayKey(): string; github: GitHub | null; /** Extra secret values the view must never show. */ redact?: () => readonly string[] }, log: (line: string) => void = () => {}): Promise<Controller> {
  if (!sandboxAvailable()) throw new Error('this host cannot confine workers');
  mkdirSync(config.stateRoot, { recursive: true, mode: 0o700 });
  // The operating system releases this lock when the process dies.
  const lock = new DatabaseSync(join(config.stateRoot, 'controller.lock'));
  try { lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE;'); } catch { lock.close(); throw new Error('another controller already uses this state directory'); }

  const leaseMs = config.leaseMs ?? 30_000, heartbeatMs = Math.min(2000, leaseMs / 4);
  const jobs = new JobStore(config.stateRoot), { control } = jobs, id = randomUUID().slice(0, 8);
  const journal = new BrokerJournal(join(config.stateRoot, 'broker.sqlite'));
  const budget = new InferenceBudgetLedger(join(config.stateRoot, 'budget.sqlite'), (task, fence) => control.isLeaseCurrent(task, fence));
  const evidence = new EvidenceStore(join(config.stateRoot, 'evidence.sqlite'), { isCurrent: (task, _repository, attempt, fence) => control.isLeaseCurrent(task, fence, attempt) });
  const checksRoot = join(config.stateRoot, 'checks');
  mkdirSync(checksRoot, { recursive: true, mode: 0o700 });
  const env = { PATH: config.path, LANG: 'C.UTF-8' };
  const leaseTokens = new Map<string, string[]>();
  const redact = createRedactor(() => [secrets.gatewayKey(), ...(secrets.redact?.() ?? []), ...[...leaseTokens.values()].flat()]);
  const views = new Map<string, ViewSink>();
  const viewOf = (taskId: string) => views.get(taskId);
  const jobOf = (lease: Lease) => jobs.job(lease.taskId), projectOf = (lease: Lease) => config.projects[jobOf(lease).project]!;

  const verify = createPublishingVerifier({
    control, evidence, controller: evidence.registerVerifier(`controller-${id}`, 'controller'), tester: evidence.registerVerifier(`checks-${id}`, 'tester'),
    github: lease => projectOf(lease).github ? secrets.github : null, checks: lease => projectOf(lease).checks,
    stateRoot: checksRoot, env, readOnly: config.readOnly, limits: config.limits,
    target: lease => {
      const job = jobOf(lease), project = projectOf(lease);
      return { repository: project.repository, revision: job.baseRevision!, repositoryId: project.github ?? `local/${job.project}`, baseBranch: project.baseBranch, branch: `hc/${job.taskId}`,
        title: job.title, body: `Written by a Pi worker (${config.models[job.model]!.id}) for task \`${job.taskId}\`.\n\nChecks passed on this commit: ${project.checks.map(check => check.name).join(', ')}.\n\nNot reviewed yet.` };
    },
    onVerified: (lease, result) => {
      const view = viewOf(lease.taskId);
      if (!result.pullRequest) for (const check of result.checks) view?.line(`check ${check.name}: ${check.passed ? 'passed' : `FAILED${check.reason ? ` (${check.reason})` : ''}`}${check.passed ? '' : ` ${redact(check.output).slice(-300)}`}`);
      else view?.line(`pull request ${result.pullRequest}`);
      jobs.verified(lease.taskId, result.candidate, result.pullRequest);
      const failed = result.checks.find(check => !check.passed);
      if (failed) jobs.failed(lease.taskId, `check "${failed.name}" failed: ${failed.reason ?? `exit ${failed.exitCode}`}\n${failed.output.slice(-1500)}`);
    },
  });
  const broker = await createPiWorkerBroker({
    control, journal, budget, stateRoot: config.stateRoot, piCommand: config.piCommand, runtimePaths: config.readOnly, limits: config.limits,
    workerEnv: { ...env, GIT_AUTHOR_NAME: config.author.name, GIT_AUTHOR_EMAIL: config.author.email, GIT_COMMITTER_NAME: config.author.name, GIT_COMMITTER_EMAIL: config.author.email },
    gatewayUrl: config.gatewayUrl, upstreamKey: secrets.gatewayKey,
    route: lease => { const { maxRequests, maxOutputTokens, maxOutputTokensPerRequest, ...model } = config.models[jobOf(lease).model]!; return { model, maxRequests, maxOutputTokens, maxOutputTokensPerRequest }; },
    source: lease => ({ repository: projectOf(lease).repository, revision: jobOf(lease).baseRevision! }),
    observe: lease => viewOf(lease.taskId)?.event,
    onLocalToken: (lease, token) => { leaseTokens.set(lease.taskId, [token]); },
    verify: async (lease, attemptPath) => {
      try { return await verify(lease, attemptPath); }
      catch (error) {
        const message = error instanceof Error ? error.message : 'verification failed';
        jobs.failed(lease.taskId, message);
        // A new attempt costs inference and cannot fix a publishing problem.
        return { trusted: true, outcome: { kind: 'failure', retryable: message === 'attempt produced no commit' } };
      }
    },
    leaseTtlMs: leaseMs, heartbeatEveryMs: heartbeatMs, maxRuntimeMs: config.maxRuntimeMinutes * 60_000,
  });
  for (const session of await broker.recoverOrphans(confirmWorkerGone)) log(`${session.taskId}: earlier worker ${session.confirmed ? 'confirmed gone' : 'may still be running; its task stays blocked'}`);

  // Revoking an identity cancels its leased tasks, so wait until an earlier controller's leases have expired.
  let previous = jobs.setting('worker_id');
  const retirePrevious = () => {
    if (!previous || control.list().some(task => task.status === 'leased' && task.worker_id === previous)) return;
    control.revokeWorker(previous); previous = null;
  };
  const credential = control.registerWorker(`controller-${id}`, ['implement']);
  jobs.set('worker_id', credential.workerId);

  const running = new Set<Promise<void>>();
  const work = async (lease: Lease) => {
    const job = jobOf(lease), project = projectOf(lease), attempt = control.list().find(task => task.id === lease.taskId)!.attempts;
    // Cloning a large repository can outlast the lease before the worker itself starts.
    const keepAlive = setInterval(() => { try { control.heartbeat(lease, leaseMs); } catch { clearInterval(keepAlive); } }, heartbeatMs);
    try {
      if (!project || !config.models[job.model]) throw new Error('project or model is no longer configured');
      const base = project.github ? await secrets.github!.fetchBase(project.repository, project.github, project.baseBranch)
        : (await run('git', ['-C', project.repository, 'rev-parse', '--verify', `refs/heads/${project.baseBranch}^{commit}`])).stdout.trim();
      jobs.start(lease.taskId, base);
      const view = createViewSink({ stateRoot: config.stateRoot, taskId: lease.taskId, redact, log });
      views.set(lease.taskId, view);
      view.line(`attempt ${attempt} started with ${config.models[job.model]!.id}: ${job.title}`);
      openView(config.viewCommand, lease.taskId, log);
      log(`${lease.taskId}: attempt ${attempt} started with ${config.models[job.model]!.id}`);
      const { outcome } = await broker.run(lease, attempt, RULES + job.prompt);
      const { pullRequest, error } = jobOf(lease);
      viewOf(lease.taskId)?.line(outcome.kind === 'success' ? 'task done' : `task failed: ${error?.split('\n')[0] ?? 'unknown'}`);
      log(`${lease.taskId}: ${outcome.kind === 'success' ? `done${pullRequest ? `, pull request ${pullRequest}` : ''}` : `failed: ${error?.split('\n')[0]}`}`);
    } catch (error) {
      // The lease expires by itself; the task is then retried or failed by its attempt limit.
      const message = error instanceof Error ? error.message : 'worker failed';
      jobs.failed(lease.taskId, message); log(`${lease.taskId}: attempt ${attempt} stopped: ${message}`);
      viewOf(lease.taskId)?.line(`attempt stopped: ${message}`);
      // A rejected key or empty balance fails every task, so stop handing out work instead of using up attempts.
      if (/^model request failed: 40[123]\b/.test(message)) { jobs.set('paused', '1'); log('paused: the gateway refused access or credit; fix it, then run "hc-pi resume"'); }
    } finally {
      clearInterval(keepAlive);
      const view = views.get(lease.taskId); views.delete(lease.taskId); leaseTokens.delete(lease.taskId);
      void view?.end();
    }
  };
  let stopping = false;
  const loop = async () => {
    while (!stopping) {
      jobs.set('controller_seen_at', String(Date.now()));
      control.reconcile();
      retirePrevious();
      while (!stopping && jobs.setting('paused') !== '1' && running.size < config.maxWorkers) {
        const lease = control.claim(credential, 'implement', leaseMs);
        if (!lease) break;
        const task = work(lease).finally(() => running.delete(task));
        running.add(task);
      }
      await sleep(500);
    }
    // A worker that is still being prepared becomes stoppable a moment later.
    while (running.size) { await broker.shutdown(); await Promise.race([...running, sleep(500)]); }
    jobs.set('controller_seen_at', '0');
    for (const store of [journal, budget, evidence, jobs]) store.close();
    lock.close();
  };
  const done = loop();
  log(`controller ready: ${config.maxWorkers} worker(s), state in ${config.stateRoot}`);
  return { done, stop: async () => { stopping = true; await done; } };
}
