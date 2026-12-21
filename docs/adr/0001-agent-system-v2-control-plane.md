# ADR 0001 — Agent System V2 control plane

- Status: Accepted for implementation, production use gated
- Date: 2026-12-22
- Version: 1.0

## Context

The current fleet uses Claude Code-specific launch and lifecycle behavior inside an HC/Herdr-based coordination system. V2 separates model-led planning from deterministic orchestration. The system must preserve active work, budgets, provider approval, isolated worktrees, independent review and CI gates while moving to Pi.

## Decision

1. Pi's native structured RPC is the initial execution adapter. Pin the Pi version and consume typed events. Terminal screen output and model claims do not establish task completion.
2. HC/Herdr remains the operator surface for observing, steering, attaching to and draining work.
3. A deterministic controller built around the V2 scheduler owns persisted task state, graph admission, leases, fencing, retries, cancellation and dispatch decisions. Initially there is one authoritative controller on the Mac mini. No automatic leader failover is introduced.
4. LLMTrack remains the sole inference gateway for approved models and routes. Existing virtual-key accounting, budget ceilings and provider approvals remain in force. There is no direct-upstream or paid-provider fallback.
5. Pi Herdsman integration is deferred until its test failures and dependency advisories are understood. Symphony and Gas City are architectural references, not adopted runtime dependencies.
6. GitHub remains authoritative for PR revisions, reviews, checks and merge state. A trusted evidence verifier binds each required result to the exact candidate SHA and relevant base revision. Workers cannot self-review or authorize integration.
7. Production integration, installation and default-harness changes remain blocked until security review, deterministic regression tests, the comparative ten-task benchmark, and coordinator/worker/reviewer canaries pass.

## Consequences

- V2 must add service authentication, versioned schemas, worker capabilities, revision-bound evidence and safe external side-effect handling before it can launch real work.
- Losing the Mini controller prevents new assignments and privileged operations. Existing local work remains available for recovery, but a worker with an expired lease cannot perform brokered mutations.
- The existing model discovery/synchronization behavior must be reimplemented in V2 with distinct discovered, verified, failed, stale and untested states.
- Human review remains required for security findings and phase transitions. Approved implementation batches may proceed independently between those gates.

## Alternatives considered

- Pi Herdsman as full authority was deferred because its offline test run had unresolved failures and dependency advisories, and its documented behavior does not establish this system's hard policy and evidence gates.
- Symphony is used as a reference for reconciliation and isolated task workspaces. Its reference runtime is Codex-oriented and does not match the initial Pi/HC integration.
- Gas City is used as a workflow/runtime reference. Its scope and setup cost are not justified as a dependency before a synthetic comparative benchmark.
- Retaining Claude Code as the primary harness conflicts with the approved V2 direction.

## Review triggers

Revisit this ADR if Pi RPC cannot provide stable typed lifecycle events, if single-controller availability is insufficient, if benchmark results show material quality or cost regressions, or if a candidate can satisfy the policy and integration requirements with demonstrably lower operational risk.
