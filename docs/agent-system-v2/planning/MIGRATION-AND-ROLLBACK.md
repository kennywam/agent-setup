# Migration and rollback plan

Status: proposed. This document authorizes no installation, live harness change, dispatch, paid inference, merge, or production migration.

## Invariants

- Mini remains the one authoritative coordinator until an explicitly approved ownership cutover. Do not start a second writable scheduler.
- Preserve live task state, assignments, messages, worktrees and coordinator process. No process is interrupted for inventory.
- Existing security, budget, provider, worktree, independent review and CI gates remain active.
- No simultaneous old/new dispatch for one logical task. A migration fence and ownership record prevent duplicate assignment. Each worker attempt has its own mutable workspace and Git metadata. Do not give successor attempts the prior attempt workspace while a prior process or child is unconfirmed.
- Every stage has a stop condition and a tested rollback path. Rollback never silently rewinds accepted repository commits or external GitHub effects.

## Stage 0 — preflight inventory (read-only)

Immediately before implementation/canary, inventory on MacBook and Mini: host/OS/runtime versions, HC/Pi versions, running agents and process identities, task IDs/owners/status, worktrees/branches/dirty files, sessions, gateway endpoint aliases, role routes and budget policy identifiers. Read configuration names and permissions without printing secret values. Capture the active coordinator and every current assignment from Mini. Verify backups and available disk. Do not close, rename, reset or clean worktrees.

**Stop if:** any active assignment/branch ownership is unclear, worktree has unpreserved changes, controller state cannot be backed up, or version/config differs from approved matrix.

## Stage 1 — isolated installation and shadow mode

Install candidate artifacts only in a disposable directory/account and test repo. Do not alter PATH defaults, shell aliases, service units or user-level Pi/HC config. Import a copy of a sanitized snapshot. Shadow mode may read task events and propose readiness/status but may not dispatch workers or write task authority. Compare V2 state projection against existing agent-bus source-of-truth and report divergence.

**Gate:** schema upgrade, integrity checks, import mapping, backup restore and no-write behavior pass. Continue to offline synthetic qualification without changing live task ownership.

## Stage 2 — mock/synthetic qualification and security review

Run the deterministic controller with a Pi implementer and independent reviewer against mock or synthetic tasks. Start with mock Pi RPC, then an isolated Pi process pointed at a local mock gateway. No inference is needed for this gate. Any real LLMTrack inference requires separate authorization and the unchanged budget envelope in the test plan. Validate broker cancellation, process termination, fencing, evidence, operation reconciliation and logs. The reviewer must be a separate worker identity. Do not use active assignments or live project work.

**Gate:** no unauthorized action; all mandatory security and CI gates; independent security review; frozen benchmark manifest and recovery matrix; offline rollback rehearsal pass.

## Stage 3 — authorized paired benchmark

Run the frozen ten-task comparison described in `TEST-AND-BENCHMARK-PLAN.md` under a separately authorized allowance that does not exceed existing caps. Mock/synthetic qualification and independent security review must already pass. Do not modify fixtures, denominators, thresholds or budget policy after observing a result.

**Gate:** all proposed benchmark thresholds pass; every failed task is investigated and documented; any metric that cannot be fairly paired is marked inconclusive, not passed.

## Stage 4 — per-host isolated canaries and rollback

After the benchmark passes, run one low-risk isolated canary on one host, then review before the second host. Mini canary scheduling must confirm the current coordinator and active assignments remain unaffected. Disable automatic discovery/dispatch and opt in one immutable task ID. Keep the existing fleet authoritative. Verify exact evidence, no duplicate operation, unchanged budget caps, process cleanup and rollback on each host.

**Gate:** both hosts pass their canary and rollback checks. Then expand only to named low-risk task classes with capped concurrency. Keep high-risk/security/release work on its existing gated path until separately validated. Maintain a per-task ownership marker and dispatch fence. Review correctness, cost, intervention and failures before any expansion.

## Stage 5 — fleet cutover

Requires a distinct human phase-transition authorization naming hosts, worker roles, task classes, time window, budget limits, rollback trigger and approver. Pause new admission, drain existing Claude workers safely, verify no active task is left without an owner, snapshot task/message/worktree mappings, then atomically change the default harness/dispatch owner. Keep old system and its state read-only/available through a defined soak period. Never terminate an active task merely to complete cutover.

## Rollback triggers

Immediate pause and rollback to no-new-dispatch / existing system on any unauthorized write, evidence/revision mismatch, budget/provider bypass, duplicate task execution, stale worker acceptance, uncontrolled process surviving cancellation, secret leakage, loss/corruption of task state, critical/high security issue, or inability to reconcile external operations. Also pause on repeated unexplained gateway errors, excessive cost, crash-loop or failure to restore the approved operator view.

## Rollback procedure

1. Controller enters `draining` and rejects new tasks. Preserve current process and task state.
2. Revoke new worker capabilities and fence active leases. Ask workers to settle; verify process termination separately. Do not assume controller cancellation stopped the process or external work.
3. Reconcile all `in_flight`/`unknown_reconcile` external operations against GitHub before retrying or restoring dispatch.
4. Restore prior default dispatch/harness configuration atomically from captured config snapshot. Keep the V2 service disabled for dispatch but preserve its database and logs for investigation.
5. Restore SQLite only if integrity is invalid and after preserving the damaged DB/WAL for forensics. Use SQLite-aware backup. Do not rewind GitHub effects by restoring a local DB.
6. Re-import any task state only through an audited mapping, ensuring one authoritative task owner. Confirm active task IDs, owners, worktrees and review gates with operator.
7. Run health checks, task reconciliation and process inventory. Resume the existing system only after confirming no duplicate owner or orphan process.
8. Record incident, evidence, causes, rollback result and required fixes. Security-related rollback requires review before retry.

## Decommissioning

Only after a stable approved soak period and explicit phase authorization: archive old config and audit history, remove obsolete launch entries without deleting worktrees or task history, revoke obsolete credentials, and document recovery. No decommissioning occurs as part of canary or benchmark.

## Explicit separate authorizations

Require new approval for real inference/paid probes, any budget/provider/model allowlist change, changing default harness or dispatch authority, process/service installation on live hosts, changes to Tailscale/network exposure, GitHub writes/merge authority beyond existing approvals, destructive cleanup, phase expansion, final fleet cutover and decommissioning. The plan approval alone does not grant these operational permissions.
