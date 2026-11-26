import assert from "node:assert/strict";
import { test } from "node:test";
import { filterSessions, groupSessions, newSessionLabel } from "../public/sidebar.js";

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
