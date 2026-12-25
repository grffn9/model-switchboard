import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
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

/** The settings folder's other files: what was kept, and any temporary file left behind. */
function others(file: string): string[] {
  return readdirSync(path.dirname(file)).filter((name) => name !== path.basename(file));
}

test("saving over a damaged settings file keeps the original beside it, permissions and all", (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const file = settingsFile();
  const damaged = '{ "mcpServers": [{ "name": "notes", "env": { "TOKEN": "made-up-token" } }], }';
  mkdirSync(path.dirname(file));
  writeFileSync(file, damaged);
  chmodSync(file, 0o640);
  const mode = statSync(file).mode;
  const store = new SettingsStore(file);
  assert.equal(store.get().setupComplete, false);
  assert.deepEqual(others(file), [], "reading moves nothing");

  store.update({ setupComplete: true });
  store.update({ instructions: "Be brief." });

  const kept = others(file);
  assert.equal(kept.length, 1);
  assert.match(kept[0] as string, /^settings\.json\.damaged-/);
  const copy = path.join(path.dirname(file), kept[0] as string);
  assert.equal(readFileSync(copy, "utf8"), damaged);
  assert.equal(statSync(copy).mode, mode);
  assert.deepEqual(new SettingsStore(file).get(), {
    setupComplete: true,
    instructions: "Be brief.",
    mcpServers: [],
  });
  const output = logged.mock.calls.flatMap((call) => call.arguments).join(" ");
  assert.ok(output.includes(copy), "says where the original is");
  assert.doesNotMatch(output, /made-up-token/);
});

test("a settings file damaged twice keeps both originals", (t) => {
  t.mock.method(console, "error", () => {});
  t.mock.timers.enable({ apis: ["Date"], now: 1_000 });
  const file = settingsFile();
  mkdirSync(path.dirname(file));
  for (const damaged of ["{one", "{two"]) {
    writeFileSync(file, damaged);
    new SettingsStore(file).update({ setupComplete: true });
  }
  const kept = others(file).map((name) =>
    readFileSync(path.join(path.dirname(file), name), "utf8"),
  );
  assert.deepEqual(kept.sort(), ["{one", "{two"]);
});

test("settings that are JSON but not an object count as damaged", (t) => {
  t.mock.method(console, "error", () => {});
  for (const damaged of ["null", "[]", '"text"']) {
    const file = settingsFile();
    mkdirSync(path.dirname(file));
    writeFileSync(file, damaged);
    const store = new SettingsStore(file);
    assert.equal(store.get().setupComplete, false);
    store.update({ setupComplete: true });
    assert.equal(others(file).length, 1, damaged);
  }
});

test("a settings file that can't be read opens setup, and saving is refused and leaves it alone", () => {
  const file = settingsFile();
  // A folder in its place can't be read as a file on any OS.
  mkdirSync(file, { recursive: true });
  const store = new SettingsStore(file);
  assert.equal(store.get().setupComplete, false);
  assert.throws(() => store.update({ setupComplete: true }), /Couldn't read .*EISDIR/);
  assert.ok(statSync(file).isDirectory());
  assert.deepEqual(others(file), []);
});

test("instructions that are too long are refused", () => {
  const store = new SettingsStore(settingsFile());
  assert.throws(() => store.update({ instructions: "x".repeat(20_001) }), /20000 characters/);
  assert.equal(store.get().instructions, "");
});
