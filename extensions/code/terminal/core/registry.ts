import { randomInt } from "node:crypto";
import { systemClock, type WaitClock } from "./prompt-wait.ts";
import {
  compileValidPrompt,
  Terminal,
  TerminalError,
  type PtyBackend,
  type SendParams,
  type SendResult,
  type TerminalInfo,
  type WaitParams,
} from "./session.ts";

export const TERMINAL_COLUMNS = 200;
/** Tall enough that nothing paginates on its own; TERM=dumb and PAGER=cat do the rest. */
export const TERMINAL_ROWS = 10_000;
export const DEFAULT_MAX_COUNT = 8;
export const DEFAULT_IDLE_TIMEOUT_SECONDS = 1_800;
const SWEEP_INTERVAL_MS = 5_000;
const STOP_GRACE_MS = 2_000;
/** Must stay well under pi-web's 5 s `session_shutdown` deadline. */
const SHUTDOWN_GRACE_MS = 1_500;
const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

export type TerminalRegistryOptions = {
  backend: PtyBackend;
  /** Environment for new terminals before the terminal overrides; defaults to `process.env` at start. */
  env?: NodeJS.ProcessEnv;
  /** Upper bound on running plus retained exited terminals. */
  maxCount?: number;
  /** A terminal that receives no `terminal_send` for this long is stopped. */
  idleTimeoutSeconds?: number;
  clock?: WaitClock;
  sweepIntervalMs?: number;
  stopGraceMs?: number;
};

export type StartParams = WaitParams & {
  command: string;
};

export type CloseResult = SendResult & { terminal: Terminal };

// Last-resort cleanup for a host that exits without `session_shutdown`. One listener serves every
// registry, including those created by earlier loads of this module (pi reloads extensions with a
// fresh module instance), so the set and the hook live on globalThis.
const LIVE_REGISTRIES_KEY = Symbol.for("pi.terminal.liveRegistries");

function liveRegistries(): Set<TerminalRegistry> {
  const holder = globalThis as unknown as Record<symbol, Set<TerminalRegistry> | undefined>;
  let registries = holder[LIVE_REGISTRIES_KEY];
  if (!registries) {
    registries = new Set();
    holder[LIVE_REGISTRIES_KEY] = registries;
    process.on("exit", () => {
      for (const registry of registries!) registry.killAll();
    });
  }
  return registries;
}

/** The terminals of one pi session. Nothing runs until `start`; every timer is unref'd. */
export class TerminalRegistry {
  private readonly terminals = new Map<string, Terminal>();
  private readonly backend: PtyBackend;
  private readonly env: NodeJS.ProcessEnv | undefined;
  private readonly maxCount: number;
  private readonly idleTimeoutSeconds: number;
  private readonly clock: WaitClock;
  private readonly sweepIntervalMs: number;
  private readonly stopGraceMs: number;
  private sweepTimer: NodeJS.Timeout | undefined;
  private closing = false;

  constructor(options: TerminalRegistryOptions) {
    this.backend = options.backend;
    this.env = options.env;
    this.maxCount = options.maxCount ?? DEFAULT_MAX_COUNT;
    this.idleTimeoutSeconds = options.idleTimeoutSeconds ?? DEFAULT_IDLE_TIMEOUT_SECONDS;
    this.clock = options.clock ?? systemClock;
    this.sweepIntervalMs = options.sweepIntervalMs ?? SWEEP_INTERVAL_MS;
    this.stopGraceMs = options.stopGraceMs ?? STOP_GRACE_MS;
  }

  async start(cwd: string, params: StartParams): Promise<{ terminal: Terminal; result: SendResult }> {
    if (this.closing) throw new Error("The session is shutting down; terminals can no longer be started.");
    if (params.command.trim() === "") throw new TerminalError("invalid_argument", "command must not be empty.");
    const prompt = params.prompt || undefined; // "" means not given, as in Terminal.send
    if (prompt !== undefined) compileValidPrompt(prompt);
    this.makeRoom();

    const pty = this.backend.spawn({
      file: "/bin/bash",
      args: ["-c", params.command],
      cwd,
      env: { ...(this.env ?? process.env), TERM: "dumb", PAGER: "cat" },
      cols: TERMINAL_COLUMNS,
      rows: TERMINAL_ROWS,
    });
    const terminal = new Terminal({
      id: this.newId(),
      command: params.command,
      pty,
      defaults: { prompt, quietMs: params.quietMs },
      idleTimeoutMs: this.idleTimeoutSeconds * 1_000,
      clock: this.clock,
    });
    this.terminals.set(terminal.id, terminal);
    this.refreshLiveness();

    try {
      const result = await terminal.send({ timeoutSeconds: params.timeoutSeconds, signal: params.signal });
      return { terminal, result };
    } catch (error) {
      // The caller never receives the ID, so nobody could ever address or close this terminal.
      await this.close(terminal.id).catch(() => {});
      throw error;
    }
  }

  get(terminalId: string): Terminal {
    const terminal = this.terminals.get(terminalId);
    if (!terminal) {
      throw new TerminalError(
        "terminal_not_found",
        `No terminal ${terminalId} in this session. Terminals end when the session reloads or pi restarts; use terminal_list to see current ones.`,
      );
    }
    return terminal;
  }

  async send(terminalId: string, params: SendParams): Promise<{ terminal: Terminal; result: SendResult }> {
    const terminal = this.get(terminalId);
    return { terminal, result: await terminal.send(params) };
  }

  /** Stops the terminal if it is running, returns its remaining output, and removes its record. */
  async close(terminalId: string): Promise<CloseResult> {
    const terminal = this.get(terminalId);
    await terminal.stop("closed", this.stopGraceMs);
    this.terminals.delete(terminalId);
    this.refreshLiveness();
    return { terminal, text: terminal.drain(), status: "exited", carriedOver: false };
  }

  list(): TerminalInfo[] {
    return [...this.terminals.values()].map((terminal) => terminal.info());
  }

  /** Stops idle terminals. Runs on the sweep timer; exited records are only evicted by count pressure. */
  sweep(): void {
    const now = this.clock.now();
    for (const [id, terminal] of this.terminals) {
      if (!terminal.isIdleExpired(now)) continue;
      terminal.stop("idle_timeout", this.stopGraceMs).catch((error) => {
        console.error(`[terminal] failed to stop idle terminal ${id}:`, error);
      });
    }
    this.refreshLiveness();
  }

  /**
   * Hangs up every running terminal, waits briefly, kills the stragglers, and refuses new terminals.
   * Bounded by `SHUTDOWN_GRACE_MS` so it fits inside the host's `session_shutdown` deadline.
   */
  async shutdown(graceMs: number = SHUTDOWN_GRACE_MS): Promise<void> {
    this.closing = true;
    const running = [...this.terminals.values()].filter((terminal) => !terminal.exited);
    for (const terminal of running) {
      terminal.markEnding("closed");
      terminal.signal("SIGHUP");
    }
    if (running.length > 0) {
      let timer: unknown;
      const timeout = new Promise<void>((resolve) => {
        timer = this.clock.setTimeout(resolve, graceMs);
      });
      await Promise.race([Promise.all(running.map((terminal) => terminal.exitedPromise)), timeout]);
      this.clock.clearTimeout(timer);
      this.killAll();
    }
    this.terminals.clear();
    this.refreshLiveness();
  }

  /** Kills every running terminal immediately. Synchronous so it can run from a `process` exit hook. */
  killAll(): void {
    for (const terminal of this.terminals.values()) {
      if (!terminal.exited) terminal.signal("SIGKILL");
    }
  }

  private hasRunning(): boolean {
    for (const terminal of this.terminals.values()) {
      if (!terminal.exited) return true;
    }
    return false;
  }

  /** Keeps the sweep timer and the exit-hook registration alive exactly while a terminal is running. */
  private refreshLiveness(): void {
    if (this.hasRunning()) {
      liveRegistries().add(this);
      if (!this.sweepTimer && !this.closing) {
        this.sweepTimer = setInterval(() => this.sweep(), this.sweepIntervalMs);
        this.sweepTimer.unref();
      }
      return;
    }
    liveRegistries().delete(this);
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
  }

  /** Enforces the count limit by evicting the oldest exited record, or fails when none exists. */
  private makeRoom(): void {
    if (this.terminals.size < this.maxCount) return;
    const oldest = [...this.terminals.values()]
      .filter((terminal) => terminal.exited)
      .sort((a, b) => a.exitedAt! - b.exitedAt!)[0];
    if (!oldest) {
      throw new TerminalError(
        "terminal_limit",
        `${this.maxCount} terminals already exist. Close one with terminal_close before starting another.`,
      );
    }
    this.terminals.delete(oldest.id);
  }

  private newId(): string {
    for (;;) {
      let id = "t_";
      for (let i = 0; i < 6; i++) id += ID_ALPHABET[randomInt(ID_ALPHABET.length)];
      if (!this.terminals.has(id)) return id;
    }
  }
}
