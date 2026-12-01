import { describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

async function withTempWorkspace<T>(fn: (root: string, home: string) => Promise<T>): Promise<T> {
	const root = await mkdtemp(join(tmpdir(), "pi-agents-md-"));
	const home = join(root, "home");
	const homeSpy = spyOn(os, "homedir").mockReturnValue(home);
	try {
		await mkdir(join(home, ".agents"), { recursive: true });
		return await fn(root, home);
	} finally {
		homeSpy.mockRestore();
		await rm(root, { recursive: true, force: true });
	}
}

describe("load AGENTS.md system prompt extension", () => {
	test("appends only AGENTS.md from the current cwd", async () => {
		await withTempWorkspace(async (root) => {
			const nested = join(root, "packages", "app");
			await mkdir(nested, { recursive: true });
			await writeFile(join(root, "AGENTS.md"), "# Root Rules\n\nUse root guidance.");
			await writeFile(join(root, "packages", "AGENTS.md"), "# Package Rules\n\nUse package guidance.");
			await writeFile(join(nested, "AGENTS.md"), "# App Rules\n\nUse app guidance.");

			const handlers: any[] = [];
			const { default: loadAgentsMd } = await import("../extensions/system-prompt/load-agents-md.ts");

			loadAgentsMd({
				on(eventName: string, handler: any) {
					if (eventName === "before_agent_start") handlers.push(handler);
				},
			} as never);

			expect(handlers).toHaveLength(1);
			const result = await handlers[0]({
				systemPrompt: "Base prompt",
				systemPromptOptions: { cwd: nested },
			});

			expect(result.systemPrompt).toContain("Base prompt");
			expect(result.systemPrompt).toContain(`<project_instructions path="${join(nested, "AGENTS.md")}">`);
			expect(result.systemPrompt).toContain("Use app guidance.");
			expect(result.systemPrompt).not.toContain("Use root guidance.");
			expect(result.systemPrompt).not.toContain("Use package guidance.");
		});
	});

	test("does not append project context when neither global nor cwd AGENTS.md exists", async () => {
		await withTempWorkspace(async (root) => {
			const nested = join(root, "packages", "app");
			await mkdir(nested, { recursive: true });
			await writeFile(join(root, "AGENTS.md"), "# Root Rules\n\nUse root guidance.");

			const handlers: any[] = [];
			const { default: loadAgentsMd } = await import("../extensions/system-prompt/load-agents-md.ts");

			loadAgentsMd({
				on(eventName: string, handler: any) {
					if (eventName === "before_agent_start") handlers.push(handler);
				},
			} as never);

			expect(handlers).toHaveLength(1);
			const result = await handlers[0]({
				systemPrompt: "Base prompt",
				systemPromptOptions: { cwd: nested },
			});

			expect(result).toBeUndefined();
		});
	});

	for (const hasWorkspaceFile of [false, true]) {
		test(hasWorkspaceFile ? "injects global AGENTS.md before workspace AGENTS.md" : "injects global AGENTS.md without a workspace file", async () => {
			await withTempWorkspace(async (root, home) => {
				const globalFile = join(home, ".agents", "AGENTS.md");
				const workspaceFile = join(root, "AGENTS.md");
				await writeFile(globalFile, "# Global Rules\n\nUse global guidance.");
				if (hasWorkspaceFile) await writeFile(workspaceFile, "# Workspace Rules\n\nUse workspace guidance.");

				const handlers: any[] = [];
				const { default: loadAgentsMd } = await import("../extensions/system-prompt/load-agents-md.ts");
				loadAgentsMd({
					on(eventName: string, handler: any) {
						if (eventName === "before_agent_start") handlers.push(handler);
					},
				} as never);

				const result = await handlers[0]({
					systemPrompt: "Base prompt",
					systemPromptOptions: { cwd: root },
				});
				const globalInstructions = `<project_instructions path="${globalFile}">\n# Global Rules\n\nUse global guidance.\n</project_instructions>`;
				const workspaceInstructions = `<project_instructions path="${workspaceFile}">\n# Workspace Rules\n\nUse workspace guidance.\n</project_instructions>`;
				expect(result.systemPrompt).toBe(`Base prompt\n\n<project_context>\n\n${globalInstructions}${hasWorkspaceFile ? `\n\n${workspaceInstructions}` : ""}\n\n</project_context>`);
			});
		});
	}

	test("keeps the first session snapshot when AGENTS.md changes mid-session", async () => {
		await withTempWorkspace(async (root) => {
			await writeFile(join(root, "AGENTS.md"), "# First Rules");

			const handlers: any[] = [];
			const { default: loadAgentsMd } = await import("../extensions/system-prompt/load-agents-md.ts");
			loadAgentsMd({
				on(eventName: string, handler: any) {
					if (eventName === "before_agent_start") handlers.push(handler);
				},
			} as never);

			const event = { systemPrompt: "Base prompt", systemPromptOptions: { cwd: root } };
			const first = await handlers[0](event);

			await writeFile(join(root, "AGENTS.md"), "# Second Rules");
			const second = await handlers[0](event);

			expect(first.systemPrompt).toContain("# First Rules");
			expect(second.systemPrompt).toBe(first.systemPrompt);
		});
	});

	test("default preset loads AGENTS.md after the simplified system prompt", async () => {
		const preset = JSON.parse(await readFile(resolve("extensions/entrypoints/default-preset.json"), "utf8"));

		expect(preset.extensions).toEqual([
			"../system-prompt/simplify-system-prompt.ts",
			"../system-prompt/load-agents-md.ts",
			"../interaction/interaction.ts",
			"../cache/anthropic-cache-keepalive.ts",
			"../code/code.ts",
			"../tool-policy/noninteractive-git-editor.ts",
			"../tool-output/tool-output-limiter.ts",
			"../session/auto-session-name.ts",
			"../agent-development/prompt-skills.ts",
			"../pi-framework/pi-framework-knowledge.ts",
		]);
	});
});
