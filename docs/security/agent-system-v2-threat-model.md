# Agent System V2 threat model

- Version: 1.0
- Date: 2026-12-22
- Scope: controller, Pi workers, HC/Herdr operator access, LLMTrack and GitHub integration
- State: implementation baseline; requires independent security review before production integration

## Assets

- Source code, task contracts, branch and worktree contents
- LLMTrack virtual-key credentials, quotas, budgets and accounting records
- GitHub credentials and authority to create or update branches, PRs, reviews and merges
- Controller database, lease tokens, worker identities, evidence records and audit events
- Active fleet assignments, durable sessions and user pause/drain intent

## Trust boundaries

- The Pi planner and all model output are untrusted. They may propose task graphs but cannot commit state or grant authority.
- Repository files, issue text, PR comments, tool output, extensions and skills are untrusted input and may contain prompt injection or malicious commands.
- Workers are authenticated but potentially compromised. Worker completion claims are not trusted evidence.
- The controller is the policy decision point. Its local database is writable only by the controller service identity and is not shared over network filesystems.
- Evidence and integration brokers are separately privileged services. They obtain authoritative GitHub and CI state directly and apply least-privilege operations.
- HC/Herdr is an operator interface. Screen content and terminal bytes do not define task truth or authorization.
- LLMTrack is the inference and accounting boundary. It does not grant repository access or GitHub authority.

## Threats and required controls

| Threat | Required control |
|---|---|
| Prompt injection causes unsafe tools or secret disclosure | Treat all model/repository content as data. No secrets in prompts or worker environment. Restrict filesystem, process and network access. Review and pin extensions. |
| Forged worker identity or cross-stage privilege | Mutual/authenticated worker identity, short-lived stage-scoped capability, server-side authorization on every request. Never trust caller-supplied role alone. |
| Stale worker acts after lease expiry or reassignment | Monotonic fencing number checked by controller and every broker. Revoke capabilities on expiry, cancellation and drain. Reject late responses. |
| Duplicate external side effects after retries | Stable idempotency key per operation, broker-side deduplication, authoritative reconciliation and append-only audit. |
| Worker fabricates tests, review or completion evidence | Evidence broker fetches status from authoritative systems, validates exact candidate/base revision and identity, records integrity-protected evidence. Worker text is informational only. |
| Candidate changes after verification | Bind evidence to exact SHA and required base. Invalidate all dependent gates on revision change. |
| Budget bypass, direct-provider fallback or unapproved model | Route only through LLMTrack; preserve configured caps and provider allowlist; no implicit fallback; deny if model state is stale/unknown or route is unapproved. |
| Credential leakage in logs, files, process args or child env | Keep credentials in broker/service secret storage; redact structured errors; do not put keys in CLI arguments, task contracts, events or model context. |
| Worktree escape or cross-task file access | Per-worker OS/container sandbox, filesystem allowlist, symlink and path validation, separate credentials and processes. Worktrees alone are not a security boundary. |
| Controller crash, Mini partition or duplicate controller | Single authoritative controller initially; durable local DB, startup reconciliation and operator-visible ownership. No automatic failover. On loss, deny new assignments and broker mutations. |
| Abuse through oversized graph, retries or resource use | Schema and size limits, bounded attempts/timeouts, queue and concurrency limits, CPU/memory/disk caps, rate limits and cancellation. |
| Reviewer collusion or self-approval | Distinct authenticated reviewer identity, enforced separation of duties and authoritative review-state lookup. No worker merge permission. |
| Audit tampering or event/state divergence | Transactionally append state and event updates, restricted DB write access, schema versions, integrity monitoring and tested backup/recovery. |

## Security invariants

1. No unapproved graph is executable.
2. No expired or stale lease can complete a task or authorize a privileged side effect.
3. No result reaches a gated stage without authoritative evidence for the current revision.
4. No agent can approve its own implementation or merge as the operator.
5. No model request bypasses LLMTrack accounting or the approved provider/model policy.
6. User suspension and drain prevent new dispatch immediately and cancel or revoke privileged operations according to the tested protocol.
7. A worker process cannot access credentials or files outside its explicit capability and sandbox.

## Required validation before production integration

- Independent security review of the controller protocol, worker authentication, broker authority, sandbox and credential flow.
- Tests for malformed/forged events, replay, stale fences, clock changes, concurrent claims, symlink/path escapes and cross-machine partitions.
- Demonstrate that cancellation and lease revocation stop privileged operations even if the Pi process continues running.
- Verify LLMTrack accounting and budget denial with approved capped keys. Never test by bypassing the gateway or increasing limits.
- Security sign-off and canary gates are mandatory. This document does not authorize deployment.
