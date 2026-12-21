# Pi cutover and gateway preflight

The MacBook and Mini already have Pi installed. Do not change the live coordinator or install a second fleet until both systems' current local worktrees and configuration have been reconciled. The checked-in main branch predates local `hc models` work; the preflight is deliberately additive. This change does not replace the live coordinator, alter any key/model settings, change the deployed gateway, or install Pi.

## 1. Prepare Pi without switching the running fleet

On each machine, record `pi --version`, `pi --help`, `hc` version and the existing coordinator/worker launch options. Back up Pi configuration and the existing coordinator launch/settings files without reading or copying credential values into logs. Inspect the installed Pi docs for provider configuration, session resume, extension lifecycle, and tool interception. Do not copy Claude sessions or credentials into Pi.

Connect Pi to the **existing LLMTrack gateway**, not directly to OpenRouter for fleet work. Confirm the actual virtual-key base URL ending in `/v1` and bind it as `LLM_GATEWAY_BASE_URL`; load `LLM_GATEWAY_API_KEY` securely from the existing credential source. Never paste these values into a prompt, committed file, or shell history. Ensure credential access is restricted to the harness process; do not expose provider secrets to agents. Keep existing allowed models, limits, accounting, privacy rules, task registry, worktree isolation, and review gates intact.

Run the doctor from the agent-setup checkout. Both variables must already be present in the invoking environment.

```sh
# Read-only: no inference requests; lists exact gateway aliases available to this key.
python3 tools/pi_gateway_doctor.py

# Explicitly opt into up to four small inference requests for each named model.
python3 tools/pi_gateway_doctor.py \
  --model 'nvidia/nemotron-3-ultra-550b-a55b:free' \
  --model 'baidu/ernie-5.5-flash-preview:free' \
  --model 'deepseek/deepseek-v4.1-flash-1017' \
  --max-tokens 256
```

Use the actual aliases listed by the gateway, which may differ from upstream slugs. The default checks `/v1/models` and `/v1/key/info`; it never sends inference. Explicit probes exercise chat, text streaming, a synthetic function call, and a tool result. A failed stage prevents later stages for that model; authentication, budget, and rate-limit failures stop subsequent inference probes. The report contains only model IDs, safe budget metrics, failure classes/status and known OpenRouter limit-source identifiers. It does not print raw provider bodies, prompts, returned content, key hints, or credentials. HTTP redirects are rejected, TLS verification is enabled, and plain HTTP is only accepted on loopback. Each inference request is capped at 256 output tokens by default and may consume quota/credits. A pass is **point-in-time** for this key, base URL, model alias, and tested protocol; it is not a guarantee, proof of coding quality, or automatic approval for private code. Very small budgets or reasoning-heavy responses may fail the probe despite the model supporting the protocol. Streaming tool-call deltas are not exercised by this probe; the actual Pi canary is still mandatory.

After preflight, add a separate `llmtrack` provider to the existing `~/.pi/agent/models.json` (merge into `providers`, do not overwrite the file). Pi versions vary; use the installed version's documented credential interpolation. Current Pi documentation supports the following shape:

```json
{
  "providers": {
    "llmtrack": {
      "baseUrl": "https://YOUR-GATEWAY/v1",
      "api": "openai-completions",
      "apiKey": "$LLM_GATEWAY_API_KEY",
      "models": [{ "id": "EXACT-VERIFIED-GATEWAY-ALIAS" }]
    }
  }
}
```

Use an alias from `verified_models` that is separately approved for repository data. Populate real context-window, maximum output and other capability metadata from a trustworthy source before code work; do not assume absent metadata, zero prices, or unlimited capacity. Never use a provider/data-retention policy that is not approved for confidential source code. A model's free price or health result does not authorize data disclosure. Check actual Pi request/response behavior with a synthetic prompt and tool task in a disposable directory. Use a bounded test key, no production repo, and no sensitive data. Pi docs: <https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/models.md>.

## 2. Isolate the upstream failures

If a gateway alias fails, compare the same upstream model ID directly through OpenRouter using the *separate upstream credential already configured for that route*, not the virtual gateway key. Do not use a personal unrestricted key as a substitute; the policy comparison would be misleading. For a separately approved, tightly capped diagnostic credential:

```sh
python3 tools/pi_gateway_doctor.py --direct \
  --base-url https://openrouter.ai/api/v1 --key-env OPENROUTER_API_KEY \
  --model 'EXACT-UPSTREAM-ID' --max-tokens 256
```

Direct mode skips LLMTrack key info. If direct succeeds but the gateway fails, inspect alias mapping, model activation, route credentials and transport in the gateway. If both fail, inspect account/guardrail/provider settings and upstream availability. A `404` or absent key-scoped alias does not, by itself, prove a model has been removed upstream. A `402` or quota error needs separate budget/credit inspection; do not raise limits, remove allowlists, or silently fall back to paid models. Use the existing LLMTrack logs for timestamp/model/status/provider and incident IDs, with body logging disabled for code and secrets. Do not print raw request/response logs. Screen for upstream limit-source information using a safe, explicitly allowed field list.

## 3. Cut over the actual coordinator and workers

The existing scripts depend on Claude-specific launch commands, `--continue`, session identity, `CLAUDE.md`, hooks, status detection (`claude-code`), `hc` model picking and delegation templates. A binary substitution is not sufficient. In the latest local `agent-setup` and `herdr-core` worktrees:

- Preserve worktree contracts, board protocol, independent review, CI/merge gates and fleet ownership. Migrate coordinator/worker instructions to Pi's documented instruction mechanism (including user-edited rules). Preserve the Claude versions during rollout.
- Add a Pi harness adapter for launch, resume, model selection, task identity and start/end events. Adapt the lifecycle extension and existing event bus; don't treat tool turns as new worker executions. Update `hc` agent detection, capacity, drain/off and terminal watchers to recognize Pi, without counting viewer tabs.
- Reimplement existing secret/path/process guardrails as tested enforcement, not prose-only instructions. Validate symlink, path traversal, alternate shell execution, prompt injection and credential isolation; do not weaken policy to enable Pi. If the adapter cannot enforce policy, stop the cutover.
- Integrate the doctor into the existing `hc models` catalogue sync (do not clobber unpushed work): separate discovered, key-visible, tested, stale, failed and untested models. Keep validation scoped per gateway, key identity (nonsecret fingerprint), model, harness API and timestamp; invalidation on route/key/config changes; bounded, explicit probes and no paid fallback. Persist only safe evidence. Preserve user defaults and roles until a verified approved replacement is selected; never select or silently remove a model based only on catalogue presence. Do not use this point-in-time JSON report as an automatic health cache.
- Suspend new work and drain/reconcile existing Claude sessions, retaining worktrees and task registry. Canary one Pi coordinator and one isolated worker, then a reviewer; verify session resume, wakeups, task completion, gate enforcement and shutdown. Only then switch the default to Pi on both machines and resume the fleet. Keep a documented rollback to old launch/settings until stable.

Nothing in the doctor mutates or deploys the gateway. The actual root causes and live Pi compatibility remain unverified until these checks run with the real environment; don't call this cutover complete based on mock tests alone.

## Tests

```sh
python3 -m unittest discover -s tests -p test_pi_gateway_doctor.py -v
```
