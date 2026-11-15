# Personal pi Workflow Repository

This repository stores a personal pi workflow library: reusable extensions, preset entrypoints, prompt documents, and test workspaces. It is meant to be portable enough to clone and maintain as code while keeping machine-specific paths, local services, and external personal assets out of git.

## What Belongs Here

- `.pi/` contains configuration for the special root maintenance workspace.
- `AGENTS.md` documents repository-specific guidance loaded by the root maintenance workspace.
- `agents.ts` is the global sub-agent index used by `extensions/code/agents/sub-agent.ts`.
- `extensions/` contains reusable pi extensions grouped by purpose.
- `extensions/entrypoints/` contains composition entrypoints that load reusable extensions through the shared loader.
- `extensions/base/` contains shared infrastructure, such as the extension loader and personal config reader.
- `prompts/` contains reusable prompt/context documents.
- `workspaces/` contains small pi projects for testing extension combinations.
- `.env.example.json` documents local configuration keys without exposing real values.

External shared skills and agent prompt libraries are intentionally not vendored into this repository. Local symlinks can expose them to extensions and workspaces during use, while `.gitignore` keeps those symlinks out of git. The committed `agents.ts` indexes selected prompts from those local libraries; machines using those entries need the corresponding ignored symlink targets.

## Required Local Configuration

Some extensions depend on machine-specific values such as personal service URLs or preferred project directories. Those values must live in a local ignored file:

```text
.env.json
```

Start from the committed example:

```bash
cp .env.example.json .env.json
```

Then replace placeholder values with local values:

```json
{
  "markdownPreview": {
    "baseUrl": "https://md.example.local"
  },
  "exaMcp": {
    "url": "https://exa.example.local/mcp"
  },
  "markitdownMcp": {
    "url": "http://127.0.0.1:3001/mcp/"
  },
  "projectDirectories": {
    "thirdPartyRepos": "/path/to/src",
    "thirdPartyRepoExample": "/path/to/src/vendor/repo",
    "personalProjects": "/path/to/pro",
    "personalProjectExample": "/path/to/pro/my-project"
  }
}
```

If `.env.json` is missing, invalid, or missing a required field, the affected extension logs a warning and does nothing. This keeps the repository safe to clone without accidentally exposing or depending on private infrastructure.

Current `.env.json` consumers:

- `extensions/interaction/markdown-preview-links.ts` uses `markdownPreview.baseUrl`.
- `extensions/code/research/exa-mcp.ts` uses `exaMcp.url`.
- `extensions/code/research/markitdown-mcp.ts` uses `markitdownMcp.url`.
- `extensions/code/environment/project-directory-rules.ts` uses `projectDirectories.*`.

## Local Symlinks

The repository expects optional local symlinks for external personal assets:

```text
skills -> ~/agents/skills
agents/cclover -> <local agent prompt library>
```

These symlinks are ignored by git because their targets are machine-specific. Extensions that need shared skills resolve them through the ignored `skills` symlink using paths relative to the extension file.

Workspaces may contain relative symlinks such as:

```text
workspaces/clover8/.pi/APPEND_SYSTEM.md -> ../../../agents/cclover/clover8.md
```

Those workspace symlinks are safe to commit when their link text is relative and does not expose local absolute paths. They will work on machines where the corresponding ignored `agents/...` symlink exists.

## Sub-agent Index

The sub-agent extension loads named agents from TypeScript index files instead of scanning Markdown files automatically:

```text
~/pi/agents.ts
<project>/.pi/agents.ts
```

The global index loads first. A project's `.pi/agents.ts` loads second and shallow-merges same-name agents over the global entry, so a project can override only fields such as `description` while inheriting the prompt source.

Agent indexes may directly export a catalog object or export a sync/async function that returns a catalog object. Use a function when the available agents or `mainAgent` must be derived from local state; it receives `{ cwd, configPath, baseDir, scope }`. Returned catalogs support both the legacy flat shape and a structured catalog shape. Use the structured shape when a workspace needs a first-class main agent:

```ts
export default {
  mainAgent: "main",
  agents: {
    main: {
      description: "Primary workspace coordinator",
      systemPromptFile: "./prompts/main.md",
    },
    helper: {
      description: "Focused helper for this project",
      systemPromptFile: "./prompts/helper.md",
    },
  },
};
```

`mainAgent` must name a non-workspace agent and is injected into normal parent sessions by `extensions/code/agents/agent-runtime.ts`. An agent with `workspace` starts a child session, so it cannot provide the current parent session's prompt. Child sessions created by the sub-agent extension filter that runtime extension from their resource loader, so sub-agents receive only their requested named-agent prompt and not the main agent prompt.

Each agent needs a `description` for parent-agent selection and exactly one source after merge. The legacy flat shape is still valid:

```ts
export default {
  helper: {
    description: "Focused helper for this project",
    systemPromptFile: "./prompts/helper.md",
  },
};
```

Dynamic catalogs return the same shapes:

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

Supported sources:

- `systemPrompt`: inline prompt text.
- `systemPromptFile`: single `.md` prompt path, absolute or relative to the defining `agents.ts`.
- `systemPromptFiles`: multiple `.md` prompt paths, absolute or relative to the defining `agents.ts`; files are read in array order and joined with a blank line.
- `systemPromptScript`: TypeScript script path, absolute or relative to the defining `agents.ts`; pi runs it with `bun` from the `agents.ts` directory and uses stdout exactly as the prompt.
- `workspace`: workspace path whose own `.pi/settings.json`, extensions, skills, and system prompt rules define the child session; no agent-specific prompt block is injected.

Markdown files under `~/pi/agents/` are no longer auto-registered. They can still be referenced explicitly with `systemPromptFile`.

## Default Preset Flow

The globally enabled entrypoint should be:

```text
extensions/base/conditional-preset-loader.ts
```

It checks for a `.pi/disable-preset` marker in the current directory or an ancestor. When no marker is present, it loads:

```text
extensions/entrypoints/default.ts
```

The default entrypoint reads:

```text
extensions/entrypoints/default-preset.json
```

That JSON file lists the concrete feature extensions in the default preset. This keeps global conditional loading, preset orchestration, and preset contents separate and easy to audit.

## Workspaces

The root repository directory is also a special pi workspace for maintaining the repository and all personal pi workspaces. Its configuration lives in:

```text
.pi/settings.json
```

Repository-maintenance skills that should not be shared globally live under:

```text
.pi/skills/
```

These workspace-local skills are separate from the ignored `skills -> ~/agents/skills` symlink used for external shared skills.

Each directory under `workspaces/` is a separate test or fixture pi project with its own `.pi/settings.json`. Resource paths in project settings are relative to `.pi`, so a workspace can load repository extensions without absolute paths:

```json
{
  "extensions": [
    "../../../extensions/tool-policy/disable-basic-tools.ts"
  ]
}
```

Useful workspaces include:

- `~/pi/` for maintaining this repository and all personal pi workspaces.
- `workspaces/disable-basic-tools-test/` for testing the tool-blocking policy extension.
- `workspaces/terminal-test/` for manually trying the interactive terminal tools.
- `workspaces/caveman-test/` for testing interaction style extensions.
- `workspaces/chat/` for a minimal chat workspace with tools disabled.

## Important Extensions

- `extensions/code/code.ts` composes the main coding workflow extensions through focused subcategory entrypoints.
- `extensions/interaction/interaction.ts` composes interaction style and progress-message extensions.
- `extensions/code/agents/sub-agent.ts` adds delegated sub-agent tools. Its pi-web live-session adapter (a private-ABI workaround) is documented in `extensions/code/agents/PI_WEB_LIVE_SESSION_ADAPTER_GUIDE.md`.
- `extensions/code/research/exa-mcp.ts` bridges Exa MCP tools when `exaMcp.url` is configured.
- `extensions/code/terminal/terminal.ts` adds `terminal_start`, `terminal_send`, `terminal_close`, and `terminal_list` for programs that need input over several calls (debuggers, ssh logins, REPLs, installers). It is part of the default preset and needs the dependency install described in [Extension Dependencies](#extension-dependencies).
- `extensions/system-prompt/simplify-system-prompt.ts` simplifies pi's default prompt and blocks image inputs.
- `extensions/tool-policy/disable-basic-tools.ts` removes and hard-blocks the built-in `bash`, `read`, `edit`, and `write` tools and the four terminal tools.
- `extensions/tool-policy/limit-search.ts` prepends bundled search wrappers to PATH before agent bash calls. The shared coding tools entrypoint enables a 200ms search budget for `rg`, `find`, `fd`, and `grep`; `--unsafe` permits intentionally slower searches. See [search limits](extensions/tool-policy/search-bin/README.md) and the isolated `workspaces/search-limit-test/` workspace.
- `extensions/tool-policy/reject-redundant-cd.ts` blocks an agent bash call that starts with `cd` into the session cwd or below it, with the reason `cwd is already <path>; retry with a relative path`, because the session shell already runs there. It is loaded before `limit-search.ts` so it reads the command as the model wrote it.

## Extension Dependencies

Extensions that need npm packages keep their own `package.json` beside them. Install them once per checkout:

```bash
(cd extensions/code/research && npm install)
(cd extensions/code/terminal && npm install)
```

Do not install with `--omit=optional`: the terminal extension's PTY addon (`@lydell/node-pty`) ships its binary as an optional per-platform package. Without it, or when pi runs under Bun or on Windows, the terminal tools are not registered and pi shows one warning explaining why.

## Git Hygiene

Do not commit machine-specific state or generated dependencies. `.gitignore` excludes:

- `.env.json`
- `skills`
- `agents/cclover`
- `node_modules/`
- common secret, database, and log files

Before committing, check staged files and scan for known private markers:

```bash
git ls-files | sort
git grep -n -F '/home/<local-user>' || true
git grep -n -F '/run/media/<local-user>' || true
git grep -n -E '<private-domain-pattern>' || true
```

Also run a dedicated secret scanner or a local ad-hoc pattern check for credentials before publishing. The exact scan patterns can be adjusted, but the goal is stable: committed files should not contain private absolute paths, local service domains, credentials, generated dependency directories, or machine-local symlink targets.

## Quick Usage

Run an extension temporarily:

```bash
pi -e ~/pi/extensions/tool-policy/disable-basic-tools.ts
```

Use a test workspace:

```bash
cd ~/pi/workspaces/disable-basic-tools-test
pi
```

Preview configured extension dependencies from the maintenance workspace with the bundled skill helper:

```bash
cd ~/pi
.pi/skills/pi/extension-dependency-preview/scripts/preview.sh
```
