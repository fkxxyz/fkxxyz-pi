import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import type { PtyBackendLoad } from "../extensions/code/terminal/backend/node-pty.ts";
import { TERMINAL_TOOL_NAMES } from "../extensions/code/terminal/tool-names.ts";
import { createFakeBackend, type FakePty } from "./fixtures/terminal/fake-pty.ts";

// The pi-facing layer: tool registration, session cwd, result text, overflow spill, shutdown, and the
// fallback when the PTY addon is unavailable. The PTY itself is faked; tests/terminal-pty.test.ts uses a real one.

type ToolResult = { content: Array<{ type: string; text: string }>; details: Record<string, any> };
type RegisteredTool = {
  name: string;
  description: string;
  promptGuidelines?: string[];
  executionMode?: string;
  annotations?: Record<string, boolean>;
  parameters: any;
  execute(id: string, params: any, signal: AbortSignal | undefined, onUpdate: undefined, ctx: { cwd: string }): Promise<ToolResult>;
};

const SESSION_CWD = "/session/cwd";

let createTerminalExtension: typeof import("../extensions/code/terminal/terminal.ts").createTerminalExtension;

beforeAll(async () => {
  // The host supplies typebox at runtime; the tests only need schemas that keep their shape.
  mock.module("typebox", () => ({
    Type: {
      Object: (properties: unknown, options?: object) => ({ type: "object", properties, ...options }),
      String: (options?: object) => ({ type: "string", ...options }),
      Number: (options?: object) => ({ type: "number", ...options }),
      Array: (items: unknown, options?: object) => ({ type: "array", items, ...options }),
      Optional: (schema: object) => ({ ...schema, optional: true }),
    },
  }));
  ({ createTerminalExtension } = await import("../extensions/code/terminal/terminal.ts"));
});

let spillRoot: string;
let ptys: FakePty[];
let tools: Map<string, RegisteredTool>;
let handlers: Map<string, (event: any, ctx: any) => Promise<void>>;

async function load(overrides: { loadBackend?: () => Promise<PtyBackendLoad>; spillRoot?: string } = {}) {
  const fake = createFakeBackend();
  ptys = fake.ptys;
  tools = new Map();
  handlers = new Map();
  const extension = createTerminalExtension({
    loadBackend: async () => ({ ok: true, backend: fake.backend }),
    spillRoot,
    ...overrides,
  });
  await extension({
    registerTool: (definition: RegisteredTool) => tools.set(definition.name, definition),
    on: (event: string, handler: (event: any, ctx: any) => Promise<void>) => handlers.set(event, handler),
  } as never);
}

beforeEach(async () => {
  spillRoot = await mkdtemp(join(tmpdir(), "pi-terminal-test-"));
});

afterEach(async () => {
  for (const pty of ptys ?? []) pty.exit(0);
  await rm(spillRoot, { recursive: true, force: true });
});

function call(name: string, params: Record<string, unknown>, emit?: string): Promise<ToolResult> {
  // The tool spawns or writes synchronously and subscribes to the output before its first await,
  // so output emitted right after the call is seen by the wait.
  const pending = tools.get(name)!.execute("call", { timeout: 5, ...params }, undefined, undefined, { cwd: SESSION_CWD });
  if (emit !== undefined) ptys.at(-1)!.emit(emit);
  return pending;
}

async function start(banner = "(gdb) ") {
  const result = await call("terminal_start", { command: "gdb" }, banner);
  return { result, id: result.details.terminal_id as string };
}

describe("registration", () => {
  test("registers the four terminal tools, each running one at a time", async () => {
    await load();
    assert.deepEqual([...tools.keys()], ["terminal_start", "terminal_send", "terminal_close", "terminal_list"]);
    assert.deepEqual([...tools.keys()], [...TERMINAL_TOOL_NAMES], "the list the tool policy blocks is the list that is registered");
    for (const tool of tools.values()) assert.equal(tool.executionMode, "sequential", tool.name);
  });

  test("declares hints a permission extension can act on", async () => {
    await load();
    assert.equal(tools.get("terminal_start")!.annotations!.destructiveHint, true);
    assert.equal(tools.get("terminal_start")!.annotations!.openWorldHint, true);
    assert.equal(tools.get("terminal_list")!.annotations!.readOnlyHint, true);
  });

  test("steers the caller toward bash for commands that finish on their own", async () => {
    await load();
    const start = tools.get("terminal_start")!;
    assert.match(start.description, /Do not use it for a command that finishes on its own; use bash/);
    assert.match(start.promptGuidelines!.join("\n"), /Use bash for any command that finishes on its own/);
    assert.match(start.description, /30 minutes/);
  });

  test("does not expose parameters the design removed", async () => {
    await load();
    const names = (tool: string) => Object.keys(tools.get(tool)!.parameters.properties);
    assert.deepEqual(names("terminal_start"), ["command", "prompt", "timeout"]);
    assert.deepEqual(names("terminal_send"), ["terminal_id", "input", "keys", "prompt", "timeout"]);
    assert.deepEqual(names("terminal_close"), ["terminal_id"]);
    assert.deepEqual(names("terminal_list"), []);
  });
});

describe("session cwd", () => {
  test("a terminal starts in the cwd of the calling session, not the process cwd", async () => {
    await load();
    assert.notEqual(process.cwd(), SESSION_CWD);
    await start();
    assert.equal(ptys[0].options.cwd, SESSION_CWD);
  });
});

describe("results", () => {
  test("every result carries the terminal id and status in its text, because the model sees only content", async () => {
    await load();
    const { result, id } = await start("GNU gdb\n(gdb) ");
    assert.match(id, /^t_[a-z0-9]{6}$/);
    assert.equal(result.content[0].text, `GNU gdb\n(gdb) \n\n[terminal ${id}: ready]`);
    assert.equal(result.details.status, "ready");
    assert.equal(result.details.truncated, false);
    assert.match(result.details.idle_deadline, /^\d{4}-\d\d-\d\dT/);

    const sent = await call("terminal_send", { terminal_id: id, input: "print 1" }, "print 1\r\n$1 = 1\r\n(gdb) ");
    assert.equal(sent.content[0].text, `print 1\n$1 = 1\n(gdb) \n\n[terminal ${id}: ready]`);
  });

  test("a timeout tells the caller how to continue", async () => {
    await load();
    const { id } = await start();
    const slow = await call("terminal_send", { terminal_id: id, input: "run", timeout: 0.05 });
    assert.equal(slow.details.status, "timeout");
    assert.match(slow.content[0].text, new RegExp(`\\[terminal ${id}: timeout, no prompt yet; call terminal_send with no input to keep reading\\]$`));
  });

  test("late output is marked as carried over", async () => {
    await load();
    const { id } = await start();
    await call("terminal_send", { terminal_id: id, input: "run", timeout: 0.05 });
    ptys[0].emit("done\n(gdb) ");
    const next = await call("terminal_send", { terminal_id: id });
    assert.equal(next.details.carried_over, true);
    assert.match(next.content[0].text, /includes output that arrived after the previous call returned/);
  });

  test("an exited program reports how it ended", async () => {
    await load();
    const { id } = await start();
    const sending = call("terminal_send", { terminal_id: id, input: "quit" });
    ptys[0].emit("bye\n");
    ptys[0].exit(3);
    const result = await sending;
    assert.equal(result.details.status, "exited");
    assert.equal(result.details.exit_code, 3);
    assert.match(result.content[0].text, new RegExp(`\\[terminal ${id}: exited \\(code 3\\)\\]$`));
  });

  test("close returns the remaining output and says it ended by close", async () => {
    await load();
    const { id } = await start();
    ptys[0].emit("last words\n");
    const closed = await call("terminal_close", { terminal_id: id });
    assert.equal(closed.details.end_reason, "closed");
    assert.equal(closed.details.carried_over, undefined);
    assert.match(closed.content[0].text, new RegExp(`^last words\\n\\n\\[terminal ${id}: exited \\(closed with terminal_close\\)\\]$`));
    assert.deepEqual(ptys[0].kills, ["SIGHUP"]);
  });

  test("list shows the terminals of the session, and an empty list says so", async () => {
    await load();
    assert.equal((await call("terminal_list", {})).content[0].text, "(no terminals)");
    const { id } = await start();
    const listed = await call("terminal_list", {});
    assert.equal(listed.details.terminals.length, 1);
    assert.equal(listed.details.terminals[0].terminal_id, id);
    assert.match(listed.content[0].text, new RegExp(id));
  });

  test("errors keep their documented code in the message", async () => {
    await load();
    await assert.rejects(call("terminal_send", { terminal_id: "t_nope00" }), /terminal_not_found.*reloads or pi restarts/);
    const { id } = await start();
    await assert.rejects(call("terminal_send", { terminal_id: id, input: "x".repeat(4_001) }), /invalid_argument/);
    assert.deepEqual(ptys[0].writes, []);
  });
});

describe("long output", () => {
  const lines = Array.from({ length: 2_500 }, (_, index) => `line ${index}`).join("\n");

  test("keeps the tail and saves the full text to a private file whose path is in the result", async () => {
    await load();
    const { id } = await start("$ ");
    const sent = await call("terminal_send", { terminal_id: id, input: "go" }, `go\n${lines}\n$ `);
    const text = sent.content[0].text;

    assert.equal(sent.details.truncated, true);
    assert.match(text, /line 2499\n\$ \n\n\[Output truncated: showing the last 2000 of 2502 lines/);
    assert.ok(!text.includes("line 100\n"));
    const path = sent.details.full_output_path as string;
    assert.ok(path.startsWith(spillRoot), "the spill file lives under the configured root");
    assert.match(text, new RegExp(`Full output: ${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\]`));
    assert.match(await readFile(path, "utf8"), /^go\nline 0\n/);
    assert.match(text, new RegExp(`\\[terminal ${id}: ready\\]$`));
  });

  test("still returns the tail when the file cannot be written", async () => {
    await load({ spillRoot: join(spillRoot, "does", "not", "exist") });
    const { id } = await start("$ ");
    const sent = await call("terminal_send", { terminal_id: id, input: "go" }, `go\n${lines}\n$ `);
    assert.equal(sent.details.truncated, true);
    assert.equal(sent.details.full_output_path, undefined);
    assert.match(sent.content[0].text, /earlier output was discarded\]/);
  });
});

describe("session shutdown", () => {
  for (const reason of ["quit", "reload", "new", "resume", "fork"]) {
    test(`hangs up running terminals when the session ends by ${reason}`, async () => {
      await load();
      await start();
      await handlers.get("session_shutdown")!({ type: "session_shutdown", reason }, {});
      assert.deepEqual(ptys[0].kills, ["SIGHUP"]);
      const listed = await call("terminal_list", {});
      assert.equal(listed.details.terminals.length, 0);
    });
  }

  test("is idempotent and leaves the tools usable for a session that continues in place", async () => {
    await load();
    await handlers.get("session_shutdown")!({ type: "session_shutdown", reason: "new" }, {});
    await handlers.get("session_shutdown")!({ type: "session_shutdown", reason: "new" }, {});
    const { id } = await start();
    assert.match(id, /^t_/);
    assert.equal(ptys.length, 1);
  });
});

describe("PTY addon unavailable", () => {
  const unavailable = async (): Promise<PtyBackendLoad> => ({ ok: false, reason: "the addon is missing" });

  test("registers no tools and warns through the UI", async () => {
    await load({ loadBackend: unavailable });
    assert.equal(tools.size, 0);
    const notify = mock(() => {});
    await handlers.get("session_start")!({ type: "session_start" }, { hasUI: true, ui: { notify } });
    expect(notify).toHaveBeenCalledWith("Terminal tools are disabled: the addon is missing.", "warning");
    assert.equal(handlers.has("session_shutdown"), false);
  });

  test("warns once even when both session_start and the first agent run report it", async () => {
    await load({ loadBackend: unavailable });
    const notify = mock(() => {});
    const ctx = { hasUI: true, ui: { notify } };
    await handlers.get("before_agent_start")!({ type: "before_agent_start" }, ctx);
    await handlers.get("session_start")!({ type: "session_start" }, ctx);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  test("warns on the console when there is no UI", async () => {
    await load({ loadBackend: unavailable });
    const warn = mock(() => {});
    const original = console.warn;
    console.warn = warn;
    try {
      await handlers.get("session_start")!({ type: "session_start" }, { hasUI: false });
    } finally {
      console.warn = original;
    }
    expect(warn).toHaveBeenCalledWith("Terminal tools are disabled: the addon is missing.");
  });
});

describe("real backend loader", () => {
  test("reports Bun as unsupported instead of loading an addon that silently fails", async () => {
    const { loadNodePtyBackend } = await import("../extensions/code/terminal/backend/node-pty.ts");
    const result = await loadNodePtyBackend();
    assert.equal(typeof process.versions.bun, "string", "this suite runs under Bun");
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.reason, /Node\.js.*Bun/);
  });
});
