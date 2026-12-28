// Runs public/app.js on public/index.html, to check that the sidebar's session actions reach the
// server for the right session. What the list shows is tested in sidebar.test.ts.

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import type { Session } from "../src/sessions.ts";
import {
  assertDifferentElement,
  assertFocused,
  assertSameElement,
  type Dashboard,
  openDashboard,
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

function makeSession(id: string, title: string, overrides: Partial<Session> = {}): Session {
  return {
    id,
    title,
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

/** The sessions s1 to s3, as the server has saved them. */
function threeSessions(): Session[] {
  return [
    makeSession("s1", "Sort a list"),
    makeSession("s2", "Plan a trip"),
    makeSession("s3", "Fix the build"),
  ];
}

const item = (page: Dashboard, id: string) =>
  page.get(`#session-list .session-item[data-id="${id}"]`);
const row = (page: Dashboard, id: string) => page.get(".session-row", item(page, id));

/** The titles the sidebar lists, in order. */
const titles = (page: Dashboard) =>
  page.all("#session-list .session-title").map((title) => title.textContent);

/** Right-clicks a session's row, and returns the menu that opens. */
function rightClick(page: Dashboard, id: string) {
  const event = new page.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true });
  row(page, id).dispatchEvent(event as unknown as Event);
  const menu = page.get("#session-menu");
  assert.ok(menu.matches(":popover-open"), "the menu is open");
  return menu;
}

function menuItem(page: Dashboard, menu: HTMLElement, label: string) {
  const found = page.all<HTMLButtonElement>(".menu-item", menu).find((button) => {
    return button.textContent === label;
  });
  assert.ok(found, `the menu has ${label}`);
  return found;
}

/** A route that removes the deleted session from what the server has saved. */
function deleteRoute(sessions: Session[], id: string, deleted: string[]) {
  return () => {
    deleted.push(id);
    sessions.splice(
      sessions.findIndex((session) => session.id === id),
      1,
    );
    return { ok: true };
  };
}

test("a session's × deletes that session once you confirm, and nothing if you cancel", async (t) => {
  const sessions = threeSessions();
  const deleted: string[] = [];
  const page = await openDashboard(t, {
    status,
    sessions,
    routes: { "DELETE /api/sessions/s2": deleteRoute(sessions, "s2", deleted) },
  });
  const remove = page.get('#session-list [aria-label="Delete Plan a trip"]');

  remove.click();
  await page.settled();
  assert.deepEqual(page.asked, ['Delete "Plan a trip"? Its saved transcript is removed.']);
  assert.deepEqual(deleted, []);
  assert.deepEqual(titles(page), ["Sort a list", "Plan a trip", "Fix the build"]);

  page.confirmAnswer = true;
  remove.click();
  await page.settled();
  assert.equal(page.asked.length, 2);
  assert.deepEqual(deleted, ["s2"]);
  assert.deepEqual(titles(page), ["Sort a list", "Fix the build"]);
});

test("Delete in a session's right-click menu deletes that session once you confirm", async (t) => {
  const sessions = threeSessions();
  const deleted: string[] = [];
  const page = await openDashboard(t, {
    status,
    sessions,
    routes: { "DELETE /api/sessions/s3": deleteRoute(sessions, "s3", deleted) },
  });
  page.confirmAnswer = true;
  menuItem(page, rightClick(page, "s3"), "Delete").click();
  await page.settled();
  assert.deepEqual(page.asked, ['Delete "Fix the build"? Its saved transcript is removed.']);
  assert.deepEqual(deleted, ["s3"]);
  assert.deepEqual(titles(page), ["Sort a list", "Plan a trip"]);
});

test("Select deletes the ticked sessions together once you confirm, and nothing if you cancel", async (t) => {
  const sessions = threeSessions();
  const page = await openDashboard(t, {
    status,
    sessions,
    routes: {
      "POST /api/sessions/delete": (body) => {
        const { ids } = body as { ids: string[] };
        sessions.splice(0, sessions.length, ...sessions.filter(({ id }) => !ids.includes(id)));
        return { ok: true };
      },
    },
  });
  page.get("#select-sessions").click();
  assert.equal(page.get("#select-bar").hidden, false);
  // Ticked out of order, to show the ids aren't simply the order of the clicks.
  row(page, "s3").click();
  row(page, "s1").click();
  assert.deepEqual(
    ["s1", "s2", "s3"].map((id) => row(page, id).getAttribute("aria-checked")),
    ["true", "false", "true"],
  );
  assert.equal(page.get("#select-count").textContent, "2 selected");

  page.get("#delete-selected").click();
  await page.settled();
  assert.deepEqual(page.asked, ["Delete 2 sessions? Their saved transcripts are removed."]);
  assert.deepEqual(page.posted("/api/sessions/delete"), []);
  assert.equal(page.get("#select-count").textContent, "2 selected", "the ticks are kept");

  page.confirmAnswer = true;
  page.get("#delete-selected").click();
  await page.settled();
  assert.deepEqual(page.posted("/api/sessions/delete"), [{ ids: ["s1", "s3"] }]);
  assert.deepEqual(titles(page), ["Plan a trip"]);
  assert.equal(page.get("#select-bar").hidden, true);
  assertFocused(page, page.get("#select-sessions"), "focus is on Select");
  assert.equal(page.get("#select-result").textContent, "Deleted 2 sessions");
});

/** Routes that archive and restore sessions together in what the server has saved. */
function bulkArchiveRoutes(sessions: Session[]) {
  const mark = (archived: boolean) => (body: unknown) => {
    const { ids } = body as { ids: string[] };
    for (const session of sessions) if (ids.includes(session.id)) session.archived = archived;
    return { ok: true };
  };
  return { "POST /api/sessions/archive": mark(true), "POST /api/sessions/restore": mark(false) };
}

test("Select archives the ticked sessions together, and restores them in the Archived view", async (t) => {
  const sessions = threeSessions();
  const page = await openDashboard(t, { status, sessions, routes: bulkArchiveRoutes(sessions) });
  const button = page.get<HTMLButtonElement>("#archive-selected");
  page.get("#select-sessions").click();
  assert.deepEqual(
    page.all("#select-bar button").map((each) => each.textContent?.trim()),
    ["Cancel", "All", "Archive", "Delete"],
  );
  assert.equal(button.disabled, true, "there is nothing to archive until a row is ticked");
  row(page, "s1").click();
  row(page, "s3").click();
  button.click();
  await page.settled();
  assert.deepEqual(page.posted("/api/sessions/archive"), [{ ids: ["s1", "s3"] }]);
  assert.deepEqual(page.asked, [], "archiving can be undone, so it isn't confirmed");
  assert.deepEqual(titles(page), ["Plan a trip"]);
  assert.equal(page.get("#select-bar").hidden, true);
  assert.equal(page.get("#select-result").textContent, "Archived 2 sessions");
  assertFocused(page, page.get("#select-sessions"), "focus is on Select");

  page.get("#archive-toggle").click();
  page.get("#select-sessions").click();
  assert.equal(button.textContent, "Restore");
  row(page, "s3").click();
  button.click();
  await page.settled();
  assert.deepEqual(page.posted("/api/sessions/restore"), [{ ids: ["s3"] }]);
  assert.deepEqual(titles(page), ["Sort a list"]);
  assert.equal(page.get("#select-result").textContent, "Restored 1 session");
});

test("archiving every session on screen closes the open one and leaves focus on New session", async (t) => {
  const sessions = threeSessions();
  const page = await openDashboard(t, {
    status,
    sessions,
    hash: "s2",
    routes: bulkArchiveRoutes(sessions),
  });
  assert.equal(row(page, "s2").getAttribute("aria-current"), "true");
  page.get("#select-sessions").click();
  page.get("#select-all").click();
  page.get("#archive-selected").click();
  await page.settled();
  assert.equal(page.window.location.hash, "", "the archived session is no longer open");
  assert.deepEqual(titles(page), []);
  assert.equal(page.get("#select-result").textContent, "Archived 3 sessions");
  // Select is disabled with nothing to pick, so it can't take focus.
  assertFocused(page, page.get("#new-session"), "focus is on New session");
});

test("a refused bulk archive says why and keeps the ticks", async (t) => {
  const error = "Stop the running sessions before archiving them";
  const page = await openDashboard(t, {
    status,
    sessions: threeSessions(),
    routes: { "POST /api/sessions/archive": () => Response.json({ error }, { status: 409 }) },
  });
  page.get("#select-sessions").click();
  row(page, "s1").click();
  row(page, "s2").click();
  page.get("#archive-selected").click();
  await page.settled();
  assert.equal(page.get("#composer-status").textContent, error);
  assert.equal(page.get("#select-bar").hidden, false);
  assert.equal(page.get("#select-count").textContent, "2 selected");
});

/** Holds Shift and clicks a row: mouse down, then the click. Says if the browser may select text. */
function shiftClick(page: Dashboard, id: string) {
  const options = { bubbles: true, cancelable: true, shiftKey: true };
  const down = new page.window.MouseEvent("mousedown", options);
  const selectsText = row(page, id).dispatchEvent(down as unknown as Event);
  const click = new page.window.MouseEvent("click", options);
  row(page, id).dispatchEvent(click as unknown as Event);
  return { selectsText };
}

const ticked = (page: Dashboard) =>
  page
    .all<HTMLElement>("#session-list .session-item")
    .filter((each) => page.get(".session-row", each).getAttribute("aria-checked") === "true")
    .map((each) => each.dataset.id);

test("Shift-click and Shift+Space tick every session on screen from the last ticked one", async (t) => {
  const sessions = [
    makeSession("s1", "Sort a list"),
    makeSession("s2", "Plan a trip", { status: "running" }),
    makeSession("s3", "Fix the build"),
    makeSession("s4", "Write a poem"),
    makeSession("s5", "Budget chart"),
  ];
  const page = await openDashboard(t, { status, sessions });
  page.get("#select-sessions").click();
  row(page, "s1").click();
  assert.equal(shiftClick(page, "s3").selectsText, false, "no page text is selected");
  assert.deepEqual(ticked(page), ["s1", "s3"], "the running session between them is left out");
  assertFocused(page, row(page, "s3"), "focus is on the row clicked");
  shiftClick(page, "s2");
  assert.deepEqual(ticked(page), ["s1", "s3"], "a running session can't end a range");

  row(page, "s5").focus();
  page.press(row(page, "s5"), " ", { shiftKey: true });
  assert.deepEqual(ticked(page), ["s1", "s3", "s4", "s5"]);
  assertFocused(page, row(page, "s5"), "focus stays on the row");
  shiftClick(page, "s5");
  assert.deepEqual(ticked(page), ["s1", "s3", "s4", "s5"], "Shift never clears a tick");
  row(page, "s5").click();
  assert.deepEqual(ticked(page), ["s1", "s3", "s4"], "a plain click still does");
});

test("a range never starts from a row the filter has hidden", async (t) => {
  const page = await openDashboard(t, { status, sessions: threeSessions() });
  const filter = (text: string) => {
    page.get<HTMLInputElement>("#session-filter").value = text;
    const input = new page.window.Event("input", { bubbles: true });
    page.get("#session-filter").dispatchEvent(input as unknown as Event);
  };
  page.get("#select-sessions").click();
  row(page, "s1").click();
  filter("build");
  filter("");
  shiftClick(page, "s3");
  assert.deepEqual(ticked(page), ["s3"]);
});

test("a running session can't be ticked or deleted", async (t) => {
  const sessions = [
    makeSession("s1", "Sort a list"),
    makeSession("s2", "Plan a trip", { status: "running" }),
  ];
  const page = await openDashboard(t, {
    status,
    sessions,
    routes: { "POST /api/sessions/delete": () => ({ ok: true }) },
  });
  page.confirmAnswer = true;

  const remove = page.get<HTMLButtonElement>('#session-list [aria-label="Delete Plan a trip"]');
  assert.equal(remove.disabled, true);
  assert.equal(remove.title, "Stop this session to delete it");
  remove.click();
  const menu = rightClick(page, "s2");
  assert.deepEqual(
    page
      .all<HTMLButtonElement>(".menu-item", menu)
      .map((button) => [button.textContent, button.disabled]),
    [
      ["Rename", false],
      ["Archive", true],
      ["Delete", true],
    ],
  );
  menuItem(page, menu, "Delete").click();
  menuItem(page, menu, "Archive").click();
  await page.settled();
  assert.deepEqual(page.asked, []);

  page.press(menu, "Escape");
  page.get("#select-sessions").click();
  assert.equal(row(page, "s2").getAttribute("aria-disabled"), "true");
  row(page, "s2").click();
  assert.equal(row(page, "s2").getAttribute("aria-checked"), "false");
  assert.equal(page.get("#select-count").textContent, "0 selected");
  // All ticks every session but the running one.
  page.get("#select-all").click();
  assert.equal(page.get("#select-count").textContent, "1 selected");
  assert.equal(row(page, "s2").getAttribute("aria-checked"), "false");

  page.get("#delete-selected").click();
  await page.settled();
  assert.deepEqual(page.posted("/api/sessions/delete"), [{ ids: ["s1"] }]);
});

/** Opens the title field on session s2 with F2, and types a new title into it. */
async function renameSecond(t: Parameters<typeof openDashboard>[0]) {
  const sessions = threeSessions();
  const list = { down: false };
  const page = await openDashboard(t, {
    status,
    sessions,
    routes: {
      "GET /api/sessions": () => {
        if (list.down) throw new TypeError("Failed to fetch");
        return { sessions };
      },
      "POST /api/sessions/s2/rename": (body) => {
        const [, second] = sessions;
        assert.ok(second);
        second.title = (body as { title: string }).title;
        return { ok: true };
      },
    },
  });
  row(page, "s2").focus();
  page.press(row(page, "s2"), "F2");
  const input = page.get<HTMLInputElement>("#session-list input.session-rename");
  assertSameElement(input.parentElement, item(page, "s2"), "the field is in the session's item");
  assert.equal(input.value, "Plan a trip");
  assertFocused(page, input, "focus is in the field");
  input.value = "  Plan   a  holiday ";
  return { page, input, list };
}

test("renaming saves the new title on Enter", async (t) => {
  const { page, input } = await renameSecond(t);
  page.press(input, "Enter");
  await page.settled();
  assert.deepEqual(page.posted("/api/sessions/s2/rename"), [{ title: "Plan a holiday" }]);
  assert.deepEqual(titles(page), ["Sort a list", "Plan a holiday", "Fix the build"]);
  assert.equal(page.all("#session-list input.session-rename").length, 0);
  assertFocused(page, row(page, "s2"), "focus is back on the row");
});

test("renaming saves the new title on leaving the field", async (t) => {
  const { page } = await renameSecond(t);
  page.get("#prompt").focus();
  await page.settled();
  assert.deepEqual(page.posted("/api/sessions/s2/rename"), [{ title: "Plan a holiday" }]);
  assert.deepEqual(titles(page), ["Sort a list", "Plan a holiday", "Fix the build"]);
  assert.equal(page.all("#session-list input.session-rename").length, 0);
  assertFocused(page, page.get("#prompt"), "focus stays where it went");
});

test("Escape cancels a rename, and leaves the title as it was", async (t) => {
  const { page, input } = await renameSecond(t);
  page.press(input, "Escape");
  await page.settled();
  assert.deepEqual(page.posted("/api/sessions/s2/rename"), []);
  assert.deepEqual(titles(page), ["Sort a list", "Plan a trip", "Fix the build"]);
  assert.equal(page.all("#session-list input.session-rename").length, 0);
  assertFocused(page, row(page, "s2"), "focus is back on the row");
});

for (const key of ["Enter", "Escape"]) {
  test(`the row comes back after ${key} in a rename, even when the list can't be refreshed`, async (t) => {
    const { page, input, list } = await renameSecond(t);
    list.down = true;
    page.press(input, key);
    await page.settled();
    assert.equal(page.all("#session-list input.session-rename").length, 0);
    assert.equal(row(page, "s2").hidden, false);
    assertFocused(page, row(page, "s2"), "focus is back on the row");
    assert.equal(page.get("#composer-status").textContent, "Failed to fetch");

    list.down = false;
    mock.timers.tick(3_000);
    await page.settled();
    const title = key === "Enter" ? "Plan a holiday" : "Plan a trip";
    assert.deepEqual(titles(page), ["Sort a list", title, "Fix the build"]);
  });
}

test("the arrow keys, Home and End move between the items of a session's menu", async (t) => {
  const page = await openDashboard(t, { status, sessions: threeSessions() });
  const menu = rightClick(page, "s2");
  assertFocused(page, menuItem(page, menu, "Rename"), "the menu opens on its first item");

  const moves = [
    ["ArrowDown", "Archive"],
    ["ArrowDown", "Delete"],
    ["ArrowDown", "Rename"],
    ["ArrowUp", "Delete"],
    ["ArrowUp", "Archive"],
    ["Home", "Rename"],
    ["End", "Delete"],
  ] as const;
  for (const [key, label] of moves) {
    page.press(page.document.activeElement as HTMLElement, key);
    assertFocused(page, menuItem(page, menu, label), `${key} moves to ${label}`);
  }
  assert.ok(menu.matches(":popover-open"), "moving leaves the menu open");
});

test("the keys in a running session's menu skip the items it can't use", async (t) => {
  const sessions = [
    makeSession("s1", "Sort a list"),
    makeSession("s2", "Plan a trip", { status: "running" }),
  ];
  const page = await openDashboard(t, { status, sessions });
  const menu = rightClick(page, "s2");
  const rename = menuItem(page, menu, "Rename");
  for (const key of ["ArrowDown", "ArrowUp", "End", "Home"]) {
    page.press(rename, key);
    assertFocused(page, rename, `${key} stays on the one enabled item`);
  }
});

for (const key of ["Escape", "Tab"]) {
  test(`${key} closes a session's menu and returns to the session`, async (t) => {
    const page = await openDashboard(t, { status, sessions: threeSessions() });
    const menu = rightClick(page, "s2");
    page.press(page.document.activeElement as HTMLElement, "ArrowDown");
    page.press(page.document.activeElement as HTMLElement, key);
    assert.equal(menu.matches(":popover-open"), false, "the menu is closed");
    assertFocused(page, row(page, "s2"), "focus is back on the session");
  });
}

test("Archive and Restore in the right-click menu post to the session it was opened on", async (t) => {
  const sessions = threeSessions();
  const archive = (archived: boolean) => () => {
    const [, second] = sessions;
    assert.ok(second);
    second.archived = archived;
    return { ok: true };
  };
  const page = await openDashboard(t, {
    status,
    sessions,
    routes: {
      "POST /api/sessions/s2/archive": archive(true),
      "POST /api/sessions/s2/restore": archive(false),
    },
  });
  const menu = rightClick(page, "s2");
  assert.equal(menu.getAttribute("aria-label"), "Plan a trip");
  menuItem(page, menu, "Archive").click();
  await page.settled();
  assert.deepEqual(page.posted("/api/sessions/s2/archive"), [{}]);
  assert.equal(menu.matches(":popover-open"), false, "picking an item closes the menu");
  assert.equal(page.all("#session-list .menu-open").length, 0);
  assert.deepEqual(titles(page), ["Sort a list", "Fix the build"]);
  assert.equal(page.get("#archive-toggle").textContent, "Archived (1)");

  page.get("#archive-toggle").click();
  assert.deepEqual(titles(page), ["Plan a trip"]);
  const restore = rightClick(page, "s2");
  assert.deepEqual(
    page.all(".menu-item", restore).map((button) => button.textContent),
    ["Rename", "Restore", "Delete"],
  );
  menuItem(page, restore, "Restore").click();
  await page.settled();
  assert.deepEqual(page.posted("/api/sessions/s2/restore"), [{}]);
  assert.deepEqual(page.posted("/api/sessions/s2/archive"), [{}], "nothing more was archived");

  page.get("#archive-toggle").click();
  assert.deepEqual(titles(page), ["Sort a list", "Plan a trip", "Fix the build"]);
});

test("the timed poll redraws the list when a session changes, and leaves it alone when nothing did", async (t) => {
  const sessions = threeSessions();
  let polls = 0;
  const page = await openDashboard(t, {
    status,
    sessions,
    routes: {
      "GET /api/sessions": () => {
        polls += 1;
        return { sessions };
      },
    },
  });
  const loaded = polls;
  const drawn = row(page, "s2");

  mock.timers.tick(3_000);
  await page.settled();
  assert.equal(polls, loaded + 1, "the poll asked for the list");
  assertSameElement(row(page, "s2"), drawn, "the row wasn't redrawn");

  const [, second] = sessions;
  assert.ok(second);
  Object.assign(second, { title: "Plan a holiday", status: "running", updatedAt: 2 });
  mock.timers.tick(3_000);
  await page.settled();
  assert.equal(polls, loaded + 2);
  assertDifferentElement(row(page, "s2"), drawn, "the row was redrawn");
  assert.deepEqual(titles(page), ["Sort a list", "Plan a holiday", "Fix the build"]);
  assert.equal(page.get(".dot", row(page, "s2")).getAttribute("aria-label"), "Running");
});
