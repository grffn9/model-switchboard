import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

const root = path.resolve(import.meta.dirname, "..");
const workflowPath = path.join(root, ".github", "workflows", "ci.yml");

test("CI runs install, test, lint and typecheck on Windows, macOS and Linux with Node 24", () => {
  assert.ok(existsSync(workflowPath), "expected .github/workflows/ci.yml");
  const workflow = readFileSync(workflowPath, "utf8");

  for (const os of ["windows-latest", "macos-latest", "ubuntu-latest"]) {
    assert.match(workflow, new RegExp(`\\b${os}\\b`), os);
  }
  assert.match(workflow, /node-version:\s*["']?24["']?\s*$/m);
  for (const command of ["npm ci", "npm test", "npm run lint", "npm run typecheck"]) {
    assert.match(workflow, new RegExp(`run:\\s*${command}\\s*$`, "m"), command);
  }
});

test("CI runs on pushes to main and on every pull request", () => {
  const workflow = readFileSync(workflowPath, "utf8");
  assert.match(workflow, /^on:\s*$/m);
  assert.match(workflow, /^ {2}push:\s*\n {4}branches:\s*\[\s*main\s*\]\s*$/m);
  assert.match(workflow, /^ {2}pull_request:\s*$/m);
});

test("CI runs every command AGENTS.md lists, so the two don't drift apart", () => {
  const workflow = readFileSync(workflowPath, "utf8");
  const agents = readFileSync(path.join(root, "AGENTS.md"), "utf8");
  const commands = agents.match(/## Commands\n([\s\S]*?)\n## /)?.[1] ?? "";
  const listed = [...commands.matchAll(/`(npm [^`]+)`/g)]
    .map((match) => match[1])
    .filter((command) => command !== "npm start");
  assert.ok(listed.length >= 4, "AGENTS.md lists the install, test, lint and typecheck commands");
  for (const command of listed) {
    assert.ok(workflow.includes(`run: ${command}`), `CI runs ${command}`);
  }
});
