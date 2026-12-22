# Agent System V2 security model

Status: proposed target controls. This document distinguishes controls already present in the controller foundation from controls that remain to be built and reviewed.

## Security objectives

Protect repository integrity, credentials, task state, gateway accounting, review independence and operator authority. Prevent a compromised or prompt-injected worker from acquiring broader permissions, using stale leases, forging evidence, bypassing budgets or creating unauthorized external effects. Preserve auditability and recover safely from crashes without duplicate dispatch.

## Assets and trust boundaries

**Assets:** source repositories and refs; task graph and operator decisions; worker credentials/capabilities; GitHub credentials; LLMTrack key/routing/budget; model policy; Pi sessions; evidence; operation ledger; SQLite state and backups; host OS and Tailscale identity.

**Boundaries:**
1. Human operator ↔ HC/Herdr.
2. HC/Herdr transport ↔ Mini controller.
3. Controller ↔ host-local worker broker.
4. Broker ↔ Pi process and child tools.
5. Pi/worker ↔ repository/worktree and OS resources.
6. Pi ↔ LLMTrack gateway ↔ upstream provider.
7. Controller evidence/integration brokers ↔ GitHub and CI.
8. Controller database ↔ local backups and restore environment.

Tailscale membership is network reachability, not application authorization. A worktree directory is organization, not a sandbox. Prompt rules are not enforcement.

## Principals and authority

- **Operator:** may submit/approve tasks and phase transitions through authenticated HC controls. High-risk action requires explicit authorization bound to immutable target refs.
- **Controller:** deterministic policy authority for task state, schedule, capability issuance, leases, budget policy, evidence acceptance and external operation authorization.
- **Worker broker:** host-local process and OS enforcement point. It verifies worker credential, task, attempt, scope and current fence before an operation.
- **Pi worker:** untrusted code-writing process. May use only broker-granted capabilities. It cannot self-assign, self-approve, change budgets, mint evidence, or directly mutate GitHub.
- **Evidence verifier:** independently fetches authoritative source state and signs/records its own outcome.
- **Independent reviewer:** separate identity and execution context from implementation. Security-sensitive work requires an independent security reviewer.
- **LLMTrack:** gateway and accounting authority for inference. It does not authorize repository or GitHub actions.
- **GitHub/CI:** authoritative for remote refs, reviews, status checks and PR state.

## Threats and required controls

| Threat | Required enforcement | Evidence/status |
|---|---|---|
| Prompt injection in issue/repository content | Treat content as data; broker allowlists operations; no model output interpreted as policy; separate secrets from worker environment | Prompt guidance is supplementary. Adversarial tests required. |
| Stolen/replayed worker credential | Random high-entropy token; store verifier/hash only; TLS/authenticated channel; audience, expiry, rotation, revocation, nonce/replay controls; scope to task/stage/attempt | Current foundation stores SHA-256 token hashes and stage scopes. Remote transport, expiry and rotation must be verified/implemented. |
| Stale worker writes after lease expiry | Monotonic fence on every brokered mutation, compare-and-set in controller, attempt-specific workspace and independent Git metadata; block successor if old process tree is not confirmed terminated and isolation cannot be proven. Only current attempt can publish a revision. | Controller lease/fence exists. Attempt-level workspace enforcement and end-to-end fencing remain open. |
| Existing lease keeps removed capabilities | On scope update, revoke affected lease and increment/retire fence before accepting future operations | PR #8 foundation revokes leases on removed scopes. Preserve regression tests. |
| Legacy unauthenticated lease after migration | Transactional migration revokes active legacy leases and logs; verify FK/invariants before version commit; refuse unsupported/corrupt schema | Implemented for v1/v2 → v3 per reviewed source/tests. |
| Path traversal/symlink escape | Resolve paths with descriptor-relative/no-follow operations; validate every path component and inode; read-only reviewer mount; disallow arbitrary path grants; tests for rename/symlink races | Not yet enforced by current controller. Worktree path allowlists alone are insufficient. |
| Shell/tool escape or hostile build script | OS boundary, unprivileged user, isolated process namespace/sandbox profile, syscall/resource limits, deny host credentials and sockets; no trusted host mounts | Platform implementation remains an open security gate. macOS and Linux controls differ and require security review. |
| Secret leakage via env/log/transcript | Minimal allowlisted environment; short-lived broker-held credentials; no raw keys in Pi; redact stdout/stderr; no prompt/request body logs; restricted artifact access | Must be validated with secret canary tests and log scans. |
| Unauthorized network access | Default-deny worker egress except approved gateway and required repo endpoints; mediate credentials; distinguish source fetch from model calls; rate/byte/time bounds | Not yet implemented. Network policy must be tested on both operating systems. |
| Budget bypass/provider fallback | Single LLMTrack endpoint; no direct provider keys; route allowlist and hard existing ceilings; ledger from gateway receipts; fail closed on unknown cost/provider errors | LLMTrack remains approved gateway. No budget/provider changes authorized. |
| Forged or stale verification | Worker claims are untrusted; verifier fetches CI/review/ref itself; evidence binds exact SHA/base/task/attempt/fence and verifier identity; invalidate on revision changes | Evidence broker remains unimplemented. |
| Duplicate/ambiguous GitHub mutation | Stable logical-effect key across attempts, separate authorization fence/request hash, reconcile prior unknown operation before successor; conditional remote operation where available; hold unknown if absence is unproven. | Current graph submission idempotency is narrower. External broker remains open. |
| Reviewer collusion/self-review | Separate identity, session and capability; reviewer read-only; reject if author/committer/worker identity conflicts with policy; human security review for trust-boundary changes | Must be enforced by verifier, not prompt or PR template. |
| Controller/host compromise | Host hardening, file permissions, encrypted device storage, SQLite local disk, backups with restricted access, audit, restore drills, no auto failover | Mini controller is a single trust root. Host compromise remains residual risk. |
| Database tampering/corruption | Transactional migrations and invariants; integrity checks before commit; append-only event records; checksummed/verified backups; stop on mismatch | Schema migration foundation exists. Tamper-evident external anchoring is deferred. |
| Denial of service/resource exhaustion | Bounded task graph, concurrency, input/output, line sizes, queue depth, retries, timeouts, process CPU/memory/disk and gateway request ceilings | Partial scheduler limits exist. Broker-level limits are required. |
| Supply-chain compromise | Pin Pi and runtime versions; lockfile; verify release provenance where available; dependency audit; extension allowlist; no unreviewed Pi extensions | Current Pi installations differ. No unapproved extensions should be loaded. |

## Isolation design

Use an unprivileged account/process per worker or equivalent OS-enforced identity. A task worktree is only one boundary. The broker should create a fresh task-specific workspace, expose only required repository and scratch directories, prevent symlink traversal, and control process tree, environment, credentials and network. Reviewers receive read-only repository access and cannot access implementer credentials or write refs.

MacOS and Omarchy Linux must each have an explicit enforceable profile. Validate file-system access outside workspace, process spawning, credential lookup, socket/network access, resource ceilings and cleanup. If an OS cannot enforce the approved profile with existing tools, do not treat that host as an eligible worker. Escalate a design change rather than silently weakening isolation.

## Attempt workspace and remote merge enforcement

A new attempt receives a new mutable checkout and Git metadata namespace. No writable index, refs or worktree metadata is shared with a stale or unconfirmed worker. A read-only source mirror may be shared, but worker processes cannot write to it. If disjoint state is not enforceable, the scheduler blocks a successor until the prior process tree is confirmed terminated. A stale process may modify only its isolated abandoned attempt workspace; it has no GitHub credential or direct publication path. The broker accepts artifact publication only for the current task fence and attempt.

Merge authorization must survive a concurrent remote ref change. A preflight fetch followed by an unconditional write has a race. Use a remote conditional operation bound to expected head plus repository merge queue/protected-branch rules enforcing current base and required checks. Verify this behavior with concurrent head/base movement in an isolated repository. If the platform cannot enforce the exact authorization atomically, disable controller-driven merge for that case.

## Credential lifecycle

Controller and worker authenticate mutually. Worker credentials are scoped to host, task, attempt, role, capabilities and expiry. Secrets are provisioned outside prompts and transcripts, rotated at bounded intervals, revoked on lease cancellation, worker compromise, host removal or policy change. GitHub credentials are held by the integration broker and never passed to Pi. LLMTrack credentials are only available to the gateway client path, with existing accounting intact. Audit records identify secret references/fingerprints, never values.

## Security evidence and release gates

Required before isolated canary: threat-model review; independent code review; adversarial test report; platform sandbox validation on macOS and Linux; credential/log scan; migration/restore proof; exact-revision evidence checks; gateway accounting confirmation. No critical/high finding may remain open. Any change to network trust, sandbox, credential scope, provider or merge authority requires an ADR/security review and phase gate.

## Residual risks

A compromised Mini controller or host administrator can alter controller policy and local evidence. Upstream provider behavior and availability remain external. Small benchmarks cannot prove absence of rare failures. Multi-machine partition handling may pause work and require operator reconciliation. These risks are accepted only for the gated pilot and require monitoring, backup, rollback and explicit human cutover approval.
