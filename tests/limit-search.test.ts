import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import limitSearch, { prependSearchPath, SEARCH_BIN_DIRECTORY } from "../extensions/tool-policy/limit-search.ts";

const commands = ["rg", "find", "fd", "grep"];
let directory: string;
let realBin: string;
let wrapperAlias: string;

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), "pi-search-limit-"));
  realBin = join(directory, "real-bin");
  mkdirSync(realBin);
  for (const command of commands) {
    copyFileSync(resolve("tests/fixtures/search-limit/search-command"), join(realBin, command));
  }
  wrapperAlias = join(directory, "wrapper-alias");
  symlinkSync(SEARCH_BIN_DIRECTORY, wrapperAlias, "dir");
});

afterAll(() => rmSync(directory, { recursive: true, force: true }));

async function run(command: string, path = `${SEARCH_BIN_DIRECTORY}:${wrapperAlias}:${realBin}:/usr/bin:/bin`) {
  const child = Bun.spawn(["/bin/bash", "-c", command], {
    cwd: directory,
    env: { ...process.env, PATH: path },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
}

describe("search PATH injection", () => {
  test("bash hook overrides managed binaries with process cwd different from session cwd", async () => {
    const handlers = new Map<string, Function>();
    limitSearch({ on: (name: string, handler: Function) => handlers.set(name, handler) } as never);
    const event = { toolName: "bash", input: { command: "command -v rg find fd grep" } };
    handlers.get("tool_call")!(event, { cwd: directory });
    const result = await run(event.input.command, `${realBin}:/usr/bin:/bin`);
    expect(result.code).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual(commands.map((name) => join(SEARCH_BIN_DIRECTORY, name)));
    expect(process.cwd()).not.toBe(directory);

    const read = { toolName: "read", input: { path: "sample.txt" } };
    handlers.get("tool_call")!(read, { cwd: directory });
    expect(read.input).toEqual({ path: "sample.txt" });
  });

  test("directory shell quoting handles spaces, apostrophes and shell expansions", async () => {
    const unusualDirectory = `${directory}/a ' $HOME $(false)`;
    const result = await run(prependSearchPath('printf "%s\\n" "$PATH"', unusualDirectory), "/usr/bin:/bin");
    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe(`${unusualDirectory}:/usr/bin:/bin`);
  });
});

describe("copied search wrappers", () => {
  for (const command of commands) {
    test(`${command} preserves arguments and skips repeated/symlinked wrapper directories`, async () => {
      const result = await run(`${command} 'two words' '*.ts'`);
      expect(result).toEqual({ code: 0, stdout: "<two words>\n<*.ts>\n", stderr: "" });
    });

    test(`${command} terminates slow search and preserves partial output`, async () => {
      const result = await run(`${command} slow`);
      expect(result.code).toBe(124);
      expect(result.stdout).toBe("partial output\n");
      expect(result.stderr).toContain("MCP_SEARCH_TIMEOUT");
      expect(result.stderr).toContain(`command=${command}`);
      expect(result.stderr).toContain("limit_ms=200");
    });
  }

  test("--unsafe removes its argument anywhere and lets slow search finish", async () => {
    expect(await run("rg slow --unsafe")).toEqual({ code: 0, stdout: "partial output\ncompleted\n", stderr: "" });
    expect(await run("find --unsafe first --unsafe 'two words'")).toEqual({ code: 0, stdout: "<first>\n<two words>\n", stderr: "" });
  });

  test("grep and rg reading from a pipe are not time-limited; find and fd still are", async () => {
    expect(await run("echo | grep slow")).toEqual({ code: 0, stdout: "partial output\ncompleted\n", stderr: "" });
    expect(await run("echo | rg slow")).toEqual({ code: 0, stdout: "partial output\ncompleted\n", stderr: "" });
    expect((await run("echo | find slow")).code).toBe(124);
    expect((await run("grep slow </dev/null")).code).toBe(124);
  });

  test("normal no-match/error exit codes survive wrapping", async () => {
    expect((await run("grep exit 1")).code).toBe(1);
    expect((await run("rg exit 2")).code).toBe(2);
  });

  test("missing underlying executable produces explicit error", async () => {
    const result = await run(`'${SEARCH_BIN_DIRECTORY}/_search-wrapper' missing-search-command`);
    expect(result.code).toBe(127);
    expect(result.stderr).toContain("reason=underlying_command_not_found");
  });
});
