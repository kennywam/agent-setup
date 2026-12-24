import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EvidenceStore,
  type VerifierCredential,
} from "../src/evidence-store.ts";
const revisionA = "a".repeat(40),
  revisionB = "b".repeat(40),
  taskId = "task-42",
  repositoryId = "kennywam/agent-setup";
function fixture(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "hc-evidence-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = 1000;
  const store = new EvidenceStore(
    join(dir, "evidence.sqlite"),
    {
      isCurrent: (_taskId, _repositoryId, attempt, fence) =>
        attempt === 1 && fence === 7,
    },
    () => now,
  );
  t.after(() => store.close());
  const actor = (
    id: string,
    role: Parameters<EvidenceStore["registerVerifier"]>[1],
  ) => store.registerVerifier(id, role);
  const controller = actor("controller-a", "controller");
  store.setTaskRevision(taskId, repositoryId, revisionA, controller);
  return {
    dir,
    store,
    controller,
    actor,
    advance: (ms: number) => {
      now += ms;
    },
  };
}
function record(
  store: EvidenceStore,
  credential: VerifierCredential,
  evidenceType: "implementation" | "test" | "review" | "ci" | "authorization",
  outcome: "claimed" | "passed" | "failed",
  dependencies: string[] = [],
  revision = revisionA,
) {
  return store.record({
    taskId,
    repositoryId,
    revision,
    attempt: 1,
    leaseFence: 7,
    evidenceType,
    outcome,
    credential,
    dependencies,
  });
}

test("worker claims cannot establish verification or merge authorization", (t) => {
  const { store, actor } = fixture(t);
  const worker = actor("worker-a", "worker"),
    operator = actor("operator-a", "operator");
  const claim = record(store, worker, "implementation", "claimed");
  assert.equal(claim.outcome, "claimed");
  assert.throws(
    () => record(store, worker, "implementation", "passed"),
    /cannot establish trusted verification/,
  );
  assert.throws(
    () =>
      record(store, operator, "authorization", "passed", [claim.evidenceId]),
    /evidence dependency is missing/,
  );
});

test("merge authorization binds passed review and CI to the exact revision", (t) => {
  const { store, actor } = fixture(t);
  const reviewer = actor("reviewer-a", "reviewer"),
    ciActor = actor("ci-a", "ci"),
    operator = actor("operator-a", "operator");
  const review = record(store, reviewer, "review", "passed"),
    ci = record(store, ciActor, "ci", "passed");
  const authorization = record(store, operator, "authorization", "passed", [
    review.evidenceId,
    ci.evidenceId,
  ]);
  assert.equal(
    store.assertMergeAuthorized(taskId, repositoryId, revisionA).evidenceId,
    authorization.evidenceId,
  );
  assert.throws(
    () => store.assertMergeAuthorized(taskId, repositoryId, revisionB),
    /not the current task revision/,
  );
});

test("revision changes invalidate implementation, review, CI and downstream authorization", (t) => {
  const { store, controller, actor } = fixture(t);
  const worker = actor("worker-a", "worker"),
    reviewer = actor("reviewer-a", "reviewer"),
    ciActor = actor("ci-a", "ci"),
    operator = actor("operator-a", "operator");
  const claim = record(store, worker, "implementation", "claimed");
  const review = record(store, reviewer, "review", "passed");
  const ci = record(store, ciActor, "ci", "passed");
  const authorization = record(store, operator, "authorization", "passed", [
    review.evidenceId,
    ci.evidenceId,
  ]);
  const update = store.setTaskRevision(
    taskId,
    repositoryId,
    revisionB,
    controller,
  );
  assert.deepEqual(
    new Set(update.invalidatedEvidence),
    new Set([
      claim.evidenceId,
      review.evidenceId,
      ci.evidenceId,
      authorization.evidenceId,
    ]),
  );
  assert.equal(store.get(authorization.evidenceId)?.state, "invalidated");
  assert.throws(
    () => store.assertMergeAuthorized(taskId, repositoryId, revisionA),
    /not the current task revision/,
  );
  assert.throws(
    () =>
      store.record({
        taskId,
        repositoryId,
        revision: revisionA,
        attempt: 2,
        leaseFence: 8,
        evidenceType: "test",
        outcome: "passed",
        credential: actor("tester-a", "tester"),
      }),
    /not the current task revision/,
  );
});

test("credential scopes and token hashes are enforced", (t) => {
  const { store, actor } = fixture(t);
  const worker = actor("worker-a", "worker"),
    tester = actor("tester-a", "tester");
  assert.throws(
    () => record(store, worker, "review", "passed"),
    /role cannot establish/,
  );
  const wrong = { ...tester, token: "wrong-token" };
  assert.throws(
    () => record(store, wrong, "test", "passed"),
    /credential rejected/,
  );
  const testEvidence = record(store, tester, "test", "passed");
  assert.equal(testEvidence.verifierId, "tester-a");
  store.revokeVerifier(tester);
  assert.throws(
    () => record(store, tester, "test", "passed"),
    /not authorized/,
  );
});

test("revision and evidence records survive controller restart", (t) => {
  const { dir, store, controller, actor } = fixture(t);
  const reviewer = actor("reviewer-a", "reviewer");
  const review = record(store, reviewer, "review", "passed");
  store.close();
  const reopened = new EvidenceStore(
    join(dir, "evidence.sqlite"),
    {
      isCurrent: (_taskId, _repositoryId, attempt, fence) =>
        attempt === 1 && fence === 7,
    },
    () => 2000,
  );
  t.after(() => reopened.close());
  assert.equal(reopened.get(review.evidenceId)?.revision, revisionA);
  assert.equal(reopened.get(review.evidenceId)?.state, "current");
  reopened.setTaskRevision(taskId, repositoryId, revisionB, controller);
  assert.equal(reopened.get(review.evidenceId)?.state, "invalidated");
});
test("stale or unknown lease fences cannot produce evidence", (t) => {
  const { store, actor } = fixture(t);
  const tester = actor("tester-a", "tester");
  assert.throws(
    () =>
      store.record({
        taskId,
        repositoryId,
        revision: revisionA,
        attempt: 1,
        leaseFence: 6,
        evidenceType: "test",
        outcome: "passed",
        credential: tester,
      }),
    /lease fence is stale/,
  );
});

test("a later failed review or CI result withdraws merge authorization for the same revision", (t) => {
  const { store, actor } = fixture(t);
  const reviewer = actor("reviewer-a", "reviewer"),
    second = actor("reviewer-b", "reviewer"),
    ciActor = actor("ci-a", "ci"),
    operator = actor("operator-a", "operator");
  const review = record(store, reviewer, "review", "passed"),
    ci = record(store, ciActor, "ci", "passed");
  record(store, operator, "authorization", "passed", [review.evidenceId, ci.evidenceId]);
  record(store, second, "review", "failed");
  assert.throws(() => store.assertMergeAuthorized(taskId, repositoryId, revisionA), /unresolved failed/);
  assert.throws(() => record(store, operator, "authorization", "passed", [review.evidenceId, ci.evidenceId]), /unresolved failed/);
  record(store, second, "review", "passed");
  assert.doesNotThrow(() => store.assertMergeAuthorized(taskId, repositoryId, revisionA));
});
