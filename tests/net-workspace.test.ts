import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

describe("net workspace", () => {
  test("only exposes and permits Exa tools", async () => {
    const handlers = new Map<string, any>();
    let activeTools = ["bash", "read", "web_search_exa", "web_fetch_exa"];
    const { default: onlyExaSearch } = await import("../workspaces/net/.pi/only-exa-search.ts");

    onlyExaSearch({
      getActiveTools: () => activeTools,
      setActiveTools: (toolNames: string[]) => {
        activeTools = toolNames;
      },
      on(eventName: string, handler: any) {
        handlers.set(eventName, handler);
      },
    } as never);

    await handlers.get("session_start")({});
    expect(activeTools).toEqual(["web_search_exa", "web_fetch_exa"]);
    expect(await handlers.get("tool_call")({ toolName: "web_search_exa" })).toBeUndefined();
    expect(await handlers.get("tool_call")({ toolName: "web_fetch_exa" })).toBeUndefined();
    expect(await handlers.get("tool_call")({ toolName: "bash" })).toEqual({
      block: true,
      reason: "Tool 'bash' is disabled in the net workspace; only Exa tools are allowed.",
    });
  });

  test("replaces every system-prompt source with the net research prompt", async () => {
    const handlers = new Map<string, any>();
    const { default: netSystemPrompt } = await import("../workspaces/net/.pi/net-system-prompt.ts");

    netSystemPrompt({
      on(eventName: string, handler: any) {
        handlers.set(eventName, handler);
      },
    } as never);

    const result = await handlers.get("before_agent_start")({
      systemPrompt: "Pi default prompt and workspace context",
      systemPromptOptions: { appendSystemPrompt: "extra instructions" },
    });

    expect(result.systemPrompt).toContain("You are a web research assistant.");
    expect(result.systemPrompt).toContain("web_search_exa");
    expect(result.systemPrompt).toContain("web_fetch_exa");
    expect(result.systemPrompt).toContain("state that you did and cite the sources");
    expect(result.systemPrompt).toContain("Respond in the user's language.");
    expect(result.systemPrompt).not.toContain("Pi default prompt");
    expect(result.systemPrompt).not.toContain("extra instructions");
  });

  test("loads only the Exa extension and local isolation policies", async () => {
    const settings = JSON.parse(await readFile(resolve("workspaces/net/.pi/settings.json"), "utf8"));

    expect(settings.extensions).toEqual([
      "../../../extensions/code/research/exa-mcp.ts",
      "net-system-prompt.ts",
      "only-exa-search.ts",
    ]);
    expect(settings.enableSkillCommands).toBe(false);
  });
});
