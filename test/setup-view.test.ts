import assert from "node:assert/strict";
import { test } from "node:test";
import {
  baseName,
  commandLine,
  groupProviders,
  keyNote,
  linkSummary,
  isPickable,
  modelOptionsKey,
  providerState,
  serverState,
  unlinkedReason,
} from "../public/setup.js";

function provider(account: string, kind: string, ready: number, models: number, reason = "") {
  return { account, label: account, kind, ready, models, linked: ready > 0, reason };
}

test("providers are grouped as subscriptions, API keys and free tiers, empty groups left out", () => {
  const groups = groupProviders([
    provider("openai", "api", 0, 3),
    provider("copilot", "subscription", 2, 2),
    provider("groq", "api", 1, 2),
  ]);
  assert.deepEqual(
    groups.map((group) => [group.title, group.list.map((entry) => entry.account)]),
    [
      ["Subscriptions", ["copilot"]],
      ["API keys", ["openai", "groq"]],
    ],
  );
});

test("each provider says whether it is linked and how many of its models are ready", () => {
  assert.deepEqual(providerState(provider("a", "api", 3, 3)), {
    tone: "good",
    text: "Linked: 3 models ready",
  });
  assert.deepEqual(providerState(provider("a", "api", 1, 3)), {
    tone: "good",
    text: "Linked: 1 of 3 models ready",
  });
  assert.deepEqual(providerState(provider("a", "api", 0, 1, "Set OPENAI_API_KEY")), {
    tone: "off",
    text: "Not linked",
  });
});

test("the summary counts linked accounts and ready models, or says none are linked yet", () => {
  assert.equal(
    linkSummary([
      provider("a", "api", 3, 3),
      provider("b", "api", 0, 2),
      provider("c", "api", 1, 1),
    ]),
    "2 of 3 accounts linked, 4 models ready",
  );
  assert.equal(linkSummary([provider("a", "api", 1, 1)]), "1 of 1 account linked, 1 model ready");
  assert.equal(
    linkSummary([provider("a", "api", 0, 1)]),
    "No accounts linked yet. Prompts have nowhere to go until you link one.",
  );
});

test("a key says where it is kept, never its value", () => {
  assert.equal(keyNote({ set: true, source: "file" }, ".env"), "Saved in .env");
  assert.equal(
    keyNote({ set: true, source: "environment" }, ".env"),
    "Set in the environment the app started in",
  );
  assert.equal(keyNote({ set: false, source: null }, ".env"), "Not set");
});

test("a key the shell also sets says which value is used, and what a restart brings back", () => {
  assert.equal(
    keyNote({ set: true, source: "environment" }, ".env", "now"),
    "Set in the environment the app started in, which is used instead of the value saved in .env",
  );
  assert.equal(
    keyNote({ set: false, source: null }, ".env", "now"),
    "Set to nothing in the environment the app started in, which is used instead of the value saved in .env",
  );
  assert.equal(
    keyNote({ set: true, source: "file" }, ".env", "restart"),
    "Saved in .env, but the environment the app started in also sets it, and that value returns after a restart",
  );
  assert.equal(
    keyNote({ set: false, source: null }, ".env", "restart"),
    "Not set, but the environment the app started in also sets it, and that value returns after a restart",
  );
});

test("an MCP server shows the command it runs and whether it is connected", () => {
  assert.equal(
    commandLine({ command: "node", args: ["C:\\My Servers\\notes.js", "--fast"] }),
    'node "C:\\My Servers\\notes.js" --fast',
  );
  assert.deepEqual(
    serverState({ connected: true, connecting: false, promptCount: 19, error: null }),
    {
      tone: "good",
      text: "Connected, 19 prompts",
    },
  );
  assert.deepEqual(
    serverState({ connected: true, connecting: false, promptCount: 1, error: null }),
    {
      tone: "good",
      text: "Connected, 1 prompt",
    },
  );
  assert.deepEqual(
    serverState({ connected: false, connecting: false, promptCount: 0, error: "spawn ENOENT" }),
    {
      tone: "critical",
      text: "Offline: spawn ENOENT",
    },
  );
  assert.deepEqual(
    serverState({ connected: false, connecting: true, promptCount: 0, error: null }),
    { tone: "running", text: "Connecting…" },
  );
});

test("the Model menu is rebuilt only when the set of pickable models changes", () => {
  const backends = [
    { id: "a", available: true, tasks: ["chat"] },
    { id: "b", available: false, tasks: ["chat"] },
    { id: "router", available: true, tasks: [] },
  ];
  assert.equal(modelOptionsKey(backends), "a");
  assert.equal(
    modelOptionsKey([...backends, { id: "c", available: true, tasks: ["code"] }]),
    "a,c",
  );
});

test("a model only its provider lists can be picked, though it has no tasks", () => {
  const listed = { id: "agy/gemini-4-neon", available: true, tasks: [], fromProvider: true };
  assert.equal(isPickable(listed), true);
  assert.equal(isPickable({ ...listed, available: false }), false);
  assert.equal(isPickable({ id: "router", available: true, tasks: [] }), false);
  assert.equal(modelOptionsKey([listed]), "agy/gemini-4-neon");
});

test("a file is named by its last path segment on any OS", () => {
  assert.equal(baseName("C:\\dev\\model-switchboard\\.env"), ".env");
  assert.equal(baseName("/home/me/model-switchboard/.env"), ".env");
});

test("a provider says why it isn't linked unless its own fields already do", () => {
  const down = "Ollama isn't running on port 11434";
  const fields = { linked: false, reason: down, keys: [], folders: [], cli: null };
  assert.equal(unlinkedReason(fields), down);
  assert.equal(unlinkedReason({ ...fields, linked: true }), null);
  assert.equal(unlinkedReason({ ...fields, reason: null }), null);
  // A key still to paste, a sign-in folder or a CLI's steps explain themselves.
  assert.equal(unlinkedReason({ ...fields, keys: [{ set: false }] }), null);
  assert.equal(unlinkedReason({ ...fields, folders: [{}] }), null);
  assert.equal(unlinkedReason({ ...fields, cli: {} }), null);
  // A saved key doesn't say why a local server with one is still not linked.
  assert.equal(unlinkedReason({ ...fields, keys: [{ set: true }] }), down);
});
