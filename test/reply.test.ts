import assert from "node:assert/strict";
import { test } from "node:test";
import { addToReply, callEffortText, emptyReply, replyMeta } from "../public/reply.js";
import { SessionStore } from "../src/sessions.ts";
import { Engine } from "../src/engine.ts";
import type { RunEvent } from "../src/types.ts";
import { UsageLedger } from "model-backends";
import { makeBackend, makeConfig, scriptedAdapters } from "./helpers.ts";

const text = (value: string) => ({ type: "text", text: value });
const image = (data: string) => ({ type: "image", mime: "image/png", data });

function fold(events: { type: string; restart?: boolean }[]) {
  return events.reduce(addToReply, emptyReply());
}

test("an image streamed before more text is kept as the text keeps coming", () => {
  const reply = fold([text("Here is "), image("AAAA"), text("the chart."), text(" Done.")]);
  assert.equal(reply.text, "Here is the chart. Done.");
  assert.deepEqual(reply.images, [{ mime: "image/png", data: "AAAA" }]);
});

test("images keep the order they arrived in", () => {
  const reply = fold([image("one"), text("a"), image("two"), image("three")]);
  assert.deepEqual(
    reply.images.map((item) => item.data),
    ["one", "two", "three"],
  );
});

test("events that are not reply content leave it as it was", () => {
  const before = fold([text("Hi"), image("AAAA")]);
  const after = fold([
    text("Hi"),
    { type: "step" },
    image("AAAA"),
    { type: "attempt" },
    { type: "done" },
  ]);
  assert.deepEqual(after, before);
});

test("the live reply holds the same text and images the reopened session draws", async () => {
  const backend = makeBackend({ id: "api", adapter: "openai", skills: { code: 10, chat: 10 } });
  const { adapters } = scriptedAdapters({
    api: async function* () {
      yield { type: "text", text: "Before " };
      yield { type: "image", mime: "image/png", data: "AAAA" };
      yield { type: "text", text: "after." };
      yield { type: "image", mime: "image/webp", data: "BBBB" };
    },
  });
  const engine = new Engine({
    config: makeConfig([backend]),
    ledger: new UsageLedger(":memory:"),
    adapters,
    env: {},
  });
  const store = new SessionStore(engine, null);
  const session = store.create(null);
  store.send(session.id, { text: "Draw it" });
  const events: RunEvent[] = [];
  for await (const event of store.follow(session.id, 0)) events.push(event);
  await store.idle();

  const stored = store.get(session.id).messages[1];
  assert.ok(stored);
  const live = fold(events);
  assert.deepEqual(live, { text: stored.content, images: stored.images ?? [] });
  assert.equal(live.images.length, 2);
});

test("a reply cut off by a limit is cleared, so only the next model's answer shows", () => {
  const reply = fold([
    text("half an ans"),
    image("AAAA"),
    { type: "fallback", restart: true },
    text("whole answer"),
  ]);
  assert.equal(reply.text, "whole answer");
  assert.deepEqual(reply.images, []);
});

test("a fallback before any reply leaves the reply as it was", () => {
  const reply = fold([{ type: "fallback" }, text("answer")]);
  assert.equal(reply.text, "answer");
});

test("a reply's line names its model and effort, and why it ran at that effort when it was told", () => {
  assert.equal(
    replyMeta("Opus", "medium", "goal sized small"),
    "Opus · Medium effort (goal sized small)",
  );
  assert.equal(replyMeta("Opus", "xhigh"), "Opus · Extra high effort");
  // With no effort setting there's no level to explain.
  assert.equal(replyMeta("Opus", null, "goal sized small"), "Opus");
  assert.equal(replyMeta("", "high"), "");
});

test("a recent call's effort reads as its level, or says plainly why there is none", () => {
  assert.deepEqual(callEffortText({ effort: "xhigh", effortKnown: true }), {
    text: "Extra high",
    title: "",
  });
  assert.equal(callEffortText({ effort: "default", effortKnown: true }).text, "Default");
  assert.equal(callEffortText({ effort: null, effortKnown: true }).text, "No setting");
  assert.deepEqual(callEffortText({ effort: null, effortKnown: false }), {
    text: "Unknown",
    title: "Not recorded: made before efforts were kept",
  });
});
