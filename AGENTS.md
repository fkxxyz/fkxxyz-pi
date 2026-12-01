# Pi Personal Presets Directory Standard

## Purpose

`~/pi/` is both the personal home for reusable pi assets and the repository root. It is also a special pi workspace: its own `.pi/settings.json` loads maintenance extensions and workspace-local skills so agents can manage the asset library, all test workspaces, and the repository itself from one place. Skill documents shared across projects are maintained separately under `~/agents/skills/` because they do not belong to any single workspace.

This `AGENTS.md` is loaded as local guidance for the special `~/pi` maintenance workspace, so it should describe the current organization rules clearly enough for future sessions to maintain all pi workspaces and shared assets consistently.

The goal is to keep personal pi customizations portable, easy to combine per project, and safe to test before wider use. When the rules, conventions, or directory model for `~/pi/` change, update this document as part of the same maintenance effort; otherwise this workspace will gradually lose the context it needs to manage the rest of the library reliably.

## Directory Layout

```text
~/pi/
├── .pi/
│   ├── settings.json
│   ├── disable-preset
│   └── skills/
│       └── pi/
│           └── <workspace-local-skill>/
├── AGENTS.md
├── README.md
├── agents.ts
├── extensions/
│   ├── base/
│   │   ├── conditional-preset-loader.ts
│   │   └── extension-loader.ts
│   ├── entrypoints/
│   │   ├── default-preset.json
│   │   └── <entrypoint-name>.ts
│   └── <category>/
│       └── <extension-name>.ts
├── prompts/
│   └── <prompt-name>.md
├── tests/
│   ├── <feature-name>.test.ts
│   └── fixtures/
│       └── <feature-or-package-name>/
└── workspaces/
    └── <workspace-name>/
        ├── .pi/
        │   └── settings.json
        ├── README.md
        └── sample or fixture files
```

## Resource Lookup

`~/pi` is a logical asset workspace, not always a plain physical tree. Local asset roots may be symlinks, such as `skills -> ~/agents/skills`, and workspaces or prompt libraries may contain additional symlinked resources.

When locating pi resources such as skills, extensions, prompts, agents, or workspaces, first check whether the candidate roots are symlinks when that affects the search. Use canonical roots or symlink-aware traversal, such as `readlink -f` or `find -L`, before treating a negative search result as evidence that a resource is absent.

Keep resource discovery bounded by the known asset model. For skills, first try the loaded skill metadata and direct canonical paths such as `~/agents/skills/<name>/SKILL.md`, then search only known skill roots, workspace `.pi/skills/`, or relevant pi extension/index files. Do not use `$HOME`-wide recursive `find` or `rg` as a default way to discover pi assets; broad searches are a fallback only after narrower roots fail and the wider scope is justified.

## Conventions

### Extensions

Store reusable extensions under `~/pi/extensions/`, grouped by purpose. Concrete feature extensions belong in descriptive category directories such as `tool-policy/`, `system-prompt/`, or `sub-agent/`.

Entrypoint extensions belong under `~/pi/extensions/entrypoints/`. An entrypoint is a special extension whose primary job is composition: it loads a named set of reusable extensions through the shared loader so projects can enable one stable path instead of listing every feature extension directly. Keeping entrypoints separate from feature categories makes extension presets easier to audit and prevents orchestration code from being confused with the behavior it enables.

Example:

```text
~/pi/extensions/tool-policy/disable-basic-tools.ts
```

Infrastructure that supports extension composition but is not itself a concrete feature, entrypoint, or entrypoint configuration belongs under `~/pi/extensions/base/`. This includes the shared extension loader, the global conditional preset loader, and future shared utilities.

The global default extension set is maintained by:

```text
~/pi/extensions/base/conditional-preset-loader.ts
~/pi/extensions/entrypoints/default.ts
~/pi/extensions/entrypoints/default-preset.json
```

Only the conditional preset loader should be globally enabled. It checks for a `.pi/disable-preset` marker in the current directory or one of its parents. When the marker is absent, it loads `~/pi/extensions/entrypoints/default.ts` directly. That default entrypoint then reads `~/pi/extensions/entrypoints/default-preset.json`, whose `extensions` array lists the concrete feature extensions, such as `../code/code.ts`, that make up the default preset. This keeps conditional loading mechanics in `base/`, preset orchestration in the entrypoint, and the default feature list in a small auditable JSON file.

Extension names should be explicit and action-oriented. Prefer small focused extensions over large mixed-purpose files so projects can compose only what they need.

For flexible composition, use the shared loader when one extension should include other reusable extensions. This pattern is especially appropriate for files under `~/pi/extensions/entrypoints/`:

```ts
import { getExtensionLoader } from "../base/extension-loader.ts";

export default async function root(pi: ExtensionAPI) {
  const load = getExtensionLoader(pi).from(import.meta.url).load;
  await load("../tool-policy/disable-basic-tools.ts");
  await load("../skills/brainstorming.ts");
}
```

The loader identifies extensions by resolved module URL, so the same extension can be included from multiple roots without executing twice. It also reports circular inclusion. Keep dependency relationships explicit in code with `load(...)`; do not add hand-written ids, `defineExtension`, or `dependencies` manifests unless a future change justifies the extra protocol. Do not place concrete feature extensions or entrypoint extensions in `~/pi/extensions/base/`; that directory is reserved for composition infrastructure.

#### Session CWD Boundary

Extension code must treat the session cwd supplied by pi as the authority for workspace-local resources. Do not use `process.cwd()` to discover `.pi/settings.json`, `.pi/agents.ts`, `AGENTS.md`, workspace files, extension dependency markers, session directories, or any other cwd-scoped resource. This matters for pi-web and other long-running hosts: the process cwd can be the server/package directory while the active session cwd is a user-selected workspace.

Use the cwd from the relevant runtime surface instead:

- tool execution: `ctx.cwd`
- lifecycle events such as `session_start`: the event context `ctx.cwd`
- system-prompt events: `event.systemPromptOptions.cwd`
- resource discovery: `event.cwd`
- nested or resumed sessions: the session manager's recorded cwd when available

`process.cwd()` is acceptable only for process-level behavior that is intentionally independent of the active pi workspace, or as a last-resort fallback when a pi API genuinely does not provide a session cwd and the behavior remains correct in pi-web. If a registered tool description, prompt, or catalog depends on workspace-local files, build or refresh it from the session cwd rather than from extension module load time. Add a regression test where `process.cwd()` differs from the session cwd when fixing this class of bug.

#### Extensions With Their Own Dependencies

An extension that needs npm packages, such as `code/research/` and `code/terminal/`, keeps a `package.json` and lockfile beside it. `node_modules/` is ignored and installed by hand with `npm install` in that directory; pi resolves imports from the extension file's own directory, so no repository-level package is needed. Such an extension must still load without its dependencies: import native or optional packages lazily, and when one is missing disable the extension with one visible warning instead of failing the session.

#### Command-Running Tools And Tool Policy

Tool policies block tools by name, so a tool that can run commands or change files is another route around a policy that disables `bash`. When adding such a tool, add its names to `extensions/tool-policy/disable-basic-tools.ts`. Share the names through a dependency-free module, as `code/terminal/tool-names.ts` does, so the policy never imports a tool's runtime, and keep a test that compares the registered names with that list.

#### Interactive Terminal Tools

`extensions/code/terminal/` provides `terminal_start`, `terminal_send`, `terminal_close`, and `terminal_list`. Several of its constraints cannot be seen from the code, so they are recorded here:

- **Layers.** `core/` is pure terminal logic with no pi or native imports; `backend/node-pty.ts` is the only importer of the PTY addon; `terminal.ts`, `tools.ts`, and `present.ts` adapt it to pi. The PTY stays behind the `PtyBackend` type in `core/session.ts` so another backend can replace the addon without touching the rest. Keep `core/` and `backend/` free of TypeScript syntax that Node's type stripping rejects (parameter properties, enums), because the real-PTY smoke test runs them under plain Node.
- **Node only.** The addon loads under Bun but the child is hung up immediately and its output is lost, and Bun even installs a missing package on the fly. Support is therefore decided by an explicit runtime check, not by whether the import succeeds.
- **The model sees `content` only.** A tool result's `details` is for the UI and programmatic callers, so the terminal id and status are written into the result text as a trailer line.
- **Lifetime.** Terminals belong to one session and end with it: `session_shutdown` for every reason, idle expiry after 30 minutes, and a process-exit hook as a last resort. pi-web gives `session_shutdown` five seconds, so shutdown must stay bounded.
- **No secret redaction.** Typed input is part of the session record because the model's own message already contains it, so redacting a copy would only look safe. Tell callers to prefer SSH keys.
- **Default-preset timing.** The default preset is loaded from inside the `session_start` dispatch, and a handler registered during a dispatch does not take part in it. An extension in the default preset that must report something at startup also listens on `before_agent_start`.
- **Sequential execution.** Tool calls in one assistant turn run in parallel unless a tool declares otherwise; the terminal tools declare `sequential` because their order is part of their meaning.
- **Empty optional strings.** Models fill optional string parameters with `""`. An empty `prompt` means none was given; treating it as an expression would match any output.

#### Prompt Cache Keepalive

`extensions/cache/anthropic-cache-keepalive.ts` provides `/keepalive on|off` (bare `/keepalive` shows status). It is off by default and per session. While on and the session is idle, it sends the user message `[keepalive] Reply only "ok".` so Anthropic's 5-minute prompt cache of the whole conversation survives a slow reply. Several constraints cannot be seen from the code:

- **Why not pi's native `cacheWarming`.** Native warming replays the last request without touching history, which is cleaner, but it only runs for models that declare a `promptCache` lifetime, it is disabled for Anthropic models with budget-based thinking (`fk_free_proxy_claude`), it is gated on a $0.05 expected-savings estimate, and its idle horizon is a fixed 30 minutes. This extension sends a real message, so it works with any thinking mode and runs up to an hour, at the price of leaving the ping and its `ok` reply in the history. That price was accepted on purpose.
- **Bounds.** The interval is 290 s and the extension turns itself off after 12 consecutive pings (about 1 hour). Each ping costs a cache read of the whole prefix (about 0.1x input price); a lost cache costs about 1.15x more than a read, so beyond roughly 11 pings letting the cache expire is cheaper.
- **Timing base.** The next ping is due 290 s after the last provider request was sent, not after `agent_end`, because a long streamed answer would otherwise eat the margin. Whether Anthropic counts the TTL from request start or end is unverified; check `usage.cache_read_input_tokens` of the first reply after an idle gap.
- **Ping runs are tool-less.** `tool_call` is blocked while a ping run is active, so the model cannot act on the ping. Real user input resets the ping count and clears the pending timer. Never change thinking settings for a ping: that invalidates the cached messages.
- **Selection changes.** The cache is keyed on provider, model id and thinking level, so any change of these turns the keepalive off at once (`model_select`, `thinking_level_select`). A virtual model can resolve to another physical model per request; the extension compares the `model` field of each provider request and turns off when it changes. Compaction rewrites the prefix: it keeps the keepalive on, clears the count and starts timing at the next real request, so nothing is pinged for a cache that does not exist yet.
- **Anthropic only.** The command refuses other APIs, and a model switch to another API turns the keepalive off.

#### Cache-Window Timeout Guard

The same extension also keeps a tool from outliving the prompt cache. Anthropic counts the cache lifetime from the last provider request, so anything that keeps the agent busy longer than that window — a slow reply plus a long tool call with no request in between — makes the next request rewrite the whole prefix instead of reading it. This is not a rare edge: in session `01a22a4b` a 63.9 s reply followed by a 285 s bash call left 348.8 s between requests, so the next request wrote 132 749 tokens to the cache where a hit would have read the 121 794-token prefix and written only the ~11 k new tokens. Measured over that session, hits still occurred up to 315 s and the smallest miss was at 348 s.

The guard therefore shortens a tool's own timeout instead of interrupting anything. At `tool_call` it computes the rest of the 295 s window and, for a tool that accepts a `timeout`, writes that budget into `event.input.timeout` when the declared timeout is longer or missing. Pi's timeout then stops the command normally, the model receives a result, and the next request is sent while the prefix is still cached. When less than 5 s remain the call is blocked instead, because starting a command that dies in two seconds is worse than telling the model to background it. A `tool_result` handler appends one explanation, and only when the failure text matches the budget it imposed, so unrelated errors keep their own message.

- **Scope.** Only `bash` and `powershell` declare a timeout, so the guard covers exactly those. Tools without one — sub-agents, MCP calls, fetches — can still outlive the window; covering them would require aborting the run, which was rejected as too destructive. A reply that streams for longer than the window on its own is covered by neither mechanism.
- **Always on for Anthropic models.** The 5-minute TTL belongs to the provider, not to `/keepalive on`, so the guard does not wait for the command. Non-Anthropic models are untouched.
- **295 s, not 300 s.** A shell that ignores SIGTERM gets SIGKILL 5 s later, so the budget plus that grace period lands exactly on the deadline. The trade-off is that a long reply shrinks the tool budget for the whole turn; the guard is deliberately conservative rather than cost-free.
- **Cost.** A clamped command loses the work it had done, so the explanation tells the model to background long work or split it. That loss is the accepted price of never rewriting a large prefix because of a silent run.

### Sub-agents

Named sub-agents are registered through TypeScript index files, not by automatically scanning Markdown files:

```text
~/pi/agents.ts
<workspace>/.pi/agents.ts
```

The global index loads first. A workspace-local `.pi/agents.ts` loads second for the target project and shallow-merges same-name entries over global entries. Use this when a project needs to override a description or replace one prompt source without redefining every global agent.

Agent indexes may directly export a catalog object or export a function, sync or async, that returns a catalog object. Use a dynamic export only when the available agents or `mainAgent` must be derived from local state; the function is trusted local TypeScript code and receives `{ cwd, configPath, baseDir, scope }`. Returned catalogs may use the legacy flat shape or the structured catalog shape. Use the structured shape when a workspace needs a first-class main agent:

```ts
export default {
  mainAgent: "main",
  agents: {
    main: {
      description: "Primary workspace coordinator",
      systemPromptFile: "./prompts/main.md",
    },
    helper: {
      description: "Focused helper for this workspace",
      systemPromptFile: "./prompts/helper.md",
    },
  },
};
```

`mainAgent` names the non-workspace agent prompt injected into normal parent sessions by the agent-runtime extension. It must not reference an agent with `workspace`: workspace agents start child sessions and cannot provide a prompt for the current parent session. The sub-agent extension filters that runtime extension out of child resource loaders, so child sessions do not receive the main agent prompt; they receive only the requested named sub-agent prompt. This separation prevents main-agent delegation instructions from recursively leaking into worker agents.

The sub-agent extension also registers each running child in pi-web's private `globalThis.__piSessions` so pi-web can show it live. That registry is a private ABI: pi-web reads every value as its own wrapper, and a member the adapter lacks makes whole routes answer 500. When updating pi-web or touching the adapter, follow `extensions/code/agents/PI_WEB_LIVE_SESSION_ADAPTER_GUIDE.md`.

Each agent entry should include a `description` for the parent agent and exactly one source after merge. `systemPromptFiles` counts as one source, not one source per file. `systemPromptScript` executes local code, so use it only for trusted scripts that intentionally produce prompt text. The legacy flat shape remains valid for catalogs without a main agent:

```ts
export default {
  helper: {
    description: "Focused helper for this workspace",
    systemPromptFile: "./prompts/helper.md",
  },
};
```

Dynamic catalogs keep the same returned shapes:

```ts
export default async function agents(ctx) {
  return {
    mainAgent: "main",
    agents: {
      main: {
        description: "Primary workspace coordinator",
        systemPromptFile: "./prompts/main.md",
      },
    },
  };
}
```

Supported sources are:

- `systemPrompt` for inline prompt text.
- `systemPromptFile` for a single Markdown prompt file path, absolute or relative to the defining `agents.ts`.
- `systemPromptFiles` for multiple Markdown prompt file paths, absolute or relative to the defining `agents.ts`. Files are read in array order and joined with a blank line.
- `systemPromptScript` for a TypeScript script path, absolute or relative to the defining `agents.ts`. Pi runs it with `bun` from the `agents.ts` directory and uses stdout exactly as the prompt.
- `workspace` for a pi workspace path whose own settings, extensions, skills, and system prompt rules define the child session. Workspace agents do not receive an additional agent-specific prompt block.

Markdown files under `~/pi/agents/` are prompt assets only when referenced explicitly; they are no longer auto-registered as agents. Keep the global `~/pi/agents.ts` focused on reusable default agents. Prefer project `.pi/agents.ts` for project-specific names and overrides.

### Prompts

Store reusable prompt documents under `~/pi/prompts/` when they are standalone prompt assets, templates, or compatibility pointers. Prompt-writing standards that should be invoked as reusable behavior belong in skills under `~/agents/skills/`.

Before designing, editing, reviewing, or writing any prompt-like artifact, including this `AGENTS.md`, use the `prompt-best-practices` skill. Its complete standard is contained in:

```text
~/agents/skills/prompt-best-practices/SKILL.md
```

Apply that standard when updating this document: explain the maintenance context, desired outcomes, and important boundaries instead of accumulating brittle commands. This matters because `AGENTS.md` is prompt-loaded guidance; unclear or over-prescriptive edits can make future workspace maintenance less reliable.

When prompt-like text is embedded in executable source, such as TypeScript extension template strings, treat the edit as both prompt maintenance and source-code maintenance. First identify the carrier format and its escaping rules. In TS template literals, Markdown backticks and template-sensitive tokens such as `${...}` can break parsing unless escaped or avoided. Validate extension-source prompt edits with a TS-aware or pi-loader-equivalent check; `node --check` alone is not sufficient because it may accept constructs that the TypeScript extension loader rejects.

### Skills

Store reusable skill documents under:

```text
~/agents/skills/
```

This skills directory is intentionally outside `~/pi/workspaces/` and is not owned by any individual workspace. When a workspace, extension, or prompt needs to reference a shared skill, treat `~/agents/skills/` as the canonical source and refer to skills from there rather than copying them into the workspace. This keeps skill maintenance centralized and prevents workspace-specific duplicates from drifting apart.

### Runtime Pi Configuration Boundary

`~/pi` stores reusable pi assets and test workspaces, but it is not the home for all pi runtime user state. Runtime state for the installed agent lives under `~/.pi/agent/`. Keep this boundary clear so maintenance sessions do not search or edit the asset repository when the user is asking for a running pi configuration change.

Use this quick map for runtime configuration tasks:

```text
~/.pi/agent/models.json    custom providers and model metadata
~/.pi/agent/settings.json  defaultProvider, defaultModel, enabledModels, global extensions
~/.pi/agent/auth.json      auth state
~/.pi/agent/sessions/      saved sessions
```

For model, provider, default-model, enabled-model, auth, or session requests, inspect the relevant `~/.pi/agent/` files before searching `~/pi`. For model/provider/default-model changes, `models.json` and `settings.json` are usually the canonical starting point. If a requested model should match an existing model's limits or behavior, clone the closest existing entry and preserve unspecified fields. Keep `defaultProvider`, `defaultModel`, and `enabledModels` consistent when changing defaults.

### Tests And Fixtures

Store automated tests under `~/pi/tests/`. Shared or file-based test inputs belong under `~/pi/tests/fixtures/`, grouped by the feature, package, or external layout they emulate. Fixtures are deterministic test source assets and should be committed so a clean checkout can reproduce the test suite without depending on locally installed packages or runtime state.

Do not create competing fixture roots such as repository-level `fixtures/`, `test-fixtures/`, or extension-local fixture directories unless a test tool requires colocated files. Prefer `tests/fixtures/<feature-or-package-name>/` so future tests remain easy to discover and reuse.

Tests run with `bun test tests/*.test.ts`. Code that only works under Node, such as the PTY addon, is exercised from a Node child process that a Bun test starts and asserts on (`tests/terminal-pty.test.ts`); that test skips itself when the dependency is not installed. Tests that import an extension needing a host-provided package such as `typebox` mock it for the test file, since the repository has no root `node_modules/`.

Keep generated runtime output separate from fixtures. Files produced during extension or test execution belong in a clearly named `generated/`, cache, or temporary directory near the owning component and should be ignored when reproducible. Commit generated content only when its exact bytes are an intentional golden test input; place that content under `tests/fixtures/` and name it as a golden fixture.

### Workspaces

The root `~/pi` directory is a special workspace for maintaining this repository and all personal pi workspaces. Its `.pi/settings.json` should load maintenance-only extensions and workspace-local skills. Keep skills that are only useful for repository maintenance under `~/pi/.pi/skills/` so they do not conflict with the ignored `~/pi/skills` symlink to shared external skills.

Store test workspaces under `~/pi/workspaces/`.

Test workspaces should be real pi project directories with their own `.pi/settings.json`. Use them to test extension combinations before applying them to production projects or the root maintenance workspace.

Example from a workspace under `~/pi/workspaces/<name>`:

```json
{
  "extensions": [
    "../../../extensions/tool-policy/disable-basic-tools.ts"
  ]
}
```

Each workspace should include a short `README.md` explaining what is being tested and any sample files needed for manual verification.

## Safety Boundary

Extensions run with full local permissions. Treat every extension as executable code, not as configuration. Test new or risky extensions in `~/pi/workspaces/` before enabling them globally or in important projects.

## Current Reference Example

The first validated flow is:

```text
~/pi/extensions/tool-policy/disable-basic-tools.ts
~/pi/workspaces/disable-basic-tools-test/.pi/settings.json
```

The workspace loads only the `disable-basic-tools` extension and verifies that `bash`, `read`, `edit`, and `write` are unavailable or blocked.
