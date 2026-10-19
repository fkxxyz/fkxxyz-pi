import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SendResult, Terminal, TerminalInfo } from "./core/session.ts";

// What the model sees is `content` only: `details` is for the UI and programmatic callers. So the
// terminal id and the status must be written into the text, as a trailer line after the output.

/** Same budget as pi's built-in `bash` tool. */
export const MAX_OUTPUT_LINES = 2_000;
export const MAX_OUTPUT_BYTES = 50 * 1024;

export type TextTruncation = {
  text: string;
  truncated: boolean;
  totalLines: number;
  totalBytes: number;
  shownLines: number;
  shownBytes: number;
};

/** Keeps the last `MAX_OUTPUT_LINES` lines and `MAX_OUTPUT_BYTES` bytes, cutting on a character boundary. */
export function truncateTail(text: string): TextTruncation {
  const totalBytes = Buffer.byteLength(text);
  const totalLines = text === "" ? 0 : text.split("\n").length;
  let kept = text;
  let truncated = false;

  const bytes = Buffer.from(kept, "utf8");
  if (bytes.byteLength > MAX_OUTPUT_BYTES) {
    let start = bytes.byteLength - MAX_OUTPUT_BYTES;
    while (start < bytes.byteLength && (bytes[start] & 0xc0) === 0x80) start++;
    kept = bytes.subarray(start).toString("utf8");
    truncated = true;
  }
  const lines = kept.split("\n");
  if (lines.length > MAX_OUTPUT_LINES) {
    kept = lines.slice(lines.length - MAX_OUTPUT_LINES).join("\n");
    truncated = true;
  }
  return {
    text: kept,
    truncated,
    totalLines,
    totalBytes,
    shownLines: kept === "" ? 0 : kept.split("\n").length,
    shownBytes: Buffer.byteLength(kept),
  };
}

function formatKiB(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

export type TerminalToolDetails = {
  terminal_id: string;
  status: SendResult["status"];
  exit_code?: number | null;
  exit_signal?: string;
  end_reason?: string;
  idle_deadline?: string;
  carried_over?: boolean;
  truncated: boolean;
  full_output_path?: string;
};

export type PresentedResult = {
  content: Array<{ type: "text"; text: string }>;
  details: TerminalToolDetails;
};

const END_REASON_TEXT: Record<string, string> = {
  closed: "closed with terminal_close",
  idle_timeout: "stopped after sitting idle",
};

function statusLine(terminal: Terminal, status: SendResult["status"], carriedOver: boolean): string {
  let line: string;
  if (status === "ready") {
    line = "ready";
  } else if (status === "timeout") {
    line = "timeout, no prompt yet; call terminal_send with no input to keep reading";
  } else {
    // When we ended it, the hang-up signal is the expected cause and only noise to the reader.
    const endedByUs = terminal.endReason === "closed" || terminal.endReason === "idle_timeout";
    const cause = endedByUs
      ? END_REASON_TEXT[terminal.endReason!]
      : terminal.exitSignal
        ? `signal ${terminal.exitSignal}`
        : `code ${terminal.exitCode ?? "unknown"}`;
    line = `exited (${cause})`;
  }
  if (carriedOver) line += "; the output above includes output that arrived after the previous call returned";
  return `[terminal ${terminal.id}: ${line}]`;
}

export type Presenter = {
  present(terminal: Terminal, result: SendResult, options?: { includeCarriedOver?: boolean }): Promise<PresentedResult>;
  list(terminals: TerminalInfo[]): PresentedTerminalList;
};

export type PresentedTerminalList = {
  content: Array<{ type: "text"; text: string }>;
  details: { terminals: TerminalInfo[] };
};

/**
 * Formats tool results. When output exceeds the budget its tail is shown and the full text is saved to a
 * private temporary file whose path is part of the result, as pi's `bash` tool does, so nothing is lost.
 */
export function createPresenter(spillRoot: string = tmpdir()): Presenter {
  let spillDir: Promise<string> | undefined;

  async function spill(terminalId: string, text: string): Promise<string | undefined> {
    try {
      spillDir ??= mkdtemp(join(spillRoot, "pi-terminal-"));
      const file = join(await spillDir, `${terminalId}-${Date.now()}.log`);
      await writeFile(file, text, { mode: 0o600 });
      return file;
    } catch {
      // A full disk must not turn a successful read into a failed call; the tail is still returned.
      spillDir = undefined;
      return undefined;
    }
  }

  return {
    async present(terminal, result, options = {}) {
      const includeCarriedOver = options.includeCarriedOver ?? true;
      const cut = truncateTail(result.text);
      let shown = cut.text;
      let fullOutputPath: string | undefined;

      if (cut.truncated) {
        fullOutputPath = await spill(terminal.id, result.text);
        const where = fullOutputPath ? `Full output: ${fullOutputPath}` : "earlier output was discarded";
        shown += `\n\n[Output truncated: showing the last ${cut.shownLines} of ${cut.totalLines} lines (${formatKiB(cut.shownBytes)} of ${formatKiB(cut.totalBytes)}). ${where}]`;
      }

      const carriedOver = includeCarriedOver && result.carriedOver;
      // The program's own last line (its prompt) stays last in the output; only trailing line breaks are dropped
      // so the status line is always separated by exactly one blank line.
      const body = shown.replace(/\n+$/, "");
      const text = `${body === "" ? "(no output)" : body}\n\n${statusLine(terminal, result.status, carriedOver)}`;

      const details: TerminalToolDetails = { terminal_id: terminal.id, status: result.status, truncated: cut.truncated };
      if (terminal.exited) {
        if (terminal.exitSignal) details.exit_signal = terminal.exitSignal;
        else details.exit_code = terminal.exitCode;
        details.end_reason = terminal.endReason;
      } else {
        details.idle_deadline = new Date(terminal.idleDeadline).toISOString();
      }
      if (includeCarriedOver) details.carried_over = result.carriedOver;
      if (fullOutputPath) details.full_output_path = fullOutputPath;

      return { content: [{ type: "text", text }], details };
    },

    list(terminals) {
      const text = terminals.length > 0 ? JSON.stringify(terminals, null, 2) : "(no terminals)";
      return { content: [{ type: "text", text }], details: { terminals } };
    },
  };
}
