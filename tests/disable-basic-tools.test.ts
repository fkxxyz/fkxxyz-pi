import { describe, expect, test } from "bun:test";
import { TERMINAL_TOOL_NAMES } from "../extensions/code/terminal/tool-names.ts";

type Handler = (event: any, ctx: any) => Promise<unknown>;

async function loadPolicy(activeTools: string[]) {
  const handlers = new Map<string, Handler>();
  let active = activeTools;
  const { default: disableBasicTools } = await import("../extensions/tool-policy/disable-basic-tools.ts");
  disableBasicTools({
    getActiveTools: () => active,
    setActiveTools: (names: string[]) => {
      active = names;
    },
    on: (event: string, handler: Handler) => handlers.set(event, handler),
  } as never);
  return { handlers, active: () => active };
}

describe("disable-basic-tools policy", () => {
  test("removes the basic tools and every terminal tool from the active set, and keeps the rest", async () => {
    const policy = await loadPolicy(["bash", "read", "edit", "write", ...TERMINAL_TOOL_NAMES, "web_search_exa", "apply_patch"]);
    await policy.handlers.get("session_start")!({}, { hasUI: false });
    expect(policy.active()).toEqual(["web_search_exa", "apply_patch"]);
  });

  test("hard-blocks a call to any of them, so a hidden tool cannot be reached by name", async () => {
    const policy = await loadPolicy([]);
    for (const toolName of ["bash", "read", "edit", "write", ...TERMINAL_TOOL_NAMES]) {
      expect(await policy.handlers.get("tool_call")!({ toolName }, {})).toEqual({
        block: true,
        reason: `Tool '${toolName}' is disabled by the disable-basic-tools policy extension.`,
      });
    }
    expect(await policy.handlers.get("tool_call")!({ toolName: "apply_patch" }, {})).toBeUndefined();
  });

  test("tells the user what was disabled when a UI exists", async () => {
    const policy = await loadPolicy(["bash", "terminal_start", "read_image"]);
    const notify: Array<[string, string]> = [];
    await policy.handlers.get("session_start")!({}, { hasUI: true, ui: { notify: (m: string, l: string) => notify.push([m, l]) } });
    expect(notify).toEqual([["Disabled basic and terminal tools: bash, terminal_start", "warning"]]);
  });
});
