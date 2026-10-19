// Runs under plain Node (type stripping), because the PTY addon does not work under Bun.
// Drives the real registry and the real node-pty backend and prints one JSON document.
import { existsSync } from "node:fs";
import { loadNodePtyBackend } from "../../../extensions/code/terminal/backend/node-pty.ts";
import { TerminalRegistry } from "../../../extensions/code/terminal/core/registry.ts";

const loaded = await loadNodePtyBackend();
if (!loaded.ok) {
  console.log(JSON.stringify({ unavailable: loaded.reason }));
  process.exit(0);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function eventually(condition: () => boolean, ms = 3_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return condition();
}

const registry = new TerminalRegistry({ backend: loaded.backend });
const out: Record<string, unknown> = {};

// 1. A language REPL: default prompt rule, echo exclusion, exit.
{
  const { terminal, result } = await registry.start("/tmp", { command: "python3 -q" });
  const sum = await registry.send(terminal.id, { input: "print(1 + 2)" });
  const bye = await registry.send(terminal.id, { input: "exit()" });
  out.repl = { start: result.status, sum: sum.result.text, sumStatus: sum.result.status, bye: bye.result.status, code: terminal.exitCode };
  await registry.close(terminal.id);
}

// 2. A password-style question without echo, answered through terminal_send.
{
  const { terminal, result } = await registry.start("/tmp", { command: "read -s -p 'Password: ' p; echo; echo got:$p" });
  const answer = await registry.send(terminal.id, { input: "hunter2" });
  out.password = { prompt: result.text, status: result.status, answer: answer.result.text, answerStatus: answer.result.status };
  await registry.close(terminal.id);
}

// 3. A debugger with an explicit prompt.
if (existsSync("/usr/bin/gdb")) {
  const { terminal, result } = await registry.start("/tmp", { command: "gdb -q", prompt: "\\(gdb\\) " });
  await registry.send(terminal.id, { input: "set pagination off" });
  const sum = await registry.send(terminal.id, { input: "print 1+1" });
  const closed = await registry.close(terminal.id);
  out.gdb = { start: result.status, print: sum.result.text, closeStatus: closed.status, reason: terminal.endReason };
}

// 4. cwd and the terminal environment.
{
  const { terminal, result } = await registry.start("/usr", { command: "pwd; echo TERM=$TERM PAGER=$PAGER; bash" });
  out.env = { text: result.text, status: result.status };
  await registry.close(terminal.id);
}

// 5. Closing reaches the whole process group, not only bash.
{
  const { terminal, result } = await registry.start("/tmp", { command: "sleep 300 & echo child:$!; wait", timeoutSeconds: 0.5 });
  const child = Number(/child:(\d+)/.exec(result.text)?.[1]);
  const before = alive(child);
  await registry.close(terminal.id);
  out.group = { child: Number.isInteger(child), before, after: await eventually(() => !alive(child)) };
}

// 6. Shutdown removes every running terminal and its children.
{
  const a = await registry.start("/tmp", { command: "sleep 300 & echo child:$!; wait", timeoutSeconds: 0.5 });
  const b = await registry.start("/tmp", { command: "cat", timeoutSeconds: 0.3 });
  const children = [Number(/child:(\d+)/.exec(a.result.text)?.[1]), b.terminal.pid];
  const before = children.map(alive);
  await registry.shutdown();
  out.shutdown = { before, after: await Promise.all(children.map((pid) => eventually(() => !alive(pid)))) };
}

console.log(JSON.stringify(out));
process.exit(0);
