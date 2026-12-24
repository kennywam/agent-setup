# Current state — Agent System V2

Audit date: 2026-12-22. This inventory is based on canonical repository state, installed CLI version output and safe read-only checks. No secret values were read.

## Executive summary

The approved architecture is represented by a merged V2 scheduler foundation. It has durable SQLite DAG scheduling, leases and fencing, bounded retries, graph idempotency, cancellation, schema v1/v2 migrations, and stage-scoped worker credential hashes. CI includes strict TypeScript checking and gateway-doctor tests. Real Pi execution, broker-side process lifecycle, revision-bound evidence, external-operation reconciliation, model registry/sync, and fleet canaries are not in merged `main`.

The installed CLI versions differ across hosts and need alignment to a single tested version before rollout. Both currently report `hc models` as an unknown command. Exact host configuration is intentionally omitted from this public planning package. The Mini remains the authoritative coordinator host. Existing work remains under the current coordinator during planning and migration.

## Repository and PR state

### `kennywam/agent-setup`

- Canonical branch: `main`, latest audited commit `5570a74eac4f5ba5f64468706a3bd8d37ae5d151` (merge of PR #8). A fresh fetch confirmed the audited checkout matched `origin/main` with no uncommitted changes. No recoverable model-sync change was present in the canonical repository.
- PR #3, #6 and #8 are merged.
- PR #4 and #7 were closed unmerged when their base PRs merged. Their accepted changes were carried in replacement PRs #6 and #8.
- PR #5 is closed and superseded by PR #8.
- PR #1 and #2 remain open, although their changes are included in merged PR #3. PR #1 contributes the bounded gateway doctor, tests and gateway notes. PR #2 contributes `v2/README.md`, the TypeScript/SQLite scheduling spike and its 12 initial tests. Recommend closing #1 and #2 as superseded after confirming the merged file sets remain present. Do not discard code from them.
- Current CI on `main` runs the Python gateway doctor and V2 strict TypeScript/controller checks. The controller remains a library and test spike, not a deployed service.
- No model-sync implementation exists in canonical `agent-setup/main`. The prior unpushed `hc models` work was not present in the canonical checkout. Reimplement the required behavior in V2 after contract review.

### `herdrdev/herdr-core`

- Canonical upstream repo is `herdrdev/herdr-core`, `master` at `fae26f209609bd3207b9eae587444d8d175f91eb` during this audit. Its audited checkout was clean and aligned with `origin/master` after fetch.
- Core is a terminal runtime. Its `AGENTS.md` says status comes from OSC 7501 and excludes vendor-specific agent detection or registry logic. Do not put orchestration, task truth or model policy in upstream core.
- Herdr Core should remain an execution/operator substrate. Implement fleet policy and `hc models`-like functionality in the owned `agent-setup` control plane or its wrapper/CLI. Do not fork or patch upstream core without a concrete upstream-compatible requirement and maintainer agreement.

### Merged implementation in `agent-setup/main`

- ADR 0001 accepts Pi RPC, HC/Herdr operator surface, one deterministic Mini controller, LLMTrack as the only gateway, no automatic paid fallback and migration gates.
- Threat model exists and calls out prompt injection, compromised workers, credentials, stale leases, side effects, evidence, budgets and separation of duties.
- V2 code uses Node 24 `node:sqlite`, WAL, a fixed DAG, append-only events, per-task lease fence, expiry, bounded attempts and dependency blocking.
- Schema versions 1 to 3 are supported. Migration foreign-key validation happens before version advance/commit. Invalid legacy data fails closed. Versions 1 and 2 revoke unauthenticated active leases with audit events.
- Worker credentials are controller-issued random bearer tokens, stored as SHA-256 hashes, scoped to stages and revocable. Re-provisioning cancels leases whose stages were removed. Token transport is not implemented.
- Graph submission has an idempotency ledger. This does not cover Git pushes, PR writes, task dispatch or other external operations.
- Controller cancellation invalidates its lease and blocks descendants. It does not terminate Pi or guarantee external operation cancellation.
- A successful `finish` still accepts an evidence reference string. No trusted evidence broker verifies its origin, task, revision, attempt, verifier or base SHA.
- Strict TypeScript and offline tests pass in the latest reviewed batches. PR #8 re-review reported 19/19 controller tests plus independent migration/auth tests. No real Pi, gateway or fleet canary was run.

## Existing fleet and coordination

- Mini is the single authoritative coordinator host. The current installed coordinator is the existing agent-bus/Claude setup. No task was interrupted during this audit.
- Current operator view is HC/Herdr. HC has persistent terminals, remote machine execution and session observation. Existing agent-setup adds a task registry, message board, event store, operating modes, capacity gates, worktree/task coordination, independent review expectations, and drain/suspend behavior.
- Current source architecture says task JSON is authoritative, board JSONL is authoritative for messages, and SQLite events are a derived audit trail. Do not introduce a second writable task board. Migration needs explicit import/ownership cutover.
- Existing processes and worktrees must be inventoried immediately before migration because the prior scan is not a durable migration snapshot.

## Pi and gateway

- Pi versions differ across hosts. Use a single pinned supported version after cross-platform RPC fixtures pass. Do not assume either currently installed version is production-ready from CLI output alone.
- Pi RPC is JSONL over stdin/stdout. Requests need correlation IDs. Stdout is protocol-only and must be drained continuously. Provider errors after prompt acceptance arrive in events. `agent_end` is not final completion; wait for `agent_settled`. Graceful shutdown is requested by closing stdin or a signal, with timeout escalation.
- Pi's working directory and project trust are not a security sandbox. Extensions execute within the Pi process and have its OS access. Isolation must be enforced at the process/OS boundary.
- LLMTrack is the approved OpenAI-compatible gateway and enforces model routing, keys, budgets, accounting and provider setup. No direct provider fallback is approved.
- PR #1's doctor is safe-by-default and has synthetic HTTP tests. It has no live gateway/Pi evidence. It classifies 401/402/rate-limit and probes chat, stream and tool round-trip explicitly.
- LLMTrack `docs/provider-model-discovery-root-cause.md` identifies one original OpenRouter discovery issue: the picker uses the bundled LiteLLM price catalogue rather than OpenRouter's public model catalogue. Its 2026-12-06 sample found 464 public text models, only 21 in the bundled OpenRouter price snapshot, and 440 without a price match. Missing price data must not hide discovery; it must remain “price unknown” until a trusted source supplies a price.
- The reported 402/token-budget failures have not been diagnosed live in this planning audit. PR #1 and LLMTrack docs distinguish gateway key budget/credits from provider-side quota. Do not infer which cause applies without sanitized request ID/status/provider evidence. Do not raise budgets or purchase credits.

## Open gaps

1. Worker process manager and Pi JSONL adapter, including durable session references, health, heartbeat, fenced broker calls, cancellation escalation and crash recovery.
2. Authenticated controller/worker transport across machines, channel protection, rotation and revocation.
3. OS-level process/filesystem/network isolation on macOS and Omarchy Linux.
4. Trusted evidence broker and exact-revision gate invalidation.
5. Durable external-operation ledger with uncertainty/reconciliation.
6. Gateway/model registry, capability validation, role routing, last-known-good sync and policy-controlled fallback.
7. HC/Herdr operator integration for task/worker visibility, approvals, errors, cancellation and costs.
8. Cross-platform integration tests, isolated canaries, rollback rehearsal and the mandatory ten-task comparative benchmark.
9. Fresh inventory of both machines' worktrees, active agents and config keys (values redacted), Tailscale reachability policy, Pi resource settings and gateway aliases.

## Audit boundaries

This planning pass did not inspect secret values, issue paid inference, change machine config, install services, change providers or budgets, merge PRs, run live Pi work, or modify the fleet. The incomplete broker draft that was started before the planning request was removed from the isolated checkout; canonical `main` is unchanged.

## Evidence references

- Canonical repository main at audited HEAD [`5570a74`](https://github.com/kennywam/agent-setup/commit/5570a74eac4f5ba5f64468706a3bd8d37ae5d151).
- [PR #1](https://github.com/kennywam/agent-setup/pull/1) and [PR #2](https://github.com/kennywam/agent-setup/pull/2) remain open. [PR #3](https://github.com/kennywam/agent-setup/pull/3), [PR #6](https://github.com/kennywam/agent-setup/pull/6), and [PR #8](https://github.com/kennywam/agent-setup/pull/8) are merged. [PR #4](https://github.com/kennywam/agent-setup/pull/4), [PR #5](https://github.com/kennywam/agent-setup/pull/5), and [PR #7](https://github.com/kennywam/agent-setup/pull/7) are closed.
- [Pi RPC documentation](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc.md) describes JSONL over stdin/stdout, command IDs, continuous stdout draining, prompt acceptance semantics and `agent_settled` completion.
- [Pi security documentation](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/security.md) states that the working folder does not confine tool access and extensions/child processes inherit Pi's OS permissions absent an OS boundary.
- [LLMTrack discovery root-cause note](https://github.com/kennywam/llmtrack/blob/main/docs/provider-model-discovery-root-cause.md), local audit snapshot at commit `7e6f04f`, documents the bundled price-catalogue limitation and discovery/price separation.
