import assert from "node:assert/strict";
import { test } from "node:test";
import { assertFocused, openDashboard, type Status } from "./dashboard.ts";

const status: Status = {
  now: 0,
  accounts: [],
  backends: [],
  benchmarks: null,
  mcp: [],
  recent: [],
};

test("the rail opens on Routing and shows one view at a time", async (t) => {
  const page = await openDashboard(t, { status });
  const shown = () => page.all(".rail-view:not([hidden])").map(({ id }) => id);
  assert.deepEqual(shown(), ["view-routing"]);
  page.get("#tab-usage").click();
  assert.deepEqual(shown(), ["view-usage"]);
  assert.equal(page.get("#tab-usage").getAttribute("aria-selected"), "true");
  assert.equal(page.get("#tab-routing").getAttribute("aria-selected"), "false");
});

test("arrow keys, Home and End move between the rail's tabs", async (t) => {
  const page = await openDashboard(t, { status });
  const press = (from: string, key: string, to: string) => {
    page.press(page.get(from), key);
    assertFocused(page, page.get(to), `${key} moves to ${to}`);
    assert.equal(page.get(to).getAttribute("aria-selected"), "true");
  };
  press("#tab-routing", "ArrowLeft", "#tab-system");
  press("#tab-system", "ArrowRight", "#tab-routing");
  press("#tab-routing", "End", "#tab-system");
  press("#tab-system", "Home", "#tab-routing");
});

test("a tab says why it needs you only while something in it does", async (t) => {
  const server = {
    name: "notes",
    connected: false,
    connecting: false,
    promptCount: 0,
    error: "Not found",
  };
  const live: Status = { ...status, mcp: [server] };
  const page = await openDashboard(t, { status: live });
  assert.match(page.get("#tab-system").textContent ?? "", /MCP server offline: notes/);
  assert.equal(page.all("#tab-usage .tab-flag").length, 0);
});

test("a server still connecting says so in words, and marks no tab", async (t) => {
  const server = { name: "notes", connected: false, connecting: true, promptCount: 0, error: null };
  const page = await openDashboard(t, { status: { ...status, mcp: [server] } });
  const light = page.get("#mcp .status");
  assert.equal(light.textContent, "Connecting…");
  assert.ok(light.classList.contains("running"));
  assert.equal(page.all("#tab-system .tab-flag").length, 0);
});

test("the top bar names the open session, and nothing for a new one", async (t) => {
  const session = {
    id: "s1",
    title: "Retry webhook deliveries",
    folder: null,
    createdAt: 1,
    updatedAt: 1,
    status: "idle" as const,
    unread: false,
    archived: false,
    messages: [],
    decision: null,
  };
  const page = await openDashboard(t, { status, sessions: [session], hash: "s1" });
  assert.equal(page.get("#crumb").textContent, "Retry webhook deliveries");
  assert.equal(page.get("#crumb").hidden, false);
  page.get("#new-session").click();
  assert.equal(page.get("#crumb").hidden, true);
});
