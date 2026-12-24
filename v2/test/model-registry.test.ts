import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyGatewayFailure,
  GatewayModelClient,
  ModelRegistry,
  type ModelCapabilities,
  type ModelPolicy,
} from "../src/model-registry.ts";
const caps: ModelCapabilities = {
  chat: true,
  streaming: true,
  toolCalls: true,
  jsonSchema: false,
  contextWindow: 128000,
  maxOutputTokens: 8192,
};
const policy: ModelPolicy = {
  id: "router/model-a",
  routeId: "llmtrack-route-a",
  pricing: "paid",
  maxOutputTokens: 128,
  allowProbe: true,
  budgetClass: "existing-test-envelope",
};
function setup(t: { after: (f: () => void) => void }) {
  const d = mkdtempSync(join(tmpdir(), "hc-models-"));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  let now = 10000;
  const registry = new ModelRegistry(join(d, "models.sqlite"), 1000, () => now);
  t.after(() => registry.close());
  return {
    registry,
    advance: (n: number) => {
      now += n;
    },
  };
}
test("catalogue discovery, missing and untested states stay distinct", (t) => {
  const { registry } = setup(t);
  const s = registry.refresh(
    { modelIds: ["router/model-a", "router/model-b"], fetchedAt: 9000 },
    [policy, { ...policy, id: "router/model-missing", pricing: "free" }],
  );
  assert.equal(s.lastGoodAt, 9000);
  assert.equal(s.models.find((m) => m.id === policy.id)?.state, "untested");
  assert.equal(
    s.models.find((m) => m.id === "router/model-b")?.state,
    "discovered",
  );
  assert.equal(
    s.models.find((m) => m.id === "router/model-missing")?.state,
    "failed",
  );
});
test("only policy-approved exact-model probe verifies and no fallback is selected", (t) => {
  const { registry } = setup(t);
  registry.refresh({ modelIds: [policy.id], fetchedAt: 9000 }, [policy]);
  assert.throws(
    () =>
      registry.verify(policy.id, { ...policy, allowProbe: false }, () => {
        throw Error("must not probe");
      }),
    /policy-authorized/,
  );
  const m = registry.verify(policy.id, policy, () => ({
    ok: true,
    capabilities: caps,
    evidenceRef: "gateway-test:abc123",
  }));
  assert.equal(m.state, "verified");
  assert.equal(m.pricing, "paid");
  assert.equal(
    registry.selectExact(policy.id, [policy.id], policy).id,
    policy.id,
  );
  assert.throws(
    () => registry.selectExact("router/model-b", [policy.id], policy),
    /outside/,
  );
});
test("stale evidence and failed refresh preserve last-known-good catalogue", (t) => {
  const { registry, advance } = setup(t);
  registry.refresh({ modelIds: [policy.id], fetchedAt: 9000 }, [policy]);
  registry.verify(policy.id, policy, () => ({
    ok: true,
    capabilities: caps,
    evidenceRef: "probe:1",
  }));
  advance(1001);
  assert.equal(registry.getState().models[0]?.state, "stale");
  const s = registry.markRefreshFailed({ status: 429, code: "rate_limit" });
  assert.equal(s.lastGoodAt, 9000);
  assert.equal(s.models[0]?.state, "stale");
  assert.equal(s.models[0]?.failure, "rate_limit");
});
test("probe failures and limits are retained", (t) => {
  const { registry } = setup(t);
  registry.refresh({ modelIds: [policy.id], fetchedAt: 9000 }, [policy]);
  const m = registry.verify(policy.id, policy, () => ({
    ok: false,
    capabilities: caps,
    failure: "insufficient_credits",
    evidenceRef: "gateway-test:credit",
  }));
  assert.equal(m.state, "failed");
  assert.equal(m.failure, "insufficient_credits");
  assert.throws(
    () =>
      registry.verify(policy.id, { ...policy, maxOutputTokens: 9000 }, () => {
        throw Error("must not probe");
      }),
    /allowance/,
  );
});
test("gateway failures have stable classifications", () => {
  assert.equal(
    classifyGatewayFailure({ status: 402, code: "balance_low" }),
    "insufficient_credits",
  );
  assert.equal(classifyGatewayFailure({ status: 429 }), "rate_limit");
  assert.equal(classifyGatewayFailure({ status: 413 }), "token_limit");
  assert.equal(classifyGatewayFailure({ status: 404 }), "unsupported");
  assert.equal(
    classifyGatewayFailure({ status: 503, source: "provider" }),
    "provider_error",
  );
  assert.equal(
    classifyGatewayFailure({ status: null, source: "network" }),
    "network",
  );
});
test("gateway model client restricts transport and never stores credentials", async (t) => {
  const { registry } = setup(t);
  let requested = "";
  let authorization = "";
  const client = new GatewayModelClient(
    "https://llmtrack.example/v1",
    "https://llmtrack.example/v1",
    () => "test-secret",
    async (input, init) => {
      requested = input.toString();
      authorization = String(new Headers(init.headers).get("authorization"));
      return new Response(JSON.stringify({ data: [{ id: policy.id }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
    () => 9000,
  );
  const result = await registry.syncFromGateway(client, [policy]);
  assert.equal(requested, "https://llmtrack.example/v1/models");
  assert.equal(authorization, "Bearer test-secret");
  assert.equal(result.models[0]?.state, "untested");
  assert.ok(!JSON.stringify(result).includes("test-secret"));
  assert.throws(
    () =>
      new GatewayModelClient(
        "https://api.openai.com/v1",
        "https://llmtrack.example/v1",
        () => "key",
      ),
    /does not match the approved LLMTrack endpoint/,
  );
  assert.throws(
    () =>
      new GatewayModelClient(
        "http://public.example/v1",
        "http://public.example/v1",
        () => "key",
      ),
    /HTTPS or loopback/,
  );
});
test("gateway catalogue failures preserve prior model data and stop automatic routing", async (t) => {
  const { registry } = setup(t);
  registry.refresh({ modelIds: [policy.id], fetchedAt: 9000 }, [policy]);
  const client = new GatewayModelClient(
    "https://llmtrack.example/v1",
    "https://llmtrack.example/v1",
    () => "key",
    async () => new Response("", { status: 429 }),
  );
  const state = await registry.syncFromGateway(client, [policy]);
  assert.equal(state.lastGoodAt, 9000);
  assert.equal(state.models[0]?.state, "stale");
  assert.equal(state.models[0]?.failure, "rate_limit");
  assert.throws(
    () => registry.selectExact(policy.id, [policy.id], policy),
    /not currently verified/,
  );
});
test("route policy changes invalidate prior verification evidence", (t) => {
  const { registry } = setup(t);
  registry.refresh({ modelIds: [policy.id], fetchedAt: 9000 }, [policy]);
  registry.verify(policy.id, policy, () => ({
    ok: true,
    capabilities: caps,
    evidenceRef: "probe:route-a",
  }));
  const changedRoute = { ...policy, routeId: "llmtrack-route-b" };
  const refreshed = registry.refresh(
    { modelIds: [policy.id], fetchedAt: 9001 },
    [changedRoute],
  );
  assert.equal(refreshed.models[0]?.state, "untested");
  assert.equal(refreshed.models[0]?.evidenceRef, null);
  assert.throws(
    () => registry.selectExact(policy.id, [policy.id], changedRoute),
    /not currently verified/,
  );
});
test("last-known-good catalogue survives registry restart", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "hc-model-restart-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "models.sqlite");
  const first = new ModelRegistry(path, 60_000, () => 10_000);
  first.refresh({ modelIds: [policy.id], fetchedAt: 9000 }, [policy]);
  first.close();
  const restarted = new ModelRegistry(path, 60_000, () => 10_100);
  t.after(() => restarted.close());
  assert.equal(restarted.getState().lastGoodAt, 9000);
  assert.equal(restarted.getState().models[0]?.id, policy.id);
  assert.equal(restarted.getState().models[0]?.state, "untested");
});
test("failed probe is never carried forward as verification evidence", (t) => {
  const { registry } = setup(t);
  registry.refresh({ modelIds: [policy.id], fetchedAt: 9000 }, [policy]);
  registry.verify(policy.id, policy, () => ({
    ok: false,
    capabilities: caps,
    failure: "rate_limit",
    evidenceRef: "probe:rate-limited",
  }));
  const refreshed = registry.refresh(
    { modelIds: [policy.id], fetchedAt: 9001 },
    [policy],
  );
  assert.equal(refreshed.models[0]?.state, "untested");
  assert.equal(refreshed.models[0]?.evidenceRef, null);
});

test("one failed catalogue refresh does not discard still-valid verification evidence", (t) => {
  const { registry } = setup(t);
  registry.refresh({ modelIds: [policy.id], fetchedAt: 9000 }, [policy]);
  registry.verify(policy.id, policy, () => ({ ok: true, capabilities: caps, evidenceRef: "gateway-test:abc123" }));
  const failed = registry.markRefreshFailed({ status: 503, source: "gateway" });
  assert.equal(failed.models[0]?.state, "stale");
  assert.equal(failed.models[0]?.failure, "gateway_error");
  assert.throws(() => registry.selectExact(policy.id, [policy.id], policy), /not currently verified/);
  const recovered = registry.refresh({ modelIds: [policy.id], fetchedAt: 9500 }, [policy]);
  assert.equal(recovered.models[0]?.state, "verified");
  assert.equal(recovered.models[0]?.failure, null);
});
