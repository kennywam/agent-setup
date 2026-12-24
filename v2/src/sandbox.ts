import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SandboxedCommand } from './pi-process.ts';
import { cgroupCommand, DEFAULT_LIMITS, supervise, validLimits, type ResourceLimits, type Supervision } from './resource-limits.ts';

export type SandboxPolicy = {
  /** The only network destination the command can reach, or null for no network at all. */
  proxyBaseUrl: string | null;
  /** Runtime files outside the system directories, such as the Node and Pi installs. */
  readOnly: string[];
  /** Writable directories besides the workspace and session directory. */
  writable: string[];
  limits?: ResourceLimits;
};
export type ConfinedCommand = SandboxedCommand & {
  /** Needed by the sandbox launcher itself; removed before the confined command starts. */
  env?: NodeJS.ProcessEnv;
  /** Enforces the limits. Call it with the PID as soon as the command has started. */
  supervise(pid: number): Supervision;
  dispose(): Promise<void>;
};

const BWRAP = '/usr/bin/bwrap';
const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
const MAC_SYSTEM = ['/usr', '/bin', '/sbin', '/System', '/Library/Apple', '/Library/Developer/CommandLineTools',
  '/private/etc', '/private/var/db/dyld', '/private/var/db/timezone', '/private/var/select', '/dev'];
const LINUX_SYSTEM = ['/usr', '/etc/ssl', '/etc/ca-certificates', '/etc/ld.so.cache', '/etc/passwd', '/etc/group', '/etc/localtime'];

function safePath(path: string) {
  const real = realpathSync(path);
  if (/["\\\n\0]/.test(real) || real === '/') throw new Error('unsupported sandbox path');
  return real;
}

/** Confine one worker process tree. Throws where no enforceable profile exists instead of running unconfined. */
export async function confine(command: SandboxedCommand, policy: SandboxPolicy): Promise<ConfinedCommand> {
  const port = policy.proxyBaseUrl === null ? null : Number(new URL(policy.proxyBaseUrl).port);
  if (port !== null && (!Number.isInteger(port) || port < 1)) throw new Error('sandbox needs the lease proxy port');
  const writable = [...command.writable, ...policy.writable].map(safePath);
  const readOnly = policy.readOnly.map(safePath);
  const limits = validLimits(policy.limits ?? DEFAULT_LIMITS);
  if (process.platform === 'darwin' && existsSync(SANDBOX_EXEC)) return confineMac(command, port, readOnly, writable, limits);
  if (process.platform === 'linux' && existsSync(BWRAP)) return confineLinux(command, port, readOnly, writable, limits);
  throw new Error('this host has no enforceable worker sandbox');
}

function confineMac(command: SandboxedCommand, port: number | null, readOnly: string[], writable: string[], limits: ResourceLimits): ConfinedCommand {
  const paths = (list: string[]) => list.map(path => `(subpath "${path}")`).join(' ');
  // Path lookups need metadata for parent directories; their contents stay unreadable.
  const profile = `(version 1)
(deny default)
(allow process-fork process-exec*)
(allow signal process-info* (target same-sandbox))
(allow sysctl-read)
(allow file-read-metadata)
(allow file-read* (literal "/") ${paths([...MAC_SYSTEM, ...readOnly, ...writable])})
(allow file-write* ${paths(writable)} (literal "/dev/null") (literal "/dev/dtracehelper") (literal "/dev/tty"))${port === null ? '' : `\n(allow network-outbound (remote ip "localhost:${port}"))`}`;
  return { ...command, executable: SANDBOX_EXEC, args: ['-p', profile, command.executable, ...command.args],
    supervise: pid => supervise(pid, writable, limits, true), dispose: async () => {} };
}

/** The sandbox has its own empty network namespace, so a Unix socket carries traffic to the lease proxy only. */
async function confineLinux(command: SandboxedCommand, port: number | null, readOnly: string[], writable: string[], limits: ResourceLimits): Promise<ConfinedCommand> {
  const network = port === null ? null : await openBridge(port, join(writable.at(-1)!, `proxy-${port}.sock`));
  const binds = [...LINUX_SYSTEM.filter(existsSync), ...readOnly, ...(network?.files ?? [])].flatMap(path => ['--ro-bind', path, path]);
  const [executable, ...scope] = cgroupCommand(limits);
  const runtimeDirectory = `/run/user/${process.getuid!()}`;
  const args = [...scope, BWRAP, '--unshare-all', '--die-with-parent', '--new-session', '--cap-drop', 'ALL', '--unsetenv', 'XDG_RUNTIME_DIR',
    '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64', '--symlink', 'usr/bin', '/sbin',
    '--proc', '/proc', '--dev', '/dev', ...binds, ...writable.flatMap(path => ['--bind', path, path]),
    '--remount-ro', '/',
    '--chdir', command.cwd, ...(network?.command ?? []), command.executable, ...command.args];
  return { ...command, executable: executable!, args, env: { XDG_RUNTIME_DIR: runtimeDirectory },
    supervise: pid => supervise(pid, writable, limits, false), dispose: async () => { await network?.close(); } };
}

async function openBridge(port: number, socketPath: string) {
  const bridge = createServer(client => {
    const upstream = connect(port, '127.0.0.1');
    client.on('error', () => upstream.destroy()); upstream.on('error', () => client.destroy());
    client.pipe(upstream).pipe(client);
  });
  await new Promise<void>((resolve, reject) => { bridge.once('error', reject); bridge.listen(socketPath, resolve); });
  bridge.unref();
  const inner = fileURLToPath(new URL('./sandbox-bridge.ts', import.meta.url));
  const node = safePath(process.execPath);
  return { files: [node, inner], command: [node, inner, String(port), socketPath],
    close: async () => { bridge.close(); await rm(socketPath, { force: true }); } };
}

/** True only when this host really starts a confined process; user namespaces or the systemd user session can be missing. */
export function sandboxAvailable(): boolean {
  if (process.platform === 'darwin') return spawnSync(SANDBOX_EXEC, ['-p', '(version 1)(allow default)', '/usr/bin/true']).status === 0;
  if (process.platform === 'linux') {
    const [executable, ...scope] = cgroupCommand(DEFAULT_LIMITS);
    return spawnSync(executable!, [...scope, BWRAP, '--unshare-all', '--ro-bind', '/', '/', '/usr/bin/true'],
      { env: { XDG_RUNTIME_DIR: `/run/user/${process.getuid!()}` } }).status === 0;
  }
  return false;
}
