import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { describe, test } from "bun:test";

// Real PTY, real bash, real programs. The addon does not work under Bun, so the scenarios run in a Node child
// (tests/fixtures/terminal/real-pty-smoke.ts) and this file only asserts on what it reports.

const addon = resolve(import.meta.dir, "../extensions/code/terminal/node_modules/@lydell/node-pty");
const script = resolve(import.meta.dir, "fixtures/terminal/real-pty-smoke.ts");
const hasNode = Bun.which("node") !== null;
const runnable = existsSync(addon) && hasNode && process.platform !== "win32";

async function runSmoke(): Promise<Record<string, any>> {
  const child = Bun.spawn(["node", "--no-warnings", script], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  await child.exited;
  const last = stdout.trim().split("\n").at(-1) ?? "";
  try {
    return JSON.parse(last);
  } catch {
    throw new Error(`smoke script did not print JSON.\nstdout: ${stdout}\nstderr: ${stderr}`);
  }
}

describe.skipIf(!runnable)("real PTY under Node", () => {
  let report: Record<string, any>;

  test("the scenarios run", async () => {
    report = await runSmoke();
    assert.equal(report.unavailable, undefined, report.unavailable);
  }, 60_000);

  test("a REPL: first prompt, echo excluded, result, clean exit", () => {
    assert.equal(report.repl.start, "ready");
    assert.equal(report.repl.sumStatus, "ready");
    assert.equal(report.repl.sum, "print(1 + 2)\n3\n>>> ");
    assert.equal(report.repl.bye, "exited");
    assert.equal(report.repl.code, 0);
  });

  test("a no-echo password question is recognised as a prompt and the answer reaches the program", () => {
    assert.equal(report.password.prompt, "Password: ");
    assert.equal(report.password.status, "ready");
    assert.match(report.password.answer, /got:hunter2/);
    assert.equal(report.password.answerStatus, "exited");
  });

  test("gdb with an explicit prompt, pagination off, a result, and close", () => {
    if (!report.gdb) return; // gdb is not installed
    assert.equal(report.gdb.start, "ready");
    assert.match(report.gdb.print, /\$1 = 2\n\(gdb\) $/);
    assert.equal(report.gdb.closeStatus, "exited");
    assert.equal(report.gdb.reason, "closed");
  });

  test("the program runs in the given cwd with TERM=dumb and PAGER=cat", () => {
    assert.match(report.env.text, /^\/usr\nTERM=dumb PAGER=cat\n/);
  });

  test("closing a terminal ends its children as well", () => {
    assert.deepEqual(report.group, { child: true, before: true, after: true });
  });

  test("shutdown ends every running terminal and its children", () => {
    assert.deepEqual(report.shutdown, { before: [true, true], after: [true, true] });
  });
});
