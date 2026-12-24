import { chmod, lstat, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export type PiProxyModel = {
  id: string;
  name: string;
  contextWindow: number;
  maxTokens: number;
  costPerMillion: { input: number; output: number; cacheRead: number; cacheWrite: number };
};

export type PiProxyConfigInput = {
  /** Existing trusted, per-worker state directory. It must not be a symlink. */
  workerStateDirectory: string;
  proxyBaseUrl: string;
  localToken: string;
  models: readonly PiProxyModel[];
};

export type PiProxyAgentDirectory = {
  agentDirectory: string;
  env: { PI_CODING_AGENT_DIR: string };
  dispose(): Promise<void>;
};

function validate(input: PiProxyConfigInput) {
  const url = new URL(input.proxyBaseUrl);
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.pathname !== '/' || url.username || url.password || url.search || url.hash)
    throw Error('Pi proxy endpoint must be loopback HTTP without credentials or query');
  if (!input.localToken || !/^[A-Za-z0-9_-]{40,64}$/.test(input.localToken)) throw Error('invalid per-lease local token');
  if (!Array.isArray(input.models) || input.models.length < 1 || input.models.length > 100) throw Error('invalid approved Pi model list');
  const ids = new Set<string>();
  for (const model of input.models) {
    if (!/^[A-Za-z0-9_.:/-]{1,160}$/.test(model.id) || ids.has(model.id)) throw Error('invalid or duplicate model ID');
    ids.add(model.id);
    if (!model.name || model.name.length > 200 || !Number.isSafeInteger(model.contextWindow) || model.contextWindow < 1 ||
        !Number.isSafeInteger(model.maxTokens) || model.maxTokens < 1 || model.maxTokens > model.contextWindow) throw Error('invalid model constraints');
    const costs = model.costPerMillion;
    for (const value of [costs.input, costs.output, costs.cacheRead, costs.cacheWrite])
      if (!Number.isFinite(value) || value < 0) throw Error('invalid model pricing');
  }
  return url;
}

/** Create an isolated Pi agent directory containing only the per-lease local credential. */
export async function createPiProxyAgentDirectory(input: PiProxyConfigInput): Promise<PiProxyAgentDirectory> {
  const proxyUrl = validate(input);
  const requestedParent = resolve(input.workerStateDirectory);
  const parentInfo = await lstat(requestedParent);
  if (!parentInfo.isDirectory() || parentInfo.isSymbolicLink()) throw Error('worker state directory must be a real directory');
  const parent = await realpath(requestedParent);
  const agentDirectory = await mkdtemp(join(parent, 'pi-lease-'));
  await chmod(agentDirectory, 0o700);
  try {
    const configuration = {
      '$schema': 'https://pi.dev/schemas/models.schema.json',
      providers: {
        'hc-lease-proxy': {
          baseUrl: `${proxyUrl.origin}${proxyUrl.pathname.replace(/\/$/, '')}/v1`,
          api: 'openai-completions',
          apiKey: input.localToken,
          models: input.models.map(model => ({
            id: model.id,
            name: model.name,
            contextWindow: model.contextWindow,
            maxTokens: model.maxTokens,
            input: ['text'],
            cost: model.costPerMillion,
          })),
        },
      },
    };
    const configPath = join(agentDirectory, 'models.json');
    await writeFile(configPath, `${JSON.stringify(configuration, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await chmod(configPath, 0o600);
    return {
      agentDirectory,
      env: { PI_CODING_AGENT_DIR: agentDirectory },
      dispose: async () => { await rm(agentDirectory, { recursive: true, force: true }); },
    };
  } catch (error) {
    await rm(agentDirectory, { recursive: true, force: true });
    throw error;
  }
}
