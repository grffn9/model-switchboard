import assert from "node:assert/strict";
import { test } from "node:test";
import { addToReply, emptyReply } from "../public/reply.js";
import { SessionStore } from "../src/sessions.ts";
import { Engine } from "../src/engine.ts";
import type { RunEvent } from "../src/types.ts";
import { UsageLedger } from "../src/usage.ts";
import { makeBackend, makeConfig, scriptedAdapters } from "./helpers.ts";

const text = (value: string) => ({ type: "text", text: value });
const image = (data: string) => ({ type: "image", mime: "image/png", data });

function fold(events: { type: string }[]) {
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
