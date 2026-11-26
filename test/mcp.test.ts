import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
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
