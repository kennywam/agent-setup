import type { Lease } from './control-plane.ts';
import type { ProcessExit } from './worker-broker.ts';
import { startLeaseScopedGatewayProxy, type GatewayProxyPolicy } from './gateway-proxy.ts';
import { createPiProxyAgentDirectory, type PiProxyModel } from './pi-proxy-config.ts';

export type PiLeaseIdentity = Lease;
export type PiProcessInput = { cwd: string; sessionDir: string; lease: PiLeaseIdentity };
export type ManagedPiProcessLike<TClient = unknown> = {
  client: TClient;
  pid: number;
  waitForExit(): Promise<ProcessExit>;
  terminate(signal: NodeJS.Signals): void;
  stopReason?(): string | null;
};
export type PiProcessLauncher<TClient = unknown> = (input: PiProcessInput) => Promise<ManagedPiProcessLike<TClient>>;
export type LeaseGatewayPolicy = Omit<GatewayProxyPolicy, 'taskId' | 'leaseFence'>;

export type LeasePiLauncherOptions<TClient = unknown> = {
  /** Existing worker-owned state root, outside the project checkout. */
  privateStateDirectory(lease: PiLeaseIdentity): string;
  /** Returns current approved route and budget policy. No upstream key enters workerEnv. */
  gatewayPolicy(lease: PiLeaseIdentity): LeaseGatewayPolicy;
  /** Verified registry metadata for exactly the models in gatewayPolicy.models. */
  modelMetadata: readonly PiProxyModel[];
  /** Explicit, allowlisted environment values. Never derived from process.env implicitly. */
  workerEnv: NodeJS.ProcessEnv;
  /** Told the per-lease token so a read-only view can hide it. It must not throw or wait. */
  onLocalToken?(lease: PiLeaseIdentity, token: string): void;
  /** Factory creates the existing pinned Pi RPC process launcher with this exact env. */
  createProcessLauncher(env: NodeJS.ProcessEnv, access: { proxyBaseUrl: string; agentDirectory: string }): PiProcessLauncher<TClient>;
};

const safeEnvironmentNames = new Set(['PATH', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'LANG', 'LC_ALL', 'TMPDIR', 'TMP', 'TEMP', 'TERM', 'CI']);

function sanitizeWorkerEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(environment)) {
    if (!safeEnvironmentNames.has(name)) throw Error(`Pi worker environment variable is not allowed: ${name}`);
    if (typeof value !== 'string' || value.includes('\0')) throw Error('invalid Pi worker environment value');
    result[name] = value;
  }
  return result;
}

function validateModelAlignment(policy: LeaseGatewayPolicy, metadata: readonly PiProxyModel[]) {
  const routeIds = [...policy.models].sort();
  const modelIds = metadata.map(model => model.id).sort();
  if (routeIds.length !== modelIds.length || routeIds.some((id, index) => id !== modelIds[index]))
    throw Error('Pi model metadata must exactly match the gateway allowlist');
}

/** Compose lease-bound gateway credentials and ephemeral Pi configuration with the pinned RPC launcher. */
export function createLeasePiProcessLauncher<TClient>(options: LeasePiLauncherOptions<TClient>): PiProcessLauncher<TClient> {
  const safeWorkerEnv = sanitizeWorkerEnvironment(options.workerEnv);
  return async input => {
    const gatewayPolicy = options.gatewayPolicy(input.lease);
    validateModelAlignment(gatewayPolicy, options.modelMetadata);
    const proxy = await startLeaseScopedGatewayProxy({ ...gatewayPolicy, taskId: input.lease.taskId, leaseFence: input.lease.fence });
    let config: Awaited<ReturnType<typeof createPiProxyAgentDirectory>> | undefined;
    try {
      try { options.onLocalToken?.(input.lease, proxy.localToken); } catch { /* observers cannot affect the worker */ }
      config = await createPiProxyAgentDirectory({
        workerStateDirectory: options.privateStateDirectory(input.lease),
        proxyBaseUrl: proxy.baseUrl,
        localToken: proxy.localToken,
        models: options.modelMetadata.map(model => ({
          ...model,
          maxTokens: Math.min(model.maxTokens, gatewayPolicy.maxOutputTokensPerRequest),
        })),
      });
      const env = { ...safeWorkerEnv, ...config.env };
      const process = await options.createProcessLauncher(env, { proxyBaseUrl: proxy.baseUrl, agentDirectory: config.agentDirectory })(input);
      let proxyClosePromise: Promise<void> | undefined;
      const stopProxy = () => proxyClosePromise ??= proxy.close().catch(() => {});
      const leaseMonitor = setInterval(() => {
        try {
          if (!gatewayPolicy.isLeaseActive(input.lease.taskId, input.lease.fence)) {
            clearInterval(leaseMonitor);
            void stopProxy();
          }
        } catch {
          clearInterval(leaseMonitor);
          void stopProxy();
        }
      }, 250);
      leaseMonitor.unref();
      let cleanupPromise: Promise<void> | undefined;
      const cleanup = () => cleanupPromise ??= (async () => {
        clearInterval(leaseMonitor);
        await Promise.all([stopProxy(), config!.dispose()]);
      })();
      return {
        client: process.client,
        pid: process.pid,
        terminate: signal => process.terminate(signal),
        stopReason: () => process.stopReason?.() ?? null,
        waitForExit: async () => {
          const result = await process.waitForExit();
          await cleanup();
          return result;
        },
      };
    } catch (error) {
      await Promise.allSettled([proxy.close(), config?.dispose() ?? Promise.resolve()]);
      throw error;
    }
  };
}
