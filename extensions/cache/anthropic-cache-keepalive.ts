import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// Design and constraints: AGENTS.md, "Prompt Cache Keepalive" and "Cache-Window Timeout Guard".
export const PING_PROMPT = '[keepalive] Reply only "ok".';
const PING_INTERVAL_MS = 290_000;
// 12 pings at 290 s is about one hour; past ~11 pings letting the cache expire is cheaper.
const MAX_PINGS = 12;
const ANTHROPIC_API = "anthropic-messages";
const CHANGED_OFF = "keepalive off: the model or thinking level changed, so the cached prefix is gone";
// A tool that runs past the cache window makes the next request rewrite the whole prefix. Bash gets
// SIGKILL 5 s after SIGTERM, so 295 s plus that margin lands on the 5-minute TTL.
const CACHE_WINDOW_MS = 295_000;
// Below this the clamp would kill the command almost immediately, so refuse to start it instead.
const MIN_TOOL_BUDGET_MS = 5_000;
const GUARD_NOTE =
  "[cache guard] This command was stopped because the prompt cache expires five minutes after the last request, and a longer silent run would have rewritten the whole prefix. Run long work in the background and check on it in a later turn, or split it into steps that finish sooner.";

function isAnthropic(ctx: ExtensionContext): boolean {
  return ctx.model?.api === ANTHROPIC_API;
}

// What the cache is keyed on, besides the prompt itself: provider, model id and thinking level.
function selectionOf(ctx: ExtensionContext, thinking: string): string {
  return JSON.stringify([ctx.model?.provider ?? "", ctx.model?.id ?? "", thinking]);
}

export default function anthropicCacheKeepalive(pi: ExtensionAPI) {
  let enabled = false;
  let pings = 0; // consecutive pings since the last real input
  let pingQueued = false; // a ping was sent and its run has not started
  let pingRunning = false; // the active run is a ping
  let lastRequestAt: number | undefined; // when the last provider request was sent
  let requestSelection: string | undefined; // selection of the last provider request
  let requestModel: string | undefined; // model field actually sent by the last provider request
  let timer: ReturnType<typeof setTimeout> | undefined;
  let nextPingAt: number | undefined;
  // Tool calls whose timeout the guard shortened, by toolCallId, so the result can explain the kill.
  const clampedTools = new Map<string, number>();

  function clearTimer() {
    if (timer) clearTimeout(timer);
    timer = undefined;
    nextPingAt = undefined;
  }

  function disable(ctx: ExtensionContext, reason: string) {
    enabled = false;
    pings = 0;
    clearTimer();
    ctx.ui.notify(reason, "info");
  }

  // The cached prefix is gone (compaction, or a selection change while off): timing restarts at the next real request.
  function forgetCache() {
    pings = 0;
    clearTimer();
    lastRequestAt = undefined;
    requestSelection = undefined;
    requestModel = undefined;
  }

  function realInput() {
    pings = 0;
    pingRunning = false;
    clearTimer();
  }

  function schedule(ctx: ExtensionContext) {
    clearTimer();
    if (!enabled || lastRequestAt === undefined) return;
    if (pings >= MAX_PINGS) {
      disable(ctx, `keepalive off: ${MAX_PINGS} pings sent, cache is left to expire`);
      return;
    }
    nextPingAt = Math.max(Date.now(), lastRequestAt + PING_INTERVAL_MS);
    timer = setTimeout(() => ping(ctx), nextPingAt - Date.now());
    timer.unref?.();
  }

  function ping(ctx: ExtensionContext) {
    timer = undefined;
    nextPingAt = undefined;
    if (!enabled) return;
    if (!isAnthropic(ctx)) {
      disable(ctx, "keepalive off: the current model is not an Anthropic Messages model");
      return;
    }
    if (requestSelection !== selectionOf(ctx, pi.getThinkingLevel())) {
      disable(ctx, CHANGED_OFF);
      return;
    }
    // A busy session reschedules itself when its run settles.
    if (!ctx.isIdle()) return;
    pings++;
    pingQueued = true;
    try {
      pi.sendUserMessage(PING_PROMPT);
    } catch (error) {
      pingQueued = false;
      disable(ctx, `keepalive off: ping failed to send (${error instanceof Error ? error.message : String(error)})`);
    }
  }

  pi.on("before_provider_request", (event, ctx) => {
    const sent = (event.payload as { model?: unknown } | null | undefined)?.model;
    const model = typeof sent === "string" ? sent : undefined;
    const selection = selectionOf(ctx, pi.getThinkingLevel());
    // A virtual model can resolve to another physical model per request, which changes the cache too.
    if (
      enabled &&
      requestSelection !== undefined &&
      (requestSelection !== selection || (requestModel !== undefined && requestModel !== model))
    ) {
      disable(ctx, CHANGED_OFF);
    }
    requestSelection = selection;
    requestModel = model;
    lastRequestAt = Date.now();
  });

  pi.on("model_select", (event, ctx) => {
    const same = event.previousModel?.provider === event.model.provider && event.previousModel?.id === event.model.id;
    if (enabled && !same) disable(ctx, "keepalive off: the model changed, so the cached prefix is gone");
  });

  pi.on("thinking_level_select", (event, ctx) => {
    if (enabled && event.level !== event.previousLevel) {
      disable(ctx, "keepalive off: the thinking level changed, so the cached prefix is gone");
    }
  });

  // Compaction rewrites the prefix. Stay on, but count from the next real request.
  pi.on("session_compact", () => {
    if (enabled) forgetCache();
  });

  pi.on("input", (event) => {
    // A ping dispatched before "off" must not reach the model.
    if (event.source === "extension" && event.text === PING_PROMPT && !enabled) {
      pingQueued = false;
      return { action: "handled" };
    }
    if (event.source !== "extension") realInput();
  });

  pi.on("before_agent_start", (event) => {
    if (event.messageType === "user" && pingQueued && event.prompt === PING_PROMPT) {
      pingQueued = false;
      pingRunning = true;
    } else {
      realInput();
    }
  });

  // Do not interrupt anything: make the tool stop before the cache window closes. Tools that accept a
  // timeout are stopped by their own timeout and report a normal error result, so the next request is
  // sent while the prefix is still cached.
  pi.on("tool_call", (event, ctx) => {
    if (pingRunning) return { block: true, reason: "Tools are disabled during a keepalive ping." };
    if (event.toolName !== "bash" && event.toolName !== "powershell") return;
    if (!isAnthropic(ctx) || lastRequestAt === undefined) return;

    const remainingMs = CACHE_WINDOW_MS - (Date.now() - lastRequestAt);
    if (remainingMs < MIN_TOOL_BUDGET_MS) {
      const left = Math.max(0, Math.round(remainingMs / 1000));
      return {
        block: true,
        reason:
          `The prompt cache expires in ${left}s. A command that may run longer would make the next request ` +
          `rewrite the whole prefix, so start it in the background and check on it in a later turn, or split it.`,
      };
    }

    const budget = Math.floor(remainingMs / 1000);
    const declared = event.input.timeout;
    if (typeof declared === "number" && declared > 0 && declared <= budget) return;
    event.input.timeout = budget;
    clampedTools.set(event.toolCallId, budget);
    ctx.ui.notify(`cache guard: ${event.toolName} timeout limited to ${budget}s to keep the prompt cache alive`, "info");
  });

  pi.on("tool_result", (event) => {
    const budget = clampedTools.get(event.toolCallId);
    if (budget === undefined) return;
    clampedTools.delete(event.toolCallId);
    if (!event.isError) return;
    const text = event.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n");
    // Only a kill by the clamped timeout needs the explanation; other failures keep their own error.
    if (!text.includes(`timed out after ${budget} seconds`)) return;
    return { content: [...event.content, { type: "text", text: GUARD_NOTE }] };
  });

  pi.on("agent_settled", (event, ctx) => {
    const wasPing = pingRunning;
    pingRunning = false;
    // A clamped call that was aborted never reports a result, so drop any leftover bookkeeping.
    clampedTools.clear();
    if (wasPing && event.aborted) {
      disable(ctx, "keepalive off: the ping was aborted");
      return;
    }
    schedule(ctx);
  });

  pi.on("session_shutdown", () => {
    enabled = false;
    clearTimer();
    clampedTools.clear();
  });

  pi.registerCommand("keepalive", {
    description: "Keep the Anthropic prompt cache warm while idle: /keepalive on|off (bare shows status)",
    getArgumentCompletions: (prefix) =>
      ["on", "off"].filter((value) => value.startsWith(prefix)).map((value) => ({ value, label: value })),
    handler: async (args, ctx) => {
      const command = args.trim();
      if (command === "on") {
        if (!isAnthropic(ctx)) {
          ctx.ui.notify("keepalive needs an Anthropic Messages model", "warning");
          return;
        }
        enabled = true;
        pings = 0;
        // The cache was keyed on another selection (changed while off): wait for the next real request.
        if (requestSelection !== selectionOf(ctx, pi.getThinkingLevel())) forgetCache();
        if (ctx.isIdle()) schedule(ctx);
        ctx.ui.notify(
          `keepalive on: ping every ${PING_INTERVAL_MS / 1000}s while idle, up to ${MAX_PINGS} pings`,
          "info",
        );
      } else if (command === "off") {
        enabled = false;
        pings = 0;
        clearTimer();
        ctx.ui.notify("keepalive off: no more pings; the cache will expire after its TTL", "info");
      } else if (command === "") {
        const next = nextPingAt === undefined ? "" : `, next ping in ${Math.max(0, Math.round((nextPingAt - Date.now()) / 1000))}s`;
        ctx.ui.notify(enabled ? `keepalive on: ${pings}/${MAX_PINGS} pings${next}` : "keepalive off", "info");
      } else {
        ctx.ui.notify("usage: /keepalive on|off", "warning");
      }
    },
  });
}
