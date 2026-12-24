import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Lease } from "../src/control-plane.ts";
import { createPiProcessLauncher } from "../src/pi-process.ts";
import { BrokerJournal, PiWorkerBroker } from "../src/worker-broker.ts";
const lease: Lease = {
  taskId: "mock-process-task",
  workerId: "worker-a",
  stage: "implement",
  fence: 1,
  token: "opaque",
  until: Date.now() + 30_000,
};

test("attempt-isolated broker launches and settles a real mock Pi subprocess", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hc-mock-pi-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const journal = new BrokerJournal(join(dir, "broker.sqlite"));
  t.after(() => journal.close());
  const calls = { finished: 0, heartbeats: 0 };
  const control = {
    heartbeat: (current: Lease) => {
      calls.heartbeats++;
      return current;
    },
    finish: () => {
      calls.finished++;
    },
    cancel: () => undefined,
  };
  const fixture = fileURLToPath(
    new URL("./fixtures/mock-pi-rpc.ts", import.meta.url),
  );
  const launcher = createPiProcessLauncher({
    executable: process.execPath,
    executableArgs: [fixture],
    env: { PATH: process.env.PATH ?? "", HOME: dir, TMPDIR: dir },
  });
  let workspace = "";
  const broker = new PiWorkerBroker(
    control,
    journal,
    join(dir, "attempts"),
    async (input) => {
      workspace = input.cwd;
      return launcher(input);
    },
    async () => ({
      trusted: true,
      outcome: { kind: "success", evidenceRef: "verifier:mock-process" },
    }),
    5000,
    1000,
  );
  const result = await broker.run(lease, 1, "synthetic prompt, no inference");
  assert.equal(result.trusted, true);
  assert.equal(calls.finished, 1);
  assert.match(workspace, /attempt-1-fence-1/);
  assert.equal(journal.list()[0]?.state, "terminated");
});

test("launcher passes only explicitly supplied environment and uses no shell", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hc-mock-env-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const journal = new BrokerJournal(join(dir, "broker.sqlite"));
  t.after(() => journal.close());
  const fixture = fileURLToPath(
    new URL("./fixtures/mock-pi-rpc.ts", import.meta.url),
  );
  const launcher = createPiProcessLauncher({
    executable: process.execPath,
    executableArgs: [fixture],
    env: { PATH: process.env.PATH ?? "", HOME: dir },
  });
  const processHandle = await launcher({
    cwd: dir,
    sessionDir: join(dir, "session"),
    lease,
  });
  const response = await processHandle.client.command("get_state");
  assert.equal(response.success, true);
  await processHandle.client.close(1000);
  const exit = await processHandle.waitForExit();
  assert.equal(exit.code, 0);
  assert.throws(
    () =>
      createPiProcessLauncher({ executable: "pi", env: { "BAD NAME": "x" } }),
    /invalid explicit Pi environment/,
  );
});
test("process-group shutdown waits for and terminates descendant processes", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hc-mock-pi-tree-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fixture = fileURLToPath(
    new URL("./fixtures/mock-pi-rpc.ts", import.meta.url),
  );
  const launcher = createPiProcessLauncher({
    executable: process.execPath,
    executableArgs: [fixture],
    env: { PATH: process.env.PATH ?? "", HOME: dir, MOCK_PI_CHILD: "1" },
  });
  const child = await launcher({
    cwd: dir,
    sessionDir: join(dir, "session"),
    lease,
  });
  await child.client.command("get_state");
  await child.client.close(1000);
  let terminated = false;
  void child.waitForExit().then(() => {
    terminated = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(
    terminated,
    false,
    "descendant process should keep the group alive",
  );
  child.terminate("SIGTERM");
  await child.waitForExit();
  assert.equal(terminated, true);
});
