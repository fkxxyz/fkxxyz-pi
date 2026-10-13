import { describe, expect, test } from "bun:test";
import { applyForkCache, captureForkCache, installForkCache } from "../extensions/code/agents/fork-cache.ts";

const model = { provider: "test-provider", id: "test-model", api: "openai-responses" };
const tools = [
  { type: "function", name: "read", description: "parent read", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] }, strict: false },
  { type: "function", name: "sub_agent", description: "parent catalog", parameters: { type: "object" }, strict: false },
];
const history = [
  { role: "user", content: [{ type: "input_text", text: "inherited question" }] },
  { type: "reasoning", id: "rs_parent", encrypted_content: "opaque-reasoning" },
  { type: "message", role: "assistant", id: "msg_parent", phase: "commentary", content: [{ type: "output_text", text: "prior answer" }] },
];

describe("Responses fork cache prefix", () => {
  test("keeps ordered schemas, developer prefix, routing key and opaque history after child hooks", async () => {
    const parent = { model: model.id, input: [{ role: "developer", content: "parent system" }, ...history], tools, prompt_cache_key: "parent-key", prompt_cache_retention: "24h", store: false };
    const cache = captureForkCache(parent, model, "parent system", ["read", "sub_agent"])!;
    const task = { role: "user", content: [{ type: "input_text", text: "fork task" }] };
    const child = {
      model: model.id, input: [{ role: "developer", content: "child system + runtime" }, ...history, task],
      tools: [...tools].reverse(), prompt_cache_key: "child-key", store: false,
    };
    let streamedContext: any;
    let streamedOptions: any;
    const session: any = {
      sessionId: "unique-child-session",
      agent: {
        sessionId: "unique-child-session",
        streamFunction: (_model: any, context: any, options: any) => { streamedContext = context; streamedOptions = options; },
        onPayload: async (payload: any) => ({ ...payload, input: [{ role: "system", content: "last extension rewrite" }, ...payload.input.slice(1)], tools: [], temperature: 0.3 }),
      },
    };
    installForkCache(session, cache);
    session.agent.streamFunction(model, { systemPrompt: "child rewrite", messages: [] }, { sessionId: session.sessionId });
    const sent = await session.agent.onPayload(child, model);
    expect(streamedContext.systemPrompt).toBe("parent system");
    expect(streamedOptions.sessionId).toBe("unique-child-session");
    expect(session.agent.sessionId).toBe("unique-child-session");
    expect(JSON.stringify(sent.tools)).toBe(JSON.stringify(parent.tools));
    expect(JSON.stringify(sent.input.slice(0, parent.input.length))).toBe(JSON.stringify(parent.input));
    expect(sent.input.at(-1)).toEqual(task);
    expect(sent.prompt_cache_key).toBe("parent-key");
    expect(sent.prompt_cache_retention).toBe("24h");
    expect(sent.temperature).toBe(0.3);
    expect(parent.input[0].content).toBe("parent system");
    expect(child.prompt_cache_key).toBe("child-key");
  });

  test("keeps Codex instructions and absence of an input system message", () => {
    const codex = { ...model, api: "openai-codex-responses" };
    const parent = { input: history, instructions: "parent instructions", tools, tool_choice: "auto", parallel_tool_calls: true, prompt_cache_key: "root-key" };
    const cache = captureForkCache(parent, codex, "parent instructions", ["read", "sub_agent"])!;
    const child = { input: [{ role: "developer", content: "unexpected prefix" }, ...history], instructions: "child instructions", prompt_cache_key: "child-key" };
    const sent = applyForkCache(child, codex, cache);
    expect(sent.instructions).toBe(parent.instructions);
    expect(sent.input).toEqual(history);
    expect(sent.tools).toEqual(tools);
    expect(sent.parallel_tool_calls).toBe(true);
  });

  test("retains cache opt-out and absent fields across JSON persistence", () => {
    const parent = { input: history, prompt_cache_options: { mode: "explicit" } };
    const cache = JSON.parse(JSON.stringify(captureForkCache(parent, model, "", [])));
    const child = { input: [{ role: "system", content: "child" }, ...history], instructions: "child", tools, prompt_cache_key: "child-key", prompt_cache_retention: "24h" };
    const sent = applyForkCache(child, model, cache);
    expect(sent.input).toEqual(history);
    for (const key of ["instructions", "tools", "prompt_cache_key", "prompt_cache_retention"]) expect(Object.hasOwn(sent, key)).toBe(false);
    expect(sent.prompt_cache_options).toEqual({ mode: "explicit" });
  });

  test("ignores snapshots for different models, providers or API families", async () => {
    const cache = captureForkCache({ input: history, tools }, model, "parent", ["read"])!;
    const payload = { input: history, tools: [] };
    for (const other of [{ ...model, id: "other" }, { ...model, provider: "other" }, { ...model, api: "openai-codex-responses" }]) {
      expect(applyForkCache(payload, other, cache)).toBe(payload);
    }
    expect(captureForkCache(payload, { ...model, api: "anthropic-messages" }, "", [])).toBeUndefined();
    expect(captureForkCache({ input: "server-reference" }, model, "", [])).toBeUndefined();
  });

  test("snapshots and outgoing payloads do not share mutable schemas", () => {
    const parent = structuredClone({ input: [{ role: "system", content: "parent" }, ...history], tools });
    const cache = captureForkCache(parent, model, "parent", ["read"] )!;
    parent.tools[0].description = "mutated parent";
    const sent = applyForkCache({ input: history }, model, cache);
    sent.tools[0].description = "mutated child";
    expect((cache.fields.tools as any[])[0].description).toBe("parent read");
    const nested = captureForkCache(applyForkCache({ input: history, prompt_cache_key: "child-key" }, model, cache), model, "parent", ["read"])!;
    expect(nested.fields).toEqual(cache.fields);
  });
});
