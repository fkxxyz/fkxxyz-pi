import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { TerminalRegistry } from "./core/registry.ts";
import type { Presenter } from "./present.ts";

export { TERMINAL_TOOL_NAMES } from "./tool-names.ts";

export type TerminalToolDeps = {
  /** The registry of the current session; created on first use and replaced after a shutdown. */
  registry(): TerminalRegistry;
  presenter: Presenter;
};


// The complete rule for reading a result lives here; the other tools only point back to it.
const START_DESCRIPTION =
  "Use to run an interactive program that needs input over several calls: a debugger (gdb), an ssh login, " +
  "a language REPL, a database shell, or an installer that asks questions. " +
  "Do not use it for a command that finishes on its own; use bash for those. " +
  "Returns a terminal_id with the program's banner and first prompt; continue with terminal_send and finish " +
  "with terminal_close. A terminal that receives no terminal_send for 30 minutes is stopped, and at most 8 " +
  "terminals can exist.\n\n" +
  "The command runs through /bin/bash -c in the session working directory with TERM=dumb and PAGER=cat; " +
  "gdb needs `set pagination off` first. Anything you type is recorded in the conversation, so prefer SSH keys " +
  "over typing passwords.\n\n" +
  "Every terminal call returns the new output followed by a `[terminal <id>: <status>]` line. The status is " +
  "ready (the program appears to wait for input), timeout (no prompt yet; call terminal_send with no input " +
  "to keep reading), or exited. Output is delivered once; output that appears after a call returns comes with " +
  "the next call. When output is very long only its tail is shown and the line names a file with the full text.";

const promptParameter = Type.Optional(
  Type.String({
    description:
      "Regular expression for the end of the output when the program waits for input, for example `\\(gdb\\) `. " +
      "Omit it for ordinary use: any non-empty last line without a trailing newline counts, which fits shells, " +
      "REPLs, and questions such as `Password:` or `(y/n)`. Do not add `$`; the match is already anchored to the " +
      "end. In terminal_send it replaces the value given to terminal_start for that call only.",
  }),
);

const timeoutParameter = Type.Optional(
  Type.Number({
    minimum: 0,
    maximum: 120,
    description:
      "Seconds to wait for the prompt (default 10). Keep it at 30 or less; when the status is timeout, call " +
      "terminal_send with no input to keep reading. 0 returns immediately with what is already available.",
  }),
);

const terminalIdParameter = Type.String({ description: "Terminal id returned by terminal_start." });

export function registerTerminalTools(pi: ExtensionAPI, deps: TerminalToolDeps): void {
  // Calls in one assistant turn run in parallel by default. Two calls aimed at the same terminal would race,
  // and the order of a start, a send, and a close is part of their meaning, so these tools run one at a time.
  const executionMode = "sequential" as const;

  pi.registerTool({
    name: "terminal_start",
    label: "Terminal Start",
    description: START_DESCRIPTION,
    promptSnippet: "Run an interactive program (debugger, ssh, REPL, installer) on a terminal you can type into over several calls",
    promptGuidelines: [
      "Use bash for any command that finishes on its own; use terminal_start only when a program needs input over several calls, and call terminal_close when you are done with it.",
    ],
    parameters: Type.Object({
      command: Type.String({
        description: "Command to run through /bin/bash -c, for example `gdb -q ./app`, `python3 -q`, or `ssh host`.",
      }),
      prompt: promptParameter,
      timeout: timeoutParameter,
    }),
    executionMode,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const { terminal, result } = await deps.registry().start(ctx.cwd, {
        command: params.command,
        prompt: params.prompt,
        timeoutSeconds: params.timeout,
        signal,
      });
      return deps.presenter.present(terminal, result);
    },
  });

  pi.registerTool({
    name: "terminal_send",
    label: "Terminal Send",
    description:
      "Type into a running terminal and wait for its next output. `input` is submitted with Enter; `keys` are " +
      "sent after it. With neither, it only waits for or reads more output. Results are read as described for " +
      "terminal_start. Only one call can wait on a terminal at a time.",
    parameters: Type.Object({
      terminal_id: terminalIdParameter,
      input: Type.Optional(
        Type.String({
          description:
            "Text to type, always followed by Enter; may contain line breaks. Omit it to send nothing; an empty " +
            "string presses Enter. At most 4,000 bytes: for more, write a file and use the program's own load command.",
        }),
      ),
      keys: Type.Optional(
        Type.Array(Type.String(), {
          description:
            "Keys sent after input, without Enter: Enter, Tab, Esc, Space, Backspace, Up, Down, Left, Right, Home, " +
            "End, PageUp, PageDown, C-<letter> such as C-c or C-d, or exactly one literal character. " +
            "Use keys alone to type without Enter, to interrupt a running program (C-c), or to end input (C-d).",
        }),
      ),
      prompt: promptParameter,
      timeout: timeoutParameter,
    }),
    executionMode,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    async execute(_toolCallId, params, signal) {
      const { terminal, result } = await deps.registry().send(params.terminal_id, {
        input: params.input,
        keys: params.keys,
        prompt: params.prompt,
        timeoutSeconds: params.timeout,
        signal,
      });
      return deps.presenter.present(terminal, result);
    },
  });

  pi.registerTool({
    name: "terminal_close",
    label: "Terminal Close",
    description:
      "End a terminal (hang-up, then kill if it does not exit) and return its remaining output. " +
      "Call it when you are done with a terminal. It also works on a terminal that has already exited.",
    parameters: Type.Object({ terminal_id: terminalIdParameter }),
    executionMode,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    async execute(_toolCallId, params) {
      const { terminal, ...result } = await deps.registry().close(params.terminal_id);
      return deps.presenter.present(terminal, result, { includeCarriedOver: false });
    },
  });

  pi.registerTool({
    name: "terminal_list",
    label: "Terminal List",
    description:
      "List this session's terminals, running and recently exited, with status, pid, idle_deadline, and " +
      "unread_bytes (output produced since it was last delivered). Use it to recover a terminal_id you no longer have.",
    parameters: Type.Object({}),
    executionMode,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async execute() {
      return deps.presenter.list(deps.registry().list());
    },
  });
}
