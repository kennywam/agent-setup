import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runModelCli } from "../bin/hc-v2-models.ts";
import type { ModelPolicy } from "../src/model-registry.ts";
const policy: ModelPolicy = {
  id: "router/model-a",
  routeId: "existing-model-route",
  pricing: "paid",
  maxOutputTokens: 128,
  allowProbe: false,
  budgetClass: "existing-policy-only",
};
function fixture(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "hc-model-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const policyFile = join(dir, "policy.json");
  writeFileSync(
    policyFile,
    JSON.stringify({
      approvedGatewayUrl: "https://llmtrack.example/v1",
      models: [policy],
    }),
  );
  let stdout = "";
  let stderr = "";
  return {
    dir,
    policyFile,
    context: {
      env: { LLMTRACK_TEST_KEY: "secret" },
      stdout: {
        write: (text: string) => {
          stdout += text;
        },
      },
      stderr: {
        write: (text: string) => {
          stderr += text;
        },
      },
    },
    read: () => ({ stdout, stderr }),
  };
}
test("model CLI lists state without reading gateway credentials", async (t) => {
  const f = fixture(t);
  const result = await runModelCli(
    ["list", "--state-db", join(f.dir, "state.sqlite")],
    f.context,
  );
  assert.equal(result.exitCode, 0);
  assert.match(f.read().stdout, /"status":"ok"/);
  assert.ok(!f.read().stdout.includes("secret"));
});
test("model CLI refresh uses explicit LLMTrack endpoint and key env without exposing key", async (t) => {
  const f = fixture(t);
  let authorization = "";
  const result = await runModelCli(
    [
      "sync",
      "--state-db",
      join(f.dir, "state.sqlite"),
      "--policy-file",
      f.policyFile,
      "--key-env",
      "LLMTRACK_TEST_KEY",
      "--approved-gateway-url",
      "https://llmtrack.example/v1",
    ],
    {
      ...f.context,
      fetcher: async (_url, init) => {
        authorization = String(new Headers(init.headers).get("authorization"));
        return new Response(JSON.stringify({ data: [{ id: policy.id }] }), {
          status: 200,
        });
      },
    },
  );
  assert.equal(result.exitCode, 0);
  assert.equal(authorization, "Bearer secret");
  assert.match(f.read().stdout, /"state":"untested"/);
  assert.ok(!f.read().stdout.includes("secret"));
});
test("bad credential names and missing keys fail without probing", async (t) => {
  const f = fixture(t);
  let calls = 0;
  await assert.rejects(
    runModelCli(
      [
        "sync",
        "--state-db",
        join(f.dir, "bad.sqlite"),
        "--policy-file",
        f.policyFile,
        "--key-env",
        "bad-name",
      ],
      {
        ...f.context,
        fetcher: async () => {
          calls++;
          return new Response("{}");
        },
      },
    ),
    /invalid credential/,
  );
  assert.equal(calls, 0);
});
test("gateway failure keeps last-known-good data and returns a failing exit status", async (t) => {
  const f = fixture(t);
  const db = join(f.dir, "state.sqlite");
  const initial = await runModelCli(
    [
      "sync",
      "--state-db",
      db,
      "--policy-file",
      f.policyFile,
      "--key-env",
      "LLMTRACK_TEST_KEY",
      "--approved-gateway-url",
      "https://llmtrack.example/v1",
    ],
    {
      ...f.context,
      fetcher: async () =>
        new Response(JSON.stringify({ data: [{ id: policy.id }] }), {
          status: 200,
        }),
    },
  );
  assert.equal(initial.exitCode, 0);
  const failed = await runModelCli(
    [
      "sync",
      "--state-db",
      db,
      "--policy-file",
      f.policyFile,
      "--key-env",
      "LLMTRACK_TEST_KEY",
      "--approved-gateway-url",
      "https://llmtrack.example/v1",
    ],
    { ...f.context, fetcher: async () => new Response("", { status: 429 }) },
  );
  assert.equal(failed.exitCode, 2);
  assert.equal(failed.state?.lastGoodAt, initial.state?.lastGoodAt);
  assert.equal(failed.state?.models[0]?.state, "stale");
});

test("model CLI rejects an endpoint that differs from approved LLMTrack policy", async (t) => {
  const f = fixture(t);
  let calls = 0;
  await assert.rejects(
    runModelCli(
      [
        "sync",
        "--state-db",
        join(f.dir, "mismatch.sqlite"),
        "--policy-file",
        f.policyFile,
        "--key-env",
        "LLMTRACK_TEST_KEY",
        "--approved-gateway-url",
        "https://api.openai.com/v1",
      ],
      {
        ...f.context,
        fetcher: async () => {
          calls++;
          return new Response("{}");
        },
      },
    ),
    /approved LLMTrack endpoint/,
  );
  assert.equal(calls, 0);
});
