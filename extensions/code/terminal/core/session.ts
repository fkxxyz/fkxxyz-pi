import { KEY_NAMES, keyToBytes } from "./keys.ts";
import {
  compilePrompt,
  DEFAULT_PROMPT,
  systemClock,
  waitForPrompt,
  type WaitClock,
  type WaitSource,
} from "./prompt-wait.ts";
import { Transcript } from "./transcript.ts";

// --- PTY port -------------------------------------------------------------------------------
// The only things the terminal runtime needs from a pseudo-terminal child. Adapters live in
// `../backend/`; tests use a fake. Keep this small: every member is something each adapter must
// reproduce faithfully.

export type PtyExit = { exitCode: number; signal: NodeJS.Signals | null };

export type PtyProcess = {
  readonly pid: number;
  onData(callback: (data: Buffer) => void): void;
  onExit(callback: (exit: PtyExit) => void): void;
  write(data: string | Buffer): void;
  /** Signals the child and everything it started; must not throw when the child is already gone. */
  kill(signal: NodeJS.Signals): void;
};

export type PtySpawnOptions = {
  file: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  cols: number;
  rows: number;
};

export type PtyBackend = {
  spawn(options: PtySpawnOptions): PtyProcess;
};

// --- Terminal -------------------------------------------------------------------------------

/** The tty line discipline truncates canonical-mode lines at 4,096 bytes; stay below it. */
export const MAX_INPUT_BYTES = 4_000;
export const DEFAULT_QUIET_MS = 50;
export const DEFAULT_TIMEOUT_SECONDS = 10;

export type TerminalErrorCode =
  | "terminal_not_found"
  | "terminal_busy"
  | "terminal_exited"
  | "terminal_limit"
  | "invalid_argument";

export class TerminalError extends Error {
  readonly code: TerminalErrorCode;

  constructor(code: TerminalErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}

export type EndReason = "process_exit" | "idle_timeout" | "closed";

export type WaitParams = {
  /** Regular expression source for the end of the output when the program waits for input. */
  prompt?: string;
  /** Milliseconds without output required after the prompt matches. */
  quietMs?: number;
  timeoutSeconds?: number;
  signal?: AbortSignal;
};

export type SendParams = WaitParams & {
  input?: string;
  keys?: string[];
};

export type SendResult = {
  text: string;
  status: "ready" | "timeout" | "exited";
  carriedOver: boolean;
};

export type TerminalInfo = {
  terminal_id: string;
  command: string;
  status: "running" | "exited";
  exit_code: number | null;
  end_reason: EndReason | null;
  pid: number;
  started_at: string;
  last_activity_at: string;
  idle_deadline: string | null;
  unread_bytes: number;
};

export type TerminalInit = {
  id: string;
  command: string;
  pty: PtyProcess;
  /** Wait defaults captured at start; `terminal_send` may override the prompt per call. */
  defaults: { prompt?: string; quietMs?: number };
  idleTimeoutMs: number;
  clock?: WaitClock;
};

export class Terminal implements WaitSource {
  readonly id: string;
  readonly command: string;
  readonly transcript = new Transcript();
  readonly startedAt: number;
  /** Settles when the child has exited. */
  readonly exitedPromise: Promise<void>;
  lastOutputAt: number;
  lastActivityAt: number;
  exitedAt: number | undefined;
  exitCode: number | undefined;
  exitSignal: NodeJS.Signals | null = null;
  endReason: EndReason | undefined;

  private readonly pty: PtyProcess;
  private readonly defaults: { prompt?: string; quietMs?: number };
  private readonly idleTimeoutMs: number;
  private readonly clock: WaitClock;
  private busy = false;
  private ending = false;
  private readonly listeners = new Set<() => void>();

  constructor(init: TerminalInit) {
    this.id = init.id;
    this.command = init.command;
    this.pty = init.pty;
    this.defaults = init.defaults;
    this.idleTimeoutMs = init.idleTimeoutMs;
    this.clock = init.clock ?? systemClock;
    this.startedAt = this.lastOutputAt = this.lastActivityAt = this.clock.now();

    let markExited!: () => void;
    this.exitedPromise = new Promise<void>((resolve) => {
      markExited = resolve;
    });
    this.pty.onData((chunk) => {
      this.transcript.append(chunk);
      this.lastOutputAt = this.clock.now();
      this.notify();
    });
    this.pty.onExit(({ exitCode, signal }) => {
      this.transcript.finish();
      this.exitedAt = this.clock.now();
      this.exitCode = exitCode;
      this.exitSignal = signal;
      this.endReason ??= "process_exit";
      markExited();
      this.notify();
    });
  }

  get pid(): number {
    return this.pty.pid;
  }

  get exited(): boolean {
    return this.exitedAt !== undefined;
  }

  get isBusy(): boolean {
    return this.busy;
  }

  /** True once the process is stopping or gone: input is no longer accepted. */
  get isEnding(): boolean {
    return this.ending || this.exited;
  }

  get idleDeadline(): number {
    return this.lastActivityAt + this.idleTimeoutMs;
  }

  isIdleExpired(now: number): boolean {
    return !this.isEnding && !this.busy && now >= this.idleDeadline;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Records why the process is being stopped; the first reason wins. */
  markEnding(reason: "idle_timeout" | "closed"): void {
    this.ending = true;
    this.endReason ??= reason;
  }

  /** Sends a signal to the child; a child that is already gone is not an error. */
  signal(signal: NodeJS.Signals): void {
    try {
      this.pty.kill(signal);
    } catch {
      // The process may already have exited.
    }
  }

  /**
   * Hangs up, then kills after `graceMs`, and resolves once the child has exited.
   * Safe to call on an ending or exited terminal: it then only waits.
   */
  async stop(reason: "idle_timeout" | "closed", graceMs: number): Promise<void> {
    if (!this.isEnding) {
      this.markEnding(reason);
      this.signal("SIGHUP");
    }
    if (this.exited) return;
    const timer = this.clock.setTimeout(() => this.signal("SIGKILL"), graceMs);
    try {
      await this.exitedPromise;
    } finally {
      this.clock.clearTimeout(timer);
    }
  }

  info(): TerminalInfo {
    const unread = this.transcript.slice(this.transcript.cursor);
    return {
      terminal_id: this.id,
      command: this.command,
      status: this.exited ? "exited" : "running",
      exit_code: this.exitSignal ? null : (this.exitCode ?? null),
      end_reason: this.endReason ?? null,
      pid: this.pty.pid,
      started_at: new Date(this.startedAt).toISOString(),
      last_activity_at: new Date(this.lastActivityAt).toISOString(),
      idle_deadline: this.exited ? null : new Date(this.idleDeadline).toISOString(),
      unread_bytes: Buffer.byteLength(unread),
    };
  }

  /**
   * Writes the optional input and keys, then waits for the terminal to become ready, exit, or time out.
   * Arguments are validated as a whole before the first byte is written.
   */
  async send(params: SendParams): Promise<SendResult> {
    const wait = this.resolveWait(params);
    const { input, keys = [] } = params;
    const written = this.encode(input, keys);
    if (this.busy) {
      throw new TerminalError("terminal_busy", `Terminal ${this.id} is waiting on another terminal_send; wait for it to return.`);
    }
    if (written !== undefined && this.isEnding) {
      throw new TerminalError("terminal_exited", `Terminal ${this.id} has exited; input cannot be sent. Read the remaining output or close it.`);
    }

    this.busy = true;
    this.lastActivityAt = this.clock.now();
    try {
      const sendStart = this.transcript.end;
      const carriedOver = this.transcript.cursor < sendStart;
      if (written !== undefined) this.pty.write(written);

      // The last non-empty line: a trailing line break in the input must not hide the echo.
      const echo = input === undefined ? undefined : input.split("\n").filter(Boolean).at(-1);
      const outcome = await waitForPrompt(
        this,
        { sendStart, sent: written !== undefined, echo },
        { ...wait, signal: params.signal },
        this.clock,
      );
      if (outcome === "aborted") throw new Error("Request aborted");

      return { text: this.transcript.consume(), status: outcome, carriedOver };
    } finally {
      this.busy = false;
      this.lastActivityAt = this.clock.now();
    }
  }

  /** Returns and consumes whatever output remains without waiting. */
  drain(): string {
    return this.transcript.consume();
  }

  private resolveWait(params: WaitParams) {
    // An empty prompt means "not given": models routinely fill optional string parameters with "", and an
    // empty expression would match any output, reporting ready in the middle of a line.
    const source = params.prompt || this.defaults.prompt || DEFAULT_PROMPT;
    return {
      prompt: compileValidPrompt(source),
      quietMs: params.quietMs ?? this.defaults.quietMs ?? DEFAULT_QUIET_MS,
      timeoutMs: (params.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1_000,
    };
  }

  /** Builds the single write for `input` (plus Enter) and `keys`; undefined when nothing is sent. */
  private encode(input: string | undefined, keys: string[]): string | undefined {
    let data = "";
    if (input !== undefined) {
      const bytes = Buffer.byteLength(input);
      if (bytes > MAX_INPUT_BYTES) {
        throw new TerminalError(
          "invalid_argument",
          `input is ${bytes} bytes; the limit is ${MAX_INPUT_BYTES}. Write larger content to a file and load it with the program's own command.`,
        );
      }
      data += `${input}\r`;
    }
    for (const key of keys) {
      const bytes = keyToBytes(key);
      if (bytes === undefined) {
        throw new TerminalError(
          "invalid_argument",
          `unknown key ${JSON.stringify(key)}; use ${KEY_NAMES.join(", ")} or exactly one literal character.`,
        );
      }
      data += bytes;
    }
    return input === undefined && keys.length === 0 ? undefined : data;
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }
}

export function compileValidPrompt(source: string): RegExp {
  try {
    return compilePrompt(source);
  } catch (error) {
    throw new TerminalError("invalid_argument", `prompt is not a valid regular expression: ${(error as Error).message}`);
  }
}
