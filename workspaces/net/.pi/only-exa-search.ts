import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const EXA_TOOL_NAMES = new Set(["web_search_exa", "web_fetch_exa"]);

function allowOnlyExaSearch(pi: ExtensionAPI): void {
  pi.setActiveTools(
    pi.getActiveTools().filter((toolName) => EXA_TOOL_NAMES.has(toolName)),
  );
}

export default function onlyExaSearch(pi: ExtensionAPI) {
  pi.on("session_start", async () => {
    allowOnlyExaSearch(pi);
  });

  pi.on("before_agent_start", async () => {
    allowOnlyExaSearch(pi);
  });

  pi.on("tool_call", async (event) => {
    if (EXA_TOOL_NAMES.has(event.toolName)) return;

    return {
      block: true,
      reason: `Tool '${event.toolName}' is disabled in the net workspace; only Exa tools are allowed.`,
    };
  });
}
