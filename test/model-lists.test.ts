import assert from "node:assert/strict";
import { test } from "node:test";
import { ModelLists, UsageLedger } from "model-backends";
import type { ListedModel } from "model-backends";
import { Engine, RequestError } from "../src/engine.ts";
import { applyModelLists } from "../src/model-lists.ts";
import type { PriceList } from "../src/pricing.ts";
import type { RoutedBackend, RunEvent } from "../src/types.ts";
import { makeAccount, makeBackend, makeConfig, replies, scriptedAdapters } from "./helpers.ts";

const hydrogen: ListedModel = {
  id: "gemini-4-hydrogen-{effort}",
  label: "Gemini 4 Hydrogen",
  efforts: ["low", "medium", "high", "xhigh"],
  chat: true,
};
const neon: ListedModel = {
  id: "gemini-4-neon-{effort}",
  label: "Gemini 4 Neon",
  efforts: ["low", "high"],
  chat: true,
};

function agyBackends(): RoutedBackend[] {
  return [
    makeBackend({
      id: "agy-gemini-4-hydrogen",
      label: "Antigravity · Gemini 4 Hydrogen",
      account: "agy",
      adapter: "agy",
      command: "agy",
      model: "gemini-4-hydrogen-{effort}",
    }),
    makeBackend({
      id: "agy-gemini-3.8-flash",
      label: "Antigravity · Gemini 3.8 Flash",
      account: "agy",
      adapter: "agy",
      command: "agy",
      model: "gemini-3.8-flash-{effort}",
    }),
  ];
}

const canList = (backend: RoutedBackend) => ["agy", "openai", "gemini"].includes(backend.adapter);
const accounts = (...ids: string[]) => new Map(ids.map((id) => [id, makeAccount(id)]));

test("a model the provider lists and the config lacks is added, unscored", () => {
  const { backends, unlisted } = applyModelLists(
    agyBackends(),
    accounts("agy"),
    () => [hydrogen, neon],
    canList,
  );
  const added = backends.find((backend) => backend.model === "gemini-4-neon-{effort}");
  assert.ok(added);
  assert.equal(added.id, "agy/gemini-4-neon");
  assert.equal(added.label, "Antigravity · Gemini 4 Neon");
  assert.equal(added.adapter, "agy");
  assert.equal(added.command, "agy");
  assert.deepEqual(added.efforts, ["low", "high"]);
  assert.deepEqual(added.skills, {});
  assert.equal(added.fromProvider, true);
  assert.equal(
    unlisted.get("agy-gemini-3.8-flash"),
    "Antigravity no longer lists this model for you",
  );
  assert.equal(unlisted.has("agy-gemini-4-hydrogen"), false);
});

test("with no list for an account, its config backends stand as they are", () => {
  const { backends, unlisted } = applyModelLists(
    agyBackends(),
    accounts("agy"),
    () => null,
    canList,
  );
  assert.equal(backends.length, 2);
  assert.equal(unlisted.size, 0);
});

test("models that can't chat, or that the config runs on another account, aren't added", () => {
  const free = makeBackend({
    id: "free-flash",
    account: "free",
    adapter: "gemini",
    model: "flash",
  });
  const paid = makeBackend({ id: "paid-pro", account: "paid", adapter: "gemini", model: "pro" });
  const list: ListedModel[] = [
    { id: "flash", label: "Flash", efforts: [], chat: true },
    { id: "pro", label: "Pro", efforts: [], chat: true },
    { id: "embedding", label: "Embedding", efforts: [], chat: false },
  ];
  const { backends, unlisted } = applyModelLists(
    [free, paid],
    accounts("free", "paid"),
    () => list,
    canList,
  );
  assert.deepEqual(
    backends.map((backend) => backend.id),
    ["free-flash", "paid-pro"],
  );
  assert.equal(unlisted.size, 0);
});

test("a metered account's added model carries its list price; a subscription's costs nothing", () => {
  const api = makeBackend({ id: "o", account: "api", adapter: "openai", baseUrl: "https://x/v1" });
  const sub = makeBackend({ id: "s", account: "sub", adapter: "agy" });
  const list: ListedModel[] = [{ id: "new", label: "New", efforts: [], chat: true }];
  const { backends } = applyModelLists(
    [api, sub],
    new Map([
      ["api", makeAccount("api", { kind: "api" })],
      ["sub", makeAccount("sub")],
    ]),
    () => list,
    canList,
    () => ({ input: 3, output: 15 }),
  );
  assert.deepEqual(backends.find((backend) => backend.id === "api/new")?.price, {
    input: 3,
    output: 15,
  });
  assert.deepEqual(backends.find((backend) => backend.id === "sub/new")?.price, {
    input: 0,
    output: 0,
  });
});

async function engineWithList(models: ListedModel[]) {
  const config = makeConfig(agyBackends(), [makeAccount("agy")]);
  const { adapters, calls } = scriptedAdapters({
    "agy-gemini-4-hydrogen": replies("from hydrogen"),
    "agy/gemini-4-neon": replies("from neon"),
  });
  const modelLists = new ModelLists({ agy: async () => models });
  const engine = new Engine({
    config,
    ledger: new UsageLedger(":memory:"),
    adapters,
    modelLists,
    env: {},
    hasCommand: () => true,
  });
  await engine.refreshUsage();
  return { engine, calls };
}

async function run(engine: Engine, backend?: string): Promise<RunEvent[]> {
  const events: RunEvent[] = [];
  const request = { messages: [{ role: "user" as const, content: "Hi" }], hints: { backend } };
  for await (const event of engine.run(request, new AbortController().signal)) events.push(event);
  return events;
}

test("the engine shows a listed model you can pick and hides one the provider dropped", async () => {
  const { engine } = await engineWithList([hydrogen, neon]);
  const status = engine.status();
  const neonStatus = status.backends.find((backend) => backend.id === "agy/gemini-4-neon");
  assert.equal(neonStatus?.fromProvider, true);
  assert.equal(neonStatus?.available, true);
  const flash = status.backends.find((backend) => backend.id === "agy-gemini-3.8-flash");
  assert.equal(flash?.available, false);
  assert.match(flash?.reason ?? "", /no longer lists/);
});

test("routing never picks an unscored model, but runs it when you pick it", async () => {
  const { engine, calls } = await engineWithList([hydrogen, neon]);
  await run(engine);
  assert.deepEqual(
    calls.map((call) => call.backend),
    ["agy-gemini-4-hydrogen"],
  );
  calls.length = 0;
  const events = await run(engine, "agy/gemini-4-neon");
  assert.deepEqual(
    calls.map((call) => call.backend),
    ["agy/gemini-4-neon"],
  );
  assert.ok(events.some((event) => event.type === "text" && event.text === "from neon"));
});

test("picking a model the provider dropped is turned down with the reason", async () => {
  const { engine } = await engineWithList([hydrogen]);
  const events = await run(engine, "agy-gemini-3.8-flash");
  const error = events.find((event) => event.type === "error");
  assert.ok(error);
  assert.ok(!(error instanceof RequestError));
  assert.match(JSON.stringify(error), /no longer lists/);
});

test("a backend fixed at one effort matches the listed model with an {effort} slot", () => {
  const fixed = makeBackend({
    id: "agy-gpt-oss-120b",
    label: "Antigravity · GPT-OSS 120B",
    account: "agy",
    adapter: "agy",
    model: "gpt-oss-120b-medium",
  });
  const listed: ListedModel = {
    id: "gpt-oss-120b-{effort}",
    label: "GPT-OSS 120B",
    efforts: ["low", "medium", "high"],
    chat: true,
  };
  const { backends, unlisted } = applyModelLists([fixed], accounts("agy"), () => [listed], canList);
  assert.equal(unlisted.size, 0);
  assert.deepEqual(
    backends.map((backend) => backend.id),
    ["agy-gpt-oss-120b"],
  );
});

test("a listed model takes its list price once prices load, even after the list", async () => {
  const api = makeBackend({
    id: "openai-gpt-6",
    account: "api",
    adapter: "openai",
    baseUrl: "https://api.example.com/v1",
    model: "gpt-6",
  });
  let loaded = false;
  const prices = {
    refresh: async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      loaded = true;
    },
    get: (model: string) => (loaded && model === "gpt-7" ? { input: 1, output: 2 } : null),
  } as unknown as PriceList;
  const ledger = new UsageLedger(":memory:");
  const { adapters } = scriptedAdapters({
    "api/gpt-7": async function* () {
      yield { type: "text", text: "hi" };
      yield { type: "usage", inputTokens: 1_000_000, outputTokens: 1_000_000 };
    },
  });
  const engine = new Engine({
    config: makeConfig([api], [makeAccount("api", { kind: "api" })]),
    ledger,
    adapters,
    prices,
    modelLists: new ModelLists({
      openai: async () => [{ id: "gpt-7", label: "GPT-7", efforts: [], chat: true }],
    }),
    env: {},
    hasCommand: () => true,
  });
  // No refresh first: the run's own refresh reads the list before the prices arrive.
  await run(engine, "api/gpt-7");
  assert.equal(ledger.recent(1)[0]?.usd, 3);
});

test("a model you pick from a provider's list isn't sent attachments", async () => {
  const { engine, calls } = await engineWithList([hydrogen, neon]);
  const events: RunEvent[] = [];
  const request = {
    messages: [{ role: "user" as const, content: "What is this?" }],
    attachments: [{ name: "a.png", mime: "image/png", data: "AA==" }],
    hints: { backend: "agy/gemini-4-neon" },
  };
  for await (const event of engine.run(request, new AbortController().signal)) events.push(event);
  assert.equal(calls.length, 0);
  assert.match(JSON.stringify(events), /Not known to read attachments/);
});

test("a local server that doesn't list a model says it doesn't have it", () => {
  const local = makeBackend({
    id: "ollama-qwen",
    account: "ollama",
    model: "qwen3",
    label: "Ollama · Qwen 3",
    baseUrl: "http://localhost:11434/v1",
  });
  const { unlisted } = applyModelLists(
    [local],
    new Map([["ollama", makeAccount("ollama")]]),
    () => [{ id: "llama4", label: "Llama 4", efforts: [], chat: true }],
    () => true,
  );
  assert.equal(unlisted.get("ollama-qwen"), "Ollama doesn't have qwen3");
});
