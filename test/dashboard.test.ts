// Runs public/app.js on public/index.html, to check the wiring between the page and the server.
// Logic that needs no page is tested in the module it lives in.

import assert from "node:assert/strict";
import { mock, test, type TestContext } from "node:test";
import type { AutopilotView, BuildEntry } from "../src/autopilot.ts";
import type { AppEntry } from "../src/orchestrator.ts";
import { PAGE_HEADER } from "../src/reuse-tab.ts";
import type { Session, StoredMessage } from "../src/sessions.ts";
import type { SetupView } from "../src/setup.ts";
import type { TokenSummary } from "../src/token-usage.ts";
import type { Candidate, Decision } from "../src/types.ts";
import {
  assertDifferentElement,
  assertFocused,
  assertSameElement,
  type Dashboard,
  IDLE_AUTOPILOT,
  openDashboard,
  type Route,
  RunStream,
  type Status,
  type StatusBackend,
} from "./dashboard.ts";

function backend(id: string, label: string, account: string, efforts: StatusBackend["efforts"]) {
  return {
    id,
    label,
    account,
    model: id,
    efforts,
    trust: "high",
    tasks: ["chat"],
    fromProvider: false,
    agent: false,
    available: true,
    ready: true,
    reason: null,
    benchmark: null,
    credential: null,
    pausedUntil: null,
    localModelMissing: false,
  } satisfies StatusBackend;
}

function account(id: string, label: string): Status["accounts"][number] {
  return {
    id,
    account: id,
    label,
    kind: "subscription",
    liveSource: null,
    headroom: 1,
    limits: [],
    cooldownUntil: null,
    cooldownReason: null,
    source: "config",
    checkedAt: null,
    liveError: null,
    liveRetryAt: null,
    plan: null,
    resetLimits: [],
    credits: "off",
    stop: null,
    planBackAt: null,
    costGaps: {},
  };
}

const status: Status = {
  now: 0,
  accounts: [account("claude", "Claude"), account("openai", "ChatGPT Plus")],
  backends: [
    backend("opus", "Opus", "claude", ["low", "medium", "high"]),
    backend("haiku", "Haiku", "claude", []),
    backend("gpt", "GPT", "openai", ["low", "xhigh"]),
  ],
  benchmarks: null,
  mcp: [],
  recent: [],
};

function candidate(id: string, label: string, owner: string, score: number): Candidate {
  return {
    id,
    label,
    account: owner,
    score,
    skill: 8,
    headroom: 1,
    quotaKnown: false,
    costClass: "subscription",
    listPrice: null,
    effort: null,
    benchmark: null,
  };
}

const decision: Decision = {
  task: "code",
  complexity: 2,
  priority: "balanced",
  backend: "opus",
  label: "Opus",
  effort: "high",
  reason: "Best at code with quota left.",
  decidedBy: "heuristic",
  private: false,
  privateReasons: [],
  fallbacks: ["gpt"],
  candidates: [candidate("opus", "Opus", "claude", 8.5), candidate("gpt", "GPT", "openai", 7.25)],
  excluded: [],
};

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
    messages: [],
    decision: null,
    ...overrides,
  };
}

const question: StoredMessage = { role: "user", content: "Sort a list" };
const answer: StoredMessage = {
  role: "assistant",
  content: "Use sort().",
  label: "Opus",
  effort: "high",
};

/** A page whose first prompt starts session s1, with the run's events for the test to send. */
async function openToSend(t: Parameters<typeof openDashboard>[0]) {
  const run = new RunStream();
  const session = makeSession();
  const sessions: Session[] = [];
  const page = await openDashboard(t, {
    status,
    sessions,
    routes: {
      "POST /api/sessions": () => {
        sessions.push(session);
        return session;
      },
      "POST /api/sessions/s1/messages": (body) => {
        session.status = "running";
        session.messages.push({ role: "user", content: (body as { text: string }).text });
        return { ok: true };
      },
      "GET /api/sessions/s1/events": run.route,
      "POST /api/sessions/s1/stop": () => ({ ok: true }),
    },
  });
  return { page, run, session };
}

const promptBox = (page: Dashboard) => page.get<HTMLTextAreaElement>("#prompt");

function overrideForm(page: Dashboard) {
  const form = page.get("#override form");
  const [model, effort] = page.all<HTMLSelectElement>("select", form);
  assert.ok(model && effort, "the form has a model list and an effort list");
  return { form, model, effort, submit: page.get<HTMLButtonElement>("button", form) };
}

const values = (select: HTMLSelectElement) =>
  Array.from(select.options).map((option) => option.value);

test("sending a prompt starts a session and posts the text with the top bar's choices", async (t) => {
  const { page } = await openToSend(t);
  page.pick(page.get("#priority"), "quality");
  page.pick(page.get("#backend"), "gpt");
  assert.deepEqual(values(page.get("#effort")), ["auto", "low", "xhigh"]);
  page.pick(page.get("#effort"), "xhigh");
  page.get("#private").click();
  promptBox(page).value = "  Sort a list  ";
  page.get("#send").click();
  await page.settled();

  assert.deepEqual(page.posted("/api/sessions"), [{ folder: null }]);
  assert.deepEqual(page.posted("/api/sessions/s1/messages"), [
    {
      text: "Sort a list",
      attachments: [],
      hints: { priority: "quality", backend: "gpt", effort: "xhigh", private: true },
    },
  ]);
  assert.equal(promptBox(page).value, "");
  assert.equal(page.get("#thread .message.user .body").textContent, "Sort a list");
  assert.equal(
    page.get("#session-list .session-row.active .session-title").textContent,
    "Sort a list",
  );
  assert.equal(page.window.location.hash, "#s1");
});

test("Enter sends the prompt, and Shift+Enter leaves it for a new line", async (t) => {
  const { page } = await openToSend(t);
  promptBox(page).value = "Sort a list";
  page.press(promptBox(page), "Enter", { shiftKey: true });
  await page.settled();
  assert.deepEqual(page.posted("/api/sessions/s1/messages"), []);

  page.press(promptBox(page), "Enter");
  await page.settled();
  assert.equal(page.posted("/api/sessions/s1/messages").length, 1);
});

test("a prompt the server turns away stays in the composer, with the reason", async (t) => {
  const page = await openDashboard(t, {
    status,
    routes: {
      "POST /api/sessions": () => Response.json({ error: "Disk is full" }, { status: 500 }),
    },
  });
  promptBox(page).value = "Sort a list";
  page.get("#send").click();
  await page.settled();
  assert.equal(promptBox(page).value, "Sort a list");
  assert.equal(page.get("#composer-status").textContent, "Disk is full");
});

test("while a prompt runs, Send becomes Stop and stops the run", async (t) => {
  const { page } = await openToSend(t);
  promptBox(page).value = "Sort a list";
  page.get("#send").click();
  await page.settled();
  assert.equal(page.get("#send").textContent, "Stop");
  assert.deepEqual(page.posted("/api/sessions/s1/stop"), []);

  promptBox(page).value = "Another";
  page.get("#send").click();
  await page.settled();
  assert.deepEqual(page.posted("/api/sessions/s1/stop"), [{}]);
  assert.equal(page.posted("/api/sessions/s1/messages").length, 1);
});

test("the routing decision shows as it is made, and the reply as it streams", async (t) => {
  const { page, run, session } = await openToSend(t);
  assert.equal(page.get("#route").textContent, "No prompt routed yet.");
  promptBox(page).value = "Sort a list";
  page.get("#send").click();
  await page.settled();

  run.send({ type: "decision", decision });
  await page.settled();
  assert.equal(page.get("#route .route-choice").textContent, "Opus");
  assert.equal(page.get("#route .route-reason").textContent, "Best at code with quota left.");
  assert.deepEqual(
    page.all("#route .tag").map((tag) => tag.textContent),
    ["code", "complexity 2", "High effort", "Scored locally"],
  );
  assert.deepEqual(
    page
      .all("#route .rank")
      .map((row) => [
        page.get(".name", row).textContent,
        page.get(".value", row).textContent,
        row.classList.contains("chosen"),
      ]),
    [
      ["Opus", "8.50", true],
      ["GPT", "7.25", false],
    ],
  );

  run.send({
    type: "attempt",
    backend: "opus",
    label: "Opus",
    attempt: 1,
    effort: "high",
    startedAt: Date.now(),
  });
  run.send({ type: "text", text: "Use " });
  run.send({ type: "text", text: "`sort()`." });
  await page.settled();
  const reply = page.get("#thread .message.assistant");
  assert.equal(page.get(".meta", reply).textContent, "Opus · High effort");
  assert.equal(page.get(".body", reply).textContent, "Use sort().");
  assert.equal(page.get(".body code", reply).textContent, "sort()");

  // Once the run ends, the page shows what the server saved.
  Object.assign(session, { status: "idle", updatedAt: 2, decision });
  session.messages.push(answer);
  run.end();
  await page.settled();
  assert.equal(page.get("#route .route-choice").textContent, "Opus");
  assert.equal(page.get("#thread .message.assistant .body").textContent, "Use sort().");
  assert.equal(page.get("#send").textContent, "Send");
});

/** Holds the page's frames until the test shows one, as a tab in the background does. */
function holdFrames() {
  const waiting = new Map<number, () => void>();
  let last = 0;
  // openDashboard puts back what was there when the test ends.
  Object.assign(globalThis, {
    requestAnimationFrame: (draw: () => void) => {
      waiting.set(++last, draw);
      return last;
    },
    cancelAnimationFrame: (id: number) => waiting.delete(id),
  });
  return () => {
    const draws = [...waiting.values()];
    waiting.clear();
    for (const draw of draws) draw();
  };
}

/** A page on session s1, whose reply is still arriving, with its frames held. */
async function openMidReply(t: TestContext) {
  const run = new RunStream();
  const session = makeSession({ messages: [question], status: "running" });
  const other = makeSession({ id: "s2", title: "Name a boat", messages: [question, answer] });
  const page = await openDashboard(t, {
    status,
    sessions: [session, other],
    hash: "s1",
    routes: { "GET /api/sessions/s1/events": run.route },
  });
  const showFrame = holdFrames();
  const reply = page.get("#thread .message.assistant");
  const body = page.get(".body", reply);
  const draw = mock.method(body, "replaceChildren");
  const say = async (...pieces: string[]) => {
    for (const text of pieces) run.send({ type: "text", text });
    await page.settled();
  };
  return { page, run, session, reply, body, showFrame, say, draws: () => draw.mock.callCount() };
}

const stats = { usd: 0, latencyMs: 1_500, inputTokens: 9, outputTokens: 42, estimated: false };

test("the past pieces of a reply still arriving are drawn in one go", async (t) => {
  const { body, showFrame, say, draws } = await openMidReply(t);
  await say(...Array.from({ length: 500 }, (_, i) => `word${i} `), "**end**");
  assert.equal(draws(), 0);
  showFrame();
  assert.equal(draws(), 1);
  assert.match(body.textContent ?? "", /^word0 word1 .* word499 end$/);

  await say(" more");
  showFrame();
  assert.equal(draws(), 2);
  assert.match(body.textContent ?? "", /end more$/);
});

test("a reply still appears in a hidden tab, which gets no frames", async (t) => {
  const { body, say } = await openMidReply(t);
  await say("Use ", "`sort()`.");
  mock.timers.tick(1_000);
  assert.equal(body.textContent, "Use sort().");
});

test("a reply's last text is drawn before the reply is marked done", async (t) => {
  const { page, run, reply, body, showFrame, say, draws } = await openMidReply(t);
  await say("Use ", "`sort()`.");
  run.send({ type: "done", backend: "opus", label: "Opus", ...stats });
  await page.settled();
  assert.equal(body.textContent, "Use sort().");
  assert.equal(page.get(".foot", reply).textContent, "1.5s, 42 tokens out");
  showFrame();
  assert.equal(draws(), 1);
});

test("a reply that fails keeps its last text above the reason", async (t) => {
  const { page, run, reply, body, showFrame, say } = await openMidReply(t);
  await say("Use ");
  run.send({ type: "error", message: "Out of quota", kind: "rate_limit" });
  await page.settled();
  showFrame();
  mock.timers.tick(1_000);
  assert.equal(page.get(".meta", reply).textContent, "Not completed");
  const parts = Array.from(body.children, (part) => part.textContent);
  assert.deepEqual(parts, ["Use", "Out of quota"]);
});

test("a reply that restarts on another model drops the first one's text for good", async (t) => {
  const { page, run, body, showFrame, say } = await openMidReply(t);
  await say("Use ");
  run.send({ type: "fallback", from: "Opus", reason: "Out of quota", restart: true });
  await page.settled();
  assert.equal(body.textContent, "");
  showFrame();
  mock.timers.tick(1_000);
  assert.equal(body.textContent, "");
  await say("Call ", "`sorted()`.");
  showFrame();
  assert.equal(body.textContent, "Call sorted().");
});

test("a reply cut off when the connection drops keeps the text that arrived", async (t) => {
  const { page, run, body, say } = await openMidReply(t);
  await say("Use ", "`sort()`.");
  run.fail();
  await page.settled();
  assert.equal(body.textContent, "Use sort().");
});

test("text waiting to be drawn never reaches the session you open next", async (t) => {
  const { page, reply, showFrame, say } = await openMidReply(t);
  await say("Meant for the first session");
  const rows = page.all("#session-list .session-title");
  const row = rows.find((title) => title.textContent === "Name a boat");
  assert.ok(row);
  row.click();
  await page.settled();
  const thread = page.get("#thread");
  const shown = thread.innerHTML;
  assert.match(shown, /Use sort\(\)\./);
  const scroll = mock.fn();
  Object.defineProperty(thread, "scrollTop", { get: () => 0, set: scroll });
  showFrame();
  mock.timers.tick(1_000);
  assert.equal(thread.innerHTML, shown);
  assert.equal(scroll.mock.callCount(), 0);
  assert.equal(reply.isConnected, false);
});

/** Every text put in the reply's status from now on, which is what a screen reader is given. */
function listen(page: Dashboard): string[] {
  const node = page.get("#reply-status");
  const said: string[] = [];
  let text = node.textContent ?? "";
  Object.defineProperty(node, "textContent", {
    get: () => text,
    set: (value: string) => {
      text = value;
      if (value) said.push(value);
    },
  });
  return said;
}

const LIVE = '[aria-live]:not([aria-live="off"]), [role="status"], [role="alert"], [role="log"]';

/** What the page's live regions hold, by id. A change to one is read out. */
const liveText = (page: Dashboard) =>
  Object.fromEntries(page.all(LIVE).map((node) => [node.id, node.textContent]));

test("a reply isn't read out piece by piece, only once when it ends", async (t) => {
  const { page, run, session } = await openToSend(t);
  const status = page.get("#reply-status");
  assert.equal(status.getAttribute("role"), "status");
  assert.equal(status.getAttribute("aria-live"), "polite");
  assert.equal(status.textContent, "", "there and empty before anything is said");
  const said = listen(page);
  promptBox(page).value = "Sort a list";
  page.get("#send").click();
  await page.settled();
  const startedAt = Date.now() - 65_000;
  run.send({
    type: "attempt",
    backend: "opus",
    label: "Opus",
    attempt: 1,
    effort: null,
    startedAt,
  });
  await page.settled();
  assert.equal(page.get("#thread").closest(LIVE), null);
  assert.equal(page.all(LIVE, page.get("#thread")).length, 0);
  assert.equal(page.get("#composer-status").textContent, "Waiting on Opus…");
  assert.match(page.get("#composer-elapsed").textContent ?? "", /^1m \d\ds$/);
  assert.equal(page.get("#composer-elapsed").closest(LIVE), null);

  const before = liveText(page);
  run.send({ type: "step", tool: "Read", summary: "Read sort.js" });
  for (const text of ["Use ", "`sort()`", "."]) {
    run.send({ type: "text", text });
    await page.settled();
    mock.timers.tick(1_000);
    await page.settled();
    assert.deepEqual(liveText(page), before);
  }
  assert.equal(page.get("#thread .message.assistant .body").textContent, "Use sort().");
  assert.match(page.get("#composer-elapsed").textContent ?? "", /· 1 step$/);
  run.send({ type: "done", backend: "opus", label: "Opus", ...stats });
  await page.settled();
  Object.assign(session, { status: "idle", updatedAt: 2 });
  session.messages.push({ ...answer, content: "Use `sort()`." });
  run.end();
  await page.settled();
  assert.deepEqual(said, ["Opus replied: Use sort()."]);
  assert.equal(page.get("#composer-elapsed").textContent, "");

  // A later redraw of the same session says nothing more, and the status is emptied.
  session.updatedAt = 3;
  mock.timers.tick(10_000);
  await page.settled();
  assert.equal(status.textContent, "");
  assert.equal(said.length, 1);
});

test("a stopped or failed reply says so once, without its unfinished text", async (t) => {
  const { page, run, session, say } = await openMidReply(t);
  const said = listen(page);
  await say("Use ");
  session.status = "failed";
  session.messages.push({ role: "assistant", content: "Use ", error: "Stopped.", failed: true });
  run.end();
  await page.settled();
  assert.deepEqual(said, ["Reply not completed: Stopped."]);
});

test("a reply that ends before its session loads is still read out", async (t) => {
  const { page, session } = await openToSend(t);
  const said = listen(page);
  promptBox(page).value = "Sort a list";
  // Finished by the time the page asks for the session.
  let status = "idle";
  Object.defineProperty(session, "status", {
    enumerable: true,
    get: () => status,
    set: () => {
      status = "idle";
      queueMicrotask(() => session.messages.push(answer));
    },
  });
  page.get("#send").click();
  await page.settled();
  assert.deepEqual(said, ["Opus replied: Use sort()."]);
});

test("opening a session, or leaving one mid-reply, reads nothing out", async (t) => {
  const { page, session, say } = await openMidReply(t);
  const said = listen(page);
  const open = async (title: string) => {
    const rows = page.all("#session-list .session-title");
    const row = rows.find((node) => node.textContent === title);
    assert.ok(row, `${title} is in the list`);
    row.click();
    await page.settled();
  };
  await say("Use ");
  await open("Name a boat");
  assert.match(page.get("#thread").textContent ?? "", /Use sort\(\)\./);
  // The first one's reply ends while you're away.
  Object.assign(session, { status: "idle", updatedAt: 2 });
  session.messages.push(answer);
  await open("Sort a list");
  assert.deepEqual(said, []);
});

test("a reply that ends while the connection is down is read out once the session reloads", async (t) => {
  const { page, run, session, say } = await openMidReply(t);
  const said = listen(page);
  await say("Use ");
  run.fail();
  await page.settled();
  assert.deepEqual(said, []);
  Object.assign(session, { status: "idle", updatedAt: 2 });
  session.messages.push(answer);
  mock.timers.tick(60_000);
  await page.settled();
  assert.deepEqual(said, ["Opus replied: Use sort()."]);
});

test("an all-backends-failed error shows each failure on its own line, live and reopened", async (t) => {
  const { page, run, session } = await openToSend(t);
  promptBox(page).value = "Sort a list";
  page.get("#send").click();
  await page.settled();
  const message = "All backends failed:\n- Opus: Prompt is too long\n- GPT: Out of quota";
  run.send({ type: "error", message, kind: "rate_limit" });
  await page.settled();
  const shown = () => {
    const reply = page.get("#thread .message.assistant.error");
    assert.equal(page.get(".meta", reply).textContent, "Not completed");
    // One paragraph, whose line breaks the page keeps, so the list reads as a list.
    return page.all(".body p", reply).map((paragraph) => paragraph.textContent);
  };
  assert.deepEqual(shown(), [message]);

  Object.assign(session, { status: "idle", updatedAt: 2 });
  session.messages.push({ role: "assistant", content: "", error: message, failed: true });
  run.end();
  await page.settled();
  assert.deepEqual(shown(), [message]);
});

test("a session opens when a reply nests thousands of quotes or list items", async (t) => {
  const contents = [">".repeat(4_000), "+ ".repeat(2_000)];
  const messages = [question, ...contents.map((content) => ({ ...answer, content })), answer];
  const page = await openDashboard(t, {
    status,
    sessions: [makeSession({ messages })],
    hash: "s1",
  });
  const replies = page.all("#thread .message.assistant .body");
  assert.equal(replies.length, 3);
  assert.equal(page.all("blockquote", replies[0]).length, 32);
  assert.equal(replies[0]?.textContent, ">".repeat(3_968));
  assert.equal(page.all("ul", replies[1]).length, 32);
  assert.equal(replies[2]?.textContent, "Use sort().");
});

test("a reply that can't be drawn as Markdown shows as plain text, live and reopened", async (t) => {
  // More line breaks in one paragraph than a browser takes as arguments to one append() call.
  const content = `**<b>odd</b>**\n${"a\n".repeat(100_000)}end`;
  const { page, run, session } = await openToSend(t);
  promptBox(page).value = "Sort a list";
  page.get("#send").click();
  await page.settled();
  run.send({ type: "text", text: content });
  await page.settled();
  const assertPlain = () => {
    const [paragraph, ...rest] = page.all("#thread .message.assistant .body > *");
    assert.equal(rest.length, 0);
    // Compared without a diff, which would take minutes on text this long.
    assert.ok(paragraph?.textContent === content, "the reply shows as it was written");
    assert.equal(paragraph.children.length, 0);
  };
  assertPlain();

  Object.assign(session, { status: "idle", updatedAt: 2 });
  session.messages.push({ ...answer, content }, { ...answer, content: "**Next**" });
  run.end();
  await page.settled();
  const [, next] = page.all("#thread .message.assistant .body");
  assert.equal(next?.innerHTML, "<p><strong>Next</strong></p>");
  next?.closest(".message")?.remove();
  assertPlain();
});

test("Disagree? Rerun on is hidden while a prompt runs, and shown once it has an answer", async (t) => {
  const run = new RunStream();
  // Routed before, so only the run itself keeps the form away.
  const session = makeSession({ status: "running", messages: [question], decision });
  const page = await openDashboard(t, {
    status,
    sessions: [session],
    hash: "s1",
    routes: { "GET /api/sessions/s1/events": run.route },
  });
  assert.equal(page.get("#override").hidden, true);
  assert.equal(page.get("#override").childElementCount, 0);

  Object.assign(session, { status: "idle", updatedAt: 2 });
  session.messages.push(answer);
  run.end();
  await page.settled();
  assert.equal(page.get("#override").hidden, false);
  const { form, model, effort, submit } = overrideForm(page);
  assert.equal(page.get("h3", form).textContent, "Disagree? Rerun on");
  // It starts on the router's pick, and offers only the models that could take the prompt.
  assert.deepEqual(values(model), ["opus", "gpt"]);
  assert.deepEqual([model.value, effort.value], ["opus", "high"]);
  assert.deepEqual([model.disabled, effort.disabled, submit.disabled], [false, false, false]);
});

test("Rerun posts the model and effort picked, and hides the form while it runs", async (t) => {
  const run = new RunStream();
  const session = makeSession({ messages: [question, answer], decision });
  const page = await openDashboard(t, {
    status,
    sessions: [session],
    hash: "s1",
    routes: {
      "POST /api/sessions/s1/rerun": () => {
        session.status = "running";
        return { ok: true };
      },
      "GET /api/sessions/s1/events": run.route,
    },
  });
  const { model, effort, submit } = overrideForm(page);
  page.pick(model, "gpt");
  // GPT doesn't accept Opus's "high", so the list changes to GPT's levels and goes back to Auto.
  assert.deepEqual(values(effort), ["auto", "low", "xhigh"]);
  assert.equal(effort.value, "auto");
  page.pick(effort, "xhigh");
  submit.click();
  await page.settled();

  assert.deepEqual(page.posted("/api/sessions/s1/rerun"), [
    { hints: { backend: "gpt", effort: "xhigh", priority: "balanced", private: false } },
  ]);
  assert.equal(page.get("#override").hidden, true);
});

test("a prompt with attachments can be rerun until the server drops them, then says why not", async (t) => {
  const asked = { ...question, attachments: ["list.png"] };
  const session = makeSession({ messages: [asked, answer], decision, attachmentsKept: true });
  const page = await openDashboard(t, { status, sessions: [session], hash: "s1" });
  assert.equal(overrideForm(page).submit.disabled, false);

  // As after a restart: nothing else about the session changes, and the next poll shows it.
  delete session.attachmentsKept;
  mock.timers.tick(3_000);
  await page.settled();
  assert.equal(page.get("#override").hidden, false);
  const { form, model, effort, submit } = overrideForm(page);
  assert.deepEqual([model.disabled, effort.disabled, submit.disabled], [true, true, true]);
  assert.match(page.get(".footnote", form).textContent ?? "", /had attachments/);

  submit.click();
  await page.settled();
  assert.deepEqual(page.posted("/api/sessions/s1/rerun"), []);
});

test("an answer a rerun replaced is folded away above the one that replaced it", async (t) => {
  const replacement: StoredMessage = {
    role: "assistant",
    content: "Use toSorted().",
    label: "GPT",
    effort: "xhigh",
  };
  const session = makeSession({
    messages: [question, { ...answer, superseded: true }, replacement],
    decision,
  });
  const page = await openDashboard(t, { status, sessions: [session], hash: "s1" });
  const [old, latest, ...more] = page.all("#thread .message.assistant");
  assert.ok(old && latest);
  assert.equal(more.length, 0);

  const fold = page.get<HTMLDetailsElement>("details.replaced");
  assertSameElement(fold.parentElement, old, "the fold is in the old answer");
  assert.equal(old.childElementCount, 1, "nothing of the old answer is outside the fold");
  assert.equal(fold.open, false);
  assert.equal(page.get("summary", fold).textContent, "Replaced: Opus · High effort");
  assert.equal(page.get(".body", fold).textContent, "Use sort().");
  assert.equal(page.get(".meta", latest).textContent, "GPT · Extra high effort");
  assert.equal(page.get(".body", latest).textContent, "Use toSorted().");
});

test("the Antigravity card shows each group's own numbers, or why there are none", async (t) => {
  const gemini = { ...account("agy", "Gemini Pro"), liveSource: "antigravity" as const };
  const limit = (window: "5h" | "week", used: number) => ({
    window,
    metric: "percent" as const,
    used,
    limit: 100,
    remaining: (100 - used) / 100,
    resetsAt: null,
    model: "Gemini",
    modelFamily: true,
  });
  const read: Status["accounts"][number] = {
    ...gemini,
    source: "provider",
    headroom: 0.01,
    checkedAt: Date.now(),
    limits: [limit("week", 99), limit("5h", 0)],
  };
  const failed = { ...gemini, id: "signed-out", liveError: "No Antigravity sign-in" };
  const page = await openDashboard(t, {
    status: {
      ...status,
      accounts: [read, failed],
      backends: [
        backend("hydrogen", "Antigravity · Gemini 4 Hydrogen", "agy", []),
        backend("flash", "Antigravity · Gemini 3.8 Flash", "signed-out", []),
      ],
    },
  });
  const [numbers, none] = page.all("#usage .account").map((card) => card.textContent ?? "");
  assert.match(numbers ?? "", /Running low/);
  assert.match(numbers ?? "", /99% usedGemini · Weekly limit/);
  assert.match(numbers ?? "", /0% usedGemini · 5-hour limit/);
  assert.match(numbers ?? "", /From Antigravity, checked just now\./);
  assert.match(none ?? "", /No usage numbers from Antigravity: No Antigravity sign-in\./);
  assert.doesNotMatch(none ?? "", /%/);
});

test("the Codex card names the plan OpenAI reports, and no plan before it's read", async (t) => {
  const codex = { ...account("codex", "ChatGPT (Codex)"), liveSource: "codex" as const };
  const read = { ...codex, source: "provider" as const, checkedAt: Date.now(), plan: "pro" };
  const page = await openDashboard(t, {
    status: {
      ...status,
      accounts: [
        read,
        { ...read, id: "new-plan", plan: "self_serve_business_usage_based" },
        { ...codex, id: "unread" },
      ],
      backends: [
        backend("sol", "Codex · GPT-6.2 Sol", "codex", []),
        backend("astra", "Codex · GPT-6.2 Astra", "new-plan", []),
        backend("luna", "Codex · GPT-6 Luna", "unread", []),
      ],
    },
  });
  assert.deepEqual(
    page.all("#usage .account .label").map((label) => label.textContent),
    [
      "ChatGPT (Codex) · Pro plan",
      "ChatGPT (Codex) · self_serve_business_usage_based plan",
      "ChatGPT (Codex)",
    ],
  );
});

test("Copilot and Claude cards name the plan their provider reports, and none before it's read", async (t) => {
  const copilot = { ...account("ghcp", "GitHub Copilot"), liveSource: "copilot" as const };
  const claude = { ...account("claude", "Claude"), liveSource: "claude" as const };
  const read = { source: "provider" as const, checkedAt: Date.now() };
  const page = await openDashboard(t, {
    status: {
      ...status,
      accounts: [
        { ...copilot, ...read, plan: "individual_pro" },
        { ...claude, ...read, plan: "max" },
        { ...claude, ...read, id: "claude-new", plan: "max_ultra" },
        { ...copilot, id: "ghcp-unread" },
      ],
      backends: [
        backend("gpt", "Copilot · GPT-6.2 Sol", "ghcp", []),
        backend("opus", "Claude · Opus 5.5", "claude", []),
        backend("fable", "Claude · Fable 5.2", "claude-new", []),
        backend("luna", "Copilot · GPT-6 Luna", "ghcp-unread", []),
      ],
    },
  });
  assert.deepEqual(
    page.all("#usage .account .label").map((label) => label.textContent),
    [
      "GitHub Copilot · Pro+ plan",
      "Claude · Max plan",
      "Claude · max_ultra plan",
      "GitHub Copilot",
    ],
  );
});

test("Recent calls names each backend by its label, or by its id once it's gone from the config", async (t) => {
  const call: Status["recent"][number] = {
    ts: 1,
    backend: "claude-max-opus-5-5",
    account: "claude",
    task: "code",
    status: "ok",
    inputTokens: 10,
    outputTokens: 5,
    usd: 0,
    weight: 1,
    estimated: false,
    latencyMs: 1,
    usageUnknown: false,
    effort: null,
    effortKnown: true,
  };
  const page = await openDashboard(t, {
    status: {
      ...status,
      backends: [backend("claude-max-opus-5-5", "Claude · Opus 5.5", "claude", [])],
      recent: [call, { ...call, backend: "removed-model" }],
    },
  });
  assert.deepEqual(
    page.all("#recent td:first-child").map((cell) => cell.textContent),
    ["Claude · Opus 5.5", "removed-model"],
  );
});

test("the Codex card says when routing spends credits, showing only the balance OpenAI reports", async (t) => {
  const codex = {
    ...account("codex", "ChatGPT (Codex)"),
    liveSource: "codex" as const,
    source: "provider" as const,
    checkedAt: Date.now(),
    headroom: 0,
    limits: [
      { window: "5h", metric: "percent", used: 100, limit: 100, remaining: 0, resetsAt: null },
      { window: "balance", metric: "credits", used: 0, limit: 12.5, remaining: 1, resetsAt: null },
    ] satisfies Status["accounts"][number]["limits"],
  };
  const page = await openDashboard(t, {
    status: {
      ...status,
      accounts: [
        { ...codex, credits: "spending" },
        { ...codex, id: "off", credits: "off" },
      ],
      backends: [
        backend("sol", "Codex · GPT-6.2 Sol", "codex", []),
        backend("luna", "Codex · GPT-6 Luna", "off", []),
      ],
    },
  });
  const [spending, off] = page.all("#usage .account").map((card) => ({
    text: card.textContent ?? "",
    label: card.querySelector(".status")?.textContent,
    inUsedUp: card.closest("details") !== null,
  }));
  assert.equal(spending?.inUsedUp, false);
  assert.equal(spending?.label, "Spending credits");
  assert.match(spending?.text ?? "", /12\.5 credits left/);
  assert.match(spending?.text ?? "", /prompts sent here spend credits/);
  assert.doesNotMatch(spending?.text ?? "", /\$|per call/);

  assert.equal(off?.inUsedUp, true);
  assert.equal(off?.label, "Limit reached");
  assert.match(off?.text ?? "", /Credit balance, not used for routing/);
  assert.doesNotMatch(off?.text ?? "", /spend credits/);
});

test("a card has no numbers for a limit that reset since the last read, and says so", async (t) => {
  const limit = (window: "5h" | "week", used: number, resetsAt: number) => ({
    window,
    metric: "percent" as const,
    used,
    limit: 100,
    remaining: (100 - used) / 100,
    resetsAt,
  });
  const claude: Status["accounts"][number] = {
    ...account("claude", "Claude"),
    liveSource: "claude",
    source: "provider",
    checkedAt: Date.now() - 6 * 60_000,
    liveError: "Claude returned HTTP 500",
    headroom: 0.6,
    limits: [limit("week", 40, Date.now() + 24 * 60 * 60_000)],
    resetLimits: [limit("5h", 100, Date.now() - 60_000)],
  };
  const page = await openDashboard(t, { status: { ...status, accounts: [claude] } });
  const text = page.get("#usage .account").textContent ?? "";
  assert.match(text, /Available/);
  assert.match(text, /40% usedWeekly limit, resets in 24 h/);
  assert.match(text, /Reset since the last read, so no numbers until the next one: 5-hour limit\./);
  assert.doesNotMatch(text, /100%/);
});

test("a Codex card says why the account is stopped while its usage can't be read", async (t) => {
  const codex = {
    ...account("unread", "ChatGPT (Codex)"),
    liveSource: "codex" as const,
    liveError: "OpenAI returned HTTP 500",
    headroom: 0,
  };
  const page = await openDashboard(t, {
    status: {
      ...status,
      accounts: [
        { ...codex, stop: "unread" },
        { ...codex, id: "spent", stop: "used-up", planBackAt: Date.now() + 3 * 60 * 60_000 },
        { ...codex, id: "stale", stop: "stale" },
      ],
      backends: [
        backend("sol", "Codex · GPT-6.2 Sol", "unread", []),
        backend("luna", "Codex · GPT-6 Luna", "spent", []),
        backend("terra", "Codex · GPT-6 Terra", "stale", []),
      ],
    },
  });
  const cards = page.all("#usage .account").map((card) => card.textContent ?? "");
  // The used-up one is in the closed group, below the others.
  const [unread, stale, spent] = cards;
  assert.match(unread ?? "", /Usage not read/);
  assert.match(unread ?? "", /No usage numbers from OpenAI: OpenAI returned HTTP 500\./);
  assert.match(unread ?? "", /Not used until its usage is read: .* would spend credits/);
  assert.match(stale ?? "", /Usage too old/);
  assert.match(stale ?? "", /the last reading is over an hour old/);
  assert.match(spent ?? "", /Limit reached/);
  assert.match(spent ?? "", /plan was used up when last read, so it's not used until .* 3 h/);
});

test("a prompt routed to credits says so in its routing decision", async (t) => {
  const { page, run } = await openToSend(t);
  promptBox(page).value = "Sort a list";
  page.get("#send").click();
  await page.settled();
  const opus = { ...candidate("opus", "Opus", "claude", 0.4), headroom: 0, quotaKnown: true };
  run.send({
    type: "decision",
    decision: { ...decision, candidates: [{ ...opus, costClass: "credits" }] },
  });
  await page.settled();
  assert.ok(page.all("#route .tag").some((tag) => tag.textContent === "spending credits"));
  assert.match(page.get("#route .rank").title, /plan used up, spending credits/);
  assert.doesNotMatch(page.get("#route .rank").title, /quota left/);
});

test("Resume clears one model's pause, or all of an account's, and keeps keyboard focus", async (t) => {
  const paused = {
    ready: false,
    reason: "Provider limit reached",
    pausedUntil: Date.now() + 3_600_000,
  };
  const [opus, haiku, gpt] = status.backends as [StatusBackend, StatusBackend, StatusBackend];
  const live = { ...status, backends: [{ ...opus, ...paused }, { ...haiku, ...paused }, gpt] };
  const page = await openDashboard(t, {
    status: live,
    routes: {
      "POST /api/backends/resume": () => {
        live.backends = [opus, { ...haiku, ...paused }, gpt];
        return { ok: true };
      },
      "POST /api/accounts/claude/cooldown": () => {
        live.backends = [opus, haiku, gpt];
        return { ok: true };
      },
    },
  });
  const resumeAll = '#usage [aria-label="Resume all paused models on Claude"]';
  page.get(resumeAll);
  page.get('#usage [aria-label="Pause Claude"]');
  assert.equal(page.all('#usage [aria-label*="Resume"]').length, 1);
  const head = page.get('#usage .account[data-account="claude"] .account-head');
  assert.deepEqual(
    Array.from(head.children, (part) => part.textContent),
    ["Claude", "Models pausedResumePause"],
    "the status and buttons are one group, so they move below a long name together",
  );

  const group = '#backends details[data-account="claude"]';
  page.get<HTMLDetailsElement>(group).open = true;
  const drawn = page.get('#backends [aria-label="Resume Opus"]');
  drawn.focus();
  mock.timers.tick(10_000);
  await page.settled();
  const redrawn = page.get('#backends [aria-label="Resume Opus"]');
  assertDifferentElement(redrawn, drawn, "Resume is drawn again");
  assertFocused(page, redrawn, "Resume keeps focus");

  redrawn.click();
  await page.settled();
  assert.deepEqual(page.posted("/api/backends/resume"), [{ backend: "opus" }]);
  assert.equal(page.all('#backends [aria-label="Resume Opus"]').length, 0);
  page.get('#backends [aria-label="Resume Haiku"]');
  assertFocused(page, page.get(`${group} > summary`), "the group takes focus from Resume");

  page.get(resumeAll).click();
  await page.settled();
  assert.deepEqual(page.posted("/api/accounts/claude/cooldown"), [{ minutes: null }]);
  assert.equal(page.all('[aria-label^="Resume"]', page.get("#backends")).length, 0);
  assert.equal(page.all(resumeAll).length, 0);
});

test("an account says when the first of its models' pauses ends, until a model is ready", async (t) => {
  const pausedFor = (minutes: number) => ({
    ready: false,
    reason: "Provider limit reached",
    pausedUntil: Date.now() + minutes * 60_000,
  });
  const [opus, haiku, gpt] = status.backends as [StatusBackend, StatusBackend, StatusBackend];
  const live = {
    ...status,
    backends: [{ ...opus, ...pausedFor(180) }, { ...haiku, ...pausedFor(30) }, gpt],
  };
  const page = await openDashboard(t, { status: live });
  const row = () => page.get('#usage .account[data-account="claude"]');
  const note = "No model is ready. The first pause ends in 30 min.";
  assert.equal(page.get(".status", row()).textContent, "Models paused");
  assert.ok(row().textContent?.includes(note), "the row says when the first pause ends");
  const other = page.get('#usage .account[data-account="openai"]');
  assert.equal(page.get(".status", other).textContent, "Available");

  live.backends = [{ ...opus, ...pausedFor(180) }, haiku, gpt];
  mock.timers.tick(10_000);
  await page.settled();
  assert.equal(page.get(".status", row()).textContent, "Available");
  assert.ok(!row().textContent?.includes("No model is ready"));
});

/** Two Copilot accounts read from GitHub: one with usage left, and one used up. */
function copilotUsage(): Status {
  const read = {
    liveSource: "copilot" as const,
    source: "provider" as const,
    checkedAt: Date.now(),
  };
  return {
    ...status,
    accounts: [
      { ...account("ghcp", "GitHub Copilot"), ...read },
      { ...account("ghcp-team", "Copilot Business"), ...read, headroom: 0 },
    ],
    backends: [
      backend("sol", "Copilot · GPT-6.2 Sol", "ghcp", []),
      backend("luna", "Copilot · GPT-6 Luna", "ghcp-team", []),
    ],
  };
}

test("focus on a usage panel control stays on it across a refresh, without scrolling", async (t) => {
  const page = await openDashboard(t, { status: copilotUsage() });
  page.get<HTMLDetailsElement>("#usage details").open = true;
  const controls: Record<string, () => HTMLElement> = {
    Pause: () => page.get('#usage [aria-label="Pause GitHub Copilot"]'),
    "Check now": () => page.get('#usage [aria-label="Check GitHub Copilot usage now"]'),
    "the billing link": () => page.all("#usage a")[0] as HTMLElement,
    "the Out of usage group": () => page.get("#usage details > summary"),
    "Check now in the group": () =>
      page.get('#usage [aria-label="Check Copilot Business usage now"]'),
  };
  const focus = t.mock.method(page.window.HTMLElement.prototype, "focus");
  for (const [name, find] of Object.entries(controls)) {
    const drawn = find();
    drawn.focus();
    focus.mock.resetCalls();
    mock.timers.tick(10_000);
    await page.settled();
    const redrawn = find();
    assertDifferentElement(redrawn, drawn, `${name} is drawn again`);
    assertFocused(page, redrawn, `${name} keeps focus`);
    assert.ok(focus.mock.calls.length > 0, `${name} is focused again`);
    for (const call of focus.mock.calls) {
      assert.deepEqual(call.arguments, [{ preventScroll: true }], "a refresh never scrolls");
    }
  }
});

test("Pause, Resume and Check now leave focus on that account's controls", async (t) => {
  const live = copilotUsage();
  const [left, spent] = live.accounts as [Status["accounts"][number], Status["accounts"][number]];
  let mine = left;
  const show = () => {
    live.accounts = [mine, spent];
  };
  // What each Check now finds, in turn.
  const reads: (() => void)[] = [];
  const page = await openDashboard(t, {
    status: live,
    routes: {
      "POST /api/accounts/ghcp/cooldown": (body) => {
        const { minutes } = body as { minutes: number | null };
        mine = minutes
          ? {
              ...mine,
              cooldownUntil: Date.now() + minutes * 60_000,
              cooldownReason: "Paused by you",
            }
          : { ...mine, cooldownUntil: null, cooldownReason: null };
        show();
        return { ok: true };
      },
      "POST /api/accounts/ghcp/usage": () => {
        reads.shift()?.();
        show();
        return { ok: true };
      },
    },
  });
  const pause = '#usage [aria-label="Pause GitHub Copilot"]';
  const resume = '#usage [aria-label="Resume GitHub Copilot"]';
  const check = '#usage [aria-label="Check GitHub Copilot usage now"]';
  async function press(selector: string) {
    const button = page.get(selector);
    button.focus();
    button.click();
    await page.settled();
  }

  await press(pause);
  assert.deepEqual(page.posted("/api/accounts/ghcp/cooldown"), [{ minutes: 60 }]);
  assertFocused(page, page.get(resume), "Pause hands focus to Resume");
  await press(resume);
  assertFocused(page, page.get(pause), "Resume hands focus back to Pause");

  // A browser drops focus to the page when the button it is on is disabled for the read.
  reads.push(() => page.document.body.focus());
  await press(check);
  assert.equal(page.posted("/api/accounts/ghcp/usage").length, 1);
  assertFocused(page, page.get(check), "Check now keeps focus once the read is back");

  // Moving on while the read runs keeps focus where you moved it.
  reads.push(() => promptBox(page).focus());
  await press(check);
  assertFocused(page, promptBox(page), "the prompt box keeps focus");

  // A read that finds the account used up folds it into the closed group, which takes focus.
  reads.push(() => {
    mine = { ...mine, headroom: 0 };
  });
  await press(check);
  const group = page.get<HTMLDetailsElement>("#usage details");
  assert.ok(!group.open && group.contains(page.get(check)), "the account is in the closed group");
  assertFocused(page, page.get("#usage details > summary"), "the closed group takes focus");

  // A Check now the provider turns away comes back disabled, so focus goes to Pause beside it.
  group.open = true;
  reads.push(() => {
    mine = { ...mine, liveRetryAt: Date.now() + 60_000 };
  });
  await press(check);
  assert.ok(page.get<HTMLButtonElement>(check).disabled);
  assertFocused(page, page.get(pause), "Pause takes focus from the disabled Check now");
});

test("Check again looks again for a model a local server didn't have", async (t) => {
  const [opus, haiku, gpt] = status.backends as [StatusBackend, StatusBackend, StatusBackend];
  const missing = {
    ...gpt,
    ready: false,
    reason: "Ollama doesn't have qwen3",
    localModelMissing: true,
  };
  const live = { ...status, backends: [opus, haiku, missing] };
  const page = await openDashboard(t, {
    status: live,
    routes: {
      "POST /api/local/recheck": () => {
        live.backends = [opus, haiku, gpt];
        return live;
      },
    },
  });
  const group = `#backends details[data-account="${gpt.account}"]`;
  page.get<HTMLDetailsElement>(group).open = true;
  const button = `#backends [aria-label="Check again for ${gpt.label}"]`;
  assert.match(page.get(group).textContent ?? "", /Ollama doesn't have qwen3/);
  page.get(button).click();
  await page.settled();
  assert.deepEqual(page.posted("/api/local/recheck"), [{}]);
  assert.equal(page.all(button).length, 0);
});

function makeApp(id: string, name: string, note: string): AppEntry {
  return {
    id,
    name,
    folder: `/apps/${id}`,
    repo: `me/${id}`,
    url: null,
    base: "main",
    step: "build",
    paused: false,
    note,
    checks: [],
    acceptance: null,
    goals: [],
    maxGoals: 5,
    questions: [
      {
        id: `${id}-q`,
        text: "Should trip costs be shown in one currency, or each stop's own?",
        kind: "charter",
        blocking: true,
        issue: null,
        answered: false,
        askedAt: 0,
        advice: {
          decision: "Which currency trip costs are shown in",
          options: [
            { label: "Euros", detail: "Every cost in EUR." },
            { label: "Each stop's own", detail: "No conversion." },
          ],
          recommended: 0,
          why: "The trips are in France.",
          by: "Claude",
        },
      },
    ],
    decisions: [],
    findings: null,
    failures: 0,
    retryAt: 0,
    sessionId: null,
    createdAt: 0,
    updatedAt: 0,
    charterWaiting: false,
    tokens: null,
  };
}

test("an app's note that only repeats the decision below it is left out, in the rail and on its page", async (t) => {
  const repeats = makeApp(
    "trips",
    "Trips",
    "Waiting for you: `Which currency trip costs are shown in`",
  );
  const other = makeApp("costs", "Costs", "Waiting for you on #4. The last build said: tests fail");
  const page = await openDashboard(t, {
    status,
    routes: {
      "GET /api/apps": () => ({ folder: "/apps", apps: [repeats, other] }),
      "GET /api/apps/trips/charter": () => ({ charter: "# Trips" }),
      "GET /api/apps/costs/charter": () => ({ charter: "# Costs" }),
    },
  });
  const [railRepeats, railOther] = page.all("#apps .autopilot-build");
  assert.ok(railRepeats && railOther);
  assert.equal(page.all(".build-note", railRepeats).length, 0, "no note above the decision");
  assert.match(page.get(".app-decision", railRepeats).textContent ?? "", /Deciding.*currency/);
  assert.equal(page.get(".build-note", railOther).textContent, other.note, "any other note shows");

  page.get('#apps [aria-label="Open Trips"]').click();
  await page.settled();
  assert.equal(page.all("#epic .epic-note").length, 0);
  assert.match(page.get("#epic legend.app-decision").textContent ?? "", /Deciding.*currency/);

  page.get('#apps [aria-label="Open Costs"]').click();
  await page.settled();
  assert.equal(page.get("#epic .epic-note").textContent, other.note);
});

test("the page marks its requests, and asks again a second after the server stops answering", async (t) => {
  let up = true;
  const page = await openDashboard(t, {
    status,
    routes: {
      "GET /api/sessions": () => {
        if (!up) throw new TypeError("Failed to fetch");
        return { sessions: [] };
      },
    },
  });
  const polls = () => page.requests.filter(({ key }) => key === "GET /api/sessions").length;
  const after = async (ms: number) => {
    const before = polls();
    mock.timers.tick(ms);
    await page.settled();
    return polls() - before;
  };
  assert.ok(
    page.requests.every(({ headers }) => headers.has(PAGE_HEADER)),
    "npm start can tell the page's requests from another program's",
  );

  assert.equal(await after(2_999), 0);
  assert.equal(await after(1), 1, "asks every 3 seconds while the server answers");
  up = false;
  assert.equal(await after(3_000), 1);
  assert.equal(await after(1_000), 1, "asks again after 1 second");
  assert.equal(await after(1_000), 1, "and again, for as long as it takes");
  up = true;
  assert.equal(await after(1_000), 1);
  assert.equal(await after(2_999), 0, "back to every 3 seconds");
});

/** A page loaded from a server that then stops, and a way to start it with some page files. */
async function openThenRestart(t: TestContext, routes: Record<string, Route> = {}) {
  let serves: string | null | undefined = "v1";
  const page = await openDashboard(t, {
    status,
    pageVersion: "v1",
    routes: {
      "GET /api/sessions": () => {
        if (serves === undefined) throw new TypeError("Failed to fetch");
        return { sessions: [], pageVersion: serves };
      },
      "GET /api/apps/repos": () => ({ repos: [] }),
      ...routes,
    },
  });
  const poll = async () => {
    mock.timers.tick(3_000);
    await page.settled();
  };
  const reload = mock.method(page.window.location, "reload", () => {});
  t.after(() => reload.mock.restore());
  return {
    page,
    notice: page.get("#update"),
    reloads: () => reload.mock.callCount(),
    restart: async (version: string | null) => {
      serves = undefined;
      await poll();
      serves = version;
      await poll();
    },
  };
}

test("a restarted server with other page files offers a reload, which waits for a click", async (t) => {
  const { page, notice, reloads, restart } = await openThenRestart(t);
  assert.equal(notice.hidden, true, "nothing shows on a page that is up to date");

  await restart("v2");
  assert.equal(notice.hidden, false);
  assert.match(notice.textContent ?? "", /updated/i);
  assert.equal(reloads(), 0, "the page never reloads by itself");

  page.get("#update-reload").click();
  assert.equal(reloads(), 1);
  assert.deepEqual(page.asked, [], "nothing would be lost, so nothing is asked");

  await restart("v1");
  assert.equal(notice.hidden, true, "it goes once the server has this page's files again");
});

test("a restart with the same page files, or ones the server can't vouch for, shows nothing", async (t) => {
  const { notice, restart } = await openThenRestart(t);
  await restart("v1");
  assert.equal(notice.hidden, true);
  await restart(null);
  assert.equal(notice.hidden, true);
});

test("a reload that would lose a typed prompt or an attachment asks first", async (t) => {
  const { page, reloads, restart } = await openThenRestart(t);
  const prompt = page.get<HTMLTextAreaElement>("#prompt");
  prompt.value = "Half a thought";
  await restart("v2");
  assert.equal(reloads(), 0);
  page.get("#update-reload").click();
  assert.equal(page.asked.length, 1);
  assert.equal(reloads(), 0, "Cancel keeps the page");
  assert.equal(prompt.value, "Half a thought");

  prompt.value = "";
  const attach = page.get<HTMLInputElement>("#attach");
  Object.assign(attach, { files: [new File(["notes"], "notes.txt", { type: "text/plain" })] });
  attach.dispatchEvent(new page.window.Event("change", { bubbles: true }) as unknown as Event);
  await page.settled();
  assert.equal(page.all("#files .file-chip").length, 1);
  page.get("#update-reload").click();
  assert.equal(page.asked.length, 2);
  assert.equal(reloads(), 0);

  page.confirmAnswer = true;
  page.get("#update-reload").click();
  assert.equal(reloads(), 1, "OK reloads");
});

test("a reload that would lose text typed on an epic's page asks first", async (t) => {
  const { page, reloads, restart } = await openThenRestart(t);
  page.get("#new-epic").click();
  page.get<HTMLTextAreaElement>("#epic textarea.epic-charter").value = "# Trips";
  await restart("v2");
  page.get("#update-reload").click();
  assert.equal(page.asked.length, 1);
  assert.equal(reloads(), 0);
});

test("a reload that would lose an answer typed in the Apps panel or on an app's page asks first", async (t) => {
  const laidOut = makeApp("trips", "Trips", "");
  const plain = makeApp("costs", "Costs", "");
  assert.ok(plain.questions[0]);
  plain.questions[0].advice = null;
  const { page, reloads, restart } = await openThenRestart(t, {
    "GET /api/apps": () => ({ folder: "/apps", apps: [laidOut, plain] }),
    "GET /api/apps/trips/charter": () => ({ charter: "# Trips" }),
    "POST /api/apps/costs/answer": () => ({ folder: "/apps", apps: [laidOut] }),
  });
  page.get('#apps [aria-label="Open Trips"]').click();
  await page.settled();
  await restart("v2");
  const reload = page.get("#update-reload");
  reload.click();
  assert.deepEqual(page.asked, [], "empty answer boxes hold nothing to lose");
  assert.equal(reloads(), 1);

  const onPage = page.get<HTMLTextAreaElement>("#epic textarea.app-answer");
  onPage.value = "Euros, but show both";
  reload.click();
  assert.equal(page.asked.length, 1);
  assert.equal(reloads(), 1, "Cancel keeps the page");
  onPage.value = "";

  const inPanel = page.get<HTMLTextAreaElement>("#apps textarea.app-answer");
  inPanel.value = "One currency";
  reload.click();
  assert.equal(page.asked.length, 2);
  assert.equal(reloads(), 1);

  page.get("#apps .app-question button[type=submit]").click();
  await page.settled();
  assert.deepEqual(page.posted("/api/apps/costs/answer"), [
    { question: "costs-q", answer: "One currency" },
  ]);
  reload.click();
  assert.equal(page.asked.length, 2, "an answer that was sent isn't lost");
  assert.equal(reloads(), 2);
});

/** Setup with a key and a sign-in folder to fill in, and instructions already saved. */
const SETUP_FILLED: SetupView = {
  complete: true,
  instructions: "Be brief.\r\nUse metric units.",
  envFile: ".env",
  shellWins: {},
  providers: [
    {
      account: "claude",
      label: "Claude",
      kind: "api",
      linked: false,
      reason: null,
      models: 1,
      ready: 0,
      keys: [{ name: "ANTHROPIC_API_KEY", set: true, source: "file", url: null }],
      folders: [{ name: "CLAUDE_CONFIG_DIR", value: "/home/me/.claude", signIn: "claude" }],
      cli: null,
      signIn: null,
      catalog: null,
      connect: [],
    },
  ],
  mcpServers: [],
  foundServers: [],
};

test("a reload doesn't ask about Setup fields that only hold what the server filled in", async (t) => {
  const { page, reloads, restart } = await openThenRestart(t, {
    "GET /api/setup": () => SETUP_FILLED,
  });
  page.get("#open-setup").click();
  await page.settled();
  page.get("#mcp-env-add").click();
  assert.equal(
    page.get<HTMLInputElement>("#setup-folder-CLAUDE_CONFIG_DIR").value,
    "/home/me/.claude",
  );
  assert.match(page.get<HTMLTextAreaElement>("#setup-instructions").value, /Be brief/);
  await restart("v2");
  page.get("#update-reload").click();
  assert.deepEqual(page.asked, []);
  assert.equal(reloads(), 1);
});

test("a reload that would lose text typed in any Setup field asks first", async (t) => {
  const { page, reloads, restart } = await openThenRestart(t, {
    "GET /api/setup": () => SETUP_FILLED,
  });
  page.get("#open-setup").click();
  await page.settled();
  page.get("#mcp-env-add").click();
  await restart("v2");
  const fields = [
    "#setup-instructions",
    "#setup-key-ANTHROPIC_API_KEY",
    "#setup-folder-CLAUDE_CONFIG_DIR",
    "#mcp-name",
    "#mcp-location",
    "#mcp-args",
    '[aria-label="Variable 1 name"]',
    '[aria-label="Variable 1 value"]',
  ];
  for (const [index, selector] of fields.entries()) {
    const field = page.get<HTMLInputElement | HTMLTextAreaElement>(selector);
    const filled = field.value;
    field.value = "typed";
    page.get("#update-reload").click();
    assert.equal(page.asked.length, index + 1, `${selector} is asked about`);
    field.value = filled;
  }
  // Clearing what was saved is a change too.
  page.get<HTMLTextAreaElement>("#setup-instructions").value = "";
  page.get("#update-reload").click();
  assert.equal(page.asked.length, fields.length + 1);
  assert.equal(reloads(), 0);
});

test("a reload doesn't ask about Setup once it's saved", async (t) => {
  let saved = SETUP_FILLED;
  const { page, reloads, restart } = await openThenRestart(t, {
    "GET /api/setup": () => saved,
    "POST /api/setup/env": () => saved,
    "POST /api/setup/complete": () => (saved = { ...SETUP_FILLED, instructions: "Use French." }),
  });
  page.get("#open-setup").click();
  await page.settled();
  page.get<HTMLInputElement>("#setup-key-ANTHROPIC_API_KEY").value = "typed";
  page.get(".provider-field button[type=submit]", page.all(".provider-field")[0]).click();
  await page.settled();
  page.get<HTMLTextAreaElement>("#setup-instructions").value = "Use French.";
  page.get("#setup-finish").click();
  await page.settled();
  await restart("v2");
  page.get("#update-reload").click();
  assert.deepEqual(page.asked, []);
  assert.equal(reloads(), 1);
});

/** Setup with two linked keys, and a server that saves what is posted to it. */
async function openTwoKeySetup(t: TestContext, routes: Record<string, Route> = {}) {
  const [claude] = SETUP_FILLED.providers;
  assert.ok(claude);
  const openai = {
    ...claude,
    account: "openai",
    label: "OpenAI",
    keys: [{ name: "OPENAI_API_KEY", set: false, source: null, url: null }],
    folders: [],
  };
  let folder = "/home/me/.claude";
  const view = (): SetupView => ({
    ...SETUP_FILLED,
    providers: [
      { ...claude, folders: [{ name: "CLAUDE_CONFIG_DIR", value: folder, signIn: "claude" }] },
      openai,
    ],
  });
  const opened = await openThenRestart(t, {
    "GET /api/setup": view,
    "POST /api/setup/env": (body) => {
      const { name, value } = body as { name: string; value: string };
      if (name === "CLAUDE_CONFIG_DIR") folder = value.trim();
      return view();
    },
    ...routes,
  });
  const { page } = opened;
  page.get("#open-setup").click();
  await page.settled();
  // Looked up each time, since a redraw replaces the fields.
  const field = (name: string) => page.get<HTMLInputElement>(`#setup-${name}`);
  return {
    ...opened,
    view,
    claudeKey: () => field("key-ANTHROPIC_API_KEY"),
    openaiKey: () => field("key-OPENAI_API_KEY"),
    folder: () => field("folder-CLAUDE_CONFIG_DIR"),
    press: (input: HTMLInputElement, text: string) => {
      const buttons = page.all("button", input.parentElement ?? undefined);
      const button = buttons.find(({ textContent }) => textContent === text);
      assert.ok(button, `${input.id} has a ${text} button`);
      button.click();
    },
  };
}

test("saving a key or a sign-in folder keeps what you typed in the other Setup fields", async (t) => {
  const { page, claudeKey, openaiKey, folder, press, reloads, restart } = await openTwoKeySetup(t);
  claudeKey().value = "first";
  openaiKey().value = "second";
  folder().value = " /work/.claude ";

  press(claudeKey(), "Save");
  await page.settled();
  assert.equal(claudeKey().value, "", "a saved key's box is empty");
  assert.equal(openaiKey().value, "second");
  assert.equal(folder().value, " /work/.claude ");

  press(folder(), "Save");
  await page.settled();
  assert.equal(folder().value, "/work/.claude", "the saved folder is as the server has it");
  assert.equal(openaiKey().value, "second");

  await restart("v2");
  page.get("#update-reload").click();
  assert.equal(page.asked.length, 1, "the kept key would be lost");
  press(openaiKey(), "Save");
  await page.settled();
  assert.equal(openaiKey().value, "");
  page.get("#update-reload").click();
  assert.equal(page.asked.length, 1, "nothing is asked about saved fields");
  assert.equal(reloads(), 1);
});

test("removing a saved key keeps a new one typed over it", async (t) => {
  const { page, claudeKey, press } = await openTwoKeySetup(t);
  claudeKey().value = "new";
  press(claudeKey(), "Remove");
  await page.settled();
  assert.deepEqual(page.posted("/api/setup/env"), [{ name: "ANTHROPIC_API_KEY", value: "" }]);
  assert.equal(claudeKey().value, "new");
});

test("what you type in Setup while a save is on its way is kept, with your place in it", async (t) => {
  const answer = Promise.withResolvers<SetupView>();
  const { page, view, claudeKey, openaiKey, press } = await openTwoKeySetup(t, {
    "POST /api/setup/env": () => answer.promise,
  });
  claudeKey().value = "first";
  press(claudeKey(), "Save");
  claudeKey().value = "corrected";
  openaiKey().value = "second";
  openaiKey().focus();
  openaiKey().setSelectionRange(2, 4);
  answer.resolve(view());
  await page.settled();
  assert.equal(claudeKey().value, "corrected", "this isn't what was saved");
  assert.equal(openaiKey().value, "second");
  assertFocused(page, openaiKey(), "you can carry on typing");
  assert.deepEqual([openaiKey().selectionStart, openaiKey().selectionEnd], [2, 4]);
});

test("Check again, and adding or removing an MCP server, keep what you typed in Setup", async (t) => {
  const server = {
    name: "gh",
    command: "npx",
    args: [],
    envNames: [],
    source: "setup" as const,
    connected: true,
    connecting: false,
    promptCount: 2,
    error: null,
  };
  const found = {
    id: "id-1",
    name: "gh",
    command: "npx",
    args: [],
    envNames: [],
    from: [],
    blocked: null,
  };
  const withServer = () => ({ ...SETUP_FILLED, mcpServers: [server] });
  const withFound = () => ({ ...SETUP_FILLED, foundServers: [found] });
  const { page, claudeKey, folder, restart } = await openTwoKeySetup(t, {
    "GET /api/setup": withFound,
    "POST /api/setup/mcp": withServer,
    "POST /api/setup/mcp/found": withServer,
    "DELETE /api/setup/mcp/gh": withFound,
  });
  claudeKey().value = "typed";
  folder().value = "";
  await restart("v2");
  const steps = [
    ["Check again", "#setup-recheck"],
    ["adding a found server", "#setup-found button"],
    ["removing a server", "#setup-mcp button"],
    ["adding a server", "#setup-mcp-form button[type=submit]"],
  ] as const;
  for (const [index, [step, selector]] of steps.entries()) {
    const before = claudeKey();
    if (step === "adding a server") {
      page.get<HTMLInputElement>("#mcp-name").value = "gh";
      page.get<HTMLInputElement>("#mcp-location").value = "npx";
    }
    page.get(selector).click();
    await page.settled();
    assertDifferentElement(claudeKey(), before, `${step} redraws the accounts`);
    assert.equal(claudeKey().value, "typed", step);
    assert.equal(folder().value, "", `${step} keeps a cleared folder cleared`);
    page.get("#update-reload").click();
    assert.equal(page.asked.length, index + 1, `a reload asks after ${step}`);
  }
});

test("Finish drops what you typed in Setup and didn't save, so a reload doesn't ask about it", async (t) => {
  const { page, claudeKey, reloads, restart } = await openTwoKeySetup(t, {
    "POST /api/setup/complete": () => SETUP_FILLED,
  });
  claudeKey().value = "typed";
  page.get("#setup-finish").click();
  await page.settled();
  await restart("v2");
  page.get("#update-reload").click();
  assert.deepEqual(page.asked, []);
  assert.equal(reloads(), 1);
});

test("an app's note that only repeats a question shown without options is left out, in the rail and on its page", async (t) => {
  const asking = (id: string, asked: Partial<AppEntry["questions"][number]>, more = "") => {
    const app = makeApp(id, id, "");
    const [question] = app.questions;
    assert.ok(question);
    delete question.advice;
    const questions = [{ ...question, ...asked }];
    return { ...app, questions, note: `Waiting for you: ${questions[0]?.text}${more}` };
  };
  const retry = "The plan step failed: `gh` timed out, 3 times in a row. Answer to try again.";
  const repeats = [
    asking("waiting", {}),
    asking("none", { advice: null }),
    asking("retry", { kind: "retry", text: retry }),
    asking("goals", { kind: "goals", text: "It has filed 5 goals. Answer to allow 5 more." }),
  ];
  const adds = asking("adds", {}, " #4 failed too.");
  const apps = [...repeats, adds];
  const page = await openDashboard(t, {
    status,
    routes: {
      "GET /api/apps": () => ({ folder: "/apps", apps }),
      ...Object.fromEntries(
        apps.map(({ id }) => [`GET /api/apps/${id}/charter`, () => ({ charter: "# App" })]),
      ),
    },
  });
  const rail = page.all("#apps .autopilot-build");
  assert.equal(rail.length, apps.length);
  for (const [index, app] of apps.entries()) {
    const item = rail[index];
    assert.ok(item);
    const notes = app === adds ? [adds.note] : [];
    const text = app.questions[0]?.text;
    const texts = (selector: string, within?: Element) =>
      page.all(selector, within).map((node) => node.textContent);
    assert.deepEqual(texts(".build-note", item), notes, `${app.id} in the rail`);
    assert.equal(texts(".app-question p", item)[0], text, "the question stays");

    page.get(`#apps [aria-label="Open ${app.name}"]`).click();
    await page.settled();
    assert.deepEqual(texts("#epic .epic-note"), notes, `${app.id} on its page`);
    assert.equal(texts("#epic .app-question p")[0], text, "the question stays");
  }
});

/** Tokens as reported by one stage, so the total and its breakdown have the same number in. */
function tokensIn(inputTokens: number): TokenSummary {
  const counts = {
    calls: 1,
    unreported: 0,
    inputTokens,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 10,
    reasoningTokens: 0,
    costUsd: null,
    credits: null,
  };
  return { ...counts, stages: [{ ...counts, stage: "build" }] };
}

function makeBuild(issue: number, inputTokens: number): BuildEntry {
  return {
    id: `me/trips#${issue}`,
    repo: "me/trips",
    folder: "/code/trips",
    issue,
    title: `Goal ${issue}`,
    url: `https://github.com/me/trips/issues/${issue}`,
    state: "needs-you",
    branch: `switchboard/${issue}-goal`,
    worktree: `/worktrees/${issue}`,
    sessionId: null,
    prUrl: null,
    reuse: null,
    note: "The last check failed",
    round: 0,
    models: [],
    builders: [],
    pending: null,
    handoffError: null,
    cleanup: false,
    handback: null,
    startedAt: 0,
    updatedAt: 0,
    advice: {
      decision: "Which stops to show",
      options: [
        { label: "All", detail: "" },
        { label: "Some", detail: "" },
      ],
      recommended: 0,
      why: "It is simpler.",
      by: "Claude",
    },
    tokens: tokensIn(inputTokens),
  };
}

/** Redraws both panels, as the page does every ten seconds when what they show has changed. */
async function redraw(t: TestContext, page: Dashboard): Promise<void> {
  const focus = t.mock.method(page.window.HTMLElement.prototype, "focus");
  mock.timers.tick(10_000);
  await page.settled();
  for (const call of focus.mock.calls) {
    assert.deepEqual(call.arguments, [{ preventScroll: true }], "a refresh never scrolls");
  }
  focus.mock.restore();
}

test("a build's folds stay as you left them when the Autopilot panel redraws, and keep focus", async (t) => {
  const view: AutopilotView = {
    enabled: true,
    paused: false,
    checking: false,
    lastPollAt: null,
    error: null,
    repos: ["me/trips"],
    running: 0,
    maxRunning: 1,
    startedToday: 0,
    maxPerDay: 5,
    pausedByDamage: false,
    damage: null,
    builds: [makeBuild(1, 100), makeBuild(2, 200)],
  };
  const page = await openDashboard(t, {
    status,
    routes: { "GET /api/autopilot": () => view },
  });
  const item = (issue: number) => {
    const link = page.get(`#autopilot [aria-label="Issue ${issue} on GitHub"]`);
    return link.closest(".autopilot-build") as HTMLElement;
  };
  const fold = (issue: number, name: string) =>
    page.get<HTMLDetailsElement>(`details.${name}`, item(issue));

  for (const name of ["token-details", "app-asked"]) {
    const drawn = fold(1, name);
    drawn.open = true;
    page.get("summary", drawn).focus();
    // A new build goes first, so the open one moves down the list.
    view.builds = [makeBuild(3, 300), makeBuild(1, 150), makeBuild(2, 250)];
    await redraw(t, page);
    const redrawn = fold(1, name);
    assertDifferentElement(redrawn, drawn, "the fold is drawn again");
    assert.equal(redrawn.open, true, `${name} stays open`);
    assertFocused(page, page.get("summary", redrawn), `${name} keeps focus`);
    assert.equal(fold(2, name).open, false, "another build's stays closed");
    assert.equal(fold(3, name).open, false, "a new build's starts closed");
    assert.match(page.get(".token-details", item(1)).textContent ?? "", /150 in.*build 150 in/);

    redrawn.open = false;
    view.builds = [makeBuild(1, 175), makeBuild(2, 275)];
    await redraw(t, page);
    assert.equal(fold(1, name).open, false, `${name} stays closed once you close it`);
    assertFocused(page, page.get("summary", fold(1, name)), `${name} keeps focus when closed`);
  }

  fold(1, "token-details").open = true;
  view.builds = [makeBuild(2, 275)];
  await redraw(t, page);
  view.builds = [makeBuild(1, 175), makeBuild(2, 275)];
  await redraw(t, page);
  assert.equal(fold(1, "token-details").open, false, "a build that left the list is forgotten");
});

/** A panel with issue 1 handed back, whose second option only labels it ready. */
async function openHandback(t: TestContext, ready: (view: AutopilotView) => unknown) {
  const build = makeBuild(1, 100);
  build.startedAt = 5;
  build.advice!.options = [
    { label: "Narrow it", detail: "Edit the Goal, then label it ready." },
    { label: "Try again", detail: "Label it ready as it is.", action: "ready" },
  ];
  const view: AutopilotView = {
    enabled: true,
    paused: false,
    checking: false,
    lastPollAt: null,
    error: null,
    repos: ["me/trips"],
    running: 0,
    maxRunning: 1,
    startedToday: 0,
    maxPerDay: 5,
    pausedByDamage: false,
    damage: null,
    builds: [build],
  };
  const page = await openDashboard(t, {
    status,
    routes: {
      "GET /api/autopilot": () => view,
      "POST /api/autopilot/ready": () => ready(view),
    },
  });
  const buttons = () => page.all<HTMLButtonElement>("#autopilot .build-ready");
  const change = (fields: Partial<BuildEntry>) => {
    view.builds = [{ ...view.builds[0]!, ...fields }];
  };
  const line = () => page.get('#autopilot [data-focus="ready:me/trips#1"]');
  return { page, view, buttons, change, line };
}

test("an option that only labels the issue ready has a button, which asks before it does", async (t) => {
  const waiting = Promise.withResolvers<void>();
  const { page, view, buttons, change, line } = await openHandback(t, async () => {
    await waiting.promise;
    change({ relabel: "done", pending: null });
    return view;
  });
  const [button] = buttons();
  assert.equal(buttons().length, 1, "the option that needs a goal edit has none");
  assert.match(button!.closest("li")!.textContent ?? "", /^Try again/);
  assert.equal(button!.getAttribute("aria-label"), "Label it ready: issue 1, Try again");

  button!.focus();
  button!.click();
  await page.settled();
  assert.match(page.asked[0] ?? "", /^Label #1 Goal 1 .*An unattended build starts/s);
  assert.deepEqual(page.posted("/api/autopilot/ready"), [], "Cancel sends nothing");
  assertFocused(page, button!, "focus stays on the button after Cancel");
  change({ updatedAt: 1 });
  await redraw(t, page);
  assertDifferentElement(buttons()[0]!, button!, "the panel is drawn again");
  assertFocused(page, buttons()[0]!, "the button keeps focus across a redraw");

  page.confirmAnswer = true;
  buttons()[0]!.click();
  // A refresh while GitHub is still answering shows it being labelled, with no button to press.
  change({ relabel: "asked", pending: { label: "autopilot: ready", comment: null } });
  mock.timers.tick(10_000);
  await page.settled();
  assert.equal(buttons().length, 0);
  assert.match(line().textContent ?? "", /^Labelling it ready on GitHub/);

  waiting.resolve();
  await page.settled();
  assert.deepEqual(page.posted("/api/autopilot/ready"), [
    { id: "me/trips#1", startedAt: 5, option: 1 },
  ]);
  assert.match(line().textContent ?? "", /^Labelled ready\./);
  assertFocused(page, line(), "focus moves to how it went");
  assert.equal(buttons().length, 0);
});

test("a ready label GitHub hasn't taken yet shows as waiting, with why", async (t) => {
  const { page, view, buttons, change, line } = await openHandback(t, () => {
    const pending = { label: "autopilot: ready", comment: null };
    change({ relabel: "asked", pending, handoffError: "offline" });
    return view;
  });
  page.confirmAnswer = true;
  buttons()[0]!.click();
  await page.settled();
  assert.match(line().textContent ?? "", /^Waiting to label it ready: .*offline/);
  assertFocused(page, line(), "focus moves to how it went");
  assert.equal(buttons().length, 0);
});

test("a press the server turns down says why, and focus stays in the panel", async (t) => {
  const replies: (() => Partial<BuildEntry>)[] = [
    () => ({ relabel: "refused", handoffError: "#1 is closed on GitHub" }),
    () => ({ relabel: undefined, handoffError: null }),
    () => ({ relabel: undefined, state: "building", advice: undefined }),
  ];
  const { page, buttons, change, line } = await openHandback(t, () => {
    change(replies.shift()!());
    return Response.json({ error: "#1 has moved on" }, { status: 400 });
  });
  page.confirmAnswer = true;
  const press = async () => {
    buttons()[0]!.click();
    await page.settled();
    assert.equal(page.get("#composer-status").textContent, "#1 has moved on");
  };
  await press();
  assert.equal(line().textContent, "Not labelled ready: #1 is closed on GitHub.");
  assertFocused(page, line(), "focus moves to why");
  await press();
  assertFocused(page, buttons()[0]!, "with nothing said, focus goes back to the button");
  await press();
  assert.equal(buttons().length, 0, "a new build took the issue up");
  const issue = page.get('#autopilot [aria-label="Issue 1 on GitHub"]');
  assertFocused(page, issue, "focus moves to its issue link");
});

test("an epic page's folds stay as you left them when it redraws, and keep focus", async (t) => {
  const app = { ...makeApp("trips", "Trips", ""), findings: "None", tokens: tokensIn(100) };
  const page = await openDashboard(t, {
    status,
    routes: {
      "GET /api/apps": () => ({ folder: "/apps", apps: [app] }),
      "GET /api/apps/trips/charter": () => ({ charter: "# Trips" }),
    },
  });
  page.get('#apps [aria-label="Open Trips"]').click();
  await page.settled();

  const names = ["token-details", "app-asked", "epic-fold"];
  const fold = (name: string) => page.get<HTMLDetailsElement>(`#epic details.${name}`);
  let used = 100;
  for (const name of names) {
    const drawn = fold(name);
    drawn.open = true;
    page.get("summary", drawn).focus();
    app.tokens = tokensIn(++used);
    await redraw(t, page);
    assertDifferentElement(fold(name), drawn, "the fold is drawn again");
    assert.deepEqual(
      names.filter((other) => fold(other).open),
      [name],
      "only the fold you opened is open",
    );
    assertFocused(page, page.get("summary", fold(name)), `${name} keeps focus`);
    assert.ok(fold("token-details").textContent?.includes(`build ${used} in`), "new numbers show");

    fold(name).open = false;
    app.tokens = tokensIn(++used);
    await redraw(t, page);
    assert.equal(fold(name).open, false, `${name} stays closed once you close it`);
    assertFocused(page, page.get("summary", fold(name)), `${name} keeps focus when closed`);
  }
});

/** A session route that answers with an error while `down` is set. */
function unsteadyRoute(session: Session) {
  const server = { down: false };
  const route: Route = () =>
    server.down ? Response.json({ error: "Restarting" }, { status: 503 }) : session;
  return { server, route };
}

/** Lets the page's next timed poll of the session list run. */
async function pollSessions(page: Dashboard): Promise<void> {
  mock.timers.tick(3_000);
  await page.settled();
}

const openTitle = (page: Dashboard) =>
  page.get("#session-list .session-row.active .session-title").textContent;

function openFromList(page: Dashboard, title: string): void {
  const row = page.all("#session-list .session-title").find((entry) => entry.textContent === title);
  assert.ok(row, `${title} is in the list`);
  row.click();
}

test("a session that fails to load after you left it changes nothing", async (t) => {
  const first = makeSession({ messages: [question, answer] });
  const second = makeSession({
    id: "s2",
    title: "Name a boat",
    messages: [{ role: "user", content: "Name a boat" }],
  });
  const loads: PromiseWithResolvers<unknown>[] = [];
  const page = await openDashboard(t, {
    status,
    sessions: [first, second],
    routes: {
      "GET /api/sessions/s1": () => {
        const load = Promise.withResolvers<unknown>();
        loads.push(load);
        return load.promise;
      },
    },
  });
  const failure = () => Response.json({ error: "Restarting" }, { status: 503 });

  openFromList(page, "Sort a list");
  await page.settled();
  openFromList(page, "Name a boat");
  await page.settled();
  loads[0]?.resolve(failure());
  await page.settled();
  assert.equal(openTitle(page), "Name a boat");
  assert.equal(page.get("#thread .message.user .body").textContent, "Name a boat");
  assert.equal(page.get("#composer-status").textContent, "");
  assert.equal(page.window.location.hash, "#s2");

  // Back on a session you left, only the latest load counts.
  openFromList(page, "Sort a list");
  await page.settled();
  openFromList(page, "Name a boat");
  await page.settled();
  openFromList(page, "Sort a list");
  await page.settled();
  assert.equal(loads.length, 3);
  loads[1]?.resolve(failure());
  await page.settled();
  assert.equal(page.window.location.hash, "#s1");
  assert.equal(page.get("#composer-status").textContent, "");
  loads[2]?.resolve(first);
  await page.settled();
  assert.equal(openTitle(page), "Sort a list");
  assert.equal(page.get("#thread .message.user .body").textContent, "Sort a list");
});

test("a refresh that fails keeps the open session and your draft, and a later one recovers", async (t) => {
  const session = makeSession({ folder: "/work/app", messages: [question] });
  const { server, route } = unsteadyRoute(session);
  const page = await openDashboard(t, {
    status,
    sessions: [session],
    hash: "s1",
    routes: {
      "GET /api/sessions/s1": route,
      "POST /api/sessions/s1/messages": () => ({ ok: true }),
    },
  });
  promptBox(page).value = "Now reverse it";

  server.down = true;
  session.messages.push(answer);
  session.updatedAt = 2;
  await pollSessions(page);
  assert.equal(page.get("#composer-status").textContent, "Restarting");
  assert.equal(page.window.location.hash, "#s1");
  assert.equal(openTitle(page), "Sort a list");
  assert.equal(page.get("#thread .message.user .body").textContent, "Sort a list");
  assert.equal(page.get("#folder").title, "/work/app");
  assert.equal(promptBox(page).value, "Now reverse it");

  server.down = false;
  await pollSessions(page);
  assert.equal(page.get("#thread .message.assistant .body").textContent?.trim(), "Use sort().");

  page.get("#send").click();
  await page.settled();
  assert.deepEqual(page.posted("/api/sessions"), [], "the draft goes to the open session");
  assert.equal(page.posted("/api/sessions/s1/messages").length, 1);
});

/** A page whose two background refreshes, the session list and the usage panel, can each fail. */
async function openUnsteadyPage(t: TestContext, session: Session) {
  const failing: { sessions?: string; status?: string; send?: string } = {};
  const answer = (error: string | undefined, body: unknown) => {
    if (error) throw new TypeError(error);
    return body;
  };
  const page = await openDashboard(t, {
    status,
    sessions: [session],
    hash: "s1",
    routes: {
      "GET /api/sessions": () => answer(failing.sessions, { sessions: [session] }),
      "GET /api/status": () => answer(failing.status, status),
      "POST /api/sessions/s1/messages": () => answer(failing.send, { ok: true }),
    },
  });
  const after = async (ms: number) => {
    mock.timers.tick(ms);
    await page.settled();
    return page.get("#composer-status").textContent;
  };
  return { page, failing, after };
}

test("a failed background refresh's error goes away once that refresh works", async (t) => {
  const { failing, after } = await openUnsteadyPage(t, makeSession());
  failing.sessions = "Failed to fetch";
  assert.equal(await after(3_000), "Failed to fetch");
  delete failing.sessions;
  assert.equal(await after(1_000), "");

  // The session list's refreshes work meanwhile, which says nothing about the usage panel's.
  failing.status = "Usage is unreadable";
  assert.equal(await after(6_000), "Usage is unreadable");
  assert.equal(await after(3_000), "Usage is unreadable");
  delete failing.status;
  assert.equal(await after(7_000), "");
});

test("a refresh that works again leaves a failed prompt's error, even one in the same words", async (t) => {
  const { page, failing, after } = await openUnsteadyPage(t, makeSession());
  failing.sessions = "Failed to fetch";
  failing.send = "Failed to fetch";
  assert.equal(await after(3_000), "Failed to fetch");
  promptBox(page).value = "Now reverse it";
  page.get("#send").click();
  await page.settled();
  assert.equal(await after(1_000), "Failed to fetch", "the refresh fails again after the prompt");
  delete failing.sessions;
  assert.equal(await after(1_000), "Failed to fetch");

  failing.send = "Disk is full";
  page.get("#send").click();
  await page.settled();
  assert.equal(await after(3_000), "Disk is full");
});

test("a read-only session says why again once a failed refresh's error goes away", async (t) => {
  const held = "Autopilot is building this.";
  const session = Object.assign(makeSession(), { held });
  const { failing, after } = await openUnsteadyPage(t, session);
  assert.equal(await after(0), held);
  failing.sessions = "Failed to fetch";
  assert.equal(await after(3_000), "Failed to fetch");
  delete failing.sessions;
  assert.equal(await after(1_000), held);
});

test("a session you just started stays open when its first load fails, and recovers", async (t) => {
  const session = makeSession();
  const sessions: Session[] = [];
  const { server, route } = unsteadyRoute(session);
  const page = await openDashboard(t, {
    status,
    sessions,
    routes: {
      "POST /api/sessions": () => {
        sessions.push(session);
        // The page gets a copy, as it would over the network.
        return structuredClone(session);
      },
      "POST /api/sessions/s1/messages": () => {
        session.messages.push(question, answer);
        session.updatedAt = 2;
        server.down = true;
        return { ok: true };
      },
      "GET /api/sessions/s1": route,
    },
  });
  promptBox(page).value = "Sort a list";
  page.get("#send").click();
  await page.settled();
  assert.equal(page.get("#composer-status").textContent, "Restarting");
  assert.equal(page.window.location.hash, "#s1");
  assert.equal(openTitle(page), "Sort a list");

  server.down = false;
  await pollSessions(page);
  assert.equal(page.get("#thread .message.assistant .body").textContent?.trim(), "Use sort().");
});

test("a session you picked that never loaded falls back to a new chat, with the reason", async (t) => {
  const open = makeSession({ messages: [question] });
  const broken = makeSession({ id: "s2", title: "Name a boat" });
  const { server, route } = unsteadyRoute(broken);
  server.down = true;
  const page = await openDashboard(t, {
    status,
    sessions: [open, broken],
    hash: "s1",
    routes: { "GET /api/sessions/s2": route },
  });
  openFromList(page, "Name a boat");
  await page.settled();
  assert.equal(page.get("#composer-status").textContent, "Restarting");
  assert.equal(page.window.location.hash, "");
  assert.deepEqual(page.all("#thread .message"), []);
  assert.deepEqual(page.all("#session-list .session-row.active"), []);
});

test("the Autopilot panel and its tab say when damage paused it, and stop once you resume", async (t) => {
  const kept = "/data/autopilot.json.damaged-1";
  let view: AutopilotView = {
    ...IDLE_AUTOPILOT,
    enabled: true,
    paused: true,
    pausedByDamage: true,
    damage: { lost: "all", unkept: false, kept },
  };
  const page = await openDashboard(t, {
    status,
    routes: {
      "GET /api/autopilot": () => view,
      "POST /api/autopilot/pause": () => (view = { ...view, paused: false, pausedByDamage: false }),
    },
  });
  const tab = () => page.get("#tab-automation").textContent ?? "";
  const panel = () => page.get("#autopilot").textContent ?? "";
  assert.match(panel(), /Paused because its saved state was damaged/);
  assert.ok(panel().includes(`The original file is kept as ${kept}.`));
  assert.match(tab(), /Autopilot is paused because its saved state was damaged/);

  page.get<HTMLButtonElement>('#autopilot [data-focus="pause"]').click();
  await page.settled();
  assert.doesNotMatch(panel(), /Paused/);
  assert.ok(panel().includes(kept), "where the original is stays shown");
  assert.doesNotMatch(tab(), /damaged/);
});
