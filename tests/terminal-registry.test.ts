import assert from "node:assert/strict";
import { test } from "bun:test";
import type { WaitClock } from "../extensions/code/terminal/core/prompt-wait.ts";
import { TerminalRegistry, type TerminalRegistryOptions } from "../extensions/code/terminal/core/registry.ts";
import { TerminalError } from "../extensions/code/terminal/core/session.ts";
import { createFakeBackend, type FakePty } from "./fixtures/terminal/fake-pty.ts";

// One terminal runtime per pi session: start, send, close, limits, idle expiry, and shutdown.

class TestClock implements WaitClock {
  time = 1_000_000;
  now() {
    return this.time;
  }
  setTimeout(callback: () => void, ms: number) {
    return setTimeout(callback, ms);
  }
  clearTimeout(handle: unknown) {
    clearTimeout(handle as NodeJS.Timeout);
  }
}

function setup(overrides: Partial<TerminalRegistryOptions> = {}) {
  const { backend, ptys } = createFakeBackend();
  const clock = new TestClock();
  const registry = new TerminalRegistry({
    backend,
    env: { PATH: "/usr/bin", KEEP: "yes" },
    clock,
    stopGraceMs: 30,
    ...overrides,
  });
  return { registry, ptys, clock };
}

const READY = { quietMs: 0, timeoutSeconds: 1 };

async function startTerminal(registry: TerminalRegistry, ptys: FakePty[], command = "gdb", banner = "banner\n(gdb) ") {
  const starting = registry.start("/work", { command, ...READY });
  ptys.at(-1)!.emit(banner);
  return starting;
}

async function errorOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.catch((caught) => caught);
}

function liveRegistries(): Set<TerminalRegistry> {
  return (globalThis as unknown as Record<symbol, Set<TerminalRegistry>>)[Symbol.for("pi.terminal.liveRegistries")];
}

test("start spawns bash -c in the given cwd with the terminal environment and returns the first prompt", async () => {
  const { registry, ptys } = setup();
  const { terminal, result } = await startTerminal(registry, ptys);

  assert.match(terminal.id, /^t_[a-z0-9]{6}$/);
  assert.deepEqual(result, { text: "banner\n(gdb) ", status: "ready", carriedOver: false });
  const { options } = ptys[0];
  assert.equal(options.file, "/bin/bash");
  assert.deepEqual(options.args, ["-c", "gdb"]);
  assert.equal(options.cwd, "/work");
  assert.equal(options.cols, 200);
  assert.equal(options.rows, 10_000);
  assert.equal(options.env.TERM, "dumb");
  assert.equal(options.env.PAGER, "cat");
  assert.equal(options.env.KEEP, "yes", "the configured environment is inherited");
  await registry.close(terminal.id);
});

test("send writes input with Enter and keys as one write, excludes the echo, and consumes output", async () => {
  const { registry, ptys } = setup();
  const { terminal } = await startTerminal(registry, ptys);

  const sending = registry.send(terminal.id, { input: "print 1", keys: ["C-c", "y"], ...READY });
  assert.deepEqual(ptys[0].writes, ["print 1\r\x03y"]);
  ptys[0].emit("print 1\r\n$1 = 1\r\n(gdb) ");
  const { result } = await sending;
  assert.deepEqual(result, { text: "print 1\n$1 = 1\n(gdb) ", status: "ready", carriedOver: false });

  const again = await registry.send(terminal.id, { timeoutSeconds: 0 });
  assert.equal(again.result.text, "");
  await registry.close(terminal.id);
});

test("input absent writes nothing; empty input presses Enter; keys alone send no Enter", async () => {
  const { registry, ptys } = setup();
  const { terminal } = await startTerminal(registry, ptys);

  await registry.send(terminal.id, { timeoutSeconds: 0 });
  assert.deepEqual(ptys[0].writes, []);
  const enter = registry.send(terminal.id, { input: "", ...READY });
  ptys[0].emit("\n(gdb) ");
  await enter;
  const keys = registry.send(terminal.id, { keys: ["Tab"], ...READY });
  ptys[0].emit("complete\n(gdb) ");
  await keys;
  assert.deepEqual(ptys[0].writes, ["\r", "\t"]);
  await registry.close(terminal.id);
});

test("late output after a timeout is delivered by the next call as carried_over", async () => {
  const { registry, ptys } = setup();
  const { terminal } = await startTerminal(registry, ptys);

  const slow = await registry.send(terminal.id, { input: "run", quietMs: 0, timeoutSeconds: 0.05 });
  assert.equal(slow.result.status, "timeout");
  ptys[0].emit("done\n(gdb) ");
  const next = await registry.send(terminal.id, READY);
  assert.deepEqual(next.result, { text: "done\n(gdb) ", status: "ready", carriedOver: true });
  await registry.close(terminal.id);
});

test("a per-call prompt overrides the one given at start", async () => {
  const { registry, ptys } = setup();
  const starting = registry.start("/work", { command: "gdb", prompt: "\\(gdb\\) ", ...READY });
  ptys[0].emit("banner\n(gdb) ");
  const { terminal } = await starting;

  const sending = registry.send(terminal.id, { input: "x", prompt: "DONE> ", ...READY });
  ptys[0].emit("x\n(gdb) ");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(terminal.isBusy, true, "the start prompt no longer applies to this call");
  ptys[0].emit("DONE> ");
  assert.equal((await sending).result.status, "ready");
  await registry.close(terminal.id);
});

test("an empty prompt means none was given, so it cannot make a half-printed line look ready", async () => {
  const { registry, ptys } = setup();
  const starting = registry.start("/work", { command: "gdb", prompt: "", ...READY });
  ptys[0].emit("banner\n(gdb) ");
  const { terminal } = await starting;

  // With the always-matching empty expression this would be ready at once; the default rule needs an unfinished last line.
  const sending = registry.send(terminal.id, { input: "run", prompt: "", quietMs: 0, timeoutSeconds: 0.1 });
  ptys[0].emit("run\nstill working\n");
  assert.equal((await sending).result.status, "timeout");

  const next = registry.send(terminal.id, { prompt: "", ...READY });
  ptys[0].emit("done\n(gdb) ");
  assert.equal((await next).result.status, "ready");
  await registry.close(terminal.id);
});

test("invalid arguments are rejected before anything is written", async () => {
  const { registry, ptys } = setup();
  const { terminal } = await startTerminal(registry, ptys);
  const code = async (params: Parameters<TerminalRegistry["send"]>[1]) => {
    const error = await errorOf(registry.send(terminal.id, params));
    assert.ok(error instanceof TerminalError);
    return error.code;
  };

  assert.equal(await code({ input: "x".repeat(4_001) }), "invalid_argument");
  assert.equal(await code({ input: "é".repeat(2_001) }), "invalid_argument");
  assert.equal(await code({ input: "ok", keys: ["Enter", "NoSuchKey"] }), "invalid_argument");
  assert.equal(await code({ input: "ok", prompt: "(" }), "invalid_argument");
  assert.deepEqual(ptys[0].writes, []);

  const exactly = registry.send(terminal.id, { input: "x".repeat(4_000), ...READY });
  assert.equal(ptys[0].writes.length, 1);
  ptys[0].emit("\n(gdb) ");
  await exactly;
  await registry.close(terminal.id);
});

test("start validates the command and prompt before spawning", async () => {
  const { registry, ptys } = setup();
  for (const params of [{ command: "x", prompt: "(" }, { command: "" }, { command: "  \n" }]) {
    const error = await errorOf(registry.start("/work", params));
    assert.ok(error instanceof TerminalError && error.code === "invalid_argument", JSON.stringify(params));
  }
  assert.equal(ptys.length, 0);
});

test("a second send while one is waiting fails with terminal_busy and writes nothing", async () => {
  const { registry, ptys } = setup();
  const { terminal } = await startTerminal(registry, ptys);

  const first = registry.send(terminal.id, { input: "long", quietMs: 0, timeoutSeconds: 1 });
  const second = await errorOf(registry.send(terminal.id, { input: "other" }));
  assert.ok(second instanceof TerminalError && second.code === "terminal_busy");
  assert.deepEqual(ptys[0].writes, ["long\r"]);

  ptys[0].emit("long\n(gdb) ");
  await first;
  await registry.send(terminal.id, { timeoutSeconds: 0 });
  await registry.close(terminal.id);
});

test("a terminal that exits stays readable, rejects input, and reports its exit", async () => {
  const { registry, ptys } = setup();
  const { terminal } = await startTerminal(registry, ptys);

  const waiting = registry.send(terminal.id, { input: "quit", ...READY });
  ptys[0].emit("quit\nbye\n");
  ptys[0].exit(3);
  const { result } = await waiting;
  assert.equal(result.status, "exited");
  assert.equal(result.text, "quit\nbye\n");
  assert.equal(terminal.exitCode, 3);
  assert.equal(terminal.endReason, "process_exit");

  const input = await errorOf(registry.send(terminal.id, { input: "more" }));
  assert.ok(input instanceof TerminalError && input.code === "terminal_exited");
  const keys = await errorOf(registry.send(terminal.id, { keys: ["C-c"] }));
  assert.ok(keys instanceof TerminalError && keys.code === "terminal_exited");
  assert.deepEqual(ptys[0].writes, ["quit\r"]);

  const read = await registry.send(terminal.id, { timeoutSeconds: 0 });
  assert.equal(read.result.status, "exited");
  const [info] = registry.list();
  assert.equal(info.status, "exited");
  assert.equal(info.exit_code, 3);
  assert.equal(info.end_reason, "process_exit");
  assert.equal(info.idle_deadline, null);
});

test("a terminal killed by a signal reports the signal instead of an exit code", async () => {
  const { registry, ptys } = setup();
  const { terminal } = await startTerminal(registry, ptys);
  ptys[0].exit(0, "SIGSEGV");
  assert.equal(terminal.exitSignal, "SIGSEGV");
  assert.equal(registry.list()[0].exit_code, null);
  await registry.close(terminal.id);
});

test("an unknown terminal id fails with terminal_not_found and a reload hint", async () => {
  const { registry } = setup();
  for (const action of [registry.send("t_nope00", { timeoutSeconds: 0 }), registry.close("t_nope00")]) {
    const error = await errorOf(action);
    assert.ok(error instanceof TerminalError && error.code === "terminal_not_found");
    assert.match(error.message, /reloads or pi restarts/);
  }
});

test("registries are independent: a terminal belongs to the registry that started it", async () => {
  const first = setup();
  const second = setup();
  const { terminal } = await startTerminal(first.registry, first.ptys);

  const error = await errorOf(second.registry.send(terminal.id, { timeoutSeconds: 0 }));
  assert.ok(error instanceof TerminalError && error.code === "terminal_not_found");
  assert.equal(second.registry.list().length, 0);
  await first.registry.close(terminal.id);
});

test("an idle terminal is hung up, stays readable as an exited record, and is never idle while waiting", async () => {
  const { registry, ptys, clock } = setup();
  const { terminal } = await startTerminal(registry, ptys);
  ptys[0].emit("noise\n");
  assert.equal(terminal.idleDeadline, terminal.lastActivityAt + 1_800_000);

  clock.time += 1_799_000;
  registry.sweep();
  assert.deepEqual(ptys[0].kills, [], "output is not activity but the deadline has not passed yet");

  clock.time += 1_000;
  registry.sweep();
  await terminal.exitedPromise;
  assert.deepEqual(ptys[0].kills, ["SIGHUP"]);
  assert.equal(terminal.endReason, "idle_timeout");

  const read = await registry.send(terminal.id, { timeoutSeconds: 0 });
  assert.equal(read.result.status, "exited");
  assert.equal(read.result.text, "noise\n");
  assert.equal(registry.list().length, 1, "the exited record stays until it is closed or evicted");
  await registry.close(terminal.id);
});

test("a terminal with a wait in progress is never idle, and sends restart the idle clock", async () => {
  const { registry, ptys, clock } = setup();
  const { terminal } = await startTerminal(registry, ptys);

  clock.time += 1_000_000;
  const waiting = registry.send(terminal.id, { input: "run", quietMs: 0, timeoutSeconds: 5 });
  clock.time += 2_000_000;
  registry.sweep();
  assert.deepEqual(ptys[0].kills, []);

  ptys[0].emit("run\n(gdb) ");
  await waiting;
  assert.equal(terminal.lastActivityAt, clock.time);
  registry.sweep();
  assert.deepEqual(ptys[0].kills, []);
  await registry.close(terminal.id);
});

test("the count limit evicts the oldest exited record or fails with terminal_limit", async () => {
  const { registry, ptys, clock } = setup({ maxCount: 2 });
  const first = (await startTerminal(registry, ptys)).terminal;
  const second = (await startTerminal(registry, ptys)).terminal;

  const full = await errorOf(registry.start("/work", { command: "third", ...READY }));
  assert.ok(full instanceof TerminalError && full.code === "terminal_limit");
  assert.equal(ptys.length, 2);

  ptys[1].exit(0);
  clock.time += 10;
  ptys[0].exit(0);
  const { terminal } = await startTerminal(registry, ptys, "third");
  assert.deepEqual(
    registry.list().map((item) => item.terminal_id).sort(),
    [first.id, terminal.id].sort(),
    "the oldest exited record (the second terminal) was evicted",
  );
  assert.ok(!registry.list().some((item) => item.terminal_id === second.id));
});

test("close hangs up the process, returns the remaining output, removes the record, and ends a waiting send", async () => {
  const { registry, ptys } = setup();
  const { terminal } = await startTerminal(registry, ptys);

  const waiting = registry.send(terminal.id, { input: "run", quietMs: 0, timeoutSeconds: 5 });
  ptys[0].emit("run\nlast words\n");
  const closed = await registry.close(terminal.id);
  assert.deepEqual(ptys[0].kills, ["SIGHUP"]);
  assert.equal(closed.status, "exited");
  assert.equal(terminal.endReason, "closed");
  const sent = await waiting;
  assert.equal(sent.result.status, "exited");
  assert.equal(closed.text + sent.result.text, "run\nlast words\n", "the output goes to exactly one of the two callers");
  assert.equal(registry.list().length, 0);
  const gone = await errorOf(registry.close(terminal.id));
  assert.ok(gone instanceof TerminalError && gone.code === "terminal_not_found");
});

test("close of an exited terminal returns its unread output without signalling", async () => {
  const { registry, ptys } = setup();
  const { terminal } = await startTerminal(registry, ptys);
  ptys[0].emit("tail\n");
  ptys[0].exit(0);
  const closed = await registry.close(terminal.id);
  assert.equal(closed.text, "tail\n");
  assert.deepEqual(ptys[0].kills, []);
  assert.equal(terminal.endReason, "process_exit");
});

test("close escalates to SIGKILL when the program ignores the hang-up", async () => {
  const { registry, ptys } = setup();
  const { terminal } = await startTerminal(registry, ptys);
  ptys[0].exitOn = ["SIGKILL"];

  const closed = await registry.close(terminal.id);
  assert.deepEqual(ptys[0].kills, ["SIGHUP", "SIGKILL"]);
  assert.equal(closed.status, "exited");
  assert.equal(terminal.endReason, "closed");
});

test("an aborted start closes the terminal because the caller never learns its id", async () => {
  const { registry, ptys } = setup();
  const controller = new AbortController();
  const starting = registry.start("/work", { command: "gdb", quietMs: 0, timeoutSeconds: 5, signal: controller.signal });
  controller.abort();

  await assert.rejects(starting, /aborted/);
  assert.deepEqual(ptys[0].kills, ["SIGHUP"]);
  assert.equal(registry.list().length, 0);
});

test("an aborted send abandons the wait but leaves the terminal running and its output deliverable", async () => {
  const { registry, ptys } = setup();
  const { terminal } = await startTerminal(registry, ptys);
  const controller = new AbortController();

  const sending = registry.send(terminal.id, { input: "run", quietMs: 0, timeoutSeconds: 5, signal: controller.signal });
  ptys[0].emit("partial");
  controller.abort();
  await assert.rejects(sending, /aborted/);
  assert.deepEqual(ptys[0].kills, []);

  ptys[0].emit(" more\n(gdb) ");
  const next = await registry.send(terminal.id, READY);
  assert.equal(next.result.text, "partial more\n(gdb) ");
  assert.equal(next.result.carriedOver, true);
  await registry.close(terminal.id);
});

test("a trailing line break in the input does not hide the echo from the prompt rule", async () => {
  const { registry, ptys } = setup();
  const { terminal } = await startTerminal(registry, ptys, "python3 -q", ">>> ");

  let done = false;
  const sending = registry.send(terminal.id, { input: "x = 1\n", quietMs: 0, timeoutSeconds: 1 }).then((value) => {
    done = true;
    return value;
  });
  ptys[0].emit("x = 1");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(done, false, "the partial echo must not count as a prompt");
  ptys[0].emit("\r\n\r\n>>> ");
  assert.equal((await sending).result.status, "ready");
  await registry.close(terminal.id);
});

test("shutdown hangs up every running terminal, kills stragglers, forgets all records, and refuses new terminals", async () => {
  const { registry, ptys } = setup();
  await startTerminal(registry, ptys);
  await startTerminal(registry, ptys, "stubborn", "$ ");
  const exited = await startTerminal(registry, ptys, "done", "$ ");
  ptys[1].exitOn = ["SIGKILL"];
  ptys[2].exit(0);

  await registry.shutdown(30);
  assert.deepEqual(ptys[0].kills, ["SIGHUP"]);
  assert.deepEqual(ptys[1].kills, ["SIGHUP", "SIGKILL"]);
  assert.deepEqual(ptys[2].kills, [], "an exited terminal is not signalled");
  assert.equal(registry.list().length, 0);
  assert.ok(exited.terminal.exited);

  const refused = await errorOf(registry.start("/work", { command: "x", ...READY }));
  assert.match(String(refused), /shutting down/);
  assert.equal(ptys.length, 3);
  await registry.shutdown(30);
});

test("shutdown with nothing running returns immediately", async () => {
  const { registry } = setup();
  const started = Date.now();
  await registry.shutdown(5_000);
  assert.ok(Date.now() - started < 1_000);
});

test("killAll signals SIGKILL synchronously to running terminals only", async () => {
  const { registry, ptys } = setup();
  await startTerminal(registry, ptys);
  await startTerminal(registry, ptys, "other", "$ ");
  ptys[1].exit(0);

  registry.killAll();
  assert.deepEqual(ptys[0].kills, ["SIGKILL"]);
  assert.deepEqual(ptys[1].kills, []);
});

test("a registry is registered for the process-exit hook exactly while a terminal is running", async () => {
  const { registry, ptys } = setup();
  assert.equal(liveRegistries()?.has(registry) ?? false, false, "nothing runs before start");

  const { terminal } = await startTerminal(registry, ptys);
  assert.equal(liveRegistries().has(registry), true);
  await registry.close(terminal.id);
  assert.equal(liveRegistries().has(registry), false);

  const again = await startTerminal(registry, ptys);
  assert.equal(liveRegistries().has(registry), true);
  await registry.shutdown(30);
  assert.equal(liveRegistries().has(registry), false);
  assert.ok(again.terminal.exited);
});
