import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export function withNoninteractiveGitEditor(command: string): string {
  return `export GIT_EDITOR=true\n${command}`;
}

export default function noninteractiveGitEditor(pi: ExtensionAPI) {
  pi.on("tool_call", (event) => {
    if (event.toolName !== "bash" || typeof event.input.command !== "string") return;
    event.input.command = withNoninteractiveGitEditor(event.input.command);
  });
}
