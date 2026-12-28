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

test("a server's working folder is kept, and a server with one that isn't text isn't used", () => {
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

test("a settings file with a byte order mark is read as usual, and nothing is lost by a save", (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const file = settingsFile();
  const saved = { setupComplete: true, instructions: "Be brief.", mcpServers: [good] };
  // An entry that can't be used is read from the text again when it's written back.
  const text = JSON.stringify({ ...saved, mcpServers: [good, { name: "broken" }] });
  handEdit(file, `\uFEFF${text}`);
  const store = new SettingsStore(file);
  assert.deepEqual(store.get(), saved);
  store.update({ instructions: "Be kind." });
  assert.deepEqual(others(file), [], "it doesn't count as damaged");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
    setupComplete: true,
    instructions: "Be kind.",
    mcpServers: [good, { name: "broken" }],
  });
  const output = logged.mock.calls.flatMap((call) => call.arguments).join(" ");
  assert.doesNotMatch(output, /valid settings/);
});

test("a damaged settings file is logged when it's read, once, with nothing from it", (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const file = settingsFile();
  const store = new SettingsStore(file);
  store.get();
  assert.equal(logged.mock.callCount(), 0, "a missing file is a first run, not a problem");
  handEdit(file, "made-up-token }");
  store.get();
  store.get();
  assert.equal(logged.mock.callCount(), 1);
  const line = String(logged.mock.calls[0]?.arguments[0]);
  assert.ok(line.includes(file));
  assert.match(line, /isn't valid settings/);
  assert.doesNotMatch(line, /made-up-token/);

  handEdit(file, "{}");
  store.get();
  handEdit(file, "[]");
  store.get();
  assert.equal(logged.mock.callCount(), 2, "one that comes back is logged again");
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

/** Writes a settings file by hand, as an editor would. */
function handEdit(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

const good = { name: "notes", command: "node", args: ["notes.js"], env: { KEY: "made-up-good" } };

test("a server entry that can't be used is kept by every save, beside the ones that work", (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const file = settingsFile();
  const broken = {
    name: "made-up-name",
    command: "made-up-command",
    args: ["--token=made-up-arg"],
    cwd: 5,
    env: { TOKEN: "made-up-token", PORT: 8080 },
    note: "an extra field",
  };
  handEdit(file, JSON.stringify({ setupComplete: true, mcpServers: [broken, good, null] }));
  const store = new SettingsStore(file);
  assert.deepEqual(store.get().mcpServers, [good]);

  const added = { name: "files", command: "node", args: [] };
  const inFile = () => JSON.parse(readFileSync(file, "utf8")).mcpServers;
  assert.deepEqual(store.update({ instructions: "Be brief." }).mcpServers, [good]);
  assert.deepEqual(inFile(), [good, broken, null]);
  assert.deepEqual(store.update({ mcpServers: [good, added] }).mcpServers, [good, added]);
  assert.deepEqual(inFile(), [good, added, broken, null]);
  assert.deepEqual(store.update({ mcpServers: [] }).mcpServers, []);
  assert.deepEqual(inFile(), [broken, null]);
  assert.deepEqual(new SettingsStore(file).get().mcpServers, []);

  const output = logged.mock.calls.flatMap((call) => call.arguments).join("\n");
  assert.doesNotMatch(output, /made-up|8080/);
});

test("a server entry that can't be used is logged once, by its place and the field at fault", (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const file = settingsFile();
  const bad = (change: object) => ({ ...good, ...change });
  const mcpServers = [
    good,
    bad({ env: { TOKEN: 12345 } }),
    bad({ cwd: 5 }),
    bad({ args: "x" }),
    bad({ command: 1 }),
    bad({ name: null }),
    "made-up-text",
  ];
  handEdit(file, JSON.stringify({ mcpServers }));
  const store = new SettingsStore(file);
  store.get();
  store.get();
  assert.equal(logged.mock.callCount(), 1);
  const output = String(logged.mock.calls[0]?.arguments[0]);
  assert.ok(output.includes(file));
  assert.match(output, /#2 \(env\), #3 \(cwd\), #4 \(args\), #5 \(command\), #6 \(name\), #7/);
  assert.doesNotMatch(output, /made-up|12345|TOKEN/);
});

test("a long number in a kept server entry keeps every digit", (t) => {
  t.mock.method(console, "error", () => {});
  const file = settingsFile();
  handEdit(
    file,
    `{"mcpServers":[{"name":"a","command":"b","args":[],"env":{"TOKEN":12345678901234567890123}},
      {"name":"c","command":"d","args":[],"env":98765432109876543210987}]}`,
  );
  const store = new SettingsStore(file);
  store.update({ setupComplete: true });
  store.update({ instructions: "Be brief." });
  assert.deepEqual(store.get().mcpServers, []);
  assert.match(readFileSync(file, "utf8"), /"TOKEN": 12345678901234567890123\n/);
  assert.match(readFileSync(file, "utf8"), /"env": 98765432109876543210987\n/);
});

test("servers that aren't in a list are kept with the original file, and other settings carry on", (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const file = settingsFile();
  const original = JSON.stringify({
    setupComplete: true,
    instructions: "Be brief.",
    mcpServers: { notes: { command: "node", env: { TOKEN: "made-up-token" } } },
  });
  handEdit(file, original);
  const store = new SettingsStore(file);
  assert.deepEqual(store.get().mcpServers, []);
  assert.equal(logged.mock.callCount(), 1);

  store.update({ mcpServers: [good] });
  store.update({ setupComplete: true });
  assert.deepEqual(store.get(), {
    setupComplete: true,
    instructions: "Be brief.",
    mcpServers: [good],
  });
  const kept = others(file);
  assert.equal(kept.length, 1);
  assert.equal(readFileSync(path.join(path.dirname(file), kept[0] as string), "utf8"), original);
  const output = logged.mock.calls.flatMap((call) => call.arguments).join("\n");
  assert.doesNotMatch(output, /made-up/);
});

test("instructions that are too long are refused", () => {
  const store = new SettingsStore(settingsFile());
  assert.throws(() => store.update({ instructions: "x".repeat(20_001) }), /20000 characters/);
  assert.equal(store.get().instructions, "");
});
