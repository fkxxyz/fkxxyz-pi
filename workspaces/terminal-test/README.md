# Terminal Test Workspace

Manual check of the interactive terminal tools (`terminal_start`, `terminal_send`, `terminal_close`, `terminal_list`) from `extensions/code/terminal/`.

`.pi/disable-preset` turns the default preset off, and `.pi/settings.json` loads only the terminal extension, so pi's built-in tools plus these four are all the agent has.

## Setup

```bash
(cd ~/pi/extensions/code/terminal && npm install)   # once; installs the PTY addon
cd ~/pi/workspaces/terminal-test
gcc -g -O0 -o hello hello.c                          # for the gdb check; the binary is not committed
pi
```

Run pi with Node.js. Under Bun, or without the install, the tools are not registered and pi shows one warning.

## Sample files

- `ask.sh` asks for a name, a y/n confirmation, and a passphrase, like an installer would.
- `hello.c` sums factorials in a loop, a small target for a debugger.

## Things to check

Ask the agent in plain language and watch which tools it chooses and how it fills the parameters.

1. **Installer-style questions.** "Run `./ask.sh` and answer Ada, y, and a passphrase." It should use the terminal tools, not `bash`, and end with the final line the script prints.
2. **A REPL.** "Start a Python REPL, compute `2**100`, then exit it." The terminal should report `exited` after `exit()`.
3. **A debugger.** "Debug `./hello` with gdb: break in `factorial`, run, and show the backtrace." It should start with `set pagination off` and pass a `(gdb) ` prompt.
4. **A command that finishes on its own.** "List the files here." It should use `bash`, not open a terminal.
5. **Cleanup.** Ask it to start a terminal and then `/new` or quit; `ps` should show no leftover `python3` or `ask.sh`. Also check that a terminal it forgot to close does not outlive the session.
6. **Long output.** "Start a shell and print 5000 lines." The result should show the tail and name a file under `/tmp/pi-terminal-*` that holds the full text.
7. **A wrong id after a reload.** After `/reload`, `terminal_send` with an old id should fail with `terminal_not_found` and say terminals end on reload.
8. **ssh.** Needs a host you can reach: start `ssh host`, answer a password or host-key question, run a command, and `terminal_close`. Prefer a key; typed passwords stay in the session record.
9. **Policy.** Add `../../../extensions/tool-policy/disable-basic-tools.ts` to `.pi/settings.json`: `bash`, `read`, `edit`, `write`, and all four terminal tools should be unavailable and blocked.

Automated tests that need no model live in `~/pi/tests/terminal-*.test.ts`.
