import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ControlPlane,
  type ExternalOperationIdentity,
  type Lease,
} from "../src/control-plane.ts";
import {
  ExternalOperationRunner,
  type RemoteOperationAdapter,
  type RemoteOperationResult,
} from "../src/external-operation-runner.ts";
const identity: ExternalOperationIdentity = {
  repositoryId: "kennywam/agent-setup",
  targetResource: "refs/heads/task-1",
  operationType: "git-push",
  logicalActionId: "publish-task-1",
};
function fixture(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "hc-operation-runner-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = 1000;
  const control = new ControlPlane(join(dir, "state.sqlite"), () => now);
  t.after(() => control.close());
  const credential = control.registerWorker("worker-a", ["implement"]);
  control.submitGraph([{ id: "task-1", stage: "implement", maxAttempts: 2 }]);
  const lease = control.claim(credential, "implement", 100)!;
  const payload = new TextEncoder().encode('{"head":"abc"}');
  const requestHash = createHash("sha256").update(payload).digest("hex");
  return {
    dir,
    control,
    lease,
    payload,
    requestHash,
    advance: (n: number) => {
      now += n;
    },
  };
}
const applied: RemoteOperationResult = {
  kind: "applied",
  remoteReference: "refs/heads/task-1",
  sourceSystem: "git-host",
  evidenceRef: "lookup:sha256:abc",
};
function adapter(
  dispatch: RemoteOperationAdapter["dispatch"],
  reconcile: RemoteOperationAdapter["reconcile"],
): RemoteOperationAdapter {
  return { idempotencyMode: "remote_key", dispatch, reconcile };
}

test("successful remote effect is persisted and duplicate execution reuses it", async (t) => {
  const f = fixture(t);
  let sends = 0;
  const remote = adapter(
    async (input) => {
      sends++;
      assert.equal(input.payload.byteLength, f.payload.byteLength);
      assert.equal(input.requestHash, f.requestHash);
      return applied;
    },
    async () => applied,
  );
  const runner = new ExternalOperationRunner(f.control, remote, "reconciler-a");
  const input = {
    lease: f.lease,
    identity,
    payload: f.payload,
    requestHash: f.requestHash,
  };
  const first = await runner.execute(input),
    second = await runner.execute(input);
  assert.equal(first.state, "succeeded");
  assert.equal(second.state, "succeeded");
  assert.equal(sends, 1);
});

test("ambiguous outcome blocks retries until authoritative reconciliation proves absence", async (t) => {
  const f = fixture(t);
  let sends = 0,
    lookups = 0;
  const remote = adapter(
    async () => {
      sends++;
      throw new Error("connection reset after request write");
    },
    async () => {
      lookups++;
      return lookups === 1
        ? {
            kind: "still_unknown",
            sourceSystem: "git-host",
            evidenceRef: "lookup:unknown",
          }
        : {
            kind: "authoritatively_absent",
            sourceSystem: "git-host",
            evidenceRef: "lookup:terminal-absence",
          };
    },
  );
  const runner = new ExternalOperationRunner(f.control, remote, "reconciler-a");
  const input = {
    lease: f.lease,
    identity,
    payload: f.payload,
    requestHash: f.requestHash,
  };
  assert.equal((await runner.execute(input)).state, "reconcile_required");
  assert.equal((await runner.execute(input)).state, "reconciled");
  assert.equal(sends, 1);
  assert.equal((await runner.execute(input)).state, "reconciled");
  assert.equal(sends, 1);
  const retryRemote = adapter(async () => {
    sends++;
    return applied;
  }, remote.reconcile);
  const retrier = new ExternalOperationRunner(
    f.control,
    retryRemote,
    "reconciler-a",
  );
  assert.equal((await retrier.execute(input)).state, "succeeded");
  assert.equal(sends, 2);
});

test("concurrent calls cannot dispatch the same logical effect twice", async (t) => {
  const f = fixture(t);
  let sends = 0;
  let complete!: (value: RemoteOperationResult) => void;
  const delayed = new Promise<RemoteOperationResult>((resolve) => {
    complete = resolve;
  });
  const remote = adapter(
    async () => {
      sends++;
      return delayed;
    },
    async () => ({
      kind: "still_unknown",
      sourceSystem: "git-host",
      evidenceRef: "lookup:unknown",
    }),
  );
  const runner = new ExternalOperationRunner(f.control, remote, "reconciler-a");
  const input = {
    lease: f.lease,
    identity,
    payload: f.payload,
    requestHash: f.requestHash,
  };
  const first = runner.execute(input);
  await new Promise((resolve) => setImmediate(resolve));
  const second = await runner.execute(input);
  assert.equal(second.state, "reconciled");
  assert.equal(sends, 1);
  complete(applied);
  assert.equal((await first).state, "succeeded");
});

test("request hash mismatch is rejected before network access", async (t) => {
  const f = fixture(t);
  let calls = 0;
  const remote = adapter(
    async () => {
      calls++;
      return applied;
    },
    async () => {
      calls++;
      return applied;
    },
  );
  const runner = new ExternalOperationRunner(f.control, remote, "reconciler-a");
  await assert.rejects(
    runner.execute({
      lease: f.lease,
      identity,
      payload: f.payload,
      requestHash: "f".repeat(64),
    }),
    /payload hash mismatch/,
  );
  assert.equal(calls, 0);
});

test("stale lease after ambiguous network outcome leaves durable intent unresolved", async (t) => {
  const f = fixture(t);
  const remote = adapter(
    async () => {
      f.advance(101);
      throw new Error("network ambiguous");
    },
    async () => ({
      kind: "still_unknown",
      sourceSystem: "git-host",
      evidenceRef: "lookup:unknown",
    }),
  );
  const runner = new ExternalOperationRunner(f.control, remote, "reconciler-a");
  const result = await runner.execute({
    lease: f.lease,
    identity,
    payload: f.payload,
    requestHash: f.requestHash,
  });
  assert.equal(result.state, "reconcile_required");
  assert.equal(
    f.control.externalOperation(f.lease.taskId, identity)?.state,
    "in_flight",
  );
});

test("a different unresolved operation on the same target is reconciled under its own identity", async (t) => {
  const f = fixture(t);
  const older = { ...identity, logicalActionId: "older-publish" };
  f.control.prepareExternalOperation(f.lease, older, "b".repeat(64));
  f.control.markExternalOperationInFlight(f.lease, older);
  const seen: string[] = [];
  let sends = 0;
  const remote = adapter(
    async () => { sends++; return applied; },
    async (input) => { seen.push(input.identity.logicalActionId); return applied; },
  );
  const runner = new ExternalOperationRunner(f.control, remote, "reconciler-a");
  const input = { lease: f.lease, identity, payload: f.payload, requestHash: f.requestHash };
  assert.equal((await runner.execute(input)).state, "reconciled");
  assert.deepEqual(seen, ["older-publish"]);
  assert.equal(sends, 0);
  assert.equal(f.control.externalOperation("task-1", older)?.state, "succeeded");
  assert.equal((await runner.execute(input)).state, "succeeded");
  assert.equal(sends, 1);
});
