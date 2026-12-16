import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createCliAdapter, UsageLedger } from "model-backends";
import type { SpawnFn } from "model-backends";
import { runAgentTurn } from "../src/agents.ts";
import { Engine } from "../src/engine.ts";
import { SessionStore } from "../src/sessions.ts";
import type { RoutedAdapter } from "../src/types.ts";
import { makeAccount, makeBackend, makeConfig, replies, scriptedAdapters } from "./helpers.ts";

/**
 * Stands in for Claude Code in agent mode: reads its prompt and prints a stream-json result. Each
 * run is recorded with the arguments and prompt it got.
 */
function fakeClaude() {
  const runs: { args: string[]; stdin: string }[] = [];
  const script = `
    let input = "";
    process.stdin.on("data", (chunk) => (input += chunk));
    process.stdin.on("end", () => {
      const result = { type: "result", subtype: "success", result: "Done." };
      process.stdout.write(JSON.stringify(result) + "\\n");
    });`;
  const spawnFn: SpawnFn = (_command, args, options) => {
    const run = { args, stdin: "" };
    runs.push(run);
    const child = spawn(process.execPath, ["-e", script], options);
    const end = child.stdin.end.bind(child.stdin);
    child.stdin.end = ((chunk: unknown) => {
      run.stdin = String(chunk ?? "");
      return end(chunk as string);
    }) as typeof child.stdin.end;
    return child;
  };
  return { spawnFn, runs };
}

const after = (args: string[], flag: string) => {
  const at = args.indexOf(flag);
  return at === -1 ? undefined : args[at + 1];
};

test("a build's fix round carries on the same Claude Code session and sends only the new prompt", async () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), "switchboard-carry-on-"));
  try {
    const { spawnFn, runs } = fakeClaude();
    const routerCalls: string[] = [];
    const { adapters } = scriptedAdapters({
      router: async function* (input) {
        routerCalls.push(input.messages[0]?.content ?? "");
        yield* replies('{"task":"code","complexity":2,"backend":"claude","reason":"best"}')(input);
      },
    });
    const engine = new Engine({
      config: makeConfig(
        [
          makeBackend({ id: "claude", account: "max", adapter: "claude-cli", skills: { code: 9 } }),
          makeBackend({ id: "copilot", account: "max", adapter: "copilot", skills: { code: 8 } }),
          makeBackend({ id: "router", account: "api", skills: { chat: 1 } }),
        ],
        [makeAccount("max"), makeAccount("api")],
        ["router"],
      ),
      ledger: new UsageLedger(":memory:"),
      adapters: {
        ...adapters,
        "claude-cli": createCliAdapter(spawnFn) as RoutedAdapter,
      },
      env: {},
      forgetSession: async () => {},
    });
    const sessions = new SessionStore(engine, null);
    const session = sessions.create(folder);
    const key = sessions.hold(session.id, "Building");

    const first = await runAgentTurn(sessions, session.id, key, "Build the login form");
    assert.equal(first.error, null);
    const second = await runAgentTurn(sessions, session.id, key, "The checks failed: fix them");
    assert.equal(second.error, null);

    assert.equal(runs.length, 2);
    const id = after(runs[0]?.args ?? [], "--session-id");
    assert.ok(id);
    assert.ok(!runs[0]?.args.includes("--no-session-persistence"));
    assert.equal(after(runs[1]?.args ?? [], "--resume"), id);
    assert.equal(runs[1]?.stdin, "The checks failed: fix them");
    // Only the build's first turn asks the decision model.
    assert.equal(routerCalls.length, 1);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
