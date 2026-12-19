import assert from "node:assert/strict";
import { test } from "node:test";
import {
  deleteManyPrompt,
  filterSessions,
  focusAfterRedraw,
  groupFolder,
  groupSessions,
  keepSelected,
  newSessionLabel,
  selectRange,
  selectableIds,
  sessionsChanged,
  shouldReload,
  visibleSessions,
} from "../public/sidebar.js";

function session(id: string, folder: string | null) {
  return { id, title: id, folder };
}

test("each folder group carries the folder its + starts a session in, and Chats has none", () => {
  const groups = groupSessions([
    session("a", "C:\\dev\\job-scan"),
    session("b", null),
    session("c", "/home/me/dev/finance-app"),
    session("d", "C:\\dev\\job-scan"),
  ]);
  assert.deepEqual(
    groups.map((group) => [group.name, group.folder, group.list.map((entry) => entry.id)]),
    [
      ["job-scan", "C:\\dev\\job-scan", ["a", "d"]],
      ["finance-app", "/home/me/dev/finance-app", ["c"]],
      ["Chats", null, ["b"]],
    ],
  );
});

test("a group's + is named for the folder it starts a session in", () => {
  const [folderGroup, chats] = groupSessions([
    session("a", "C:\\dev\\job-scan"),
    session("b", null),
  ]);
  assert.ok(folderGroup && chats);
  assert.equal(newSessionLabel(folderGroup), "New session in job-scan");
  assert.equal(newSessionLabel(chats), "New chat with no folder");
});

test("same-named folders are told apart by their parent, in the name and the + label", () => {
  const groups = groupSessions([
    session("a", "C:\\dev\\work\\app"),
    session("b", "/home/me/play/app/"),
  ]);
  assert.deepEqual(
    groups.map((group) => group.name),
    ["work/app", "play/app"],
  );
  const [, second] = groups;
  assert.ok(second);
  assert.equal(newSessionLabel(second), "New session in play/app");
});

function listed(title: string, folder: string | null, archived = false) {
  return { id: title, title, folder, archived };
}

const SAVED = [
  listed("Fix login redirect", "C:\\dev\\job-scan"),
  listed("Budget chart", "/home/me/dev/finance-app"),
  listed("Trip ideas", null),
  listed("Old login spike", "C:\\dev\\job-scan", true),
];

function ids(sessions: { id: string }[]) {
  return sessions.map((entry) => entry.id);
}

test("the main list leaves out archived sessions, and the Archived view shows only them", () => {
  assert.deepEqual(ids(filterSessions(SAVED, "", false)), [
    "Fix login redirect",
    "Budget chart",
    "Trip ideas",
  ]);
  assert.deepEqual(ids(filterSessions(SAVED, "", true)), ["Old login spike"]);
});

test("sessions saved before archiving existed count as not archived", () => {
  assert.deepEqual(ids(filterSessions([{ id: "a", title: "a", folder: null }], "", false)), ["a"]);
});

test("the filter matches a session's title or folder name, ignoring case", () => {
  assert.deepEqual(ids(filterSessions(SAVED, "LOGIN", false)), ["Fix login redirect"]);
  assert.deepEqual(ids(filterSessions(SAVED, "finance", false)), ["Budget chart"]);
  assert.deepEqual(ids(filterSessions(SAVED, "login", true)), ["Old login spike"]);
});

test("every word of the filter must match, in the title or the folder name", () => {
  assert.deepEqual(ids(filterSessions(SAVED, "job-scan  fix", false)), ["Fix login redirect"]);
  assert.deepEqual(ids(filterSessions(SAVED, "job-scan budget", false)), []);
});

test("the filter matches a folder's name, not the rest of its path", () => {
  assert.deepEqual(ids(filterSessions(SAVED, "dev", false)), []);
});

// The sidebar's keyboard stops, in order: a folder heading, its +, then each session's row and ×.
const row = (id: string) => ({ kind: "session", id, part: "row" });
const remove = (id: string) => ({ kind: "session", id, part: "delete" });
const head = (id: string) => ({ kind: "group", id, part: "head" });
const add = (id: string) => ({ kind: "group", id, part: "add" });
const BEFORE = [
  head("/home/me/dev/app"),
  add("/home/me/dev/app"),
  row("a"),
  remove("a"),
  row("b"),
  remove("b"),
  head(""),
  add(""),
  row("c"),
  remove("c"),
];

test("after a redraw, focus stays on the same control of the same session or folder", () => {
  for (const stop of BEFORE) assert.deepEqual(focusAfterRedraw(BEFORE, [...BEFORE], stop), stop);
});

test("focus goes to the same session's row when the control it was on is gone", () => {
  // A session that starts running can't be deleted, so its × is no longer focusable.
  const after = BEFORE.filter((stop) => !(stop.id === "b" && stop.part === "delete"));
  assert.deepEqual(focusAfterRedraw(BEFORE, after, remove("b")), row("b"));
});

test("focus goes to a folder's + when its heading can't take focus, as while filtering", () => {
  const after = BEFORE.filter((stop) => stop.part !== "head");
  assert.deepEqual(focusAfterRedraw(BEFORE, after, head("")), add(""));
});

test("when the focused session is deleted, focus moves to the next session", () => {
  const after = BEFORE.filter((stop) => stop.id !== "a");
  assert.deepEqual(focusAfterRedraw(BEFORE, after, remove("a")), row("b"));
});

test("the next session can be in the next folder", () => {
  const after = BEFORE.filter((stop) => stop.id !== "b");
  assert.deepEqual(focusAfterRedraw(BEFORE, after, row("b")), row("c"));
});

test("when the last session is deleted, focus moves to the one before it", () => {
  const after = BEFORE.filter((stop) => stop.id !== "c" && stop.id !== "");
  assert.deepEqual(focusAfterRedraw(BEFORE, after, row("c")), row("b"));
});

test("when a focused folder's last session goes, focus moves to the next folder's heading", () => {
  const after = BEFORE.filter((stop) => !["/home/me/dev/app", "a", "b"].includes(stop.id));
  assert.deepEqual(focusAfterRedraw(BEFORE, after, add("/home/me/dev/app")), head(""));
});

test("with no session or folder left to move to, there is nowhere in the list for focus", () => {
  assert.equal(focusAfterRedraw(BEFORE, [], row("a")), null);
  assert.equal(focusAfterRedraw(BEFORE, [head("")], row("a")), null);
});

test("focus that wasn't on a sidebar control isn't moved", () => {
  assert.equal(focusAfterRedraw(BEFORE, BEFORE, row("elsewhere")), null);
});

test("a poll that returns the same sessions doesn't count as a change", () => {
  const sessions = [
    { id: "a", title: "A", folder: null, status: "idle", unread: false },
    { id: "b", title: "B", folder: "/home/me/dev/app", status: "running", unread: false },
  ];
  assert.equal(sessionsChanged(sessions, structuredClone(sessions)), false);
});

test("a new title, status, unread mark or order counts as a change", () => {
  const before = [
    { id: "a", title: "A", folder: null, status: "idle", unread: false },
    { id: "b", title: "B", folder: null, status: "idle", unread: false },
  ];
  const edit = (index: number, change: object) =>
    before.map((session, at) => (at === index ? { ...session, ...change } : session));
  assert.equal(sessionsChanged(before, edit(0, { title: "A2" })), true);
  assert.equal(sessionsChanged(before, edit(1, { status: "running" })), true);
  assert.equal(sessionsChanged(before, edit(1, { unread: true })), true);
  assert.equal(sessionsChanged(before, [...before].reverse()), true);
  assert.equal(sessionsChanged(before, before.slice(1)), true);
});

// Selecting sessions to delete them together.
function entry(id: string, folder: string | null, status = "idle", archived = false) {
  return { id, title: id, folder, status, archived };
}

const APP = "C:\\dev\\app";
const LISTED = [
  entry("a", APP),
  entry("b", APP, "running"),
  entry("c", null),
  entry("d", null, "idle", true),
];

test("the sessions you can see leave out folded folders, unless the list is filtered", () => {
  assert.deepEqual(ids(visibleSessions(LISTED, "", false, new Set())), ["a", "b", "c"]);
  assert.deepEqual(ids(visibleSessions(LISTED, "", false, new Set([APP]))), ["c"]);
  assert.deepEqual(ids(visibleSessions(LISTED, "", false, new Set([""]))), ["a", "b"]);
  // While filtering every group is open, so a match in a folded one still shows.
  assert.deepEqual(ids(visibleSessions(LISTED, "app", false, new Set([APP]))), ["a", "b"]);
  assert.deepEqual(ids(visibleSessions(LISTED, "", true, new Set())), ["d"]);
});

test("Select all picks every session you can see except running ones", () => {
  assert.deepEqual(selectableIds(visibleSessions(LISTED, "", false, new Set())), ["a", "c"]);
});

test("a selection keeps only sessions still shown and not running", () => {
  const shown = visibleSessions(LISTED, "", false, new Set());
  // "d" is archived, so not in this view; "b" started running; "gone" was deleted elsewhere.
  assert.deepEqual(keepSelected(["c", "b", "d", "gone", "a"], shown), ["c", "a"]);
  assert.deepEqual(keepSelected([], shown), []);
});

// Ranges. The list is newest first, so the groups' sessions are mixed: on screen, "app" holds
// a, c and e, then Chats holds b and d.
const MIXED = [
  entry("a", APP),
  entry("b", null),
  entry("c", APP),
  entry("d", null),
  entry("e", APP),
];

test("a range runs from the last ticked row to this one, in the order on screen", () => {
  assert.deepEqual(selectRange(MIXED, ["c"], "b"), ["c", "e", "b"], "down, across folders");
  assert.deepEqual(selectRange(MIXED, ["b"], "c"), ["b", "e", "c"], "up");
  // "e" was ticked after "a", so it is where the range starts.
  assert.deepEqual(selectRange(MIXED, ["a", "e"], "d"), ["a", "e", "b", "d"]);
});

test("a range ends on the row picked, so the next range carries on from there", () => {
  const first = selectRange(MIXED, ["e"], "a");
  assert.deepEqual(first, ["e", "c", "a"]);
  assert.deepEqual(selectRange(MIXED, first, "c"), ["e", "a", "c"]);
});

test("a range skips running sessions, and can't end on one", () => {
  const list = [entry("a", APP), entry("b", APP, "running"), entry("c", APP)];
  assert.deepEqual(selectRange(list, ["a"], "c"), ["a", "c"]);
  assert.deepEqual(selectRange(list, ["a"], "b"), ["a"]);
  assert.deepEqual(selectRange(list, [], "b"), []);
});

test("with no row ticked, a range is just the row picked", () => {
  assert.deepEqual(selectRange(MIXED, [], "c"), ["c"]);
});

test("a range starts from the last ticked row still on screen, never from one that left it", () => {
  // "gone" was filtered out, folded away or is in the other view.
  assert.deepEqual(selectRange(MIXED, ["a", "gone"], "e"), ["a", "c", "e"]);
  assert.deepEqual(selectRange(MIXED, ["gone"], "e"), ["e"]);
});

test("a range only ever ticks: one ending on a ticked row fills the gap and keeps it ticked", () => {
  assert.deepEqual(selectRange(MIXED, ["e", "a"], "e"), ["a", "c", "e"]);
  assert.deepEqual(selectRange(MIXED, ["c"], "c"), ["c"]);
});

test("deleting one selected session names it, and several are counted", () => {
  assert.equal(
    deleteManyPrompt([{ title: "Budget chart" }]),
    'Delete "Budget chart"? Its saved transcript is removed.',
  );
  assert.equal(
    deleteManyPrompt([{ title: "a" }, { title: "b" }, { title: "c" }]),
    "Delete 3 sessions? Their saved transcripts are removed.",
  );
});

test("an autopilot build is listed under its repo, not its worktree", () => {
  const build = { ...session("build", "/data/worktrees/me-app-12"), group: "/home/me/app" };
  const groups = groupSessions([build, session("mine", "/home/me/app")]);
  assert.deepEqual(
    groups.map((group) => [group.folder, group.list.map((entry) => entry.id)]),
    [["/home/me/app", ["build", "mine"]]],
  );
  assert.deepEqual(ids(filterSessions([build], "app", false)), ["build"]);
  assert.deepEqual(ids(visibleSessions([build], "", false, new Set(["/home/me/app"]))), []);
  assert.equal(groupFolder(build), "/home/me/app");
  assert.equal(groupFolder(session("chat", null)), null);
});

test("the open session reloads when autopilot moves it on and the page isn't following", () => {
  const loaded = { id: "a", status: "idle", updatedAt: 1 };
  const same = { id: "a", status: "idle", updatedAt: 1 };
  assert.equal(shouldReload(same, loaded, false), false);
  assert.equal(shouldReload({ ...same, status: "running" }, loaded, false), true);
  assert.equal(shouldReload({ ...same, updatedAt: 2 }, loaded, false), true);
  assert.equal(shouldReload({ ...same, held: "Over." }, loaded, false), true);
  // The server dropped the latest prompt's attachments, as a restart does.
  assert.equal(shouldReload(same, { ...loaded, attachmentsKept: true }, false), true);
  // Already following, sending or loading it, or another session: nothing to do.
  assert.equal(shouldReload({ ...same, status: "running" }, loaded, true), false);
  assert.equal(shouldReload({ ...same, id: "b", status: "running" }, loaded, false), false);
  assert.equal(shouldReload(undefined, loaded, false), false);
  assert.equal(shouldReload(same, null, false), false);
});
