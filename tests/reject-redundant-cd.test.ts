import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import rejectRedundantCd, { redundantCdTarget } from "../extensions/tool-policy/reject-redundant-cd.ts";

// Created at module load because the test names below need the paths.
const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-redundant-cd-")));
const cwd = join(root, "project");
const alias = join(root, "project-alias");
mkdirSync(join(cwd, "sub"), { recursive: true });
symlinkSync(cwd, alias, "dir");

afterAll(() => rmSync(root, { recursive: true, force: true }));

function toolCall(toolName: string, input: Record<string, unknown>, sessionCwd = cwd) {
  const handlers = new Map<string, Function>();
  rejectRedundantCd({ on: (name: string, handler: Function) => handlers.set(name, handler) } as never);
  const handler = handlers.get("tool_call")!;
  return handler({ toolName, input }, { cwd: sessionCwd }) as { block?: boolean; reason?: string } | undefined;
}

describe("redundant cd into the session cwd", () => {
  const blocked = [
    `cd ${cwd} && ls`,
    `cd ${cwd}`,
    `cd ${cwd}/ && ls`,
    `cd ${cwd}/sub && ls`,
    `cd "${cwd}/sub" && ls`,
    `cd '${cwd}' && ls`,
    `(cd ${cwd} && ls)`,
    `  cd ${cwd} && ls`,
    `cd ${cwd}\nls`,
    `cd ${cwd}; ls`,
  ];

  for (const command of blocked) {
    test(`blocks: ${JSON.stringify(command)}`, () => {
      expect(redundantCdTarget(command, cwd)).not.toBeNull();
    });
  }

  test("blocks a symlinked alias of the cwd", () => {
    expect(redundantCdTarget(`cd ${alias} && ls`, cwd)).not.toBeNull();
    expect(redundantCdTarget(`cd ${cwd} && ls`, alias)).not.toBeNull();
  });

  test("blocks through a path that climbs back into the cwd", () => {
    expect(redundantCdTarget(`cd ${cwd}/sub/.. && ls`, cwd)).not.toBeNull();
  });

  test("reports one actionable line that says nothing ran", () => {
    expect(toolCall("bash", { command: `cd ${cwd} && ls` })).toEqual({
      block: true,
      reason:
        "Error: not executed — nothing ran. Never cd into the session cwd or any directory below it; " +
        "commands already start there, so use relative paths.",
    });
  });

  test("touches no other tool and no other command", () => {
    expect(toolCall("read", { path: `${cwd}/sub` })).toBeUndefined();
    expect(toolCall("bash", { command: "ls" })).toBeUndefined();
  });
});

describe("commands that keep their own cd", () => {
  const allowed = [
    "ls",
    "cd sub && ls",
    "cd .. && ls",
    `cd ${cwd}-research && ls`,
    "cd /tmp && ls",
    `git -C ${cwd} status`,
    `ls && cd ${cwd}`,
    `cat <<'EOF'\ncd ${cwd} && ls\nEOF`,
    `echo "cd ${cwd}"`,
    "cwd=1 && echo",
    `cd`,
    `cd -- ${cwd}`,
  ];

  for (const command of allowed) {
    test(`allows: ${JSON.stringify(command)}`, () => {
      expect(redundantCdTarget(command, cwd)).toBeNull();
    });
  }
});
