import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { ResourceLimits } from './resource-limits.ts';
import { confine } from './sandbox.ts';
import { prepareWorkspace } from './workspace.ts';

export type Check = { name: string; command: [string, ...string[]] };
export type CheckResult = { name: string; passed: boolean; exitCode: number | null; reason: string | null; output: string };
export type CheckOptions = {
  /** Trusted repository that already holds the collected candidate. */
  repository: string;
  revision: string;
  checks: Check[];
  /** Broker-owned directory for temporary checkouts. */
  stateRoot: string;
  env: NodeJS.ProcessEnv;
  /** Toolchains and offline package stores the checks read. */
  readOnly: string[];
  limits?: ResourceLimits;
  timeoutMs?: number;
};

const OUTPUT_LIMIT = 64 * 1024;

/**
 * Run the approved checks on an exact commit. The commands come from the operator, but they execute the worker's code, so each
 * one gets a fresh checkout and a sandbox without any network. Never run them in the worker's own checkout.
 */
export async function runChecks(options: CheckOptions): Promise<{ passed: boolean; results: CheckResult[] }> {
  if (!options.checks.length) throw new Error('at least one check is required');
  const names = new Set<string>();
  for (const check of options.checks) {
    if (!check.name.trim()) throw new Error('every check needs a name');
    if (names.has(check.name)) throw new Error(`duplicate check name: ${check.name}`);
    names.add(check.name);
  }
  const results: CheckResult[] = [];
  for (const check of options.checks) results.push(await runCheck(check, options));
  return { passed: results.every(result => result.passed), results };
}

async function runCheck(check: Check, options: CheckOptions): Promise<CheckResult> {
  const directory = await realpath(await mkdtemp(join(options.stateRoot, 'check-')));
  try {
    const cwd = join(directory, 'repo'), home = join(directory, 'home');
    await mkdir(home);
    await prepareWorkspace(options.repository, options.revision, cwd);
    const [executable, ...args] = check.command;
    const confined = await confine({ executable, args, cwd, writable: [cwd, home] }, { proxyBaseUrl: null, readOnly: options.readOnly, writable: [], limits: options.limits });
    let output = '', timedOut = false;
    try {
      const child = spawn(confined.executable, confined.args, { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...options.env, HOME: home, TMPDIR: home, ...confined.env } });
      const keep = (chunk: Buffer) => { output = (output + chunk.toString('utf8')).slice(-OUTPUT_LIMIT); };
      child.stdout.on('data', keep); child.stderr.on('data', keep);
      const killGroup = () => { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* already gone */ } };
      const closed = new Promise<void>((resolve, reject) => { child.once('error', reject); child.once('close', () => resolve()); });
      const exited = new Promise<number | null>(resolve => child.once('exit', code => resolve(code)));
      if (!child.pid) await closed;
      const supervision = confined.supervise(child.pid!);
      const timer = setTimeout(() => { timedOut = true; killGroup(); }, options.timeoutMs ?? 1_800_000);
      const exitCode = await exited;
      clearTimeout(timer);
      // Background processes can keep the output pipes open.
      killGroup(); await supervision.stop(); await closed;
      const reason = timedOut ? 'check exceeded its time limit' : supervision.reason();
      return { name: check.name, passed: exitCode === 0 && !reason, exitCode, reason, output };
    } finally { await confined.dispose(); }
  } finally { await rm(directory, { recursive: true, force: true }); }
}
