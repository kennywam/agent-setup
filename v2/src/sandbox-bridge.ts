/** Runs inside the Linux sandbox: exposes the lease proxy socket on loopback, then runs the worker command. */
import { spawn } from 'node:child_process';
import { connect, createServer } from 'node:net';

const [port, socketPath, executable, ...args] = process.argv.slice(2);
if (!port || !socketPath || !executable) throw new Error('sandbox bridge needs a port, socket and command');
const server = createServer(client => {
  const upstream = connect(socketPath);
  client.on('error', () => upstream.destroy()); upstream.on('error', () => client.destroy());
  client.pipe(upstream).pipe(client);
});
server.listen(Number(port), '127.0.0.1', () => {
  const child = spawn(executable, args, { stdio: 'inherit' });
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(signal, () => child.kill(signal));
  child.on('error', () => process.exit(127));
  child.on('exit', (code, signal) => process.exit(signal ? 1 : code ?? 1));
});
