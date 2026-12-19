import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, mock, test } from "node:test";
import { UsageLedger } from "model-backends";
import { decisionsAdapter } from "../src/adapters/decisions.ts";
import { appAdapters } from "../src/adapters/index.ts";
import { Benchmarks } from "../src/benchmarks.ts";
import { Engine } from "../src/engine.ts";
import { BackendError } from "../src/types.ts";
import type { RoutedInput, RunEvent } from "../src/types.ts";
import { makeAccount, makeBackend, makeConfig } from "./helpers.ts";

/** Made up, and nothing like a real key in any part a test looks for. */
const KEY = "made-up-Key_0123456789abcdefghijklmnopqrstuv";
/** Enough of the key to be worth hiding: nothing may hold any run of it this long. */
const FRAGMENT = 8;
/** How much of a provider's text errorFromStatus keeps. */
const KEPT = 300;

const realFetch = globalThis.fetch;
const folders: string[] = [];
afterEach(() => {
  globalThis.fetch = realFetch;
  mock.restoreAll();
  delete process.env.TEST_KEY;
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function assertNoKey(text: string, where: string, key = KEY): void {
  for (let at = 0; at + FRAGMENT <= key.length; at += 1) {
    const piece = key.slice(at, at + FRAGMENT);
    assert.ok(!text.includes(piece), `${where} holds part of the key (${piece}): ${text}`);
  }
}

/** Answers every request from a script, after checking its headers as the real fetch does. */
function fakeFetch(reply: (url: string) => Response): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) =>
    reply(new Request(input, init).url)) as typeof fetch;
}

const jev = makeBackend({
  id: "jev",
  account: "decisions",
  adapter: "decisions",
  baseUrl: "https://decisions.test",
  apiKeyEnv: "TEST_KEY",
});

/** The error the Decisions adapter throws for a reply. */
async function decisionError(body: string, init: ResponseInit, key = KEY): Promise<BackendError> {
  process.env.TEST_KEY = key;
  globalThis.fetch = fakeFetch(() => new Response(body, init));
  const input: RoutedInput = {
    messages: [{ role: "user", content: "hello" }],
    attachments: [],
    task: "router",
    complexity: 1,
    signal: new AbortController().signal,
    decision: { state: "x", questions: {} },
  };
  try {
    for await (const event of decisionsAdapter(jev, input)) void event;
  } catch (error) {
    assert.ok(error instanceof BackendError);
    return error;
  }
  assert.fail("the Decisions adapter was expected to fail");
}

test("a decisions error shows [key] for the key, and keeps its kind and other words", async () => {
  const kinds = {
    400: "bad_request",
    401: "auth",
    403: "auth",
    429: "rate_limit",
    500: "unavailable",
  };
  for (const [status, kind] of Object.entries(kinds)) {
    const error = await decisionError(`Consumer 'api_key:${KEY}' has been suspended.`, {
      status: Number(status),
    });
    assert.equal(error.kind, kind);
    assert.equal(error.message, `HTTP ${status}: Consumer 'api_key:[key]' has been suspended.`);
    assertNoKey(error.stack ?? "", "the stack");
  }
  const other = await decisionError("The model is overloaded", { status: 503 });
  assert.equal(other.message, "HTTP 503: The model is overloaded");
});

test("a decisions reply long enough to be cut inside the key leaves no part of it", async () => {
  // Puts the cut after each character of the key in turn.
  for (let shown = 1; shown < KEY.length; shown += 1) {
    const before = "x".repeat(KEPT - shown - 1);
    const error = await decisionError(`${before} ${KEY} is over its limit`, {
      status: 429,
      headers: { "retry-after": "7" },
    });
    assertNoKey(error.message, `the error cut ${shown} characters into the key`);
    const clean = `${before} [key] is over its limit`.slice(0, KEPT);
    assert.equal(error.message, `HTTP 429: ${clean}`);
    assert.equal(error.kind, "rate_limit");
    assert.equal(error.retryAfterMs, 7000);
  }
});

test("a decisions error hides a key written as in a URL or in JSON", async () => {
  const key = 'made/up+Key"0123456789';
  const body = `${encodeURIComponent(key)} ${JSON.stringify({ key })}`;
  const error = await decisionError(body, { status: 401 }, key);
  assert.equal(error.message, 'HTTP 401: [key] {"key":"[key]"}');
});

test("a key fetch refuses to send isn't quoted in the decisions error", async () => {
  const key = `${KEY}\n${KEY}`;
  const error = await decisionError("", { status: 200 }, key);
  assert.equal(error.kind, "unavailable");
  assert.match(error.message, /\[key\].*invalid/);
  assertNoKey(error.message, "the error");
});

test("a key a provider repeats reaches no event, status, log or usage database", async () => {
  process.env.TEST_KEY = KEY;
  const logged: unknown[][] = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    mock.method(console, level, (...args: unknown[]) => void logged.push(args));
  }
  // Codex's words for one model's limit, which name what the pause is stored and shown for.
  const limit = `You've hit your usage limit for ${KEY}. Switch to another model now.`;
  globalThis.fetch = fakeFetch(() => new Response(limit, { status: 429 }));

  const folder = mkdtempSync(path.join(os.tmpdir(), "switchboard-key-"));
  folders.push(folder);
  const ledger = new UsageLedger(path.join(folder, "usage.db"));
  const chat = makeBackend({ id: "chat", baseUrl: "https://chat.test", apiKeyEnv: "TEST_KEY" });
  const engine = new Engine({
    config: makeConfig([chat, jev], [makeAccount("main"), makeAccount("decisions")], ["jev"]),
    ledger,
    adapters: appAdapters(),
    env: { TEST_KEY: KEY },
  });
  const events: RunEvent[] = [];
  const request = { messages: [{ role: "user" as const, content: "Fix this bug" }], hints: {} };
  for await (const event of engine.run(request, new AbortController().signal)) events.push(event);

  const failed = events.find((event) => event.type === "error");
  assert.match(failed?.message ?? "", /usage limit for \[key\]/);
  assert.equal(ledger.modelCooldown("jev")?.reason, "Usage limit for [key] reached");
  assertNoKey(JSON.stringify(events), "an event");
  assertNoKey(JSON.stringify(engine.status()), "the status");
  assertNoKey(logged.flat().map(String).join("\n"), "the log");
  ledger.close();
  for (const name of readdirSync(folder)) {
    assertNoKey(readFileSync(path.join(folder, name), "latin1"), name);
  }
});

test("a failed benchmark read never shows the key or a piece of it", async () => {
  const read = async (key: string, body: string) => {
    const benchmarks = new Benchmarks({
      apiKey: () => key,
      fetch: fakeFetch(() => new Response(body)),
    });
    await benchmarks.refresh();
    assert.equal(benchmarks.status().state, "error");
    return benchmarks.status().error ?? "";
  };
  // The JSON parser quotes the first characters of a reply that isn't JSON.
  const refused = await read(KEY, `${KEY} is not active`);
  assert.match(refused, /"\[key\].*not valid JSON/);
  assertNoKey(refused, "the parser's error");

  const unsent = await read(`${KEY}\n${KEY}`, "");
  assert.match(unsent, /\[key\].*invalid/);
  assertNoKey(unsent, "fetch's error");
});
