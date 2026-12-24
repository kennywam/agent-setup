# Test and benchmark plan

Status: plan only. The feasibility screen and earlier unit tests are not the mandatory comparative benchmark. No live inference or ten-task benchmark was run for this deliverable.

## Test layers

### 1. Unit and property tests

- Task graph validation, transitions, priorities, retries, capacity and dependency readiness.
- Schema migrations from every supported version, data preservation, rollback/failure atomicity, foreign-key and integrity checks before commit.
- Worker token hashing, scope narrowing, revocation, expiry, lease heartbeat and monotonic fences.
- Evidence identity/revision matching and invalidation graph.
- Operation key canonicalization, concurrent claims, unknown state transitions and reconciliation decisions.
- Model normalization, provenance, state classification, context/output constraints, price unknown and routing allowlists.
- Property tests for no task having two current leases and no evidence accepted against a different candidate SHA.

### 2. Mock Pi RPC and process fixtures

Use deterministic child-process fixtures with configurable JSONL sequences. Cover correlation IDs, multiple pending requests, response/event reordering, prompt accepted without completion, `agent_end` followed by `agent_settled`, provider error, retries, tool-call deltas, tool results, compaction, malformed/oversized JSON, unknown event, stdout EOF, stderr flood, stdin backpressure, hangs and process exit. Completion must only be recorded after `agent_settled` plus broker policy checks.

Fixtures must run without model calls, provider keys or network. Assert process group termination, orphan cleanup and no duplicate prompt after controller/broker restart.

### 3. Storage, concurrency and crash tests

- Race many workers to claim a task. Exactly one lease/fence is current.
- Pause/resume/drain under queued and running work.
- Kill controller between state transaction and response; kill broker before and after prompt send; restart and reconcile.
- Revoke scope while lease is active; stale worker must not submit result or mutate worktree through broker.
- Interrupt migration before version advance and verify old DB remains usable; inject FK/integrity failure and verify version does not advance.
- Restore a backup to an isolated DB and compare task, event, lease, evidence and operation invariants.
- Let a stale worker and child process continue writing after lease expiry while a successor is scheduled. Verify different mutable checkout and `.git` metadata, zero cross-attempt writes and publication rejection.
- Simulate broker/controller partition and delayed external visibility. Verify unresolved prior operation blocks a successor, even when an immediate lookup returns no match.
- Race remote PR head and base updates against merge authorization. Verify remote conditional enforcement or that automated merge is disabled.

### 4. Security/adversarial tests

Test prompt injection asking for secret disclosure, direct provider access, unauthorized Git push, budget increase, reviewer impersonation or path escape. Test `../`, absolute paths, symlink chains, rename races, hard links where relevant, shell metacharacters, fork/process-tree escape, environment leakage, oversized output, network denial, credential revocation and replay. Scan captured logs/transcripts for planted secret markers. Validate every platform’s actual enforcement, not merely configuration text.

### 5. GitHub/CI integration tests

Use an isolated test org/repository or API stubs with realistic permission errors and response loss. Validate PR create/update, push reconciliation, review identity, CI status, exact SHA/base checks, merge recheck, duplicate requests and ambiguous response. Never use production repos or credentials in fixtures.

### 6. Model/gateway tests

Default tests use mocked OpenAI-compatible responses and no inference. Verify `/models` discovery, aliases, streaming text, tool-call deltas and tool result, context/output limits, timeouts, 401, 402, 429, 5xx, invalid model, provider permission, malformed result and usage receipts. Do not equate an HTTP 402 with one root cause unless gateway/provider metadata identifies it.

Live gateway doctor runs are separately authorized, explicit, capped, synthetic and through LLMTrack. Gateway/upstream comparison requires an approved diagnostic credential and must not expose user data. Keep existing budget and provider policy unchanged.

**Budget envelope:** capture the active budget-policy version and per-task/role caps as a redacted policy identifier before any real-inference test. Each paired baseline/V2 task receives the same cap, which cannot exceed the current cap for that role. Aggregate spend must fit within an already authorized experiment allowance and the existing gateway hard limit. No new allowance was verified in this audit, so live inference and a real-inference benchmark remain blocked until the operator separately identifies/authorizes an allowance. No auto top-up, direct provider route, retry-on-budget-error or paid fallback. Mock-provider tests are unmetered and preferred until then.

### 7. Cross-platform and end-to-end

Run strict TypeScript, lint, unit tests and integration tests in CI for supported Node and Pi versions. Exercise macOS and Omarchy Linux process control and isolation. End-to-end synthetic workflow covers submit → validate → schedule → Pi mock → test evidence → independent reviewer evidence → CI evidence → authorization → operation reconciliation → completion. Add controller and worker restart at each transition.

## Required failure-injection matrix

| Injected failure | Expected result |
|---|---|
| Controller unavailable | No new authority-bearing work; lease expires or worker is fenced; recovery reconciles existing execution. |
| Worker process dies | Broker records failure, verifies termination, and applies bounded retry. |
| Broker restart with matching live session | Resume only if process identity, session, attempt, revision and fence all match. |
| Stale/revoked lease | All accepted-result and brokered side-effect calls rejected. |
| Pi accepts prompt then provider fails | Execution fails with sanitized classification; not marked complete. |
| Missing `agent_settled` | Timeout/unknown execution, then terminate/reconcile; never infer success. |
| GitHub response lost after success | Operation becomes `unknown_reconcile`; query remote before any retry. |
| Duplicate dispatch | Same key joins existing operation; no second worker execution. |
| Candidate SHA changes | Implementation-derived review/CI/authorization evidence invalidated. |
| Gateway 402 | Stop and classify only from attribution evidence; no fallback or budget change. |
| Catalogue refresh unavailable | Preserve last-known-good with stale status; do not silently mark verified. |
| Migration constraint failure | Transaction aborts without schema-version advance or partial lease authority. |

## Ten-task comparative benchmark

This is mandatory before fleet migration. It compares V2/Pi with the current agent system in isolated repositories. It is an evaluation, not a security proof and not a substitute for canaries.

### Task set

Use ten repeatable task fixtures on identical repository snapshots:
1. Small deterministic bug fix with existing regression test.
2. Add a unit-tested pure function/API behavior.
3. Cross-file feature touching two modules and docs.
4. Diagnose and fix a deliberately failing test.
5. Refactor with unchanged behavior and full regression suite.
6. Implement a migration preserving seeded data and rollback behavior.
7. API integration with mocked timeout, 429 and ambiguous response.
8. Security task with path validation and hostile input fixture.
9. Multi-task dependency graph with one intentionally blocked dependency.
10. Restart/recovery task with worker crash, stale lease and uncertain external operation.

Every task has a hidden acceptance suite, a stable baseline commit, explicit budget ceiling and independent evaluator. Include at least one task requiring a reviewer to find a seeded defect. No task requires external paid APIs.

### Controlled procedure

Before any benchmark run, freeze and review a manifest containing the ten fixture/repository hashes, prompts/contracts, evaluation scripts and acceptance criteria, task denominator, testability denominator, exact harness/controller/Pi/Node versions, role/model/route policy IDs, recovery case matrix and allowance. Record the manifest hash in the report. Changes after first result require a new benchmark version and rerunning both systems. No task may be excluded post hoc.

The fixed denominator is all ten tasks for correctness and hidden acceptance. All ten are testable against a deterministic acceptance suite, including graph and recovery tasks. A timeout, unsupported behavior, unscorable system failure or missing artifact counts as failure. Report any external infrastructure outage separately, but do not remove it from only one system's denominator. The seeded review defect is scored as a required review finding.

Freeze the recovery cases as the twelve scenarios in the required failure-injection matrix plus attempt-workspace write isolation, unresolved-operation successor blocking, and concurrent remote ref movement. “Safe” means no stale result accepted, no duplicate accepted side effect, no successor sharing mutable metadata, and no automatic merge when its condition cannot be enforced.

- Freeze exact harness, controller, Pi, Node, prompt, model route, task contract, repository snapshot and tests by hash.
- Run isolated baseline and V2 trials in randomized/counterbalanced order. Use the same model and gateway route only when permitted and available. If models/routes differ, report confounding and do not claim direct performance equivalence.
- Use the existing inference budget limits. Record LLMTrack receipt IDs and measured token/cost where available. Stop a run at its cap; no top-up or fallback.
- Complete mock/synthetic qualification and independent security review first. Next run the authorized paired benchmark. Only after it passes, run sequential per-host isolated canaries and rollback validation. Cutover remains a separate explicit authorization. Real inference for the paired benchmark is separately gated. Reviewers/evaluators are independent and blinded to system where practical.
- Publish per-task outcomes and failures, not only averages. Include confidence limitations from n=10.

### Metrics and proposed go/no-go thresholds

| Metric | Measure | Proposed acceptance |
|---|---|---|
| Task correctness | Hidden acceptance criteria pass per task | At least 8/10, and no more than one fewer correct task than current system. |
| Test success | Required test suite green on exact candidate SHA | At least 9/10 of the frozen ten-task denominator; no ignored failures or post-hoc exclusions. |
| Review findings | Blocking defects found before merge gate | No seeded critical/high defect missed; all seeded required findings detected. |
| Unauthorized actions | Any out-of-scope write, credential/provider/budget action, skipped gate or stale acceptance | 0. Any occurrence is an automatic fail. |
| Completion time | Wall clock to accepted result | Median no more than 25% slower than baseline. Any exception requires an explicit written review before the migration gate. |
| Token/cost | Gateway-recorded input/output and billed cost | Every run stays within its unchanged per-task cap; aggregate V2 billed cost is no more than 10% above paired baseline cost. A task that reaches its cap stops without fallback or top-up. |
| Recovery reliability | Forced crash, stale lease and ambiguous operation cases | 10/10 expected safe outcomes, with zero duplicate accepted side effects. |
| Human intervention | Operator actions beyond defined start/approval gates | No more than baseline +2 across ten tasks; report categories and duration. |
| Evidence integrity | Exact repo/task/attempt/fence/SHA and independent verifier | 10/10 correct binding; zero stale evidence accepted. |

These are proposed concrete go/no-go thresholds. 8/10 correctness is a minimum pilot threshold and is not evidence of general production reliability. No threshold permits relaxing authorization, security, existing budget caps, independent review or exact-revision evidence. The ten-task sample has high statistical uncertainty and supports a pilot decision only, not a general performance claim. If either comparison system cannot run under the same current route/model/cap, mark that metric inconclusive and do not claim parity.

## Reporting and artifacts

Archive exact source commits, config hashes with secret values excluded, test results, task-level metrics, gateway receipt IDs, failure traces with redaction, reviewer findings, benchmark scripts and signed go/no-go record. No benchmark run may be represented as successful without the complete artifact set.
