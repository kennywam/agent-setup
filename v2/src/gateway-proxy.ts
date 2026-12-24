import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export type GatewayProxyPolicy = {
  taskId: string;
  leaseFence: number;
  approvedGatewayUrl: string;
  models: readonly string[];
  maxRequests: number;
  maxOutputTokens: number;
  maxOutputTokensPerRequest: number;
  /** Optional atomic durable reservation supplied by the controller-owned budget ledger. */
  reserveOutput?(taskId: string, fence: number, requestedTokens: number): { reservedRequests: number; reservedOutputTokens: number } | null;
  maxRequestBytes?: number;
  /** Must verify the exact task, fence and live lease against durable controller state. */
  isLeaseActive(taskId: string, fence: number): boolean;
  /** Read only inside the trusted proxy process. Never pass the returned value to Pi. */
  upstreamKey(): string;
  fetchImpl?: typeof fetch;
};

export type GatewayProxyHandle = {
  baseUrl: string;
  /** Per-lease credential intended only for the Pi process environment. */
  localToken: string;
  close(): Promise<void>;
  usage(): { reservedRequests: number; reservedOutputTokens: number; uncertainUpstreamOperations: number };
};

/** Everything Pi's openai-completions client sends. Gateway routing fields (models, route, provider, plugins) stay out:
 * they can select a model or billable service outside the allowlist. */
const FORWARDED_FIELDS = new Set(['model', 'messages', 'stream', 'stream_options', 'store', 'max_tokens', 'max_completion_tokens', 'n',
  'temperature', 'top_p', 'stop', 'seed', 'response_format', 'tools', 'tool_choice', 'parallel_tool_calls', 'tool_stream',
  'reasoning', 'reasoning_effort', 'thinking', 'enable_thinking', 'chat_template_kwargs', 'prompt_cache_key', 'prompt_cache_retention']);
const MAX_BODY_DEFAULT = 1_048_576;
const MAX_POLICY_REQUESTS = 100;
const MAX_POLICY_TOKENS = 1_000_000;

function validPolicy(policy: GatewayProxyPolicy) {
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(policy.taskId) || !Number.isSafeInteger(policy.leaseFence) || policy.leaseFence < 1)
    throw Error('invalid task lease');
  const url = new URL(policy.approvedGatewayUrl);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', '::1', 'localhost'].includes(url.hostname)))
    throw Error('gateway must use HTTPS except for loopback test gateways');
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  if (!url.pathname.endsWith('/v1/')) throw Error('gateway URL must be the /v1 API root');
  if (url.username || url.password || url.search || url.hash) throw Error('gateway URL cannot contain credentials, query or fragment');
  if (!Array.isArray(policy.models) || policy.models.length < 1 || policy.models.length > 100 || new Set(policy.models).size !== policy.models.length || policy.models.some(m => !/^[A-Za-z0-9_.:/-]{1,160}$/.test(m)))
    throw Error('invalid approved model allowlist');
  if (!Number.isSafeInteger(policy.maxRequests) || policy.maxRequests < 1 || policy.maxRequests > MAX_POLICY_REQUESTS ||
      !Number.isSafeInteger(policy.maxOutputTokens) || policy.maxOutputTokens < 1 || policy.maxOutputTokens > MAX_POLICY_TOKENS ||
      !Number.isSafeInteger(policy.maxOutputTokensPerRequest) || policy.maxOutputTokensPerRequest < 1 || policy.maxOutputTokensPerRequest > policy.maxOutputTokens)
    throw Error('invalid inference budget');
  if (typeof policy.isLeaseActive !== 'function' || typeof policy.upstreamKey !== 'function') throw Error('missing trusted proxy authority');
  return url;
}

function bearerMatches(request: IncomingMessage, expected: Buffer) {
  const header = request.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  const supplied = Buffer.from(header.slice(7));
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

async function readBody(request: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) throw Error('request body too large');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, size);
}

function sendJson(response: ServerResponse, status: number, body: unknown) {
  const data = Buffer.from(JSON.stringify(body));
  response.writeHead(status, { 'content-type': 'application/json', 'content-length': String(data.length), 'cache-control': 'no-store' });
  response.end(data);
}

/** Local credential broker for one task lease. This is a credential boundary, not an OS sandbox. */
export async function startLeaseScopedGatewayProxy(policy: GatewayProxyPolicy): Promise<GatewayProxyHandle> {
  const gateway = validPolicy(policy);
  const localToken = randomBytes(32).toString('base64url');
  const localTokenBytes = Buffer.from(localToken);
  const fetchImpl = policy.fetchImpl ?? fetch;
  let reservedRequests = 0;
  let reservedOutputTokens = 0;
  let uncertainUpstreamOperations = 0;
  const active = new Set<AbortController>();
  let closing = false;

  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    if (closing) return sendJson(response, 503, { error: { type: 'proxy_closed' } });
    const remote = request.socket.remoteAddress;
    if (remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1')
      return sendJson(response, 403, { error: { type: 'loopback_only' } });
    if (!bearerMatches(request, localTokenBytes)) return sendJson(response, 401, { error: { type: 'unauthorized' } });
    if (!policy.isLeaseActive(policy.taskId, policy.leaseFence)) return sendJson(response, 403, { error: { type: 'lease_revoked' } });

    if (!URL.canParse(request.url ?? '/', 'http://127.0.0.1')) return sendJson(response, 400, { error: { type: 'invalid_target' } });
    const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
    if (request.method === 'GET' && pathname === '/v1/models') {
      return sendJson(response, 200, { object: 'list', data: policy.models.map(id => ({ id, object: 'model', owned_by: 'llmtrack' })) });
    }
    if (request.method !== 'POST' || pathname !== '/v1/chat/completions')
      return sendJson(response, 404, { error: { type: 'unsupported_route' } });

    let payload: Record<string, unknown>;
    try {
      const raw = await readBody(request, policy.maxRequestBytes ?? MAX_BODY_DEFAULT);
      const parsed: unknown = JSON.parse(raw.toString('utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error('invalid request');
      payload = parsed as Record<string, unknown>;
    } catch (error) {
      return sendJson(response, error instanceof Error && error.message === 'request body too large' ? 413 : 400,
        { error: { type: error instanceof Error && error.message === 'request body too large' ? 'request_too_large' : 'invalid_json' } });
    }
    if (!policy.isLeaseActive(policy.taskId, policy.leaseFence))
      return sendJson(response, 403, { error: { type: 'lease_revoked' } });
    if (typeof payload.model !== 'string' || !policy.models.includes(payload.model))
      return sendJson(response, 403, { error: { type: 'model_not_allowed' } });
    const unsupported = Object.keys(payload).find(field => !FORWARDED_FIELDS.has(field));
    if (unsupported) return sendJson(response, 400, { error: { type: 'unsupported_field', field: unsupported.slice(0, 64) } });
    if (payload.tools !== undefined && (!Array.isArray(payload.tools) || payload.tools.some(tool => (tool as { type?: unknown } | null)?.type !== 'function')))
      return sendJson(response, 400, { error: { type: 'unsupported_tool_type' } });
    const tokenLimits = [payload.max_tokens, payload.max_completion_tokens].filter(value => value !== undefined);
    if (tokenLimits.length === 0 || tokenLimits.some(value => !Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > policy.maxOutputTokensPerRequest))
      return sendJson(response, 400, { error: { type: 'output_limit_exceeded' } });
    if (payload.n !== undefined && payload.n !== 1)
      return sendJson(response, 400, { error: { type: 'multiple_choices_not_allowed' } });
    const requestedTokens = Math.max(...tokenLimits as number[]);
    if (!policy.reserveOutput && (reservedRequests >= policy.maxRequests || reservedOutputTokens + requestedTokens > policy.maxOutputTokens))
      return sendJson(response, 429, { error: { type: 'lease_budget_exhausted' } });

    // Reserve before any asynchronous work. Ambiguous/failed upstream calls consume their reservation.
    if (policy.reserveOutput) {
      let durableReservation: { reservedRequests: number; reservedOutputTokens: number } | null;
      try { durableReservation = policy.reserveOutput(policy.taskId, policy.leaseFence, requestedTokens); }
      catch { return sendJson(response, 503, { error: { type: 'budget_reservation_unavailable' } }); }
      if (!durableReservation) return sendJson(response, 429, { error: { type: 'lease_budget_exhausted_or_revoked' } });
      reservedRequests = durableReservation.reservedRequests;
      reservedOutputTokens = durableReservation.reservedOutputTokens;
    } else {
      reservedRequests += 1;
      reservedOutputTokens += requestedTokens;
    }
    let upstreamKey: string;
    try { upstreamKey = policy.upstreamKey(); }
    catch { return sendJson(response, 503, { error: { type: 'gateway_credential_unavailable' } }); }
    if (!upstreamKey) return sendJson(response, 503, { error: { type: 'gateway_credential_unavailable' } });

    const controller = new AbortController();
    active.add(controller);
    let downstreamGone = false;
    response.on('close', () => {
      if (!response.writableEnded) {
        downstreamGone = true;
        uncertainUpstreamOperations += 1;
        controller.abort();
      }
    });
    try {
      const upstream = await fetchImpl(new URL('chat/completions', gateway), {
        method: 'POST',
        redirect: 'error',
        headers: { 'authorization': `Bearer ${upstreamKey}`, 'content-type': 'application/json', 'accept': request.headers.accept ?? 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (downstreamGone) return;
      response.writeHead(upstream.status, {
        'content-type': upstream.headers.get('content-type') ?? 'application/json',
        // No content-length: fetch has already decompressed the body.
        'cache-control': 'no-store',
      });
      if (upstream.body) await pipeline(Readable.fromWeb(upstream.body as import('node:stream/web').ReadableStream), response);
      else response.end();
    } catch {
      if (!downstreamGone && !response.headersSent) sendJson(response, 502, { error: { type: 'gateway_unavailable' } });
      // Aborting a local fetch does not prove that LLMTrack/provider work stopped.
      if (!downstreamGone) uncertainUpstreamOperations += 1;
    } finally {
      active.delete(controller);
    }
  };
  const server: Server = createServer((request, response) => {
    handle(request, response).catch(() => {
      if (response.headersSent) response.destroy();
      else sendJson(response, 503, { error: { type: 'proxy_unavailable' } });
    });
  });
  server.on('clientError', (_error, socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('proxy failed to bind loopback port');
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    localToken,
    usage: () => ({ reservedRequests, reservedOutputTokens, uncertainUpstreamOperations }),
    close: () => new Promise<void>((resolve, reject) => {
      closing = true;
      for (const controller of active) controller.abort();
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    }),
  };
}
