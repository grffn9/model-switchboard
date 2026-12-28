import assert from "node:assert/strict";
import { test } from "node:test";
import { menuPosition, nextMenuItem, sessionMenuItems } from "../public/menu.js";

const menu = { width: 160, height: 40 };
const view = { width: 800, height: 600 };

test("a menu opens at the pointer when it fits", () => {
  assert.deepEqual(menuPosition({ x: 100, y: 50 }, menu, view), { left: 100, top: 50 });
});

test("a menu opens left of the pointer near the window's right edge", () => {
  assert.deepEqual(menuPosition({ x: 780, y: 50 }, menu, view), { left: 620, top: 50 });
});

test("a menu opens above the pointer near the window's bottom edge", () => {
  assert.deepEqual(menuPosition({ x: 100, y: 590 }, menu, view), { left: 100, top: 550 });
});

test("a menu with no room on either side of the pointer keeps to the window", () => {
  const small = { width: 200, height: 60 };
  assert.deepEqual(menuPosition({ x: 120, y: 30 }, menu, small), { left: 36, top: 16 });
  assert.deepEqual(menuPosition({ x: 10, y: 10 }, { width: 300, height: 90 }, small), {
    left: 4,
    top: 4,
  });
});

test("a session's menu offers Rename, Archive and Delete", () => {
  for (const status of ["idle", "failed"]) {
    assert.deepEqual(sessionMenuItems({ status, archived: false }), [
      { action: "rename", label: "Rename", danger: false, disabled: false, note: "" },
      { action: "archive", label: "Archive", danger: false, disabled: false, note: "" },
      { action: "delete", label: "Delete", danger: true, disabled: false, note: "" },
    ]);
  }
});

test("an archived session's menu offers Restore in place of Archive", () => {
  assert.deepEqual(
    sessionMenuItems({ status: "idle", archived: true }).map((entry) => entry.action),
    ["rename", "restore", "delete"],
  );
  assert.equal(sessionMenuItems({ status: "idle", archived: true })[1]?.label, "Restore");
});

test("a running session can be renamed, but not archived or deleted until it is stopped", () => {
  assert.deepEqual(sessionMenuItems({ status: "running", archived: false }), [
    { action: "rename", label: "Rename", danger: false, disabled: false, note: "" },
    { action: "archive", label: "Archive", danger: false, disabled: true, note: "" },
    {
      action: "delete",
      label: "Delete",
      danger: true,
      disabled: true,
      note: "Stop this session to archive or delete it.",
    },
  ]);
});

test("the arrow keys move through a menu and wrap round, and Home and End go to its ends", () => {
  const from = (key: string) => [0, 1, 2].map((index) => nextMenuItem(key, index, 3));
  assert.deepEqual(from("ArrowDown"), [1, 2, 0]);
  assert.deepEqual(from("ArrowUp"), [2, 0, 1]);
  assert.deepEqual(from("Home"), [0, 0, 0]);
  assert.deepEqual(from("End"), [2, 2, 2]);
  assert.deepEqual(from("Enter"), [null, null, null]);
});

test("with no menu item focused, Arrow Down goes to the first and Arrow Up to the last", () => {
  assert.equal(nextMenuItem("ArrowDown", -1, 3), 0);
  assert.equal(nextMenuItem("ArrowUp", -1, 3), 2);
});
