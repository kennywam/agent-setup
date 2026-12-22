import { startLeaseScopedGatewayProxy, type GatewayProxyPolicy } from './gateway-proxy.ts';
import { createPiProxyAgentDirectory, type PiProxyModel } from './pi-proxy-config.ts';

export type PiLeaseIdentity = { taskId: string; workerId: string; stage: string; fence: number; token: string; until: number };
export type PiProcessInput = { cwd: string; sessionDir: string; lease: PiLeaseIdentity };
export type ManagedPiProcessLike<TClient = unknown> = {
  client: TClient;
  pid: number;
  waitForExit(): Promise<unknown>;
  terminate(signal: NodeJS.Signals): void;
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
  /** Factory creates the existing pinned Pi RPC process launcher with this exact env. */
  createProcessLauncher(env: NodeJS.ProcessEnv): PiProcessLauncher<TClient>;
};

const safeEnvironmentNames = new Set(['PATH', 'LANG', 'LC_ALL', 'TMPDIR', 'TMP', 'TEMP', 'TERM', 'CI']);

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
      const process = await options.createProcessLauncher(env)(input);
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
