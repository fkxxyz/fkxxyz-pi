import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

describe("yggdrasil entrypoint", () => {
	test("keeps one top-level entrypoint with exactly two child extensions", async () => {
		const source = await readFile(resolve("extensions/entrypoints/yggdrasil.ts"), "utf8");

		expect(source.match(/await load\(/g)).toHaveLength(2);
		expect(source).toContain('await load("./yggdrasil-other.ts");');
		expect(source).toContain('await load("/home/fkxxyz/pro/fkxxyz/cclover-yggdrasil/adapters/pi/entrypoint/index.ts");');
		expect(source).not.toContain('await load("../system-prompt/simplify-system-prompt.ts");');
		expect(source).not.toContain('await load("../interaction/interaction.ts");');
	});

	test("keeps the non-Cclover extensions in the other child", async () => {
		const source = await readFile(resolve("extensions/entrypoints/yggdrasil-other.ts"), "utf8");

		expect(source).toContain('await load("../system-prompt/simplify-system-prompt.ts");');
		expect(source).toContain('await load("../cache/anthropic-cache-keepalive.ts");');
		expect(source).not.toContain("../system-prompt/load-agents-md.ts");
		expect(source).toContain('await load("../interaction/interaction.ts");');
		expect(source).toContain('await load("../code/tools/tools.ts");');
		expect(source).toContain('await load("../code/methodology/brainstorming.ts");');
		expect(source).toContain('await load("../code/research/research.ts");');
		expect(source).toContain('await load("../code/frontend/frontend.ts");');
		expect(source).toContain('await load("../code/environment/environment.ts");');
		expect(source).toContain('await load("../tool-output/tool-output-limiter.ts");');
		expect(source).toContain('await load("../session/auto-session-name.ts");');
		expect(source).not.toContain("../agent-development/prompt-skills.ts");
		expect(source).toContain('await load("../pi-framework/pi-framework-knowledge.ts");');

		expect(source).not.toContain("../skills/thinking-methodology.ts");
		expect(source).not.toContain("../code/code.ts");
		expect(source).not.toContain("../code/agents/agents.ts");
		expect(source).not.toContain("/home/fkxxyz/pro/fkxxyz/cclover-yggdrasil/adapters/pi/entrypoint/index.ts");
	});
});
