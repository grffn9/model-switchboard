import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { type TestContext, test } from "node:test";
import { configPlaces, findMcpServers, parseJsonc } from "../src/found-servers.ts";
import type { FindOptions } from "../src/found-servers.ts";

/** A home folder of fixtures, so no test reads your real config files. */
function tempHome(t: TestContext) {
  const home = mkdtempSync(path.join(os.tmpdir(), "switchboard-found-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const roots = [path.join(home, "dev")];
  const options: FindOptions = { home, env: {}, platform: process.platform, roots };
  const write = (file: string, content: unknown) => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
  };
  const place = (kind: string) => {
    const found = configPlaces(options).find((entry) => entry.kind === kind);
    assert.ok(found);
    return found.file;
  };
  return { home, options, write, place, project: path.join(home, "dev", "app") };
}

test("each app's config file is where that app keeps it on Windows, macOS and Linux", () => {
  const files = (home: string, platform: NodeJS.Platform, env = {}) =>
    configPlaces({ home, platform, env }).map((place) => place.file);
  assert.deepEqual(files("C:\\Users\\me", "win32", { APPDATA: "D:\\Roaming" }), [
    "D:\\Roaming\\Claude\\claude_desktop_config.json",
    "C:\\Users\\me\\.claude.json",
    "D:\\Roaming\\Code\\User\\mcp.json",
  ]);
  assert.equal(
    files("C:\\Users\\me", "win32")[2],
    "C:\\Users\\me\\AppData\\Roaming\\Code\\User\\mcp.json",
  );
  assert.deepEqual(files("/Users/me", "darwin"), [
    "/Users/me/Library/Application Support/Claude/claude_desktop_config.json",
    "/Users/me/.claude.json",
    "/Users/me/Library/Application Support/Code/User/mcp.json",
  ]);
  assert.deepEqual(files("/home/me", "linux"), [
    "/home/me/.config/Claude/claude_desktop_config.json",
    "/home/me/.claude.json",
    "/home/me/.config/Code/User/mcp.json",
  ]);
  assert.deepEqual(
    files("/home/me", "linux", { XDG_CONFIG_HOME: "/cfg", CLAUDE_CONFIG_DIR: "/work" }),
    [
      "/cfg/Claude/claude_desktop_config.json",
      "/home/me/.claude.json",
      "/work/.claude.json",
      "/cfg/Code/User/mcp.json",
    ],
  );
});

test("servers from every app are found with their command, args and env", async (t) => {
  const { options, write, place, project } = tempHome(t);
  write(place("claude-desktop"), {
    mcpServers: { "My Files!": { command: "npx", args: ["-y", "files"], env: { TOKEN: "t" } } },
  });
  write(place("claude-code"), {
    mcpServers: { mine: { type: "stdio", command: "mine" } },
    projects: { [project]: { mcpServers: { local: { command: "local" } } }, other: {} },
  });
  write(path.join(project, ".mcp.json"), { mcpServers: { shared: { command: "shared" } } });
  write(
    place("vscode"),
    `{ // servers for every workspace
      "servers": {
        /* with a URL in a string */
        "code": { "type": "stdio", "command": "code", "args": ["http://x.test/a,]"],
          "env": { "PORT": 80, "UNSET": null }, },
      },
    }`,
  );
  const found = await findMcpServers(options);
  assert.deepEqual(
    found.map(({ config, from }) => [from[0]?.label, config]),
    [
      [
        "Claude Desktop",
        { name: "My-Files", command: "npx", args: ["-y", "files"], env: { TOKEN: "t" } },
      ],
      ["Claude Code", { name: "mine", command: "mine", args: [] }],
      ["Claude Code in app", { name: "local", command: "local", args: [], cwd: project }],
      [
        "VS Code",
        { name: "code", command: "code", args: ["http://x.test/a,]"], env: { PORT: "80" } },
      ],
      ["app/.mcp.json", { name: "shared", command: "shared", args: [], cwd: project }],
    ],
  );
  assert.ok(found.every((server) => server.blocked === null));
});

test(
  "Claude Desktop from the Microsoft Store is read from its own folder",
  { skip: process.platform !== "win32" },
  async (t) => {
    const { home, options, write } = tempHome(t);
    const store = path.join(home, "AppData", "Local", "Packages", "Claude_abc", "LocalCache");
    write(path.join(store, "Roaming", "Claude", "claude_desktop_config.json"), {
      mcpServers: { a: { command: "a" } },
    });
    assert.deepEqual(
      (await findMcpServers(options)).map(({ config }) => config.name),
      ["a"],
    );
  },
);

test("missing, unreadable and malformed files and entries are skipped quietly", async (t) => {
  const { options, write, place, project } = tempHome(t);
  assert.deepEqual(await findMcpServers(options), []);
  write(place("claude-desktop"), '{ "mcpServers": { "a": ');
  mkdirSync(place("claude-code"), { recursive: true });
  write(place("vscode"), "[]");
  write(path.join(project, ".mcp.json"), {
    mcpServers: {
      http: { type: "http", url: "https://mcp.test" },
      text: "npx",
      args: { command: "npx", args: "-y" },
      env: { command: "npx", env: { A: { b: 1 } } },
      nul: { command: "npx", env: { A: "a\0b" } },
      fine: { command: "npx" },
    },
  });
  assert.deepEqual(
    (await findMcpServers(options)).map(({ config }) => config.name),
    ["fine"],
  );
});

test("a server several apps share is listed once, with every place it came from", async (t) => {
  const { options, write, place } = tempHome(t);
  const same = { command: "npx", args: ["x"], env: { A: "1", B: "2" } };
  write(place("claude-desktop"), { mcpServers: { x: same } });
  write(place("vscode"), { servers: { x: { ...same, env: { B: "2", A: "1" } } } });
  write(place("claude-code"), { mcpServers: { x: { ...same, env: { A: "other" } } } });
  const found = await findMcpServers(options);
  assert.deepEqual(
    found.map(({ from }) => from.map(({ label }) => label)),
    [["Claude Desktop", "VS Code"], ["Claude Code"]],
  );
  assert.notEqual(found[0]?.id, found[1]?.id);
});

test("a server that relies on the other app is blocked, and the reason holds no secret", async (t) => {
  const { options, write, place } = tempHome(t);
  write(place("vscode"), {
    servers: {
      input: { command: "a", env: { T: "${input:token}" } },
      env: { command: "a", args: ["${TOKEN:-sk-default}", "${sk-odd!}"] },
      file: { command: "a", envFile: "/x/.env" },
      box: { command: "a", sandboxEnabled: true },
    },
  });
  const reasons = (await findMcpServers(options)).map((server) => server.blocked ?? "");
  assert.match(reasons[0] ?? "", /\$\{input:token\}/);
  assert.match(reasons[1] ?? "", /\$\{TOKEN\}, a placeholder/);
  assert.match(reasons[2] ?? "", /from a file/);
  assert.match(reasons[3] ?? "", /sandbox/);
  assert.doesNotMatch(reasons.join(), /sk-/);
});

test("relative paths in a project's config start from that project", async (t) => {
  const { options, write, project } = tempHome(t);
  write(path.join(project, "src", "server.ts"), "");
  write(path.join(project, "run"), "");
  write(path.join(project, ".mcp.json"), {
    mcpServers: {
      a: { command: "node", args: ["src/server.ts", "run", "@scope/pkg", "--x", "./data", "."] },
      b: { command: "./bin/server", cwd: "sub" },
    },
  });
  const [a, b] = await findMcpServers(options);
  assert.deepEqual(a?.config.args, [
    path.join(project, "src", "server.ts"),
    "run",
    "@scope/pkg",
    "--x",
    path.join(project, "data"),
    project,
  ]);
  assert.equal(b?.config.command, path.join(project, "sub", "bin", "server"));
});

test("a server starts in its project, or in its entry's own cwd, and elsewhere gets no folder", async (t) => {
  const { home, options, write, place, project } = tempHome(t);
  const elsewhere = path.join(home, "elsewhere");
  const run = { command: "npm", args: ["run", "mcp"] };
  write(path.join(project, ".mcp.json"), {
    mcpServers: {
      project: run,
      inside: { ...run, cwd: "sub" },
      outside: { ...run, cwd: elsewhere },
      nul: { ...run, cwd: "a\0b" },
    },
  });
  write(place("claude-desktop"), {
    mcpServers: { plain: run, empty: { ...run, cwd: "" }, own: { ...run, cwd: elsewhere } },
  });
  const found = await findMcpServers(options);
  assert.deepEqual(Object.fromEntries(found.map(({ config }) => [config.name, config.cwd])), {
    plain: undefined,
    empty: undefined,
    own: elsewhere,
    project,
    inside: path.join(project, "sub"),
    outside: elsewhere,
  });
});

test("the same command in two projects is two servers, since each starts in its own", async (t) => {
  const { home, options, write } = tempHome(t);
  for (const name of ["one", "two"]) {
    write(path.join(home, "dev", name, ".mcp.json"), {
      mcpServers: { mcp: { command: "npm", args: ["run", "mcp"] } },
    });
  }
  const found = await findMcpServers(options);
  assert.equal(found.length, 2);
  assert.notEqual(found[0]?.id, found[1]?.id);
});

test("JSON with comments, trailing commas and a byte order mark is read, strings untouched", () => {
  assert.deepEqual(
    parseJsonc('\uFEFF{"a": "// no \\" /* no */ ,}", /* b */ "c": [1, 2,], // d\n}'),
    {
      a: '// no " /* no */ ,}',
      c: [1, 2],
    },
  );
  assert.throws(() => parseJsonc("{"));
});
