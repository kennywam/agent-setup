import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ControlPlane, ExternalOperationIdentity, Lease } from './control-plane.ts';
import type { EvidenceStore, VerifierCredential } from './evidence-store.ts';
import { ExternalOperationRunner, type RemoteOperationAdapter } from './external-operation-runner.ts';
import { publishBranch, type GitHub } from './github.ts';
import { checkoutPath } from './pi-worker.ts';
import { runChecks, type Check, type CheckOptions, type CheckResult } from './verify.ts';
import type { WorkerVerifier } from './worker-broker.ts';
import { changedPaths, collectCandidate } from './workspace.ts';

export type DeliveryTarget = {
  /** Trusted local repository and the base commit the worker started from. */
  repository: string;
  revision: string;
  repositoryId: string;
  baseBranch: string;
  /** Must start with `hc/`. Use one branch per task. */
  branch: string;
  title: string;
  body: string;
};
export type DeliveryOptions = {
  control: ControlPlane;
  github: GitHub;
  /** How long to keep resolving an unanswered request before giving up. */
  resolveMs?: number;
  pollMs?: number;
};

/** Drive one logical effect until the ledger holds a definite answer. The caller keeps the lease alive. */
async function settle(options: DeliveryOptions, lease: Lease, identity: ExternalOperationIdentity, remote: RemoteOperationAdapter & { refusal?(): Error | null },
  request: object, revisions: { candidateSha?: string; baseSha?: string } = {}): Promise<string> {
  const runner = new ExternalOperationRunner(options.control, remote, 'hc-delivery');
  const payload = new TextEncoder().encode(JSON.stringify(request));
  const requestHash = createHash('sha256').update(payload).digest('hex');
  const deadline = Date.now() + (options.resolveMs ?? 600_000);
  for (;;) {
    const result = await runner.execute({ lease, identity, payload, requestHash, ...revisions });
    if (result.state === 'succeeded') return result.remoteReference;
    if (result.state === 'terminal') throw new Error(`${identity.operationType} failed: ${result.operation.errorClass ?? result.operation.state}`);
    const refusal = remote.refusal?.();
    if (refusal) throw refusal;
    if (Date.now() >= deadline) throw new Error(`${identity.operationType} is still unresolved`);
    await sleep(options.pollMs ?? 5000);
  }
}

/** Push the exact candidate and open its pull request. Safe to repeat for the same candidate. */
export async function publishCandidate(options: DeliveryOptions, lease: Lease, target: DeliveryTarget, candidate: string): Promise<{ pullRequest: number }> {
  const ref = `refs/heads/${publishBranch(target.branch)}`, revisions = { candidateSha: candidate, baseSha: target.revision };
  // CI could run a changed workflow with the repository's secrets, so only a person may publish one.
  if ((await changedPaths(target.repository, target.revision, candidate)).some(path => path.split('/')[0]!.toLowerCase() === '.github'))
    throw new Error('candidate changes .github/ and needs a person to publish it');
  await settle(options, lease, { repositoryId: target.repositoryId, targetResource: ref, operationType: 'git-push', logicalActionId: candidate },
    options.github.pushAdapter(target.repository), { ref, candidate }, revisions);
  const reference = await settle(options, lease, { repositoryId: target.repositoryId, targetResource: ref, operationType: 'pull-request-create', logicalActionId: target.baseBranch },
    options.github.pullRequestAdapter(), { title: target.title, body: target.body }, revisions);
  return { pullRequest: Number(reference.replace('pulls/', '')) };
}

export type PublishingVerifierOptions = Omit<DeliveryOptions, 'github'> & Omit<CheckOptions, 'repository' | 'revision' | 'checks'> & {
  checks(lease: Lease): Check[];
  /** Null keeps verified candidates in the trusted repository only. */
  github(lease: Lease): GitHub | null;
  onVerified?(lease: Lease, result: { candidate: string; checks: CheckResult[]; pullRequest: number | null }): void;
  evidence: EvidenceStore;
  controller: VerifierCredential;
  tester: VerifierCredential;
  target(lease: Lease): DeliveryTarget;
};

/** The broker's verify step: collect the commit, run the sandboxed checks on it, record the result, then publish what passed. */
export function createPublishingVerifier(options: PublishingVerifierOptions): WorkerVerifier {
  return async (lease, attemptPath) => {
    const target = options.target(lease), { evidence } = options;
    const candidate = await collectCandidate(checkoutPath(attemptPath), target.repository, target.revision, `refs/hc-attempts/${lease.taskId.replace(/[^A-Za-z0-9_-]/g, '_')}-${lease.fence}`);
    const { passed, results } = await runChecks({ ...options, checks: options.checks(lease), repository: target.repository, revision: candidate });
    const attempt = options.control.list().find(task => task.id === lease.taskId)!.attempts;
    evidence.setTaskRevision(lease.taskId, target.repositoryId, candidate, options.controller);
    const record = evidence.record({ taskId: lease.taskId, repositoryId: target.repositoryId, revision: candidate, attempt, leaseFence: lease.fence,
      evidenceType: 'test', outcome: passed ? 'passed' : 'failed', credential: options.tester });
    options.onVerified?.(lease, { candidate, checks: results, pullRequest: null });
    if (!passed) return { trusted: true, outcome: { kind: 'failure', retryable: true } };
    const github = options.github(lease);
    if (github) {
      const { pullRequest } = await publishCandidate({ ...options, github }, lease, target, candidate);
      options.onVerified?.(lease, { candidate, checks: results, pullRequest });
    }
    return { trusted: true, outcome: { kind: 'success', evidenceRef: record.evidenceId } };
  };
}

/** Merge an authorized revision. The lease's own task must hold current review, CI and authorization evidence for exactly this commit. */
export async function mergeAuthorized(options: DeliveryOptions & { evidence: EvidenceStore }, lease: Lease,
  input: { repositoryId: string; pullRequest: number; revision: string; baseBranch: string; method?: 'merge' | 'squash' | 'rebase' }): Promise<{ mergeCommit: string }> {
  if (lease.stage !== 'merge') throw new Error('merging needs a merge-stage lease');
  const { repositoryId, revision, baseBranch, method = 'merge' } = input;
  const adapter = options.github.mergeAdapter(baseBranch, method, () => {
    if (!options.control.isLeaseCurrent(lease.taskId, lease.fence)) throw new Error('merge lease is no longer current');
    options.evidence.assertMergeAuthorized(lease.taskId, repositoryId, revision);
  });
  const mergeCommit = await settle(options, lease, { repositoryId, targetResource: `pulls/${input.pullRequest}`, operationType: 'pull-request-merge', logicalActionId: revision },
    adapter, { baseBranch, method }, { candidateSha: revision });
  return { mergeCommit };
}
