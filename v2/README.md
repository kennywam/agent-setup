# Agent System V2 — architecture decision and isolated control-plane experiment

Status: **proposed; not a production migration**. The existing coordinator remains the owner of current work. No service installs, GitHub mutations from the runtime, live keys, Pi processes, project worktrees, or inference are used by this experiment. The separate Pi gateway doctor in [agent-setup PR #1](https://github.com/kennywam/agent-setup/pull/1) is still useful independently of this proposal. Reconcile local unpushed agent-setup and herdr-core work before an install or cutover.

## Decision to test

Separate the language-model decision plane from the deterministic execution control plane. The coordinator proposes plans, bounded contracts, dependencies and risk classifications; an authenticated operator/policy service admits them. An LLM must not own scheduling state, enforce budget or security policy, decide whether evidence is genuine, or hold production authority merely because of its role prompt.

The Mac mini is the **one authoritative controller** initially. MacBook remains the operator endpoint and optional authenticated overflow executor. Do not attempt automatic leader failover in the first version: a disconnected Mini means no new assignments or privileged broker calls, not emergence of a second coordinator. A running execution may retain uncommitted work, but losing its lease revokes authorization for external mutations. An LLM coordinator outage does not invalidate already approved work graphs.

### Architecture and responsibility

| Component | Responsibility | Does not own |
|---|---|---|
| Operator / HC / Herdr | Observe, steer, approve exceptions, start/drain/pause | Task truth inferred from screen content |
| Pi planner | Decompose requests; propose dependency graph and acceptance criteria | State commits, arbitrary privileged actions |
| Controller | Admit typed task contracts, schedule/reconcile DAGs, maintain leases, enforce policies | Coding decisions |
| Worker daemon (per host) | Authenticated execution identity, resources, sandbox, Pi RPC, heartbeat, cancellation | Merge permission |
| Evidence broker | Fetch actual test/CI/review evidence, check candidate/base revisions, sign/record verification | Trusting worker completion claims |
| Integration broker | Checked GitHub operations with least-privilege identity, idempotent external actions | Unconditional merges on agent advice |
| LLMTrack | Virtual-key policy, explicit model routing, health, accounting | Automatic paid fallback, repository access authorization |

Source of intent: GitHub Issues / approved human request and versioned workflow definition. Source of execution truth: controller DB on Mini; GitHub remains authoritative about PR HEAD, status checks, reviews, and merge state. Do not introduce a second writable task board that can diverge. Use HC as an operator view rather than screen scraping or keystroke inference. Pi RPC runs a subprocess with a pinned version; capture typed events, not terminal text. A Pi turn ending or a process exiting is not evidence of task completion.

## Research-derived alternatives: prove before adopting

Run the actual bake-off on a disposable synthetic repository, never Mintfa. No provider credentials or private source in community tooling until reviewed. Static docs establish feature claims but are not evidence of successful live integration.

| Candidate | Why evaluate | What must be demonstrated |
|---|---|---|
| [Pi Herdsman](https://github.com/boadij/pi-herdsman) | Closest fit: Pi, Herdr, nested delegation, durable branch assignments, cross-machine supervision | Current HC/Herdr interoperability and exact installed Pi version; recovery; bounded delegation; authenticated worker identity; hard policy and review gates; offline Mini behavior |
| [OpenAI Symphony spec](https://github.com/openai/symphony/blob/main/SPEC.md) | Issue-driven scheduling and reconciliation reference | Whether a Pi/GitHub adapter can reuse the scheduling design; durable task evidence; bounded retries; policy enforcement |
| [Gas City](https://github.com/gastownhall/gascity) | Configurable DAG workflows and role-agnostic orchestration | Complexity/operational cost for a two-host fleet, extensibility and safety |
| Existing agent-setup + small controller | Keeps mature board/registry/HC integration; strongest direct control | Whether custom code has lower maintenance burden after alternatives are tested |

Benchmark: a solo Pi baseline vs Herdsman vs the minimal controller with a Pi worker adapter. Use the same approved models, task contracts, repository snapshots, budget, independent evaluator and time limits. Do not compare incomparable provider/privacy policies. Record exact versions, trial count, task mix, evaluator criteria, raw outcomes, elapsed time, tokens/cost, quota consumption, human interventions and recovery behavior. Run repeat trials; acknowledge uncertainty and distinguish throughput from correctness. Start with at least 10 diverse representative synthetic tasks to exercise workflow behavior; expand to representative repository fixtures after security review. Small samples cannot certify 98% correctness.

This reflects [Google Research's architecture scaling findings](https://www.research.google/blog/towards-a-science-of-scaling-agent-systems-when-and-why-agent-systems-work/), [Anthropic's planner/generator/evaluator approach](https://www.anthropic.com/research/harness-design-long-running-apps), and [Pi RPC's structured interface](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc.md). Use [Pi security guidance](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/security.md) as a starting point, not as a substitute for containment.

## This PR: minimal falsifiable scheduling spike

The Node 24 TypeScript experiment has no runtime dependencies. `node:sqlite` supplies a transactionally consistent single-host state store with WAL for file-backed DBs. The API builds a *fixed* DAG supplied by a trusted caller; no model is involved. It is deliberately not exposed over the network and no task launches an actual agent. Worker credentials are controller-provisioned bearer tokens, stored as hashes and scoped to stages. They are an in-process authorization primitive, not a transport security protocol. The code exercises:

1. Atomic DAG insertion, duplicate/missing dependency and cycle rejection.
2. Ready-node scheduling and stage-specific claims; independent ready nodes can run simultaneously.
3. A durable lease with authenticated worker ID, opaque token, monotonic per-task fencing number and expiry. Claim and event write are in one transaction. At most one live claim per node. Worker revocation invalidates all its leases. Scope narrowing cancels leases for removed stages. Credential rotation preserves leases for stages that remain authorized.
4. Heartbeat extension and rejection of a stale or expired lease even before reconciliation.
5. Reconcile expired leases after restart; bounded retries; propagate failed, cancelled or revoked dependencies while unrelated work stays eligible. Cancellation invalidates controller state but cannot yet stop a process or revoke an external broker operation. Migrations from v1 and v2 cancel and fence unauthenticated active leases with audit events.
6. Append events in the same DB transaction as state transitions. Task views and events omit lease tokens.
7. A schema-v4 external-operation ledger gives each logical effect a stable identity that is unchanged across attempts. It persists request hashes, current attempt/fence, state and reconciliation evidence. Duplicate same-hash calls reuse the existing record; different hashes fail closed; unresolved effects block successor operations against the same target; and a task cannot finish successfully while an external operation lacks confirmed success. Confirmed terminal absence may re-arm the same logical effect. The ledger does not send network requests, authenticate a remote verifier or prove exactly-once external effects.
8. A synthetic PR workflow demonstrates fork/join and an explicit authorization gate. Evidence references are **only validated identifiers**, not real evidence or approvals. The general DAG API can represent other workflows and does not enforce that a caller supplies a canonical PR graph. Never use it as a live integration gate as written.

```sh
cd v2
npm test
```

Install pinned development dependencies with `npm ci`, then run `npm run check` for strict type checking and tests. SQLite is not placed on NFS or synced across hosts; only the controller owns the local DB. Migrations validate foreign keys before committing or advancing the schema version and reject invalid legacy data. The spike still has no event delivery/outbox, network transport security, quotas, real evidence verification, persistence failover, delay/backoff, process cancellation or process isolation. Worker credentials do not prove reviewer independence. The external-operation ledger is persistence and transition logic only, with no network adapter or authenticated reconciliation service. A lease fences DB state transitions only: external effects require a trusted broker, conditional remote operations and reconciliation. Production should use a monotonic/validated time strategy; a large wall-clock change in this experiment can affect lease expiry.

## Gated implementation roadmap

### 0 — current-state inventory, alternative bake-off, and threat model

- Snapshot local versions, dirty worktrees, `hc models` unpushed work, current agents/assignments, launch mechanisms and guardrails on both devices. Never log credentials or read forbidden paths. Do not change running processes or tasks.
- Review candidate source, licenses, dependencies and version pins. Run Herdsman and Symphony-inspired cases in a disposable low-privilege environment; keep results and compare reuse/build options. If a candidate cannot uphold policy or requires broad credentials, reject it regardless of convenience.
- Run the PR #1 doctor with a capped diagnostic key and approved test models. Distinguish gateway routing from upstream budget/compatibility failure. Separate live model availability from permission to disclose repository data.
- Gate: decide adopt/wrap/build with an evidence-based ADR and explicit migration/rollback design. No fleet cutover before this decision.

### 1 — deterministic pilot control plane (only after gate 0)

- Merge architectural decisions and adopt or replace this spike based on bake-off. Version task contracts and workflow graph compiler; validate stage transitions, dependencies, file/branch/resource locks, concurrency, idempotency keys, leases, retry budgets/backoff, drain/off, crash recovery and append-only event audit. Permit execution only for approved, persisted graph versions. Existing task IDs need explicit import/mapping; no double dispatch during migration.
- Add authenticated, stage-capability-scoped worker API and broker; no raw secret transfer to models or shell. Enforce lease fencing at every privileged action including broker and GitHub side effects. Use scoped/revocable credentials, separate integration identity, request limits and manual escalation.
- Gate: deterministic tests with crash/restart, simultaneous claims, duplicate events, lease expiry/late response, user suspend, cancellation, budget exhaustion, and gate invalidation on changed revision. A terminal failure blocks dependent nodes, not all unrelated work.

### 2 — actual Pi execution canary

- Integrate Pi via typed JSON/RPC with real session/attempt IDs and durable handoff artifacts. Map run outcomes and inactive/retry/settled events correctly; control cancellation. Ensure lost lease/process disconnect cannot continue privileged operations. Use filesystem/process/network containment; Git worktrees alone are not a security boundary. Harden symlinks, shell variants, environment leakage, prompt injection, project-local extensions and credential access. Run only synthetic repos until validated.
- Wire model verification and cost policy through LLMTrack and existing `hc models` work; per-route/key/model/protocol evidence, stale invalidation, explicit budget & privacy rules, no silent paid fallback. Add full streamed tool-call Pi canary, not just basic chat.
- One planner, one implementer, one independent review identity: compare actual proof with the worker's assertions. Require test check, reviewer and CI from authoritative sources at the exact candidate SHA and integration/base revision as applicable. If HEAD changes, prior evidence is invalid. Use a trusted authorization decision and broker with branch protection/CI enforced; agents cannot approve themselves or merge as the operator.
- Gate: pass canary and independent security review, including malformed/misleading agent events, invalid evidence, credential access denial, cross-machine partitions, restart and release with rollback. Verify no duplicate external operation after retry.

### 3 — staged rollout

- Start one disposable worker on Mini; then MacBook overflow, then project pilot on a low-risk explicitly authorized scope. Reconcile old fleet, drain and retain worktrees and state, then switch ownership atomically or roll back. Preserve current CI, independent review and authorization throughout. No blanket unattended production merges. Keep the original coordinator available for rollback but never concurrently dispatch the same task.
- Gate: demonstrate improved or comparable quality and reliability against baseline at acceptable cost. Retain human involvement for architectural choices, security reviews, phase transitions, and unrecoverable failures.

Once approved, let Codex work continuously through bounded implementation batches rather than requiring Kennedy's intervention for each batch. Keep human attention for security reviews, architectural decisions and phase transitions; preserve review and CI gates. Do not let this instruction override explicit approval requirements or operational authorization.

### External-operation adapter boundary

`v2/src/external-operation-runner.ts` coordinates the durable operation ledger with an injected remote adapter. It commits `in_flight` before dispatch, passes the stable logical key and request hash, checks that the in-memory payload matches that hash, and never persists the payload. Ambiguous results stay unresolved. Retries happen only after the remote adapter returns authoritative proof that a prior request cannot still complete. Adapter modes require remote idempotency, conditional revision enforcement, or authoritative lookup. No exactly-once guarantee is claimed. This batch uses only a synthetic remote in tests and sends no GitHub writes.

### Revision-bound evidence boundary

`v2/src/evidence-store.ts` provides a durable local evidence ledger. Evidence records contain task, repository, immutable Git revision, attempt, lease fence, authenticated verifier identity, outcome, dependencies and current/invalidation state. The store is constructed with a controller-backed `LeaseFenceAuthority`, so stale or unknown fences cannot create evidence. Verifier credentials are random bearer tokens stored only as SHA-256 hashes and scoped to worker claims, tests, reviews, CI, authorization or controller revision updates. Worker records can only be `claimed`, never trusted verification. Merge authorization requires passed review and CI evidence for the exact current revision. A revision update invalidates old evidence and its dependent approvals transitively.

`assertMergeAuthorized` is a deterministic local evidence check. It does not atomically merge a remote ref. The eventual GitHub adapter still needs conditional merge / merge-queue enforcement against the expected candidate and current base. Verifier provisioning, fence-authority integration and the remote merge gate remain reviewable security boundaries.

### Model registry boundary

`v2/src/model-registry.ts` provides durable gateway catalogue discovery and refresh, last-known-good persistence, distinct discovered/untested/verified/failed/stale states, route-policy-bound validation evidence, exact-model selection, and stable gateway/provider failure classes. `GatewayModelClient` only reads the OpenAI-compatible `/v1/models` catalogue through an HTTPS endpoint that exactly matches the approved LLMTrack gateway URL or a loopback mock. Direct provider URLs fail closed unless they match the independently supplied approved LLMTrack endpoint. It takes its credential from a caller-supplied secret source, rejects redirects, bounds response size, and never persists the key. Free/paid status and token limits come from explicit route policy and validation evidence. There is no automatic fallback. Inference probes are an injected interface gated by explicit policy. Tests use a mock transport and synthetic probe results only. No inference, budget change, or provider route was exercised.

### Pi RPC adapter boundary

`src/pi-rpc.ts` implements the initial JSONL client for Pi coding-agent **1.11.0**, the pinned protocol version. Its contract follows the tagged [RPC documentation](https://github.com/earendil-works/pi/blob/v1.11.0/packages/coding-agent/docs/rpc.md): responses are correlated by command ID, stdout is drained continuously, stderr is separate, stdin writes honor backpressure, and an accepted prompt does not count as finished until `agent_settled`. Tests use a mock process only. The adapter does not launch real inference, provide OS sandboxing, or by itself establish worker authorization, lease validity, or confirmed termination.

### Worker broker lifecycle boundary

`src/worker-broker.ts` adds an offline broker lifecycle core with per-attempt/per-fence workspace paths, a durable SQLite session journal, heartbeat-based lease validation, controller cancellation, Pi abort/shutdown, and a termination gate before result verification. It blocks new attempts while a prior process is orphaned and requires durable supervisor evidence to clear that gate after controller restart. Tests use in-memory mocks and a synthetic RPC subprocess. Workspace separation is defense-in-depth and is not an OS sandbox. A real cross-platform process supervisor, authenticated controller transport, network/filesystem isolation, and independent security review are still required before any live worker integration. The subprocess launcher takes an explicit environment and does not forward ambient variables. Gateway credential delivery is still blocked pending a reviewed design that prevents tool subprocesses from reading or exfiltrating the credential. Controller cancellation does not assert cancellation of external operations.

### Spawned process supervision

`src/pi-process.ts` adds a real subprocess boundary around Pi RPC using a direct executable invocation with `shell: false`, an explicit child environment (no implicit ambient variable inheritance), a broker-assigned working directory and session directory, and Unix process-group signalling. The mock subprocess suite verifies JSONL settlement and that a surviving child keeps shutdown unconfirmed until the whole process group exits. Windows launch fails closed because process-tree supervision is not implemented there. Process groups do not prevent a child from daemonizing or escaping, so this is still not an OS sandbox. No real Pi binary or inference was started.

## Lease-scoped gateway proxy (offline prototype)

`src/gateway-proxy.ts` starts a loopback-only OpenAI-compatible proxy for one task lease. Pi receives a random local bearer token. The upstream LLMTrack key is read only inside the proxy process and is never inserted into the Pi environment by this module. Each request must use the exact allowlisted model, carry an explicit output-token limit, fit the lease's request/output reservation, and pass a fresh controller-provided lease check. The exposed catalogue is filtered to that same model allowlist. The proxy makes no retries and reserves the requested allowance before forwarding, including failed or ambiguous calls. This prevents local automatic fallback and budget expansion.

The prototype supports `GET /v1/models` and `POST /v1/chat/completions`, including streaming response pass-through. The approved gateway URL is supplied independently, redirects are rejected, and only HTTPS is accepted outside loopback test fixtures. Tests use a local mock HTTP gateway. They do not call LLMTrack or start inference. A downstream disconnect aborts the local upstream request and increments an uncertainty counter. This does **not** prove that LLMTrack or its provider stopped processing, so the reservation remains consumed and the operation must be reconciled conservatively. The current accounting is process-local and is not a durable ledger. It is not ready for restart-safe production budgets.

This proxy is a credential boundary, not a security sandbox. A Pi shell subprocess could attempt direct network access or read other credentials available to its OS identity. Before real inference, a reviewed worker sandbox must restrict network egress to this proxy, isolate the agent filesystem and environment, and prevent access to unrelated credentials. Controller lease checks also need an authenticated, durable authority adapter. No live fleet configuration, provider, budget or harness is changed by this prototype.

The lease ceiling here is measured in requested output tokens and request count only. It does not yet enforce input-token/context-window limits, per-model prices, dollar ceilings, rate limits, or LLMTrack credit state. Those checks must be derived from the durable model/route policy and connected to a restart-safe reservation ledger before the proxy can be used for inference. The offline tests establish the local credential boundary behavior, not complete inference-budget enforcement.

### Pi configuration for a lease proxy

`src/pi-proxy-config.ts` creates a unique temporary Pi agent directory under an existing trusted worker-state directory. It writes only `models.json`, using Pi's v1.11.0-compatible `openai-completions` custom provider schema and the proxy's local token. The directory and file are set to mode `0700` and `0600`, and the caller receives `PI_CODING_AGENT_DIR` for the spawned Pi process. Model IDs, context/output limits and per-million prices must come from verified route policy. The created directory must be removed after the Pi process has stopped. These permissions reduce accidental disclosure to other OS identities, though same-identity shell tools can still read the per-lease token and therefore depend on proxy-enforced caps. They do not provide network egress or filesystem sandboxing. Tests create a temporary config and never start Pi or inference.


### Per-lease Pi worker composition

`src/lease-pi-launcher.ts` composes proxy creation, temporary Pi config and an injected pinned RPC launcher for each lease/fence. It filters process variables to an explicit low-risk allowlist and rejects credential-like/unknown environment names rather than inheriting `process.env`. The local token is supplied by the temporary Pi agent directory, and the upstream LLMTrack key remains in the proxy callback. Config and proxy are torn down only after the process's exit promise resolves. If Pi termination cannot be confirmed, the caller must keep the lease resources alive and block a replacement worker. Failure before successful spawn cleans both resources. The tests use mock processes and a local mock gateway. They do not launch the Pi binary or call LLMTrack. This remains a composition primitive, not a validated canary or OS sandbox.

### Durable inference reservations

`src/inference-budget.ts` provides a separate local SQLite ledger for per-task/per-fence request and requested-output-token reservations. It is intended to be the proxy's `reserveOutput` callback. Provisioning is idempotent for identical route-policy values and rejects any change to a budget for the same lease fence. Reservations commit before the gateway request and are never refunded after failures or ambiguous outcomes. The ledger survives controller/proxy restarts and is local to the controller host. It still requires the caller to supply already approved limits and an authoritative lease-check callback. It does not infer or alter dollar budgets, prices, input/context limits, provider credits or rate limits. No inference is run by tests.

### Composed Pi worker

`src/pi-worker.ts` joins the pieces into one broker. For each lease it provisions the durable budget, clones the approved base commit into an attempt-only checkout, starts the lease proxy, and runs Pi inside an OS sandbox. `src/workspace.ts` then copies the worker's commit into the trusted repository as `refs/hc-attempts/*` without running hooks or commands from the worker's checkout.

`src/sandbox.ts` uses `sandbox-exec` on macOS and Bubblewrap on Linux. The worker can write only to its checkout, session and lease directories, can read only system files and the listed runtime installs, and can connect only to its own lease proxy. A host without one of these tools is refused. It still needs an independent security review before real inference.

`src/resource-limits.ts` limits each worker: 4 GB of memory, 512 processes, two CPU cores and 10 GB of disk by default. On Linux a systemd user scope enforces memory, processes and CPU in the kernel, so the host needs a systemd user session. Disk is checked by polling on both systems. macOS has no equivalent, so memory and processes are polled there too: a worker can briefly exceed them, a process that detaches between two polls can escape tracking, and CPU is not limited. Run untrusted or heavy work on Linux.

`src/verify.ts` runs the operator's checks on the exact collected commit. Each check gets a fresh checkout and a sandbox with no network, so dependencies must already be installed offline or listed in `readOnly`. Use it inside the broker's `verify` step: a project's tests run the worker's code, so they must never run directly on the host.

### GitHub delivery

`src/delivery.ts` connects finished work to GitHub through the operation ledger. `createPublishingVerifier` is the broker's `verify` step: it collects the commit, runs the sandboxed checks, records test evidence, pushes the exact commit to an `hc/*` branch and opens one pull request. `mergeAuthorized` merges a revision that has current review, CI and authorization evidence, using a `merge`-stage lease.

- The GitHub token stays in the controller. Workers and checks never receive it.
- Pushes are fast-forward only. A candidate with any commit that touches `.github/` is refused, because CI could run it with the repository's secrets.
- After an unanswered request, "not found" is trusted only once the request can no longer take effect (`settleMs`, two minutes by default).
- Merging needs an active GitHub ruleset on the base branch with required status checks, "require branches to be up to date" on, and no bypass for the token. Classic branch protection is not enough, because its settings are not readable without admin access. Without such a ruleset, merge by hand.
- If the controller dies between the push and the end of the task, the next attempt starts from the old base, so its push is rejected and the task needs a person. Nothing is overwritten.

### Running it: `hc-pi`

`bin/hc-pi.ts` is the operator's command. `hc-pi serve` runs the controller; `submit`, `status`, `show`, `cancel`, `pause` and `resume` work from any other terminal on the same machine. Run it without arguments for usage.

- One controller per state directory. The operating system releases its lock if it dies.
- On start it kills workers left by an earlier controller and confirms they are gone before their tasks are retried.
- Stopping it (Ctrl-C or SIGTERM) ends its workers; their tasks are retried on the next start.
- The config file (see `src/controller-config.ts`) names the environment variables that hold the gateway key and GitHub token. It never contains the values.
- `repository` in a project must be a clone that only the controller uses.
- It opens pull requests but never merges.

Only one broker process may open a `BrokerJournal`: opening it marks unfinished sessions as unconfirmed.

`test/pi-worker.test.ts` runs a real Pi against a scripted local gateway, so it uses no inference. CI has no Pi install and skips it. Run it with `HC_TEST_PI_CLI=<pi>/dist/cli.js HC_TEST_PI_ROOT=<install root> npm test`.

## Read-only worker view (hc-pi)

`hc-pi view <task>` shows what a running worker does: status, tool calls, model replies and check results. The controller renders Pi's typed events into one text file per task, `<stateRoot>/view/<task>.log` (mode 0600). The viewer only reads that file, so it has no way to steer Pi, and the file is not in any mount of the worker's sandbox.

- Best effort: writing is queued (500 lines, 2 MB) and never awaited; any error is swallowed and logged once, and the task carries on.
- Redaction runs before anything is queued: the gateway key, the GitHub token and token-shaped text (Bearer/token values, `ghp_`, `sk-`, `*_KEY=`/`*_TOKEN=` assignments, per-lease tokens).
- Optional config `viewCommand`, for example `["hc","run","--bg","hc-pi view {task}"]`, is run without a shell when an attempt starts; `{task}` is validated against the task ID pattern. Without it nothing opens by itself.
- Replay without any worker: `node v2/bin/hc-pi-view-demo.ts [ms-per-step]`.
