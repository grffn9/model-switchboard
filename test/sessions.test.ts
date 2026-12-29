import assert from "node:assert/strict";
import { spawn as nodeSpawn } from "node:child_process";
import { getEventListeners } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { inspect } from "node:util";
import { rerunState } from "../public/override.js";
import { Engine, RequestError } from "../src/engine.ts";
import { SessionError, SessionStore } from "../src/sessions.ts";
import { unattendedSettings } from "../src/trim-checks.ts";
import { BackendError } from "../src/types.ts";
import type { RoutedAdapter, RunEvent } from "../src/types.ts";
import { createCliAdapter, UsageLedger } from "model-backends";
import type { SpawnFn } from "model-backends";
import {
  fails,
  makeAccount,
  makeBackend,
  makeConfig,
  replies,
  scriptedAdapters,
} from "./helpers.ts";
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

/** Makes every save of the session fail, on any OS, until the function returned is called. */
function blockSaves(dir: string, id: string): () => void {
  // A folder where the new file is written before it replaces the old one.
  const temporary = path.join(dir, `${id}.json.tmp`);
  mkdirSync(temporary);
  return () => rmSync(temporary, { recursive: true });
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

/** A session whose model writes one piece of text for each call of `write`, until `end`. */
async function writing() {
  let next = Promise.withResolvers<string | null>();
  const { store } = setup({
    api: async function* () {
      for (;;) {
        const text = await next.promise;
        if (text === null) return;
        next = Promise.withResolvers<string | null>();
        yield { type: "text", text };
      }
    },
  });
  const { id } = store.create(null);
  store.send(id, { text: "go" });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  await settle();
  const write = (text: string) => next.resolve(text);
  const end = async () => {
    next.resolve(null);
    await store.idle();
  };
  return { store, id, settle, write, end };
}

/** What the promise resolves to, or "waiting" if it hasn't by the end of this turn. */
function soon<T>(promise: Promise<T>): Promise<T | "waiting"> {
  return Promise.race([
    promise,
    new Promise<"waiting">((resolve) => setImmediate(() => resolve("waiting"))),
  ]);
}

const abortListeners = (signal: AbortSignal) => getEventListeners(signal, "abort").length;

test("a page following a run keeps one abort listener, gone once the run ends", async () => {
  const { store, id, settle, write, end } = await writing();
  const { signal } = new AbortController();
  const seen = collect(store.follow(id, 0, signal));
  const counts = new Set<number>();
  for (let i = 0; i < 50; i++) {
    await settle();
    counts.add(abortListeners(signal));
    write(`${i} `);
  }
  await settle();
  await end();
  const texts = (await seen).flatMap((event) => (event.type === "text" ? [event.text] : []));
  assert.deepEqual(
    texts,
    Array.from({ length: 50 }, (_, i) => `${i} `),
  );
  assert.deepEqual([...counts], [1]);
  assert.equal(abortListeners(signal), 0);
});

test("closing the page ends its wait at once and removes the listener", async () => {
  const { store, id, end } = await writing();
  const page = new AbortController();
  const seen = collect(store.follow(id, 0, page.signal));
  assert.equal(await soon(seen), "waiting");
  assert.equal(abortListeners(page.signal), 1);
  page.abort();
  assert.notEqual(await soon(seen), "waiting");
  assert.equal(abortListeners(page.signal), 0);
  assert.equal(store.get(id).status, "running");
  await end();
});

test("a page that closes while it handles an event gets no more, and doesn't wait", async () => {
  const { store, id, end } = await writing();
  const page = new AbortController();
  const events = store.follow(id, 0, page.signal);
  assert.equal((await events.next()).done, false);
  page.abort();
  assert.deepEqual(await soon(events.next()), { done: true, value: undefined });
  assert.equal(abortListeners(page.signal), 0);
  await end();
});

test("a page already closed when it starts to follow gets nothing", async () => {
  const { store, id, end } = await writing();
  const signal = AbortSignal.abort();
  assert.deepEqual(await collect(store.follow(id, 0, signal)), []);
  assert.equal(abortListeners(signal), 0);
  await end();
});

test("a follower that leaves early removes its abort listener", async () => {
  const { store, id, end } = await writing();
  const { signal } = new AbortController();
  for await (const event of store.follow(id, 0, signal)) {
    assert.equal(event.type, "decision");
    assert.equal(abortListeners(signal), 1);
    break;
  }
  assert.equal(abortListeners(signal), 0);
  await end();
});

test("an event that arrives just before a follower waits isn't missed", async () => {
  const { store, id, settle, write, end } = await writing();
  const events = store.follow(id, 0, new AbortController().signal);
  await events.next();
  await events.next();
  // The follower has read every event so far, and isn't waiting yet when the next one comes.
  write("soon");
  await settle();
  assert.deepEqual((await events.next()).value, { type: "text", text: "soon" });
  // Here it starts to wait in the same turn as the next one is written.
  const next = events.next();
  write("now");
  assert.deepEqual((await next).value, { type: "text", text: "now" });
  await events.return(undefined);
  await end();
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
  assert.equal(stopped.messages.at(-1)?.stopped, true);
});

test("a run that fails on its own isn't marked as stopped", async () => {
  const { store } = setup({ api: fails(new BackendError("bad_request", "No")) });
  const session = store.create(null);
  store.send(session.id, { text: "go" });
  await store.idle();
  const reply = store.get(session.id).messages.at(-1);
  assert.ok(reply?.error);
  assert.equal(reply.stopped, undefined);
});

test("a session can start with a title and a group, as an autopilot build does", async () => {
  const repo = tempDir("switchboard-repo-");
  const worktree = tempDir("switchboard-worktree-");
  const { store } = setup({ cli: replies("Done.") });
  const session = store.create(worktree, { title: "  #12   Add dark mode ", group: repo });
  assert.equal(session.title, "#12 Add dark mode");
  assert.equal(session.group, repo);
  store.send(session.id, { text: "Build it" });
  await store.idle();
  const [summary] = store.list();
  assert.equal(summary?.title, "#12 Add dark mode", "the first prompt doesn't retitle it");
  assert.equal(summary?.group, repo);
  // The folder picker offers the repo, since the worktree goes away.
  assert.deepEqual(store.recentFolders(), [repo]);
  assert.equal("group" in (store.list().find((entry) => entry.id !== session.id) ?? {}), false);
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

test("a session cut off by a restart that can't be saved is logged, and every session loads", (t) => {
  const dir = tempDir("switchboard-sessions-");
  const { store: first } = setup({}, dir);
  const session = first.create(null);
  const cutOff = ["cut-a", "cut-b", "cut-c"];
  for (const id of cutOff) {
    const messages = [{ role: "user", content: "long secret job" }];
    const saved = JSON.stringify({ ...first.get(session.id), id, status: "running", messages });
    writeFileSync(path.join(dir, `${id}.json`), saved);
  }
  const unblock = blockSaves(dir, "cut-b");

  const logged = t.mock.method(console, "error", () => {});
  const { store } = setup({}, dir);
  assert.deepEqual(
    store
      .list()
      .map(({ id }) => id)
      .sort(),
    [session.id, ...cutOff].sort(),
  );
  for (const id of cutOff) {
    const cut = store.get(id);
    assert.equal(cut.status, "failed");
    assert.equal(cut.unread, true);
    assert.equal(cut.messages.length, 2);
    assert.match(cut.messages.at(-1)?.error ?? "", /restart/);
    assert.ok(cut.messages.every((message) => message.failed));
  }
  // It names the one session that wasn't saved, and never what was said in it.
  assert.equal(logged.mock.callCount(), 1);
  const line = inspect(logged.mock.calls[0]?.arguments);
  assert.match(line, /Could not save session cut-b/);
  assert.doesNotMatch(line, /secret/);

  // Its next change saves it as it now stands.
  unblock();
  store.markSeen("cut-b");
  const reopened = setup({}, dir).store.get("cut-b");
  assert.equal(reopened.status, "failed");
  assert.equal(reopened.messages.length, 2);
  assert.equal(logged.mock.callCount(), 1);
});

test("a prompt that can't be saved still runs once, and is saved with the next change", async () => {
  const dir = tempDir("switchboard-sessions-");
  const { store, calls } = setup({ api: replies("Hi!") }, dir);
  const session = store.create(null);
  const unblock = blockSaves(dir, session.id);
  store.send(session.id, { text: "Hello" });
  assert.equal(store.get(session.id).status, "running");
  assert.throws(() => store.send(session.id, { text: "Hello" }), /already running/);
  await store.idle();
  assert.equal(store.get(session.id).status, "idle");
  assert.equal(store.get(session.id).messages.at(-1)?.content, "Hi!");

  unblock();
  store.send(session.id, { text: "And again" });
  await store.idle();
  assert.deepEqual(
    calls.map((call) => call.input.messages.map((message) => message.content)),
    [["Hello"], ["Hello", "Hi!", "And again"]],
  );
  const reopened = setup({}, dir).store.get(session.id);
  assert.equal(reopened.status, "idle");
  assert.deepEqual(
    reopened.messages.map((message) => message.content),
    ["Hello", "Hi!", "And again", "Hi!"],
  );
});

test("a run that can't be saved can still be stopped", async () => {
  const dir = tempDir("switchboard-sessions-");
  const { store } = setup({ api: gated().script }, dir);
  const session = store.create(null);
  blockSaves(dir, session.id);
  store.send(session.id, { text: "Hello" });
  store.stop(session.id);
  await store.idle();
  assert.equal(store.get(session.id).status, "failed");
  assert.equal(store.get(session.id).messages.at(-1)?.stopped, true);
});

test("a rerun that can't be saved still runs, and replaces the answer", async () => {
  const dir = tempDir("switchboard-sessions-");
  const { store, calls } = setup({ api: replies("First"), cli: replies("Second") }, dir);
  const session = store.create(null);
  store.send(session.id, { text: "Hello" });
  await store.idle();
  blockSaves(dir, session.id);
  store.rerun(session.id, { backend: "cli" });
  await store.idle();

  const { status, messages } = store.get(session.id);
  assert.equal(status, "idle");
  assert.deepEqual(
    messages.map((message) => [message.content, message.superseded === true]),
    [
      ["Hello", false],
      ["First", true],
      ["Second", false],
    ],
  );
  assert.deepEqual(
    calls[1]?.input.messages.map((message) => message.content),
    ["Hello"],
  );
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

test("several sessions can be removed at once, deleting each one's file", () => {
  const dir = tempDir("switchboard-sessions-");
  const { engine } = setup({ api: replies("ok") });
  const store = new SessionStore(engine, dir);
  const [a, b, c] = [store.create(null), store.create(null), store.create(null)];
  store.removeMany([a.id, c.id]);
  assert.deepEqual(
    store.list().map((session) => session.id),
    [b.id],
  );
  assert.deepEqual(readdirSync(dir), [`${b.id}.json`]);
});

test("removing several sessions deletes none if one is running or unknown", async () => {
  const { script, release } = gated();
  const dir = tempDir("switchboard-sessions-");
  const { engine } = setup({ api: script });
  const store = new SessionStore(engine, dir);
  const idle = store.create(null);
  const busy = store.create(null);
  store.send(busy.id, { text: "go" });
  assert.throws(
    () => store.removeMany([idle.id, busy.id]),
    (error: SessionError) => error.status === 409 && /Stop/.test(error.message),
  );
  assert.throws(
    () => store.removeMany([idle.id, "nope"]),
    (error: SessionError) => error.status === 404,
  );
  assert.equal(store.list().length, 2);
  assert.equal(readdirSync(dir).length, 2);
  release();
  await store.idle();
});

test("a renamed session keeps its new title across a restart, without moving in the list", async () => {
  const dir = tempDir("switchboard-sessions-");
  let clock = 1000;
  const { engine } = setup({ api: replies("ok") });
  const store = new SessionStore(engine, dir, () => (clock += 1000));
  const older = store.create(null);
  store.send(older.id, { text: "first prompt" });
  await store.idle();
  const newer = store.create(null);

  const renamed = store.rename(older.id, "  Login   bug\nfix ");
  assert.equal(renamed.title, "Login bug fix");
  assert.deepEqual(
    store.list().map((session) => [session.id, session.title]),
    [
      [newer.id, "New session"],
      [older.id, "Login bug fix"],
    ],
  );

  const reloaded = new SessionStore(engine, dir);
  assert.equal(reloaded.get(older.id).title, "Login bug fix");
});

test("a session renamed before its first prompt keeps the name you gave it", async () => {
  const { store } = setup({ api: replies("ok") });
  const session = store.create(null);
  store.rename(session.id, "Planning");
  store.send(session.id, { text: "what next?" });
  await store.idle();
  assert.equal(store.get(session.id).title, "Planning");
});

test("a rename to a blank or overlong title, or of a missing session, is refused", () => {
  const { store } = setup({});
  const session = store.create(null);
  assert.throws(() => store.rename(session.id, "   "), RequestError);
  assert.throws(() => store.rename(session.id, "x".repeat(121)), RequestError);
  assert.equal(store.rename(session.id, "x".repeat(120)).title.length, 120);
  assert.throws(
    () => store.rename("missing", "Title"),
    (error: SessionError) => error.status === 404,
  );
});

test("an archived session stays saved and marked as archived until it is restored", async () => {
  const dir = tempDir("switchboard-sessions-");
  const { engine } = setup({ api: replies("ok") });
  const store = new SessionStore(engine, dir);
  const session = store.create(null);
  assert.equal(store.list()[0]?.archived, false);

  store.setArchived(session.id, true);
  assert.equal(store.list()[0]?.archived, true);
  assert.equal(new SessionStore(engine, dir).get(session.id).archived, true);

  store.setArchived(session.id, false);
  assert.equal(store.get(session.id).archived, false);
  assert.equal(new SessionStore(engine, dir).get(session.id).archived, false);
});

test("several sessions can be archived and restored at once, and stay that way when saved", () => {
  const dir = tempDir("switchboard-sessions-");
  const { engine } = setup({ api: replies("ok") });
  const store = new SessionStore(engine, dir);
  const [a, b, c] = [store.create(null), store.create(null), store.create(null)];
  /** Which of the three are archived, in this store and in one that loads the saved files. */
  const archived = () =>
    [store, new SessionStore(engine, dir)].map((from) =>
      [a, b, c].map(({ id }) => from.get(id).archived),
    );
  store.setArchivedMany([a.id, c.id], true);
  assert.deepEqual(archived(), [
    [true, false, true],
    [true, false, true],
  ]);
  store.setArchivedMany([a.id, c.id], false);
  assert.deepEqual(archived(), [
    [false, false, false],
    [false, false, false],
  ]);
});

test("archiving or restoring several sessions changes none if one is running or unknown", async () => {
  const { script, release } = gated();
  const { store } = setup({ api: script });
  const [idle, shelved, busy] = [store.create(null), store.create(null), store.create(null)];
  store.setArchived(shelved.id, true);
  store.send(busy.id, { text: "go" });
  const refusal = (ids: string[], archived: boolean) => {
    try {
      store.setArchivedMany(ids, archived);
      return "allowed";
    } catch (error) {
      assert.ok(error instanceof SessionError);
      return `${error.status} ${error.message}`;
    }
  };
  // The one that stops it comes last, so a change made before the check would show.
  assert.deepEqual(
    [
      refusal([idle.id, busy.id], true),
      refusal([shelved.id, busy.id], false),
      refusal([busy.id], true),
      refusal([idle.id, "nope"], true),
      refusal([shelved.id, "nope"], false),
    ],
    [
      "409 Stop the running sessions before archiving them",
      "409 Stop the running sessions before restoring them",
      "409 Stop this session before archiving it",
      "404 Session not found",
      "404 Session not found",
    ],
  );
  assert.equal(store.get(idle.id).archived, false);
  assert.equal(store.get(shelved.id).archived, true);
  release();
  await store.idle();
});

test("a session autopilot holds is archived with the rest, as it is on its own", () => {
  const { store } = setup({});
  const [held, other] = [store.create(null), store.create(null)];
  store.hold(held.id, "Autopilot is building here.");
  store.setArchived(held.id, true);
  store.setArchived(held.id, false);
  store.setArchivedMany([held.id, other.id], true);
  assert.deepEqual(
    store.list().map((session) => session.archived),
    [true, true],
  );
});

test("sessions saved before archiving existed load as not archived", () => {
  const dir = tempDir("switchboard-sessions-");
  const { engine } = setup({});
  const old = {
    id: "old-one",
    title: "From before",
    folder: null,
    createdAt: 1,
    updatedAt: 1,
    status: "idle",
    unread: false,
    messages: [],
    decision: null,
  };
  writeFileSync(path.join(dir, "old-one.json"), JSON.stringify(old));
  const store = new SessionStore(engine, dir);
  assert.equal(store.list()[0]?.archived, false);
});

test("a running session can't be archived, and a prompt to an archived one restores it", async () => {
  const { script, release } = gated();
  const { store } = setup({ api: script });
  const session = store.create(null);
  store.send(session.id, { text: "go" });
  assert.throws(
    () => store.setArchived(session.id, true),
    (error: SessionError) => error.status === 409,
  );
  release();
  await store.idle();

  store.setArchived(session.id, true);
  store.send(session.id, { text: "again" });
  assert.equal(store.get(session.id).archived, false);
  release();
  await store.idle();
});

/** Two models on separate accounts, so a limit on one leaves the other routable. */
function twoAccountSetup(scripts: Record<string, Script>) {
  const backends = [
    makeBackend({ id: "api", account: "a", skills: { chat: 10 } }),
    makeBackend({ id: "other", account: "b", skills: { chat: 6 } }),
  ];
  const { adapters, calls } = scriptedAdapters(scripts);
  const engine = new Engine({
    config: makeConfig(backends, [makeAccount("a"), makeAccount("b")]),
    ledger: new UsageLedger(":memory:"),
    adapters,
    env: {},
  });
  return { calls, store: new SessionStore(engine, null) };
}

test("a reply cut off by a limit is saved as the next model's answer alone", async () => {
  const cutOff: Script = async function* () {
    yield { type: "text", text: "half an ans" };
    yield { type: "image", mime: "image/png", data: "AA==" };
    throw new BackendError("rate_limit", "usage limit reached");
  };
  const { store, calls } = twoAccountSetup({ api: cutOff, other: replies("whole answer") });
  const session = store.create(null);
  store.send(session.id, { text: "hello" });
  await store.idle();

  assert.deepEqual(
    calls.map((call) => call.backend),
    ["api", "other"],
  );
  const done = store.get(session.id);
  assert.equal(done.status, "idle");
  const reply = done.messages[1];
  assert.equal(reply?.content, "whole answer");
  assert.equal(reply?.images, undefined);
  assert.equal(reply?.label, "other");
  assert.equal(reply?.failed, undefined);
});

test("a rerun never falls back, even when its model hits a limit", async () => {
  const { store, calls } = twoAccountSetup({
    api: replies("from api"),
    other: fails(new BackendError("rate_limit", "usage limit reached")),
  });
  const session = store.create(null);
  store.send(session.id, { text: "hello" });
  await store.idle();

  store.rerun(session.id, { backend: "other" });
  await store.idle();
  assert.deepEqual(
    calls.map((call) => call.backend),
    ["api", "other"],
  );
  const after = store.get(session.id);
  assert.equal(after.messages[1]?.superseded, undefined);
  assert.equal(after.messages[2]?.failed, true);
});

/** Two models, each at three effort levels, that say which one answered. */
function overrideSetup(api: Script = replies("from api")) {
  const backends = [
    makeBackend({ id: "api", efforts: ["low", "medium", "high"], skills: { chat: 10 } }),
    makeBackend({ id: "other", efforts: ["low", "medium", "high"], skills: { chat: 6 } }),
    makeBackend({ id: "open", trust: "low", skills: { chat: 9 } }),
  ];
  const { adapters, calls } = scriptedAdapters({
    api,
    other: replies("from other"),
    open: replies("from open"),
  });
  const engine = new Engine({
    config: makeConfig(backends),
    ledger: new UsageLedger(":memory:"),
    adapters,
    env: {},
  });
  return { calls, store: new SessionStore(engine, null) };
}

test("rerun sends the last prompt to the model and effort you pick, and replaces the answer", async () => {
  const { store, calls } = overrideSetup();
  const session = store.create(null);
  store.send(session.id, { text: "hello" });
  await store.idle();
  assert.equal(calls[0]?.backend, "api");

  store.rerun(session.id, { backend: "other", effort: "high" });
  assert.equal(store.get(session.id).status, "running");
  await store.idle();

  assert.equal(calls[1]?.backend, "other");
  assert.equal(calls[1]?.input.effort, "high");
  assert.deepEqual(calls[1]?.input.messages, [{ role: "user", content: "hello" }]);
  const done = store.get(session.id);
  assert.equal(done.status, "idle");
  assert.equal(done.decision?.decidedBy, "manual");
  assert.equal(done.decision?.backend, "other");
  assert.deepEqual(
    done.messages.map((message) => [message.role, message.content, message.superseded ?? false]),
    [
      ["user", "hello", false],
      ["assistant", "from api", true],
      ["assistant", "from other", false],
    ],
  );
  assert.equal(done.messages[2]?.effort, "high");

  // The replaced answer is never sent back to a model.
  store.send(session.id, { text: "and then?" });
  await store.idle();
  assert.deepEqual(calls[2]?.input.messages, [
    { role: "user", content: "hello" },
    { role: "assistant", content: "from other" },
    { role: "user", content: "and then?" },
  ]);
});

test("a rerun that fails leaves the earlier answer standing", async () => {
  const { store, calls } = overrideSetup();
  const session = store.create(null);
  store.send(session.id, { text: "hello" });
  await store.idle();

  store.rerun(session.id, { backend: "missing" });
  await store.idle();
  const failed = store.get(session.id);
  assert.equal(failed.status, "failed");
  assert.equal(failed.messages[0]?.failed, undefined);
  assert.equal(failed.messages[1]?.superseded, undefined);
  assert.equal(failed.messages[2]?.failed, true);
  assert.match(failed.messages[2]?.error ?? "", /Unknown backend/);

  store.send(session.id, { text: "next" });
  await store.idle();
  assert.deepEqual(calls.at(-1)?.input.messages, [
    { role: "user", content: "hello" },
    { role: "assistant", content: "from api" },
    { role: "user", content: "next" },
  ]);
});

test("a rerun after a failed rerun replaces every earlier answer to that prompt", async () => {
  const { store, calls } = overrideSetup();
  const session = store.create(null);
  store.send(session.id, { text: "hello" });
  await store.idle();
  store.rerun(session.id, { backend: "missing" });
  await store.idle();
  store.rerun(session.id, { backend: "other" });
  await store.idle();

  const done = store.get(session.id);
  assert.equal(done.status, "idle");
  assert.deepEqual(
    done.messages.map((message) => message.superseded ?? false),
    [false, true, true, false],
  );
  store.send(session.id, { text: "next" });
  await store.idle();
  assert.deepEqual(calls.at(-1)?.input.messages, [
    { role: "user", content: "hello" },
    { role: "assistant", content: "from other" },
    { role: "user", content: "next" },
  ]);
});

test("rerunning a failed prompt on another model brings it back into the conversation", async () => {
  const { store, calls } = overrideSetup(fails(new BackendError("refused", "No.")));
  const session = store.create(null);
  store.send(session.id, { text: "hello" });
  await store.idle();
  assert.equal(store.get(session.id).status, "failed");

  store.rerun(session.id, { backend: "other" });
  await store.idle();
  const done = store.get(session.id);
  assert.equal(done.status, "idle");
  assert.equal(done.messages[0]?.failed, undefined);
  assert.equal(done.messages[2]?.content, "from other");

  store.send(session.id, { text: "next" });
  await store.idle();
  assert.deepEqual(calls.at(-1)?.input.messages, [
    { role: "user", content: "hello" },
    { role: "assistant", content: "from other" },
    { role: "user", content: "next" },
  ]);
});

test("a private prompt stays private when it is rerun", async () => {
  const { store, calls } = overrideSetup();
  const session = store.create(null);
  store.send(session.id, { text: "hello", hints: { private: true } });
  await store.idle();

  store.rerun(session.id, { backend: "open" });
  await store.idle();
  const after = store.get(session.id);
  assert.match(after.messages.at(-1)?.error ?? "", /Not trusted with private data/);
  assert.equal(after.messages[1]?.superseded, undefined);
  assert.ok(calls.every((call) => call.backend !== "open"));
});

test("what follows a private prompt stays private, as its history has that prompt", async () => {
  const { store, calls } = overrideSetup();
  const session = store.create(null);
  store.send(session.id, { text: "hello", hints: { private: true } });
  await store.idle();
  store.send(session.id, { text: "next", hints: { private: false, backend: "open" } });
  await store.idle();
  assert.match(store.get(session.id).messages.at(-1)?.error ?? "", /Not trusted with private data/);

  store.rerun(session.id, { backend: "open" });
  await store.idle();
  assert.match(store.get(session.id).messages.at(-1)?.error ?? "", /Not trusted with private data/);
  assert.ok(calls.every((call) => call.backend !== "open"));
});

test("a private prompt that failed isn't sent again, so what follows is routed freely", async () => {
  const { store, calls } = overrideSetup(fails(new BackendError("bad_request", "No")));
  const session = store.create(null);
  store.send(session.id, { text: "hello", hints: { private: true, backend: "api" } });
  await store.idle();
  assert.equal(store.get(session.id).messages[0]?.failed, true);
  assert.equal(store.get(session.id).keptPrivate, undefined);

  store.send(session.id, { text: "next", hints: { backend: "open" } });
  await store.idle();
  assert.equal(calls.at(-1)?.backend, "open");
  assert.deepEqual(calls.at(-1)?.input.messages, [{ role: "user", content: "next" }]);
});

test("a session says when its history makes the next prompt private", async () => {
  const dir = tempDir("kept-private-");
  const { store } = setup({ api: replies("ok"), cli: replies("ok") }, dir);
  const session = store.create(null);
  assert.equal(store.get(session.id).keptPrivate, undefined, "a new session");
  store.send(session.id, { text: "hello" });
  await store.idle();
  assert.equal(store.get(session.id).keptPrivate, undefined, "nothing private in it");

  store.send(session.id, { text: "hello", hints: { private: true } });
  await store.idle();
  store.send(session.id, { text: "next" });
  await store.idle();
  assert.deepEqual(store.get(session.id).keptPrivate, { marked: true, reasons: [] });
  const saved = readFileSync(path.join(dir, `${session.id}.json`), "utf8");
  assert.doesNotMatch(saved, /keptPrivate/);
});

test("a session says so for text the engine finds sensitive, as it routes on that too", async () => {
  const { store } = overrideSetup();
  const session = store.create(null);
  store.send(session.id, { text: "My SSN is 123-45-6789" });
  await store.idle();
  assert.deepEqual(store.get(session.id).keptPrivate, { marked: false, reasons: ["SSN"] });

  store.send(session.id, { text: "next", hints: { backend: "open" } });
  await store.idle();
  const after = store.get(session.id);
  assert.match(after.messages.at(-1)?.error ?? "", /Not trusted with private data/);
  assert.deepEqual(after.keptPrivate, { marked: false, reasons: ["SSN"] });
});

test("rerun is refused with nothing to rerun, while running or without a model", async () => {
  const { script, release } = gated();
  const { store } = overrideSetup(script);
  const session = store.create(null);
  assert.throws(
    () => store.rerun(session.id, { backend: "other" }),
    (error: SessionError) => error.status === 409 && /Nothing to rerun/.test(error.message),
  );

  store.send(session.id, { text: "hello" });
  assert.throws(
    () => store.rerun(session.id, { backend: "other" }),
    (error: SessionError) => error.status === 409,
  );
  release();
  await store.idle();

  assert.throws(() => store.rerun(session.id, {}), RequestError);
  assert.throws(() => store.rerun(session.id, { backend: "auto" }), RequestError);
  assert.throws(
    () => store.rerun("nope", { backend: "other" }),
    (error: SessionError) => error.status === 404,
  );
});

const shot = { name: "shot.png", mime: "image/png", data: "AAAABBBB" };

/** Two models that read images and one that doesn't, with room to keep `limit` of files. */
function visionSetup(options: { dir?: string; limit?: number; api?: Script; other?: Script } = {}) {
  const backends = [
    makeBackend({ id: "api", skills: { chat: 10, vision: 10 } }),
    makeBackend({ id: "other", skills: { chat: 6, vision: 6 } }),
    makeBackend({ id: "text", skills: { chat: 9 } }),
  ];
  const { adapters, calls } = scriptedAdapters({
    api: options.api ?? replies("from api"),
    other: options.other ?? replies("from other"),
    text: replies("from text"),
  });
  const engine = new Engine({
    config: makeConfig(backends),
    ledger: new UsageLedger(":memory:"),
    adapters,
    env: {},
  });
  const store = new SessionStore(engine, options.dir ?? null, Date.now, options.limit);
  return { calls, engine, store };
}

/** Whether a rerun is refused over its attachments, checking the page is told the same. */
function filesGone(store: SessionStore, id: string): boolean {
  const { show, reason } = rerunState(store.get(id));
  assert.equal(show, true);
  if (reason === null) return false;
  assert.throws(
    () => store.rerun(id, { backend: "other" }),
    (error: SessionError) => error.status === 409 && error.message === reason,
  );
  assert.match(reason, /had attachments/);
  return true;
}

test("a prompt with attachments reruns with the same files, as often as you like", async () => {
  const { store, calls } = visionSetup();
  const session = store.create(null);
  store.send(session.id, { text: "what is this?", attachments: [shot] });
  await store.idle();
  for (const backend of ["other", "api"]) {
    assert.equal(filesGone(store, session.id), false);
    store.rerun(session.id, { backend });
    await store.idle();
    assert.equal(calls.at(-1)?.backend, backend);
    assert.deepEqual(calls.at(-1)?.input.attachments, [shot]);
  }
  assert.deepEqual(
    store.get(session.id).messages.map((message) => message.superseded ?? false),
    [false, true, true, false],
  );
});

test("a failed or stopped run keeps the prompt's attachments for a rerun", async () => {
  const { script } = gated();
  const { store, calls } = visionSetup({
    api: script,
    other: fails(new BackendError("refused", "No.")),
  });
  const session = store.create(null);
  store.send(session.id, { text: "what is this?", attachments: [shot] });
  store.stop(session.id);
  await store.idle();
  assert.equal(store.get(session.id).status, "failed");
  // A run stopped before it was routed has no decision, so the page has no models to offer yet.
  store.rerun(session.id, { backend: "other" });
  await store.idle();
  assert.equal(store.get(session.id).status, "failed");
  assert.equal(filesGone(store, session.id), false);
  assert.deepEqual(calls.at(-1)?.input.attachments, [shot]);
});

test("a rerun on a model that can't read the attachments says so, and never runs it", async () => {
  const { store, calls } = visionSetup();
  const session = store.create(null);
  store.send(session.id, { text: "what is this?", attachments: [shot] });
  await store.idle();
  store.rerun(session.id, { backend: "text" });
  await store.idle();
  const after = store.get(session.id);
  assert.match(after.messages.at(-1)?.error ?? "", /text cannot take this prompt: .*vision/);
  assert.equal(after.messages[1]?.superseded, undefined);
  assert.ok(calls.every((call) => call.backend !== "text"));
});

test("a rerun runs a model only the guessed task left out, and asks an image model to draw", async () => {
  const backends = [
    makeBackend({ id: "chat", skills: { chat: 9 } }),
    makeBackend({ id: "paint", skills: { "image-gen": 9 } }),
  ];
  const { adapters, calls } = scriptedAdapters({
    chat: replies("from chat"),
    paint: replies("from paint"),
  });
  const engine = new Engine({
    config: makeConfig(backends),
    ledger: new UsageLedger(":memory:"),
    adapters,
    env: {},
  });
  const store = new SessionStore(engine, null);
  const session = store.create(null);
  store.send(session.id, { text: "Draw a red fox in watercolor" });
  await store.idle();
  for (const backend of ["paint", "chat"]) {
    store.rerun(session.id, { backend });
    await store.idle();
  }
  assert.deepEqual(
    calls.map((call) => [call.backend, call.input.images]),
    [
      ["chat", false],
      ["paint", true],
      ["chat", false],
    ],
  );
  assert.equal(store.get(session.id).messages.at(-1)?.content, "from chat");
});

test("attachments stay out of the session file, so after a restart a rerun is refused", async () => {
  const dir = tempDir("switchboard-sessions-");
  const { store, engine, calls } = visionSetup({ dir });
  const session = store.create(null);
  store.send(session.id, { text: "what is this?", attachments: [shot] });
  await store.idle();
  assert.equal(store.list()[0]?.attachmentsKept, true);
  const saved = readFileSync(path.join(dir, `${session.id}.json`), "utf8");
  assert.ok(!saved.includes(shot.data));
  assert.ok(!saved.includes("attachmentsKept"));

  const restarted = new SessionStore(engine, dir);
  assert.equal(restarted.list()[0]?.attachmentsKept, undefined);
  assert.equal(filesGone(restarted, session.id), true);
  assert.equal(calls.length, 1);
});

test("the next prompt drops the last one's attachments", async () => {
  const { store, calls } = visionSetup();
  const session = store.create(null);
  store.send(session.id, { text: "what is this?", attachments: [shot] });
  await store.idle();
  store.send(session.id, { text: "thanks" });
  await store.idle();
  assert.equal(store.get(session.id).attachmentsKept, undefined);
  assert.equal(filesGone(store, session.id), false);
  store.rerun(session.id, { backend: "other" });
  await store.idle();
  assert.deepEqual(calls.at(-1)?.input.attachments ?? [], []);
});

test("past the limit, the attachments used longest ago are dropped, across sessions", async () => {
  const size = shot.data.length;
  const { store } = visionSetup({ limit: size * 2 });
  const ask = async (attachments = [shot]) => {
    const { id } = store.create(null);
    store.send(id, { text: "what is this?", attachments });
    await store.idle();
    return id;
  };
  const first = await ask();
  const second = await ask();
  assert.deepEqual([filesGone(store, first), filesGone(store, second)], [false, false]);

  // Rerunning the first makes the second the one used longest ago.
  store.rerun(first, { backend: "other" });
  await store.idle();
  const third = await ask();
  assert.deepEqual(
    [first, second, third].map((id) => filesGone(store, id)),
    [false, true, false],
  );

  // A deleted session's files make room, so nothing else has to go.
  store.remove(first);
  const fourth = await ask();
  assert.deepEqual([filesGone(store, third), filesGone(store, fourth)], [false, false]);

  // Files too big to keep at all still go to the model, and push no one else's out.
  const huge = await ask([shot, shot, shot]);
  assert.deepEqual(
    [third, fourth, huge].map((id) => filesGone(store, id)),
    [false, false, true],
  );
});

test("the page and the server both refuse a rerun in a held session, for the same reason", async () => {
  const { store } = visionSetup();
  const session = store.create(null);
  store.send(session.id, { text: "what is this?", attachments: [shot] });
  await store.idle();
  store.hold(session.id, "Autopilot is building here.");
  assert.equal(rerunState(store.get(session.id)).reason, "Autopilot is building here.");
  assert.throws(() => store.rerun(session.id, { backend: "other" }), /^SessionError: Autopilot is/);
});

test("a held session takes prompts only with its key, can't be deleted, and stays shut once sealed", async () => {
  const folder = tempDir("switchboard-repo-");
  const { store, calls } = setup({ cli: replies("Done.") });
  const session = store.create(folder);
  const key = store.hold(session.id, "Autopilot is building here.");
  assert.throws(
    () => store.send(session.id, { text: "mine" }),
    (error: unknown) =>
      error instanceof SessionError &&
      error.status === 409 &&
      error.message === "Autopilot is building here.",
  );
  assert.throws(() => store.send(session.id, { text: "mine" }, "wrong"), /building here/);
  assert.throws(() => store.removeMany([session.id]), /still building in this session/);
  store.send(session.id, { text: "autopilot's" }, key);
  await store.idle();
  assert.equal(calls.length, 1);
  assert.throws(() => store.rerun(session.id, { backend: "cli" }), /building here/);
  assert.equal(store.list()[0]?.held, "Autopilot is building here.");

  store.seal(session.id, "The build is over.");
  assert.throws(() => store.send(session.id, { text: "x" }, key), /The build is over\./);
  store.remove(session.id);
  assert.equal(store.list().length, 0);
});

test("a held session's runs are unattended; a folder session you start is not", async () => {
  const folder = tempDir("switchboard-repo-");
  const { store, calls } = setup({ cli: replies("Done.") });
  const yours = store.create(folder);
  store.send(yours.id, { text: "yours" });
  await store.idle();

  const tree = tempDir("switchboard-tree-");
  const build = store.create(tree);
  const key = store.hold(build.id, "Autopilot is building here.");
  store.send(build.id, { text: "autopilot's" }, key);
  await store.idle();

  assert.equal(calls[0]?.input.folder, folder);
  assert.ok(!calls[0]?.input.unattended);
  assert.equal(calls[1]?.input.folder, tree);
  assert.equal(calls[1]?.input.unattended, true);
});

test("Claude Code runs lean for autopilot and with your full setup in your own session", async () => {
  const args: string[][] = [];
  /** Each run's settings file, read while it runs. */
  const files: string[] = [];
  const result = JSON.stringify({ type: "result", subtype: "success", result: "Done." });
  const spawn: SpawnFn = (_command, argv, options) => {
    args.push(argv);
    const at = argv.indexOf("--settings");
    files.push(at < 0 ? "{}" : readFileSync(argv[at + 1] ?? "", "utf8"));
    return nodeSpawn(process.execPath, ["-e", `console.log(${JSON.stringify(result)})`], options);
  };
  const engine = new Engine({
    config: makeConfig([makeBackend({ id: "cli", adapter: "claude-cli" })]),
    ledger: new UsageLedger(":memory:"),
    adapters: { "claude-cli": createCliAdapter(spawn) as RoutedAdapter },
    env: {},
  });
  const store = new SessionStore(engine, null);
  const repo = tempDir("switchboard-repo-");
  writeFileSync(path.join(repo, ".mcp.json"), JSON.stringify({ mcpServers: {} }));

  store.send(store.create(repo).id, { text: "yours" });
  await store.idle();
  const build = store.create(tempDir("switchboard-tree-"));
  const buildKey = store.hold(build.id, "Autopilot is building.", ["npm test"]);
  store.send(build.id, { text: "autopilot's" }, buildKey);
  await store.idle();
  const setupRun = store.create(repo);
  store.send(setupRun.id, { text: "setup" }, store.hold(setupRun.id, "Setting up."));
  await store.idle();

  const [yours, autopilot, setupArgs] = args;
  for (const flag of ["--exclude-dynamic-system-prompt-sections", "--strict-mcp-config"]) {
    assert.ok(!yours?.includes(flag), flag);
    assert.ok(autopilot?.includes(flag), flag);
    assert.ok(setupArgs?.includes(flag), flag);
  }
  assert.ok(!yours?.includes("--settings"));
  assert.deepEqual(JSON.parse(files[1] ?? ""), {
    outputStyle: "default",
    ...unattendedSettings(["npm test"], build.folder ?? "").claude,
  });
  // Nothing is written where the agent works.
  assert.deepEqual(readdirSync(build.folder ?? ""), []);
  // Only the repo's own MCP servers: the worktree has no .mcp.json, the repo does.
  assert.ok(!autopilot?.includes("--mcp-config"));
  assert.equal(setupArgs?.[setupArgs.indexOf("--mcp-config") + 1], path.join(repo, ".mcp.json"));
});

test("Copilot and Codex run lean for autopilot and with your full setup in your own session", async () => {
  for (const adapter of ["copilot", "codex"] as const) {
    const args: string[][] = [];
    const spawn: SpawnFn = (_command, argv, options) => {
      args.push(argv);
      return nodeSpawn(process.execPath, ["-e", ""], options);
    };
    const engine = new Engine({
      config: makeConfig([makeBackend({ id: "cli", adapter })]),
      ledger: new UsageLedger(":memory:"),
      adapters: { [adapter]: createCliAdapter(spawn) as RoutedAdapter },
      env: {},
    });
    const store = new SessionStore(engine, null);
    store.send(store.create(tempDir("switchboard-repo-")).id, { text: "yours" });
    await store.idle();
    const build = store.create(tempDir("switchboard-tree-"));
    store.send(build.id, { text: "autopilot's" }, store.hold(build.id, "Autopilot is building."));
    await store.idle();

    const [yours = [], autopilot = []] = args;
    if (adapter === "copilot") {
      // Autopilot pushes and opens PRs itself, so GitHub's MCP tools would go unused.
      assert.ok(!yours.includes("--disable-builtin-mcps"));
      assert.ok(autopilot.includes("--disable-builtin-mcps"));
    } else {
      const settings = (argv: string[]) => argv.filter((_, i) => argv[i - 1] === "-c");
      assert.ok(!settings(yours).some((setting) => setting.startsWith("web_search=")));
      assert.ok(settings(autopilot).includes("web_search=cached"));
      const limit = (argv: string[]) =>
        settings(argv).filter((setting) => setting.startsWith("tool_output_token_limit="));
      assert.deepEqual(limit(yours), []);
      assert.deepEqual(limit(autopilot), ["tool_output_token_limit=4000"]);
    }
  }
});

test("autopilot's agents get their settings and chats their reply schema, never both", async () => {
  const replySchema = { type: "object", properties: {}, required: [], additionalProperties: false };
  for (const adapter of ["claude-cli", "codex"] as const) {
    const args: string[][] = [];
    const spawn: SpawnFn = (_command, argv, options) => {
      args.push(argv);
      return nodeSpawn(process.execPath, ["-e", ""], options);
    };
    const engine = new Engine({
      config: makeConfig([makeBackend({ id: "cli", adapter })]),
      ledger: new UsageLedger(":memory:"),
      adapters: { [adapter]: createCliAdapter(spawn) as RoutedAdapter },
      env: {},
    });
    const messages = [{ role: "user" as const, content: "Say hello" }];
    const request = { messages, checks: ["npm test"], unattended: true, replySchema };
    const folder = tempDir("switchboard-tree-");
    const { signal } = new AbortController();
    for (const run of [{ ...request, folder }, request]) {
      for await (const event of engine.run(run, signal)) void event;
    }

    const [agent = [], chat = []] = args;
    const ours = (argv: string[]) =>
      argv.filter((arg) => arg === "--settings" || arg.startsWith("tool_output_token_limit="));
    const schemas = (argv: string[]) =>
      argv.filter((arg) => arg === "--json-schema" || arg === "--output-schema");
    assert.equal(ours(agent).length, 1, adapter);
    assert.deepEqual(schemas(agent), [], adapter);
    assert.deepEqual(ours(chat), [], adapter);
    assert.equal(schemas(chat).length, 1, adapter);
  }
});

test("a hold is saved, so a session held when the server stopped stays shut", () => {
  const dir = tempDir("switchboard-sessions-");
  const folder = tempDir("switchboard-repo-");
  const first = setup({ cli: replies("Done.") }, dir);
  const session = first.store.create(folder);
  first.store.hold(session.id, "Autopilot is building here.");
  const second = setup({ cli: replies("Done.") }, dir);
  assert.throws(() => second.store.send(session.id, { text: "x" }), /building here/);
  // Deleting it would free its folder while the build's work may still be in it.
  assert.throws(() => second.store.remove(session.id), /still building in this session/);
  second.store.seal(session.id, "The build is over.");
  second.store.remove(session.id);
  assert.equal(second.store.list().length, 0);
});

test("at startup, a hold no build will seal is sealed, and one a build still owes is kept", () => {
  const dir = tempDir("switchboard-sessions-");
  const [finished, interrupted] = [tempDir("switchboard-a-"), tempDir("switchboard-b-")];
  const first = setup({ cli: replies("Done.") }, dir);
  // Saved as holds were before sealing was: held, with nothing to say whether it's over.
  const over = first.store.create(finished);
  first.store.hold(over.id, "The build is over, so this session is read-only.");
  const cut = first.store.create(interrupted);
  first.store.hold(cut.id, "Autopilot is building here.");

  const second = setup({ cli: replies("Done.") }, dir);
  assert.match(second.store.reserved(finished) ?? "", /holds this folder/);
  second.store.sealOrphans((id) => id === cut.id);
  assert.equal(second.store.reserved(finished), null);
  assert.match(second.store.reserved(interrupted) ?? "", /holds this folder/);
  // It stays read-only, says why as before, and lasts another restart.
  const third = setup({ cli: replies("Done.") }, dir);
  assert.equal(third.store.reserved(finished), null);
  assert.throws(() => third.store.send(over.id, { text: "x" }), /read-only/);
  third.store.remove(over.id);
});

test("at startup, a hold that can't be saved as sealed is logged, and every hold is let go", async (t) => {
  const dir = tempDir("switchboard-sessions-");
  const first = threadSetup(dir);
  const folders = ["a", "b", "c"].map((name) => tempDir(`switchboard-${name}-`));
  const held: string[] = [];
  for (const folder of folders) {
    const { id } = first.store.create(folder);
    const key = first.store.hold(id, "The build is over, so this session is read-only.");
    first.store.send(id, { text: "long secret job", carryOn: true }, key);
    await first.store.idle();
    held.push(id);
  }
  const unblock = blockSaves(dir, held[1]!);

  const logged = t.mock.method(console, "error", () => {});
  const second = threadSetup(dir);
  second.store.sealOrphans(() => false);
  await second.store.idle();
  for (const [index, id] of held.entries()) {
    assert.equal(second.store.reserved(folders[index]!), null);
    assert.equal(second.store.get(id).sealed, true);
    assert.throws(() => second.store.send(id, { text: "x" }), /read-only/);
  }
  // The CLI sessions its turns kept are deleted too, whether or not it was saved.
  assert.deepEqual(second.forgotten.map(([, id]) => id).sort(), ["s1", "s2", "s3"]);
  assert.equal(logged.mock.callCount(), 1);
  const line = inspect(logged.mock.calls[0]?.arguments);
  assert.ok(line.includes(`Could not save session ${held[1]}`), line);
  assert.doesNotMatch(line, /secret/);

  // The next start finds it still held on disk, and seals it for good.
  unblock();
  const third = threadSetup(dir);
  assert.match(third.store.reserved(folders[1]!) ?? "", /holds this folder/);
  third.store.sealOrphans(() => false);
  await third.store.idle();
  assert.equal(threadSetup(dir).store.reserved(folders[1]!), null);
  assert.equal(logged.mock.callCount(), 1);
});

test("a held session's folder is reserved: no other session can start or run in it until it's sealed", async () => {
  const worktree = tempDir("switchboard-worktree-");
  const inside = path.join(worktree, "src");
  mkdirSync(inside);
  const { store, calls } = setup({ cli: replies("Done.") });
  // A session made there before the hold, which must not run there during it either.
  const earlier = store.create(worktree);
  const build = store.create(worktree, { title: "#12 Add dark mode" });
  const key = store.hold(build.id, "Autopilot is building here.");

  for (const folder of [worktree, inside, `${worktree}${path.sep}`]) {
    assert.throws(
      () => store.create(folder),
      (error: unknown) =>
        error instanceof SessionError &&
        error.status === 409 &&
        /#12 Add dark mode holds this folder for a build/.test(error.message),
      folder,
    );
  }
  assert.throws(() => store.send(earlier.id, { text: "mine" }), /holds this folder/);
  assert.match(store.reserved(inside) ?? "", /holds this folder/);
  // A folder beside it, or the one it sits in, isn't reserved.
  assert.equal(store.reserved(path.dirname(worktree)), null);
  // The build itself still works there.
  store.send(build.id, { text: "build" }, key);
  await store.idle();
  assert.equal(calls.length, 1);

  store.seal(build.id, "The build is over.");
  assert.equal(store.reserved(worktree), null);
  store.create(worktree);
});

test("a hold a restart interrupted keeps its folder reserved until it's sealed", () => {
  const dir = tempDir("switchboard-sessions-");
  const worktree = tempDir("switchboard-worktree-");
  const first = setup({ cli: replies("Done.") }, dir);
  const build = first.store.create(worktree);
  first.store.hold(build.id, "Autopilot is building here.");
  const second = setup({ cli: replies("Done.") }, dir);
  assert.throws(() => second.store.create(worktree), /holds this folder/);
  second.store.seal(build.id, "Over.");
  second.store.create(worktree);
});

/** A store whose CLI backends report a new session each turn, and record what they were sent. */
function threadSetup(dir: string | null = null, prefix = "s") {
  const backends = [
    makeBackend({ id: "claude", account: "max", adapter: "claude-cli", skills: { code: 9 } }),
    makeBackend({ id: "copilot", account: "ghcp", adapter: "copilot", skills: { code: 6 } }),
  ];
  let made = 0;
  const kept: Script = async function* (input) {
    yield { type: "session", id: input.session?.id ?? `${prefix}${++made}` };
    yield { type: "text", text: "Done." };
  };
  const { adapters, calls } = scriptedAdapters({ claude: kept, copilot: kept });
  const forgotten: [string, string][] = [];
  const engine = new Engine({
    config: makeConfig(backends, [makeAccount("max"), makeAccount("ghcp")]),
    ledger: new UsageLedger(":memory:"),
    adapters,
    env: {},
    forgetSession: async (backend, id) => {
      forgotten.push([backend.id, id]);
    },
  });
  const folder = tempDir("switchboard-thread-");
  return { engine, calls, forgotten, folder, store: new SessionStore(engine, dir) };
}

test("a turn that carries on runs on the last turn's backend, carrying on its CLI session", async () => {
  const { store, calls, folder } = threadSetup();
  const session = store.create(folder);
  store.send(session.id, { text: "Build it", carryOn: true });
  await store.idle();
  store.send(session.id, { text: "Fix the checks", carryOn: true });
  await store.idle();
  assert.deepEqual(
    calls.map((call) => [call.backend, call.input.session]),
    [
      ["claude", {}],
      ["claude", { id: "s1" }],
    ],
  );
  // The engine still has the whole conversation, for a turn that has to move.
  assert.equal(calls[1]?.input.messages.length, 3);
});

test("a turn whose CLI session can't be saved still finishes, and is carried on", async () => {
  const dir = tempDir("switchboard-sessions-");
  const { store, calls, folder } = threadSetup(dir);
  const session = store.create(folder);
  blockSaves(dir, session.id);
  store.send(session.id, { text: "Build it", carryOn: true });
  await store.idle();
  assert.equal(store.get(session.id).messages.at(-1)?.error, undefined);
  assert.equal(store.get(session.id).messages.at(-1)?.content, "Done.");
  store.send(session.id, { text: "Fix the checks", carryOn: true });
  await store.idle();
  assert.deepEqual(calls[1]?.input.session, { id: "s1" });
});

test("a turn that doesn't carry on is routed afresh and keeps no CLI session", async () => {
  const { store, calls, folder } = threadSetup();
  const session = store.create(folder);
  store.send(session.id, { text: "Build it", carryOn: true });
  await store.idle();
  store.send(session.id, { text: "Fix the checks" });
  await store.idle();
  assert.equal(calls[1]?.input.session, undefined);
});

test("a turn that moved to another backend is carried on there next time", async () => {
  const { store, calls, folder, engine } = threadSetup();
  const session = store.create(folder);
  store.send(session.id, { text: "Build it", carryOn: true });
  await store.idle();
  engine.setCooldown("max", 30);
  store.send(session.id, { text: "Fix the checks", carryOn: true });
  await store.idle();
  engine.setCooldown("max", null);
  store.send(session.id, { text: "Fix the review comments", carryOn: true });
  await store.idle();
  assert.deepEqual(
    calls.map((call) => [call.backend, call.input.session]),
    [
      ["claude", {}],
      ["copilot", {}],
      ["copilot", { id: "s2" }],
    ],
  );
});

test("sealing a session forgets every CLI session its turns kept", async () => {
  const { store, folder, forgotten, engine } = threadSetup();
  const session = store.create(folder);
  const key = store.hold(session.id, "Building");
  store.send(session.id, { text: "Build it", carryOn: true }, key);
  await store.idle();
  engine.setCooldown("max", 30);
  store.send(session.id, { text: "Fix the checks", carryOn: true }, key);
  await store.idle();
  store.seal(session.id, "Over");
  await store.idle();
  assert.deepEqual(forgotten, [
    ["claude", "s1"],
    ["copilot", "s2"],
  ]);
  // Nothing is left to forget a second time.
  store.seal(session.id, "Over");
  await store.idle();
  assert.equal(forgotten.length, 2);
});

test("a restart forgets where a thread left off but still forgets its CLI sessions when sealed", async () => {
  const dir = tempDir("switchboard-sessions-");
  const first = threadSetup(dir);
  const session = first.store.create(first.folder);
  const key = first.store.hold(session.id, "Building");
  first.store.send(session.id, { text: "Build it", carryOn: true }, key);
  await first.store.idle();

  const second = threadSetup(dir, "t");
  // The build's next turn after a restart starts a fresh CLI with the whole conversation.
  const again = second.store.hold(session.id, "Building");
  second.store.send(session.id, { text: "Fix the checks", carryOn: true }, again);
  await second.store.idle();
  assert.equal(second.calls[0]?.backend, "claude");
  assert.deepEqual(second.calls[0]?.input.session, {});
  assert.equal(second.calls[0]?.input.messages.length, 3);

  second.store.sealOrphans(() => false);
  await second.store.idle();
  assert.deepEqual(second.forgotten, [
    ["claude", "s1"],
    ["claude", "t1"],
  ]);
});
