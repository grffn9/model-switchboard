import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { SettingsStore } from "../src/settings.ts";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function settingsFile(): string {
  const folder = mkdtempSync(path.join(os.tmpdir(), "switchboard-settings-"));
  folders.push(folder);
  return path.join(folder, "nested", "settings.json");
}

test("a first run has setup still to do, no instructions and no MCP servers of its own", () => {
  assert.deepEqual(new SettingsStore(settingsFile()).get(), {
    setupComplete: false,
    instructions: "",
    mcpServers: [],
  });
});

test("settings persist across restarts, creating their folder", () => {
  const file = settingsFile();
  const server = { name: "notes", command: "node", args: ["/srv/notes/server.js"] };
  new SettingsStore(file).update({ setupComplete: true, instructions: "Be brief." });
  new SettingsStore(file).update({ mcpServers: [server] });
  assert.deepEqual(new SettingsStore(file).get(), {
    setupComplete: true,
    instructions: "Be brief.",
    mcpServers: [server],
  });
  assert.equal(JSON.parse(readFileSync(file, "utf8")).instructions, "Be brief.");
});

test("a server's working folder is kept, and one that isn't text drops the server", () => {
  const file = settingsFile();
  const server = { name: "notes", command: "npm", args: ["run", "mcp"], cwd: "/srv/notes" };
  const broken = { ...server, name: "broken", cwd: 5 as unknown as string };
  new SettingsStore(file).update({ mcpServers: [server, broken] });
  assert.deepEqual(new SettingsStore(file).get().mcpServers, [server]);
});

test("an unreadable settings file counts as a first run instead of stopping the app", () => {
  const file = settingsFile();
  new SettingsStore(file).update({ setupComplete: true });
  writeFileSync(file, "{not json");
  assert.equal(new SettingsStore(file).get().setupComplete, false);
});

test("instructions that are too long are refused", () => {
  const store = new SettingsStore(settingsFile());
  assert.throws(() => store.update({ instructions: "x".repeat(20_001) }), /20000 characters/);
  assert.equal(store.get().instructions, "");
});
