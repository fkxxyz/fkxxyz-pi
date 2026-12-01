import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import keepalive, { PING_PROMPT } from "../extensions/cache/anthropic-cache-keepalive.ts";

const SECOND = 1000;

function setup(api = "anthropic-messages") {
  const handlers = new Map<string, (event: any, ctx: any) => any>();
  const commands = new Map<string, any>();
  const sent: string[] = [];
  const state = { thinking: "medium" };
  keepalive({
    on: (name: string, handler: any) => handlers.set(name, handler),
    registerCommand: (name: string, options: any) => commands.set(name, options),
    sendUserMessage: (text: string) => sent.push(text),
    getThinkingLevel: () => state.thinking,
  } as never);

  const notes: string[] = [];
  const ctx = {
    model: { api, provider: "fk", id: "claude-a" },
    idle: true,
    isIdle() {
      return this.idle;
    },
    ui: { notify: (message: string) => notes.push(message) },
  };
  const emit = (name: string, event: any = {}) => handlers.get(name)!(event, ctx);
  const command = (args: string) => commands.get("keepalive").handler(args, ctx);
  const toolCall = (name: string, input: any, toolCallId?: string) => {
    const event = { toolName: name, toolCallId: toolCallId ?? "t1", input };
    return { event, result: emit("tool_call", event) };
  };
  const toolResult = (text: string, isError: boolean, toolCallId = "t1") =>
    emit("tool_result", { toolCallId, isError, content: [{ type: "text", text }] });

  // A real user run whose request is sent `streamSeconds` before the run settles.
  const userRun = (streamSeconds = 0) => {
    emit("input", { source: "interactive", text: "hi" });
    emit("before_agent_start", { messageType: "user", prompt: "hi" });
    emit("before_provider_request", { payload: {} });
    jest.advanceTimersByTime(streamSeconds * SECOND);
    emit("agent_settled", { aborted: false });
  };
  // The run that follows the ping message the extension sent.
  const pingRun = () => {
    emit("input", { source: "extension", text: PING_PROMPT });
    emit("before_agent_start", { messageType: "user", prompt: PING_PROMPT });
    emit("before_provider_request", { payload: {} });
    emit("agent_settled", { aborted: false });
  };
  return { ctx, state, notes, sent, emit, command, toolCall, toolResult, userRun, pingRun };
}

// The guard reads the real clock, and fake timers may land a millisecond off the requested advance.
function nearSeconds(value: number, expected: number) {
  expect(Math.abs(value - expected)).toBeLessThanOrEqual(1);
}

describe("Anthropic cache keepalive", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  test("is off until enabled", async () => {
    const { sent, userRun } = setup();
    userRun();
    jest.advanceTimersByTime(20 * 60 * SECOND);
    expect(sent).toEqual([]);
  });

  test("pings 290 s after the last request was sent, not after the run settled", async () => {
    const { sent, command, userRun } = setup();
    await command("on");
    userRun(200);

    jest.advanceTimersByTime(89 * SECOND);
    expect(sent).toEqual([]);
    jest.advanceTimersByTime(1 * SECOND);
    expect(sent).toEqual([PING_PROMPT]);
  });

  test("blocks tools during a ping run and resets on real input", async () => {
    const { sent, emit, command, userRun, notes } = setup();
    await command("on");
    userRun();
    jest.advanceTimersByTime(290 * SECOND);
    expect(sent).toEqual([PING_PROMPT]);

    emit("before_agent_start", { messageType: "user", prompt: PING_PROMPT });
    expect(emit("tool_call", {})).toMatchObject({ block: true });

    // The user types while the ping run is still active.
    emit("input", { source: "interactive", text: "real" });
    expect(emit("tool_call", {})).toBeUndefined();
    await command("");
    expect(notes.at(-1)).toBe("keepalive on: 0/12 pings");
  });

  test("keeps pinging in ping-only cycles and turns itself off after 12 pings", async () => {
    const { sent, notes, userRun, pingRun, command } = setup();
    await command("on");
    userRun();
    for (let index = 0; index < 12; index++) {
      jest.advanceTimersByTime(290 * SECOND);
      expect(sent).toHaveLength(index + 1);
      pingRun();
    }

    expect(notes.at(-1)).toContain("keepalive off");
    jest.advanceTimersByTime(60 * 60 * SECOND);
    expect(sent).toHaveLength(12);
  });

  test("works only with Anthropic Messages models", async () => {
    const other = setup("openai-responses");
    await other.command("on");
    expect(other.notes.at(-1)).toContain("Anthropic");
    other.userRun();
    jest.advanceTimersByTime(20 * 60 * SECOND);
    expect(other.sent).toEqual([]);

    const switched = setup();
    await switched.command("on");
    switched.userRun();
    switched.ctx.model.api = "openai-responses";
    jest.advanceTimersByTime(290 * SECOND);
    expect(switched.sent).toEqual([]);
    expect(switched.notes.at(-1)).toContain("keepalive off");
  });

  test("stops when a ping is aborted, when off, and on session shutdown", async () => {
    const aborted = setup();
    await aborted.command("on");
    aborted.userRun();
    jest.advanceTimersByTime(290 * SECOND);
    aborted.emit("before_agent_start", { messageType: "user", prompt: PING_PROMPT });
    aborted.emit("agent_settled", { aborted: true });
    jest.advanceTimersByTime(20 * 60 * SECOND);
    expect(aborted.sent).toHaveLength(1);

    const off = setup();
    await off.command("on");
    off.userRun();
    await off.command("off");
    jest.advanceTimersByTime(20 * 60 * SECOND);
    expect(off.sent).toEqual([]);

    const shutdown = setup();
    await shutdown.command("on");
    shutdown.userRun();
    shutdown.emit("session_shutdown");
    jest.advanceTimersByTime(20 * 60 * SECOND);
    expect(shutdown.sent).toEqual([]);
  });

  test("drops a ping that was dispatched before off", async () => {
    const { sent, emit, command, userRun, notes } = setup();
    await command("on");
    userRun();
    jest.advanceTimersByTime(290 * SECOND);
    expect(sent).toEqual([PING_PROMPT]);

    await command("off");
    expect(notes.at(-1)).toContain("keepalive off");
    expect(emit("input", { source: "extension", text: PING_PROMPT })).toEqual({ action: "handled" });
    expect(emit("input", { source: "interactive", text: "hi" })).toBeUndefined();
  });

  test("turns off at once when the model changes, and not for the same model", async () => {
    const { ctx, notes, sent, emit, command, userRun } = setup();
    await command("on");
    userRun();
    const previous = ctx.model;
    emit("model_select", { model: { ...previous }, previousModel: previous, source: "set" });
    expect(notes.at(-1)).toContain("keepalive on");
    ctx.model = { ...previous, id: "claude-b" };
    emit("model_select", { model: ctx.model, previousModel: previous, source: "set" });
    expect(notes.at(-1)).toContain("the model changed");
    jest.advanceTimersByTime(600 * SECOND);
    expect(sent).toEqual([]);
  });

  test("turns off at once when the thinking level changes", async () => {
    const { state, notes, sent, emit, command, userRun } = setup();
    await command("on");
    userRun();
    state.thinking = "high";
    emit("thinking_level_select", { level: "high", previousLevel: "medium" });
    expect(notes.at(-1)).toContain("the thinking level changed");
    jest.advanceTimersByTime(600 * SECOND);
    expect(sent).toEqual([]);
  });

  test("turns off at the next request when a virtual model resolves to another model", async () => {
    const { notes, sent, emit, command } = setup();
    await command("on");
    emit("before_provider_request", { payload: { model: "claude-a" } });
    emit("before_provider_request", { payload: { model: "claude-b" } });
    expect(notes.at(-1)).toContain("the model or thinking level changed");
    jest.advanceTimersByTime(600 * SECOND);
    expect(sent).toEqual([]);
  });

  test("compaction keeps it on and restarts the count at the next real request", async () => {
    const { notes, sent, emit, command, userRun } = setup();
    await command("on");
    userRun();
    jest.advanceTimersByTime(290 * SECOND);
    expect(sent).toEqual([PING_PROMPT]);
    emit("session_compact", {});
    jest.advanceTimersByTime(600 * SECOND);
    expect(sent).toEqual([PING_PROMPT]);
    expect(notes.some((note) => note.startsWith("keepalive off"))).toBe(false);
    userRun();
    jest.advanceTimersByTime(290 * SECOND);
    expect(sent).toEqual([PING_PROMPT, PING_PROMPT]);
  });

  test("turning on after a model change while off waits for the next real request", async () => {
    const { ctx, sent, emit, command, userRun } = setup();
    userRun();
    ctx.model = { ...ctx.model, id: "claude-b" };
    await command("on");
    jest.advanceTimersByTime(600 * SECOND);
    expect(sent).toEqual([]);
    userRun();
    jest.advanceTimersByTime(290 * SECOND);
    expect(sent).toEqual([PING_PROMPT]);
  });

  test("does not ping while the session is busy and resumes when it settles", async () => {
    const { ctx, sent, userRun, command } = setup();
    await command("on");
    userRun();
    ctx.idle = false;
    jest.advanceTimersByTime(290 * SECOND);
    expect(sent).toEqual([]);

    ctx.idle = true;
    userRun();
    jest.advanceTimersByTime(290 * SECOND);
    expect(sent).toEqual([PING_PROMPT]);
  });

  describe("cache-window timeout guard", () => {
    test("limits an unbounded bash timeout to the rest of the window", async () => {
      const { notes, command, toolCall, userRun } = setup();
      await command("on");
      userRun();
      jest.advanceTimersByTime(64 * SECOND);

      const { event } = toolCall("bash", { command: "long" });
      nearSeconds(event.input.timeout, 231);
      expect(event.input.command).toBe("long");
      expect(notes.at(-1)).toContain("timeout limited to");
    });

    test("shortens a longer declared timeout and keeps a shorter one", async () => {
      const { command, toolCall, userRun } = setup();
      await command("on");
      userRun();
      jest.advanceTimersByTime(100 * SECOND);

      nearSeconds(toolCall("bash", { command: "a", timeout: 600 }).event.input.timeout, 195);
      expect(toolCall("bash", { command: "b", timeout: 30 }, "t2").event.input.timeout).toBe(30);
    });

    test("refuses to start a command when the window is gone", async () => {
      const { command, toolCall, userRun } = setup();
      await command("on");
      userRun();
      jest.advanceTimersByTime(295 * SECOND);

      const { event, result } = toolCall("bash", { command: "long" });
      expect(result).toMatchObject({ block: true });
      expect(result.reason).toContain("prompt cache expires in 0s");
      expect(event.input.timeout).toBeUndefined();
    });

    test("explains the timeout it caused, once", async () => {
      const { command, toolCall, toolResult, userRun } = setup();
      await command("on");
      userRun();
      jest.advanceTimersByTime(64 * SECOND);
      const budget = toolCall("bash", { command: "long" }).event.input.timeout;

      const patch = toolResult(`partial\nCommand timed out after ${budget} seconds`, true);
      expect(patch.content).toHaveLength(2);
      expect(patch.content[1].text).toContain("prompt cache expires five minutes");
      expect(toolResult(`Command timed out after ${budget} seconds`, true)).toBeUndefined();
    });

    test("leaves other failures, other tools and other providers alone", async () => {
      const { command, toolCall, toolResult, userRun } = setup();
      await command("on");
      userRun();
      jest.advanceTimersByTime(64 * SECOND);

      toolCall("bash", { command: "a" });
      expect(toolResult("exit code 1", true)).toBeUndefined();
      toolCall("bash", { command: "b" }, "t2");
      expect(toolResult("done", false, "t2")).toBeUndefined();

      const read = toolCall("read", { path: "x" }, "t3");
      expect(read.result).toBeUndefined();
      expect(read.event.input).toEqual({ path: "x" });

      const other = setup("openai-responses");
      other.userRun();
      const untouched = other.toolCall("bash", { command: "a" });
      expect(untouched.result).toBeUndefined();
      expect(untouched.event.input).toEqual({ command: "a" });
    });

    test("guards even when keepalive was never turned on", () => {
      const { toolCall, userRun } = setup();
      userRun();
      jest.advanceTimersByTime(200 * SECOND);
      nearSeconds(toolCall("bash", { command: "a" }).event.input.timeout, 95);
      jest.advanceTimersByTime(100 * SECOND);
      expect(toolCall("bash", { command: "b" }, "t2").result).toMatchObject({ block: true });
    });
  });
});
