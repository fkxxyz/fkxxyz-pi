import type { PtyBackend, PtyExit, PtyProcess, PtySpawnOptions } from "../../../extensions/code/terminal/core/session.ts";

// Above pid_max, so a stray group signal can never hit a real process.
let nextPid = 2_000_000_000;

/** A scriptable stand-in for a pseudo-terminal child. */
export class FakePty implements PtyProcess {
  readonly pid = nextPid++;
  readonly options: PtySpawnOptions;
  readonly writes: string[] = [];
  readonly kills: NodeJS.Signals[] = [];
  /** Signals on which the fake process exits, like bash exiting on SIGHUP. Empty makes it ignore both. */
  exitOn: NodeJS.Signals[] = ["SIGHUP", "SIGKILL"];
  private dataCallback: (data: Buffer) => void = () => {};
  private exitCallback: (exit: PtyExit) => void = () => {};

  constructor(options: PtySpawnOptions) {
    this.options = options;
  }

  onData(callback: (data: Buffer) => void) {
    this.dataCallback = callback;
  }
  onExit(callback: (exit: PtyExit) => void) {
    this.exitCallback = callback;
  }
  write(data: string | Buffer) {
    this.writes.push(data.toString());
  }
  kill(signal: NodeJS.Signals) {
    this.kills.push(signal);
    if (this.exitOn.includes(signal)) this.exit(0, signal);
  }
  /** Test control: the program prints `text`. */
  emit(text: string) {
    this.dataCallback(Buffer.from(text));
  }
  /** Test control: the program ends. */
  exit(exitCode = 0, signal: NodeJS.Signals | null = null) {
    this.exitCallback({ exitCode, signal });
  }
}

export function createFakeBackend(): { backend: PtyBackend; ptys: FakePty[] } {
  const ptys: FakePty[] = [];
  return {
    ptys,
    backend: {
      spawn(options) {
        const pty = new FakePty(options);
        ptys.push(pty);
        return pty;
      },
    },
  };
}
