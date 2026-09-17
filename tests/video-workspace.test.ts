import { describe, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

describe("video workspace", () => {
  test("loads Hypit and Veo skills with the reference-image Veo system prompt and no default preset", async () => {
    const settings = JSON.parse(
      await readFile(resolve("workspaces/video/.pi/settings.json"), "utf8"),
    );

    expect(settings.extensions).toEqual([
      "video-system-prompt.ts",
      "../../../extensions/code/tools/read-image.ts",
      "../../../extensions/code/research/exa-mcp.ts",
      "only-basic-tools.ts",
    ]);
    expect(settings.skills).toEqual([
      "../../../skills/hypit",
      "../../../skills/veo-video-prompting",
      "../../../skills/veo-video-generation",
    ]);
    expect(settings.skills.map((skillPath: string) => resolve("workspaces/video/.pi", skillPath))).toEqual([
      resolve("skills/hypit"),
      resolve("skills/veo-video-prompting"),
      resolve("skills/veo-video-generation"),
    ]);
    expect(settings.compaction).toEqual({ enabled: true });
    expect(await readFile(resolve("workspaces/video/.pi/disable-preset"), "utf8")).toBe("");
  });

  test("sets the Veo 3.1 Fast reference-image workflow", async () => {
    const handlers = new Map<string, any>();
    const { default: videoSystemPrompt } = await import(
      "../workspaces/video/.pi/video-system-prompt.ts"
    );

    videoSystemPrompt({
      on(eventName: string, handler: any) {
        handlers.set(eventName, handler);
      },
    } as never);

    const result = await handlers.get("before_agent_start")({
      systemPromptOptions: { cwd: "/test/video", skills: [] },
    });

    expect(result.systemPrompt).toContain("Veo 3.1 Fast");
    expect(result.systemPrompt).toContain("reference images");
    expect(result.systemPrompt).toContain("Do not use Hypit's built-in video generation models or Providers.");
    expect(result.systemPrompt).toContain("reuse all other approved material");
    expect(result.systemPrompt).toContain("veo-video-prompting/SKILL.md");
    expect(result.systemPrompt).toContain("veo-video-generation/SKILL.md");
    expect(result.systemPrompt).toContain(realpathSync(resolve("skills/veo-video-prompting/SKILL.md")));
    expect(result.systemPrompt).toContain(realpathSync(resolve("skills/veo-video-generation/SKILL.md")));
    expect(result.systemPrompt).not.toContain("written locally");
    expect(result.systemPrompt).not.toContain("product features");
  });

  test("only exposes and permits approved video tools", async () => {
    const handlers = new Map<string, any>();
    let activeTools = [
      "bash",
      "read",
      "edit",
      "write",
      "apply_patch",
      "read_image",
      "web_search_exa",
      "web_fetch_exa",
      "sub_agent",
    ];
    const { default: onlyBasicTools } = await import(
      "../workspaces/video/.pi/only-basic-tools.ts"
    );

    onlyBasicTools({
      getActiveTools: () => activeTools,
      setActiveTools: (toolNames: string[]) => {
        activeTools = toolNames;
      },
      on(eventName: string, handler: any) {
        handlers.set(eventName, handler);
      },
    } as never);

    await handlers.get("session_start")({});
    expect(activeTools).toEqual([
      "bash",
      "read",
      "edit",
      "write",
      "apply_patch",
      "read_image",
      "web_search_exa",
      "web_fetch_exa",
    ]);
    expect(await handlers.get("tool_call")({ toolName: "read" })).toBeUndefined();
    expect(await handlers.get("tool_call")({ toolName: "apply_patch" })).toBeUndefined();
    expect(await handlers.get("tool_call")({ toolName: "read_image" })).toBeUndefined();
    expect(await handlers.get("tool_call")({ toolName: "web_search_exa" })).toBeUndefined();
    expect(await handlers.get("tool_call")({ toolName: "web_fetch_exa" })).toBeUndefined();
    expect(await handlers.get("tool_call")({ toolName: "sub_agent" })).toEqual({
      block: true,
      reason: "Tool 'sub_agent' is disabled in the video workspace; only approved video tools are allowed.",
    });
  });
});
