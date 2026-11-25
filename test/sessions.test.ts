import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { Engine, RequestError } from "../src/engine.ts";
import { SessionError, SessionStore } from "../src/sessions.ts";
import { BackendError } from "../src/types.ts";
import type { RunEvent } from "../src/types.ts";
import { UsageLedger } from "../src/usage.ts";
import { fails, makeBackend, makeConfig, replies, scriptedAdapters } from "./helpers.ts";
import type { Script } from "./helpers.ts";

const temp: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  temp.push(dir);
  return dir;
}
after(() => {
  for (const dir of temp) rmSync(dir, { recursive: true, force: true });
});

function setup(scripts: Record<string, Script>, dir: string | null = null) {
  const backends = [
    makeBackend({ id: "api", adapter: "openai", skills: { code: 10, chat: 10 } }),
    makeBackend({ id: "cli", adapter: "claude-cli", skills: { code: 6, chat: 6 } }),
  ];
  const { adapters, calls } = scriptedAdapters(scripts);
  const engine = new Engine({
    config: makeConfig(backends),
    ledger: new UsageLedger(":memory:"),
    adapters,
    env: {},
  });
  return { engine, calls, store: new SessionStore(engine, dir) };
}

/** A script that writes, then waits until it is released or stopped. */
function gated(): { script: Script; release: () => void } {
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const script: Script = async function* (input) {
    yield { type: "text", text: "first " };
    await Promise.race([
      gate,
      new Promise((resolve) => input.signal.addEventListener("abort", resolve)),
    ]);
    if (input.signal.aborted) throw new BackendError("cancelled", "Request cancelled");
    yield { type: "text", text: "second" };
  };
  return { script, release: () => release() };
}

async function collect(events: AsyncIterable<RunEvent>): Promise<RunEvent[]> {
  const list: RunEvent[] = [];
  for await (const event of events) list.push(event);
  return list;
}

test("a session runs a prompt, keeps both turns and is unread until seen", async () => {
  const { store } = setup({ api: replies("Hi!") });
  const session = store.create(null);
  store.send(session.id, { text: "Hello there\nmore detail" });
  assert.equal(store.get(session.id).status, "running");
  await store.idle();

  const done = store.get(session.id);
  assert.equal(done.status, "idle");
  assert.equal(done.title, "Hello there");
  assert.equal(done.folder, null);
  assert.deepEqual(
    done.messages.map((message) => [message.role, message.content]),
    [
      ["user", "Hello there\nmore detail"],
      ["assistant", "Hi!"],
    ],
  );
  assert.equal(done.messages[1]?.label, "api");
  assert.equal(done.decision?.backend, "api");
  assert.equal(done.unread, true);
  store.markSeen(session.id);
  assert.equal(store.get(session.id).unread, false);
});

test("a long first prompt is shortened for the title", async () => {
  const { store } = setup({ api: replies("ok") });
  const session = store.create(null);
  store.send(session.id, { text: `  ${"word ".repeat(30)}` });
  await store.idle();
  const { title } = store.get(session.id);
  assert.ok(title.length <= 60, title);
  assert.match(title, /^word word .*…$/);
});

test("a session with a folder runs in agent mode in that folder", async () => {
  const folder = tempDir("switchboard-repo-");
  const { store, calls } = setup({ cli: replies("Changed two files") });
  const session = store.create(folder);
  store.send(session.id, { text: "Add a login form" });
  await store.idle();
  assert.equal(calls[0]?.backend, "cli");
  assert.equal(calls[0]?.input.folder, folder);
  assert.equal(store.get(session.id).folder, folder);
  assert.deepEqual(store.recentFolders(), [folder]);
});

test("an agent's steps replay to a page that opens mid-run, and are saved with the reply", async () => {
  const folder = tempDir("switchboard-repo-");
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const { store } = setup({
    cli: async function* () {
      yield { type: "step", tool: "Read", summary: "Read README.md" };
      yield { type: "step", tool: "Edit", summary: "Edited src/login.ts" };
      await gate;
      yield { type: "text", text: "Added the form." };
    },
  });
  const session = store.create(folder);
  store.send(session.id, { text: "Add a login form" });
  await new Promise((resolve) => setTimeout(resolve, 20));

  const late = store.follow(session.id, 0);
  const seen: RunEvent[] = [];
  for await (const event of late) {
    seen.push(event);
    if (seen.filter((item) => item.type === "step").length === 2) break;
  }
  assert.deepEqual(
    seen.map((event) => event.type),
    ["decision", "attempt", "step", "step"],
  );
  release();
  await store.idle();

  const reply = store.get(session.id).messages[1];
  assert.equal(reply?.content, "Added the form.");
  assert.deepEqual(reply?.steps, [
    { tool: "Read", summary: "Read README.md" },
    { tool: "Edit", summary: "Edited src/login.ts" },
  ]);
});

test("a folder that is not an existing absolute path is refused", () => {
  const { store } = setup({});
  assert.throws(() => store.create("relative/path"), RequestError);
  assert.throws(() => store.create(path.join(tempDir("switchboard-"), "gone")), RequestError);
});

test("a failed turn is shown but not sent back to the model", async () => {
  let attempt = 0;
  const { store, calls } = setup({
    api: (input) => {
      attempt += 1;
      return attempt === 1
        ? fails(new BackendError("refused", "No."))(input)
        : replies("ok")(input);
    },
  });
  const session = store.create(null);
  store.send(session.id, { text: "first" });
  await store.idle();
  const failed = store.get(session.id);
  assert.equal(failed.status, "failed");
  assert.equal(failed.messages[1]?.error, "No.");
  assert.ok(failed.messages.every((message) => message.failed));

  store.send(session.id, { text: "second" });
  await store.idle();
  assert.deepEqual(calls[1]?.input.messages, [{ role: "user", content: "second" }]);
  assert.equal(store.get(session.id).status, "idle");
});

test("a run keeps going with no one following, and can be followed from any point", async () => {
  const { script, release } = gated();
  const { store } = setup({ api: script });
  const session = store.create(null);
  store.send(session.id, { text: "go" });
  assert.throws(
    () => store.send(session.id, { text: "again" }),
    (error: SessionError) => error.status === 409,
  );

  const all = collect(store.follow(session.id, 0));
  await new Promise((resolve) => setTimeout(resolve, 20));
  const late = collect(store.follow(session.id, 2));
  release();
  await store.idle();

  const types = (await all).map((event) => event.type);
  assert.deepEqual(types, ["decision", "attempt", "text", "text", "done"]);
  assert.deepEqual(
    (await late).map((event) => event.type),
    ["text", "text", "done"],
  );
  assert.deepEqual(await collect(store.follow(session.id, 0)), []);
  assert.equal(store.get(session.id).messages[1]?.content, "first second");
});

test("stop ends a running session", async () => {
  const { script } = gated();
  const { store } = setup({ api: script });
  const session = store.create(null);
  store.send(session.id, { text: "go" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  store.stop(session.id);
  await store.idle();
  const stopped = store.get(session.id);
  assert.equal(stopped.status, "failed");
  assert.equal(stopped.messages.at(-1)?.error, "Stopped.");
});

test("sessions are saved, and a run cut off by a restart is marked stopped", async () => {
  const dir = tempDir("switchboard-sessions-");
  const first = setup({ api: replies("saved") }, dir);
  const session = first.store.create(null);
  first.store.send(session.id, { text: "keep me" });
  await first.store.idle();

  const interrupted = { ...first.store.get(session.id), id: "cut-off", status: "running" };
  interrupted.messages = [{ role: "user", content: "long job" }];
  writeFileSync(path.join(dir, "cut-off.json"), JSON.stringify(interrupted));
  writeFileSync(path.join(dir, "broken.json"), "{not json");

  const { store } = setup({}, dir);
  assert.deepEqual(store.get(session.id).messages, first.store.get(session.id).messages);
  const cut = store.get("cut-off");
  assert.equal(cut.status, "failed");
  assert.match(cut.messages.at(-1)?.error ?? "", /restart/);
  assert.ok(cut.messages.every((message) => message.failed));
});

test("sessions list newest first, and removing one deletes its file", async () => {
  const dir = tempDir("switchboard-sessions-");
  let clock = 1000;
  const { engine } = setup({ api: replies("ok") });
  const store = new SessionStore(engine, dir, () => (clock += 1000));
  const older = store.create(null);
  const newer = store.create(null);
  assert.deepEqual(
    store.list().map((session) => session.id),
    [newer.id, older.id],
  );
  store.send(older.id, { text: "bump" });
  await store.idle();
  assert.equal(store.list()[0]?.id, older.id);
  assert.equal("messages" in (store.list()[0] ?? {}), false);

  store.remove(older.id);
  assert.equal(existsSync(path.join(dir, `${older.id}.json`)), false);
  assert.deepEqual(readdirSync(dir), [`${newer.id}.json`]);
  assert.throws(
    () => store.get(older.id),
    (error: SessionError) => error.status === 404,
  );
});
