import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, test } from "node:test";
import { commandLine } from "../public/setup.js";
import { parseConfig } from "../src/config.ts";
import { Engine } from "../src/engine.ts";
import { EnvFile } from "../src/env-file.ts";
import { findMcpServers } from "../src/found-servers.ts";
import { shownArgs } from "../src/mcp-secrets.ts";
import { McpHub } from "../src/mcp.ts";
import { createServer } from "../src/server.ts";
import { SettingsStore } from "../src/settings.ts";
import { mcpServerFromLocation, SetupService, splitArgs } from "../src/setup.ts";
import type { SetupView } from "../src/setup.ts";
import type { Config, RunRequest } from "../src/types.ts";
import { BackendError, LocalServers, UsageLedger } from "model-backends";
import { replies, scriptedAdapters } from "./helpers.ts";
import type { Script } from "./helpers.ts";

const fixture = path.join(import.meta.dirname, "fixtures", "prompt-server.mjs");
const envFixture = path.join(import.meta.dirname, "fixtures", "token-server.mjs");
const root = path.resolve(import.meta.dirname, "..");
const folders: string[] = [];

/** A script's path as the page shows it: hidden if this checkout's folder looks like a token. */
const shownPath = (script: string) =>
  shownArgs({ name: "fixture", command: "node", args: [script] })[0];

function tempFolder(): string {
  const folder = mkdtempSync(path.join(os.tmpdir(), "switchboard-setup-"));
  folders.push(folder);
  return folder;
}

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

test("a script's location runs it with the right interpreter", () => {
  const folder = tempFolder();
  const script = path.join(folder, "server.mjs");
  const python = path.join(folder, "server.py");
  writeFileSync(script, "");
  writeFileSync(python, "");
  assert.deepEqual(mcpServerFromLocation({ name: "notes", location: script }, "linux"), {
    name: "notes",
    command: "node",
    args: [script],
  });
  assert.deepEqual(
    mcpServerFromLocation({ name: "py", location: python, args: "--root ~/notes" }, "linux"),
    { name: "py", command: "python3", args: [python, "--root", "~/notes"] },
  );
  assert.equal(mcpServerFromLocation({ name: "py", location: python }, "win32").command, "python");
});

test("a folder's location runs the server its package names, or a usual entry file", () => {
  const folder = tempFolder();
  mkdirSync(path.join(folder, "dist"));
  writeFileSync(path.join(folder, "dist", "cli.js"), "");
  writeFileSync(
    path.join(folder, "package.json"),
    JSON.stringify({ bin: { notes: "dist/cli.js" } }),
  );
  assert.deepEqual(mcpServerFromLocation({ name: "notes", location: folder }, "linux"), {
    name: "notes",
    command: "node",
    args: [path.join(folder, "dist", "cli.js")],
  });

  const plain = tempFolder();
  writeFileSync(path.join(plain, "server.js"), "");
  assert.deepEqual(mcpServerFromLocation({ name: "plain", location: plain }, "linux").args, [
    path.join(plain, "server.js"),
  ]);

  assert.throws(
    () => mcpServerFromLocation({ name: "empty", location: tempFolder() }, "linux"),
    /No server script found/,
  );
});

test("a command's location runs it with the arguments given, quotes respected", () => {
  assert.deepEqual(
    mcpServerFromLocation(
      {
        name: "files",
        location: "npx",
        args: '-y @modelcontextprotocol/server-filesystem "C:\\My Notes"',
      },
      "win32",
    ),
    {
      name: "files",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "C:\\My Notes"],
    },
  );
});

test("splitArgs keeps a quoted value together inside an argument", () => {
  const cases: [string, string[]][] = [
    [String.raw`--root="C:\My Files"`, [String.raw`--root=C:\My Files`]],
    [String.raw`--root='C:\My Files\' --fast`, ["--root=C:\\My Files\\", "--fast"]],
    [
      String.raw`--mount type=bind,source="C:\My Files",target=/data`,
      ["--mount", String.raw`type=bind,source=C:\My Files,target=/data`],
    ],
    [String.raw`"C:\My Files"\notes`, [String.raw`C:\My Files\notes`]],
    ['--name="" -v', ["--name=", "-v"]],
  ];
  for (const [text, args] of cases) assert.deepEqual(splitArgs(text), args, text);
});

test("splitArgs reads arguments quoted as a whole, and empty ones", () => {
  assert.deepEqual(splitArgs(String.raw`"C:\My Files" 'two words' "--root=a b"`), [
    String.raw`C:\My Files`,
    "two words",
    "--root=a b",
  ]);
  assert.deepEqual(splitArgs(`a "" '' b`), ["a", "", "", "b"]);
  assert.deepEqual(splitArgs("  a \t b  "), ["a", "b"]);
  assert.deepEqual(splitArgs("  "), []);
});

test("splitArgs keeps quotes that don't group anything", () => {
  const cases: [string, string[]][] = [
    ["it's", ["it's"]],
    ["it's Sam's --name=it's", ["it's", "Sam's", "--name=it's"]],
    ['--root="C:\\My Files', ['--root="C:\\My', "Files"]],
    ['{"a":"b"} --config={"a":"x=","b":"y"}', ['{"a":"b"}', '--config={"a":"x=","b":"y"}']],
    ['--filter=[name="x"]', ['--filter=[name="x"]']],
    [`--config='{"a": 1}'`, ['--config={"a": 1}']],
  ];
  for (const [text, args] of cases) assert.deepEqual(splitArgs(text), args, text);
});

test("a server's arguments as the page shows them split back into the same list", () => {
  const args = [
    "--fast",
    "",
    String.raw`C:\My Files` + "\\",
    String.raw`--root=C:\My Files`,
    String.raw`C:\Tools\new`,
    "it's",
    "it's two",
    '{"a": 1}',
    '--say="hi"',
    `both "it's" and 'that'`,
    `"'`,
    '""',
  ];
  assert.deepEqual(splitArgs(commandLine({ command: "npx", args })), ["npx", ...args]);
});

test("a bad name or a missing file is refused with a clear message", () => {
  assert.throws(
    () => mcpServerFromLocation({ name: "has space", location: "npx" }, "linux"),
    /letters, numbers/,
  );
  assert.throws(
    () =>
      mcpServerFromLocation({ name: "gone", location: path.join(tempFolder(), "x.js") }, "linux"),
    /not found/,
  );
  assert.throws(() => mcpServerFromLocation({ name: "blank", location: " " }, "linux"), /location/);
});

const CONFIG = `
mcpServers:
  - { name: library, command: node, args: ["${fixture.replaceAll("\\", "/")}"] }
accounts:
  oa: { label: OpenAI API, kind: api }
backends:
  - { id: o1, account: oa, adapter: openai, model: m, baseUrl: https://example.test, apiKeyEnv: TEST_OPENAI_KEY, skills: { chat: 8 } }
`;

let server: http.Server;
let port: number;
let ledger: UsageLedger;
let mcp: McpHub;
let calls: ReturnType<typeof scriptedAdapters>["calls"];
let folder: string;
const env: Record<string, string | undefined> = {};

before(async () => {
  folder = mkdtempSync(path.join(os.tmpdir(), "switchboard-setup-server-"));
  writeFileSync(path.join(folder, ".env.example"), "# Keys\nTEST_OPENAI_KEY=\n");
  const config = parseConfig(CONFIG, env);
  ledger = new UsageLedger(":memory:");
  const scripted = scriptedAdapters({ o1: replies("ok") });
  calls = scripted.calls;
  const engine = new Engine({ config, ledger, adapters: scripted.adapters, env });
  mcp = new McpHub(config.mcpServers, root);
  await mcp.connectAll();
  const setup = new SetupService(config, {
    engine,
    mcp,
    settings: new SettingsStore(path.join(folder, "settings.json")),
    envFile: new EnvFile(path.join(folder, ".env"), env, path.join(folder, ".env.example")),
    loadConfig: () => parseConfig(CONFIG, env),
    env,
    hasCommand: () => false,
    platform: "linux",
    // Fixtures only, never the config files of the apps on this machine.
    findServers: () =>
      findMcpServers({
        home: path.join(folder, "home"),
        env: {},
        platform: process.platform,
        roots: [path.join(folder, "repos")],
      }),
  });
  server = createServer(engine, mcp, path.join(root, "public"), { setup });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await mcp.close();
  ledger.close();
  rmSync(folder, { recursive: true, force: true });
});

async function call(method: string, url: string, body?: unknown) {
  const response = await fetch(`http://127.0.0.1:${port}${url}`, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  // A run streams one JSON event per line; everything else is one JSON body.
  const ndjson = response.headers.get("content-type")?.includes("ndjson");
  return { status: response.status, text, data: ndjson ? null : JSON.parse(text) };
}

test("a first run reports setup to do, the providers to link and the configured MCP servers", async () => {
  const { status, data } = await call("GET", "/api/setup");
  assert.equal(status, 200);
  assert.equal(data.complete, false);
  assert.equal(data.instructions, "");
  assert.deepEqual(
    data.providers.map((provider: { account: string; linked: boolean }) => [
      provider.account,
      provider.linked,
    ]),
    [["oa", false]],
  );
  assert.deepEqual(data.mcpServers, [
    {
      name: "library",
      command: "node",
      args: [shownPath(fixture.replaceAll("\\", "/"))],
      envNames: [],
      source: "config",
      connected: true,
      connecting: false,
      promptCount: 1,
      error: null,
    },
  ]);
});

test("saving a key writes .env, links the provider at once and never echoes the key", async () => {
  const { status, text, data } = await call("POST", "/api/setup/env", {
    name: "TEST_OPENAI_KEY",
    value: "sk-very-secret",
  });
  assert.equal(status, 200);
  assert.doesNotMatch(text, /sk-very-secret/);
  assert.equal(data.providers[0].linked, true);
  assert.deepEqual(data.providers[0].keys[0], {
    name: "TEST_OPENAI_KEY",
    set: true,
    source: "file",
    url: null,
  });
  assert.equal(
    readFileSync(path.join(folder, ".env"), "utf8"),
    "# Keys\nTEST_OPENAI_KEY=sk-very-secret\n",
  );
  const status2 = await call("GET", "/api/status");
  assert.equal(status2.data.backends[0].available, true);
  assert.doesNotMatch(status2.text, /sk-very-secret/);
});

test("a key the shell also sets says so before and after it's saved or cleared, never its value", async () => {
  const place = mkdtempSync(path.join(folder, "shell-"));
  const file = path.join(place, ".env");
  writeFileSync(file, "TEST_OPENAI_KEY=sk-in-file\n");
  const vars: Record<string, string | undefined> = { TEST_OPENAI_KEY: "sk-in-shell" };
  const config = parseConfig(CONFIG, vars);
  const hub = new McpHub([], root);
  // This only checks keys, so the config's MCP server isn't started.
  hub.setServers = async () => {};
  const service = new SetupService(config, {
    engine: new Engine({
      config,
      ledger,
      adapters: scriptedAdapters({ o1: replies("ok") }).adapters,
      env: vars,
    }),
    mcp: hub,
    settings: new SettingsStore(path.join(place, "settings.json")),
    envFile: new EnvFile(file, vars),
    loadConfig: () => parseConfig(CONFIG, vars),
    env: vars,
    hasCommand: () => false,
    platform: "linux",
  });
  const seen = (view: SetupView) => {
    assert.doesNotMatch(JSON.stringify(view), /sk-/);
    return [view.providers[0]?.keys[0]?.source, view.shellWins];
  };
  assert.deepEqual(seen(service.view()), ["environment", { TEST_OPENAI_KEY: "now" }]);
  const saved = await service.setEnv("TEST_OPENAI_KEY", "sk-saved");
  assert.deepEqual(seen(saved), ["file", { TEST_OPENAI_KEY: "restart" }]);
  const cleared = await service.setEnv("TEST_OPENAI_KEY", "");
  assert.deepEqual(seen(cleared), [null, { TEST_OPENAI_KEY: "restart" }]);
});

test("only the config's key and folder variables can be written, one line each", async () => {
  const blocked = await call("POST", "/api/setup/env", { name: "NODE_OPTIONS", value: "--x" });
  assert.equal(blocked.status, 400);
  assert.match(blocked.data.error, /NODE_OPTIONS/);
  const twoLines = await call("POST", "/api/setup/env", {
    name: "TEST_OPENAI_KEY",
    value: "a\nNODE_OPTIONS=--x",
  });
  assert.equal(twoLines.status, 400);
  assert.doesNotMatch(readFileSync(path.join(folder, ".env"), "utf8"), /NODE_OPTIONS/);
  const notText = await call("POST", "/api/setup/env", { name: "TEST_OPENAI_KEY", value: 5 });
  assert.equal(notText.status, 400);
});

test("an MCP server added by location connects at once, persists, and can be removed", async () => {
  const added = await call("POST", "/api/setup/mcp", { name: "notes", location: fixture });
  assert.equal(added.status, 200);
  const notes = added.data.mcpServers.find((entry: { name: string }) => entry.name === "notes");
  assert.equal(notes.source, "setup");
  assert.equal(notes.connected, true);
  assert.deepEqual(new SettingsStore(path.join(folder, "settings.json")).get().mcpServers, [
    { name: "notes", command: "node", args: [fixture] },
  ]);

  const duplicate = await call("POST", "/api/setup/mcp", { name: "library", location: fixture });
  assert.equal(duplicate.status, 400);
  assert.match(duplicate.data.error, /already/);

  const fromConfig = await call("DELETE", "/api/setup/mcp/library");
  assert.equal(fromConfig.status, 400);
  assert.match(fromConfig.data.error, /switchboard\.yaml/);

  const removed = await call("DELETE", "/api/setup/mcp/notes");
  assert.equal(removed.status, 200);
  assert.deepEqual(
    removed.data.mcpServers.map((entry: { name: string }) => entry.name),
    ["library"],
  );
  assert.deepEqual(new SettingsStore(path.join(folder, "settings.json")).get().mcpServers, []);
});

test("a server added with environment variables starts with them, and the page gets only names", async () => {
  const added = await call("POST", "/api/setup/mcp", {
    name: "with-env",
    location: envFixture,
    args: "--api-key key-in-args",
    env: [
      { name: "FIXTURE_TOKEN", value: " tok-from-form " },
      { name: "", value: "" },
    ],
  });
  assert.equal(added.status, 200);
  const entry = added.data.mcpServers.find(({ name }: { name: string }) => name === "with-env");
  assert.equal(entry.connected, true, "the server only starts with its token");
  assert.deepEqual(entry.envNames, ["FIXTURE_TOKEN"]);
  assert.deepEqual(entry.args, [shownPath(envFixture), "--api-key", "•••"]);
  const texts = [added.text];
  for (const url of ["/api/setup", "/api/status"]) texts.push((await call("GET", url)).text);
  assert.doesNotMatch(texts.join(), /tok-from-form|key-in-args/);
  const file = path.join(folder, "settings.json");
  assert.deepEqual(new SettingsStore(file).get().mcpServers[0]?.env, {
    FIXTURE_TOKEN: "tok-from-form",
  });
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
  await call("DELETE", "/api/setup/mcp/with-env");
});

test("a server's error never carries its variables to the page", async () => {
  const added = await call("POST", "/api/setup/mcp", {
    name: "rejects",
    location: envFixture,
    env: [{ name: "FIXTURE_TOKEN", value: "bad-tok-123" }],
  });
  const entry = added.data.mcpServers.find(({ name }: { name: string }) => name === "rejects");
  assert.match(entry.error, /Rejected token •••/);
  assert.doesNotMatch(added.text + (await call("GET", "/api/status")).text, /bad-tok-123/);
  await call("DELETE", "/api/setup/mcp/rejects");
});

test("bad environment variables are refused without repeating their value", async () => {
  const refused = async (env: unknown) => {
    const reply = await call("POST", "/api/setup/mcp", { name: "bad", location: fixture, env });
    assert.equal(reply.status, 400);
    assert.doesNotMatch(reply.text, /s3cret/);
    return reply.data.error;
  };
  assert.match(await refused([{ name: "A B", value: "s3cret" }]), /letters, numbers/);
  assert.match(await refused([{ name: "", value: "s3cret" }]), /letters, numbers/);
  assert.match(await refused([{ name: "A", value: " " }]), /Enter a value/);
  assert.match(await refused([{ name: "A", value: "s3cret\0" }]), /null/);
  const twice = { name: "A", value: "s3cret" };
  assert.match(await refused([twice, twice]), /once/);
  assert.match(await refused({ A: "s3cret" }), /list/);
  assert.match(await refused([{ name: "A", value: 5 }]), /text/);
});

test("a server found in another app is added by id alone, and nothing starts before that", async () => {
  const secret = "tok-from-app";
  const entry = { command: "node", args: [envFixture], env: { FIXTURE_TOKEN: secret } };
  const servers = (patch = {}) => ({
    mcpServers: {
      "From App": { ...entry, ...patch },
      library: { command: "other" },
      asks: { command: "npx", env: { T: "${input:token}" } },
    },
  });
  mkdirSync(path.join(folder, "repos", "app"), { recursive: true });
  const file = path.join(folder, "repos", "app", ".mcp.json");
  writeFileSync(file, JSON.stringify(servers()));

  const { data, text } = await call("GET", "/api/setup");
  assert.doesNotMatch(text, /tok-from-app/);
  const names = (view: SetupView) => view.foundServers.map((server) => server.name);
  assert.deepEqual(names(data), ["From-App", "asks"], "library is already set up");
  const [found, asks] = data.foundServers;
  assert.deepEqual(
    { ...found, id: "" },
    {
      id: "",
      name: "From-App",
      command: "node",
      args: [shownPath(envFixture)],
      envNames: ["FIXTURE_TOKEN"],
      from: [{ label: "app/.mcp.json", file }],
      blocked: null,
    },
  );
  assert.ok(!mcp.status().some((server) => server.name === "From-App"));

  const blocked = await call("POST", "/api/setup/mcp/found", { id: asks.id });
  assert.equal(blocked.status, 400);
  assert.match(blocked.data.error, /input:token/);

  // Edited after it was listed: what would start isn't what was shown.
  writeFileSync(file, JSON.stringify(servers({ args: [envFixture, "--more"] })));
  const stale = await call("POST", "/api/setup/mcp/found", { id: found.id });
  assert.equal(stale.status, 400);
  assert.match(stale.data.error, /changed/);
  assert.equal((await call("POST", "/api/setup/mcp/found", {})).status, 400);

  writeFileSync(file, JSON.stringify(servers()));
  const added = await call("POST", "/api/setup/mcp/found", { id: found.id });
  assert.equal(added.status, 200);
  assert.doesNotMatch(added.text, /tok-from-app/);
  const now = added.data.mcpServers.find(({ name }: { name: string }) => name === "From-App");
  assert.equal(now.connected, true);
  assert.equal(now.source, "setup");
  assert.deepEqual(names(added.data), ["asks"]);
  assert.deepEqual(new SettingsStore(path.join(folder, "settings.json")).get().mcpServers, [
    { name: "From-App", ...entry, cwd: path.dirname(file) },
  ]);

  const removed = await call("DELETE", "/api/setup/mcp/From-App");
  assert.deepEqual(names(removed.data), ["From-App", "asks"]);
});

test("finishing setup saves the instructions, and every routed prompt then carries them", async () => {
  const done = await call("POST", "/api/setup/complete", { instructions: "  Answer in French.  " });
  assert.equal(done.status, 200);
  assert.equal(done.data.complete, true);
  assert.equal(done.data.instructions, "Answer in French.");
  assert.equal((await call("GET", "/api/setup")).data.complete, true);

  await call("POST", "/api/run", { messages: [{ role: "user", content: "hi" }] });
  assert.equal(calls.at(-1)?.input.instructions, "Answer in French.");

  const tooLong = await call("POST", "/api/setup/complete", { instructions: "x".repeat(20_001) });
  assert.equal(tooLong.status, 400);
});

test("setup shows a local server as linked or not, asking it again each time it loads", async () => {
  const local = http.createServer((_req, res) => res.end("{}"));
  await new Promise<void>((resolve) => local.listen(0, "127.0.0.1", resolve));
  const localPort = (local.address() as AddressInfo).port;
  const config = parseConfig(
    `accounts: { local: { label: Local, kind: free } }
backends: [{ id: l, account: local, adapter: openai, model: m, baseUrl: "http://127.0.0.1:${localPort}/v1", skills: { chat: 5 } }]`,
    {},
  );
  const place = tempFolder();
  const localServers = new LocalServers();
  const engine = new Engine({ config, ledger, adapters: {}, env: {}, localServers });
  const hub = new McpHub([], root);
  const setup = new SetupService(config, {
    engine,
    mcp: hub,
    settings: new SettingsStore(path.join(place, "settings.json")),
    envFile: new EnvFile(path.join(place, ".env"), {}, path.join(place, ".env.example")),
    loadConfig: () => config,
    env: {},
    hasCommand: () => false,
    platform: "linux",
    localServers,
  });
  const app = createServer(engine, hub, path.join(root, "public"), { setup });
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(app.address() as AddressInfo).port}/api/setup`;
  const provider = async () => {
    const view = (await (await fetch(url)).json()) as SetupView;
    return view.providers[0];
  };
  try {
    assert.equal((await provider())?.linked, true);
    local.closeAllConnections();
    await new Promise((resolve) => local.close(resolve));
    const stopped = await provider();
    assert.equal(stopped?.linked, false);
    assert.equal(stopped?.reason, `No local server is running on port ${localPort}`);
  } finally {
    local.close();
    app.closeAllConnections();
    await new Promise((resolve) => app.close(resolve));
  }
});

test("opening setup looks for CLIs where a new terminal would, so one just installed is found", async () => {
  const config = parseConfig(CONFIG.replace(/mcpServers:\n.*\n/, ""), {});
  const place = tempFolder();
  const engine = new Engine({ config, ledger, adapters: {}, env: {} });
  const hub = new McpHub([], root);
  let refreshed = 0;
  const setup = new SetupService(config, {
    engine,
    mcp: hub,
    settings: new SettingsStore(path.join(place, "settings.json")),
    envFile: new EnvFile(path.join(place, ".env"), {}, path.join(place, ".env.example")),
    loadConfig: () => config,
    env: {},
    hasCommand: () => false,
    platform: "linux",
    refreshPath: async () => {
      refreshed += 1;
    },
  });
  const app = createServer(engine, hub, path.join(root, "public"), { setup });
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  try {
    const { port: at } = app.address() as AddressInfo;
    assert.equal((await fetch(`http://127.0.0.1:${at}/api/setup`)).status, 200);
    assert.equal(refreshed, 1);
  } finally {
    app.closeAllConnections();
    await new Promise((resolve) => app.close(resolve));
  }
});

test("a config read again for a key saved earlier never replaces one read for a later key", async () => {
  const place = tempFolder();
  // No MCP servers, which a reload would start.
  const source = CONFIG.replace(/mcpServers:\n.*\n/, "");
  const config = parseConfig(source, {});
  const reads: Array<(config: Config) => void> = [];
  const applied: Config[] = [];
  const engine = new Engine({ config, ledger, adapters: {}, env: {} });
  const setConfig = engine.setConfig.bind(engine);
  engine.setConfig = (next: Config) => {
    applied.push(next);
    setConfig(next);
  };
  const hub = new McpHub([], root);
  const setup = new SetupService(config, {
    engine,
    mcp: hub,
    settings: new SettingsStore(path.join(place, "settings.json")),
    envFile: new EnvFile(path.join(place, ".env"), {}, path.join(place, ".env.example")),
    // Git looks at autopilot's repos as the config is read, so a read can take a while.
    loadConfig: () => new Promise((resolve) => reads.push(resolve)),
    env: {},
    hasCommand: () => false,
    platform: "linux",
  });
  const first = setup.setEnv("TEST_OPENAI_KEY", "first");
  const second = setup.setEnv("TEST_OPENAI_KEY", "second");
  const [older, newer] = [parseConfig(source, {}), parseConfig(source, {})];
  reads[1]?.(newer);
  await second;
  reads[0]?.(older);
  await first;
  await hub.close();
  assert.deepEqual(applied, [newer]);
  assert.equal(applied[0], newer);
});

const TWO_ACCOUNTS = `
accounts:
  oa: { label: OpenAI API, kind: api }
  pro: { label: Claude Pro, kind: subscription }
backends:
  - { id: keyed, account: oa, adapter: openai, model: m, baseUrl: https://example.test, apiKeyEnv: TEST_KEY, skills: { chat: 8 } }
  - { id: folder, account: pro, adapter: claude-cli, command: claude, model: n, requiresEnv: [TEST_FOLDER], skills: { chat: 8 } }
`;

/** Setup over two accounts, one linked by a key and one by a sign-in folder, both set wrong. */
function signIns(
  failure: BackendError,
  loadConfig: (config: Config) => Config | Promise<Config> = (config) => config,
) {
  const place = tempFolder();
  const vars: Record<string, string | undefined> = { TEST_KEY: "wrong", TEST_FOLDER: "wrong" };
  const config = parseConfig(TWO_ACCOUNTS, vars);
  const usage = new UsageLedger(":memory:");
  const answer = (name: string): Script =>
    async function* () {
      if (vars[name] !== "right") throw failure;
      yield { type: "text", text: `${name} works` };
    };
  const { adapters } = scriptedAdapters({
    keyed: answer("TEST_KEY"),
    folder: answer("TEST_FOLDER"),
  });
  const hasCommand = () => true;
  const engine = new Engine({ config, ledger: usage, adapters, env: vars, hasCommand });
  const service = new SetupService(config, {
    engine,
    mcp: new McpHub([], root),
    settings: new SettingsStore(path.join(place, "settings.json")),
    envFile: new EnvFile(path.join(place, ".env"), vars),
    loadConfig: () => loadConfig(parseConfig(TWO_ACCOUNTS, vars)),
    env: vars,
    hasCommand,
    platform: "linux",
  });
  const ask = async (backend: string) => {
    const messages = [{ role: "user" as const, content: "Hello" }];
    let text = "";
    const request: RunRequest = { messages, hints: { backend }, alone: true };
    for await (const event of engine.run(request, new AbortController().signal)) {
      if (event.type === "text") text += event.text;
    }
    return text;
  };
  const reason = (id: string) => engine.status().backends.find((entry) => entry.id === id)?.reason;
  return { engine, service, usage, ask, reason };
}

const REJECTED = "Sign-in or API key rejected";
const MISSING = "Model not available on this account";

test("a corrected key or sign-in folder lifts its own account's rejected sign-in", async () => {
  const { service, ask, reason } = signIns(new BackendError("auth", "HTTP 401"));
  await ask("keyed");
  await ask("folder");
  assert.equal(reason("keyed"), REJECTED);
  assert.equal(reason("folder"), REJECTED);

  await service.setEnv("TEST_KEY", "right");
  assert.equal(await ask("keyed"), "TEST_KEY works");
  assert.equal(reason("folder"), REJECTED, "an account that doesn't use the key stays paused");

  await service.setEnv("TEST_FOLDER", "right");
  assert.equal(await ask("folder"), "TEST_FOLDER works");
});

test("a new key brings back models its account didn't have", async () => {
  const { service, ask, reason } = signIns(
    new BackendError("unavailable", "HTTP 404: model not found"),
  );
  await ask("keyed");
  await ask("folder");
  assert.equal(reason("keyed"), MISSING);

  await service.setEnv("TEST_KEY", "right");
  assert.equal(await ask("keyed"), "TEST_KEY works");
  assert.equal(reason("folder"), MISSING, "an account that doesn't use the key keeps its block");
});

test("a new key leaves limit pauses and your own pause as they are", async () => {
  const { engine, service, usage, ask, reason } = signIns(new BackendError("rate_limit", "slow"));
  await ask("keyed");
  assert.equal(reason("keyed"), "Provider limit reached");
  await service.setEnv("TEST_KEY", "right");
  assert.equal(reason("keyed"), "Provider limit reached");

  engine.setCooldown("oa", 60);
  await service.setEnv("TEST_KEY", "right");
  assert.equal(reason("keyed"), "Paused by you");

  engine.setCooldown("oa", null);
  usage.setModelCooldown("keyed", Date.now() + 60_000, "Usage limit for m reached");
  await service.setEnv("TEST_KEY", "right");
  assert.equal(reason("keyed"), "Usage limit for m reached");
});

test("two sign-ins saved close together both lift their pauses", async () => {
  const reads: Array<() => void> = [];
  const { service, ask } = signIns(
    new BackendError("auth", "HTTP 401"),
    (config) => new Promise((resolve) => reads.push(() => resolve(config))),
  );
  await ask("keyed");
  await ask("folder");
  const first = service.setEnv("TEST_KEY", "right");
  const second = service.setEnv("TEST_FOLDER", "right");
  // The first save's config is never applied, because the second's is newer.
  reads[0]?.();
  await first;
  reads[1]?.();
  await second;
  assert.equal(await ask("keyed"), "TEST_KEY works");
  assert.equal(await ask("folder"), "TEST_FOLDER works");
});
