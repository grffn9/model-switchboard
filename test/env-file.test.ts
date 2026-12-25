import assert from "node:assert/strict";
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
import { EnvFile, formatEnvValue, setEnvLine } from "../src/env-file.ts";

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
