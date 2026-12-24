import { spawn } from "node:child_process";
let buffered = "";
if (process.env.MOCK_PI_CHILD === "1") {
  spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
}
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffered += chunk;
  for (;;) {
    const end = buffered.indexOf("\n");
    if (end < 0) break;
    const line = buffered.slice(0, end);
    buffered = buffered.slice(end + 1);
    if (!line) continue;
    const command = JSON.parse(line) as { id?: string; type?: string };
    process.stdout.write(
      JSON.stringify({
        id: command.id,
        type: "response",
        command: command.type,
        success: true,
        data:
          command.type === "prompt" ? { disposition: "started" } : undefined,
      }) + "\n",
    );
    if (command.type === "prompt") {
      process.stdout.write(JSON.stringify({ type: "agent_end" }) + "\n");
      process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\n");
    }
    if (command.type === "abort")
      process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\n");
  }
});
process.stdin.on("end", () => process.exit(0));
