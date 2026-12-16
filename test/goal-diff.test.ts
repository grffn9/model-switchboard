/**
 * The diff the goal check reads, against real git: which files it leaves out, from their names
 * and the repo's `.gitattributes`, and how it lists them.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { goalCheckPrompt, goalDiff } from "../src/autopilot.ts";

const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "goal-diff-")));
after(() => rmSync(base, { recursive: true, force: true }));

// A git with no global or system config, so settings of yours don't change the diff.
const emptyConfig = path.join(base, "gitconfig");
writeFileSync(emptyConfig, "");
const env: Record<string, string | undefined> = {
  ...process.env,
  GIT_CONFIG_GLOBAL: emptyConfig,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

let repos = 0;

/** A repo whose main has `before`, and a commit on top that writes `after`. */
function repoWith(before: Record<string, string>, change: Record<string, string>) {
  const dir = path.join(base, `repo-${(repos += 1)}`);
  mkdirSync(dir);
  const git = (args: string[], input?: string) =>
    Promise.resolve(execFileSync("git", args, { cwd: dir, env, encoding: "utf8", input }));
  const run = (...args: string[]) => execFileSync("git", args, { cwd: dir, env, encoding: "utf8" });
  const write = (files: Record<string, string>) => {
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      writeFileSync(path.join(dir, file), text);
    }
  };
  run("init", "--quiet", "-b", "main");
  run("config", "core.autocrlf", "false");
  write({ "README.md": "An app\n", ...before });
  run("add", "--all");
  run("commit", "--quiet", "-m", "Start");
  write(change);
  run("add", "--all");
  run("commit", "--quiet", "-m", "Change");
  return { git, range: "main~1...main" };
}

const ISSUE = {
  number: 12,
  title: "Add dark mode",
  body: "## Goal\n\nA dark theme.\n",
  url: "https://github.com/me/app/issues/12",
};

const lines = (count: number, word: string) =>
  Array.from({ length: count }, (_, index) => `${word} ${index}\n`).join("");

test("lockfiles in any folder are left out of the diff and listed with their lines", async () => {
  const { git, range } = repoWith(
    { "package-lock.json": lines(3, "old"), "api/uv.lock": "" },
    {
      "src/app.ts": "export const theme = 'dark';\n",
      "package-lock.json": lines(5, "new"),
      "api/uv.lock": lines(2, "pin"),
      "crates/Cargo.lock": lines(4, "crate"),
      "go.sum": lines(1, "sum"),
    },
  );
  const { diff, leftOut } = await goalDiff(git, range);
  assert.match(diff, /export const theme = 'dark'/);
  for (const name of ["package-lock.json", "uv.lock", "Cargo.lock", "go.sum"]) {
    assert.ok(!diff.includes(name), `${name} isn't in the diff`);
  }
  assert.deepEqual(
    leftOut.sort((a, b) => a.path.localeCompare(b.path)),
    [
      { path: "api/uv.lock", added: 2, removed: 0, why: "lockfile" },
      { path: "crates/Cargo.lock", added: 4, removed: 0, why: "lockfile" },
      { path: "go.sum", added: 1, removed: 0, why: "lockfile" },
      { path: "package-lock.json", added: 5, removed: 3, why: "lockfile" },
    ],
  );
});

test("files the repo's .gitattributes marks generated or -diff are left out and listed", async () => {
  const { git, range } = repoWith(
    {
      ".gitattributes": [
        "dist/** linguist-generated",
        "schema.gen.ts linguist-generated=true",
        "*.snap -diff",
        "*.png binary",
        "docs/** linguist-generated=false",
      ].join("\n"),
    },
    {
      "src/app.ts": "export const theme = 'dark';\n",
      "dist/app.js": lines(40, "bundle"),
      "schema.gen.ts": lines(6, "type"),
      "test/app.snap": lines(3, "snapshot"),
      "logo.png": "\u0000PNG",
      "docs/theme.md": "Dark mode\n",
    },
  );
  const { diff, leftOut } = await goalDiff(git, range);
  assert.match(diff, /export const theme = 'dark'/);
  assert.match(diff, /Dark mode/, "a file marked linguist-generated=false stays in");
  for (const name of ["dist/app.js", "schema.gen.ts", "app.snap", "logo.png"]) {
    assert.ok(!diff.includes(name), `${name} isn't in the diff`);
  }
  assert.deepEqual(
    leftOut.sort((a, b) => a.path.localeCompare(b.path)),
    [
      { path: "dist/app.js", added: 40, removed: 0, why: "generated" },
      { path: "logo.png", added: null, removed: null, why: "no diff" },
      { path: "schema.gen.ts", added: 6, removed: 0, why: "generated" },
      // Git counts no lines in a file it diffs as binary, as -diff has it do.
      { path: "test/app.snap", added: null, removed: null, why: "no diff" },
    ],
  );
});

test("a diff with nothing to leave out comes back whole", async () => {
  const { git, range } = repoWith({}, { "src/app.ts": "export const theme = 'dark';\n" });
  const { diff, leftOut } = await goalDiff(git, range);
  assert.deepEqual(leftOut, []);
  assert.equal(
    diff,
    execFileSync("git", ["diff", range], {
      cwd: path.join(base, `repo-${repos}`),
      env,
      encoding: "utf8",
    }),
  );
});

test("the goal check lists each file left out, with its lines and why, after the diff", () => {
  const prompt = goalCheckPrompt({
    repo: "me/app",
    issue: ISSUE,
    goal: "A dark theme.",
    checks: [],
    diff: "+dark mode\n",
    leftOut: [
      { path: "package-lock.json", added: 812, removed: 3, why: "lockfile" },
      { path: "dist/app.js", added: 40, removed: 0, why: "generated" },
      { path: "logo.png", added: null, removed: null, why: "no diff" },
    ],
  });
  const after = prompt.slice(prompt.indexOf("+dark mode"));
  assert.match(
    after,
    /Left out of the diff, since they can't be checked against a goal\. They changed, so don't count them as missing:\n\n- `package-lock.json`: \+812 -3 lines, a lockfile\n- `dist\/app.js`: \+40 -0 lines, marked linguist-generated in \.gitattributes\n- `logo.png`: binary, marked -diff in \.gitattributes$/,
  );
});

test("the goal check says nothing about left-out files when there are none", () => {
  const prompt = goalCheckPrompt({
    repo: "me/app",
    issue: ISSUE,
    goal: "A dark theme.",
    checks: [],
    diff: "+dark mode\n",
  });
  assert.ok(!prompt.includes("Left out"));
});
