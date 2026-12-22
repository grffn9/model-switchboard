import assert from "node:assert/strict";
import { test } from "node:test";
import { HIDDEN, scrubbed, shownArgs, shownCommand } from "../src/mcp-secrets.ts";

const server = (args: string[], env?: Record<string, string>, command = "npx") => ({
  name: "s",
  command,
  args,
  env,
});

test("flags, packages, paths, ports and variable names in arguments are shown as they are", () => {
  for (const args of [
    ["-y", "@modelcontextprotocol/server-filesystem@2.4.1", "C:\\My Notes", "/home/me/notes"],
    ["--directory", "./src", "run", "server.py", "--port", "3000"],
    ["/c", "npx", "-y", "@upstash/context7-mcp@latest"],
    ["run", "-i", "--rm", "-e", "GITHUB_TOKEN", "ghcr.io/github/github-mcp-server"],
    ["--transport=stdio", "-m", "mcp_server_git"],
  ]) {
    assert.deepEqual(shownArgs(server(args)), args);
  }
});

test("arguments that are or may be a password or token are hidden", () => {
  const cases: [string[], string[]][] = [
    [
      ["--api-key", "abc"],
      ["--api-key", HIDDEN],
    ],
    [["--token=abc"], [`--token=${HIDDEN}`]],
    [["--config=sk-ant-x9Y8"], [`--config=${HIDDEN}`]],
    [
      ["-e", "GITHUB_TOKEN=ghp_abc"],
      ["-e", `GITHUB_TOKEN=${HIDDEN}`],
    ],
    [["ghp_16C7e42F292c6912E7710c838347Ae178B4a"], [HIDDEN]],
    [["sk-proj-0a1b2c3d4e5f"], [HIDDEN]],
    [["hunter2"], [HIDDEN]],
    [["postgres://me:pw@db.test/main"], [HIDDEN]],
    [["https://mcp.test/v1?key=abc"], [`https://mcp.test/${HIDDEN}`]],
    [["https://me:pw@mcp.test"], [`https://mcp.test/${HIDDEN}`]],
    [["Authorization: Bearer abc"], [HIDDEN]],
    [["/hooks/T0123ABCD456789EFGH"], [HIDDEN]],
  ];
  for (const [args, expected] of cases) assert.deepEqual(shownArgs(server(args)), expected);
});

test("a path is hidden when any part of it looks like a token, even a folder's ordinary name", () => {
  for (const script of [
    "/srv/T0123ABCD456789EFGH/server.mjs",
    "C:\\hooks\\T0123ABCD456789EFGH\\server.mjs",
    // Too close to a token to tell apart, so a worktree's scripts are hidden too.
    "/dev/worktrees/208-keep-tokens-open/server.mjs",
  ]) {
    assert.deepEqual(shownArgs(server([script])), [HIDDEN]);
  }
  const short = "/dev/worktrees/208-tokens/server.mjs";
  assert.deepEqual(shownArgs(server([short])), [short]);
});

test("an argument that repeats a variable's value is hidden, however plain it looks", () => {
  assert.deepEqual(shownArgs(server(["run", "swordfish"], { PW: "swordfish" })), ["run", HIDDEN]);
});

test("a command is shown without arguments written into it", () => {
  assert.equal(shownCommand(server([], undefined, "npx")), "npx");
  const program = "C:\\Program Files\\nodejs\\node.exe";
  assert.equal(shownCommand(server([], undefined, program)), program);
  assert.equal(shownCommand(server([], undefined, "npx --token abc")), `npx ${HIDDEN}`);
  assert.equal(shownCommand(server([], undefined, "TOKEN=abc npx")), HIDDEN);
});

test("a message loses the server's variables and hidden arguments, and keeps its words", () => {
  const given = server(["--api-key", "key-in-args", "--pass=in-flag"], {
    TOKEN: "tok-secret",
    ON: "1",
  });
  assert.equal(
    scrubbed("1 bad token: tok-secret, key-in-args, in-flag", given),
    `1 bad token: ${HIDDEN}, ${HIDDEN}, ${HIDDEN}`,
  );
});
