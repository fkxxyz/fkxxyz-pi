// Offline integration check with an installed SDK:
// bun tests/fixtures/sub-agent-cache/wire-check.ts /path/to/pi-coding-agent/dist/index.js
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const sdkPath = process.argv[2];
if (!sdkPath) throw new Error("Pass an installed pi-coding-agent/dist/index.js path.");
const root = await mkdtemp(join(tmpdir(), "pi-fork-wire-"));
process.env.PI_CODING_AGENT_DIR = join(root, "agent");
const captures: any[] = [];
const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(request) {
    assert.equal(new URL(request.url).pathname, "/v1/responses");
    const body = await request.json();
    captures.push(body);
    const index = captures.length;
    const call = index === 1 || index === 2
      ? { type: "function_call", id: `fc_${index}`, call_id: `call_${index}`, name: "sub_agent", arguments: JSON.stringify({ agent: "fork", prompt: `task-${index}`, run_in_background: false }) }
      : index === 3
        ? { type: "function_call", id: "fc_read", call_id: "call_read", name: "read", arguments: JSON.stringify({ path: "sample.txt" }) }
        : { type: "message", id: `msg_${index}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: `done-${index}`, annotations: [] }] };
    const usage = { input_tokens: 1500, output_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } };
    const events = [
      { type: "response.created", response: { id: `resp_${index}`, status: "in_progress", output: [] } },
      { type: "response.output_item.added", output_index: 0, item: { ...call, ...(call.type === "function_call" ? { arguments: "" } : { content: [] }) } },
      ...(call.type === "function_call"
        ? [{ type: "response.function_call_arguments.delta", output_index: 0, item_id: call.id, delta: call.arguments }]
        : [{ type: "response.content_part.added", output_index: 0, content_index: 0, item_id: call.id, part: { type: "output_text", text: "", annotations: [] } }, { type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: call.id, delta: call.content[0]!.text }]),
      { type: "response.output_item.done", output_index: 0, item: call },
      { type: "response.completed", response: { id: `resp_${index}`, status: "completed", output: [call], usage } },
    ];
    return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "Content-Type": "text/event-stream" } });
  },
});
let session: any;
try {
  const agentDir = process.env.PI_CODING_AGENT_DIR!;
  const cwd = join(root, "project");
  await mkdir(agentDir, { recursive: true });
  await mkdir(join(cwd, ".pi"), { recursive: true });
  await writeFile(join(cwd, "sample.txt"), "sample wire fixture\n");
  const rewrite = join(root, "rewrite.ts");
  await writeFile(rewrite, `export default function(pi) { pi.on("before_agent_start", (event, ctx) => ({ systemPrompt: "system for " + ctx.sessionManager.getSessionId() })); }`);
  const extension = resolve(import.meta.dir, "../../../extensions/code/agents/sub-agent.ts");
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ extensions: [extension, rewrite], compaction: { enabled: false }, retry: { enabled: false } }));
  await writeFile(join(agentDir, "models.json"), JSON.stringify({ providers: { "fork-test": { baseUrl: `http://127.0.0.1:${server.port}/v1`, apiKey: "local-test-only", api: "openai-responses", models: [{ id: "test-model", name: "Test", reasoning: false, input: ["text"], contextWindow: 128000, maxTokens: 1024, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] } } }));
  const { createAgentSession, ModelRuntime, SessionManager } = await import(resolve(sdkPath));
  const runtime = await ModelRuntime.create();
  const model = runtime.getModel("fork-test", "test-model");
  assert(model);
  ({ session } = await createAgentSession({ cwd, agentDir, modelRuntime: runtime, model, thinkingLevel: "off", sessionManager: SessionManager.create(cwd) }));
  await session.bindExtensions({});
  await session.prompt("Run the fork wire fixture.");
  assert.equal(captures.length, 6, "nested forks did not complete");
  const first = captures[0];
  for (const payload of captures.slice(1)) {
    assert(JSON.stringify(payload.tools) === JSON.stringify(first.tools), "tool schemas changed");
    assert.deepEqual(payload.input[0], first.input[0]);
    assert.equal(payload.prompt_cache_key, first.prompt_cache_key);
    assert.deepEqual(payload.input[1], first.input[1]);
  }
  for (const [requestIndex, callNumber] of [[1, 1], [2, 1], [2, 2]] as const) {
    const input = captures[requestIndex].input;
    const call = input.find((item: any) => item.type === "function_call" && item.call_id === `call_${callNumber}`);
    assert.deepEqual(call, { type: "function_call", id: `fc_${callNumber}`, call_id: `call_${callNumber}`, name: "sub_agent", arguments: JSON.stringify({ agent: "fork", prompt: `task-${callNumber}`, run_in_background: false }) });
    assert(input.some((item: any) => item.type === "function_call_output" && item.call_id === call.call_id && item.output.includes("This fork does not execute it")));
  }
  assert(captures[3].input.some((item: any) => item.type === "function_call_output" && item.output.includes("sample wire fixture")));
  const sessionFiles: string[] = [];
  async function walk(path: string) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (entry.isDirectory()) await walk(join(path, entry.name));
      else if (entry.name.endsWith(".jsonl")) sessionFiles.push(join(path, entry.name));
    }
  }
  await walk(join(agentDir, "sessions"));
  assert.equal(sessionFiles.length, 3);
  const headers = await Promise.all(sessionFiles.map(async (path) => JSON.parse((await readFile(path, "utf8")).split("\n")[0]!)));
  assert.equal(new Set(headers.map((header) => header.id)).size, 3);
  for (const path of sessionFiles) {
    const entries = (await readFile(path, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    const metadata = entries.filter((entry) => entry.customType === "sub-agent-metadata").at(-1);
    if (metadata) assert.equal(metadata.data.forkCache.fields.prompt_cache_key, first.prompt_cache_key);
  }
  const completedFork = session.messages.find((message: any) => message.role === "toolResult" && message.toolName === "sub_agent");
  const childId = JSON.parse(completedFork.content[0].text).session_id;
  const parentFile = session.sessionManager.getSessionFile();
  session.dispose();
  ({ session } = await createAgentSession({ cwd, agentDir, modelRuntime: runtime, model, thinkingLevel: "off", sessionManager: SessionManager.open(parentFile) }));
  await session.bindExtensions({});
  const subAgent = session.agent.state.tools.find((tool: any) => tool.name === "sub_agent");
  const continued = await subAgent.execute("call_continue", { existing_session_id: childId, prompt: "continue saved child", run_in_background: false });
  assert.equal(JSON.parse(continued.content[0].text).response, "done-7");
  assert.equal(captures.length, 7);
  assert.equal(captures[6].prompt_cache_key, first.prompt_cache_key);
  assert(JSON.stringify(captures[6].tools) === JSON.stringify(first.tools), "reopened tool schemas changed");
  assert.deepEqual(captures[6].input[0], first.input[0]);
  console.log(JSON.stringify({ requests: captures.length, sessions: headers.length, prefixIdentical: true, toolsIdentical: true, cacheKeyIdentical: true, inheritedToolCallsIntact: true, nestedFork: true, childReadExecuted: true, savedContinuation: true }));
} finally {
  session?.dispose();
  server.stop(true);
  await rm(root, { recursive: true, force: true });
}
