import assert from "node:assert/strict";
import { test } from "node:test";
import { ModelLists, UsageLedger } from "model-backends";
import type { ListedModel } from "model-backends";
import { Engine, RequestError } from "../src/engine.ts";
import { applyModelLists, localModelLister, ProviderModelLists } from "../src/model-lists.ts";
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

test("an added model doesn't take on another model's long-context or cache prices", () => {
  const longContextPrice = { above: 1000, input: 16, output: 60 };
  const api = makeBackend({
    id: "o",
    account: "api",
    baseUrl: "https://x/v1",
    cachedInputPrice: 0.4,
    cacheWritePrice: 10,
    longContextPrice,
  });
  const { backends } = applyModelLists(
    [api],
    new Map([["api", makeAccount("api", { kind: "api" })]]),
    () => [{ id: "new", label: "New", efforts: [], chat: true }],
    canList,
    () => ({ input: 3, output: 15 }),
  );
  const added = backends.find((backend) => backend.id === "api/new");
  assert.ok(added);
  assert.equal(added.longContextPrice, undefined);
  assert.equal(added.cachedInputPrice, undefined);
  assert.equal(added.cacheWritePrice, undefined);
});

test("an added model doesn't take on another model's benchmark", () => {
  const { backends } = applyModelLists(
    [makeBackend({ id: "s", account: "sub", adapter: "agy", benchmarkModel: "other-model" })],
    new Map([["sub", makeAccount("sub")]]),
    () => [{ id: "new", label: "New", efforts: [], chat: true }],
    canList,
  );
  const added = backends.find((backend) => backend.id === "sub/new");
  assert.ok(added);
  assert.equal(added.benchmarkModel, undefined);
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

function ollamaBackend(model = "llama3.2"): RoutedBackend {
  return makeBackend({
    id: "ollama",
    label: `Ollama · ${model}`,
    account: "ollama",
    adapter: "openai",
    baseUrl: "http://localhost:11434/v1",
    model,
  });
}

const ollamaModel = (id: string): ListedModel => ({ id, label: id, efforts: [], chat: true });

test("a model configured without a tag matches Ollama's listed :latest", () => {
  const { backends, unlisted } = applyModelLists(
    [ollamaBackend("llama3.2")],
    accounts("ollama"),
    () => [ollamaModel("llama3.2:latest"), ollamaModel("qwen3:latest"), ollamaModel("qwen3:8b")],
    canList,
  );
  assert.equal(unlisted.size, 0);
  assert.deepEqual(
    backends.map((backend) => [backend.id, backend.model]),
    [
      ["ollama", "llama3.2"],
      ["ollama/qwen3", "qwen3:latest"],
      ["ollama/qwen3:8b", "qwen3:8b"],
    ],
  );
});

test("a model configured with :latest matches a list that leaves the tag out", () => {
  const { backends, unlisted } = applyModelLists(
    [ollamaBackend("llama3.2:latest")],
    accounts("ollama"),
    () => [ollamaModel("llama3.2")],
    canList,
  );
  assert.equal(unlisted.size, 0);
  assert.equal(backends.length, 1);
});

/** Applies a Claude API list of `listed` ids to a config that runs `configured`. */
function claudeLists(configured: string[], listed: string[]) {
  const { backends, unlisted } = applyModelLists(
    configured.map((model) =>
      makeBackend({
        id: `config:${model}`,
        label: `Claude API · ${model}`,
        account: "claude-api",
        adapter: "anthropic",
        model,
      }),
    ),
    accounts("claude-api"),
    () => listed.map((id) => ({ id, label: id, efforts: [], chat: true })),
    () => true,
  );
  return {
    added: backends.filter((backend) => backend.fromProvider).map((backend) => backend.model),
    unlisted: [...unlisted.keys()],
  };
}

test("a dated id and its undated name are one model, whichever the list or config has", () => {
  const name = "claude-haiku-4-5";
  const dated = "claude-haiku-4-5-20251001";
  const neither = { added: [], unlisted: [] };
  assert.deepEqual(claudeLists([name], [dated]), neither);
  assert.deepEqual(claudeLists([dated], [name]), neither);
  for (const both of [
    [name, dated],
    [dated, name],
  ]) {
    assert.deepEqual(claudeLists([name], both), neither);
    assert.deepEqual(claudeLists([dated], both), neither);
    // Listed under both names and not in the config, it's still added once.
    assert.deepEqual(claudeLists(["claude-opus-5-6"], ["claude-opus-5-6", ...both]), {
      added: [both[0]],
      unlisted: [],
    });
  }
});

test("an undated name stands for the newest date listed, and an older date is its own model", () => {
  const older = "claude-sonnet-9-20270101";
  const newer = "claude-sonnet-9-20270601";
  for (const list of [
    [older, newer],
    [newer, older],
    ["claude-sonnet-9", newer, older],
  ]) {
    assert.deepEqual(claudeLists(["claude-sonnet-9"], list), { added: [older], unlisted: [] });
  }
  assert.deepEqual(claudeLists([older], [newer]), {
    added: [newer],
    unlisted: [`config:${older}`],
  });
  assert.deepEqual(claudeLists([older], ["claude-sonnet-9", newer]), {
    added: ["claude-sonnet-9"],
    unlisted: [`config:${older}`],
  });
});

test("only a whole date at the end of an id is left out when matching", () => {
  for (const other of [
    "claude-haiku-4-20251001",
    "claude-haiku-4-5-fast-20251001",
    "claude-haiku-4-5-20259999",
    "claude-haiku-4-5-2025",
    "claude-haiku-4-5-20251001-fast",
  ]) {
    assert.deepEqual(claudeLists(["claude-haiku-4-5"], [other]), {
      added: [other],
      unlisted: ["config:claude-haiku-4-5"],
    });
  }
});

test("a dated id the config runs undated on another account isn't added", () => {
  const claude = (account: string, model: string) =>
    makeBackend({ id: `${account}:${model}`, account, adapter: "anthropic", model });
  const { backends } = applyModelLists(
    [claude("one", "claude-opus-5-6"), claude("two", "claude-haiku-4-5")],
    accounts("one", "two"),
    (account) =>
      account === "one"
        ? ["claude-opus-5-6", "claude-haiku-4-5-20251001"].map((id) => ({
            id,
            label: id,
            efforts: [],
            chat: true,
          }))
        : null,
    () => true,
  );
  assert.equal(backends.length, 2);
});

/** A local server's /models, answering with whatever `ids` holds when asked. */
function fakeServer(ids: string[]) {
  const requests: { url: string; authorization: string | undefined }[] = [];
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    requests.push({ url: String(url), authorization: headers.authorization });
    const data = ids.map((id) => ({ id, object: "model", owned_by: "library" }));
    return new Response(JSON.stringify({ object: "list", data }), { status: 200 });
  }) as typeof fetch;
  return { fetchFn, requests };
}

test("a local server's models are listed without a key, and with one when it's set", async () => {
  const { fetchFn, requests } = fakeServer(["llama3.2:latest", "nomic-embed-text:latest"]);
  const signal = new AbortController().signal;
  const models = await localModelLister({ fetch: fetchFn, env: {} })(ollamaBackend(), signal);
  assert.deepEqual(models, [
    { id: "llama3.2:latest", label: "llama3.2", efforts: [], chat: true },
    { id: "nomic-embed-text:latest", label: "nomic-embed-text", efforts: [], chat: false },
  ]);
  assert.deepEqual(requests, [
    { url: "http://localhost:11434/v1/models", authorization: undefined },
  ]);

  const keyed = { ...ollamaBackend(), apiKeyEnv: "LMSTUDIO_KEY" };
  await localModelLister({ fetch: fetchFn, env: { LMSTUDIO_KEY: " secret " } })(keyed, signal);
  assert.equal(requests[1]?.authorization, "Bearer secret");
});

test("a local server that turns down the list says so by its address", async () => {
  const fetchFn = (async () => new Response("nope", { status: 500 })) as typeof fetch;
  await assert.rejects(
    localModelLister({ fetch: fetchFn, env: {} })(ollamaBackend(), new AbortController().signal),
    /localhost:11434 returned HTTP 500/,
  );
});

test("models pulled into or removed from a local server show up without a restart", async () => {
  const ids = ["llama3.2:latest", "qwen3:latest"];
  const { fetchFn } = fakeServer(ids);
  let now = 0;
  const local = new ModelLists(
    { openai: localModelLister({ fetch: fetchFn, env: {} }) },
    { ttlMs: 15_000, now: () => now },
  );
  // The hosted list would need a key; a local server must never be asked through it.
  const remote = new ModelLists({
    openai: async () => {
      throw new Error("OPENAI_API_KEY is not set");
    },
  });
  const ollama = makeAccount("ollama", { kind: "free" });
  const { adapters } = scriptedAdapters({ ollama: replies("from llama") });
  const engine = new Engine({
    config: makeConfig([ollamaBackend()], [ollama]),
    ledger: new UsageLedger(":memory:"),
    adapters,
    modelLists: new ProviderModelLists(remote, local),
    env: {},
    hasCommand: () => true,
  });
  const ollamaIds = () =>
    engine
      .status()
      .backends.filter((backend) => backend.available)
      .map((backend) => backend.id);

  await engine.refreshUsage();
  assert.deepEqual(ollamaIds(), ["ollama", "ollama/qwen3"]);

  ids.splice(1, 1, "mistral:latest");
  now += 16_000;
  await engine.refreshUsage();
  assert.deepEqual(ollamaIds(), ["ollama", "ollama/mistral"]);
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
