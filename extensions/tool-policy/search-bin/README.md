# Search command limits

These five executable scripts are copied from `mcp-shell/bin`. The `limit-search.ts` extension prepends this directory to PATH before each agent bash tool call, ahead of Pi's managed binaries and inherited PATH. The shared coding tools entrypoint loads the extension for the default preset, maintenance workspace, and Yggdrasil preset.

`rg`, `find`, `fd`, and `grep` receive a 200ms wall-clock execution budget. GNU `timeout` sends SIGTERM at the deadline and escalates to SIGKILL after another 50ms. Ordinary timeout returns status 124 and prints `MCP_SEARCH_TIMEOUT`; forced SIGKILL can return 137. Output produced before termination remains available.

For a search that intentionally needs more time, add `--unsafe` anywhere in its arguments:

```bash
rg --unsafe "pattern" /large/path
find /large/path --unsafe -name "*.json"
```

The wrapper removes `--unsafe` before invoking the real command. It resolves the underlying executable through the rest of PATH, skipping its own directory, including symlink aliases. Commands keep their original arguments, output, and exit codes when they finish within the budget.

Requirements: Bash, GNU coreutils (`timeout`, `dirname`, `cat`), and an installed underlying search executable. The budget covers the underlying command, not wrapper startup or PATH lookup.

Scope: agent bash tool calls and their child processes. User-entered `!` commands, extension processes, built-in search tools, and network searches are outside this hook. Absolute executable paths or a changed PATH can bypass it.
