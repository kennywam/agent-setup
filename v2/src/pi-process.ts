import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { PiRpcClient, type PiRpcEvent } from "./pi-rpc.ts";
import type { ConfinedCommand } from "./sandbox.ts";
import type { ProcessLauncher } from "./worker-broker.ts";

export type PiProcessLaunchConfig = {
  executable: string;
  executableArgs?: string[];
  /** Exact child environment. Ambient variables are never inherited implicitly. */
  env: NodeJS.ProcessEnv;
  /** Confines the command. Without it the child runs with the broker's own OS access. */
  sandbox?: (command: SandboxedCommand) => Promise<ConfinedCommand>;
  /** Receives every record Pi emits. One-way: it cannot write to Pi, and its failures are ignored. */
  onEvent?: PiRpcEvent;
};
export type SandboxedCommand = { executable: string; args: string[]; cwd: string; writable: string[] };

/** Starts Pi in RPC mode without a shell, in the broker-assigned attempt workspace. */
export function createPiProcessLauncher(
  config: PiProcessLaunchConfig,
): ProcessLauncher {
  if (!config.executable || config.executable.includes("\0"))
    throw new Error("invalid Pi executable");
  const args = [...(config.executableArgs ?? [])];
  if (args.some((arg) => typeof arg !== "string" || arg.includes("\0")))
    throw new Error("invalid Pi executable arguments");
  const env = { ...config.env };
  for (const [name, value] of Object.entries(env)) {
    if (
      !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name) ||
      typeof value !== "string" ||
      value.includes("\0")
    )
      throw new Error("invalid explicit Pi environment");
  }
  return async ({ cwd, sessionDir }) => {
    if (process.platform === "win32")
      throw new Error("Windows process-tree supervision is not implemented");
    const command = {
      executable: config.executable,
      args: [...args, "--mode", "rpc", "--session-dir", sessionDir],
      cwd,
      writable: [cwd, sessionDir],
    };
    const confined: SandboxedCommand & Partial<ConfinedCommand> = config.sandbox
      ? await config.sandbox(command)
      : command;
    const child = spawn(
      confined.executable,
      confined.args,
      {
        cwd,
        env: { ...env, ...confined.env },
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
        detached: true,
      },
    ) as ChildProcessWithoutNullStreams;
    try {
      await once(child, "spawn");
    } catch (error) {
      await confined.dispose?.();
      throw error;
    }
    if (!child.pid)
      throw new Error("Pi process did not expose a process identity");
    const supervision = confined.supervise?.(child.pid);
    const leaderExit = new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolve) =>
      child.once("close", (code, signal) =>
        resolve({ code, signal: signal as NodeJS.Signals | null }),
      ),
    );
    const exitPromise = leaderExit.then(async (result) => {
      await supervision?.stop();
      await waitForProcessGroupExit(child.pid!);
      await confined.dispose?.();
      return result;
    });
    return {
      client: new PiRpcClient(child, config.onEvent),
      pid: child.pid,
      waitForExit: () => exitPromise,
      stopReason: () => supervision?.reason() ?? null,
      terminate: (signal) => {
        try {
          process.kill(-child.pid!, signal);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      },
    };
  };
}

async function waitForProcessGroupExit(processGroupId: number) {
  for (;;) {
    try {
      process.kill(-processGroupId, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
