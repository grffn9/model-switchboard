// The epic page's forms on the real page, against a stubbed server: a draft's, and the charter of
// an app that has started. Both hold text that exists nowhere else until it's saved.

import assert from "node:assert/strict";
import { mock, test, type TestContext } from "node:test";
import type { AppEntry, AppQuestion, AppsView } from "../src/orchestrator.ts";
import {
  assertFocused,
  type Dashboard,
  openDashboard,
  type Route,
  type Status,
} from "./dashboard.ts";

const status: Status = {
  now: 0,
  accounts: [],
  backends: [],
  benchmarks: null,
  mcp: [],
  recent: [],
};

const SITE = "/work/site";
const CHARTER = "Plans trips.";

function makeApp(overrides: Partial<AppEntry> = {}): AppEntry {
  return {
    id: "trips",
    name: "Trips",
    folder: "/apps/trips",
    repo: null,
    url: null,
    base: "main",
    step: "draft",
    paused: false,
    note: "",
    checks: [],
    acceptance: null,
    goals: [],
    maxGoals: 10,
    questions: [],
    decisions: [],
    findings: null,
    failures: 0,
    retryAt: 0,
    sessionId: null,
    createdAt: 1,
    updatedAt: 1,
    charterWaiting: false,
    tokens: null,
    ...overrides,
  };
}

/** What the server has saved. Change it to change what the next request returns. */
interface Saved {
  apps: AppEntry[];
  charter: string;
}

const view = (...apps: AppEntry[]) => ({ folder: "/apps", apps, damage: null });
const refuse = (error: string) => Response.json({ error }, { status: 409 });

/** A dashboard with the epic `id` open, or with none open yet. */
function openEpics(
  t: TestContext,
  saved: Saved,
  routes: Record<string, Route> = {},
  id?: string,
): Promise<Dashboard> {
  return openDashboard(t, {
    status,
    hash: id && `epic/${id}`,
    routes: {
      "GET /api/apps": () => view(...saved.apps),
      "GET /api/apps/repos": () => ({
        repos: [{ name: "site", path: SITE, usedBy: null }],
      }),
      "GET /api/apps/trips/charter": () => ({ charter: saved.charter, waiting: false }),
      ...routes,
    },
  });
}

/** A dashboard with the saved draft Trips open. */
function openDraft(t: TestContext, routes: Record<string, Route> = {}, saved?: Saved) {
  return openEpics(t, saved ?? { apps: [makeApp()], charter: CHARTER }, routes, "trips");
}

/** A dashboard with Trips open once it has started. */
function openStarted(t: TestContext, routes: Record<string, Route> = {}, saved?: Saved) {
  const apps = [makeApp({ step: "build" })];
  return openEpics(t, saved ?? { apps, charter: CHARTER }, routes, "trips");
}

type Box = HTMLInputElement | HTMLTextAreaElement;
const nameBox = (page: Dashboard) => page.get<HTMLInputElement>("#epic-name");
const ideaBox = (page: Dashboard) => page.get<HTMLTextAreaElement>("#epic-idea");
const charterBox = (page: Dashboard) => page.get<HTMLTextAreaElement>("#epic-charter");
const repoMenu = (page: Dashboard) => page.get<HTMLSelectElement>("#epic-repo");
const heading = (page: Dashboard) => page.get("#epic h2").textContent;
const said = (page: Dashboard) => page.get("#epic .epic-status").textContent;

function type(page: Dashboard, box: Box, text: string): void {
  box.value = text;
  box.dispatchEvent(new page.window.Event("input", { bubbles: true }) as unknown as Event);
}

/** The epic page's button with this text. */
function button(page: Dashboard, text: string): HTMLButtonElement {
  const found = page
    .all<HTMLButtonElement>("#epic button")
    .filter((node) => node.textContent === text);
  assert.equal(found.length, 1, `one button says ${text}`);
  return found[0] as HTMLButtonElement;
}

async function press(page: Dashboard, text: string): Promise<void> {
  button(page, text).click();
  await page.settled();
}

/** Whether the draft's fields and buttons are off. Fails if only some are. */
function locked(page: Dashboard): boolean {
  const states = [
    page.get<HTMLFieldSetElement>("#epic .epic-form").disabled,
    ...["Delete draft", "Save draft", "Start"].map((text) => button(page, text).disabled),
  ];
  assert.equal(new Set(states).size, 1, "the form locks as a whole");
  return states[0] as boolean;
}

/** Lets the dashboard's 10-second refresh run. */
async function poll(page: Dashboard): Promise<void> {
  mock.timers.tick(10_000);
  await page.settled();
}

const posts = (page: Dashboard) =>
  page.requests.filter(({ key }) => key.startsWith("POST /api/apps")).map(({ key }) => key);

test("saving a new draft creates it, and saving again changes that one", async (t) => {
  const reply = Promise.withResolvers<unknown>();
  const page = await openEpics(
    t,
    { apps: [], charter: "" },
    {
      "POST /api/apps": () => reply.promise,
      "POST /api/apps/trips/save": () => ({ ...view(makeApp()), id: "trips" }),
    },
  );
  page.get("#new-epic").click();
  await page.settled();
  assert.equal(heading(page), "New epic");
  assert.equal(button(page, "Delete draft").hidden, true, "there's no draft to delete yet");
  type(page, nameBox(page), "Trips");
  type(page, charterBox(page), CHARTER);
  await press(page, "Save draft");
  assert.equal(locked(page), true, "the form is locked while it saves");
  reply.resolve(view(makeApp(), makeApp({ id: "older", name: "Older" })));
  await page.settled();
  assert.deepEqual(page.posted("/api/apps"), [
    { name: "Trips", charter: CHARTER, folder: null, draft: true },
  ]);
  assert.equal(said(page), "Saved.");
  assert.equal(locked(page), false);
  assert.equal(heading(page), "Trips");
  assert.equal(page.window.location.hash, "#epic/trips");
  assert.equal(button(page, "Delete draft").hidden, false);
  assert.match(page.get("#apps").textContent, /Trips.*Older/);

  type(page, charterBox(page), "Plans long trips.");
  await press(page, "Save draft");
  assert.deepEqual(page.posted("/api/apps/trips/save"), [
    {
      name: "Trips",
      charter: "Plans long trips.",
      folder: null,
      was: { name: "Trips", charter: CHARTER, folder: null },
    },
  ]);
  assert.equal(page.posted("/api/apps").length, 1, "it isn't created twice");
});

test("saving a draft sends what it was, and follows it to its new name and repo", async (t) => {
  const moved = makeApp({ id: "journeys", name: "Journeys", folder: SITE, existing: true });
  const page = await openDraft(t, {
    "POST /api/apps/trips/save": () => ({ ...view(moved), id: "journeys" }),
    "POST /api/apps/journeys/save": () => ({ ...view(moved), id: "journeys" }),
  });
  assert.equal(nameBox(page).value, "Trips");
  assert.equal(charterBox(page).value, CHARTER, "the draft's charter is loaded");
  type(page, nameBox(page), "Journeys");
  type(page, charterBox(page), "Plans journeys.");
  page.pick(repoMenu(page), SITE);
  await press(page, "Save draft");
  const changed = { name: "Journeys", charter: "Plans journeys.", folder: SITE };
  assert.deepEqual(page.posted("/api/apps/trips/save"), [
    { ...changed, was: { name: "Trips", charter: CHARTER, folder: null } },
  ]);
  assert.equal(said(page), "Saved.");
  assert.equal(heading(page), "Journeys");
  assert.equal(page.window.location.hash, "#epic/journeys");

  await press(page, "Save draft");
  assert.deepEqual(page.posted("/api/apps/journeys/save"), [{ ...changed, was: changed }]);
});

test("starting a draft saves it first, then shows the app's page", async (t) => {
  const page = await openDraft(t, {
    "POST /api/apps/trips/save": () => ({ ...view(makeApp()), id: "trips" }),
    "POST /api/apps/trips/start": () => view(makeApp({ step: "create", note: "Making the repo" })),
  });
  type(page, charterBox(page), "Plans long trips.");
  await press(page, "Start");
  assert.deepEqual(posts(page), ["POST /api/apps/trips/save", "POST /api/apps/trips/start"]);
  assert.equal(
    (page.posted("/api/apps/trips/save")[0] as { charter: string }).charter,
    "Plans long trips.",
  );
  assert.equal(page.all("#epic-name").length, 0, "the draft's form is gone");
  assert.equal(page.get("#epic [aria-current=step]").textContent, "2Repo");
  assert.match(page.get("#epic").textContent, /Making the repo/);
  assertFocused(page, page.get("#epic h2"), "the app's name has focus");
});

test("a model writes the charter from what you asked, and it loads once it's done", async (t) => {
  const saved = { apps: [makeApp()], charter: "" };
  const page = await openDraft(
    t,
    {
      "POST /api/apps/trips/save": () => ({ ...view(makeApp()), id: "trips" }),
      "POST /api/apps/trips/write": () => {
        saved.apps = [makeApp({ writing: true, note: "A model is writing the charter" })];
        return view(...saved.apps);
      },
    },
    saved,
  );
  type(page, ideaBox(page), "A trip planner");
  await press(page, "Write the charter");
  assert.deepEqual(posts(page), ["POST /api/apps/trips/save", "POST /api/apps/trips/write"]);
  assert.deepEqual(page.posted("/api/apps/trips/write"), [{ idea: "A trip planner" }]);
  assert.equal(page.get("#epic .epic-writing").textContent, "A model is writing the charter");
  assert.equal(locked(page), true, "the draft can't be edited meanwhile");
  assert.equal(ideaBox(page).value, "A trip planner", "the idea stays until it's in the charter");

  saved.apps = [makeApp({ note: "Haiku wrote the charter." })];
  saved.charter = CHARTER;
  await poll(page);
  assert.equal(charterBox(page).value, CHARTER);
  assert.equal(ideaBox(page).value, "", "what you asked for is in the charter now");
  assert.equal(page.get("#epic .epic-writing").textContent, "Haiku wrote the charter.");
  assert.equal(button(page, "Revise the charter").disabled, false);
  assert.equal(locked(page), false);

  await press(page, "Save draft");
  assert.deepEqual(
    (page.posted("/api/apps/trips/save").at(-1) as { was: unknown }).was,
    { name: "Trips", charter: CHARTER, folder: null },
    "the next save is of the charter that loaded",
  );
});

test("when no charter could be written, what you asked for is kept", async (t) => {
  const saved = { apps: [makeApp({ writing: true })], charter: "" };
  const page = await openDraft(t, {}, saved);
  assert.equal(locked(page), true, "a draft opened while a model writes is locked");
  type(page, ideaBox(page), "A trip planner");
  saved.apps = [makeApp({ note: "The charter wasn't written: no model could" })];
  await poll(page);
  assert.equal(ideaBox(page).value, "A trip planner");
  assert.match(page.get("#epic .epic-writing").textContent, /wasn't written/);
  assert.equal(locked(page), false);
});

test("a charter written in another tab doesn't replace what you typed", async (t) => {
  const saved = { apps: [makeApp()], charter: CHARTER };
  const page = await openDraft(t, {}, saved);
  type(page, charterBox(page), "My own charter.");
  saved.apps = [makeApp({ writing: true })];
  await poll(page);
  assert.equal(locked(page), true);
  saved.apps = [makeApp({ note: "Haiku wrote the charter." })];
  saved.charter = "Haiku's charter.";
  await poll(page);
  assert.equal(charterBox(page).value, "My own charter.");
  assert.equal(locked(page), false);
});

test("a charter asked for in another tab leaves an idea you haven't sent", async (t) => {
  const saved = { apps: [makeApp()], charter: "" };
  const page = await openDraft(t, {}, saved);
  type(page, ideaBox(page), "Add maps");
  saved.apps = [makeApp({ writing: true })];
  await poll(page);
  saved.apps = [makeApp({ note: "Haiku wrote the charter." })];
  saved.charter = CHARTER;
  await poll(page);
  assert.equal(charterBox(page).value, CHARTER, "the other tab's charter loads");
  assert.equal(ideaBox(page).value, "Add maps");
});

test("an idea that couldn't be written stays when another tab's charter loads", async (t) => {
  const saved = { apps: [makeApp()], charter: "" };
  const page = await openDraft(
    t,
    {
      "POST /api/apps/trips/save": () => ({ ...view(makeApp()), id: "trips" }),
      "POST /api/apps/trips/write": () => view(makeApp({ writing: true })),
    },
    saved,
  );
  type(page, ideaBox(page), "Add maps");
  await press(page, "Write the charter");
  saved.apps = [makeApp({ note: "The charter wasn't written: no model could" })];
  await poll(page);
  saved.apps = [makeApp({ writing: true })];
  await poll(page);
  saved.apps = [makeApp({ note: "Haiku wrote the charter." })];
  saved.charter = CHARTER;
  await poll(page);
  assert.equal(charterBox(page).value, CHARTER, "the other tab's charter loads");
  assert.equal(ideaBox(page).value, "Add maps", "this charter wasn't written from it");
});

test("the form stays locked until a finished charter has loaded", async (t) => {
  const reply = Promise.withResolvers<unknown>();
  const saved = { apps: [makeApp({ writing: true })], charter: "" };
  const page = await openDraft(t, { "GET /api/apps/trips/charter": () => reply.promise }, saved);
  saved.apps = [makeApp()];
  await poll(page);
  assert.equal(locked(page), true, "anything typed now would be replaced");
  reply.resolve({ charter: CHARTER });
  await page.settled();
  assert.equal(charterBox(page).value, CHARTER);
  assert.equal(locked(page), false);
});

test("a finished charter that can't be loaded says so, and unlocks the form", async (t) => {
  const saved = { apps: [makeApp({ writing: true })], charter: "" };
  const page = await openDraft(
    t,
    { "GET /api/apps/trips/charter": () => refuse("Couldn't read the charter") },
    saved,
  );
  type(page, ideaBox(page), "A trip planner");
  saved.apps = [makeApp()];
  await poll(page);
  assert.equal(said(page), "Couldn't read the charter");
  assert.equal(ideaBox(page).value, "A trip planner");
  assert.equal(locked(page), false);
});

test("deleting a draft asks first, then takes it off the list and closes the page", async (t) => {
  const page = await openDraft(t, { "POST /api/apps/trips/remove": () => view() });
  type(page, charterBox(page), "Unsaved.");
  await press(page, "Delete draft");
  assert.deepEqual(page.asked, ["Delete the draft of Trips? Its charter isn't kept elsewhere."]);
  assert.deepEqual(posts(page), [], "Cancel deletes nothing");
  assert.equal(charterBox(page).value, "Unsaved.");
  assert.equal(locked(page), false);

  page.confirmAnswer = true;
  await press(page, "Delete draft");
  assert.deepEqual(page.posted("/api/apps/trips/remove"), [{}]);
  assert.equal(page.get("#epic").hidden, true);
  assert.equal(page.get("#chat").hidden, false);
  assert.equal(page.window.location.hash, "");
  assert.match(page.get("#apps").textContent, /No epics yet/);
});

for (const { press: text, fails } of [
  { press: "Save draft", fails: "save" },
  { press: "Start", fails: "save" },
  { press: "Start", fails: "start" },
  { press: "Revise the charter", fails: "save" },
  { press: "Revise the charter", fails: "write" },
  { press: "Delete draft", fails: "remove" },
]) {
  test(`${text} keeps what you typed when the ${fails} request fails`, async (t) => {
    const reply = Promise.withResolvers<Response>();
    const page = await openDraft(t, {
      "POST /api/apps/trips/save": () => ({ ...view(makeApp()), id: "trips" }),
      [`POST /api/apps/trips/${fails}`]: () => reply.promise,
    });
    page.confirmAnswer = true;
    type(page, nameBox(page), "Trips 2");
    type(page, ideaBox(page), "Add maps");
    type(page, charterBox(page), "Plans long trips.");
    page.pick(repoMenu(page), SITE);
    await press(page, text);
    assert.equal(locked(page), true, "the form is locked while it's sent");
    reply.resolve(refuse("It didn't work"));
    await page.settled();
    assert.equal(posts(page).at(-1), `POST /api/apps/trips/${fails}`, "nothing follows a failure");
    assert.equal(said(page), "It didn't work");
    assert.equal(locked(page), false);
    assert.equal(page.get("#epic").hidden, false);
    assert.equal(nameBox(page).value, "Trips 2");
    assert.equal(ideaBox(page).value, "Add maps");
    assert.equal(charterBox(page).value, "Plans long trips.");
    assert.equal(repoMenu(page).value, SITE);
  });
}

test("a new draft that can't be saved keeps what you typed, and is still new", async (t) => {
  const page = await openEpics(
    t,
    { apps: [], charter: "" },
    { "POST /api/apps": () => refuse("That name is taken") },
  );
  page.get("#new-epic").click();
  await page.settled();
  type(page, nameBox(page), "Trips");
  type(page, charterBox(page), CHARTER);
  await press(page, "Save draft");
  assert.equal(said(page), "That name is taken");
  assert.equal(locked(page), false);
  assert.equal(nameBox(page).value, "Trips");
  assert.equal(charterBox(page).value, CHARTER);
  await press(page, "Save draft");
  assert.equal(page.posted("/api/apps").length, 2, "trying again creates it");
});

test("a draft says what's missing, and sends nothing", async (t) => {
  const page = await openEpics(t, { apps: [], charter: "" });
  page.get("#new-epic").click();
  await page.settled();
  for (const [text, missing] of [
    ["Save draft", "Give the epic a name first"],
    ["Write the charter", "Say what you want built first"],
    ["Start", "Write the charter first"],
  ] as const) {
    await press(page, text);
    assert.equal(said(page), missing);
    assert.equal(locked(page), false);
  }
  assert.deepEqual(posts(page), []);
});

const charterText = (page: Dashboard) => page.get("#epic .epic-charter-text");
const editForm = (page: Dashboard) => page.get<HTMLFormElement>("#epic .epic-edit");
const editBox = (page: Dashboard) => page.get<HTMLTextAreaElement>("#epic .epic-edit textarea");
const editSaid = (page: Dashboard) => page.get("#epic .epic-edit .epic-status").textContent;

test("saving a started app's charter sends the edit and what it was, then shows it", async (t) => {
  const saved = { apps: [makeApp({ step: "build" })], charter: CHARTER };
  const page = await openStarted(
    t,
    {
      "POST /api/apps/trips/charter": (body) => {
        saved.charter = (body as { charter: string }).charter;
        saved.apps = [makeApp({ step: "build", charterWaiting: true })];
        return view(...saved.apps);
      },
    },
    saved,
  );
  assert.equal(charterText(page).textContent, CHARTER);
  saved.charter = "Plans trips, by train.";
  await press(page, "Edit");
  assert.equal(editForm(page).hidden, false);
  assert.equal(charterText(page).hidden, true);
  assert.equal(
    editBox(page).value,
    "Plans trips, by train.",
    "an edit starts from it as it is now",
  );
  assertFocused(page, editBox(page), "the charter's box has focus");
  type(page, editBox(page), "Plans long trips.");
  await press(page, "Save");
  assert.deepEqual(page.posted("/api/apps/trips/charter"), [
    { charter: "Plans long trips.", was: "Plans trips, by train." },
  ]);
  assert.equal(editForm(page).hidden, true);
  assert.equal(charterText(page).hidden, false);
  assert.equal(charterText(page).textContent, "Plans long trips.");
  assert.match(page.get("#epic").textContent, /Your edit goes into the repo before the app's next/);
  assertFocused(page, button(page, "Edit"), "Edit has focus again");
});

test("cancelling an edit of the charter sends nothing and drops it", async (t) => {
  const page = await openStarted(t);
  await press(page, "Edit");
  type(page, editBox(page), "Not this.");
  await press(page, "Cancel");
  assert.deepEqual(posts(page), []);
  assert.equal(editForm(page).hidden, true);
  assert.equal(charterText(page).hidden, false);
  assert.equal(charterText(page).textContent, CHARTER);
  assertFocused(page, button(page, "Edit"), "Edit has focus again");
  await press(page, "Edit");
  assert.equal(editBox(page).value, CHARTER, "the next edit starts from the charter");
});

test("a charter edit that can't be saved stays open with what you typed", async (t) => {
  const reply = Promise.withResolvers<Response>();
  const page = await openStarted(t, { "POST /api/apps/trips/charter": () => reply.promise });
  await press(page, "Edit");
  type(page, editBox(page), "Plans long trips.");
  await press(page, "Save");
  assert.equal(button(page, "Save").disabled, true, "a second press can't send it twice");
  assert.equal(editBox(page).readOnly, true, "anything typed now would be lost once it's saved");
  reply.resolve(refuse("The charter changed while you were editing it"));
  await page.settled();
  assert.equal(editSaid(page), "The charter changed while you were editing it");
  assert.equal(editForm(page).hidden, false);
  assert.equal(editBox(page).value, "Plans long trips.");
  assert.equal(editBox(page).readOnly, false);
  assert.equal(button(page, "Save").disabled, false);
});

test("a charter that changes elsewhere leaves an edit under way alone", async (t) => {
  const saved = { apps: [makeApp({ step: "build" })], charter: CHARTER };
  const page = await openStarted(
    t,
    { "POST /api/apps/trips/charter": () => refuse("It changed") },
    saved,
  );
  await press(page, "Edit");
  type(page, editBox(page), "Plans long trips.");
  saved.apps = [makeApp({ step: "plan" })];
  saved.charter = "Changed on GitHub.";
  await poll(page);
  assert.equal(editBox(page).value, "Plans long trips.");
  await press(page, "Save");
  assert.deepEqual(
    page.posted("/api/apps/trips/charter"),
    [{ charter: "Plans long trips.", was: CHARTER }],
    "the server is told which charter was edited, so it can refuse",
  );
});

/** A dashboard with Trips open and waiting for an answer, and another app, Costs, in the panel. */
function openAsking(t: TestContext) {
  const question = {
    id: "currency",
    text: "Which currency are costs shown in?",
    kind: "charter" as const,
    blocking: true,
    issue: null,
    answered: false,
    askedAt: 0,
    advice: null,
  };
  const apps = [
    makeApp({ step: "build", questions: [question] }),
    makeApp({ id: "costs", name: "Costs", folder: "/apps/costs", step: "build" }),
  ];
  const routes = { "GET /api/apps/costs/charter": () => ({ charter: "Adds up.", waiting: false }) };
  return openStarted(t, routes, { apps, charter: CHARTER });
}

const answerBox = (page: Dashboard) => page.get<HTMLTextAreaElement>("#epic .app-answer");

async function openFromPanel(page: Dashboard, selector: string): Promise<void> {
  page.get(selector).click();
  await page.settled();
}

test("opening another epic asks before an unsent answer is lost, and Cancel keeps it", async (t) => {
  const page = await openAsking(t);
  type(page, answerBox(page), "Euros");
  for (const selector of ['#apps [aria-label="Open Costs"]', "#new-epic"]) {
    page.asked.length = 0;
    await openFromPanel(page, selector);
    assert.deepEqual(page.asked, ["Leave without sending your answer?"]);
    assert.equal(heading(page), "Trips");
    assert.equal(answerBox(page).value, "Euros", "Cancel keeps the text");
  }

  page.asked.length = 0;
  await press(page, "Close");
  await openFromPanel(page, '#apps [aria-label="Open Trips"]');
  assert.deepEqual(page.asked, [], "closing the page and coming back to it loses nothing");
  assert.equal(answerBox(page).value, "Euros");

  page.confirmAnswer = true;
  await openFromPanel(page, '#apps [aria-label="Open Costs"]');
  assert.equal(page.asked.length, 1);
  assert.equal(heading(page), "Costs", "OK leaves");
});

test("opening another epic asks nothing when the page's answer box is empty", async (t) => {
  const page = await openAsking(t);
  type(page, answerBox(page), "  \n");
  // The panel stays when the page changes, so what's typed there isn't lost.
  const inPanel = page.get<HTMLTextAreaElement>("#apps .app-answer");
  type(page, inPanel, "Euros");
  await openFromPanel(page, '#apps [aria-label="Open Costs"]');
  assert.deepEqual(page.asked, []);
  assert.equal(heading(page), "Costs");
  assert.equal(page.get<HTMLTextAreaElement>("#apps .app-answer").value, "Euros");
});

test("opening another epic still asks about a charter edit", async (t) => {
  const page = await openAsking(t);
  await press(page, "Edit");
  type(page, editBox(page), "Plans long trips.");
  await openFromPanel(page, "#new-epic");
  assert.deepEqual(page.asked, ["Leave without saving your changes?"]);
  assert.equal(editBox(page).value, "Plans long trips.");
});

/** A question for you, laid out as options with "Yes" recommended unless `advice` says otherwise. */
function makeQuestion(id: string, overrides: Partial<AppQuestion> = {}): AppQuestion {
  return {
    id,
    text: `What about ${id}?`,
    kind: "charter",
    blocking: true,
    issue: null,
    answered: false,
    askedAt: 0,
    advice: {
      decision: `Whether to have ${id}`,
      options: [
        { label: "Yes", detail: "" },
        { label: "No", detail: "" },
      ],
      recommended: 0,
      why: "Travelers ask for it.",
      by: "Claude",
    },
    ...overrides,
  };
}

/** Trips open and asking these questions, beside another app. Each answer waits for `reply`. */
async function openAnswering(
  t: TestContext,
  questions: AppQuestion[],
  reply: () => Promise<unknown> | undefined = () => undefined,
) {
  const costs = makeApp({ id: "costs", name: "Costs", folder: "/apps/costs", step: "build" });
  const saved = { apps: [makeApp({ step: "build", questions }), costs], charter: CHARTER };
  const answer: Route = async (body) => {
    const refused = await reply();
    if (refused) return refused;
    const { question } = body as { question: string };
    questions = questions.map((q) => (q.id === question ? { ...q, answered: true } : q));
    saved.apps = [makeApp({ step: "build", questions }), costs];
    return view(...saved.apps);
  };
  return openStarted(t, { "POST /api/apps/trips/answer": answer }, saved);
}

/** The control in the panel or on the page with this key, which redraws know it by. */
const control = (page: Dashboard, key: string) => page.get(`[data-focus="${key}"]`);

/** Presses the control that has focus, as Enter does. */
async function enter(page: Dashboard, node: HTMLElement): Promise<void> {
  node.focus();
  node.click();
  await page.settled();
}

test("accepting an answer in the panel moves focus to the next question, then the app", async (t) => {
  const page = await openAnswering(
    t,
    ["maps", "sharing", "photos"].map((id) => makeQuestion(id)),
  );
  await enter(page, control(page, "rail:q:sharing"));
  assertFocused(page, control(page, "rail:options:photos"), "the question that took its place");
  await enter(page, control(page, "rail:q:photos"));
  assertFocused(page, control(page, "rail:options:maps"), "the one left");
  await enter(page, control(page, "rail:q:maps"));
  assertFocused(page, page.get('#apps [aria-label="Open Trips"]'), "none are left");
  assert.equal(page.posted("/api/apps/trips/answer").length, 3);
});

for (const { where, place, last } of [
  { where: "in the panel", place: "rail", last: "rail:open:trips" },
  { where: "on the app's page", place: "page", last: "page:close:trips" },
]) {
  test(`typing an answer ${where} moves focus to the next answer box, then the app`, async (t) => {
    const questions = ["maps", "sharing"].map((id) => makeQuestion(id, { advice: null }));
    const page = await openAnswering(t, questions);
    const answer = async (id: string) => {
      const box = control(page, `${place}:a:${id}`) as HTMLTextAreaElement;
      type(page, box, "Later");
      await enter(page, page.get("button", box.parentElement as HTMLElement));
    };
    await answer("maps");
    assertFocused(page, control(page, `${place}:a:sharing`), "the next question's box");
    await answer("sharing");
    assertFocused(page, control(page, last), "a control of the same app");
    assert.deepEqual(page.posted("/api/apps/trips/answer"), [
      { question: "maps", answer: "Later" },
      { question: "sharing", answer: "Later" },
    ]);
  });
}

test("picking an option on the app's page moves focus to the next answer box", async (t) => {
  const page = await openAnswering(t, [makeQuestion("maps"), makeQuestion("sharing")]);
  await enter(page, page.all("#epic .app-choice button[type=submit]")[0] as HTMLElement);
  assertFocused(page, control(page, "page:a:sharing"), "Enter there can't send an answer");
});

for (const { to, selector } of [
  { to: "the message box", selector: "#prompt" },
  { to: "another app", selector: '#apps [aria-label="Open Costs"]' },
]) {
  test(`focus you moved to ${to} while an answer was sent stays there`, async (t) => {
    const reply = Promise.withResolvers<undefined>();
    const page = await openAnswering(t, [makeQuestion("maps")], () => reply.promise);
    await enter(page, control(page, "rail:q:maps"));
    page.get(selector).focus();
    reply.resolve(undefined);
    await page.settled();
    assert.equal(page.all('[data-focus="rail:q:maps"]').length, 0, "the answer went through");
    assertFocused(page, page.get(selector), "it isn't taken from you");
  });
}

for (const { how, advice } of [
  { how: "accepted", advice: undefined },
  { how: "typed", advice: null },
]) {
  test(`when an answer you ${how} can't be sent, focus goes back to its button`, async (t) => {
    const reply = Promise.withResolvers<unknown>();
    const question = makeQuestion("maps", advice === null ? { advice } : {});
    const page = await openAnswering(t, [question], () => reply.promise);
    const button = page.get("#apps .app-question button:not([data-focus*=options])");
    if (advice === null) type(page, control(page, "rail:a:maps") as HTMLTextAreaElement, "Later");
    await enter(page, button);
    // Browsers take focus off a button that's turned off. happy-dom leaves it there.
    button.blur();
    reply.resolve(refuse("Restarting"));
    await page.settled();
    assert.match(page.get("#epic").textContent, /Restarting/);
    assertFocused(page, button, "you can try again");
  });
}

test("the Apps panel says when saved apps were left out, with apps listed or none", async (t) => {
  let damage: AppsView["damage"] = { lost: 1, unkept: true, kept: null };
  const saved: Saved = { apps: [], charter: CHARTER };
  const page = await openEpics(t, saved, {
    "GET /api/apps": () => ({ ...view(...saved.apps), damage }),
  });
  const panel = () => page.get("#apps").textContent ?? "";
  assert.match(panel(), /^1 saved app was damaged and left out\..*No epics yet/);

  damage = { ...damage, unkept: false, kept: "/data/apps.json.damaged-1" };
  saved.apps = [makeApp()];
  await poll(page);
  assert.match(panel(), /kept as \/data\/apps\.json\.damaged-1\..*Trips/);

  damage = null;
  await poll(page);
  assert.doesNotMatch(panel(), /damaged/);
});
