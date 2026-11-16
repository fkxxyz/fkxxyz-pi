import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";

// Ends the path word: shell separators, grouping, redirections and quotes.
const WORD_END = new Set([" ", "\t", "\n", "\r", "&", "|", ";", "(", ")", "{", "}", "<", ">"]);

function isBlank(character: string | undefined): boolean {
  return character === " " || character === "\t" || character === "\n" || character === "\r";
}

/** Symlinked aliases of the same directory, such as `~` maps to the home symlink target, must compare equal. */
function resolveTarget(value: string): string {
  const expanded = value === "~" ? homedir() : value.startsWith("~/") ? homedir() + value.slice(1) : value;
  const resolved = (() => {
    try {
      return realpathSync(expanded);
    } catch {
      return expanded;
    }
  })();
  return resolved.length > 1 && resolved.endsWith("/") ? resolved.replace(/\/+$/, "") : resolved;
}

/** The path of a `cd` at the very start of the command, ignoring leading blank space and grouping openers. */
function leadingCdPath(command: string): string | null {
  let index = 0;
  while (index < command.length && (isBlank(command[index]) || command[index] === "(" || command[index] === "{")) {
    index++;
  }
  if (command.slice(index, index + 2) !== "cd") return null;
  index += 2;
  if (!isBlank(command[index])) return null;
  while (isBlank(command[index])) index++;

  const quote = command[index] === '"' || command[index] === "'" ? command[index] : "";
  if (quote) index++;

  const start = index;
  while (index < command.length && !WORD_END.has(command[index]!) && command[index] !== quote) index++;
  return index === start ? null : command.slice(start, index);
}

/**
 * The `cd` target when the command starts by entering the session cwd or a directory below it, otherwise null.
 * The caller should write that path relatively instead.
 */
export function redundantCdTarget(command: string, cwd: string): string | null {
  const target = leadingCdPath(command);
  if (!target || !(target.startsWith("/") || target.startsWith("~"))) return null;

  const root = resolveTarget(cwd);
  const resolved = resolveTarget(target);
  if (resolved === root || resolved.startsWith(root === "/" ? "/" : `${root}/`)) return target;
  return null;
}

export default function rejectRedundantCd(pi: ExtensionAPI) {
  pi.on("tool_call", (event, ctx) => {
    if (event.toolName !== "bash" || typeof event.input.command !== "string") return;
    if (redundantCdTarget(event.input.command, ctx.cwd) === null) return;

    return {
      block: true,
      reason:
        "Error: not executed — nothing ran. Never cd into the session cwd or any directory below it; " +
        "commands already start there, so use relative paths.",
    };
  });
}
