import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
export type ModelState =
  | "discovered"
  | "verified"
  | "failed"
  | "stale"
  | "untested";
export type ModelPricing = "free" | "paid" | "unknown";
export type ModelFailure =
  | "unavailable"
  | "unsupported"
  | "rate_limit"
  | "insufficient_credits"
  | "token_limit"
  | "provider_error"
  | "gateway_error"
  | "authentication"
  | "network";
export type ModelCapabilities = {
  chat: boolean;
  streaming: boolean;
  toolCalls: boolean;
  jsonSchema: boolean;
  contextWindow: number | null;
  maxOutputTokens: number | null;
};
export type ModelRecord = {
  id: string;
  state: ModelState;
  pricing: ModelPricing;
  capabilities: ModelCapabilities;
  failure: ModelFailure | null;
  evidenceAt: number | null;
  evidenceRef: string | null;
  policyFingerprint: string | null;
  discoveredAt: number;
  updatedAt: number;
};
export type ModelPolicy = {
  id: string;
  routeId: string;
  pricing: Exclude<ModelPricing, "unknown">;
  maxOutputTokens: number;
  allowProbe: boolean;
  budgetClass: string;
};
export type ProbeEvidence = {
  ok: boolean;
  capabilities: ModelCapabilities;
  failure?: ModelFailure;
  evidenceRef: string;
};
export type GatewayCatalogue = { modelIds: string[]; fetchedAt: number };
export type RegistryState = {
  lastGoodAt: number | null;
  models: ModelRecord[];
};
export type GatewayErrorInfo = {
  status: number | null;
  code?: string;
  source?: "gateway" | "provider" | "network";
};
export function classifyGatewayFailure(error: GatewayErrorInfo): ModelFailure {
  const code = (error.code ?? "").toLowerCase();
  if (error.source === "network" || error.status === null) return "network";
  if (error.status === 401 || error.status === 403) return "authentication";
  if (error.status === 402 || /credit|balance|quota_exhausted/.test(code))
    return "insufficient_credits";
  if (error.status === 429 || /rate.?limit/.test(code)) return "rate_limit";
  if (error.status === 413 || /token|context|length/.test(code))
    return "token_limit";
  if (error.status === 404 || /model_not_found|unsupported_model/.test(code))
    return "unsupported";
  if (error.status === 400 && /model/.test(code)) return "unavailable";
  return error.source === "provider" ? "provider_error" : "gateway_error";
}

export class GatewayRequestError extends Error {
  readonly info: GatewayErrorInfo;
  constructor(message: string, info: GatewayErrorInfo) {
    super(message);
    this.info = info;
  }
}
export type FetchLike = (input: URL, init: RequestInit) => Promise<Response>;
/** Read-only /v1/models client. Credentials are supplied at call time and never persisted. */
export class GatewayModelClient {
  private readonly base: URL;
  private readonly key: () => string;
  private readonly fetcher: FetchLike;
  private readonly clock: () => number;
  constructor(
    baseUrl: string,
    approvedGatewayUrl: string,
    key: () => string,
    fetcher: FetchLike = fetch,
    clock: () => number = Date.now,
  ) {
    this.key = key;
    this.fetcher = fetcher;
    this.clock = clock;
    const parsed = new URL(baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
    const approved = new URL(
      approvedGatewayUrl.endsWith("/")
        ? approvedGatewayUrl
        : `${approvedGatewayUrl}/`,
    );
    if (parsed.href !== approved.href)
      throw new Error(
        "gateway URL does not match the approved LLMTrack endpoint",
      );
    if (
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash ||
      !(
        parsed.protocol === "https:" ||
        (parsed.protocol === "http:" &&
          ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname))
      )
    )
      throw new Error(
        "gateway URL must use HTTPS or loopback HTTP without embedded credentials",
      );
    this.base = parsed;
  }
  async listModels(): Promise<GatewayCatalogue> {
    const token = this.key();
    if (!token || token.length > 4096)
      throw new GatewayRequestError("gateway credential unavailable", {
        status: 401,
        source: "gateway",
      });
    let response: Response;
    try {
      response = await this.fetcher(new URL("models", this.base), {
        method: "GET",
        redirect: "manual",
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
        },
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      throw new GatewayRequestError("gateway model request failed", {
        status: null,
        source: "network",
      });
    }
    if (response.status >= 300 && response.status < 400)
      throw new GatewayRequestError("gateway redirects are rejected", {
        status: response.status,
        source: "gateway",
      });
    if (!response.ok)
      throw new GatewayRequestError("gateway model request was rejected", {
        status: response.status,
        source: "gateway",
      });
    const length = Number(response.headers.get("content-length") ?? "0");
    if (length > 2_000_000)
      throw new GatewayRequestError("gateway catalogue exceeds size limit", {
        status: 502,
        source: "gateway",
      });
    let payload: unknown;
    try {
      const raw = await response.text();
      if (raw.length > 2_000_000) throw new Error("oversize");
      payload = JSON.parse(raw);
    } catch {
      throw new GatewayRequestError("gateway catalogue is malformed", {
        status: 502,
        source: "gateway",
      });
    }
    if (
      !payload ||
      typeof payload !== "object" ||
      !Array.isArray((payload as { data?: unknown }).data)
    )
      throw new GatewayRequestError("gateway catalogue schema is invalid", {
        status: 502,
        source: "gateway",
      });
    const ids = (payload as { data: unknown[] }).data.map((item) => {
      if (
        !item ||
        typeof item !== "object" ||
        typeof (item as { id?: unknown }).id !== "string"
      )
        throw new GatewayRequestError("gateway catalogue schema is invalid", {
          status: 502,
          source: "gateway",
        });
      return (item as { id: string }).id;
    });
    return { modelIds: ids, fetchedAt: this.clock() };
  }
}
function validatePolicy(policy: ModelPolicy) {
  validModelId(policy.id);
  if (!/^[A-Za-z0-9_.:@+-]{1,128}$/.test(policy.routeId))
    throw new Error("invalid gateway route identity");
  if (policy.pricing !== "free" && policy.pricing !== "paid")
    throw new Error("invalid model pricing policy");
  if (
    !Number.isSafeInteger(policy.maxOutputTokens) ||
    policy.maxOutputTokens < 1 ||
    policy.maxOutputTokens > 8192
  )
    throw new Error("invalid output-token allowance");
  if (typeof policy.allowProbe !== "boolean")
    throw new Error("invalid probe policy");
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(policy.budgetClass))
    throw new Error("invalid budget class");
}
function policyFingerprint(policy: ModelPolicy) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        policy.id,
        policy.routeId,
        policy.pricing,
        policy.maxOutputTokens,
        policy.budgetClass,
      ]),
    )
    .digest("hex");
}
function validModelId(id: string) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:/@+-]{0,255}$/.test(id))
    throw new Error("invalid model ID");
  return id;
}
function validCaps(c: ModelCapabilities) {
  for (const b of [c.chat, c.streaming, c.toolCalls, c.jsonSchema])
    if (typeof b !== "boolean") throw new Error("invalid model capabilities");
  for (const n of [c.contextWindow, c.maxOutputTokens])
    if (n !== null && (!Number.isSafeInteger(n) || n < 1 || n > 10_000_000))
      throw new Error("invalid model token limit");
}
/** Durable catalogue. Discovery alone never grants execution permission. */
export class ModelRegistry {
  private readonly db: DatabaseSync;
  private closed = false;
  private readonly staleAfterMs: number;
  private readonly clock: () => number;
  constructor(
    path: string,
    staleAfterMs = 15 * 60_000,
    clock: () => number = Date.now,
  ) {
    if (
      !Number.isSafeInteger(staleAfterMs) ||
      staleAfterMs < 1000 ||
      staleAfterMs > 7 * 24 * 60 * 60_000
    )
      throw new Error("invalid model staleness interval");
    this.staleAfterMs = staleAfterMs;
    this.clock = clock;
    this.db = new DatabaseSync(path);
    this.db.exec(
      "PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; BEGIN IMMEDIATE;",
    );
    try {
      const version = (
        this.db.prepare("PRAGMA user_version").get() as { user_version: number }
      ).user_version;
      if (version > 1)
        throw new Error("model registry schema is newer than this binary");
      if (version === 0)
        this.db.exec(
          `CREATE TABLE registry_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);CREATE TABLE models(id TEXT PRIMARY KEY,state TEXT NOT NULL,pricing TEXT NOT NULL,capabilities_json TEXT NOT NULL,failure TEXT,evidence_at INTEGER,evidence_ref TEXT,policy_fingerprint TEXT,discovered_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);PRAGMA user_version=1;`,
        );
      const integrity = this.db.prepare("PRAGMA integrity_check").all() as {
        integrity_check: string;
      }[];
      if (integrity.length !== 1 || integrity[0]?.integrity_check !== "ok")
        throw new Error("model registry integrity check failed");
      this.db.exec("COMMIT;");
    } catch (e) {
      this.db.exec("ROLLBACK;");
      this.db.close();
      throw e;
    }
  }
  close() {
    if (this.closed) return;
    this.db.close();
    this.closed = true;
  }
  getState(): RegistryState {
    const last = this.db
      .prepare("SELECT value FROM registry_meta WHERE key='last_good_at'")
      .get() as { value: string } | undefined;
    const rows = this.db
      .prepare(
        "SELECT id,state,pricing,capabilities_json,failure,evidence_at,evidence_ref,policy_fingerprint,discovered_at,updated_at FROM models ORDER BY id",
      )
      .all() as {
      id: string;
      state: ModelState;
      pricing: ModelPricing;
      capabilities_json: string;
      failure: ModelFailure | null;
      evidence_at: number | null;
      evidence_ref: string | null;
      policy_fingerprint: string | null;
      discovered_at: number;
      updated_at: number;
    }[];
    const cutoff = this.clock() - this.staleAfterMs;
    const refreshFailure = (
      this.db
        .prepare("SELECT value FROM registry_meta WHERE key='refresh_failure'")
        .get() as { value: ModelFailure } | undefined
    )?.value;
    return {
      lastGoodAt: last ? Number(last.value) : null,
      models: rows.map((r) => ({
        id: r.id,
        state:
          refreshFailure || (r.evidence_at !== null && r.evidence_at < cutoff)
            ? "stale"
            : r.state,
        pricing: r.pricing,
        capabilities: JSON.parse(r.capabilities_json) as ModelCapabilities,
        failure: refreshFailure ?? r.failure,
        evidenceAt: r.evidence_at,
        evidenceRef: r.evidence_ref,
        policyFingerprint: r.policy_fingerprint,
        discoveredAt: r.discovered_at,
        updatedAt: r.updated_at,
      })),
    };
  }
  refresh(catalogue: GatewayCatalogue, configured: ModelPolicy[]) {
    if (
      !Array.isArray(catalogue.modelIds) ||
      catalogue.modelIds.length > 10000 ||
      !Number.isSafeInteger(catalogue.fetchedAt)
    )
      throw new Error("invalid gateway catalogue");
    configured.forEach(validatePolicy);
    const ids = [...new Set(catalogue.modelIds.map(validModelId))],
      policies = new Map(configured.map((p) => [validModelId(p.id), p]));
    if (policies.size !== configured.length)
      throw new Error("duplicate model policy");
    const now = this.clock();
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const previous = this.db
        .prepare(
          "SELECT id,state,pricing,capabilities_json,evidence_at,evidence_ref,policy_fingerprint,discovered_at FROM models",
        )
        .all() as {
        id: string;
        state: ModelState;
        pricing: ModelPricing;
        capabilities_json: string;
        evidence_at: number | null;
        evidence_ref: string | null;
        policy_fingerprint: string | null;
        discovered_at: number;
      }[];
      const old = new Map(previous.map((r) => [r.id, r]));
      this.db.prepare("DELETE FROM models").run();
      const insert = this.db.prepare(
        "INSERT INTO models(id,state,pricing,capabilities_json,failure,evidence_at,evidence_ref,policy_fingerprint,discovered_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
      );
      for (const id of new Set([...ids, ...policies.keys()])) {
        const exists = ids.includes(id),
          policy = policies.get(id),
          row = old.get(id);
        const fingerprint = policy ? policyFingerprint(policy) : null;
        const prior =
          row?.state === "verified" &&
          row.evidence_at !== null &&
          row.evidence_at !== undefined &&
          now - row.evidence_at <= this.staleAfterMs &&
          row.policy_fingerprint === fingerprint;
        const state: ModelState = exists
          ? prior && row?.state === "verified"
            ? "verified"
            : policy
              ? "untested"
              : "discovered"
          : "failed";
        const failure: ModelFailure | null = exists ? null : "unavailable";
        const pricing = policy?.pricing ?? row?.pricing ?? "unknown";
        const capabilities = row
          ? (JSON.parse(row.capabilities_json) as ModelCapabilities)
          : {
              chat: false,
              streaming: false,
              toolCalls: false,
              jsonSchema: false,
              contextWindow: null,
              maxOutputTokens: null,
            };
        insert.run(
          id,
          state,
          pricing,
          JSON.stringify(capabilities),
          failure,
          prior ? row!.evidence_at : null,
          prior ? row!.evidence_ref : null,
          prior ? row!.policy_fingerprint : fingerprint,
          row?.discovered_at ?? now,
          now,
        );
      }
      this.db
        .prepare(
          "INSERT INTO registry_meta(key,value) VALUES('last_good_at',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        )
        .run(String(catalogue.fetchedAt));
      this.db
        .prepare("DELETE FROM registry_meta WHERE key='refresh_failure'")
        .run();
      this.db.exec("COMMIT;");
    } catch (e) {
      this.db.exec("ROLLBACK;");
      throw e;
    }
    return this.getState();
  }
  async syncFromGateway(client: GatewayModelClient, configured: ModelPolicy[]) {
    try {
      return this.refresh(await client.listModels(), configured);
    } catch (error) {
      if (!(error instanceof GatewayRequestError)) throw error;
      return this.markRefreshFailed(error.info);
    }
  }
  markRefreshFailed(error: GatewayErrorInfo) {
    const failure = classifyGatewayFailure(error);
    // Kept apart from the model rows so one outage does not erase paid verification evidence.
    this.db
      .prepare(
        "INSERT INTO registry_meta(key,value) VALUES('refresh_failure',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
      .run(failure);
    return this.getState();
  }
  verify(
    id: string,
    policy: ModelPolicy,
    runProbe: (id: string, maxOutputTokens: number) => ProbeEvidence,
  ) {
    validatePolicy(policy);
    validModelId(id);
    if (policy.id !== id || !policy.allowProbe)
      throw new Error("model verification is not policy-authorized");
    if (policy.pricing === "paid" && !policy.budgetClass)
      throw new Error("paid model requires an explicit budget class");
    if (
      !Number.isSafeInteger(policy.maxOutputTokens) ||
      policy.maxOutputTokens < 1 ||
      policy.maxOutputTokens > 8192
    )
      throw new Error("invalid output-token allowance");
    const row = this.db.prepare("SELECT id FROM models WHERE id=?").get(id);
    if (!row) throw new Error("model is not in the discovered registry");
    const r = runProbe(id, policy.maxOutputTokens);
    validCaps(r.capabilities);
    if (
      typeof r.evidenceRef !== "string" ||
      !/^[A-Za-z0-9_.:@+-]{1,512}$/.test(r.evidenceRef)
    )
      throw new Error("invalid probe evidence reference");
    if (
      r.ok &&
      (!r.capabilities.chat ||
        r.capabilities.maxOutputTokens === null ||
        r.capabilities.maxOutputTokens < policy.maxOutputTokens)
    )
      throw new Error(
        "gateway model does not satisfy the approved output-token capability",
      );
    const now = this.clock(),
      state: ModelState = r.ok ? "verified" : "failed",
      failure = r.ok ? null : (r.failure ?? "provider_error");
    this.db
      .prepare(
        "UPDATE models SET state=?,pricing=?,capabilities_json=?,failure=?,evidence_at=?,evidence_ref=?,policy_fingerprint=?,updated_at=? WHERE id=?",
      )
      .run(
        state,
        policy.pricing,
        JSON.stringify(r.capabilities),
        failure,
        now,
        r.evidenceRef,
        policyFingerprint(policy),
        now,
        id,
      );
    return this.getState().models.find((m) => m.id === id)!;
  }
  selectExact(id: string, allowedIds: string[], policy: ModelPolicy) {
    validatePolicy(policy);
    if (!allowedIds.includes(id))
      throw new Error("model is outside the explicit routing policy");
    const m = this.getState().models.find((x) => x.id === id);
    if (
      !m ||
      m.state !== "verified" ||
      m.policyFingerprint !== policyFingerprint(policy)
    )
      throw new Error("model is not currently verified for this route policy");
    return m;
  }
  static safeEvidenceRef(namespace: string, value: string) {
    return `${namespace}:${createHash("sha256").update(value).digest("hex")}`;
  }
}
