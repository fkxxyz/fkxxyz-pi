import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// Design and constraints: AGENTS.md, "Prompt Cache Keepalive".
export const PING_PROMPT = '[keepalive] Reply only "ok".';
const PING_INTERVAL_MS = 290_000;
// 12 pings at 290 s is about one hour; past ~11 pings letting the cache expire is cheaper.
const MAX_PINGS = 12;
const ANTHROPIC_API = "anthropic-messages";

function isAnthropic(ctx: ExtensionContext): boolean {
  return ctx.model?.api === ANTHROPIC_API;
}

export default function anthropicCacheKeepalive(pi: ExtensionAPI) {
  let enabled = false;
  let pings = 0; // consecutive pings since the last real input
  let pingQueued = false; // a ping was sent and its run has not started
  let pingRunning = false; // the active run is a ping
  let lastRequestAt: number | undefined; // when the last provider request was sent
  let timer: ReturnType<typeof setTimeout> | undefined;
  let nextPingAt: number | undefined;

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

  pi.on("before_provider_request", () => {
    lastRequestAt = Date.now();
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

  pi.on("tool_call", () => {
    if (pingRunning) return { block: true, reason: "Tools are disabled during a keepalive ping." };
  });

  pi.on("agent_settled", (event, ctx) => {
    const wasPing = pingRunning;
    pingRunning = false;
    if (wasPing && event.aborted) {
      disable(ctx, "keepalive off: the ping was aborted");
      return;
    }
    schedule(ctx);
  });

  pi.on("session_shutdown", () => {
    enabled = false;
    clearTimer();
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
