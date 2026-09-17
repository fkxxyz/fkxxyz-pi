import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const VIDEO_TOOL_NAMES = new Set([
  "bash",
  "read",
  "edit",
  "write",
  "apply_patch",
  "read_image",
  "web_search_exa",
  "web_fetch_exa",
]);

function allowOnlyBasicTools(pi: ExtensionAPI): void {
  pi.setActiveTools(
    pi.getActiveTools().filter((toolName) => VIDEO_TOOL_NAMES.has(toolName)),
  );
}

export default function onlyBasicTools(pi: ExtensionAPI) {
  pi.on("session_start", async () => {
    allowOnlyBasicTools(pi);
  });

  pi.on("before_agent_start", async () => {
    allowOnlyBasicTools(pi);
  });

  pi.on("tool_call", async (event) => {
    if (VIDEO_TOOL_NAMES.has(event.toolName)) return;

    return {
      block: true,
      reason: `Tool '${event.toolName}' is disabled in the video workspace; only approved video tools are allowed.`,
    };
  });
}
