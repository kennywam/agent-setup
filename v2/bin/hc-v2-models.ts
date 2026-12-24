#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  GatewayModelClient,
  GatewayRequestError,
  ModelRegistry,
  classifyGatewayFailure,
  type FetchLike,
  type ModelPolicy,
  type RegistryState,
} from "../src/model-registry.ts";

type Context = {
  env: NodeJS.ProcessEnv;
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
  fetcher?: FetchLike;
};
type CliResult = { exitCode: number; state?: RegistryState };
function options(args: string[]) {
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 1) {
    const key = args[index];
    if (!key?.startsWith("--") || values.has(key))
      throw new Error("invalid or duplicate option");
    const value = args[index + 1];
    if (!value || value.startsWith("--"))
      throw new Error("missing option value");
    values.set(key, value);
    index += 1;
  }
  return values;
}
function required(values: Map<string, string>, name: string) {
  const value = values.get(name);
  if (!value) throw new Error(`required option ${name} is missing`);
  return value;
}
function parsePolicy(path: string): {
  approvedGatewayUrl: string;
  models: ModelPolicy[];
} {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error("model policy file is unreadable or malformed");
  }
  if (!raw || typeof raw !== "object")
    throw new Error("model policy schema is invalid");
  const value = raw as { approvedGatewayUrl?: unknown; models?: unknown };
  if (
    typeof value.approvedGatewayUrl !== "string" ||
    !Array.isArray(value.models)
  )
    throw new Error("model policy schema is invalid");
  return {
    approvedGatewayUrl: value.approvedGatewayUrl,
    models: value.models as ModelPolicy[],
  };
}
export async function runModelCli(
  args: string[],
  context: Context,
): Promise<CliResult> {
  const [command, ...rest] = args;
  if (command !== "list" && command !== "sync")
    throw new Error(
      "usage: hc-v2-models list|sync --state-db PATH [--policy-file PATH --key-env NAME]",
    );
  const values = options(rest);
  const allowed =
    command === "list"
      ? ["--state-db"]
      : ["--state-db", "--policy-file", "--key-env", "--approved-gateway-url"];
  if ([...values.keys()].some((name) => !allowed.includes(name)))
    throw new Error("unknown option");
  const statePath = required(values, "--state-db");
  const registry = new ModelRegistry(statePath);
  try {
    if (command === "list") {
      const state = registry.getState();
      context.stdout.write(`${JSON.stringify({ status: "ok", ...state })}\n`);
      return { exitCode: 0, state };
    }
    const policy = parsePolicy(required(values, "--policy-file"));
    const keyEnv = required(values, "--key-env");
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(keyEnv))
      throw new Error("invalid credential environment-variable name");
    const key = context.env[keyEnv];
    if (!key) throw new Error("LLMTrack gateway credential is unavailable");
    const approvedGatewayUrl = required(values, "--approved-gateway-url");
    const client = new GatewayModelClient(
      policy.approvedGatewayUrl,
      approvedGatewayUrl,
      () => key,
      context.fetcher,
    );
    try {
      const catalogue = await client.listModels();
      const state = registry.refresh(catalogue, policy.models);
      context.stdout.write(
        `${JSON.stringify({ status: "refreshed", ...state })}\n`,
      );
      return { exitCode: 0, state };
    } catch (error) {
      const info =
        error instanceof GatewayRequestError
          ? error.info
          : { status: 502, source: "gateway" as const };
      const state = registry.markRefreshFailed(info);
      context.stdout.write(
        `${JSON.stringify({ status: "refresh_failed", failure: state.models[0]?.failure ?? "gateway_error", ...state })}\n`,
      );
      return { exitCode: 2, state };
    }
  } finally {
    registry.close();
  }
}

async function main() {
  try {
    const result = await runModelCli(process.argv.slice(2), {
      env: process.env,
      stdout: process.stdout,
      stderr: process.stderr,
    });
    process.exitCode = result.exitCode;
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "model command failed";
    process.stderr.write(`${message}\n`);
    process.exitCode = 2;
  }
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) void main();
