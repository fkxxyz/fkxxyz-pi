import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import keepalive, { PING_PROMPT } from "../extensions/cache/anthropic-cache-keepalive.ts";

const SECOND = 1000;

function setup(api = "anthropic-messages") {
  const handlers = new Map<string, (event: any, ctx: any) => any>();
  const commands = new Map<string, any>();
  const sent: string[] = [];
  keepalive({
    on: (name: string, handler: any) => handlers.set(name, handler),
    registerCommand: (name: string, options: any) => commands.set(name, options),
    sendUserMessage: (text: string) => sent.push(text),
  } as never);

  const notes: string[] = [];
  const ctx = {
    model: { api },
    idle: true,
    isIdle() {
      return this.idle;
    },
    ui: { notify: (message: string) => notes.push(message) },
  };
  const emit = (name: string, event: any = {}) => handlers.get(name)!(event, ctx);
  const command = (args: string) => commands.get("keepalive").handler(args, ctx);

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
  return { ctx, notes, sent, emit, command, userRun, pingRun };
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
});
