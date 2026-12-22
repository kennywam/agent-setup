# Agent System V2 execution policy

Status: proposed operating contract after the comprehensive plan is approved. It does not authorize production integration or fleet cutover now.

## Autonomous implementation scope

After plan approval, Codex may continue through bounded, dependency-ordered implementation batches without asking Kennedy to approve each routine task, test run or PR. It may resolve ordinary implementation details within the approved architecture, maintain the roadmap, open focused PRs, update documentation, run local/CI tests, fix regressions and continue unrelated unblocked work while reviews are pending.

This autonomy applies to source changes in approved repositories and isolated test environments. It does not grant permission to affect live fleet behavior, spend money or change security authority.

## Allowed without additional per-batch approval

- Read-only repository, PR, documentation, and non-secret config inventory.
- Isolated local tests and synthetic fixtures that cannot reach live projects or paid inference.
- Branches, commits and PRs within the approved scope and repository rules.
- Non-destructive schema/code work with migration and rollback tests.
- CI reruns and corrections to implementation-owned checks.
- Merge an independently reviewed, green PR only when the approved milestone and repository policy explicitly allow it, no blocking findings remain, exact reviewed HEAD is unchanged, and merge does not deploy or change live fleet behavior.

## Required review gates

- Author is never the only reviewer. Independent review must inspect the final exact PR head.
- Security-sensitive batches require a reviewer independent of author and reviewer, with explicit threat-model scope. Credential, process isolation, network, external side-effect, evidence and merge-policy changes cannot be self-approved.
- Required CI and regression tests must be green on final head. Rebase/retarget requires rechecking that reviewed changes are unchanged and rerunning all gates.
- Revision-bound evidence must refer to exact commit and base SHA. Any code change invalidates downstream approval, CI or review evidence as defined by policy.
- No merge if independent-review capacity is absent. Proposed resolution is to request an available independent human/security reviewer at the relevant gate, or keep PR open while continuing unblocked implementation. Codex must not invent independence by assigning itself another role.

## Escalate to Kennedy

Escalate only for: security findings that alter trust boundaries; architectural decisions beyond accepted ADR; genuine blockers without a safe in-scope path; new spending or provider/model authorization; destructive/irreversible actions; changes to production service, task authority, live harness, budget or network exposure; and milestone transitions, canary expansion and final fleet cutover. Present evidence, impact, options and the narrow decision needed.

## Forbidden without distinct authorization

- Interrupting, draining, restarting or changing the live Mini coordinator or an active assignment.
- Changing default harness, dispatch owner, live worker config, providers, model policy, budgets or accounting path.
- Initiating live or paid inference when not separately authorized.
- Installing or updating production services or user-level launch configuration.
- Merging changes that deploy or trigger production migration.
- Bypassing CI, security review, independent review, worktree isolation or exact-revision gates.
- Sending messages or artifacts externally except through explicitly authorized PR/review workflows.
- Claiming exactly-once side effects or trusted evidence based on worker assertions.

## Batch discipline and reporting

Each implementation batch should have a narrow problem statement, acceptance criteria, tests, threat-model impact, rollback implications and ownership. Record source commit, diff, CI URLs/results, independent-review state, migration effect and remaining limitations. Keep `CURRENT-STATE.md`, architecture and roadmap synchronized. Report at phase boundaries rather than after every routine action. Maintain the shared topic note with dated state and next steps when implementation is active.

## Stop behavior

On detected secret exposure, unauthorized side effect, stale-fence acceptance, budget/provider bypass, uncontrolled process, data-integrity failure or lost task ownership, stop new dispatch and preserve evidence. Do not conceal or clean up the incident. Continue unrelated work only if it cannot interact with the affected trust boundary. Escalate with concise factual evidence.
