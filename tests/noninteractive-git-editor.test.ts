import { expect, test } from "bun:test";
import noninteractiveGitEditor, { withNoninteractiveGitEditor } from "../extensions/tool-policy/noninteractive-git-editor.ts";

test("exports GIT_EDITOR to commands run by the bash tool", async () => {
  const handlers = new Map<string, Function>();
  noninteractiveGitEditor({ on: (name, handler) => handlers.set(name, handler) } as never);

  const event = { toolName: "bash", input: { command: "printf '%s' \"$GIT_EDITOR\"" } };
  handlers.get("tool_call")!(event, {});

  const child = Bun.spawn(["/bin/bash", "-c", event.input.command], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  expect(code).toBe(0);
  expect(stdout).toBe("true");
});

test("leaves non-bash tool calls unchanged", () => {
  const handlers = new Map<string, Function>();
  noninteractiveGitEditor({ on: (name, handler) => handlers.set(name, handler) } as never);

  const event = { toolName: "read", input: { path: "sample.txt" } };
  handlers.get("tool_call")!(event, {});

  expect(event.input).toEqual({ path: "sample.txt" });
});

test("is included in the default preset", async () => {
  const preset = await Bun.file("extensions/entrypoints/default-preset.json").json();
  expect(preset.extensions).toContain("../tool-policy/noninteractive-git-editor.ts");
});
