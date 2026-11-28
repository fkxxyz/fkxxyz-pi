import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

describe("code methodology extension", () => {
	test("loads focused methodology extensions", async () => {
		const source = await readFile(resolve("extensions/code/methodology/methodology.ts"), "utf8");

		expect(source).toContain('await load("./brainstorming.ts");');
		expect(source).toContain('await load("./project-standards.ts");');
	});

	test("discovers the project standards skill", async () => {
		const handlers: Record<string, () => Promise<{ skillPaths?: string[] }>> = {};
		const { default: loadProjectStandardsSkill } = await import("../extensions/code/methodology/project-standards.ts");

		loadProjectStandardsSkill({
			on(event: string, handler: () => Promise<{ skillPaths?: string[] }>) {
				handlers[event] = handler;
			},
		} as never);

		const result = await handlers.resources_discover();

		expect(result.skillPaths).toEqual([resolve("skills/cclover-project-standards")]);
		expect(existsSync(resolve("skills/cclover-project-standards/SKILL.md"))).toBe(true);
	});

	test("discovers brainstorming skills", async () => {
		const handlers: Record<string, () => Promise<{ skillPaths?: string[] }>> = {};
		const { default: loadBrainstormingSkills } = await import("../extensions/code/methodology/brainstorming.ts");

		loadBrainstormingSkills({
			on(event: string, handler: () => Promise<{ skillPaths?: string[] }>) {
				handlers[event] = handler;
			},
		} as never);

		const result = await handlers.resources_discover();

		expect(result.skillPaths).toEqual([
			resolve("skills/cclover/brainstorming"),
			resolve("skills/cclover/brainstorming-complete"),
		]);
	});
});
