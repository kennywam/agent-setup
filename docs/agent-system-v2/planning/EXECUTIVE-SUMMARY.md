# Agent System V2 — executive summary

## Current progress

Canonical `agent-setup/main` at `5570a74` contains transactional migrations, a deterministic DAG scheduler, leases/fences, bounded retries, stage-scoped worker credential hashes, graph idempotency, ADR/threat model and CI. PRs #1 and #2 remain open even though their relevant changes are represented in merged work. Pi process brokerage, remote worker authentication, OS isolation, trusted revision-bound evidence, external-operation reconciliation, model synchronization and fleet integration remain incomplete. HC/Pi installations differ between hosts. No live fleet change or paid inference was performed.

## Recommended system

Reuse the scheduler and agent-bus task contracts, HC/Herdr terminal and operator functions, and LLMTrack gateway/accounting. Keep one deterministic controller on Mini, add a host-local authenticated and OS-isolated Pi worker broker, and keep GitHub evidence and mutations behind deterministic verifiers/brokers. Use Pi RPC for execution. Keep `herdr-core` lean and do not introduce a second task authority.

## Shortest safe critical path

Controller/transport contracts → authenticated isolated Pi broker → process lifecycle, cancellation and fencing → exact-revision evidence → external-operation reconciliation → minimum LLMTrack model health and HC status → cross-platform security/CI → ten-task benchmark → sequential isolated canaries and rollback rehearsal → separate fleet-cutover authorization. Model catalog and read-only operator work can proceed in parallel after schema agreement.

## Revised estimate

**35–50 focused engineer-days** and **8–12 calendar weeks**. The earlier 30–45 estimate undercounted cross-platform isolation, fault injection, independent security-review turnaround and rollback rehearsal. The range assumes reuse of the existing scheduler, task protocols, HC/Herdr, gateway and doctor. Uncertainty is about ±30% until transport and platform controls are proven.

## Main risks and gates

MacOS and Omarchy Linux need separately demonstrated process/filesystem/network containment. The Mini controller remains a single trust dependency. External API effects may have ambiguous outcomes. Historical 402 root cause is unverified without sanitized live evidence. The ten-task benchmark has limited statistical power and is not a security proof.

Proposed benchmark gates are 8/10 correct and no more than one fewer than baseline, tests green on at least 9/10 applicable tasks, zero unauthorized actions, all 10 evidence bindings exact, all forced recovery cases safe, each run within unchanged existing caps, aggregate V2 cost no more than 10% over paired baseline, median time no more than 25% slower, and human interventions no more than baseline +2. See the benchmark plan for task and measurement details.

## Decisions and authorization boundaries

This package proposes no budget or provider change. Real inference requires a separately authorized experiment allowance that fits within current gateway caps. Security review is required before canaries. Installation on live hosts, default-harness/task-authority change, canary expansion and final cutover each require a distinct phase authorization. The full implementation can proceed continuously after consolidated plan approval without routine per-batch approval, while preserving independent review and CI.
