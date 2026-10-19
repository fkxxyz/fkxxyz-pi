import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadNodePtyBackend, type PtyBackendLoad } from "./backend/node-pty.ts";
import { TerminalRegistry } from "./core/registry.ts";
import { createPresenter } from "./present.ts";
import { registerTerminalTools } from "./tools.ts";

export type TerminalExtensionOptions = {
  /** Replaces the real PTY backend loader; used by tests. */
  loadBackend?: () => Promise<PtyBackendLoad>;
  /** Where full copies of over-long output are saved; defaults to the system temporary directory. */
  spillRoot?: string;
};

/**
 * Interactive terminal tools. The factory only loads the PTY addon and registers tools; no process or
 * timer exists until a terminal is started. When the addon is unavailable (Bun, Windows, a missing
 * `npm install`) the tools are not registered and the session gets one warning instead.
 */
export function createTerminalExtension(options: TerminalExtensionOptions = {}) {
  return async function terminalExtension(pi: ExtensionAPI): Promise<void> {
    const loaded = await (options.loadBackend ?? loadNodePtyBackend)();
    if (!loaded.ok) {
      // The default preset is loaded from inside the `session_start` dispatch, and a handler added during a
      // dispatch does not take part in it. `before_agent_start` is therefore a second chance to tell the user.
      let warned = false;
      const warn = async (_event: unknown, ctx: { hasUI: boolean; ui: { notify(message: string, level: "warning"): void } }) => {
        if (warned) return;
        warned = true;
        const message = `Terminal tools are disabled: ${loaded.reason}.`;
        if (ctx.hasUI) ctx.ui.notify(message, "warning");
        else console.warn(message);
      };
      pi.on("session_start", warn);
      pi.on("before_agent_start", warn);
      return;
    }

    // One registry per extension instance, i.e. per session. It is created on first use and dropped on
    // shutdown, so a session that is replaced in place starts clean.
    let registry: TerminalRegistry | undefined;
    registerTerminalTools(pi, {
      registry: () => (registry ??= new TerminalRegistry({ backend: loaded.backend })),
      presenter: createPresenter(options.spillRoot),
    });

    // Runs for every reason (quit, reload, new, resume, fork): terminals never outlive their session.
    pi.on("session_shutdown", async () => {
      const current = registry;
      registry = undefined;
      await current?.shutdown();
    });
  };
}

export default createTerminalExtension();
