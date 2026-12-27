import assert from "node:assert/strict";
import { test } from "node:test";
import { rerunDefaults, rerunGroups, rerunState } from "../public/override.js";

const accounts = [
  { id: "max", label: "Claude" },
  { id: "api", label: "Claude API" },
];
const backends = [
  { id: "opus", label: "Opus", account: "max", efforts: ["low", "medium", "high"] },
  { id: "haiku", label: "Haiku", account: "max", efforts: [] },
  { id: "sonnet-api", label: "Sonnet API", account: "api", efforts: ["low", "high"] },
  { id: "paused", label: "Paused", account: "api", efforts: [] },
];

function decision(backend: string, effort: string | null, candidates: string[]) {
  return {
    backend,
    effort,
    candidates: candidates.map((id) => {
      const match = backends.find((entry) => entry.id === id);
      return { id, label: match?.label ?? id, account: match?.account ?? "max" };
    }),
  };
}

test("only the models that could take the prompt are offered, grouped by account in config order", () => {
  const groups = rerunGroups(
    decision("sonnet-api", "high", ["sonnet-api", "haiku", "opus"]),
    backends,
    accounts,
  );
  assert.deepEqual(
    groups.map((group) => [group.label, group.options.map((option) => option.id)]),
    [
      ["Claude", ["opus", "haiku"]],
      ["Claude API", ["sonnet-api"]],
    ],
  );
  assert.deepEqual(groups[0]?.options[0]?.efforts, ["low", "medium", "high"]);
});

test("a model only the guessed task left out is offered too, and one out for another reason isn't", () => {
  const routed = {
    ...decision("sonnet-api", "high", ["sonnet-api"]),
    excluded: [{ id: "opus", offTask: true }, { id: "haiku" }, { id: "paused" }],
  };
  const groups = rerunGroups(routed, backends, accounts);
  assert.deepEqual(
    groups.map((group) => [group.label, group.options.map((option) => option.id)]),
    [
      ["Claude", ["opus"]],
      ["Claude API", ["sonnet-api"]],
    ],
  );
  assert.equal(rerunDefaults(routed, groups).backend, "sonnet-api");
});

test("before the backend list loads, the decision's own candidates are offered", () => {
  const groups = rerunGroups(decision("opus", null, ["opus", "sonnet-api"]), [], []);
  assert.deepEqual(
    groups.map((group) => [group.label, group.options.map((option) => option.id)]),
    [
      ["max", ["opus"]],
      ["api", ["sonnet-api"]],
    ],
  );
});

test("the form starts on the router's pick and effort, so you change only what you disagree with", () => {
  const groups = rerunGroups(decision("opus", "medium", ["opus", "haiku"]), backends, accounts);
  assert.deepEqual(rerunDefaults(decision("opus", "medium", ["opus", "haiku"]), groups), {
    backend: "opus",
    effort: "medium",
  });
  // A pick no longer on offer falls back to the first model, at Auto effort.
  assert.deepEqual(rerunDefaults(decision("gone", "high", ["opus", "haiku"]), groups), {
    backend: "opus",
    effort: "auto",
  });
  // A model with no effort setting starts on Auto.
  assert.deepEqual(rerunDefaults(decision("haiku", null, ["opus", "haiku"]), groups), {
    backend: "haiku",
    effort: "auto",
  });
});

test("rerun is offered once a prompt has been routed, and not while it runs", () => {
  const routed = decision("opus", "high", ["opus"]);
  const turns = [
    { role: "user", content: "hi" },
    { role: "assistant", content: "hello" },
  ];
  assert.deepEqual(rerunState(null), { show: false, reason: null });
  assert.deepEqual(rerunState({ status: "idle", messages: [], decision: null }), {
    show: false,
    reason: null,
  });
  assert.deepEqual(rerunState({ status: "running", messages: turns, decision: routed }), {
    show: false,
    reason: null,
  });
  assert.deepEqual(rerunState({ status: "idle", messages: turns, decision: null }), {
    show: false,
    reason: null,
  });
  assert.deepEqual(rerunState({ status: "failed", messages: turns, decision: routed }), {
    show: true,
    reason: null,
  });
});

test("a prompt with attachments can be rerun while the server keeps them, and says why not after", () => {
  const session = {
    status: "idle",
    decision: decision("opus", "high", ["opus"]),
    messages: [
      { role: "user", content: "what is this?", attachments: ["shot.png"] },
      { role: "assistant", content: "A cat." },
    ],
  };
  assert.deepEqual(rerunState({ ...session, attachmentsKept: true }), { show: true, reason: null });
  const gone = rerunState(session);
  assert.equal(gone.show, true);
  assert.match(gone.reason ?? "", /had attachments/);
});

test("a held session says why its prompt cannot be rerun", () => {
  assert.deepEqual(
    rerunState({
      status: "idle",
      decision: decision("opus", "high", ["opus"]),
      messages: [{ role: "user", content: "build it" }],
      held: "The build is over.",
    }),
    { show: true, reason: "The build is over." },
  );
});
