import assert from "node:assert/strict";
import { test } from "node:test";
import { groupSessions, newSessionLabel } from "../public/sidebar.js";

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
