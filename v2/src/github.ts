import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { RemoteOperationAdapter, RemoteOperationResult } from './external-operation-runner.ts';

export type GitHubOptions = {
  /** Broker-only credential. Workers and checks never see it. */
  token(): string;
  apiUrl?: string;
  gitUrl?(repositoryId: string): string;
  timeoutMs?: number;
  /** How long an unanswered request may still take effect. Until then "not found" proves nothing. */
  settleMs?: number;
};
export type PullRequest = { number: number; state: string; merged: boolean; head: string; base: string; mergeCommit: string | null; sameRepository: boolean; body: string };
type Json = Record<string, any>;

const run = promisify(execFile);
const REPOSITORY = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\/[A-Za-z0-9_.-]+$/;
const SHA = /^[a-f0-9]{40}$/;
const PUBLISH_BRANCH = /^hc\/[A-Za-z0-9_-]{1,120}$/;
const SOURCE = 'github';

const applied = (remoteReference: string, evidenceRef: string): RemoteOperationResult => ({ kind: 'applied', remoteReference, sourceSystem: SOURCE, evidenceRef });
const absent = (evidenceRef: string): RemoteOperationResult => ({ kind: 'authoritatively_absent', sourceSystem: SOURCE, evidenceRef });
const unknown = (evidenceRef: string): RemoteOperationResult => ({ kind: 'still_unknown', sourceSystem: SOURCE, evidenceRef });
const failed = (evidenceRef: string, errorClass: string): RemoteOperationResult => ({ kind: 'terminal_failure', sourceSystem: SOURCE, evidenceRef, errorClass });
const marker = (logicalKey: string) => `<!-- hc-operation:${logicalKey} -->`;

export function publishBranch(branch: string) {
  if (!PUBLISH_BRANCH.test(branch)) throw new Error('worker commits can only be published to hc/* branches');
  return branch;
}

/** GitHub effects with duplicate protection. Holds no state: the operation ledger owns intents and outcomes. */
export class GitHub {
  private readonly options: GitHubOptions;
  private readonly apiUrl: string;
  private readonly timeoutMs: number;
  private readonly settleMs: number;
  constructor(options: GitHubOptions) {
    this.options = options;
    this.apiUrl = (options.apiUrl ?? 'https://api.github.com').replace(/\/$/, '');
    const url = new URL(this.apiUrl);
    if (url.protocol !== 'https:' && url.hostname !== '127.0.0.1') throw new Error('GitHub API must use HTTPS');
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.settleMs = options.settleMs ?? 2 * this.timeoutMs;
  }

  /** Throws when the outcome is unknown: transport failures and server errors. */
  private async request(method: string, path: string, body?: Json): Promise<{ status: number; body: any }> {
    const response = await fetch(`${this.apiUrl}${path}`, {
      method, redirect: 'error', signal: AbortSignal.timeout(this.timeoutMs), body: body && JSON.stringify(body),
      headers: { authorization: `Bearer ${this.options.token()}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'hc-controller', 'content-type': 'application/json' },
    });
    const text = await response.text();
    if (response.status >= 500) throw new Error(`GitHub returned ${response.status}`);
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }
  private async read(path: string): Promise<any> {
    const { status, body } = await this.request('GET', path);
    if (status !== 200) throw new Error(`GitHub read failed with ${status}`);
    return body;
  }
  private repository(id: string) {
    if (!REPOSITORY.test(id)) throw new Error('invalid GitHub repository');
    return id;
  }
  /** The credential travels in the environment, so it never appears in a process list or in Git config. */
  private async git(repositoryId: string, args: (url: string) => string[]) {
    const url = this.options.gitUrl?.(this.repository(repositoryId)) ?? `https://github.com/${this.repository(repositoryId)}.git`;
    const basic = Buffer.from(`x-access-token:${this.options.token()}`).toString('base64');
    const { stdout } = await run('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'credential.helper=', '-c', 'protocol.allow=never',
      '-c', `protocol.${url.startsWith('https:') ? 'https' : 'file'}.allow=always`, ...args(url)], {
      timeout: this.timeoutMs, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
        GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraHeader', GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}` },
    });
    return stdout.trim();
  }
  /** Fetch the current base into the trusted repository and return its commit. */
  async fetchBase(localRepository: string, repositoryId: string, branch: string): Promise<string> {
    if (!/^[A-Za-z0-9_][A-Za-z0-9_./-]{0,200}$/.test(branch)) throw new Error('invalid base branch');
    const ref = `refs/hc-base/${branch}`;
    await this.git(repositoryId, url => ['-C', localRepository, 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--', url, `+refs/heads/${branch}:${ref}`]);
    return this.git(repositoryId, () => ['-C', localRepository, 'rev-parse', '--verify', `${ref}^{commit}`]);
  }
  private async remoteHead(repositoryId: string, ref: string): Promise<string | null> {
    const line = await this.git(repositoryId, url => ['ls-remote', '--refs', '--', url, ref]);
    return line ? line.split(/\s/)[0]! : null;
  }
  /** Nothing was sent yet, or an unanswered request can no longer take effect. */
  private absentOnceSettled(dispatchedAt: number | null, evidenceRef: string) {
    return dispatchedAt === null || Date.now() - dispatchedAt >= this.settleMs ? absent(evidenceRef) : unknown(evidenceRef);
  }

  /** Identity: target `refs/heads/<branch>`, action `<sha>`. A plain push is fast-forward only and fails if the ref moved. */
  pushAdapter(localRepository: string): RemoteOperationAdapter {
    return {
      idempotencyMode: 'conditional_revision',
      reconcile: async ({ identity, dispatchedAt }) => {
        const evidence = `github:ref:${identity.targetResource}`;
        if (dispatchedAt === null) return absent(evidence);
        return await this.remoteHead(identity.repositoryId, identity.targetResource) === identity.logicalActionId
          ? applied(identity.targetResource, evidence) : this.absentOnceSettled(dispatchedAt, evidence);
      },
      dispatch: async ({ identity }) => {
        const { repositoryId, targetResource: ref, logicalActionId: sha } = identity, evidence = `github:ref:${ref}`;
        publishBranch(ref.replace(/^refs\/heads\//, ''));
        if (!SHA.test(sha)) throw new Error('invalid Git revision');
        try { await this.git(repositoryId, url => ['-C', localRepository, 'push', '--quiet', '--no-follow-tags', '--', url, `${sha}:${ref}`]); }
        catch (error) {
          if (await this.remoteHead(repositoryId, ref) === sha) return applied(ref, evidence);
          if (/\[(?:remote )?rejected\]/.test(String((error as { stderr?: string }).stderr))) return failed(evidence, 'push_rejected');
          throw new Error('push outcome is unknown');
        }
        return applied(ref, evidence);
      },
    };
  }

  private pull(body: Json): PullRequest {
    return { number: body.number, state: body.state, merged: body.merged === true || Boolean(body.merged_at), head: body.head.sha, base: body.base.ref,
      mergeCommit: body.merge_commit_sha ?? null, sameRepository: body.head.repo?.full_name === body.base.repo.full_name, body: body.body ?? '' };
  }
  async pullRequest(repositoryId: string, number: number): Promise<PullRequest> {
    return this.pull(await this.read(`/repos/${this.repository(repositoryId)}/pulls/${number}`));
  }
  private async pullsFor(repositoryId: string, ref: string, base: string) {
    const owner = this.repository(repositoryId).split('/')[0], branch = ref.replace(/^refs\/heads\//, '');
    const query = new URLSearchParams({ head: `${owner}:${branch}`, base, state: 'all', per_page: '100' });
    return (await this.read(`/repos/${repositoryId}/pulls?${query}`) as Json[]).map(item => this.pull(item));
  }

  /** Identity: target `refs/heads/<branch>`, action `<base>`. GitHub allows one open PR per branch and base, and the marker identifies ours. */
  pullRequestAdapter(): RemoteOperationAdapter {
    const find = async (repositoryId: string, ref: string, base: string, logicalKey: string) => {
      const pulls = await this.pullsFor(repositoryId, ref, base);
      const own = pulls.find(item => item.body.includes(marker(logicalKey)));
      if (own) return applied(`pulls/${own.number}`, `github:pull:${own.number}`);
      const other = pulls.find(item => item.state === 'open');
      return other ? failed(`github:pull:${other.number}`, 'pull_request_conflict') : null;
    };
    return {
      idempotencyMode: 'authoritative_lookup',
      reconcile: async ({ identity, logicalKey, dispatchedAt }) => {
        const evidence = `github:pulls:${identity.targetResource}`;
        if (dispatchedAt === null) return absent(evidence);
        return await find(identity.repositoryId, identity.targetResource, identity.logicalActionId, logicalKey) ?? this.absentOnceSettled(dispatchedAt, evidence);
      },
      dispatch: async ({ identity, logicalKey, payload }) => {
        const { repositoryId, targetResource: ref, logicalActionId: base } = identity;
        const existing = await find(repositoryId, ref, base, logicalKey);
        if (existing) return existing;
        const { title, body } = JSON.parse(Buffer.from(payload).toString('utf8')) as { title: string; body: string };
        const created = await this.request('POST', `/repos/${this.repository(repositoryId)}/pulls`,
          { title, body: `${body}\n\n${marker(logicalKey)}`, base, head: ref.replace(/^refs\/heads\//, '') });
        if (created.status === 201) return applied(`pulls/${created.body.number}`, `github:pull:${created.body.number}`);
        // Credentials and rate limits can be fixed, so they stay retryable.
        if ([401, 403, 429].includes(created.status)) return absent(`github:status:${created.status}`);
        return await find(repositoryId, ref, base, logicalKey) ?? failed(`github:status:${created.status}`, 'pull_request_refused');
      },
    };
  }

  /**
   * Identity: target `pulls/<number>`, action `<sha>`. GitHub merges only if the head is still that SHA. `authorize` runs right
   * before the request; when it throws, nothing is sent and the operation stays retryable.
   */
  mergeAdapter(baseBranch: string, method: 'merge' | 'squash' | 'rebase', authorize: () => void): RemoteOperationAdapter & { refusal(): Error | null } {
    let refusal: Error | null = null;
    const refuse = (error: Error, evidence: string) => { refusal = error; return absent(evidence); };
    const number = (target: string) => {
      const match = /^pulls\/([1-9]\d{0,9})$/.exec(target);
      if (!match) throw new Error('invalid pull request target');
      return Number(match[1]);
    };
    const merged = (pull: PullRequest, sha: string) => pull.head === sha && pull.mergeCommit
      ? applied(pull.mergeCommit, `github:pull:${pull.number}`) : failed(`github:pull:${pull.number}`, 'merged_other_revision');
    return {
      idempotencyMode: 'conditional_revision',
      refusal: () => refusal,
      reconcile: async ({ identity, dispatchedAt }) => {
        const evidence = `github:pull:${number(identity.targetResource)}`;
        if (dispatchedAt === null) return absent(evidence);
        const pull = await this.pullRequest(identity.repositoryId, number(identity.targetResource));
        return pull.merged ? merged(pull, identity.logicalActionId) : this.absentOnceSettled(dispatchedAt, evidence);
      },
      dispatch: async ({ identity }) => {
        const { repositoryId, logicalActionId: sha } = identity, id = number(identity.targetResource), evidence = `github:pull:${id}`;
        let pull: PullRequest;
        try {
          pull = await this.pullRequest(repositoryId, id);
          if (pull.merged) return merged(pull, sha);
          if (pull.state !== 'open') throw new Error('pull request is not open');
          if (pull.head !== sha) throw new Error('pull request head is not the authorized revision');
          if (pull.base !== baseBranch || !pull.sameRepository) throw new Error('pull request does not target the approved base');
          await this.assertBaseEnforced(repositoryId, baseBranch);
          authorize();
        } catch (error) { return refuse(error as Error, evidence); }
        const { status, body } = await this.request('PUT', `/repos/${this.repository(repositoryId)}/pulls/${id}/merge`, { sha, merge_method: method });
        if (status === 200 && body?.merged === true && SHA.test(body.sha)) return applied(body.sha, evidence);
        if (status === 200) throw new Error('merge outcome is unknown');
        return refuse(new Error(`GitHub refused the merge with ${status}`), evidence);
      },
    };
  }

  /** Our own checks can go stale while a merge request travels, so GitHub itself must reject an outdated base or failing checks. */
  private async assertBaseEnforced(repositoryId: string, branch: string) {
    const rules = await this.read(`/repos/${this.repository(repositoryId)}/rules/branches/${encodeURIComponent(branch)}?per_page=100`) as Json[];
    for (const rule of rules) {
      const checks = rule.parameters;
      if (rule.type !== 'required_status_checks' || checks?.strict_required_status_checks_policy !== true || !checks.required_status_checks?.length) continue;
      const ruleset = await this.read(`/repos/${repositoryId}/rulesets/${Number(rule.ruleset_id)}`) as Json;
      if (ruleset.enforcement === 'active' && ruleset.current_user_can_bypass === 'never') return;
    }
    throw new Error('base branch does not enforce up-to-date required checks for this credential');
  }

  /** Result of the named checks on one exact commit, for a trusted CI verifier to record. */
  async ciOutcome(repositoryId: string, sha: string, required: string[]): Promise<'passed' | 'failed' | 'pending'> {
    if (!SHA.test(sha) || !required.length) throw new Error('CI evidence needs an exact revision and named checks');
    const outcomes: ('passed' | 'failed' | 'pending')[] = [];
    for (const name of required) {
      const query = new URLSearchParams({ check_name: name, filter: 'latest', per_page: '100' });
      const { check_runs: runs } = await this.read(`/repos/${this.repository(repositoryId)}/commits/${sha}/check-runs?${query}`) as { check_runs: Json[] };
      outcomes.push(!runs.length || runs.some(item => item.status !== 'completed') ? 'pending' : runs.every(item => item.conclusion === 'success') ? 'passed' : 'failed');
    }
    return outcomes.includes('failed') ? 'failed' : outcomes.includes('pending') ? 'pending' : 'passed';
  }
}
