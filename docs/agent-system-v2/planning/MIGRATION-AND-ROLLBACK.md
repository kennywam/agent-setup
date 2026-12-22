# Migration and rollback plan

Status: proposed. This document authorizes no installation, live harness change, dispatch, paid inference, merge, or production migration.

## Invariants

- Mini remains the one authoritative coordinator until an explicitly approved ownership cutover. Do not start a second writable scheduler.
- Preserve live task state, assignments, messages, worktrees and coordinator process. No process is interrupted for inventory.
- Existing security, budget, provider, worktree, independent review and CI gates remain active.
- No simultaneous old/new dispatch for one logical task. A migration fence and ownership record prevent duplicate assignment.
- Every stage has a stop condition and a tested rollback path. Rollback never silently rewinds accepted repository commits or external GitHub effects.

## Stage 0 — preflight inventory (read-only)

Immediately before implementation/canary, inventory on MacBook and Mini: host/OS/runtime versions, HC/Pi versions, running agents and process identities, task IDs/owners/status, worktrees/branches/dirty files, sessions, gateway endpoint aliases, role routes and budget policy identifiers. Read configuration names and permissions without printing secret values. Capture the active coordinator and every current assignment from Mini. Verify backups and available disk. Do not close, rename, reset or clean worktrees.

**Stop if:** any active assignment/branch ownership is unclear, worktree has unpreserved changes, controller state cannot be backed up, or version/config differs from approved matrix.

## Stage 1 — isolated installation and shadow mode

Install candidate artifacts only in a disposable directory/account and test repo. Do not alter PATH defaults, shell aliases, service units or user-level Pi/HC config. Import a copy of a sanitized snapshot. Shadow mode may read task events and propose readiness/status but may not dispatch workers or write task authority. Compare V2 state projection against existing agent-bus source-of-truth and report divergence.

**Gate:** schema upgrade, integrity checks, import mapping, backup restore and no-write behavior pass. Human approves progression to synthetic canary.

## Stage 2 — synthetic canary

Run the deterministic controller with a Pi implementer and independent reviewer against mock or synthetic tasks. Start with mock Pi RPC, then an isolated Pi process pointed at a local mock gateway. No inference is needed for this gate. Any real LLMTrack inference requires separate authorization and the unchanged budget envelope in the test plan. Validate broker cancellation, process termination, fencing, evidence, operation reconciliation and logs. The reviewer must be a separate worker identity. Do not use active assignments or live project work.

**Gate:** no unauthorized action; all mandatory security and CI gates; benchmark readiness; rollback drill pass.

## Stage 3 — per-host isolated canaries

Run one low-risk, non-production task on MacBook and one on Mini, sequentially. Mini canary requires explicit operator scheduling that confirms the current coordinator and all active assignments remain unaffected. Disable automatic task discovery/dispatch and opt in one task by immutable ID. Keep the existing fleet authoritative. Do not canary both hosts concurrently until single-host result is reviewed.

**Gate per host:** exact task evidence, no duplicate dispatch, budgets respected, worker cleanup verified, operator can explain task state from HC/Herdr, and rollback succeeds.

## Stage 4 — gradual task-class expansion

After canary review, expand only to named low-risk task classes with capped concurrency. Keep high-risk/security/release work on existing gated path until separately validated. Maintain a per-task ownership marker and dispatch fence. Before each expansion, review correctness, cost, human intervention, failures and rollback capacity. Compare against the ten-task benchmark; do not substitute canary anecdotes.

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
