import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const AGENTS_FILE_NAME = "AGENTS.md";

function getCwd(event: { systemPromptOptions?: { cwd?: string } }): string {
	return event.systemPromptOptions?.cwd ? resolve(event.systemPromptOptions.cwd) : process.cwd();
}

function getAgentsFile(cwd: string): string | undefined {
	const candidate = join(resolve(cwd), AGENTS_FILE_NAME);
	return existsSync(candidate) ? candidate : undefined;
}

function formatAgentsMd(path: string): string {
	const content = readFileSync(path, "utf8").trim();
	return `<project_instructions path="${path}">\n${content}\n</project_instructions>`;
}

export default function loadAgentsMd(pi: ExtensionAPI) {
	// Snapshot per session: the rendered block stays byte-identical across turns, so an
	// AGENTS.md edit never rewrites the cached prompt prefix mid-session. Edits apply on
	// /reload or the next session, once.
	let projectContext: string | null | undefined;

	pi.on("session_start", async () => {
		projectContext = undefined;
	});

	pi.on("before_agent_start", async (event) => {
		projectContext ??= buildProjectContext(getCwd(event)) ?? null;
		if (!projectContext) return;

		return {
			systemPrompt: `${event.systemPrompt}\n\n${projectContext}`,
		};
	});
}

function buildProjectContext(cwd: string): string | undefined {
	const agentsFiles = [getAgentsFile(join(homedir(), ".agents")), getAgentsFile(cwd)].filter(
		(path): path is string => path !== undefined,
	);
	if (agentsFiles.length === 0) return undefined;

	const instructions = [...new Set(agentsFiles)].map(formatAgentsMd).join("\n\n");
	return `<project_context>\n\n${instructions}\n\n</project_context>`;
}
