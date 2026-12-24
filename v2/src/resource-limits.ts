import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export type ResourceLimits = { memoryMb: number; processes: number; cpuPercent: number; diskMb: number };
export const DEFAULT_LIMITS: ResourceLimits = { memoryMb: 4096, processes: 512, cpuPercent: 200, diskMb: 10_240 };
export type Supervision = {
  /** Why the supervisor killed the process tree, or null. */
  reason(): string | null;
  /** Stop watching and kill anything that outlived the main process. */
  stop(): Promise<void>;
};

const run = promisify(execFile);
const SYSTEMD_RUN = '/usr/bin/systemd-run';

export function validLimits(limits: ResourceLimits) {
  for (const value of [limits.memoryMb, limits.processes, limits.cpuPercent, limits.diskMb])
    if (!Number.isSafeInteger(value) || value < 1 || value > 1_000_000) throw new Error('invalid resource limit');
  return limits;
}

/** Kernel-enforced memory, CPU and process limits for one worker. The scope execs the command, so its PID and pipes stay the same. */
export function cgroupCommand(limits: ResourceLimits): string[] {
  return [SYSTEMD_RUN, '--user', '--scope', '--quiet', '--collect', '-p', `MemoryMax=${limits.memoryMb}M`, '-p', 'MemorySwapMax=0',
    '-p', 'OOMPolicy=kill', '-p', `TasksMax=${limits.processes}`, '-p', `CPUQuota=${limits.cpuPercent}%`, '--'];
}

type ProcessRow = { pid: number; parent: number; rssKb: number; started: string };
async function processes(): Promise<ProcessRow[]> {
  const { stdout } = await run('/bin/ps', ['-axo', 'pid=,ppid=,rss=,lstart='], { env: { LC_ALL: 'C' }, maxBuffer: 8 * 1024 * 1024 });
  return stdout.split('\n').flatMap(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    return match ? [{ pid: Number(match[1]), parent: Number(match[2]), rssKb: Number(match[3]), started: match[4]! }] : [];
  });
}

async function diskUsageMb(paths: string[]) {
  // du exits nonzero when files vanish while it runs, but still prints its totals.
  const { stdout } = await run('/usr/bin/du', ['-sk', ...paths], { timeout: 60_000 }).catch((error: { killed?: boolean; stdout?: string }) => {
    if (error.killed) throw new Error('disk usage could not be measured');
    return { stdout: error.stdout ?? '' };
  });
  const totals = stdout.split('\n').filter(Boolean).map(line => Number.parseInt(line, 10));
  if (totals.length !== paths.length || totals.some(Number.isNaN)) throw new Error('disk usage could not be measured');
  return totals.reduce((sum, value) => sum + value, 0) / 1024;
}

/**
 * Watch a detached process group and kill it when it exceeds its limits. Disk is always polled. `pollTree` adds memory and
 * process count for hosts without cgroups; polling can overshoot briefly, and CPU is not limited there.
 */
export function supervise(pid: number, writable: string[], limits: ResourceLimits, pollTree: boolean): Supervision {
  let reason: string | null = null, stopped = false, timer: NodeJS.Timeout | undefined;
  const known = new Map<number, string>();
  const readTree = async () => {
    const rows = await processes(), live = new Map(rows.map(row => [row.pid, row]));
    // The start time tells a tracked process from a later one that reused its PID.
    for (const [id, started] of known) if (live.get(id)?.started !== started) known.delete(id);
    const root = live.get(pid);
    if (root && !stopped) known.set(pid, root.started);
    for (let grew = true; grew;) {
      grew = false;
      for (const row of rows) if (!known.has(row.pid) && known.has(row.parent)) { known.set(row.pid, row.started); grew = true; }
    }
    return rows.filter(row => known.has(row.pid));
  };
  const kill = (target: number) => { try { process.kill(target, 'SIGKILL'); } catch { /* already gone */ } };
  const killAll = async () => { kill(-pid); if (pollTree) for (const row of await readTree()) kill(row.pid); };
  const check = async () => {
    if (pollTree) {
      const tree = await readTree();
      if (tree.length > limits.processes) return `more than ${limits.processes} processes`;
      if (tree.reduce((sum, row) => sum + row.rssKb, 0) / 1024 > limits.memoryMb) return `more than ${limits.memoryMb} MB of memory`;
    }
    return await diskUsageMb(writable) > limits.diskMb ? `more than ${limits.diskMb} MB of disk` : null;
  };
  let current: Promise<void> = Promise.resolve();
  const tick = async () => {
    const began = Date.now();
    let found: string | null;
    try { found = await check(); }
    catch (error) { found = error instanceof Error ? error.message : 'limits could not be checked'; }
    if (stopped) return;
    if (found) { reason = `worker stopped: ${found}`; await killAll().catch(() => {}); return; }
    // Back off when measuring is slow, for example du on a large checkout.
    timer = setTimeout(() => { current = tick(); }, Math.max(500, (Date.now() - began) * 10));
  };
  current = tick();
  return {
    reason: () => reason,
    stop: async () => { stopped = true; clearTimeout(timer); await current; if (pollTree) for (const row of await readTree()) kill(row.pid); },
  };
}
