import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { TERMINAL_TOOL_NAMES } from "../code/terminal/tool-names.ts";

// Every tool that lets the agent run commands or touch files directly. The terminal tools are a second way
// to run commands, so a workspace that disables `bash` must not gain a shell through `terminal_start`.
const DISABLED_TOOLS = new Set<string>(["bash", "read", "edit", "write", ...TERMINAL_TOOL_NAMES]);

function withoutDisabledTools(toolNames: string[]): string[] {
  return toolNames.filter((name) => !DISABLED_TOOLS.has(name));
}

export default function disableBasicTools(pi: ExtensionAPI) {
  pi.on("session_start", async (_event, ctx) => {
    const before = pi.getActiveTools();
    const after = withoutDisabledTools(before);

    pi.setActiveTools(after);

    const disabled = before.filter((name) => DISABLED_TOOLS.has(name));
    if (disabled.length > 0 && ctx.hasUI) {
      ctx.ui.notify(
        `Disabled basic and terminal tools: ${disabled.join(", ")}`,
        "warning",
      );
    }
  });

  pi.on("tool_call", async (event) => {
    if (!DISABLED_TOOLS.has(event.toolName)) return;

    return {
      block: true,
      reason: `Tool '${event.toolName}' is disabled by the disable-basic-tools policy extension.`,
    };
  });
}
