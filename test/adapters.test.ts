import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { afterEach, test } from "node:test";
import {
  buildInvocation,
  childEnv,
  classifyFailure,
  createCliAdapter,
  flatten,
} from "../src/adapters/cli.ts";
import type { SpawnFn } from "../src/adapters/cli.ts";
import { geminiAdapter } from "../src/adapters/gemini.ts";
import { errorFromStatus, parseRetryAfter, readSse } from "../src/adapters/http.ts";
import { openaiAdapter } from "../src/adapters/openai.ts";
import { BackendError } from "../src/types.ts";
import type { Adapter, Backend, GenerateInput, OutputEvent } from "../src/types.ts";
import { makeBackend } from "./helpers.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.TEST_KEY;
});

const input = (overrides: Partial<GenerateInput> = {}): GenerateInput => ({
  messages: [{ role: "user", content: "hello" }],
  attachments: [],
  task: "chat",
  complexity: 1,
  signal: new AbortController().signal,
  ...overrides,
});

async function drain(adapter: Adapter, backend: Backend, request = input()) {
  const events: OutputEvent[] = [];
  for await (const event of adapter(backend, request)) events.push(event);
  return events;
}

const textOf = (events: OutputEvent[]) =>
  events.map((event) => (event.type === "text" ? event.text : "")).join("");

function sseResponse(lines: string[]): Response {
  return new Response(lines.map((line) => `data: ${line}\n\n`).join(""), { status: 200 });
}

/** Runs a tiny Node script in place of the real CLI. */
function fakeCli(script: string): SpawnFn {
  return ((_command, _args, options) =>
    spawn(process.execPath, ["-e", script], options)) as SpawnFn;
}

test("CLI environment drops API keys so subscriptions are not billed as API", () => {
  const env = childEnv(
    makeBackend({ id: "c", adapter: "claude-cli", env: { CLAUDE_CONFIG_DIR: "/profile" } }),
    {
      PATH: "/bin",
      ANTHROPIC_API_KEY: "secret",
      GEMINI_API_KEY: "secret",
      DEEPSEEK_API_KEY: "secret",
      CLAUDECODE: "1",
      CLAUDE_CODE_OAUTH_TOKEN: "secret",
      CLAUDE_CONFIG_DIR: "/wrong",
      GH_TOKEN: "secret",
    },
  );
  assert.equal(env.PATH, "/bin");
  assert.equal(env.CLAUDE_CONFIG_DIR, "/profile");
  for (const key of [
    "ANTHROPIC_API_KEY",
    "GEMINI_API_KEY",
    "DEEPSEEK_API_KEY",
    "CLAUDECODE",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "GH_TOKEN",
  ]) {
    assert.equal(env[key], undefined, key);
  }
});

test("Copilot keeps its GitHub token", () => {
  const env = childEnv(makeBackend({ id: "c", adapter: "copilot" }), { GH_TOKEN: "token" });
  assert.equal(env.GH_TOKEN, "token");
});

test("CLI invocations disable tools", () => {
  const copilot = buildInvocation(makeBackend({ id: "c", adapter: "copilot" }), "hi");
  assert.ok(copilot.args.includes("--available-tools="));
  assert.equal(copilot.stdin, "hi");

  const claude = buildInvocation(makeBackend({ id: "c", adapter: "claude-cli" }), "hi");
  assert.equal(claude.args[claude.args.indexOf("--tools") + 1], "");
  assert.equal(claude.stdin, "hi");

  const agy = buildInvocation(makeBackend({ id: "c", adapter: "agy" }), "hi");
  assert.equal(agy.args.at(-1), "hi");
  const agySettings = JSON.parse(agy.args[agy.args.indexOf("--settings") + 1] ?? "{}") as {
    permissions: { deny: string[] };
  };
  for (const rule of ["command(*)", "write_file(*)", "read_file(*)"]) {
    assert.ok(agySettings.permissions.deny.includes(rule), rule);
  }
});

test("multi-turn history is flattened for CLIs", () => {
  const text = flatten([
    { role: "user", content: "one" },
    { role: "assistant", content: "two" },
    { role: "user", content: "three" },
  ]);
  assert.match(text, /User:\none\n\nAssistant:\ntwo\n\nUser:\nthree/);
});

test("CLI failures are classified", () => {
  assert.equal(classifyFailure("You've hit your limit", "x", 1).kind, "rate_limit");
  assert.equal(classifyFailure("Not logged in", "x", 1).kind, "auth");
  assert.equal(classifyFailure("segfault", "x", 1).kind, "unavailable");
});

test("a monthly quota error pauses until the next month", () => {
  const now = Date.UTC(2026, 10, 23, 12);
  const error = classifyFailure("You have exceeded your monthly quota", "copilot", 1, now);
  assert.equal(error.kind, "rate_limit");
  assert.equal(now + (error.retryAfterMs ?? 0), Date.UTC(2026, 11, 1));
});

test("CLI adapter streams stdout", async () => {
  const adapter = createCliAdapter(fakeCli("process.stdout.write('hello from cli')"));
  const events = await drain(adapter, makeBackend({ id: "c", adapter: "copilot" }));
  assert.equal(textOf(events), "hello from cli");
});

test("CLI adapter treats a limit message on exit 0 as a rate limit", async () => {
  const adapter = createCliAdapter(fakeCli("process.stdout.write('Usage limit reached')"));
  await assert.rejects(
    drain(adapter, makeBackend({ id: "c", adapter: "claude-cli" })),
    (error: BackendError) => error.kind === "rate_limit",
  );
});

test("CLI adapter reports a non-zero exit", async () => {
  const adapter = createCliAdapter(
    fakeCli("process.stderr.write('Not logged in'); process.exit(1)"),
  );
  await assert.rejects(
    drain(adapter, makeBackend({ id: "c", adapter: "copilot" })),
    (error: BackendError) => error.kind === "auth",
  );
});

test("CLI adapter stops on timeout", async () => {
  const adapter = createCliAdapter(fakeCli("setInterval(() => {}, 1000)"), 150);
  await assert.rejects(
    drain(adapter, makeBackend({ id: "c", adapter: "copilot" })),
    (error: BackendError) => error.kind === "timeout",
  );
});

test("HTTP statuses map to failure kinds", () => {
  assert.equal(errorFromStatus(401, "").kind, "auth");
  assert.equal(errorFromStatus(402, "").kind, "rate_limit");
  assert.equal(errorFromStatus(429, "", "30").retryAfterMs, 30_000);
  assert.equal(errorFromStatus(404, "").kind, "unavailable");
  assert.equal(errorFromStatus(503, "").kind, "unavailable");
  assert.equal(errorFromStatus(400, "").kind, "bad_request");
  assert.equal(parseRetryAfter("nonsense"), undefined);
});

test("SSE parser handles events split across chunks", async () => {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode("data: one\n"));
      controller.enqueue(encoder.encode("\ndata: t"));
      controller.enqueue(encoder.encode("wo\r\n\r\n"));
      controller.close();
    },
  });
  const seen: string[] = [];
  for await (const payload of readSse(body)) seen.push(payload);
  assert.deepEqual(seen, ["one", "two"]);
});

test("OpenAI-compatible adapter streams text and usage", async () => {
  process.env.TEST_KEY = "key";
  let sent: { url: string; auth: string | null; body: Record<string, unknown> } | undefined;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    sent = {
      url,
      auth: new Headers(init.headers).get("authorization"),
      body: JSON.parse(String(init.body)) as Record<string, unknown>,
    };
    return sseResponse([
      '{"choices":[{"delta":{"content":"Hel"}}]}',
      '{"choices":[{"delta":{"content":"lo"}}]}',
      '{"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2}}',
      "[DONE]",
    ]);
  }) as typeof fetch;

  const backend = makeBackend({
    id: "d",
    model: "deepseek-chat",
    baseUrl: "https://example.test",
    apiKeyEnv: "TEST_KEY",
  });
  const events = await drain(openaiAdapter, backend);
  assert.equal(textOf(events), "Hello");
  assert.deepEqual(events.at(-1), { type: "usage", inputTokens: 3, outputTokens: 2 });
  assert.equal(sent?.url, "https://example.test/chat/completions");
  assert.equal(sent?.auth, "Bearer key");
  assert.equal(sent?.body.model, "deepseek-chat");
});

test("OpenAI-compatible adapter maps an auth failure", async () => {
  process.env.TEST_KEY = "bad";
  globalThis.fetch = (async () =>
    new Response('{"error":"invalid key"}', { status: 401 })) as unknown as typeof fetch;
  const backend = makeBackend({ id: "d", baseUrl: "https://example.test", apiKeyEnv: "TEST_KEY" });
  await assert.rejects(
    drain(openaiAdapter, backend),
    (error: BackendError) => error.kind === "auth",
  );
});

test("Gemini adapter sends attachments and returns images", async () => {
  process.env.TEST_KEY = "key";
  let body: { contents: { parts: Record<string, unknown>[] }[] } | undefined;
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    body = JSON.parse(String(init.body)) as typeof body;
    return sseResponse([
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                { text: "thinking", thought: true },
                { text: "Here" },
                { inlineData: { mimeType: "image/png", data: "AAAA" } },
              ],
            },
          },
        ],
        usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 5 },
      }),
    ]);
  }) as typeof fetch;

  const backend = makeBackend({ id: "g", adapter: "gemini", apiKeyEnv: "TEST_KEY" });
  const events = await drain(
    geminiAdapter,
    backend,
    input({ attachments: [{ name: "a.png", mime: "image/png", data: "BBBB" }] }),
  );
  assert.equal(textOf(events), "Here");
  assert.ok(events.some((event) => event.type === "image" && event.data === "AAAA"));
  assert.deepEqual(events.at(-1), { type: "usage", inputTokens: 4, outputTokens: 5 });
  assert.deepEqual(body?.contents[0]?.parts[0], {
    inlineData: { mimeType: "image/png", data: "BBBB" },
  });
});

test("Gemini safety blocks are refusals", async () => {
  process.env.TEST_KEY = "key";
  globalThis.fetch = (async () =>
    sseResponse([
      JSON.stringify({ promptFeedback: { blockReason: "SAFETY" } }),
    ])) as unknown as typeof fetch;
  const backend = makeBackend({ id: "g", adapter: "gemini", apiKeyEnv: "TEST_KEY" });
  await assert.rejects(
    drain(geminiAdapter, backend),
    (error: BackendError) => error.kind === "refused",
  );
});
