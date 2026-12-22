import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createPiProxyAgentDirectory } from '../src/pi-proxy-config.ts';

const model = { id: 'llmtrack/test-model', name: 'Test model', contextWindow: 32768, maxTokens: 4096,
  costPerMillion: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 } };

test('writes a Pi OpenAI-compatible config with only the local lease token and restrictive modes', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'hc-pi-config-test-'));
  const token = 'local-lease-token-123456789012345678901234';
  try {
    const config = await createPiProxyAgentDirectory({ workerStateDirectory: parent,
      proxyBaseUrl: 'http://127.0.0.1:45001', localToken: token, models: [model] });
    const directoryMode = (await stat(config.agentDirectory)).mode & 0o777;
    const fileMode = (await stat(join(config.agentDirectory, 'models.json'))).mode & 0o777;
    const parsed = JSON.parse(await readFile(join(config.agentDirectory, 'models.json'), 'utf8')) as {
      providers: Record<string, { baseUrl: string; api: string; apiKey: string; models: { id: string; cost: typeof model.costPerMillion }[] }>;
    };
    const provider = parsed.providers['hc-lease-proxy'];
    assert.equal(config.env.PI_CODING_AGENT_DIR, config.agentDirectory);
    assert.equal(directoryMode, 0o700);
    assert.equal(fileMode, 0o600);
    assert.equal(provider.baseUrl, 'http://127.0.0.1:45001/v1');
    assert.equal(provider.api, 'openai-completions');
    assert.equal(provider.apiKey, token);
    assert.equal(provider.models[0]?.id, model.id);
    assert.deepEqual(provider.models[0]?.cost, model.costPerMillion);
    assert.equal(JSON.stringify(parsed).includes('upstream'), false);
    await config.dispose();
    await assert.rejects(() => stat(config.agentDirectory));
  } finally { await rm(parent, { recursive: true, force: true }); }
});

test('rejects public endpoints, unsafe tokens, duplicate IDs, invalid model limits and symlink roots', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'hc-pi-config-test-'));
  const config = { workerStateDirectory: parent, proxyBaseUrl: 'http://127.0.0.1:9000', localToken: 'local-lease-token-123456789012345678901234', models: [model] };
  try {
    await assert.rejects(() => createPiProxyAgentDirectory({ ...config, proxyBaseUrl: 'https://gateway.example/v1' }), /loopback/);
    await assert.rejects(() => createPiProxyAgentDirectory({ ...config, proxyBaseUrl: 'http://127.0.0.1:9000/other' }), /loopback/);
    await assert.rejects(() => createPiProxyAgentDirectory({ ...config, localToken: 'upstream-secret' }), /token/);
    await assert.rejects(() => createPiProxyAgentDirectory({ ...config, models: [model, model] }), /duplicate/);
    await assert.rejects(() => createPiProxyAgentDirectory({ ...config, models: [{ ...model, maxTokens: model.contextWindow + 1 }] }), /constraints/);
    const alias = join(parent, 'alias');
    const real = await realpath(parent);
    await symlink(real, alias, 'dir');
    await assert.rejects(() => createPiProxyAgentDirectory({ ...config, workerStateDirectory: alias }), /real directory/);
  } finally { await rm(parent, { recursive: true, force: true }); }
});
