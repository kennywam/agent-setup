import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';

const run = promisify(execFile);
const REVISION = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

/** Host Git with no user or system config, hooks or prompts. */
async function git(args: string[]) {
  const { stdout } = await run('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always', ...args], {
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
    timeout: 300_000, maxBuffer: 1024 * 1024,
  });
  return stdout.trim();
}
function revision(value: string) {
  if (!REVISION.test(value)) throw new Error('invalid Git revision');
  return value;
}

/** A separate clone per attempt: no shared index, refs or object files with the source or another attempt. */
export async function prepareWorkspace(source: string, baseRevision: string, directory: string) {
  revision(baseRevision);
  if (existsSync(directory)) throw new Error('attempt workspace already exists');
  await git(['clone', '--quiet', '--no-hardlinks', '--no-checkout', '--', source, directory]);
  await git(['-C', directory, 'checkout', '--quiet', '--detach', baseRevision]);
  await git(['-C', directory, 'remote', 'remove', 'origin']);
}

/** Copy the attempt's commit into the trusted repository without running anything from the worker's checkout. */
export async function collectCandidate(directory: string, trustedRepository: string, baseRevision: string, attemptRef: string): Promise<string> {
  revision(baseRevision);
  if (!/^refs\/hc-attempts\/[A-Za-z0-9_-]{1,200}$/.test(attemptRef)) throw new Error('invalid attempt ref');
  await git(['-C', trustedRepository, 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--', directory, `HEAD:${attemptRef}`]);
  const candidate = revision(await git(['-C', trustedRepository, 'rev-parse', '--verify', `${attemptRef}^{commit}`]));
  if (candidate === baseRevision) throw new Error('attempt produced no commit');
  await git(['-C', trustedRepository, 'merge-base', '--is-ancestor', baseRevision, candidate]);
  return candidate;
}

/** Every path touched by any commit after `from`, so a change that a later commit reverts still counts. */
export async function changedPaths(repository: string, from: string, to: string): Promise<string[]> {
  const output = await git(['-C', repository, 'log', '-m', '--format=', '--name-only', '--no-renames', '-z', `${revision(from)}..${revision(to)}`, '--']);
  return output.split(/[\0\n]/).filter(Boolean);
}
