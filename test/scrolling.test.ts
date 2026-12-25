// Checks where public/app.js leaves the conversation scrolled as replies arrive and sessions load.

import assert from "node:assert/strict";
import { mock, test, type TestContext } from "node:test";
import type { Session, StoredMessage } from "../src/sessions.ts";
import { type Dashboard, openDashboard, RunStream, type Status } from "./dashboard.ts";

const status: Status = {
  now: 0,
  accounts: [],
  backends: [],
  benchmarks: null,
  mcp: [],
  recent: [],
};

const VIEW = 100;
const MESSAGE = 200;

/**
 * happy-dom lays nothing out, so the conversation gets sizes: each message is 200px tall plus 1px
 * a character, in a 100px view. As in a browser, it can't be scrolled past its end, and emptying
 * it takes it to the top. `hide` stands in for the epic page covering it, which leaves it no size.
 */
function layOut(page: Dashboard) {
  const thread = page.get("#thread");
  let top = 0;
  let hidden = false;
  let extra = 0;
  const height = () =>
    Math.max(VIEW, thread.children.length * MESSAGE + (thread.textContent?.length ?? 0) + extra);
  const clamp = (value: number) => Math.max(0, Math.min(value, height() - VIEW));
  const empty = thread.replaceChildren.bind(thread);
  Object.defineProperties(thread, {
    clientHeight: { get: () => (hidden ? 0 : VIEW) },
    scrollHeight: { get: () => (hidden ? 0 : height()) },
    scrollTop: {
      get: () => (hidden ? 0 : (top = clamp(top))),
      set: (value: number) => {
        if (!hidden) top = clamp(value);
      },
    },
    replaceChildren: {
      value: (...nodes: Node[]) => {
        empty(...nodes);
        top = clamp(top);
      },
    },
  });
  return {
    thread,
    bottom: () => height() - VIEW,
    /** Makes the conversation taller without a redraw, as an image does when it loads. */
    grow: (by: number) => (extra += by),
    hide: (value: boolean) => (hidden = value),
  };
}

const question: StoredMessage = { role: "user", content: "Sort a list" };
const answer: StoredMessage = { role: "assistant", content: "Use sort().", label: "Opus" };

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: "s1",
    title: "Sort a list",
    folder: null,
    createdAt: 1,
    updatedAt: 1,
    status: "idle",
    unread: false,
    archived: false,
    messages: [question, answer],
    decision: null,
    ...overrides,
  };
}

async function open(t: TestContext) {
  const run = new RunStream();
  const session = makeSession();
  const other = makeSession({ id: "s2", title: "Name a boat" });
  const start = () => {
    session.status = "running";
    session.updatedAt += 1;
    return { ok: true };
  };
  const page = await openDashboard(t, {
    status,
    sessions: [session, other],
    routes: {
      // Copies, as the page would get over the network.
      "GET /api/sessions/s1": () => structuredClone(session),
      "GET /api/sessions": () => structuredClone({ sessions: [session, other] }),
      "GET /api/sessions/s1/events": run.route,
      "POST /api/sessions/s1/messages": () => {
        session.messages.push(question);
        return start();
      },
    },
  });
  const view = layOut(page);
  const pick = async (title: string) => {
    const row = page.all("#session-list .session-title").find((el) => el.textContent === title);
    assert.ok(row, `${title} is in the list`);
    row.click();
    await page.settled();
  };
  await pick("Sort a list");
  const send = async () => {
    page.get<HTMLTextAreaElement>("#prompt").value = "Sort a list";
    page.get("#send").click();
    await page.settled();
  };
  const say = async (text: string) => {
    run.send({ type: "text", text });
    await page.settled();
  };
  const finish = async (reply: StoredMessage = answer) => {
    session.messages.push(reply);
    session.status = "idle";
    session.updatedAt += 1;
    run.end();
    await page.settled();
  };
  return { page, run, session, view, pick, send, say, finish };
}

test("the conversation follows a reply while you're at the bottom, through to its end", async (t) => {
  const { view, send, say, finish } = await open(t);
  await send();
  await say("One. ");
  assert.equal(view.thread.scrollTop, view.bottom());
  // Taller because an image loaded, not because you moved.
  view.grow(300);
  await say("Two. ");
  assert.equal(view.thread.scrollTop, view.bottom());
  await finish();
  assert.equal(view.thread.scrollTop, view.bottom());
});

test("scrolling up stops the conversation following a reply, until you're back at the bottom", async (t) => {
  const { view, run, page, send, say } = await open(t);
  await send();
  await say("One. ");
  const was = view.bottom();
  view.thread.scrollTop = 50;
  await say("Two. ");
  run.send({ type: "step", tool: "Read", summary: "Read a file" });
  await page.settled();
  assert.equal(view.thread.scrollTop, 50);

  // Down again, but only to where the bottom used to be.
  await say("Much more. ".repeat(10));
  view.thread.scrollTop = was + 5;
  await say("Three. ");
  assert.equal(view.thread.scrollTop, was + 5);

  view.thread.scrollTop = view.bottom();
  await say("Four. ");
  assert.equal(view.thread.scrollTop, view.bottom());
});

test("the refresh when a reply ends keeps your place and the folds you're reading", async (t) => {
  const { view, run, page, send, say, finish } = await open(t);
  await send();
  run.send({ type: "step", tool: "Read", summary: "Read a file" });
  await say("One. ");
  view.thread.scrollTop = 50;
  await finish({ ...answer, steps: [{ tool: "Read", summary: "Read a file" }] });
  assert.equal(page.all("#thread .message").length, 4);
  assert.equal(view.thread.scrollTop, 50);
  assert.equal(page.get<HTMLDetailsElement>("#thread .steps").open, true);
});

test("a refresh of a session that moved on by itself keeps your place", async (t) => {
  const { view, page, session } = await open(t);
  view.thread.scrollTop = 50;
  session.messages.push(question, answer);
  session.updatedAt += 1;
  mock.timers.tick(3_000);
  await page.settled();
  assert.equal(page.all("#thread .message").length, 4);
  assert.equal(view.thread.scrollTop, 50);
});

test("your place is kept when a reply arrives while the conversation is hidden", async (t) => {
  const { view, send, say } = await open(t);
  await send();
  await say("One. ");
  view.thread.scrollTop = 50;
  view.hide(true);
  await say("Two. ");
  view.hide(false);
  await say("Three. ");
  assert.equal(view.thread.scrollTop, 50);
});

test("opening a session goes to the bottom, even the one that's open", async (t) => {
  const { view, pick } = await open(t);
  assert.equal(view.thread.scrollTop, view.bottom());
  view.thread.scrollTop = 50;
  await pick("Name a boat");
  assert.equal(view.thread.scrollTop, view.bottom());
  view.thread.scrollTop = 50;
  await pick("Name a boat");
  assert.equal(view.thread.scrollTop, view.bottom());
});

test("sending a prompt goes to the bottom from anywhere", async (t) => {
  const { view, send } = await open(t);
  view.thread.scrollTop = 50;
  await send();
  assert.equal(view.thread.scrollTop, view.bottom());
});
