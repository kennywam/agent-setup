# Agent System V2 implementation plan

Status: proposed for consolidated review. This plan authorizes no production installation, live inference, provider/budget change, default-harness change or fleet cutover.

## Executive summary

The merged `agent-setup` V2 foundation already provides a durable SQLite scheduler library, fixed-DAG validation, task leases and fences, bounded attempts, transactional schema migration, hashed stage-scoped worker credentials, graph idempotency, cancellation state, an ADR, a threat model and CI. Reuse those components and the current agent-bus/HC operator workflow. Do not replace them with a second task board or a new orchestrator.

The missing operational path is a host-local Pi worker broker, real authenticated transport, enforceable OS isolation, process/session recovery, trusted exact-revision evidence, reconciled GitHub effects, model health/sync, and safe operator controls. The shortest safe route implements these as a thin extension of the current controller and HC/Herdr surface, then qualifies it with mock tests, security review, isolated canaries, rollback rehearsal and the mandatory comparative benchmark.

**Revised estimate:** 35–50 focused engineer-days, with 8–12 calendar weeks elapsed. The earlier 30–45 estimate is low by roughly 5 engineer-days at each bound because it undercounted cross-platform isolation validation, evidence/idempotency failure injection, independent review turnaround and release rehearsal. The estimate assumes reuse listed in `ARCHITECTURE.md`, one primary implementation stream, ordinary PR turnaround, and no new infrastructure. Accuracy is approximately ±30% until the two host isolation profiles and authenticated transport are proven.

## Roadmap grouping

### A. Minimum functional V2

This is the smallest V2 capable of handling authorized coding tasks. Every security/reliability requirement in section B is a prerequisite to live task execution, so “minimum” does not mean an uncontained or weakly verified pilot.

| Workstream | Deliverables and acceptance | Effort | Dependencies / parallelism |
|---|---|---:|---|
| Baseline and contracts | Reconfirm current task/state ownership, adapter extension points, host versions, and task/worker/evidence/operation/model contracts. Preserve the existing coordinator and worktrees. | 2–3 d | First. Can proceed alongside isolated fixture design. |
| Controller integration | Reuse the SQLite scheduler, migrations, events, retries, leases/fences, scoped credentials and graph idempotency. Add only missing controller APIs and state. No second task board. | 3–4 d | After contract; overlaps broker test fixtures. |
| Pi RPC worker broker | Pinned Pi compatibility target; JSONL framing/correlation/backpressure; session/attempt mapping; completion at `agent_settled`; heartbeat; cancel/terminate; orphan recovery. Mock processes first. | 7–10 d | Contract + controller integration. Core critical path. |
| Minimal model sync | Catalogue refresh and distinct discovered/verified/failed/stale/untested states; validate route/protocol capabilities through LLMTrack; preserve last-known-good; no automatic paid fallback. | 3–5 d | Model schema can run in parallel with broker once interfaces are agreed. |
| HC/Herdr operator integration | Reuse terminal, machine and session controls; add controller-backed task/worker state, cancellation/drain, error and cost status. Keep authority in controller. | 2–4 d | Read-only status can parallelize; mutating controls depend on broker APIs. |

### B. Reliability and security requirements

These are required before any worker can execute live project code or produce accepted completion evidence.

| Workstream | Deliverables and acceptance | Effort | Dependencies / parallelism |
|---|---|---:|---|
| Authentication and OS isolation | Authenticated host-to-controller and worker identity; narrowly scoped, revocable capabilities; process/filesystem/network/resource confinement for macOS and Omarchy Linux; path/symlink checks. Every attempt has a distinct mutable checkout and Git metadata. A successor waits for confirmed process-tree termination if isolation from the prior attempt cannot be proven. Working-directory isolation alone fails this gate. | 5–8 d | Broker design. Platform profiles can be investigated in parallel, then reviewed together. |
| Lifecycle and fencing hardening | Fence every brokered privileged action; cancellation intent distinct from Pi settlement/process termination/external-effect status; recover without redispatching a live worker. | 3–5 d | Builds on current controller lease state and broker. |
| Revision-bound evidence | Trusted verifier fetches test, review, CI and authorization facts for exact task/repo/attempt/fence/candidate SHA/base SHA. Revision change invalidates downstream evidence. Merge requires a remotely enforced conditional head and current base/check policy. Disable controller-driven merge where the remote cannot enforce that condition atomically. | 4–6 d | Can proceed in parallel with model sync after common schemas; required before integration mutations. |
| External-operation reconciliation | Stable logical-effect keys across attempts, separate request hashes and authorization fences; unresolved prior operations block successors, even across revision changes or an immediate “not found” read. Use conditional/idempotent writes where supported and retain unknown state when absence is not final. | 3–5 d | Evidence/operation contract; GitHub adapters after evidence API. |
| Security/integration test hardening | Cross-platform process tests, adversarial path/secret/network tests, crash/concurrency tests, migration/restore tests and exact-revision end-to-end workflow. | 5–7 d | Test fixtures start early; final pass after broker, evidence and operation ledger. |

### C. Fleet migration and validation

| Workstream | Deliverables and acceptance | Effort | Dependencies / parallelism |
|---|---|---:|---|
| Comparative benchmark | Ten paired tasks against current system with frozen fixtures, exact versions, existing budget caps and independent evaluation. Meets thresholds in `TEST-AND-BENCHMARK-PLAN.md`. | 3–5 d | After release-candidate behavior stabilizes. Mock/replay portions can prepare earlier. |
| Canary and rollback qualification | Synthetic coordinator/worker/reviewer canary, per-host isolated canary, restore/rollback rehearsal, evidence packet. No live task disruption. | 2–4 d | Security review and CI must pass first. Host canaries run sequentially. |
| Migration execution | Inventory, safe task/worktree ownership mapping, drain, one-owner cutover, soak and decommission plan. Actual cutover is a separate phase authorization. | 1–3 d planning/engineering | After benchmark and canary. Calendar depends on a safe window and active-task drain. |

### D. Deferrable enhancements

These do not block minimum safe operation and should not be implemented before migration without evidence they are necessary:

- Automatic controller failover, active-active scheduling or distributed consensus.
- Autoscaling, a new hosted queue/database, broad workflow DSL, or replacing HC/Herdr with a new UI.
- Full adoption of Pi Herdsman, Symphony or Gas City. Retain them as references until fresh security/dependency/test evidence supports a narrow component adoption.
- Advanced model-price optimization and general provider fallback. Keep model availability, capabilities and approved route selection in V2, but do not add optimization that changes current budget/provider policy.
- Arbitrary plugin marketplace, general unattended merge authority and multi-tenant service support.

## Effort and calendar explanation

The workstream ranges above total approximately 41–67 person-days before shared contract, fixture and integration work is counted once. Reuse and avoiding a second scheduler/service reduce expected hands-on work to **35–50 engineer-days**. The estimate is not additive to existing components: it assumes no rewrite of current task registry, event/board contracts, scheduler primitives, schema migration, token hashing, gateway doctor, LLMTrack gateway, HC transport or Pi itself.

| Workstream cluster | Expected effort | Can overlap with |
|---|---:|---|
| Audit/contracts/controller reuse | 5–7 d | Test fixture and platform isolation research |
| Worker broker, Pi RPC, process lifecycle | 9–13 d | Evidence schema and model catalogue schema |
| Authentication, OS boundary, security hardening | 7–10 d | Model sync and read-only HC status |
| Revision evidence and external operations | 7–10 d | Model sync, operator read-only UI |
| Model sync and gateway compatibility | 3–5 d | Broker and evidence implementation after schemas |
| HC integration and operations | 2–4 d | Most backend work, with controls late |
| Cross-platform qualification, benchmark, rollback | 8–12 d | Fixture authoring and documentation earlier; execution is gated |

Calendar remains 8–12 weeks because broker, evidence and final integration are on a dependency chain; CI and independent reviews consume elapsed time; security findings can require remediation; the benchmark needs stable candidates and controlled runs; and host canaries/rollback must be sequential and respect active work. Parallel work is limited by shared contracts and a single independent security-review capacity. No throughput estimate assumes more implementation agents or bypassed gates.

## Shortest safe critical path

1. Reconfirm source contracts and preserve existing agent-bus/HC task ownership.
2. Extend the current controller with the smallest broker API and run a mock Pi process through an authenticated, isolated worker profile.
3. Prove current-fence enforcement, cancellation/process termination, restart recovery and no duplicate dispatch on both operating systems.
4. Add independent exact-SHA test/review/CI evidence and reconciliation for external writes.
5. Integrate minimal LLMTrack-backed model validation and HC status/control reuse without changing routes or budgets.
6. Pass cross-platform security, regression, migration/restore and independent review gates.
7. Run the ten-task comparison, then synthetic and authorized isolated host canaries with rollback rehearsal.
8. Present a go/no-go packet for a separately authorized fleet transition.

No step skips a trust boundary or verification gate to reduce elapsed time.

## Reuse plan

- **Agent-setup/controller:** preserve the current SQLite state model, schema migration logic, graph validation, lease/fence machinery, bounded retries, cancellation records, append-only events and graph idempotency. Add missing behavior behind existing contracts.
- **Coordinator/task system:** preserve task IDs, task/message authority, worktree ownership, modes, capacity checks, drain/suspend and independent review conventions. Import/mirror only through a defined mapping, never a second writer.
- **HC/Herdr:** reuse remote machine execution, terminal/session visibility and operator controls. Add controller-backed views rather than rebuilding a dashboard or inferring state from screen text.
- **LLMTrack:** use the current OpenAI-compatible endpoint, virtual-key accounting, current route policy and gateway doctor. Do not create direct provider credentials, alternate accounting or budget increases.
- **Herdr Core:** use as runtime/transport substrate. Do not add orchestration or model policy to upstream Core absent a narrowly scoped compatible need.

## Gates and done criteria

A phase is done only when acceptance criteria, focused regression tests, strict TypeScript checks, full relevant CI, self-review of the diff and independent review pass on the exact PR head. Security-sensitive components require independent security review. Any rebase or code change invalidates affected review/evidence and requires rerun. The benchmark is not a substitute for security review, and a canary is not authorization for fleet cutover.

Before live canary: zero critical/high security findings; platform isolation demonstrated; no stale lease accepted; no duplicate accepted side effect under failure injection; exact-SHA evidence works; gateway accounting is intact; migration/restore and rollback have been rehearsed. Final cutover requires a separately authorized phase transition.
