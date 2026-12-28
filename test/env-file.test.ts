import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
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
import { parseEnv } from "node:util";
import { afterEach, test } from "node:test";
import { EnvFile, formatEnvValue, restoreFirstVariable, setEnvLine } from "../src/env-file.ts";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function tempFolder(): string {
  const folder = mkdtempSync(path.join(os.tmpdir(), "switchboard-env-"));
  folders.push(folder);
  return folder;
}

test("a set value replaces the existing line and keeps every other line and comment", () => {
  const source = "# Keys\nOPENAI_API_KEY=old\n\n# Other\nGROQ_API_KEY=keep\n";
  assert.equal(
    setEnvLine(source, "OPENAI_API_KEY", "new"),
    "# Keys\nOPENAI_API_KEY=new\n\n# Other\nGROQ_API_KEY=keep\n",
  );
});

test("a commented placeholder is filled in where it stands", () => {
  const source =
    "# The second sign-in stays off until this is set.\n# CLAUDE_PRO_CONFIG_DIR=\nA=1\n";
  assert.equal(
    setEnvLine(source, "CLAUDE_PRO_CONFIG_DIR", "/home/me/.claude-pro"),
    "# The second sign-in stays off until this is set.\nCLAUDE_PRO_CONFIG_DIR=/home/me/.claude-pro\nA=1\n",
  );
});

test("a new name is appended, and a file without a final newline gets one first", () => {
  assert.equal(setEnvLine("A=1", "XAI_API_KEY", "xai-1"), "A=1\nXAI_API_KEY=xai-1\n");
  assert.equal(setEnvLine("", "XAI_API_KEY", "xai-1"), "XAI_API_KEY=xai-1\n");
});

test("an export line and Windows line endings are handled", () => {
  assert.equal(setEnvLine("export A=1\r\nB=2\r\n", "A", "3"), "A=3\r\nB=2\r\n");
});

test("only the first line for a name is changed and later duplicates are dropped", () => {
  assert.equal(setEnvLine("A=1\nB=2\nA=3\n", "A", "4"), "A=4\nB=2\n");
});

test("values that need it are quoted so Node reads them back exactly", () => {
  for (const value of [
    "sk-proj-abc_123",
    "C:\\Users\\Jo Smith\\.claude-pro",
    "C:\\new\\folder",
    "has # hash",
    "it's quoted",
    "",
  ]) {
    const parsed = parseEnv(`NAME=${formatEnvValue(value)}\n`);
    assert.equal(parsed.NAME, value, value);
  }
  assert.equal(formatEnvValue("sk-plain"), "sk-plain");
});

test("a value that would add another line is refused", () => {
  assert.throws(() => formatEnvValue("key\nNODE_OPTIONS=--require=evil"), /one line/);
  assert.throws(() => formatEnvValue("a'b`c"), /quote/);
});

test("a save that would edit a line inside a multi-line value is refused", () => {
  for (const source of [
    'NOTE="first\nKEY=inside\nlast"\nKEY=old\n',
    'NOTE="first\nKEY=inside\nlast"\n',
    "NOTE='first\r\n# KEY=inside\r\nlast'\r\n",
    // NOTE reads the same after the edit, but the key would be lost inside its first value.
    'NOTE="first\nKEY=inside\nlast"\nNOTE=x\n',
    // The rest of the key's own old value would turn into variables.
    'KEY="first\nOTHER=inside\nlast"\n',
  ]) {
    assert.throws(() => setEnvLine(source, "KEY", "new"), /KEY wasn't saved/, source);
  }
});

test("a multi-line value elsewhere in the file is kept", () => {
  const note = 'NOTE="first\nOTHER=inside\nlast"\n';
  assert.equal(setEnvLine(`${note}KEY=old\n`, "KEY", "it's new"), `${note}KEY=\`it's new\`\n`);
  assert.equal(setEnvLine(note, "KEY", "new"), `${note}KEY=new\n`);
});

test("a save that would close an earlier missing quote is refused, and one that wouldn't is made", () => {
  const source = "A='open\nB=2\nKEY=old\n";
  assert.throws(() => setEnvLine(source, "KEY", "two words"), /missing closing quote/);
  assert.equal(setEnvLine(source, "KEY", "plain"), "A='open\nB=2\nKEY=plain\n");
  // The missing quote is on the key's own line, so replacing the line mends the file.
  assert.equal(setEnvLine("KEY='open\nB=2\n", "KEY", "two words"), "KEY='two words'\nB=2\n");
});

test("an empty value with a space after it, which Node reads on into the next line, is refused", (t) => {
  if (parseEnv("A= \nB=2\n").B === "2") return t.skip("this Node reads it as empty");
  assert.throws(() => setEnvLine("A= \nKEY=old\n", "KEY", "new"), /space after its =/);
  assert.throws(() => setEnvLine("KEY= \nB=2\n", "KEY", "new"), /space after its =/);
  assert.equal(setEnvLine("KEY= # mine\nB=2\n", "KEY", "new"), "KEY=new\nB=2\n");
});

test("a refused save says nothing from the file and leaves it and the environment alone", () => {
  const folder = tempFolder();
  const file = path.join(folder, ".env");
  // Once the opening line goes, a line of the old secret would parse as a variable's name.
  const source = 'KEY="-----BEGIN\nc2VjcmV0==\n-----END"\nOTHER=hidden\n';
  writeFileSync(file, source);
  const env: Record<string, string | undefined> = { KEY: "old", OTHER: "hidden" };
  const envFile = new EnvFile(file, env);
  for (const value of ["sk-new", ""]) {
    assert.throws(
      () => envFile.set("KEY", value),
      (error: Error) => {
        assert.match(error.message, /^KEY wasn't saved/);
        assert.doesNotMatch(error.message, /c2Vj|BEGIN|OTHER|hidden|sk-new/);
        return true;
      },
    );
  }
  assert.equal(readFileSync(file, "utf8"), source);
  assert.deepEqual(env, { KEY: "old", OTHER: "hidden" });
  assert.deepEqual(readdirSync(folder), [".env"]);
});

test("ordinary files save, whatever other lines they hold", () => {
  const others = "A=don't\nB= spaced \nC='x y' # note\nnot a variable\nD=\nD=2\n";
  for (const [line, saved] of [
    ["KEY=old", "KEY=new"],
    ["  KEY = old", "KEY=new"],
    ["export\tKEY=old", "KEY=new"],
    ["# KEY=", "KEY=new"],
  ] as const) {
    assert.equal(setEnvLine(`${line}\n${others}`, "KEY", "new"), `${saved}\n${others}`, line);
    assert.equal(setEnvLine(`${others}${line}\n`, "KEY", "new"), `${others}${saved}\n`, line);
  }
  // The line a byte order mark is stuck to is still the key's own.
  assert.equal(setEnvLine(`\uFEFFKEY=old\n${others}`, "KEY", "new"), `KEY=new\n${others}`);
});

test("EnvFile writes the file, applies the value to the environment and reports where it came from", () => {
  const folder = tempFolder();
  const file = path.join(folder, ".env");
  writeFileSync(file, "# Mine\nOPENAI_API_KEY=\n");
  const env: Record<string, string | undefined> = { SHELL_KEY: "from-shell" };
  const envFile = new EnvFile(file, env);

  envFile.set("OPENAI_API_KEY", "  sk-new  ");
  assert.equal(readFileSync(file, "utf8"), "# Mine\nOPENAI_API_KEY=sk-new\n");
  assert.equal(env.OPENAI_API_KEY, "sk-new");
  assert.equal(envFile.source("OPENAI_API_KEY"), "file");
  assert.equal(envFile.source("SHELL_KEY"), "environment");
  assert.equal(envFile.source("MISSING"), null);

  envFile.set("OPENAI_API_KEY", "");
  assert.equal(readFileSync(file, "utf8"), "# Mine\nOPENAI_API_KEY=\n");
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(envFile.source("OPENAI_API_KEY"), null);
});

test("a missing .env starts from the example file, readable only by you", () => {
  const folder = tempFolder();
  const file = path.join(folder, ".env");
  writeFileSync(path.join(folder, ".env.example"), "# Keys\nGROQ_API_KEY=\nA=1\n");
  new EnvFile(file, {}, path.join(folder, ".env.example")).set("GROQ_API_KEY", "gsk-1");
  assert.equal(readFileSync(file, "utf8"), "# Keys\nGROQ_API_KEY=gsk-1\nA=1\n");
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
});

test("a missing .env with no example starts empty", () => {
  const folder = tempFolder();
  const file = path.join(folder, ".env");
  new EnvFile(file, {}, path.join(folder, "none")).set("GROQ_API_KEY", "gsk-1");
  assert.equal(readFileSync(file, "utf8"), "GROQ_API_KEY=gsk-1\n");
});

test("a .env that can't be read is reported and left alone, never replaced by the example", (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const folder = tempFolder();
  const file = path.join(folder, ".env");
  // A folder in its place can't be read as a file on any OS.
  mkdirSync(file);
  writeFileSync(path.join(folder, ".env.example"), "GROQ_API_KEY=\n");
  const env: Record<string, string | undefined> = { GROQ_API_KEY: "gsk-old" };
  const envFile = new EnvFile(file, env, path.join(folder, ".env.example"));

  assert.throws(() => envFile.set("GROQ_API_KEY", "gsk-new"), /Couldn't read .*EISDIR/);
  assert.equal(env.GROQ_API_KEY, "gsk-old");
  assert.ok(statSync(file).isDirectory());
  assert.deepEqual(readdirSync(folder).sort(), [".env", ".env.example"]);

  // Setup still opens, and the log says why no value shows as saved, once for the same problem.
  assert.deepEqual(envFile.values(), {});
  assert.equal(envFile.source("GROQ_API_KEY"), "environment");
  assert.equal(logged.mock.callCount(), 1);
  assert.match(String(logged.mock.calls[0]?.arguments[0]), /Couldn't read .*EISDIR/);
});

test("a missing .env has no values and nothing to report", (t) => {
  const logged = t.mock.method(console, "error", () => {});
  assert.deepEqual(new EnvFile(path.join(tempFolder(), ".env"), {}).values(), {});
  assert.equal(logged.mock.callCount(), 0);
});

/** Starts as Node does: .env fills in only what the shell hasn't set. */
function started(file: string, shell: Record<string, string | undefined>) {
  const env = { ...parseEnv(readFileSync(file, "utf8")), ...shell };
  return { env, envFile: new EnvFile(file, env) };
}

test("a key the shell sets to another value is the environment's, and comes back after a restart", () => {
  const file = path.join(tempFolder(), ".env");
  writeFileSync(file, "KEY=in-file\nONLY_FILE=x\n");
  const shell = { KEY: "in-shell" };
  const before = started(file, shell);
  assert.equal(before.envFile.source("KEY"), "environment");
  assert.equal(before.envFile.shellWins("KEY"), "now");
  assert.equal(before.envFile.source("ONLY_FILE"), "file");
  assert.equal(before.envFile.shellWins("ONLY_FILE"), null);

  before.envFile.set("KEY", "saved");
  assert.equal(before.env.KEY, "saved");
  assert.equal(before.envFile.source("KEY"), "file");
  assert.equal(before.envFile.shellWins("KEY"), "restart");

  const after = started(file, shell);
  assert.equal(after.env.KEY, "in-shell");
  assert.equal(after.envFile.source("KEY"), "environment");
  assert.equal(after.envFile.shellWins("KEY"), "now");

  after.envFile.set("KEY", "");
  assert.equal(after.envFile.source("KEY"), null);
  assert.equal(after.envFile.shellWins("KEY"), "restart");

  // The same value in both places leaves nothing to warn about.
  after.envFile.set("KEY", "in-shell");
  assert.equal(after.envFile.source("KEY"), "file");
  assert.equal(after.envFile.shellWins("KEY"), null);
});

test("a key only the shell sets has nothing to replace until one is saved", () => {
  const file = path.join(tempFolder(), ".env");
  writeFileSync(file, "KEY=\n");
  const { envFile } = started(file, { KEY: "in-shell" });
  assert.equal(envFile.source("KEY"), "environment");
  assert.equal(envFile.shellWins("KEY"), null);
  envFile.set("KEY", "saved");
  assert.equal(envFile.shellWins("KEY"), "restart");
});

test("a key the shell sets empty hides the one in .env", () => {
  const file = path.join(tempFolder(), ".env");
  writeFileSync(file, "KEY=in-file\n");
  const { envFile } = started(file, { KEY: "" });
  assert.equal(envFile.source("KEY"), null);
  assert.equal(envFile.shellWins("KEY"), "now");
});

const BOM = "\uFEFF";

test("the variable a byte order mark hid gets its name back, and the log says which, not its value", () => {
  for (const line of ["KEY=made-up-key", "export KEY=made-up-key", "  KEY = made-up-key"]) {
    const env = parseEnv(`${BOM}${line}\nOTHER=2\n`);
    const lines: string[] = [];
    restoreFirstVariable(env, (text) => lines.push(text));
    assert.deepEqual({ ...env }, { KEY: "made-up-key", OTHER: "2" }, line);
    assert.equal(lines.length, 1);
    assert.match(lines[0] as string, /byte order mark, which hid KEY /);
    assert.doesNotMatch(lines[0] as string, /made-up-key/);
  }
});

test("a value set elsewhere wins over the hidden one, and the marked name goes either way", () => {
  const lines: string[] = [];
  const log = (text: string) => lines.push(text);
  for (const [env, left] of [
    [{ [`${BOM}KEY`]: "hidden", KEY: "in-shell" }, { KEY: "in-shell" }],
    [{ [`${BOM}KEY`]: "hidden", KEY: "" }, { KEY: "" }],
    [{ [`${BOM}# KEY`]: "commented out", OTHER: "2" }, { OTHER: "2" }],
    [{ KEY: "1" }, { KEY: "1" }],
  ] as [Record<string, string>, Record<string, string>][]) {
    restoreFirstVariable(env, log);
    assert.deepEqual(env, left);
  }
  assert.deepEqual(lines, []);
});

test("a .env with a byte order mark shows its first key as saved, and a save drops the mark", () => {
  const file = path.join(tempFolder(), ".env");
  writeFileSync(file, `${BOM}KEY=in-file\r\nOTHER=2\r\n`);
  const env = parseEnv(readFileSync(file, "utf8"));
  restoreFirstVariable(env, () => {});
  const envFile = new EnvFile(file, env);
  assert.equal(envFile.source("KEY"), "file");
  assert.equal(envFile.shellWins("KEY"), null);
  envFile.set("OTHER", "3");
  assert.equal(readFileSync(file, "utf8"), "KEY=in-file\r\nOTHER=3\r\n");
});

test("each program that Node gives .env to uses a first variable behind a byte order mark", () => {
  const folder = tempFolder();
  const missing = path.join(folder, "missing");
  // Each run stops on a bad value before it starts anything. The dashboard's port is bad as well,
  // so it stops even when its config's path is lost.
  for (const [script, args, name, value, expected] of [
    ["main.ts", [], "SWITCHBOARD_CONFIG", missing, /missing/],
    ["deploy.ts", ["--", "made-up"], "SWITCHBOARD_PORT", "nope", /must be a port number/],
    ["effort-report.ts", [], "SWITCHBOARD_DB", missing, /No usage database at .*missing/],
    ["alerts.ts", ["failed", "made-up"], "SWITCHBOARD_ALERT_URL", "nope", /ALERT_URL isn't a URL/],
  ] as [string, string[], string, string, RegExp][]) {
    const file = path.join(folder, `${script}.env`);
    writeFileSync(file, `${BOM}${name}=${value}\n`);
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith("SWITCHBOARD_")),
    );
    if (script === "main.ts") env.SWITCHBOARD_PORT = "nope";
    const program = path.join(import.meta.dirname, "..", "src", script);
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [`--env-file=${file}`, program, ...args],
      { cwd: folder, env, encoding: "utf8", timeout: 60_000 },
    );
    const output = stdout + stderr;
    assert.match(output, expected, script);
    assert.match(output, new RegExp(`byte order mark, which hid ${name} `), script);
    assert.ok(status, `${script} fails`);
  }
});
