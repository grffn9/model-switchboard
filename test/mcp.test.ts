import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { McpHub, mcpLine, parseSlashArgs, type McpServerStatus } from "../src/mcp.ts";
import { freePort } from "./helpers.ts";

const fixture = path.join(import.meta.dirname, "fixtures", "prompt-server.mjs");
const root = path.resolve(import.meta.dirname, "..");

test("connects over stdio, lists prompts and renders them", async () => {
  const hub = new McpHub([{ name: "library", command: "node", args: [fixture] }], root);
  try {
    await hub.connectAll();
    assert.deepEqual(hub.status(), [
      { name: "library", connected: true, connecting: false, promptCount: 1, error: null },
    ]);
    const prompts = await hub.listPrompts();
    assert.equal(prompts[0]?.name, "code-review");
    assert.equal(prompts[0]?.server, "library");
    assert.equal(
      await hub.renderPrompt("library", "code-review", { focus: "security" }),
      "Review with focus on security.",
    );
  } finally {
    await hub.close();
  }
});

test("expands slash commands and keeps trailing text", async () => {
  const hub = new McpHub([{ name: "library", command: "node", args: [fixture] }], root);
  try {
    await hub.connectAll();
    assert.deepEqual(await hub.expandSlash('/code-review focus="error handling" check auth.ts'), {
      text: "Review with focus on error handling.\n\ncheck auth.ts",
      name: "code-review",
      template: "Review with focus on error handling.",
      request: "check auth.ts",
    });
    assert.equal(await hub.expandSlash("/not-a-prompt hello"), null);
    assert.equal(await hub.expandSlash("/usr/bin/env is a path"), null);
  } finally {
    await hub.close();
  }
});

const libraryFixture = path.join(import.meta.dirname, "fixtures", "library-server.mjs");

async function withLibrary(run: (hub: McpHub) => Promise<void>): Promise<void> {
  const hub = new McpHub([{ name: "library", command: "node", args: [libraryFixture] }], root);
  try {
    await hub.connectAll();
    await run(hub);
  } finally {
    await hub.close();
  }
}

test("asking in words to load a prompt expands it, with the rest as your request", async () => {
  await withLibrary(async (hub) => {
    assert.deepEqual(
      await hub.expand("Load the implement feature prompt. Implement dark mode in settings."),
      {
        text: "Implement the feature with TDD.\n\nImplement dark mode in settings.",
        name: "implement-feature",
        template: "Implement the feature with TDD.",
        request: "Implement dark mode in settings.",
      },
    );
    const cases: [input: string, request: string][] = [
      ["load the implement-feature prompt: Implement dark mode", "Implement dark mode"],
      ["Please use my Implement Feature prompt and implement dark mode", "implement dark mode"],
      [
        "Use the implement_feature prompt from the prompt library, then implement dark mode",
        "implement dark mode",
      ],
      ["Run the library:implement-feature prompt.\nImplement dark mode", "Implement dark mode"],
      ["Load the implement feature prompt", ""],
    ];
    for (const [input, request] of cases) {
      const expanded = await hub.expand(input);
      assert.equal(expanded?.name, "implement-feature", input);
      assert.equal(expanded?.request, request, input);
    }
  });
});

test("a prompt whose name ends in 'prompt' loads by its full name", async () => {
  await withLibrary(async (hub) => {
    const expanded = await hub.expand("Use the create prompt prompt to make a git one");
    assert.equal(expanded?.name, "create-prompt");
    assert.equal(expanded?.request, "to make a git one");
  });
});

test("a prompt loads by a loose name, in any word order and form", async () => {
  await withLibrary(async (hub) => {
    assert.deepEqual(
      await hub.expand("Load the feature implementation prompt. Implement dark mode in settings."),
      {
        text: "Implement the feature with TDD.\n\nImplement dark mode in settings.",
        name: "implement-feature",
        template: "Implement the feature with TDD.",
        request: "Implement dark mode in settings.",
      },
    );
    const cases: [input: string, name: string][] = [
      ["Load feature implementation prompt. Implement dark mode", "implement-feature"],
      ["Use the reviewing code prompt on auth.ts", "code-review"],
      ["Load the prompt creation prompt", "create-prompt"],
    ];
    for (const [input, name] of cases) {
      assert.equal((await hub.expand(input))?.name, name, input);
    }
  });
});

test("a loose name that fits two prompts loads neither, but an exact name still loads", async () => {
  await withLibrary(async (hub) => {
    assert.equal(await hub.expand("Load the tests writing prompt. Go."), null);
    assert.equal((await hub.expand("Load the write tests prompt. Go."))?.name, "write-tests");
    assert.equal((await hub.expand("Load the test writing prompt. Go."))?.name, "test-writing");
  });
});

test("words that only mention a prompt, or name none in the library, are left alone", async () => {
  await withLibrary(async (hub) => {
    assert.equal(await hub.expand("Load the system prompt into the model"), null);
    assert.equal(await hub.expand("Why does my app ignore the implement feature prompt?"), null);
    assert.equal(await hub.expand("Implement dark mode"), null);
  });
});

test("slash commands forgive case and underscores in the name", async () => {
  await withLibrary(async (hub) => {
    assert.equal((await hub.expand("/Implement_Feature dark mode"))?.name, "implement-feature");
    assert.equal((await hub.expand("/implement-feature dark mode"))?.request, "dark mode");
  });
});

test("a missing server reports offline instead of crashing", async () => {
  const missing = path.join(root, "test", "fixtures", "does-not-exist.mjs");
  const hub = new McpHub([{ name: "gone", command: "node", args: [missing] }], root);
  try {
    await hub.connectAll();
    const [status] = hub.status();
    assert.equal(status?.connected, false);
    assert.ok(status?.error);
    assert.deepEqual(await hub.listPrompts(), []);
  } finally {
    await hub.close();
  }
});

test("a server that only has tools is connected, started once and never asked for prompts", async () => {
  const tools = path.join(import.meta.dirname, "fixtures", "tools-server.mjs");
  const dir = await mkdtemp(path.join(os.tmpdir(), "switchboard-mcp-"));
  const log = path.join(dir, "log.txt");
  const hub = new McpHub(
    [
      { name: "tools", command: "node", args: [tools, log] },
      { name: "library", command: "node", args: [fixture] },
    ],
    root,
  );
  const connected = [
    { name: "tools", connected: true, connecting: false, promptCount: 0, error: null },
    { name: "library", connected: true, connecting: false, promptCount: 1, error: null },
  ];
  try {
    await hub.connectAll();
    assert.deepEqual(hub.status(), connected);
    assert.deepEqual(
      (await hub.listPrompts()).map((prompt) => prompt.server),
      ["library"],
    );
    // Past the 2 seconds after which a failed connection is tried again.
    await sleep(2500);
    assert.deepEqual(hub.status(), connected);
    assert.equal(await readFile(log, "utf8"), "started\n");
  } finally {
    await hub.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("parseSlashArgs reads key=value pairs then free text", () => {
  assert.deepEqual(parseSlashArgs("a=1 b=\"two words\" c='three' and the rest"), {
    args: { a: "1", b: "two words", c: "three" },
    remainder: "and the rest",
  });
  assert.deepEqual(parseSlashArgs("just text a=1"), { args: {}, remainder: "just text a=1" });
});

test("servers can be added and removed while running", async () => {
  const library = { name: "library", command: "node", args: [fixture] };
  const notes = { name: "notes", command: "node", args: [fixture] };
  const hub = new McpHub([library], root);
  try {
    await hub.connectAll();
    await hub.setServers([library, notes]);
    assert.deepEqual(
      hub.status().map((entry) => [entry.name, entry.connected]),
      [
        ["library", true],
        ["notes", true],
      ],
    );
    assert.deepEqual(
      (await hub.listPrompts()).map((prompt) => prompt.server),
      ["library", "notes"],
    );

    await hub.setServers([notes]);
    assert.deepEqual(
      hub.status().map((entry) => entry.name),
      ["notes"],
    );
    await assert.rejects(hub.renderPrompt("library", "code-review"), /Unknown MCP server/);
  } finally {
    await hub.close();
  }
});

test("a server's secrets are taken out of a text, also once it has been removed", async () => {
  const token = "Ab3dEf6hIj9kLm2nOp5q";
  const env = { NOTES_PASSWORD: "letmeinplease", GITHUB_REPOSITORY: "acme2/web-shop" };
  const hub = new McpHub(
    [{ name: "notes", command: "notes", args: ["--token", token], env }],
    root,
  );
  const text = `notes --token ${token} with letmeinplease in acme2/web-shop`;
  const cleaned = "notes --token [key] with [key] in acme2/web-shop";
  assert.equal(hub.withoutSecrets(text), cleaned);
  await hub.setServers([]);
  assert.equal(hub.withoutSecrets(text), cleaned);
});

test("a server whose command changes is reconnected with the new one", async () => {
  const missing = path.join(root, "test", "fixtures", "does-not-exist.mjs");
  const hub = new McpHub([{ name: "library", command: "node", args: [missing] }], root);
  try {
    await hub.connectAll();
    assert.equal(hub.status()[0]?.connected, false);
    await hub.setServers([{ name: "library", command: "node", args: [fixture] }]);
    assert.deepEqual(hub.status(), [
      { name: "library", connected: true, connecting: false, promptCount: 1, error: null },
    ]);
  } finally {
    await hub.close();
  }
});

test("a relative script path, such as a sibling repo's server, resolves from the hub's folder", async () => {
  // The way config/switchboard.yaml names ../prompt-library-mcp/server.js, from the test folder.
  const sibling = path.join("..", path.basename(root), "test", "fixtures", "prompt-server.mjs");
  const hub = new McpHub([{ name: "library", command: "node", args: [sibling] }], root);
  try {
    await hub.connectAll();
    assert.equal(hub.status()[0]?.connected, true);
  } finally {
    await hub.close();
  }
});

test("a server starts in its cwd, or in the hub's folder without one", async () => {
  const fixtures = path.join("test", "fixtures");
  const script = path.join(root, fixtures, "folder-server.mjs");
  const hub = new McpHub(
    [
      { name: "default", command: "node", args: [script] },
      { name: "own", command: "node", args: [script], cwd: path.join(root, fixtures) },
      // Relative paths in its arguments start from its folder too.
      { name: "relative", command: "node", args: ["folder-server.mjs"], cwd: fixtures },
    ],
    root,
  );
  try {
    await hub.connectAll();
    const folders = await Promise.all(
      hub.status().map(({ name }) => hub.renderPrompt(name, "folder")),
    );
    const own = realpathSync(path.join(root, fixtures));
    assert.deepEqual(folders, [realpathSync(root), own, own]);
  } finally {
    await hub.close();
  }
});

test("an agent in another folder gets each server by full path, as it is set up now", async () => {
  const inRoot = (...parts: string[]) => path.join(root, ...parts);
  const hub = new McpHub([], root);
  try {
    assert.deepEqual(hub.agentServers(), []);
    const env = { NOTES_TOKEN: "secret" };
    const absolute = inRoot("server.py");
    // Never connects: each command fails to start, and an agent gets it either way.
    await hub.setServers([
      { name: "node", command: "node", args: ["../library/server.js", "--port", "1"], env },
      { name: "python", command: "./no-such-python", args: ["servers/notes.py", absolute] },
      { name: "npx", command: "no-such-command", args: ["-y", "@scope/server", "./data"] },
    ]);
    assert.deepEqual(hub.agentServers(), [
      {
        name: "node",
        command: process.execPath,
        args: [inRoot("..", "library", "server.js"), "--port", "1"],
        env,
      },
      {
        name: "python",
        command: inRoot("no-such-python"),
        args: [inRoot("servers", "notes.py"), absolute],
      },
      {
        name: "npx",
        command: "no-such-command",
        args: ["-y", "@scope/server", inRoot("data")],
      },
    ]);
  } finally {
    await hub.close();
  }
});

const library = { name: "library", command: "node", args: [fixture] };
const silentFixture = path.join(import.meta.dirname, "fixtures", "silent-server.mjs");

/** A server that says nothing until answer() is called, and every process of it so far. */
async function silentServer(t: TestContext, name = "silent") {
  const dir = await mkdtemp(path.join(os.tmpdir(), "switchboard-mcp-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const log = path.join(dir, "started.txt");
  const go = path.join(dir, "go");
  const starts = () =>
    existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map(Number) : [];
  return {
    config: { name, command: "node", args: [silentFixture, log, go] },
    answer: () => writeFileSync(go, ""),
    starts,
    /** The ones still there. */
    running: () => starts().filter(isRunning),
  };
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(met: () => boolean, what: string): Promise<void> {
  const end = Date.now() + 20_000;
  while (!met()) {
    assert.ok(Date.now() < end, `Timed out waiting until ${what}`);
    await sleep(20);
  }
}

const CONNECTING = { connected: false, connecting: true, promptCount: 0, error: null };

/** A hub connecting to these servers, with each result as it comes. Closed after the test. */
function connecting(
  t: TestContext,
  servers: ConstructorParameters<typeof McpHub>[0],
  wait?: number,
) {
  const hub = new McpHub(servers, root, wait);
  t.after(() => hub.close());
  const results: McpServerStatus[] = [];
  const all = hub.connectAll((status) => results.push(status));
  return { hub, results, all };
}

test("a silent server is connecting, not offline, and holds up no other server's result", async (t) => {
  const silent = await silentServer(t);
  const missing = { name: "gone", command: "no-such-command", args: [] };
  const { hub, results, all } = connecting(t, [silent.config, library, missing]);
  assert.deepEqual(hub.status(), [
    { name: "silent", ...CONNECTING },
    { name: "library", ...CONNECTING },
    { name: "gone", ...CONNECTING },
  ]);
  await until(() => results.length === 2, "the other two have a result");
  assert.deepEqual(hub.status()[0], { name: "silent", ...CONNECTING });
  const lines = results.map(mcpLine).sort();
  assert.match(lines[0] ?? "", /^MCP gone: offline \(.+\)$/);
  assert.equal(lines[1], "MCP library: 1 prompts");
  assert.equal(mcpLine(hub.status()[0] as McpServerStatus), "MCP silent: connecting");
  await assert.rejects(hub.renderPrompt("silent", "code-review"), /still connecting/);

  silent.answer();
  await all;
  assert.deepEqual(results.slice(2).map(mcpLine), ["MCP silent: 1 prompts"]);
});

test("a prompt sent while its server connects waits for it, and no longer than it must", async (t) => {
  const silent = await silentServer(t);
  const { hub } = connecting(t, [silent.config, library]);
  // The working server's prompt doesn't wait for the silent one.
  assert.equal((await hub.expand("/code-review go"))?.request, "go");
  assert.equal((await hub.expand("Load the code review prompt. Go"))?.request, "Go");
  // Nor does a message that names none.
  assert.equal(await hub.expand("Fix the login page"), null);

  const slash = hub.expand("/silent:code-review go");
  const loose = hub.expand("Load the reviewing code prompt. Go");
  assert.equal(await Promise.race([slash, loose, sleep(300, "waiting")]), "waiting");
  silent.answer();
  assert.equal((await slash)?.request, "go");
  // Two servers have a prompt that fits loosely, so neither is loaded, as when both were ready.
  assert.equal(await loose, null);
});

test("waiting for a silent server's prompt ends at the limit, on Stop and on its removal", async (t) => {
  const silent = await silentServer(t);
  const brief = connecting(t, [silent.config], 50).hub;
  assert.equal(await brief.expand("/code-review go"), null);

  const other = await silentServer(t);
  const { hub } = connecting(t, [other.config]);
  const stop = new AbortController();
  const stopped = hub.expand("/code-review go", stop.signal);
  stop.abort();
  assert.equal(await stopped, null);
  const removed = hub.expand("/code-review go");
  await hub.setServers([]);
  assert.equal(await removed, null);
});

test("changing the servers while one connects never starts it twice or waits for it", async (t) => {
  const silent = await silentServer(t);
  const { hub, all } = connecting(t, [silent.config]);
  void hub.connectAll();
  await hub.setServers([silent.config, library]);
  assert.deepEqual(
    hub.status().map((entry) => [entry.name, entry.connected, entry.connecting]),
    [
      ["silent", false, true],
      ["library", true, false],
    ],
  );
  silent.answer();
  await all;
  assert.equal(hub.status()[0]?.connected, true);
  assert.equal(silent.starts().length, 1);
});

test("a server removed while it connects is ended, and one added back starts only after that", async (t) => {
  const silent = await silentServer(t);
  const { hub, results, all } = connecting(t, [silent.config]);
  await until(() => silent.starts().length === 1, "it has started");
  const removed = hub.setServers([]);
  assert.deepEqual(hub.status(), []);
  const added = hub.setServers([silent.config]);
  assert.deepEqual(hub.status(), [{ name: "silent", ...CONNECTING }]);
  await removed;
  assert.deepEqual(silent.running(), [], "the first one has ended before the second starts");
  await all;
  assert.deepEqual(results, [], "a server you removed has no result to log");
  await until(() => silent.starts().length === 2, "it has started again");
  silent.answer();
  await added;
  assert.equal(hub.status()[0]?.connected, true);
  assert.equal(silent.running().length, 1);
});

test("closing the hub ends a server that is still connecting", async (t) => {
  const silent = await silentServer(t);
  const { hub, results, all } = connecting(t, [silent.config]);
  await until(() => silent.starts().length === 1, "it has started");
  await hub.close();
  assert.deepEqual(silent.running(), []);
  await all;
  assert.deepEqual(results, []);
});

test("the dashboard is served, and its supervisor told, while a server is still connecting", async (t) => {
  const silent = await silentServer(t);
  const dir = await mkdtemp(path.join(os.tmpdir(), "switchboard-main-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const config = path.join(dir, "test.yaml");
  // JSON is YAML too. The one backend's key isn't set, so nothing can be called.
  writeFileSync(
    config,
    JSON.stringify({
      workspaces: { roots: [dir] },
      accounts: { oa: { label: "OpenAI", kind: "api" } },
      backends: [
        {
          id: "gpt",
          account: "oa",
          adapter: "openai",
          baseUrl: "http://127.0.0.1:9/v1",
          model: "m",
          apiKeyEnv: "SWITCHBOARD_TEST_NO_KEY",
          trust: "high",
          skills: { chat: 8 },
        },
      ],
      mcpServers: [silent.config, library],
    }),
  );
  const app = fork(path.join(root, "src", "main.ts"), [], {
    env: {
      ...process.env,
      // Its own data and home folders, so it reads none of yours.
      SWITCHBOARD_INSTALL: dir,
      HOME: dir,
      USERPROFILE: dir,
      SWITCHBOARD_CONFIG: config,
      SWITCHBOARD_PORT: String(await freePort()),
      SWITCHBOARD_UPDATES: "false",
      SWITCHBOARD_ALERT_URL: "",
    },
    silent: true,
  });
  let log = "";
  app.stdout?.on("data", (chunk) => (log += String(chunk)));
  app.stderr?.on("data", (chunk) => (log += String(chunk)));
  const ended = new Promise((resolve) => app.once("exit", resolve));
  t.after(async () => {
    app.kill("SIGKILL");
    await ended;
  });
  const ready = await Promise.race([
    new Promise<{ ready: string }>((resolve) => app.once("message", resolve as () => void)),
    ended.then(() => assert.fail(`It ended:\n${log}`)),
    sleep(20_000, null, { ref: false }).then(() => assert.fail(`It wasn't ready:\n${log}`)),
  ]);
  const page = await fetch(ready.ready);
  assert.equal(page.status, 200);
  await page.text();
  await until(
    () => log.includes("MCP library: 1 prompts"),
    "the working server's result is logged",
  );
  assert.match(log, /^MCP silent: connecting$/m);
  const response = await fetch(`${ready.ready}/api/mcp/prompts`);
  const { prompts, connecting } = (await response.json()) as {
    prompts: { server: string }[];
    connecting: string[];
  };
  assert.deepEqual(
    prompts.map(({ server }) => server),
    ["library"],
  );
  assert.deepEqual(connecting, ["silent"]);
  silent.answer();
  await until(() => log.includes("MCP silent: 1 prompts"), "the slow server's result is logged");
  assert.equal(log.match(/^MCP library: 1 prompts$/gm)?.length, 1, "each result is logged once");
  app.send("stop");
  await ended;
  assert.deepEqual(silent.running(), []);
});

const pagedFixture = path.join(import.meta.dirname, "fixtures", "paged-server.mjs");

test("prompts on every page of a server's list can be used", async () => {
  const hub = new McpHub([{ name: "paged", command: "node", args: [pagedFixture] }], root);
  try {
    await hub.connectAll();
    assert.equal(hub.status()[0]?.promptCount, 2);
    assert.equal((await hub.expand("/second-page hi"))?.text, "This is second-page.\n\nhi");
  } finally {
    await hub.close();
  }
});

test("a connected server that stops answering holds a prompt only to the limit, or Stop", async () => {
  const stuck = { name: "stuck", command: "node", args: [pagedFixture, "hang"] };
  const brief = new McpHub([stuck], root, 200);
  const patient = new McpHub([stuck], root);
  try {
    await Promise.all([brief.connectAll(), patient.connectAll()]);
    const end = AbortSignal.timeout(10_000);
    const late = new Promise((resolve) => end.addEventListener("abort", () => resolve("late")));
    assert.equal(await Promise.race([brief.expand("/first-page hi"), late]), null);
    const stop = new AbortController();
    const stopped = patient.expand("/first-page hi", stop.signal);
    stop.abort();
    assert.equal(await Promise.race([stopped, late]), null);
    assert.equal(patient.status()[0]?.error, null);
  } finally {
    await Promise.all([brief.close(), patient.close()]);
  }
});

test("a stuck server doesn't hide the prompts of one that answers", async () => {
  const stuck = { name: "stuck", command: "node", args: [pagedFixture, "hang"] };
  const hub = new McpHub([stuck, library], root, 1000);
  try {
    await hub.connectAll();
    assert.equal((await hub.expand("/code-review go"))?.request, "go");
  } finally {
    await hub.close();
  }
});

const noText = { name: "stuck", command: "node", args: [pagedFixture, "no-text"] };

test("a server that lists a prompt but never returns its text ends in an error at the limit", async (t) => {
  // Long enough for the list, which the same limit covers, to arrive on a slow computer.
  const { hub, all } = connecting(t, [noText], 3000);
  await all;
  const late = /^Error: MCP server stuck didn't return the prompt first-page within 3 seconds$/;
  await Promise.all([
    assert.rejects(hub.expand("/first-page hi"), late),
    assert.rejects(hub.expand("Load the first page prompt. Hi"), late),
    assert.rejects(hub.renderPrompt("stuck", "first-page"), late),
  ]);
});

test("Stop ends the wait for a prompt's text, and isn't the server's error", async (t) => {
  const { hub, all } = connecting(t, [noText], 60_000);
  await all;
  const reading = t.mock.method(hub, "renderPrompt");
  const stop = new AbortController();
  const stopped = assert.rejects(hub.expand("/first-page hi", stop.signal), /^Error: Cancelled$/);
  await until(() => reading.mock.callCount() === 1, "the prompt's text is asked for");
  stop.abort();
  await stopped;
  const before = AbortSignal.abort();
  await assert.rejects(hub.renderPrompt("stuck", "first-page", {}, before), /^Error: Cancelled$/);
  assert.deepEqual(hub.status(), [
    { name: "stuck", connected: true, connecting: false, promptCount: 2, error: null },
  ]);
});
