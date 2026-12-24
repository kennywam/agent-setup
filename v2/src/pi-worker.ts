import { execFile } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ControlPlane, Lease } from './control-plane.ts';
import type { InferenceBudgetLedger } from './inference-budget.ts';
import { createLeasePiProcessLauncher } from './lease-pi-launcher.ts';
import { createPiProcessLauncher } from './pi-process.ts';
import type { PiProxyModel } from './pi-proxy-config.ts';
import { SUPPORTED_PI_RPC_VERSION, type PiRpcEvent } from './pi-rpc.ts';
import type { ResourceLimits } from './resource-limits.ts';
import { confine } from './sandbox.ts';
import { PiWorkerBroker, type BrokerJournal, type WorkerVerifier } from './worker-broker.ts';
import { prepareWorkspace } from './workspace.ts';

export type PiWorkerOptions = {
  control: ControlPlane;
  journal: BrokerJournal;
  budget: InferenceBudgetLedger;
  /** Broker-owned directory outside every project checkout. */
  stateRoot: string;
  /** Command that starts Pi, for example [node, cli.js]. */
  piCommand: [string, ...string[]];
  /** Installs Pi needs to read from inside the sandbox. */
  runtimePaths: string[];
  workerEnv: NodeJS.ProcessEnv;
  gatewayUrl: string;
  upstreamKey(): string;
  /** The approved route for a lease. */
  route(lease: Lease): { model: PiProxyModel; maxRequests: number; maxOutputTokens: number; maxOutputTokensPerRequest: number };
  /** The trusted repository and base commit for a lease. */
  source(lease: Lease): { repository: string; revision: string };
  verify: WorkerVerifier;
  /** Optional read-only observer of the worker's events. It is called with the lease and must not throw or wait. */
  observe?(lease: Lease): PiRpcEvent | undefined;
  /** Receives the per-lease token so the view can redact it. */
  onLocalToken?(lease: Lease, token: string): void;
  leaseTtlMs?: number;
  heartbeatEveryMs?: number;
  maxRuntimeMs?: number;
  limits?: ResourceLimits;
};

/** The attempt's checkout inside the broker's attempt directory. */
export const checkoutPath = (attemptPath: string) => join(attemptPath, 'repo');

const PI_ARGS = ['--offline', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-approve'];

/** Compose lease, budget, proxy, workspace, sandbox and Pi into one broker. */
export async function createPiWorkerBroker(options: PiWorkerOptions): Promise<PiWorkerBroker> {
  const [executable, ...prefix] = options.piCommand;
  const { stdout } = await promisify(execFile)(executable, [...prefix, '--version'], { env: { PATH: options.workerEnv.PATH, PI_OFFLINE: '1' }, timeout: 20_000 });
  if (stdout.trim() !== SUPPORTED_PI_RPC_VERSION) throw new Error(`Pi ${SUPPORTED_PI_RPC_VERSION} is required, found ${stdout.trim().slice(0, 32)}`);
  const leases = join(options.stateRoot, 'leases');
  mkdirSync(leases, { recursive: true, mode: 0o700 });
  return new PiWorkerBroker(options.control, options.journal, join(options.stateRoot, 'attempts'), async input => {
    const { model, ...limits } = options.route(input.lease);
    const { repository, revision } = options.source(input.lease);
    options.budget.provision({ taskId: input.lease.taskId, fence: input.lease.fence, ...limits });
    const checkout = checkoutPath(input.cwd);
    let observer: PiRpcEvent | undefined;
    try { observer = options.observe?.(input.lease); } catch { observer = undefined; }
    await prepareWorkspace(repository, revision, checkout);
    const launch = createLeasePiProcessLauncher({
      privateStateDirectory: () => leases,
      gatewayPolicy: () => ({
        approvedGatewayUrl: options.gatewayUrl, models: [model.id], ...limits, upstreamKey: options.upstreamKey,
        isLeaseActive: (taskId, fence) => options.control.isLeaseCurrent(taskId, fence),
        reserveOutput: (taskId, fence, tokens) => options.budget.reserve(taskId, fence, tokens),
      }),
      modelMetadata: [model],
      onLocalToken: options.onLocalToken,
      workerEnv: options.workerEnv,
      createProcessLauncher: (env, access) => createPiProcessLauncher({
        executable, executableArgs: [...prefix, ...PI_ARGS, '--provider', 'hc-lease-proxy', '--model', model.id], onEvent: observer,
        env: { ...env, HOME: access.agentDirectory, TMPDIR: access.agentDirectory },
        sandbox: command => confine(command, { proxyBaseUrl: access.proxyBaseUrl, readOnly: options.runtimePaths, writable: [access.agentDirectory], limits: options.limits }),
      }),
    });
    return launch({ ...input, cwd: checkout });
  }, options.verify, options.leaseTtlMs, options.heartbeatEveryMs, options.maxRuntimeMs);
}
