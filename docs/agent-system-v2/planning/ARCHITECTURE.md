# Agent System V2 target architecture

Status: proposed for approval. This document describes the target, not deployed behavior. ADR 0001 remains the decision authority for Pi, HC/Herdr, the Mini controller and LLMTrack.

## Goals and non-goals

Build one deterministic authority for task state, scheduling, permissions, verification and external operations. Run Pi as a replaceable reasoning/execution process. Preserve the existing agent-bus task and operator contracts during transition. Use existing HC/Herdr and LLMTrack capabilities. Keep the system understandable and recoverable on two machines.

Do not add automatic leader failover, a second writable task board, an orchestration framework, public worker listeners, or blanket unattended merge authority in the first production version.

## Component diagram

```mermaid
flowchart LR
  U[Operator] --> H[HC / Herdr]
  H --> C[Mini deterministic controller]
  C --> DB[(SQLite WAL state and audit)]
  C --> W[Worker broker]
  W --> HC[HC terminal runtime]
  HC --> P[Pi RPC subprocess]
  P --> G[LLMTrack OpenAI-compatible gateway]
  W --> S[Sandbox / OS process boundary]
  C --> E[Evidence verifier]
  E --> GH[GitHub API and CI]
  C --> B[External-operation broker]
  B --> GH
  M[MacBook overflow worker] --> C
  M --> HC2[MacBook Herdr Core]
```

The controller is the only task-state writer. Herdr displays and transports terminal sessions. Pi supplies model-led planning, coding and bounded review tasks. Broker and evidence services make state transitions from verified inputs. GitHub remains authoritative for Git refs, PRs, review identities and checks.

## Authority and responsibility

| Component | Owns | Does not own |
|---|---|---|
| Pi planner | Proposed plan, contracts, dependency suggestions, code changes and explanation | Task admission, worker identity, state, budget, evidence trust, permissions, review identity or merge authority |
| Controller (Mini) | Persisted DAG, task status, locks, capacity, worker grants, attempts, lease fences, cancellation intent, evidence decisions, operation records and dispatch | Coding decisions or claims inferred from terminal text |
| Worker broker (host-local) | Authenticated worker process, Pi JSONL requests/events, heartbeat, process lifecycle and scoped filesystem/OS policy | Task assignment, route/budget policy, evidence approval or merge decision |
| Evidence verifier | Fetches authoritative Git/CI/review facts, binds them to revisions and verifier identity | Creating code or authorizing a policy exception |
| Integration broker | Executes approved, fenced, idempotency-keyed external mutations and reconciles ambiguous outcomes | Arbitrary shell or model-selected GitHub authority |
| LLMTrack | Inference authentication, route, provider policy, budgets, rate limits, accounting and sanitized errors | Repository authorization, task state, worker permissions or approval |
| HC/Herdr | Operator controls, terminal visibility, attach/detach and machine transport | Source of task truth or proof of completion |

## Deterministic versus LLM decisions

Deterministic code decides whether a request is admissible, who may run it, where it runs, concurrency and resource ceilings, ready DAG nodes, retries, cancellations, lease renewal, evidence freshness, reviewer separation, budgets, operation reconciliation and whether an external action is permitted.

LLMs may propose decomposition and acceptance criteria, implement scoped code, explain test failures, suggest fixes, and produce review findings. LLM output is always untrusted data. A reviewer can provide a recommendation, but deterministic policy and an independent identity gate determine whether its evidence counts.

## Task and role model

Keep existing task IDs, file ownership and dependencies during import. A versioned contract contains task/repository identity, immutable base and target refs, allowed paths, expected artifacts, dependency edges, stage requirements, resource class, retry policy, model policy ID, privacy class and cancellation behavior.

Recommended minimal roles:

- **Planner**: one coordinator conversation proposes contracts and graphs. Deterministic validation checks graph size, dependencies, paths and policy before admission.
- **Implementer**: one Pi worker per task worktree and task lease.
- **Test executor**: deterministic CI/local test runner where possible; use a Pi test analyst only to diagnose failures.
- **Independent reviewer**: a fresh worker identity and conversation, distinct from implementer, with read-only review scope. It returns findings and revision-bound evidence.
- **Security reviewer**: required for security boundary, credentials, process sandbox and privilege changes. This is a human gate or separately authorized independent reviewer, not the implementer's role.
- **CI monitor**: deterministic poll/reconciliation. No LLM needed to read status.
- **Release preparation**: deterministic checklist with human authorization for phase transitions and production-facing actions.

Avoid a separate LLM role for every workflow state. Combine planning with coordinator; combine test interpretation with implementation only when independent review/verification remains separate. Keep merge authorization separate from code author and reviewer.

Contracts and prompts should be short, structured JSON schemas with contract version, explicit non-goals, allowed paths, completion artifacts, model/privacy policy IDs and stop conditions. Store prompt templates in version control. Test schema and transition logic without a model.

## Pi RPC and worker lifecycle

The compatibility contract is an exact pinned Pi CLI and RPC protocol version, initially matching the reviewed adapter version selected after cross-host mock tests. Current installed versions differ (Mac 1.10.0, Mini 1.11.0); production rollout must align both to one tested version. Run `pi --mode rpc --session-dir <task-specific-dir>` as a child process under a worker broker and sandbox. Record stable task, attempt, execution and Pi session IDs.

Use LF-framed JSONL and unique request IDs. Keep a pending-request map. Parse stdout only as protocol, with max line size, strict record shape and malformed-record failure. Read stdout continuously and apply stdin backpressure. Keep stderr separate, bounded and redacted. A prompt response means accepted/queued/handled only. Subscribe before prompt and settle only after `agent_settled`. Handle terminal `agent_end`, retry, compaction and provider error events without misclassifying them as completion.

The host-local broker renews leases, validates the current task fence before every privileged operation, records process identity and session location, and terminates Pi on cancel, revocation or lost lease. Broker reports four separate facts: controller cancellation committed, Pi run settled, OS process terminated, and external operations reconciled. Unknown external outcomes stay unknown until reconciled.

For recovery, persist execution records and last processed Pi event/session cursor. On broker restart, validate the same process identity and lease. Resume only when process, lease, attempt, session and task revision all match and all side effects remain fenced. Otherwise revoke the lease and isolate the attempt. A PID alone is insufficient because it can be reused; validate process start identity and task-specific run nonce. Use HC terminal identity as a recovery handle where supported, not screen scraping.

Every attempt gets a distinct mutable workspace and independent Git metadata. A successor attempt must never reuse a directory, writable Git common directory, index, ref store or worktree metadata that an unconfirmed worker or child process can still mutate. Prefer a fresh attempt-specific clone from a read-only source snapshot/mirror. Expose shared Git object data read-only where practical. If the platform cannot prove disjoint writable state, block the successor until the prior process tree is confirmed terminated. Only a current fenced attempt may publish a candidate revision through the broker. Test direct filesystem writes, child processes, lease expiry, controller/broker partition and worktree `.git` linkage.

## Multi-machine and network

Keep one controller on the Mini. No automatic controller failover. MacBook is the operator endpoint and an optional worker host only after the same worker security gates. Use existing Tailscale/HC connectivity. Do not expose a public API. Prefer the existing authenticated HC/Herdr machine channel for terminal transport. Any new controller RPC must use authenticated encryption plus worker-level credentials, replay protection, request limits, and strict authorization. Tailscale network membership alone is not application authorization.

If the Mini or its controller is unavailable, no new assignments or brokered mutations occur. Workers stop at lease expiry or continue only non-privileged local work while explicitly marked detached. Controller reconnect must reconcile rather than redispatch. Each task has at most one execution lease across hosts.

## Storage and state transitions

Use SQLite WAL on Mini local disk. It is not shared over NFS or synced as a live database between machines. Keep migrations explicit and transactionally validate all constraints and foreign keys before schema version advance. Use monotonic fencing generations per task and bounded lease time. Store state transition and append-only event in the same transaction.

Suggested tables: `tasks`, `dependencies`, `workers`, `attempts`, `leases`, `evidence`, `operations`, `operation_events`, `model_catalogue`, `model_health`, `policy_versions`, `schema_migrations`, and append-only `events`. Avoid duplicating GitHub truth. Index keys on task/repo/ref/state and idempotency key.

## Revision-bound evidence

Each evidence record stores repository ID, task ID, attempt ID, lease fence, immutable candidate SHA, relevant base SHA, stage, evidence kind, result, producer identity, verifier identity, source system, external check/review ID, observed time and expiry policy. Evidence verifier fetches source state directly. Worker statements are claims only.

Required gates bind to the exact candidate SHA. Review binds to the candidate SHA and reviewer identity. CI binds to the candidate SHA and required workflow set. Authorization binds to candidate SHA, base SHA, graph/policy revision and operator identity. A push or base change invalidates downstream review/CI/authorization records and returns the graph to the earliest affected stage.

A preflight read is not enough to authorize a merge because the remote head or base can move before the write. The integration adapter must use a remote conditional merge operation for the expected head and a merge queue or protected-branch mechanism that enforces checks against the current applicable base. Validate the exact server contract and concurrent-ref behavior in an isolated repository. If the remote cannot atomically enforce the authorized candidate and applicable base/check policy, disable controller-driven merge for that case. Keep the PR in its normal protected review flow and do not claim exact-revision merge authorization from a local check.

## External-operation reliability

Separate a stable logical effect identity from per-attempt authorization. The stable key is `(task_id, repository_id, target_resource, operation_type, logical_action_id)` and remains the same across retries and attempts when the intended effect is the same. Include candidate SHA in the logical identity only when the effect is genuinely revision-specific. Store attempt, lease fence, candidate/base SHA, canonical request hash, state, target IDs, timestamps and sanitized result as authorization/audit metadata, not as a way to create a fresh identity for an unresolved effect. Reusing the same logical key with a different request hash fails closed and requires an explicit new logical action.

States are `prepared`, `in_flight`, `succeeded`, `failed_terminal`, and `unknown_reconcile`. Claim intent transactionally before dispatch. Concurrent same-key/same-hash requests join or return the existing operation. Before dispatching a successor action, reconcile every unresolved prior operation for that logical effect. A remote lookup with no match is not definitive absence when visibility is delayed or the earlier request may still complete. Use remote conditional or provider idempotency where available. Otherwise retain `unknown_reconcile` and block the successor until authoritative absence is established or an operator resolves it. A stale or cancelled attempt cannot authorize a retry, but cancellation also cannot assume a remote request was cancelled.

Reconciliation is operation-specific. Git push checks the target ref and accepted commit; PR create checks stable task/action markers and head; PR update checks target fields; review submission checks review identity and target revision; merge requires the conditional remote gate above. Do not claim exactly-once for systems that cannot provide it.

## Model registry and gateway

Separate catalogue discovery, provider availability, protocol capability evidence, routing policy and execution. The registry stores stable provider/model ID, aliases, source, endpoint, pricing provenance/unknown, free/paid state, context and output limits with provenance, capabilities (stream, tool calls, JSON), discovery and verification timestamps, status, sanitized error class, route/key fingerprint and policy decision.

Discovery is read-only and can use public provider catalogues. Key-scoped LLMTrack `/models` results are distinct from public upstream discovery. Never equate visibility with availability. Explicit bounded doctor probes run only through LLMTrack for approved test models and keys. Compare a gateway result with upstream only using a separate approved capped diagnostic credential and synthetic payload. No production key or private repository content in tests.

Classify invalid/unsupported alias, endpoint/route unavailable, authentication, provider permission, rate-limit, LLMTrack key budget, upstream credit/quota/HTTP 402, context/input limit, output token limit, tool protocol mismatch, empty/truncated response, timeout and unknown provider error. Preserve safe request IDs/status/provider limit source and redact bodies. Do not infer provider credits from a generic 402.

Last-known-good is an immutable snapshot with timestamp, content hash and source. Stale data is visible but not selectable unless policy explicitly permits stale models. Role routing uses an allowlisted policy ID. Fallback must be explicitly approved per role, model, provider, cost ceiling and failure classes. No fallback on budget/credits, permission, or unknown error unless separately authorized. Preserve current role defaults until a reviewed policy change.

Do not modify `herdr-core` for catalogue logic. Implement in `agent-setup` and expose via an owned CLI/operator wrapper. Keep the exact `hc models` UX only if it can be provided by the existing owned wrapper without shadowing or breaking the upstream `hc` binary; otherwise expose `agent models` plus a compatibility shim. Validate on both hosts before choosing the final command entry point.

## Observability and operation

Emit structured JSON events with UTC time, monotonic sequence, task, attempt, worker, host, execution, Pi session, lease fence, revisions, stage, correlation IDs and sanitized failure class. Never log prompt/body/secret values by default. Store usage/cost from LLMTrack receipts, not estimates from raw Pi transcript alone. Show task and worker state, lease expiry, current SHA, gate evidence, run ID, latest error, model/route ID and cost in HC/Herdr-facing status.

Add `agent doctor`, `agent tasks`, `agent workers`, `agent models`, `agent operations reconcile`, `agent pause`, `agent drain`, `agent resume` and `agent recover` diagnostics. Back up SQLite with SQLite-aware online backup, retain WAL/checkpoint policy, test restore and migration rollback. Upgrade code atomically on each host and keep prior binary/config snapshot.

## Key decisions and trade-offs

| Decision | Problem and alternatives | Recommendation | Trade-off and operational effect |
|---|---|---|---|
| One Mini controller | Need a single scheduler authority. Alternatives include active-active controllers or an external queue/service. | Keep one Mini controller and SQLite on local disk for the initial system. | Simpler ownership and recovery, with Mini as a single availability/trust dependency. On outage, stop new assignment and reconcile on restart. |
| Local worker broker plus Pi RPC | Need protocol control and process supervision. Alternatives include direct terminal scraping, Pi SDK in controller, or a full orchestration framework. | Use Pi RPC child processes behind host-local brokers and the existing HC/Herdr transport. | JSONL requires robust stream handling. The process boundary supports supervision, but it is not a sandbox. Pin/fixture the version and enforce OS isolation separately. |
| Deterministic control plane | Models are useful for planning and code, but unreliable authorities for state and permissions. Alternatives include model-selected workflow transitions. | Controller validates structured proposals and owns state, scheduling, capability grants, verification and operations. | More explicit code/contracts, with predictable recovery, audit and authorization. Keep model schemas small to constrain maintenance. |
| LLMTrack-only inference | Need usage accounting and provider policy. Alternatives include direct provider APIs or automatic fallback. | Route inference through the existing LLMTrack-compatible endpoint and policy. | Gateway availability and attribution become dependencies. Do not bypass accounting or raise budgets to improve availability. |
| Preserve HC/Herdr operator surface | Operators need visibility and controls without duplicating task truth. Alternatives include replacing HC with a new web UI or making Herdr Core the orchestration layer. | Add a narrow controller-facing view/control integration; keep Herdr Core as runtime/operator substrate. | Must validate command/API extension points and avoid conflicting `hc models` names. Do not fork Core for fleet policy. |
| Custom V2 over adopting a full orchestrator | Need existing task, worktree, coordination and independent-review semantics. Alternatives are Herdsman, Symphony and Gas City as primary runtime. | Build only missing deterministic broker/evidence/operation/model components, using the alternatives as references. | More owned code than adopting a framework, but less policy translation and fewer duplicate authorities. Re-evaluate with measured benchmark evidence. |
| Evidence and side effects as separate brokers | A successful agent response does not prove tests, review or remote mutation. Alternatives are trusting worker claims or making all effects synchronous. | Fetch evidence independently and reconcile durable operation intents. | More state and operator diagnostics, with reliable handling of stale revisions and uncertain remote outcomes. Exactly-once is not promised where the remote system cannot provide it. |

## Alternatives

- **Pi Herdsman**: defer as adapter until its previously observed test failures and advisories have a fresh independent investigation. It may be used later for Pi-specific delegation only if it does not own deterministic policy or duplicate our controller.
- **Symphony**: reuse reconciliation/workspace lifecycle concepts and failure taxonomy. Its reference runtime is Codex-centric and does not replace the Pi/HC execution boundary.
- **Gas City**: use as a reference for workflow declarations and runtime-provider boundaries. Current scope and dependency bootstrap do not justify adoption before a controlled benchmark.
- **Custom V2**: preferred because existing agent-setup already owns task, board, mode, capacity and review integrations. Keep it small and compose existing components instead of copying whole orchestrators.

## Source references

- [Pi RPC protocol](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc.md). Pin the implementation against an exact release/tag and fixture suite because the `main` documentation can evolve.
- [Pi security guidance](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/security.md). It explicitly treats Pi actions and extensions as running with the OS permissions of the process and says the working folder is not an isolation boundary.
- [GitHub conditional merge input](https://docs.github.com/en/graphql/reference/pulls#mergepullrequestinput), which supports an expected head OID, and [GitHub merge queues](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue), which evaluate queued changes against the current base and required checks. Validate the exact repository configuration before relying on either.
- [Agent System V2 canonical implementation](https://github.com/kennywam/agent-setup/tree/main/v2) and [ADR 0001](https://github.com/kennywam/agent-setup/blob/main/docs/adr/0001-agent-system-v2-control-plane.md).

## Reuse before build

| Existing capability | V2 use | Boundary |
|---|---|---|
| Agent-setup V2 scheduler | Keep SQLite state, fixed DAG validation, migration checks, leases/fences, bounded attempts, cancellation state, event log and graph idempotency. Add only missing broker-facing APIs. | It remains a library until broker and service lifecycle are implemented. |
| Existing coordinator and task protocols | Keep task/message authority, IDs, worktree ownership, capacity and mode/drain behavior. Map existing state explicitly during migration. | Never run a second writable task registry or dispatch the same task twice. |
| HC/Herdr | Reuse remote machine execution, persistent terminal/session view, attach/detach and operator interaction. Render controller-owned task state. | Do not infer trusted state from terminal output or build a replacement dashboard. |
| LLMTrack and gateway doctor | Reuse OpenAI-compatible endpoint, current route/accounting policies and synthetic doctor tests. | No direct provider route, silent fallback or accounting bypass. |
| Herdr Core | Retain as the execution/operator substrate and integrate through supported interfaces. | Keep orchestration, model registry and authorization in the owned V2 layer. |

Use a thin integration first. New services, databases, queues and UI are out of scope unless tests demonstrate a requirement that cannot be met by these existing components.
