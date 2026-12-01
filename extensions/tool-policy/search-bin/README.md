# Search command limits

These five executable scripts are copied from `mcp-shell/bin`. The `limit-search.ts` extension prepends this directory to PATH before each agent bash tool call, ahead of Pi's managed binaries and inherited PATH. The shared coding tools entrypoint loads the extension for the default preset, maintenance workspace, and Yggdrasil preset.

`rg`, `find`, `fd`, and `grep` receive a 200ms wall-clock execution budget. GNU `timeout` sends SIGTERM at the deadline and escalates to SIGKILL after another 50ms. Ordinary timeout returns status 124 and prints `MCP_SEARCH_TIMEOUT`; forced SIGKILL can return 137. Output produced before termination remains available.

Never add `--unsafe` on your own initiative. Broad disk scans wear the disk and shorten its life. Ask the user for permission first, stating the path, the reason, and why a narrower search cannot answer the question. Use `--unsafe` only after explicit agreement.

The wrapper removes `--unsafe` before invoking the real command. It resolves the underlying executable through the rest of PATH, skipping its own directory, including symlink aliases. Commands keep their original arguments, output, and exit codes when they finish within the budget.

Pipe exemption: `grep` and `rg` run without the budget when their stdin is a pipe (`long-script | grep key`). The budget exists to limit disk scanning, and a pipe consumer reads a stream rather than scanning files. Agent bash calls start with stdin on `/dev/null`, so ordinary file searches stay limited. Caveat: `producer | grep -r pat dir` or `producer | rg pat dir` also has a pipe stdin and is therefore unlimited. `find` and `fd` never read stdin and are always limited.

Requirements: Bash, GNU coreutils (`timeout`, `dirname`, `cat`), and an installed underlying search executable. The budget covers the underlying command, not wrapper startup or PATH lookup.

Scope: agent bash tool calls and their child processes. User-entered `!` commands, extension processes, built-in search tools, and network searches are outside this hook. Absolute executable paths or a changed PATH can bypass it.
