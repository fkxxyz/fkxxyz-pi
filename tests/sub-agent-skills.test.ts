import { describe, expect, mock, test } from "bun:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { captureForkCache } from "../extensions/code/agents/fork-cache.ts";

const sessionManagerCalls: string[] = [];
let createdSessionManager: any;
let toolDefinitions: any[] = [];
let lastSessionManager: any;
let lastResourceLoaderOptions: any;
let lastCreateAgentSessionOptions: any;
let nextChildSessionFile: string | undefined;
let openedSessionFiles: string[] = [];
let sessionStartHandlers: any[] = [];
let beforeProviderRequestHandlers: any[] = [];
let promptedTexts: string[] = [];
let setModelCalls: any[] = [];
let setThinkingLevelCalls: any[] = [];
let childSessionEventHandlers: any[] = [];
let lastChildSession: any;
let childBindExtensionCalls: any[] = [];
let nextSessionStreaming = false;
let nextPromptBlocker: Promise<void> | undefined;
let resolveNextPromptBlocker: (() => void) | undefined;

function makeChildSessionManager(kind: string, sessionFile?: string) {
	// The child's id follows its session file name, as pi's does; the fixed default only stands in when a test names no file.
	const header = { type: "session", version: 3, id: sessionFile?.match(/_([0-9a-f-]{36})\.jsonl$/)?.[1] ?? "019f5262-95f7-7785-bccc-150b1c6295c0", timestamp: "2026-07-12T00:00:00.000Z", cwd: tmpdir() };
	const fileEntries: any[] = [header];
	let leafId: string | null = null;
	function appendEntry(entry: any) {
		fileEntries.push(entry);
		leafId = entry.id;
		return entry.id;
	}
	return {
		kind,
		appendSessionInfo(name: string) {
			sessionManagerCalls.push(`${kind}:appendSessionInfo`);
			return appendEntry({ type: "session_info", id: `${kind}-session-info`, parentId: leafId, timestamp: "2026-07-12T00:00:01.000Z", name });
		},
		appendCustomEntry(_type: string, data: unknown) {
			sessionManagerCalls.push(`${kind}:appendCustomEntry:${JSON.stringify(data)}`);
			return appendEntry({ type: "custom", customType: _type, data, id: `${kind}-custom`, parentId: leafId, timestamp: "2026-07-12T00:00:02.000Z" });
		},
		getEntries() {
			return fileEntries.filter((entry) => entry.type !== "session");
		},
		getHeader() {
			return header;
		},
		getSessionFile() {
			return sessionFile ?? `/tmp/${kind}/2026-07-12T00-00-00-000Z_019f5262-95f7-7785-bccc-150b1c6295c0.jsonl`;
		},
		getSessionDir() {
			return this.getSessionFile()?.replace(/\/[^/]+$/, "");
		},
		getCwd() {
			return tmpdir();
		},
	};
}

mock.module("@earendil-works/pi-coding-agent", () => ({
	createAgentSession: async (options: any) => {
		lastSessionManager = options.sessionManager;
		lastCreateAgentSessionOptions = options;
		const session: any = {
			model: options.model,
			thinkingLevel: options.thinkingLevel,
			messages: [{ role: "assistant", content: [{ type: "text", text: "done" }] }],
			sessionManager: options.sessionManager,
			get sessionId() {
				return options.sessionManager.getHeader?.()?.id ?? "019f5262-95f7-7785-bccc-150b1c6295c0";
			},
			get sessionFile() {
				return options.sessionManager.getSessionFile?.();
			},
			get isStreaming() {
				return nextSessionStreaming;
			},
			isCompacting: false,
			isBashRunning: false,
			autoCompactionEnabled: false,
			autoRetryEnabled: false,
			pendingMessageCount: 0,
			agent: {
				state: { systemPrompt: "child system", thinkingLevel: options.thinkingLevel ?? "off" },
				streamFunction: () => undefined,
				onPayload: async (payload: any) => payload,
			},
			subscribe(handler: any) {
				childSessionEventHandlers.push(handler);
				return () => undefined;
			},
			bindExtensions(bindings: any) {
				childBindExtensionCalls.push(bindings);
			},
			async prompt(text: string) {
				promptedTexts.push(text);
				for (const handler of childSessionEventHandlers) {
					handler({
						type: "message_update",
						message: { role: "assistant", content: [{ type: "text", text: "streaming partial" }] },
						assistantMessageEvent: { type: "text_delta", delta: "streaming partial" },
					});
				}
				if (nextPromptBlocker) await nextPromptBlocker;
			},
			async setModel(model: any) {
				setModelCalls.push(model);
				session.model = model;
			},
			setThinkingLevel(level: any) {
				setThinkingLevelCalls.push(level);
				session.thinkingLevel = level;
			},
			async abort() {},
			dispose() {},
			getContextUsage: () => null,
			getSteeringMessages: () => [],
			getFollowUpMessages: () => [],
		};
		lastChildSession = session;
		return {
			session,
		};
	},
	DefaultResourceLoader: class {
		options: any;
		constructor(options: any) {
			this.options = options;
			lastResourceLoaderOptions = options;
		}
		async reload() {}
	},
	getAgentDir: () => "/tmp/pi-agent-dir",
	initTheme: () => undefined,
	SessionManager: {
		create: () => {
			createdSessionManager = makeChildSessionManager("create", nextChildSessionFile);
			nextChildSessionFile = undefined;
			return createdSessionManager;
		},
		open: (path: string) => {
			openedSessionFiles.push(path);
			sessionManagerCalls.push(`open:${path}`);
			return makeChildSessionManager("open", path);
		},
		forkFrom: (source: string, target: string) => {
			sessionManagerCalls.push(`forkFrom:${source}:${target}`);
			return makeChildSessionManager("forkFrom");
		},
	},
}));

mock.module("@earendil-works/pi-ai", () => ({
	StringEnum: (values: readonly string[]) => values,
}));

mock.module("typebox", () => ({
	Type: {
		Array: (schema: unknown, options?: Record<string, unknown>) => ({ schema, ...options }),
		Boolean: (schema: unknown) => schema,
		Object: (schema: unknown) => schema,
		Optional: (schema: unknown) => ({ ...(schema as Record<string, unknown>), optional: true }),
		String: (schema: unknown) => schema,
	},
}));

async function loadSubAgentExtension(activeTools: string[] = []) {
	toolDefinitions = [];
	sessionStartHandlers = [];
	beforeProviderRequestHandlers = [];
	openedSessionFiles = [];
	promptedTexts = [];
	setModelCalls = [];
	setThinkingLevelCalls = [];
	childSessionEventHandlers = [];
	lastChildSession = undefined;
	childBindExtensionCalls = [];
	nextChildSessionFile = undefined;
	nextSessionStreaming = false;
	nextPromptBlocker = undefined;
	resolveNextPromptBlocker = undefined;
	delete (globalThis as any).__piSessions;
	const { default: subAgentExtension } = await import("../extensions/code/agents/sub-agent.ts");
	await subAgentExtension({
		on(eventName: string, handler: any) {
			if (eventName === "session_start") sessionStartHandlers.push(handler);
			if (eventName === "before_provider_request") beforeProviderRequestHandlers.push(handler);
		},
		registerTool(definition: any) {
			toolDefinitions.push(definition);
		},
		getThinkingLevel: () => undefined,
		getActiveTools: () => activeTools,
	} as never);
	return toolDefinitions.find((tool) => tool.name === "sub_agent");
}

function latestSubAgentTool() {
	return [...toolDefinitions].reverse().find((tool) => tool.name === "sub_agent");
}

describe("sub_agent agents.ts project catalog", () => {
	test("refreshes available agent descriptions from session cwd instead of process cwd", async () => {
		const projectDir = join(tmpdir(), `pi-sub-agent-session-cwd-${Date.now()}`);
		await mkdir(join(projectDir, ".pi"), { recursive: true });
		await writeFile(join(projectDir, ".pi", "agents.ts"), `
export default {
  helper: {
    description: "Session cwd helper",
    systemPrompt: "helper prompt"
  }
};
`);

		const originalCwd = process.cwd();
		try {
			process.chdir("/tmp");
			await loadSubAgentExtension();
			expect(latestSubAgentTool().description).not.toContain("helper: Session cwd helper");
			expect(sessionStartHandlers).toHaveLength(1);

			await sessionStartHandlers[0]({ type: "session_start", reason: "new" }, { cwd: projectDir });

			expect(latestSubAgentTool().description).toContain("Agents this tool can start or continue as child sessions:");
			expect(latestSubAgentTool().description).not.toContain("\nAvailable agents:");
			expect(latestSubAgentTool().description).toContain("helper: Session cwd helper");
			expect(latestSubAgentTool().parameters.agent.description).toContain("Available named agents: helper");
		} finally {
			process.chdir(originalCwd);
			await rm(projectDir, { recursive: true, force: true });
		}
	});

	test("binds child extensions and does not use parent active tools as a child allowlist", async () => {
		lastCreateAgentSessionOptions = undefined;
		childBindExtensionCalls = [];
		const tool = await loadSubAgentExtension(["read", "bash", "edit", "write"]);

		await tool.execute(
			"call-child-runtime",
			{ prompt: "do work", run_in_background: false },
			undefined,
			undefined,
			{ cwd: process.cwd(), sessionManager: { getSessionFile: () => undefined } },
		);

		expect(lastCreateAgentSessionOptions.tools).toBeUndefined();
		expect(childBindExtensionCalls).toHaveLength(1);
	});

	test("omitted agent inherits parent effective system prompt", async () => {
		lastResourceLoaderOptions = undefined;
		const tool = await loadSubAgentExtension();
		await tool.execute(
			"call-default-inherit-parent",
			{ prompt: "do work", run_in_background: false },
			undefined,
			undefined,
			{
				cwd: process.cwd(),
				getSystemPrompt: () => "parent effective system prompt",
				sessionManager: { getSessionFile: () => undefined },
			},
		);

		expect(lastResourceLoaderOptions.systemPromptOverride("child base prompt")).toBe("parent effective system prompt");
		const appended = lastResourceLoaderOptions.appendSystemPromptOverride([]).join("\n");
		expect(appended).toContain('delegated recursive sub-agent "sub-agent"');
		expect(appended).not.toContain("parent effective system prompt");
	});

	test("loads systemPromptFile relative to agents.ts", async () => {
		lastResourceLoaderOptions = undefined;
		const projectDir = join(tmpdir(), `pi-sub-agent-file-${Date.now()}`);
		await mkdir(join(projectDir, ".pi", "prompts"), { recursive: true });
		await writeFile(join(projectDir, ".pi", "prompts", "helper.md"), "file prompt");
		await writeFile(join(projectDir, ".pi", "agents.ts"), `
export default {
  helper: {
    description: "File helper",
    systemPromptFile: "./prompts/helper.md"
  }
};
`);

		try {
			const tool = await loadSubAgentExtension();
			const result = await tool.execute(
				"call-file-agent",
				{ prompt: "do work", agent: "helper", project_path: projectDir, run_in_background: false },
				undefined,
				undefined,
				{ cwd: process.cwd(), sessionManager: { getSessionFile: () => undefined } },
			);

			expect(JSON.parse(result.content[0].text)).toEqual({ session_id: expect.any(String), response: "done" });
			expect(promptedTexts).toEqual(["do work"]);
			const appended = lastResourceLoaderOptions.appendSystemPromptOverride([]).join("\n");
			expect(appended).toContain("file prompt");
		} finally {
			await rm(projectDir, { recursive: true, force: true });
		}
	});

	test("loads systemPromptFiles relative to agents.ts in order", async () => {
		lastResourceLoaderOptions = undefined;
		const projectDir = join(tmpdir(), `pi-sub-agent-files-${Date.now()}`);
		await mkdir(join(projectDir, ".pi", "prompts"), { recursive: true });
		await writeFile(join(projectDir, ".pi", "prompts", "one.md"), "first prompt");
		await writeFile(join(projectDir, ".pi", "prompts", "two.md"), "second prompt");
		await writeFile(join(projectDir, ".pi", "agents.ts"), `
export default {
  helper: {
    description: "File helper",
    systemPromptFiles: ["./prompts/one.md", "./prompts/two.md"]
  }
};
`);

		try {
			const tool = await loadSubAgentExtension();
			const result = await tool.execute(
				"call-files-agent",
				{ prompt: "do work", agent: "helper", project_path: projectDir, run_in_background: false },
				undefined,
				undefined,
				{ cwd: process.cwd(), sessionManager: { getSessionFile: () => undefined } },
			);

			expect(JSON.parse(result.content[0].text)).toEqual({ session_id: expect.any(String), response: "done" });
			const appended = lastResourceLoaderOptions.appendSystemPromptOverride([]).join("\n");
			expect(appended).toContain("first prompt\n\nsecond prompt");
		} finally {
			await rm(projectDir, { recursive: true, force: true });
		}
	});

	test("loads systemPromptScript stdout relative to agents.ts", async () => {
		lastResourceLoaderOptions = undefined;
		const projectDir = join(tmpdir(), `pi-sub-agent-script-${Date.now()}`);
		await mkdir(join(projectDir, ".pi", "prompts"), { recursive: true });
		await writeFile(join(projectDir, ".pi", "prompts", "dynamic.txt"), "script prompt from cwd");
		await writeFile(join(projectDir, ".pi", "dynamic-prompt.ts"), `
const text = await Bun.file("./prompts/dynamic.txt").text();
process.stdout.write(text);
`);
		await writeFile(join(projectDir, ".pi", "agents.ts"), `
export default {
  helper: {
    description: "Script helper",
    systemPromptScript: "./dynamic-prompt.ts"
  }
};
`);

		try {
			const tool = await loadSubAgentExtension();
			const result = await tool.execute(
				"call-script-agent",
				{ prompt: "do work", agent: "helper", project_path: projectDir, run_in_background: false },
				undefined,
				undefined,
				{ cwd: process.cwd(), sessionManager: { getSessionFile: () => undefined } },
			);

			expect(JSON.parse(result.content[0].text)).toEqual({ session_id: expect.any(String), response: "done" });
			const appended = lastResourceLoaderOptions.appendSystemPromptOverride([]).join("\n");
			expect(appended).toContain("script prompt from cwd");
		} finally {
			await rm(projectDir, { recursive: true, force: true });
		}
	});

	test("loads nested agents.ts catalog format without treating mainAgent as an agent", async () => {
		lastResourceLoaderOptions = undefined;
		const projectDir = join(tmpdir(), `pi-sub-agent-nested-catalog-${Date.now()}`);
		await mkdir(join(projectDir, ".pi"), { recursive: true });
		await writeFile(join(projectDir, ".pi", "agents.ts"), `
export default {
  mainAgent: "main",
  agents: {
    main: {
      description: "Main coordinator",
      systemPrompt: "main prompt"
    },
    helper: {
      description: "Nested helper",
      systemPrompt: "nested helper prompt"
    }
  }
};
`);

		const originalCwd = process.cwd();
		try {
			process.chdir(projectDir);
			await loadSubAgentExtension();
			await sessionStartHandlers[0]({ type: "session_start", reason: "new" }, { cwd: projectDir });
			const tool = latestSubAgentTool();
			process.chdir(originalCwd);
			expect(tool.description).toContain("helper: Nested helper");
			expect(tool.description).not.toContain("main: Main coordinator");
			expect(tool.description).not.toContain("mainAgent");

			await tool.execute(
				"call-nested-agent",
				{ prompt: "do work", agent: "helper", project_path: projectDir, run_in_background: false },
				undefined,
				undefined,
				{ cwd: process.cwd(), sessionManager: { getSessionFile: () => undefined } },
			);

			const appended = lastResourceLoaderOptions.appendSystemPromptOverride([]).join("\n");
			expect(appended).toContain('agent="helper"');
			expect(appended).toContain("nested helper prompt");
			expect(appended).not.toContain("main prompt");
		} finally {
			process.chdir(originalCwd);
			await rm(projectDir, { recursive: true, force: true });
		}
	});

	test("loads dynamically generated agents.ts catalog", async () => {
		lastResourceLoaderOptions = undefined;
		const projectDir = join(tmpdir(), `pi-sub-agent-dynamic-catalog-${Date.now()}`);
		await mkdir(join(projectDir, ".pi"), { recursive: true });
		await writeFile(join(projectDir, ".pi", "agents.ts"), `
export default function defineAgents(ctx) {
  return {
    mainAgent: "main",
    agents: {
      main: {
        description: "Dynamic main",
        systemPrompt: "dynamic main prompt"
      },
      helper: {
        description: "Dynamic helper from " + ctx.scope,
        systemPrompt: "dynamic helper prompt from " + ctx.baseDir
      }
    }
  };
}
`);

		try {
			await loadSubAgentExtension();
			await sessionStartHandlers[0]({ type: "session_start", reason: "new" }, { cwd: projectDir });
			const tool = latestSubAgentTool();

			expect(tool.description).toContain("helper: Dynamic helper from project");
			expect(tool.description).not.toContain("main: Dynamic main");

			await tool.execute(
				"call-dynamic-agent",
				{ prompt: "do work", agent: "helper", project_path: projectDir, run_in_background: false },
				undefined,
				undefined,
				{ cwd: process.cwd(), sessionManager: { getSessionFile: () => undefined } },
			);

			const appended = lastResourceLoaderOptions.appendSystemPromptOverride([]).join("\n");
			expect(appended).toContain("dynamic helper prompt from " + join(projectDir, ".pi"));
		} finally {
			await rm(projectDir, { recursive: true, force: true });
		}
	});

	test("filters the main agent runtime extension from child resource loaders", async () => {
		lastResourceLoaderOptions = undefined;
		const projectDir = join(tmpdir(), `pi-sub-agent-filter-runtime-${Date.now()}`);
		await mkdir(join(projectDir, ".pi"), { recursive: true });
		await writeFile(join(projectDir, ".pi", "agents.ts"), `
export default {
  helper: {
    description: "Project helper agent",
    systemPrompt: "helper prompt"
  }
};
`);

		try {
			const tool = await loadSubAgentExtension();
			await tool.execute(
				"call-filter-runtime",
				{ prompt: "do work", agent: "helper", project_path: projectDir, run_in_background: false },
				undefined,
				undefined,
				{ cwd: process.cwd(), sessionManager: { getSessionFile: () => undefined } },
			);

			const agentRuntimeExtension = {
				path: "../../../extensions/code/agents/agent-runtime.ts",
				resolvedPath: resolve("extensions/code/agents/agent-runtime.ts"),
			};
			const otherExtension = {
				path: "../../../extensions/tool-policy/disable-basic-tools.ts",
				resolvedPath: resolve("extensions/tool-policy/disable-basic-tools.ts"),
			};

			const filtered = lastResourceLoaderOptions.extensionsOverride({
				extensions: [agentRuntimeExtension, otherExtension],
				errors: [],
				runtime: {},
			});

			expect(filtered.extensions).toEqual([otherExtension]);
		} finally {
			await rm(projectDir, { recursive: true, force: true });
		}
	});

	test("uses workspace agent cwd without injecting agent-specific prompt", async () => {
		lastResourceLoaderOptions = undefined;
		const projectDir = join(tmpdir(), `pi-sub-agent-workspace-project-${Date.now()}`);
		const workspaceDir = join(tmpdir(), `pi-sub-agent-workspace-target-${Date.now()}`);
		await mkdir(join(projectDir, ".pi"), { recursive: true });
		await mkdir(workspaceDir, { recursive: true });
		await writeFile(join(projectDir, ".pi", "agents.ts"), `
export default {
	mainAgent: "helper",
  agents: {
    helper: {
      description: "Workspace helper",
      workspace: ${JSON.stringify(workspaceDir)}
    }
  }
};
`);

		try {
			const tool = await loadSubAgentExtension();
			await tool.execute(
				"call-workspace-agent",
				{ prompt: "do work", agent: "helper", project_path: projectDir, run_in_background: false },
				undefined,
				undefined,
				{ cwd: process.cwd(), sessionManager: { getSessionFile: () => undefined } },
			);

			expect(lastResourceLoaderOptions.cwd).toBe(workspaceDir);
			expect(lastCreateAgentSessionOptions.tools).toBeUndefined();
			const appended = lastResourceLoaderOptions.appendSystemPromptOverride([]).join("\n");
			expect(appended).toContain('delegated recursive sub-agent "helper"');
			expect(appended).not.toContain("<sub_agent_instructions");
		} finally {
			await rm(projectDir, { recursive: true, force: true });
			await rm(workspaceDir, { recursive: true, force: true });
		}
	});

	test("treats agent=generic as explicit generic isolated sub-agent", async () => {
		lastResourceLoaderOptions = undefined;
		const projectDir = join(tmpdir(), `pi-sub-agent-generic-${Date.now()}`);
		await mkdir(join(projectDir, ".pi"), { recursive: true });
		await writeFile(join(projectDir, ".pi", "agents.ts"), `
export default {
  helper: {
    description: "Project helper agent",
    systemPrompt: "helper prompt"
  },
  generic: {
    description: "Should be shadowed by reserved generic mode",
    systemPrompt: "generic named prompt"
  }
};
`);

		try {
			const tool = await loadSubAgentExtension();
			const result = await tool.execute(
				"call-generic-agent",
				{ prompt: "do work", agent: "generic", project_path: projectDir, run_in_background: false },
				undefined,
				undefined,
				{ cwd: process.cwd(), getSystemPrompt: () => "parent effective system prompt", sessionManager: { getSessionFile: () => undefined } },
			);

			expect(JSON.parse(result.content[0].text)).toEqual({ session_id: expect.any(String), response: "done" });
			expect(lastResourceLoaderOptions.systemPromptOverride?.("child base prompt") ?? "child base prompt").toBe("child base prompt");
			const appended = lastResourceLoaderOptions.appendSystemPromptOverride([]).join("\n");
			expect(appended).toContain('delegated recursive sub-agent "sub-agent"');
			expect(appended).not.toContain("<sub_agent_instructions");
			expect(appended).not.toContain("generic named prompt");
			expect(sessionManagerCalls.some((call) => call.includes('"agent":null'))).toBe(true);
		} finally {
			await rm(projectDir, { recursive: true, force: true });
		}
	});

	test("loads project agents.ts descriptions and inline system prompts", async () => {
		lastResourceLoaderOptions = undefined;
		const projectDir = join(tmpdir(), `pi-sub-agent-project-${Date.now()}`);
		await mkdir(join(projectDir, ".pi"), { recursive: true });
		await writeFile(join(projectDir, ".pi", "agents.ts"), `
export default {
  helper: {
    description: "Project helper agent",
    systemPrompt: "You are a project helper."
  }
};
`);

		const originalCwd = process.cwd();
		try {
			process.chdir(projectDir);
			await loadSubAgentExtension();
			await sessionStartHandlers[0]({ type: "session_start", reason: "new" }, { cwd: projectDir });
			const tool = latestSubAgentTool();
			expect(tool.description).toContain("helper: Project helper agent");

			const result = await tool.execute(
				"call-project-agent",
				{ prompt: "do work", agent: "helper", project_path: projectDir, run_in_background: false },
				undefined,
				undefined,
				{ cwd: process.cwd(), sessionManager: { getSessionFile: () => undefined } },
			);

			expect(JSON.parse(result.content[0].text)).toEqual({ session_id: expect.any(String), response: "done" });
			const appended = lastResourceLoaderOptions.appendSystemPromptOverride([]).join("\n");
			expect(appended).toContain('<sub_agent_instructions agent="helper"');
			expect(appended).toContain("You are a project helper.");
		} finally {
			process.chdir(originalCwd);
			await rm(projectDir, { recursive: true, force: true });
		}
	});

	test("describes delegation, fork, reference_docs, and continuation boundaries", async () => {
		const tool = await loadSubAgentExtension();

		expect(tool.description).toContain("Prefer delegation when a task is independently executable");
		expect(tool.description).toContain("Keep work in the parent only when delegation would clearly add coordination cost without benefit");
		expect(tool.description).not.toContain("Do not delegate merely because a task exists");
		expect(tool.description).toContain("Omit \"agent\" for ordinary isolated delegation");
		expect(tool.description).toContain("Use agent=\"generic\"");
		expect(tool.description).not.toContain("Available agents from");
		expect(tool.description).not.toContain("Named agents are loaded");
		expect(tool.description).not.toContain("shallow-merge");
		expect(tool.description).not.toContain("no parent/named agent prompt injection");
		expect(tool.description).toContain("Use agent=\"fork\" when inherited conversation context is materially needed");
		expect(tool.description).toContain("Include relevant parent-session goals, decisions, constraints, and findings needed to judge and complete the delegated task");
		expect(tool.description).toContain("Fork is a context-inheritance mode, not a specialized worker");
		expect(tool.description).toContain("reference_docs and fork are independent: fork transfers conversation history");
		expect(tool.description).toContain("Use existing_session_id only to continue the same child session");
		expect(tool.description).toContain("Do not provide project_path or agent with existing_session_id");
		expect(tool.description).toContain("relative reference_docs paths resolve against that existing session's project path");
		expect(tool.promptGuidelines).toContain("Prefer sub_agent for independently executable work with clear payoff: parallelism, isolation, specialized behavior, independent review, context preservation, or filtering noisy output.");
		expect(tool.parameters.prompt.description).toContain("for fork or existing_session_id, provide the incremental follow-up task");
		expect(tool.parameters.prompt.optional).toBeUndefined();
		expect(tool.parameters.agent.optional).toBe(true);
		expect(tool.parameters.run_in_background.optional).toBe(true);
		expect(tool.parameters.existing_session_id.optional).toBe(true);
		expect(tool.parameters.project_path.optional).toBe(true);
		expect(tool.parameters.reference_docs.optional).toBe(true);
		expect(tool.parameters.agent.description).toContain("Role or context mode for a new sub-agent session");
		expect(tool.parameters.agent.description).toContain("Omit for ordinary isolated delegation");
		expect(tool.parameters.agent.description).toContain("Use a named agent when its description clearly matches the task");
		expect(tool.parameters.agent.description).toContain("Use \"generic\" for a neutral helper");
		expect(tool.parameters.agent.description).toContain("Use \"fork\" when inherited conversation context is materially needed");
		expect(tool.parameters.agent.description).toContain("Do not provide with existing_session_id");
		expect(tool.parameters.agent.description).not.toContain("prompt injection");
		expect(tool.parameters.agent.description).not.toContain("takes precedence");
		expect(tool.parameters.project_path.description).toContain("Do not provide project_path with existing_session_id");
		expect(tool.parameters.existing_session_id.description).toContain("Use only to continue, refine, follow up, or correct work");
		expect(tool.parameters.reference_docs.description).toContain("paths are much shorter, faster, or more accurate");
		expect(tool.parameters.reference_docs.description).toContain("existing session's original project path");
	});

	test("rejects project_path and agent when continuing an existing session", async () => {
		const tool = await loadSubAgentExtension();
		const created = await tool.execute(
			"call-create",
			{ prompt: "start", run_in_background: false },
			undefined,
			undefined,
			{ cwd: process.cwd(), sessionManager: { getSessionFile: () => undefined } },
		);
		const sessionID = JSON.parse(created.content[0].text).session_id;

		const withProjectPath = await tool.execute(
			"call-continue-project",
			{ prompt: "continue", existing_session_id: sessionID, project_path: tmpdir(), run_in_background: false },
			undefined,
			undefined,
			{ cwd: process.cwd(), sessionManager: { getSessionFile: () => undefined } },
		);
		expect(JSON.parse(withProjectPath.content[0].text)).toEqual({
			session_id: sessionID,
			error: "project_path cannot be used with existing_session_id; continuing an existing sub-agent keeps its original project context. To use a different project, omit existing_session_id and create a new sub-agent session.",
		});

		const withAgent = await tool.execute(
			"call-continue-agent",
			{ prompt: "continue", existing_session_id: sessionID, agent: "fork", run_in_background: false },
			undefined,
			undefined,
			{ cwd: process.cwd(), sessionManager: { getSessionFile: () => undefined } },
		);
		expect(JSON.parse(withAgent.content[0].text)).toEqual({
			session_id: sessionID,
			error: "agent cannot be used with existing_session_id; continuing an existing sub-agent keeps its original agent identity and fork/isolated mode. To use a different agent or mode, omit existing_session_id and create a new sub-agent session.",
		});
	});

	test("syncs live existing sub-agent sessions to the current parent model before continuing", async () => {
		const tool = await loadSubAgentExtension();
		const firstModel = { provider: "test", id: "model-a" };
		const nextModel = { provider: "test", id: "model-b" };

		const created = await tool.execute(
			"call-create-model-a",
			{ prompt: "start", run_in_background: false },
			undefined,
			undefined,
			{ cwd: process.cwd(), model: firstModel, sessionManager: { getSessionFile: () => undefined } },
		);
		const sessionID = JSON.parse(created.content[0].text).session_id;

		await tool.execute(
			"call-continue-model-b",
			{ prompt: "continue", existing_session_id: sessionID, run_in_background: false },
			undefined,
			undefined,
			{ cwd: process.cwd(), model: nextModel, sessionManager: { getSessionFile: () => undefined } },
		);

		expect(setModelCalls).toEqual([nextModel]);
		expect(promptedTexts).toEqual(["start", "continue"]);
	});

	test("streams child session progress through the parent tool onUpdate callback", async () => {
		const tool = await loadSubAgentExtension();
		const updates: any[] = [];

		await tool.execute(
			"call-stream-progress",
			{ prompt: "start", run_in_background: false },
			undefined,
			(update: any) => updates.push(update),
			{ cwd: process.cwd(), sessionManager: { getSessionFile: () => undefined } },
		);

		expect(updates.length).toBeGreaterThan(0);
		expect(updates.at(-1).details.partial_content).toBe("streaming partial");
	});

	test("returns compact stateless session ids from persisted session file names", async () => {
		const tool = await loadSubAgentExtension();
		const projectDir = join(tmpdir(), `pi-sub-agent-short-id-${Date.now()}`);
		const sessionDirName = `--${resolve(projectDir).replace(/^[\\/]/, "").replace(/[\\/:]/g, "-")}--`;
		const sessionFile = join(tmpdir(), "pi-agent", "sessions", sessionDirName, "2026-07-12T00-00-00-000Z_019f5262-95f7-7785-bccc-150b1c6295c0.jsonl");
		nextChildSessionFile = sessionFile;

		const result = await tool.execute(
			"call-short-id",
			{ prompt: "start", project_path: projectDir, run_in_background: false },
			undefined,
			undefined,
			{ cwd: projectDir, sessionManager: { getSessionFile: () => undefined } },
		);

		const payload = JSON.parse(result.content[0].text);
		const expectedTime = (Date.parse("2026-07-12T00:00:00.000Z") - Date.UTC(2000, 0, 1)).toString(36);
		expect(payload.session_id).toBe(`${expectedTime}_1c6295c0`);
		expect(payload.session_id.length).toBeLessThanOrEqual(18);
	});

	test("materializes new sub-agent session files before the first assistant response", async () => {
		const tool = await loadSubAgentExtension();
		const projectDir = join(tmpdir(), `pi-sub-agent-materialize-${Date.now()}`);
		const sessionFile = join(projectDir, ".pi-agent", "sessions", "2026-07-12T00-00-00-000Z_019f5262-95f7-7785-bccc-150b1c6295c0.jsonl");
		nextChildSessionFile = sessionFile;

		try {
			const result = await tool.execute(
				"call-materialize",
				{ prompt: "start", project_path: projectDir, run_in_background: true },
				undefined,
				undefined,
				{ cwd: projectDir, sessionManager: { getSessionFile: () => undefined } },
			);

			expect(JSON.parse(result.content[0].text).session_file).toBe(sessionFile);
			expect(existsSync(sessionFile)).toBe(true);
			const contents = await readFile(sessionFile, "utf8");
			expect(contents).toContain('"type":"session"');
			expect(contents).toContain('"type":"session_info"');
			expect(contents).toContain('"customType":"sub-agent-metadata"');
			expect(openedSessionFiles).toContain(sessionFile);
			expect(lastSessionManager.kind).toBe("open");
		} finally {
			await rm(projectDir, { recursive: true, force: true });
		}
	});

	test("persists active-agent marker when creating a named sub-agent session", async () => {
		const tool = await loadSubAgentExtension();
		const projectDir = join(tmpdir(), `pi-sub-agent-active-agent-${Date.now()}`);
		const sessionFile = join(projectDir, ".pi-agent", "sessions", "2026-07-12T00-00-00-000Z_019f5262-95f7-7785-bccc-150b1c6295c0.jsonl");
		nextChildSessionFile = sessionFile;
		await mkdir(join(projectDir, ".pi"), { recursive: true });
		await writeFile(join(projectDir, ".pi", "agents.ts"), `
export default {
  helper: {
    description: "Named helper",
    systemPrompt: "helper prompt"
  }
};
`);

		try {
			await tool.execute(
				"call-active-agent-marker",
				{ agent: "helper", prompt: "start", project_path: projectDir, run_in_background: true },
				undefined,
				undefined,
				{ cwd: projectDir, sessionManager: { getSessionFile: () => undefined } },
			);

			const contents = await readFile(sessionFile, "utf8");
			expect(contents).toContain('"customType":"active-agent"');
			expect(contents).toContain('"name":"helper"');
		} finally {
			await rm(projectDir, { recursive: true, force: true });
		}
	});

	test("reopens compact session ids by scanning the parent project session directory before global sessions", async () => {
		const projectDir = join(tmpdir(), `pi-sub-agent-reopen-${Date.now()}`);
		const agentDir = "/tmp/pi-agent-dir";
		const parentSessionDir = join(agentDir, "sessions", `--${resolve(projectDir).replace(/^[\\/]/, "").replace(/[\\/:]/g, "-")}--`);
		const otherSessionDir = join(agentDir, "sessions", "--other-project--");
		const fileName = "2026-07-12T00-00-00-000Z_019f5262-95f7-7785-bccc-150b1c6295c0.jsonl";
		await mkdir(parentSessionDir, { recursive: true });
		await mkdir(otherSessionDir, { recursive: true });
		await writeFile(join(parentSessionDir, fileName), "");
		await writeFile(join(otherSessionDir, fileName), "");

		try {
			const tool = await loadSubAgentExtension();
			const expectedTime = (Date.parse("2026-07-12T00:00:00.000Z") - Date.UTC(2000, 0, 1)).toString(36);
			const sessionID = `${expectedTime}_1c6295c0`;

			const result = await tool.execute(
				"call-reopen",
				{ prompt: "continue", existing_session_id: sessionID, run_in_background: false },
				undefined,
				undefined,
				{ cwd: projectDir, sessionManager: { getSessionFile: () => undefined } },
			);

			expect(JSON.parse(result.content[0].text)).toEqual({ session_id: sessionID, response: "done" });
			expect(openedSessionFiles[0]).toBe(join(parentSessionDir, fileName));
		} finally {
			await rm(join(agentDir, "sessions"), { recursive: true, force: true });
		}
	});

	test("registers running child sessions in the Pi Web live registry and unregisters after completion", async () => {
		const tool = await loadSubAgentExtension();
		const projectDir = join(tmpdir(), `pi-sub-agent-pi-web-live-${Date.now()}`);
		const sessionFile = join(projectDir, ".pi-agent", "sessions", "2026-07-12T00-00-00-000Z_019f5262-95f7-7785-bccc-150b1c6295c0.jsonl");
		nextChildSessionFile = sessionFile;
		nextSessionStreaming = true;
		nextPromptBlocker = new Promise<void>((resolve) => {
			resolveNextPromptBlocker = resolve;
		});

		const { PI_WEB_LIVE_WRAPPER_MEMBERS } = await import("../extensions/code/agents/sub-agent.ts");

		try {
			const result = await tool.execute(
				"call-pi-web-live-registry",
				{ prompt: "start", project_path: projectDir, run_in_background: true },
				undefined,
				undefined,
				{ cwd: projectDir, sessionManager: { getSessionFile: () => undefined } },
			);

			const payload = JSON.parse(result.content[0].text);
			expect(payload.session_file).toBe(sessionFile);

			const registry = (globalThis as any).__piSessions;
			expect(registry).toBeInstanceOf(Map);
			const wrapper = registry.get("019f5262-95f7-7785-bccc-150b1c6295c0");
			expect(wrapper).toBeTruthy();
			expect(wrapper.sessionId).toBe("019f5262-95f7-7785-bccc-150b1c6295c0");
			expect(wrapper.inner).toBe(lastChildSession);
			expect(wrapper.inner.sessionId).toBe(wrapper.sessionId);
			expect(wrapper.inner.sessionManager).toBeTruthy();
			expect(wrapper.sessionFile).toBe(sessionFile);
			expect(wrapper.isAlive()).toBe(true);
			expect(wrapper.isRunning()).toBe(true);
			// pi-web calls each of these on every registry value without a guard; a missing one is a 500.
			for (const member of PI_WEB_LIVE_WRAPPER_MEMBERS) expect(member in wrapper).toBe(true);
			expect(wrapper.cwd).toBeTruthy();
			expect(wrapper.isAwaitingInput()).toBe(false);
			expect(wrapper.hasSuppressedCompletionNotifications()).toBe(true);
			expect(wrapper.evictIfDiskAhead()).toBe(false);
			expect(wrapper.isStreaming).toBe(true);

			const events: any[] = [];
			const unsubscribe = wrapper.onEvent((event: any) => events.push(event));
			for (const handler of childSessionEventHandlers) {
				handler({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "live" }, message: { role: "assistant", content: [{ type: "text", text: "live" }] } });
			}
			expect(events.at(-1)?.type).toBe("message_update");
			unsubscribe();

			expect(await wrapper.send({ type: "get_state" })).toMatchObject({
				sessionId: "019f5262-95f7-7785-bccc-150b1c6295c0",
				sessionFile,
				isStreaming: true,
				isPromptRunning: true,
			});

			nextSessionStreaming = false;
			resolveNextPromptBlocker?.();
			await new Promise((resolve) => setTimeout(resolve, 0));

			expect(registry.has("019f5262-95f7-7785-bccc-150b1c6295c0")).toBe(false);
		} finally {
			resolveNextPromptBlocker?.();
			await rm(projectDir, { recursive: true, force: true });
		}
	});

	test("unregisters a running child session when pi-web shuts the wrapper down", async () => {
		const tool = await loadSubAgentExtension();
		const projectDir = join(tmpdir(), `pi-sub-agent-pi-web-shutdown-${Date.now()}`);
		const childId = "019f5262-95f7-7785-bccc-150b1c6295c0";
		nextChildSessionFile = join(projectDir, ".pi-agent", "sessions", `2026-07-12T00-00-00-000Z_${childId}.jsonl`);
		nextPromptBlocker = new Promise<void>((resolve) => {
			resolveNextPromptBlocker = resolve;
		});

		try {
			await tool.execute(
				"call-pi-web-live-shutdown",
				{ prompt: "start", project_path: projectDir, run_in_background: true },
				undefined,
				undefined,
				{ cwd: projectDir, sessionManager: { getSessionFile: () => undefined } },
			);
			const registry = (globalThis as any).__piSessions;
			const wrapper = registry.get(childId);
			expect(wrapper).toBeTruthy();

			await wrapper.shutdown();

			expect(registry.has(childId)).toBe(false);
			expect(wrapper.isAlive()).toBe(false);
			// Idempotent: pi-web may shut a wrapper down again on process exit.
			await expect(wrapper.shutdown()).resolves.toBeUndefined();
		} finally {
			resolveNextPromptBlocker?.();
			await rm(projectDir, { recursive: true, force: true });
		}
	});

	test("sub_agent_result resolves compact ids through the cached/scanned session index", async () => {
		const projectDir = join(tmpdir(), `pi-sub-agent-result-${Date.now()}`);
		const agentDir = "/tmp/pi-agent-dir";
		const parentSessionDir = join(agentDir, "sessions", `--${resolve(projectDir).replace(/^[\\/]/, "").replace(/[\\/:]/g, "-")}--`);
		const fileName = "2026-07-12T00-00-00-000Z_019f5262-95f7-7785-bccc-150b1c6295c0.jsonl";
		await mkdir(parentSessionDir, { recursive: true });
		await writeFile(join(parentSessionDir, fileName), "");

		try {
			await loadSubAgentExtension();
			const resultTool = toolDefinitions.find((tool) => tool.name === "sub_agent_result");
			const expectedTime = (Date.parse("2026-07-12T00:00:00.000Z") - Date.UTC(2000, 0, 1)).toString(36);
			const sessionID = `${expectedTime}_1c6295c0`;

			const result = await resultTool.execute(
				"call-result",
				{ session_ids: [sessionID], wait: "none" },
				undefined,
				undefined,
				{ cwd: projectDir, sessionManager: { getSessionFile: () => undefined } },
			);

			const payload = JSON.parse(result.content[0].text);
			expect(payload[0]).toMatchObject({
				session_id: sessionID,
				session_file: join(parentSessionDir, fileName),
				status: "completed",
				content: "done",
			});
		} finally {
			await rm(join(agentDir, "sessions"), { recursive: true, force: true });
		}
	});
});

describe("sub-agent skill discovery", () => {
	test("does not expose legacy subagent skills", async () => {
		const handlers: Array<() => Promise<{ skillPaths?: string[] }>> = [];
		const { default: subAgentExtension } = await import("../extensions/code/agents/sub-agent.ts");

		await subAgentExtension({
			on(eventName: string, handler: () => Promise<{ skillPaths?: string[] }>) {
				if (eventName === "resources_discover") handlers.push(handler);
			},
			registerTool() {},
			getThinkingLevel: () => undefined,
			getActiveTools: () => [],
		} as never);

		expect(handlers).toHaveLength(0);
	});
});

describe("sub_agent fork mode", () => {
	function makeParentBranch(forkPrompt: string, toolAgent = "fork") {
		return [
			{ type: "message", id: "user-1", parentId: null, timestamp: "2026-01-01T00:00:00.000Z", message: { role: "user", content: "hello", timestamp: 1 } },
			{
				type: "message",
				id: "assistant-1",
				parentId: "user-1",
				timestamp: "2026-01-01T00:00:01.000Z",
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: "I will fork." },
						{ type: "toolCall", id: "call-1", name: "sub_agent", arguments: { prompt: forkPrompt, agent: toolAgent, run_in_background: false } },
					],
					timestamp: 2,
				},
			},
		];
	}

	test('treats agent="fork" as fork mode before named-agent lookup', async () => {
		sessionManagerCalls.length = 0;
		const forkDir = join(tmpdir(), `pi-sub-agent-fork-${Date.now()}`);
		await mkdir(forkDir, { recursive: true });
		const tool = await loadSubAgentExtension();
		const parentSessionManager = {
			getSessionFile: () => join(forkDir, "parent.jsonl"),
			getSessionDir: () => forkDir,
			getLeafId: () => "assistant-1",
			getBranch: (leafId: string) => {
				sessionManagerCalls.push(`getBranch:${leafId}`);
				return makeParentBranch("do work");
			},
			createBranchedSession: () => {
				throw new Error("createBranchedSession mutates the parent session and must not be used");
			},
		};

		try {
			const result = await tool.execute(
				"call-1",
				{ prompt: "do work", agent: "fork", run_in_background: false },
				undefined,
				undefined,
				{ cwd: process.cwd(), getSystemPrompt: () => "parent fork system prompt", sessionManager: parentSessionManager },
			);

			expect(lastResourceLoaderOptions.systemPromptOverride("child base prompt")).toBe("parent fork system prompt");
			expect(lastResourceLoaderOptions.appendSystemPromptOverride(["child append"])).toEqual([]);
			expect(promptedTexts[0]).toContain('<sub_agent_runtime>');

			expect(JSON.parse(result.content[0].text)).toEqual({ session_id: expect.any(String), response: "done" });
			expect(sessionManagerCalls).toContain("getBranch:assistant-1");
			expect(sessionManagerCalls.some((call) => call.startsWith(`open:${forkDir}/`))).toBe(true);
			expect(lastSessionManager.kind).toBe("open");
			expect(sessionManagerCalls.some((call) => call.startsWith("create:appendSessionInfo"))).toBe(false);
		} finally {
			await rm(forkDir, { recursive: true, force: true });
		}
	});

	test("persists the parent Responses prefix and restores it when a fork is reopened", async () => {
		const forkDir = join(tmpdir(), `pi-sub-agent-fork-cache-${Date.now()}`);
		await mkdir(forkDir, { recursive: true });
		const tool = await loadSubAgentExtension(["read", "sub_agent"]);
		const model = { provider: "test", id: "test-model", api: "openai-responses" };
		const parentPayload = {
			input: [{ role: "developer", content: "effective parent system" }, { role: "user", content: "hello" }],
			tools: [{ type: "function", name: "read", description: "parent read schema", parameters: { type: "object" } }],
			prompt_cache_key: "parent-routing-key",
		};
		const parentSessionManager = {
			getSessionFile: () => join(forkDir, "parent.jsonl"),
			getSessionDir: () => forkDir,
			getLeafId: () => "assistant-1",
			getBranch: () => makeParentBranch("do work"),
		};
		try {
			await beforeProviderRequestHandlers[0]({ payload: parentPayload }, { model, getSystemPrompt: () => "effective parent system" });
			const result = await tool.execute("call-1", { prompt: "do work", agent: "fork", run_in_background: false }, undefined, undefined,
				{ cwd: process.cwd(), model, getSystemPrompt: () => "effective parent system", sessionManager: parentSessionManager });
			const sessionID = JSON.parse(result.content[0].text).session_id;
			expect(sessionID).toEqual(expect.any(String));
			expect(lastCreateAgentSessionOptions.tools).toEqual(["read", "sub_agent"]);
			const childPayload = { input: [{ role: "developer", content: "child rewrite" }, { role: "user", content: "hello" }], tools: [], prompt_cache_key: "child-key" };
			expect(await lastChildSession.agent.onPayload(childPayload, model)).toEqual(parentPayload);
			const sessionFile = openedSessionFiles[0];
			const branchEntries = (await readFile(sessionFile, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
			const entries = [...branchEntries, ...lastSessionManager.getEntries()];
			const metadata = entries.find((entry) => entry.customType === "sub-agent-metadata");
			expect(metadata.data.forkCache.fields.prompt_cache_key).toBe("parent-routing-key");

			// A fresh extension instance has no live run registry. Supply the persisted
			// manager state as SessionManager.open would return it on continuation.
			const reopenedTool = await loadSubAgentExtension();
			const sdk: any = await import("@earendil-works/pi-coding-agent");
			const originalOpen = sdk.SessionManager.open;
			sdk.SessionManager.open = (path: string) => ({ ...makeChildSessionManager("open", path), getEntries: () => entries.slice(1) });
			try {
				// Reuse the known short-id directory rather than global session state.
				const scanProject = join(forkDir, "scan-project");
				await mkdir(scanProject, { recursive: true });
				// Normal compact-id lookup uses the encoded cwd surrounded by --.
				const preferredDir = join("/tmp/pi-agent-dir", "sessions", `--${scanProject.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
				await mkdir(preferredDir, { recursive: true });
				await writeFile(join(preferredDir, sessionFile.split("/").at(-1)!), entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
				try {
					const continued = await reopenedTool.execute("continue", { prompt: "continue fork", existing_session_id: sessionID, run_in_background: false }, undefined, undefined, { cwd: scanProject, model });
					expect(JSON.parse(continued.content[0].text).response).toBe("done");
					expect(lastResourceLoaderOptions.appendSystemPromptOverride(["append"])).toEqual([]);
					expect(lastCreateAgentSessionOptions.tools).toEqual(["read", "sub_agent"]);
					expect(await lastChildSession.agent.onPayload(childPayload, model)).toEqual(parentPayload);
					expect(promptedTexts).toEqual(["continue fork"]);
				} finally {
					await rm(preferredDir, { recursive: true, force: true });
				}
			} finally {
				sdk.SessionManager.open = originalOpen;
			}
		} finally {
			await rm(forkDir, { recursive: true, force: true });
		}
	});

	test("restores cache lineage and recursion depth in a fresh nested extension instance", async () => {
		const forkDir = join(tmpdir(), `pi-sub-agent-nested-cache-${Date.now()}`);
		await mkdir(forkDir, { recursive: true });
		await loadSubAgentExtension(["read", "sub_agent"]);
		const model = { provider: "test", id: "test-model", api: "openai-responses" };
		const rootPayload = { input: [{ role: "system", content: "root prefix" }], tools: [], prompt_cache_key: "root-key" };
		const cache = captureForkCache(rootPayload, model, "root prefix", ["read", "sub_agent"]);
		const manager = {
			getEntries: () => [{ type: "custom", customType: "sub-agent-metadata", data: { mode: "fork", depth: 2, forkCache: cache } }],
			getSessionFile: () => join(forkDir, "parent.jsonl"),
			getSessionDir: () => forkDir,
			getLeafId: () => "assistant-1",
			getBranch: () => makeParentBranch("nested work"),
		};
		try {
			await sessionStartHandlers[0]({}, { cwd: forkDir, sessionManager: manager });
			const rewritten = await beforeProviderRequestHandlers[0]({ payload: { input: [{ role: "system", content: "child rewrite" }], tools: [], prompt_cache_key: "child-key" } },
				{ model, getSystemPrompt: () => "child rewrite" });
			expect(rewritten).toEqual(rootPayload);
			const result = await latestSubAgentTool().execute("call-1", { prompt: "nested work", agent: "fork", run_in_background: false }, undefined, undefined,
				{ cwd: forkDir, model, getSystemPrompt: () => "child rewrite", sessionManager: manager });
			expect(JSON.parse(result.content[0].text).response).toBe("done");
			expect(promptedTexts[0]).toContain("Recursion depth: 3/8.");
			expect(await lastChildSession.agent.onPayload({ input: [], tools: [], prompt_cache_key: "grandchild-key" }, model)).toEqual(rootPayload);
		} finally {
			await rm(forkDir, { recursive: true, force: true });
		}
	});

	test("preserves the complete final assistant message and pairs its inherited tool calls", async () => {
		sessionManagerCalls.length = 0;
		const forkDir = join(tmpdir(), `pi-sub-agent-fork-prune-${Date.now()}`);
		await mkdir(forkDir, { recursive: true });
		const tool = await loadSubAgentExtension();
		const branch: any[] = makeParentBranch("do work");
		Object.assign(branch[1].message, { stopReason: "toolUse", api: "openai-responses", provider: "test", model: "test-model" });
		branch[1].message.content.unshift({ type: "thinking", thinking: "parent thought", thinkingSignature: '{"type":"reasoning","id":"rs_parent","encrypted_content":"opaque"}' });
		Object.assign(branch[1].message.content[1], { textSignature: '{"id":"msg_parent","phase":"commentary"}' });
		const original = JSON.stringify(branch);
		const parentSessionManager = {
			getSessionFile: () => join(forkDir, "parent.jsonl"),
			getSessionDir: () => forkDir,
			getLeafId: () => "assistant-1",
			getBranch: () => branch,
		};

		try {
			const result = await tool.execute(
				"call-1",
				{ prompt: "do work", agent: "fork", run_in_background: false },
				undefined,
				undefined,
				{ cwd: process.cwd(), sessionManager: parentSessionManager },
			);

			expect(JSON.parse(result.content[0].text)).toEqual({ session_id: expect.any(String), response: "done" });
			expect(openedSessionFiles).toHaveLength(1);
			const branchContents = await readFile(openedSessionFiles[0], "utf8");
			const entries = branchContents.trim().split("\n").map((line) => JSON.parse(line));
			expect(entries[2]).toEqual(branch[1]);
			expect(entries[3].parentId).toBe("assistant-1");
			expect(entries[3].message).toMatchObject({ role: "toolResult", toolCallId: "call-1", toolName: "sub_agent", isError: false });
			expect(entries[3].message.content[0].text).toContain("This fork does not execute it");
			expect(JSON.stringify(branch)).toBe(original);
		} finally {
			await rm(forkDir, { recursive: true, force: true });
		}
	});

	test("parallel forks retain all current-turn calls with context results instead of sibling execution results", async () => {
		sessionManagerCalls.length = 0;
		const forkDir = join(tmpdir(), `pi-sub-agent-fork-parallel-${Date.now()}`);
		await mkdir(forkDir, { recursive: true });
		const tool = await loadSubAgentExtension();
		const parentSessionManager = {
			getSessionFile: () => join(forkDir, "parent.jsonl"),
			getSessionDir: () => forkDir,
			getLeafId: () => "tool-result-bash",
			getBranch: () => [
				{ type: "message", id: "user-1", parentId: null, timestamp: "2026-01-01T00:00:00.000Z", message: { role: "user", content: "hello", timestamp: 1 } },
				{
					type: "message",
					id: "assistant-1",
					parentId: "user-1",
					timestamp: "2026-01-01T00:00:01.000Z",
					message: {
						role: "assistant",
						content: [
							{ type: "text", text: "I will delegate this work." },
							{ type: "toolCall", id: "call-fork-a", name: "sub_agent", arguments: { prompt: "same task", agent: "fork", run_in_background: true } },
							{ type: "toolCall", id: "call-bash", name: "bash", arguments: { command: "echo sibling" } },
							{ type: "toolCall", id: "call-fork-b", name: "sub_agent", arguments: { prompt: "same task", agent: "fork", run_in_background: true } },
						],
						stopReason: "toolUse",
						timestamp: 2,
					},
				},
				{
					type: "message",
					id: "tool-result-bash",
					parentId: "assistant-1",
					timestamp: "2026-01-01T00:00:02.000Z",
					message: { role: "toolResult", toolCallId: "call-bash", toolName: "bash", content: [{ type: "text", text: "sibling result" }], isError: false, timestamp: 3 },
				},
			],
		};

		try {
			const [first, second] = await Promise.all([
				tool.execute("call-fork-a", { prompt: "same task", agent: "fork", run_in_background: true }, undefined, undefined, { cwd: process.cwd(), sessionManager: parentSessionManager }),
				tool.execute("call-fork-b", { prompt: "same task", agent: "fork", run_in_background: true }, undefined, undefined, { cwd: process.cwd(), sessionManager: parentSessionManager }),
			]);

			expect(JSON.parse(first.content[0].text).session_id).toEqual(expect.any(String));
			expect(JSON.parse(second.content[0].text).session_id).toEqual(expect.any(String));
			expect(openedSessionFiles).toHaveLength(2);

			for (const sessionFile of openedSessionFiles) {
				const snapshot = await readFile(sessionFile, "utf8");
				expect(snapshot).toContain('"text":"I will delegate this work."');
				expect(snapshot).toContain('"stopReason":"toolUse"');
				expect(snapshot).not.toContain('"text":"sibling result"');
				const entries = snapshot.trim().split("\n").map((line) => JSON.parse(line));
				expect(entries[2]).toEqual(parentSessionManager.getBranch()[1]);
				const results = entries.slice(3).map((entry) => entry.message);
				expect(results.map((message) => message.toolCallId)).toEqual(["call-fork-a", "call-bash", "call-fork-b"]);
				expect(results.every((message) => message.role === "toolResult" && message.content[0].text.includes("This fork does not execute it"))).toBe(true);
				expect(entries[4].parentId).toBe(entries[3].id);
				expect(entries[5].parentId).toBe(entries[4].id);
			}
		} finally {
			await rm(forkDir, { recursive: true, force: true });
		}
	});

	test("fails fork mode when the final assistant tool-call message lacks the current fork", async () => {
		sessionManagerCalls.length = 0;
		lastCreateAgentSessionOptions = undefined;
		const forkDir = join(tmpdir(), `pi-sub-agent-fork-prune-fail-${Date.now()}`);
		await mkdir(forkDir, { recursive: true });
		const tool = await loadSubAgentExtension();
		const parentSessionManager = {
			getSessionFile: () => join(forkDir, "parent.jsonl"),
			getSessionDir: () => forkDir,
			getLeafId: () => "assistant-1",
			getBranch: () => makeParentBranch("do work", "helper"),
		};

		try {
			const result = await tool.execute(
				"call-1",
				{ prompt: "do work", agent: "fork", run_in_background: false },
				undefined,
				undefined,
				{ cwd: process.cwd(), sessionManager: parentSessionManager },
			);

			const payload = JSON.parse(result.content[0].text);
			expect(payload.message ?? payload.error).toContain("fork snapshot failed because the final assistant tool-call message did not contain the current sub_agent fork tool call");
			expect(openedSessionFiles).toHaveLength(0);
			expect(lastCreateAgentSessionOptions).toBeUndefined();
		} finally {
			await rm(forkDir, { recursive: true, force: true });
		}
	});

	test("adds forked_subagent_context to the first fork prompt after reference documents", async () => {
		const forkDir = join(tmpdir(), `pi-sub-agent-fork-context-${Date.now()}`);
		const refDoc = join(forkDir, "ref.md");
		await mkdir(forkDir, { recursive: true });
		await writeFile(refDoc, "reference body");
		const tool = await loadSubAgentExtension();
		const parentSessionManager = {
			getSessionFile: () => join(forkDir, "parent.jsonl"),
			getSessionDir: () => forkDir,
			getLeafId: () => "assistant-1",
			getBranch: () => makeParentBranch("do fork work"),
		};

		try {
			const result = await tool.execute(
				"call-1",
				{ prompt: "do fork work", agent: "fork", reference_docs: [refDoc], run_in_background: false },
				undefined,
				undefined,
				{ cwd: process.cwd(), sessionManager: parentSessionManager },
			);

			expect(JSON.parse(result.content[0].text)).toEqual({ session_id: expect.any(String), response: "done" });
			expect(promptedTexts).toHaveLength(1);
			expect(promptedTexts[0]).toStartWith("<reference_documents>");
			expect(promptedTexts[0]).toContain("</reference_documents>\n\n<forked_subagent_context>");
			expect(promptedTexts[0]).toContain("You are a forked sub-agent.");
			expect(promptedTexts[0]).toContain("All conversation history and tool results that existed before this fork request are inherited context.");
			expect(promptedTexts[0]).not.toContain("visible sub_agent tool call");
			expect(promptedTexts[0]).toContain("</forked_subagent_context>\n\n<sub_agent_runtime>");
			expect(promptedTexts[0]).toContain("</sub_agent_runtime>\n\n<delegated_task>\ndo fork work\n</delegated_task>");
		} finally {
			await rm(forkDir, { recursive: true, force: true });
		}
	});

	test("does not add forked_subagent_context to ordinary isolated sub-agent prompts", async () => {
		const tool = await loadSubAgentExtension();

		const result = await tool.execute(
			"call-isolated-no-fork-context",
			{ prompt: "do isolated work", run_in_background: false },
			undefined,
			undefined,
			{ cwd: process.cwd(), sessionManager: { getSessionFile: () => undefined } },
		);

		expect(JSON.parse(result.content[0].text)).toEqual({ session_id: expect.any(String), response: "done" });
		expect(promptedTexts).toEqual(["do isolated work"]);
	});

	test("does not repeat forked_subagent_context when continuing an existing fork run", async () => {
		const forkDir = join(tmpdir(), `pi-sub-agent-fork-context-continue-${Date.now()}`);
		await mkdir(forkDir, { recursive: true });
		const tool = await loadSubAgentExtension();
		const parentSessionManager = {
			getSessionFile: () => join(forkDir, "parent.jsonl"),
			getSessionDir: () => forkDir,
			getLeafId: () => "assistant-1",
			getBranch: () => makeParentBranch("start fork"),
		};

		try {
			const created = await tool.execute(
				"call-1",
				{ prompt: "start fork", agent: "fork", run_in_background: false },
				undefined,
				undefined,
				{ cwd: process.cwd(), sessionManager: parentSessionManager },
			);
			const sessionID = JSON.parse(created.content[0].text).session_id;

			const continued = await tool.execute(
				"call-fork-context-continue-next",
				{ prompt: "continue fork", existing_session_id: sessionID, run_in_background: false },
				undefined,
				undefined,
				{ cwd: process.cwd(), sessionManager: parentSessionManager },
			);

			expect(JSON.parse(continued.content[0].text)).toEqual({ session_id: sessionID, response: "done" });
			expect(promptedTexts).toHaveLength(2);
			expect(promptedTexts[0]).toContain("<forked_subagent_context>");
			expect(promptedTexts[1]).toBe("continue fork");
		} finally {
			await rm(forkDir, { recursive: true, force: true });
		}
	});
});
