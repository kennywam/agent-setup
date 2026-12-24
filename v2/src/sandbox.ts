import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SandboxedCommand } from './pi-process.ts';

export type SandboxPolicy = {
  /** The only network destination the worker can reach. */
  proxyBaseUrl: string;
  /** Runtime files outside the system directories, such as the Node and Pi installs. */
  readOnly: string[];
  /** Writable directories besides the workspace and session directory. */
  writable: string[];
};
export type ConfinedCommand = SandboxedCommand & { dispose(): Promise<void> };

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
  const port = Number(new URL(policy.proxyBaseUrl).port);
  if (!Number.isInteger(port) || port < 1) throw new Error('sandbox needs the lease proxy port');
  const writable = [...command.writable, ...policy.writable].map(safePath);
  const readOnly = policy.readOnly.map(safePath);
  if (process.platform === 'darwin' && existsSync(SANDBOX_EXEC)) return confineMac(command, port, readOnly, writable);
  if (process.platform === 'linux' && existsSync(BWRAP)) return confineLinux(command, port, readOnly, writable);
  throw new Error('this host has no enforceable worker sandbox');
}

function confineMac(command: SandboxedCommand, port: number, readOnly: string[], writable: string[]): ConfinedCommand {
  const paths = (list: string[]) => list.map(path => `(subpath "${path}")`).join(' ');
  // Path lookups need metadata for parent directories; their contents stay unreadable.
  const profile = `(version 1)
(deny default)
(allow process-fork process-exec*)
(allow signal process-info* (target same-sandbox))
(allow sysctl-read)
(allow file-read-metadata)
(allow file-read* (literal "/") ${paths([...MAC_SYSTEM, ...readOnly, ...writable])})
(allow file-write* ${paths(writable)} (literal "/dev/null") (literal "/dev/dtracehelper") (literal "/dev/tty"))
(allow network-outbound (remote ip "localhost:${port}"))`;
  return { ...command, executable: SANDBOX_EXEC, args: ['-p', profile, command.executable, ...command.args], dispose: async () => {} };
}

/** The sandbox has its own empty network namespace, so a Unix socket carries traffic to the lease proxy only. */
async function confineLinux(command: SandboxedCommand, port: number, readOnly: string[], writable: string[]): Promise<ConfinedCommand> {
  const socketPath = join(writable.at(-1)!, `proxy-${port}.sock`);
  const bridge = createServer(client => {
    const upstream = connect(port, '127.0.0.1');
    client.on('error', () => upstream.destroy()); upstream.on('error', () => client.destroy());
    client.pipe(upstream).pipe(client);
  });
  await new Promise<void>((resolve, reject) => { bridge.once('error', reject); bridge.listen(socketPath, resolve); });
  bridge.unref();
  const inner = fileURLToPath(new URL('./sandbox-bridge.ts', import.meta.url));
  const node = safePath(process.execPath);
  const binds = [...LINUX_SYSTEM.filter(existsSync), ...readOnly, node, inner].flatMap(path => ['--ro-bind', path, path]);
  const args = ['--unshare-all', '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
    '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64', '--symlink', 'usr/bin', '/sbin',
    '--proc', '/proc', '--dev', '/dev', ...binds, ...writable.flatMap(path => ['--bind', path, path]),
    '--remount-ro', '/',
    '--chdir', command.cwd, node, inner, String(port), socketPath, command.executable, ...command.args];
  return { ...command, executable: BWRAP, args, dispose: async () => { bridge.close(); await rm(socketPath, { force: true }); } };
}

/** True only when this host really starts a confined process; user namespaces can be disabled. */
export function sandboxAvailable(): boolean {
  if (process.platform === 'darwin') return spawnSync(SANDBOX_EXEC, ['-p', '(version 1)(allow default)', '/usr/bin/true']).status === 0;
  if (process.platform === 'linux') return spawnSync(BWRAP, ['--unshare-all', '--ro-bind', '/', '/', '/usr/bin/true']).status === 0;
  return false;
}
