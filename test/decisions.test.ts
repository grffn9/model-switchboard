import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { BackendError, OutputEvent } from "model-backends";
import { decisionsAdapter } from "../src/adapters/decisions.ts";
import type { RoutedBackend, RoutedInput } from "../src/types.ts";
import { makeBackend } from "./helpers.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.TEST_KEY;
});

const input = (overrides: Partial<RoutedInput> = {}): RoutedInput => ({
  messages: [{ role: "user", content: "hello" }],
  attachments: [],
  task: "router",
  complexity: 1,
  signal: new AbortController().signal,
  ...overrides,
});

async function drain(backend: RoutedBackend, request = input()) {
  const events: OutputEvent[] = [];
  for await (const event of decisionsAdapter(backend, request)) events.push(event);
  return events;
}

const textOf = (events: OutputEvent[]) =>
  events.map((event) => (event.type === "text" ? event.text : "")).join("");

test("Decisions adapter sends typed questions and returns the answers as JSON", async () => {
  process.env.TEST_KEY = "key";
  let sent: { url: string; body: Record<string, unknown> } | undefined;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    sent = { url, body: JSON.parse(String(init.body)) as Record<string, unknown> };
    return Response.json({
      answers: { backend: { type: "choice", choice: "a", confidence: 0.9 } },
      usage: { input_tokens: 120, output_tokens: 0, cost: 0.000005 },
    });
  }) as typeof fetch;

  const backend = makeBackend({
    id: "jev",
    adapter: "decisions",
    model: "typesafe/jev-1.14",
    baseUrl: "https://example.test/api/alpha",
    apiKeyEnv: "TEST_KEY",
    extraBody: { provider: { data_collection: "deny" }, model: "sneaky" },
  });
  const decision = { state: { prompt: "hi" }, questions: { backend: { type: "choice" } } };
  const events = await drain(backend, input({ decision }));
  assert.equal(sent?.url, "https://example.test/api/alpha/decisions");
  assert.equal(sent?.body.model, "typesafe/jev-1.14");
  assert.deepEqual(sent?.body.state, { prompt: "hi" });
  assert.deepEqual(sent?.body.provider, { data_collection: "deny" });
  assert.deepEqual(JSON.parse(textOf(events)), {
    backend: { type: "choice", choice: "a", confidence: 0.9 },
  });
  assert.deepEqual(events.at(-1), { type: "usage", inputTokens: 120, outputTokens: 0 });
});

test("Decisions adapter refuses chat prompts and maps rate limits", async () => {
  process.env.TEST_KEY = "key";
  const backend = makeBackend({
    id: "jev",
    adapter: "decisions",
    baseUrl: "https://example.test",
    apiKeyEnv: "TEST_KEY",
  });
  await assert.rejects(drain(backend), (error: BackendError) => error.kind === "bad_request");
  globalThis.fetch = (async () =>
    new Response('{"error":"slow down"}', { status: 429 })) as unknown as typeof fetch;
  await assert.rejects(
    drain(backend, input({ decision: { state: "x", questions: {} } })),
    (error: BackendError) => error.kind === "rate_limit",
  );
});
