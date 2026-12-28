// The setup screens' wiring on the real page, against a stubbed server.

import assert from "node:assert/strict";
import { mock, test, type TestContext } from "node:test";
import type { FoundServerView, McpServerView, SetupView } from "../src/setup.ts";
import { assertFocused, openDashboard, type Dashboard, type Status } from "./dashboard.ts";

const status = {
  now: 0,
  accounts: [],
  backends: [],
  mcp: [],
} as unknown as Status;

const found: FoundServerView = {
  id: "id-1",
  name: "github",
  command: "npx",
  args: ["--token", "•••"],
  envNames: ["GITHUB_TOKEN"],
  from: [{ label: "Claude Desktop", file: "/cfg/claude_desktop_config.json" }],
  blocked: null,
};
const blocked: FoundServerView = {
  ...found,
  id: "id-2",
  name: "asks",
  blocked: "It uses a thing.",
};
const connected = (name: string): McpServerView => ({
  name,
  command: "npx",
  args: [],
  envNames: ["GITHUB_TOKEN"],
  source: "setup",
  connected: true,
  connecting: false,
  promptCount: 2,
  error: null,
});
const view = (patch: Partial<SetupView>): SetupView => ({
  complete: true,
  instructions: "",
  envFile: ".env",
  shellWins: {},
  providers: [],
  mcpServers: [],
  foundServers: [],
  ...patch,
});

type ProviderView = SetupView["providers"][number];
const provider = (patch: Partial<ProviderView>): ProviderView => ({
  account: "a",
  label: "A",
  kind: "subscription",
  linked: false,
  reason: null,
  models: 1,
  ready: 0,
  keys: [],
  folders: [],
  cli: null,
  signIn: null,
  catalog: null,
  connect: [],
  ...patch,
});
const copilot: NonNullable<ProviderView["cli"]> = {
  command: "copilot",
  installed: true,
  install: "npm install -g @github/copilot",
  signIn: "copilot, then type /login",
  url: "https://example.com/copilot",
};

/** Setup, opened on one account. */
async function openAccount(t: TestContext, patch: Partial<ProviderView>): Promise<Dashboard> {
  const page = await openDashboard(t, {
    status,
    routes: { "GET /api/setup": () => view({ providers: [provider(patch)] }) },
  });
  page.get("#open-setup").click();
  await page.settled();
  return page;
}

/** Each step a CLI shows: its name, its whole text, and the part of it shown as code. */
const cliSteps = (page: Dashboard) =>
  page
    .all("#setup-providers .cli-steps dt")
    .map((name) => [
      name.textContent,
      name.nextElementSibling?.textContent,
      name.nextElementSibling?.querySelector("code")?.textContent ?? null,
    ]);

test("a server found in another app is added by its id, and one that can't be says why", async (t) => {
  const page = await openDashboard(t, {
    status,
    routes: {
      "GET /api/setup": () => view({ foundServers: [found, blocked] }),
      "POST /api/setup/mcp/found": () =>
        view({ mcpServers: [connected("github")], foundServers: [blocked] }),
    },
  });
  page.get("#open-setup").click();
  await page.settled();
  const list = page.get("#setup-found");
  assert.match(list.textContent, /github.*Claude Desktop.*npx --token •••.*GITHUB_TOKEN/);
  assert.match(list.textContent, /It uses a thing\./);
  const add = page.get<HTMLButtonElement>("button", list);
  assert.equal(add.getAttribute("aria-label"), "Add github");
  add.click();
  assert.equal(add.disabled, true, "a second press can't add it twice");
  await page.settled();
  assert.deepEqual(page.posted("/api/setup/mcp/found"), [{ id: "id-1" }]);
  assert.equal(page.get("#setup-found-status").textContent, "github: Connected, 2 prompts");
  assert.equal(page.all("button", list).length, 0);
  assert.match(page.get("#setup-mcp").textContent, /github.*values hidden: GITHUB_TOKEN/);
  assert.equal(page.document.activeElement?.id, "setup-found-title");
});

test("when a found server can't be added, the reason shows over a fresh list", async (t) => {
  let servers = [found];
  const page = await openDashboard(t, {
    status,
    routes: {
      "GET /api/setup": () => view({ foundServers: servers }),
      "POST /api/setup/mcp/found": () => {
        servers = [];
        return Response.json({ error: "It changed" }, { status: 400 });
      },
    },
  });
  page.get("#open-setup").click();
  await page.settled();
  page.get("#setup-found button").click();
  await page.settled();
  assert.equal(page.get("#setup-found-status").textContent, "It changed");
  assert.match(page.get("#setup-found").textContent, /No other servers found/);
});

test("the add form sends its variables, and clears them once the server is added", async (t) => {
  let fails = true;
  const page = await openDashboard(t, {
    status,
    routes: {
      "GET /api/setup": () => view({}),
      "POST /api/setup/mcp": () =>
        fails
          ? Response.json({ error: "No such file" }, { status: 400 })
          : view({ mcpServers: [connected("gh")] }),
    },
  });
  page.get("#open-setup").click();
  await page.settled();
  for (let row = 0; row < 2; row++) page.get("#mcp-env-add").click();
  page.get('[aria-label="Remove variable 1"]').click();
  const name = page.get<HTMLInputElement>('[aria-label="Variable 1 name"]');
  const value = page.get<HTMLInputElement>('[aria-label="Variable 1 value"]');
  assert.equal(value.type, "password");
  name.value = "API_TOKEN";
  value.value = "abc";
  page.get<HTMLInputElement>("#mcp-name").value = "gh";
  page.get<HTMLInputElement>("#mcp-location").value = "npx";
  const submit = page.get("#setup-mcp-form button[type=submit]");
  submit.click();
  await page.settled();
  assert.equal(value.value, "abc", "a refused form keeps what you typed");
  fails = false;
  submit.click();
  await page.settled();
  assert.deepEqual(page.posted("/api/setup/mcp").at(-1), {
    name: "gh",
    location: "npx",
    args: "",
    env: [{ name: "API_TOKEN", value: "abc" }],
  });
  assert.equal(page.get("#mcp-env-rows").children.length, 0);
});

test("what you type for the next server while one is being added stays in the form", async (t) => {
  const answers: ((view: SetupView) => void)[] = [];
  const page = await openDashboard(t, {
    status,
    routes: {
      "GET /api/setup": () => view({}),
      "POST /api/setup/mcp": () => new Promise<SetupView>((resolve) => answers.push(resolve)),
    },
  });
  page.get("#open-setup").click();
  await page.settled();
  const field = (selector: string) => page.get<HTMLInputElement>(selector);
  const variable = (row: number, part: "name" | "value") =>
    field(`[aria-label="Variable ${row} ${part}"]`);
  field("#mcp-name").value = "gh";
  field("#mcp-location").value = "npx";
  field("#mcp-args").value = "--fast";
  for (const row of [1, 2, 3]) {
    page.get("#mcp-env-add").click();
    variable(row, "name").value = `TOKEN_${row}`;
    variable(row, "value").value = `secret ${row}`;
  }
  page.get("#setup-mcp-form button[type=submit]").click();
  await page.settled();
  const connecting = page.get("#setup-mcp-status");
  assert.equal(connecting.textContent, "Connecting…");

  // The second and third variables each have one part changed, and a fourth is new.
  field("#mcp-name").value = "notes";
  variable(2, "name").value = "NOTES_TOKEN";
  variable(3, "value").value = "notes secret";
  page.get("#mcp-env-add").click();
  const added = variable(4, "name");
  answers[0]?.(view({ mcpServers: [connected("gh")] }));
  await page.settled();

  assert.equal(connecting.textContent, "gh: Connected, 2 prompts", "the server sent is named");
  assert.equal(field("#mcp-name").value, "notes");
  assert.equal(field("#mcp-location").value, "");
  assert.equal(field("#mcp-args").value, "");
  assert.equal(page.get("#mcp-env-rows").children.length, 3, "only the unchanged variable goes");
  assert.equal(variable(1, "name").value, "NOTES_TOKEN");
  assert.equal(variable(1, "value").value, "", "the last server's secret isn't left behind");
  assert.equal(variable(2, "name").value, "");
  assert.equal(variable(2, "value").value, "notes secret");
  assertFocused(page, added, "you keep your place in the variable you just added");
  assert.equal(added.getAttribute("aria-label"), "Variable 3 name");
});

test("a server that is connecting shows its result in Setup by itself, and nothing else moves", async (t) => {
  const pending = { ...connected("slow"), connected: false, connecting: true, promptCount: 0 };
  const live = { ...status, mcp: [pending] };
  const page = await openDashboard(t, {
    status,
    routes: {
      "GET /api/setup": () => view({ mcpServers: [pending, connected("gh")] }),
      "GET /api/status": () => live,
    },
  });
  page.get("#open-setup").click();
  await page.settled();
  const light = page.all("#setup-mcp .status")[0] as HTMLElement;
  assert.equal(light.textContent, "Connecting…");
  assert.equal(light.getAttribute("role"), "status", "a screen reader hears the result");
  const remove = page.all("#setup-mcp button")[0] as HTMLElement;
  remove.focus();
  const later = async () => {
    mock.timers.tick(3_000);
    await page.settled();
  };
  await later();
  assert.equal(light.textContent, "Connecting…");
  live.mcp = [{ ...connected("slow"), promptCount: 1 }];
  await later();
  assert.equal(light.textContent, "Connected, 1 prompt");
  assert.equal(light.className, "status good");
  assertFocused(page, remove, "you keep your place");
});

test("saving, or removing, a value the shell also sets says the shell's returns after a restart", async (t) => {
  const setup = (
    source: "file" | "environment" | null,
    folder: string,
    wins: "now" | "restart",
  ): SetupView =>
    view({
      shellWins: { OPENAI_API_KEY: wins, CLAUDE_PRO_CONFIG_DIR: wins },
      providers: [
        provider({
          kind: "api",
          keys: [{ name: "OPENAI_API_KEY", set: source !== null, source, url: null }],
          folders: [{ name: "CLAUDE_PRO_CONFIG_DIR", value: folder, signIn: "claude" }],
        }),
      ],
    });
  const page = await openDashboard(t, {
    status,
    routes: {
      "GET /api/setup": () => setup("environment", "/shell", "now"),
      "POST /api/setup/env": (body) =>
        (body as { value: string }).value
          ? setup("file", "/saved", "restart")
          : setup(null, "", "restart"),
    },
  });
  page.get("#open-setup").click();
  await page.settled();
  const notes = () =>
    page.all("#setup-providers [role=status]").map((note) => note.textContent ?? "");
  const remove = () =>
    page.all("#setup-providers button").find((button) => button.textContent === "Remove");
  assert.equal(notes().length, 2);
  for (const note of notes()) assert.match(note, /^Set in the environment.*instead of.*\.env$/);
  assert.ok(remove(), "the value left in .env can still be removed");

  page.get<HTMLInputElement>("#setup-key-OPENAI_API_KEY").value = "typed";
  page.all("#setup-providers button[type=submit]")[0]?.click();
  await page.settled();
  for (const note of notes()) assert.match(note, /^Saved in \.env, but.*returns after a restart$/);

  remove()?.click();
  await page.settled();
  for (const note of notes()) assert.match(note, /^Not set, but.*returns after a restart$/);
});

test("a CLI that is missing shows how to install it and sign in, with only commands as code", async (t) => {
  const page = await openAccount(t, { cli: { ...copilot, installed: false } });
  const light = page.get(".provider-cli .status");
  assert.equal(light.textContent, "copilot CLI not found");
  assert.equal(light.className, "status off");
  assert.deepEqual(cliSteps(page), [
    ["Install", "npm install -g @github/copilot", "npm install -g @github/copilot"],
    ["Sign in", "copilot, then type /login", "copilot"],
  ]);
  assert.equal(page.all(".provider-cli details").length, 0, "the steps aren't folded away");
  const link = page.get<HTMLAnchorElement>(".provider-cli a");
  assert.equal(link.textContent, "About the copilot CLI");
  assert.equal(link.href, copilot.url);
});

test("a CLI step that is a sentence shows as text, with nothing as code", async (t) => {
  const install = "Install Google Antigravity, which adds the agy command";
  const signIn = "agy, then sign in with Google when it asks";
  const page = await openAccount(t, {
    cli: { command: "agy", installed: false, install, signIn, url: null },
  });
  assert.deepEqual(cliSteps(page), [
    ["Install", install, null],
    ["Sign in", signIn, "agy"],
  ]);
  assert.equal(page.all(".provider-cli a").length, 0, "no link without an address");
});

test("a CLI that is installed but not linked shows only how to sign in", async (t) => {
  const page = await openAccount(t, { cli: copilot });
  const light = page.get(".provider-cli .status");
  assert.equal(light.textContent, "copilot CLI found");
  assert.equal(light.className, "status good");
  assert.deepEqual(cliSteps(page), [["Sign in", "copilot, then type /login", "copilot"]]);
  assert.equal(page.all(".provider-cli details").length, 0, "the steps aren't folded away");
});

test("a linked CLI keeps its sign-in steps folded away", async (t) => {
  const page = await openAccount(t, { linked: true, ready: 1, cli: copilot });
  assert.equal(page.get(".provider-cli .status").textContent, "copilot CLI found");
  const help = page.get<HTMLDetailsElement>(".provider-cli details");
  assert.equal(help.open, false);
  assert.equal(page.get("summary", help).textContent, "Sign-in steps");
  assert.deepEqual(cliSteps(page), [["Sign in", "copilot, then type /login", "copilot"]]);
  assert.equal(page.all(".cli-steps", help).length, 1, "the steps are in the folded part");
  assert.equal(page.all("a", help).length, 1, "and so is the link");
});

test("saving an empty key sends nothing and says to paste one", async (t) => {
  const page = await openAccount(t, {
    kind: "api",
    keys: [{ name: "OPENAI_API_KEY", set: false, source: null, url: null }],
  });
  const note = page.get("#setup-providers [role=status]");
  const save = page.get("#setup-providers button[type=submit]");
  for (const typed of ["", "   "]) {
    note.textContent = "";
    page.get<HTMLInputElement>("#setup-key-OPENAI_API_KEY").value = typed;
    save.click();
    await page.settled();
    assert.equal(note.textContent, "Paste a key first");
  }
  assert.deepEqual(page.posted("/api/setup/env"), []);
});

test("when Setup can't be loaded, the accounts and the found servers both say why", async (t) => {
  const page = await openDashboard(t, {
    status,
    routes: {
      "GET /api/setup": () => Response.json({ error: "The config is broken" }, { status: 500 }),
    },
  });
  page.get("#open-setup").click();
  await page.settled();
  assert.equal(page.get("#setup").hidden, false);
  assert.equal(
    page.get("#setup-providers").textContent,
    "Could not load setup: The config is broken",
  );
  assert.equal(
    page.get("#setup-found").textContent,
    "Could not look for servers: The config is broken",
  );
});
