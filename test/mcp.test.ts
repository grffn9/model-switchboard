import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { McpHub, parseSlashArgs } from "../src/mcp.ts";

const fixture = path.join(import.meta.dirname, "fixtures", "prompt-server.mjs");
const root = path.resolve(import.meta.dirname, "..");

test("connects over stdio, lists prompts and renders them", async () => {
  const hub = new McpHub([{ name: "library", command: "node", args: [fixture] }], root);
  try {
    await hub.connectAll();
    assert.deepEqual(hub.status(), [
      { name: "library", connected: true, promptCount: 1, error: null },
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
    { name: "tools", connected: true, promptCount: 0, error: null },
    { name: "library", connected: true, promptCount: 1, error: null },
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
      { name: "library", connected: true, promptCount: 1, error: null },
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
