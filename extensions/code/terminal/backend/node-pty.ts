import { constants as osConstants } from "node:os";
import type { PtyBackend } from "../core/session.ts";

// The only module that imports @lydell/node-pty. It is a native addon installed per platform as an
// optional dependency, so it is loaded lazily and its absence is a normal, reportable condition.

export type PtyBackendLoad =
  | { ok: true; backend: PtyBackend }
  | { ok: false; reason: string };

type NodePtyChild = {
  pid: number;
  onData(callback: (data: string | Buffer) => void): void;
  onExit(callback: (exit: { exitCode: number; signal?: number }) => void): void;
  write(data: string | Buffer): void;
  kill(signal?: string): void;
};

type NodePtyModule = {
  spawn(
    file: string,
    args: string[],
    options: { name: string; cols: number; rows: number; cwd: string; env: Record<string, string>; encoding: null },
  ): NodePtyChild;
};

/**
 * Loads the PTY backend, or explains why it is unavailable.
 *
 * The Bun check cannot be left to the import: under Bun the addon loads (Bun even installs a missing
 * package on the fly) but the child is hung up immediately and its output is lost, so a failed import
 * is not the only way this can be broken.
 */
export async function loadNodePtyBackend(): Promise<PtyBackendLoad> {
  if (process.versions.bun) {
    return { ok: false, reason: "interactive terminals need Node.js; the PTY addon does not work under Bun" };
  }
  if (process.platform === "win32") {
    return { ok: false, reason: "interactive terminals are not supported on Windows" };
  }

  let pty: NodePtyModule;
  try {
    pty = (await import("@lydell/node-pty")) as unknown as NodePtyModule;
  } catch (error) {
    const detail = error instanceof Error ? error.message.split("\n")[0] : String(error);
    return {
      ok: false,
      reason: `the PTY addon @lydell/node-pty could not be loaded (${detail}); run \`npm install\` in extensions/code/terminal`,
    };
  }

  return {
    ok: true,
    backend: {
      spawn({ file, args, cwd, env, cols, rows }) {
        const child = pty.spawn(file, args, {
          name: env.TERM ?? "dumb",
          cols,
          rows,
          cwd,
          env: env as Record<string, string>,
          encoding: null,
        });
        return {
          pid: child.pid,
          onData(callback) {
            child.onData((data) => callback(Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8")));
          },
          onExit(callback) {
            child.onExit(({ exitCode, signal }) => callback({ exitCode, signal: signalName(signal) }));
          },
          write: (data) => child.write(data),
          kill(signal) {
            // The child leads its own session and process group, so a group signal reaches everything
            // it started (a debugger's inferior, an ssh's proxy), not only bash.
            try {
              process.kill(-child.pid, signal);
              return;
            } catch {
              // The group is already gone, or this platform refused; fall back to the child alone.
            }
            try {
              child.kill(signal);
            } catch {
              // Already exited.
            }
          },
        };
      },
    },
  };
}

function signalName(signal: number | undefined): NodeJS.Signals | null {
  if (!signal) return null;
  const entry = Object.entries(osConstants.signals).find(([, value]) => value === signal);
  return (entry?.[0] as NodeJS.Signals | undefined) ?? null;
}
