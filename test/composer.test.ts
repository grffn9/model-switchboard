// Runs public/app.js on public/index.html, to check what the composer sends: the folder and the
// library prompt picked in their dialogs, and attached files. Also checks which clicks on Send,
// once it reads Stop, stop the run. Which pasted and dropped files count is tested in
// paste.test.ts.

import assert from "node:assert/strict";
import { mock, test, type TestContext } from "node:test";
import type { McpPrompt } from "../src/mcp.ts";
import type { Session } from "../src/sessions.ts";
import type { Attachment, Decision } from "../src/types.ts";
import {
  assertFocused,
  type Dashboard,
  type DashboardOptions,
  openDashboard,
  RunStream,
  type Status,
  type StatusBackend,
} from "./dashboard.ts";

/** A model that works in folders if `agent` is set. */
function backend(id: string, agent: boolean): StatusBackend {
  return {
    id,
    label: id,
    account: "claude",
    model: id,
    efforts: [],
    trust: "high",
    tasks: ["chat"],
    fromProvider: false,
    agent,
    available: true,
    ready: true,
    reason: null,
    benchmark: null,
    credential: null,
    pausedUntil: null,
    localModelMissing: false,
  };
}

const status: Status = {
  now: 0,
  accounts: [
    {
      id: "claude",
      account: "claude",
      label: "Claude",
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
    },
  ],
  backends: [backend("claude-code", true), backend("haiku-api", false), backend("codex", true)],
  benchmarks: null,
  mcp: [],
  recent: [],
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

const SITE = "/work/site";
const API = "/work/api";

const REVIEW: McpPrompt = {
  server: "library",
  name: "review",
  description: "Review a change",
  arguments: [{ name: "focus", description: "What to look at", required: true }],
};
const REVIEW_TEXT = "Review this change for speed.";

/** A page on a new session, with folders and library prompts to pick. Sending starts s1. */
function openToSend(t: TestContext, options: Partial<DashboardOptions> = {}): Promise<Dashboard> {
  const sessions: Session[] = [];
  return openDashboard(t, {
    status,
    sessions,
    ...options,
    routes: {
      "GET /api/folders": () => ({
        roots: ["/work"],
        folders: [
          { name: "api", path: API },
          { name: "site", path: SITE },
        ],
        recent: [],
        canPick: true,
      }),
      "POST /api/folders/pick": () => ({ path: API }),
      "GET /api/mcp/prompts": () => ({ prompts: [{ ...REVIEW, name: "plan" }, REVIEW] }),
      "POST /api/mcp/render": () => ({ text: `${REVIEW_TEXT}\n` }),
      "POST /api/sessions": (body) => {
        const session = makeSession({ folder: (body as { folder: string | null }).folder });
        sessions.push(session);
        return session;
      },
      "POST /api/sessions/s1/messages": () => ({ ok: true }),
      ...options.routes,
    },
  });
}

const promptBox = (page: Dashboard) => page.get<HTMLTextAreaElement>("#prompt");
const attachInput = (page: Dashboard) => page.get<HTMLInputElement>("#attach");
const attachButton = (page: Dashboard) => page.get<HTMLButtonElement>("button#attach-button");
const composerStatus = (page: Dashboard) => page.get("#composer-status").textContent;

/** The one button in a dialog that starts with `label`. */
function dialogButton(page: Dashboard, dialog: string, label: string) {
  const found = page
    .all<HTMLButtonElement>(`${dialog}[open] button`)
    .filter((button) => button.textContent?.startsWith(label));
  assert.equal(found.length, 1, `${dialog} is open with one ${label} button`);
  return found[0] as HTMLButtonElement;
}

async function openDialog(page: Dashboard, opener: string) {
  page.get(opener).click();
  await page.settled();
}

async function send(page: Dashboard, text?: string) {
  if (text !== undefined) promptBox(page).value = text;
  page.get("#send").click();
  await page.settled();
}

interface SentMessage {
  text: string;
  attachments: Attachment[];
  hints: {
    backend: string;
    effort: string;
    priority: string;
    private: boolean;
    library?: { name: string; text: string };
  };
}

/** The one message sent to session s1. */
function sentMessage(page: Dashboard): SentMessage {
  const messages = page.posted("/api/sessions/s1/messages");
  assert.equal(messages.length, 1, "one message was sent");
  return messages[0] as SentMessage;
}

/** The ways to choose SITE or API in the open folder dialog. */
const folderChoices = [
  {
    how: "from the list",
    folder: SITE,
    choose: (page: Dashboard) => dialogButton(page, "#folder-dialog", "site").click(),
  },
  {
    how: "by its path",
    folder: SITE,
    choose: (page: Dashboard) => {
      page.get<HTMLInputElement>("#folder-path").value = SITE;
      dialogButton(page, "#folder-dialog", "Use folder").click();
    },
  },
  {
    how: "with Browse",
    folder: API,
    choose: (page: Dashboard) => dialogButton(page, "#folder-dialog", "Browse").click(),
  },
];

for (const { how, folder, choose } of folderChoices) {
  test(`a folder chosen ${how} is where the next session starts`, async (t) => {
    const page = await openToSend(t);
    await openDialog(page, "#folder");
    choose(page);
    await page.settled();

    assert.equal(page.all("dialog[open]").length, 0, "the dialog closes");
    assert.equal(page.get("#folder").title, folder);
    assertFocused(page, promptBox(page), "you can type the prompt right away");

    await send(page, "Fix the header");
    assert.deepEqual(page.posted("/api/sessions"), [{ folder }]);
    assert.equal(sentMessage(page).text, "Fix the header");
  });
}

for (const { where, folder, name } of [
  { where: "a chat", folder: null, name: "No folder" },
  { where: "a folder", folder: SITE, name: "site" },
]) {
  test(`a first send that fails in ${where} keeps its folder, and trying again uses it`, async (t) => {
    let attempts = 0;
    const page = await openToSend(t, {
      routes: {
        "POST /api/sessions/s1/messages": () =>
          ++attempts === 1
            ? Response.json({ error: "Attachment too large" }, { status: 413 })
            : { ok: true },
      },
    });
    if (folder) {
      await openDialog(page, "#folder");
      dialogButton(page, "#folder-dialog", name).click();
    }

    await send(page, "Fix the header");
    assert.equal(composerStatus(page), "Attachment too large");
    assert.equal(page.get<HTMLButtonElement>("#folder").disabled, true, "the folder is fixed");
    await openDialog(page, "#folder");
    assert.equal(page.all("dialog[open]").length, 0, "no other folder can be picked");
    assert.equal(page.get("#folder-name").textContent, name);

    await send(page);
    assert.deepEqual(page.posted("/api/sessions"), [{ folder }], "one session was made");
    assert.equal(page.posted("/api/sessions/s1/messages").length, 2);
    assert.equal(page.get("#folder-name").textContent, name);
  });
}

test("the folder picker stays closed if you send while it loads", async (t) => {
  const folders = Promise.withResolvers<unknown>();
  const page = await openToSend(t, {
    routes: {
      "GET /api/folders": () => folders.promise,
      "POST /api/sessions/s1/messages": () =>
        Response.json({ error: "Attachment too large" }, { status: 413 }),
    },
  });
  await openDialog(page, "#folder");
  await send(page, "Fix the header");
  folders.resolve({
    roots: [],
    folders: [{ name: "site", path: SITE }],
    recent: [],
    canPick: true,
  });
  await page.settled();
  assert.equal(page.all("dialog[open]").length, 0);
  assert.equal(composerStatus(page), "Attachment too large");
});

test("the folder is fixed while a session is being made, and free again if that fails", async (t) => {
  const created = Promise.withResolvers<unknown>();
  const page = await openToSend(t, { routes: { "POST /api/sessions": () => created.promise } });
  const button = page.get<HTMLButtonElement>("#folder");
  await send(page, "Fix the header");
  assert.equal(button.disabled, true);

  created.resolve(Response.json({ error: "Restarting" }, { status: 503 }));
  await page.settled();
  assert.equal(composerStatus(page), "Restarting");
  assert.equal(button.disabled, false);
});

test("Attach is a button that takes focus and opens the file picker", async (t) => {
  const page = await openToSend(t);
  const button = attachButton(page);
  let opened = 0;
  attachInput(page).addEventListener("click", () => opened++);

  button.focus();
  assertFocused(page, button, "Tab can reach Attach");
  assert.equal(button.type, "button", "Enter on it doesn't send the message");
  // Browsers turn Enter and Space on a focused button into this click. happy-dom doesn't.
  button.click();
  assert.equal(opened, 1);
});

test("Attach is disabled in a folder session, and says why", async (t) => {
  const page = await openToSend(t);
  const button = attachButton(page);
  assert.equal(button.disabled, false);
  assert.match(button.title, /^Attach files/);

  await openDialog(page, "#folder");
  dialogButton(page, "#folder-dialog", "site").click();

  assert.equal(button.disabled, true);
  assert.equal(button.title, "Agents in a folder cannot read attachments");
});

test("choosing a folder turns Attach off and offers only models that work in folders", async (t) => {
  const page = await openToSend(t);
  const models = page.get<HTMLSelectElement>("#backend");
  const offered = () =>
    Array.from(models.options)
      .filter((option) => !option.disabled)
      .map((option) => option.value);
  assert.equal(attachInput(page).disabled, false);
  assert.deepEqual(offered(), ["auto", "claude-code", "haiku-api", "codex"]);
  page.pick(models, "haiku-api");

  await openDialog(page, "#folder");
  dialogButton(page, "#folder-dialog", "site").click();

  assert.equal(attachInput(page).disabled, true);
  assert.deepEqual(offered(), ["auto", "claude-code", "codex"]);
  assert.equal(models.value, "auto", "a picked model that can't work there is dropped");

  await openDialog(page, "#folder");
  dialogButton(page, "#folder-dialog", "No folder").click();

  assert.equal(attachInput(page).disabled, false);
  assert.deepEqual(offered(), ["auto", "claude-code", "haiku-api", "codex"]);
});

/** Picks the review prompt in the Prompts dialog, fills it in and inserts it. */
async function insertReview(page: Dashboard) {
  await openDialog(page, "#open-prompts");
  dialogButton(page, "#prompt-dialog", "review").click();
  page.get<HTMLInputElement>('#prompt-args input[name="focus"]').value = "speed";
  dialogButton(page, "#prompt-dialog", "Insert").click();
  await page.settled();
}

test("picking a library prompt moves focus to its first field, or Insert when it has none", async (t) => {
  const paths = { name: "paths", description: "", required: false };
  const prompts = [
    { ...REVIEW, arguments: [...REVIEW.arguments, paths] },
    { ...REVIEW, name: "plan", arguments: [] },
  ];
  const page = await openToSend(t, { routes: { "GET /api/mcp/prompts": () => ({ prompts }) } });
  await openDialog(page, "#open-prompts");
  const pick = (name: string) => {
    const button = dialogButton(page, "#prompt-dialog", name);
    button.focus();
    button.click();
  };
  pick("review");
  assertFocused(page, page.get('#prompt-args input[name="focus"]'), "you can fill it in");
  pick("plan");
  assertFocused(page, dialogButton(page, "#prompt-dialog", "Insert"), "there's nothing to fill in");
});

test("an inserted library prompt lands in the composer, and is sent with its name", async (t) => {
  const page = await openToSend(t);
  await insertReview(page);

  assert.deepEqual(page.posted("/api/mcp/render"), [
    { server: "library", name: "review", arguments: { focus: "speed" } },
  ]);
  assert.equal(promptBox(page).value.trim(), REVIEW_TEXT);
  assert.equal(page.all("dialog[open]").length, 0, "the dialog closes");
  assertFocused(page, promptBox(page), "you can add to the prompt right away");

  await send(page);
  const { text, hints } = sentMessage(page);
  assert.equal(text, REVIEW_TEXT);
  assert.deepEqual(hints.library, { name: "review", text: REVIEW_TEXT });
});

test("a library prompt whose text can't be read says why in the dialog", async (t) => {
  const error = "MCP server library didn't return the prompt review within 15 seconds";
  const page = await openToSend(t, {
    routes: { "POST /api/mcp/render": () => Response.json({ error }, { status: 500 }) },
  });
  await insertReview(page);
  assert.equal(page.get("#prompt-dialog[open] #prompt-description").textContent, error);
  assert.equal(promptBox(page).value, "");
});

test("a library prompt edited before sending goes without its name", async (t) => {
  const page = await openToSend(t);
  await insertReview(page);
  await send(page, "Review this change for safety.");

  const { text, hints } = sentMessage(page);
  assert.equal(text, "Review this change for safety.");
  assert.equal(hints.library, undefined);
});

/** A PNG in name and type. Made with the open page's File, the one its FileReader can read. */
const png = (name: string, bytes: string) => new File([bytes], name, { type: "image/png" });
const base64 = (text: string) => Buffer.from(text).toString("base64");

/** Fires a paste or a drag event at the message box, carrying files as a browser hands them over. */
function fire(page: Dashboard, type: string, files: File[]) {
  // happy-dom's own DataTransfer leaves "Files" out of its types, which is how app.js knows them.
  const transfer = { files, types: ["Files"], dropEffect: "none", getData: () => "" };
  const event = new page.window.Event(type, { bubbles: true, cancelable: true });
  Object.assign(event, { [type === "paste" ? "clipboardData" : "dataTransfer"]: transfer });
  promptBox(page).dispatchEvent(event as unknown as Event);
  assert.ok(event.defaultPrevented, `the page handles the ${type} itself`);
}

function pickFiles(page: Dashboard, files: File[]) {
  const input = attachInput(page);
  Object.assign(input, { files });
  const change = new page.window.Event("change", { bubbles: true });
  input.dispatchEvent(change as unknown as Event);
}

function dropFiles(page: Dashboard, files: File[]) {
  for (const type of ["dragenter", "dragover", "drop"]) fire(page, type, files);
}

const pasteFiles = (page: Dashboard, files: File[]) => fire(page, "paste", files);

const chips = (page: Dashboard) => page.all("#files .file-chip");
const chipNames = (page: Dashboard) =>
  chips(page).map((chip) => page.get(".file-name", chip).textContent);

const filesNote = (page: Dashboard) => {
  const note = page.get("#files-note");
  assert.equal(note.hidden, !note.textContent);
  return note.textContent;
};
const openRow = async (page: Dashboard, id: string) => {
  page.get(`[data-id="${id}"] .session-row`).click();
  await page.settled();
};
const openNewChat = async (page: Dashboard) => {
  page.get("#new-session").click();
  await page.settled();
};
const attachFile = async (page: Dashboard, name: string) => {
  pickFiles(page, [png(name, name)]);
  await page.settled();
};
/** The names of the files each message to a session went with. */
const sentFiles = (page: Dashboard, id: string) =>
  page
    .posted(`/api/sessions/${id}/messages`)
    .map((message) => (message as SentMessage).attachments.map(({ name }) => name));

const waysToAttach = [
  { how: "picked", attach: pickFiles },
  { how: "pasted", attach: pasteFiles },
  { how: "dropped", attach: dropFiles },
];

for (const { how, attach } of waysToAttach) {
  test(`${how} files show as chips, can be removed, and are sent with the prompt`, async (t) => {
    const page = await openToSend(t);
    attach(page, [png("before.png", "old"), png("after.png", "new")]);
    await page.settled();
    assert.equal(page.get("#files").hidden, false);
    assert.deepEqual(chipNames(page), ["before.png", "after.png"]);

    page.get('#files [aria-label="Remove before.png"]').click();
    assert.deepEqual(chipNames(page), ["after.png"]);

    await send(page, "What changed?");
    const { text, attachments } = sentMessage(page);
    assert.equal(text, "What changed?");
    assert.deepEqual(attachments, [{ name: "after.png", mime: "image/png", data: base64("new") }]);
    assert.deepEqual(chipNames(page), [], "the next prompt starts without them");
  });
}

const TOO_LARGE = "A prompt and its files can be about 24 MB in all.";
const large = (name: string, mib: number) =>
  new File([new Uint8Array(mib * 1024 * 1024)], name, { type: "image/png" });

for (const { how, attach } of waysToAttach) {
  test(`${how} files too large to send together aren't attached, and the composer says so`, async (t) => {
    const page = await openToSend(t);
    await attachFile(page, "small.png");
    // Under the limit as files, over it once encoded.
    attach(page, [large("one.png", 13), large("two.png", 13)]);
    await page.settled();
    assert.equal(composerStatus(page), `Not attached: one.png, two.png. ${TOO_LARGE}`);
    assert.deepEqual(chipNames(page), ["small.png"], "what was attached before stays");

    await send(page, "What changed?");
    assert.deepEqual(sentFiles(page, "s1"), [["small.png"]]);
  });
}

test("a file that would take those attached before it past the limit isn't attached", async (t) => {
  const page = await openToSend(t);
  for (const name of ["one.png", "two.png"]) {
    pickFiles(page, [large(name, 13)]);
    await page.settled();
  }
  assert.equal(composerStatus(page), `Not attached: two.png. ${TOO_LARGE}`);
  assert.deepEqual(chipNames(page), ["one.png"]);
});

test("a large file can be attached for the next prompt while another is being sent", async (t) => {
  const { page, finish } = await openToWait(t);
  pickFiles(page, [large("one.png", 13)]);
  await page.settled();
  await send(page, "What changed?");
  pickFiles(page, [large("two.png", 13)]);
  await page.settled();
  await finish();
  assert.deepEqual(chipNames(page), ["two.png"]);
});

test("a prompt too large to send is refused before anything is sent, and stays", async (t) => {
  const page = await openToSend(t);
  // Two bytes a character, so it is over the limit in bytes only.
  const text = "é".repeat(17 * 1024 * 1024);
  await send(page, text);
  assert.equal(composerStatus(page), `Too large to send. ${TOO_LARGE}`);
  assert.deepEqual(page.posted("/api/sessions"), [], "no empty session is left behind");
  assert.equal(promptBox(page).value.length, text.length);

  await send(page, "What changed?");
  assert.equal(sentMessage(page).text, "What changed?");
  assert.equal(composerStatus(page), "");
});

test("each pasted screenshot gets a name of its own", async (t) => {
  const page = await openToSend(t);
  for (const bytes of ["first", "second"]) {
    pasteFiles(page, [png("image.png", bytes)]);
    await page.settled();
  }
  assert.deepEqual(chipNames(page), ["Pasted image.png", "Pasted image 2.png"]);

  await send(page);
  assert.deepEqual(
    sentMessage(page).attachments.map(({ data }) => data),
    [base64("first"), base64("second")],
  );
});

for (const { how, attach } of waysToAttach.filter(({ how }) => how !== "picked")) {
  test(`a file ${how} in a folder session isn't attached, and the composer says why`, async (t) => {
    const session = makeSession({ folder: SITE });
    const page = await openToSend(t, { sessions: [session], hash: "s1" });
    attach(page, [png("after.png", "new")]);
    await page.settled();

    assert.equal(composerStatus(page), "Agents in a folder cannot read attachments");
    assert.deepEqual(chipNames(page), []);
  });
}

test("the prompt list says which servers are still connecting, so a missing prompt is explained", async (t) => {
  let reply: object = { prompts: [], connecting: ["notes", "wiki"] };
  const page = await openToSend(t, { routes: { "GET /api/mcp/prompts": () => reply } });
  const open = async () => {
    page.get("#open-prompts").click();
    await page.settled();
    return page.get("#prompt-list").textContent;
  };
  assert.equal(
    await open(),
    "Still connecting to notes, wiki. Open this list again to see their prompts.",
  );
  page.get("#close-prompts").click();
  reply = { prompts: [], connecting: [] };
  assert.equal(await open(), "No prompts found.");
});

/** A page whose first prompt is held until `finish` is called with the server's answer. */
async function openToWait(t: TestContext, options: Partial<DashboardOptions> = {}) {
  const answer = Promise.withResolvers<unknown>();
  let sends = 0;
  const page = await openToSend(t, {
    ...options,
    routes: {
      "POST /api/sessions/s1/messages": () => (++sends === 1 ? answer.promise : { ok: true }),
      ...options.routes,
    },
  });
  const finish = async (reply: unknown = { ok: true }) => {
    answer.resolve(reply);
    await page.settled();
  };
  return { page, finish };
}

test("text left alone while it is sent is cleared", async (t) => {
  const { page, finish } = await openToWait(t);
  await send(page, "  Fix the header\n");
  assert.equal(promptBox(page).value, "  Fix the header\n", "it stays until the send works");

  await finish();
  assert.equal(promptBox(page).value, "");
});

test("text changed while a prompt is sent stays, and goes with the next one", async (t) => {
  const { page, finish } = await openToWait(t);
  await send(page, "Fix the header");
  promptBox(page).value = "Now fix the footer";
  await finish();
  assert.equal(promptBox(page).value, "Now fix the footer");

  await send(page);
  assert.deepEqual(
    page.posted("/api/sessions/s1/messages").map((message) => (message as SentMessage).text),
    ["Fix the header", "Now fix the footer"],
  );
  assert.equal(promptBox(page).value, "");
});

test("files added while a prompt is sent stay, and only those go with the next one", async (t) => {
  const { page, finish } = await openToWait(t);
  pickFiles(page, [png("before.png", "old")]);
  await page.settled();
  await send(page, "What is this?");
  pickFiles(page, [png("after.png", "new")]);
  await page.settled();
  await finish();
  assert.deepEqual(chipNames(page), ["after.png"]);
  assert.equal(promptBox(page).value, "");

  await send(page, "And this?");
  assert.deepEqual(
    page
      .posted("/api/sessions/s1/messages")
      .map((message) => (message as SentMessage).attachments.map(({ name }) => name)),
    [["before.png"], ["after.png"]],
  );
  assert.deepEqual(chipNames(page), []);
});

test("a file removed while a prompt is sent stays gone, and one added stays", async (t) => {
  const { page, finish } = await openToWait(t);
  pickFiles(page, [png("one.png", "1"), png("two.png", "2")]);
  await page.settled();
  await send(page, "What are these?");
  pickFiles(page, [png("three.png", "3")]);
  await page.settled();
  page.get('#files [aria-label="Remove one.png"]').click();
  await finish();
  assert.deepEqual(chipNames(page), ["three.png"]);
});

/** Holds the next file read until the function it returns is called. */
function holdReading(page: Dashboard): () => void {
  const reader = page.window.FileReader.prototype;
  const read = reader.readAsDataURL;
  let start = () => {};
  reader.readAsDataURL = function (blob) {
    start = () => read.call(this, blob);
  };
  return () => start();
}

for (const { how, attach } of waysToAttach) {
  test(`a file ${how} during a send is kept when it is read only after the send ends`, async (t) => {
    const { page, finish } = await openToWait(t);
    await send(page, "What is this?");
    const startReading = holdReading(page);
    attach(page, [png("after.png", "new")]);
    await finish();
    assert.deepEqual(chipNames(page), [], "it hasn't been read yet");

    startReading();
    await page.settled();
    assert.deepEqual(chipNames(page), ["after.png"]);
  });
}

test("a pasted file read only after you open a folder session stays with the chat it was pasted in", async (t) => {
  const sessions = [makeSession(), makeSession({ id: "s2", title: "Site", folder: SITE })];
  const page = await openToSend(t, { sessions, hash: "s1" });
  const startReading = holdReading(page);
  pasteFiles(page, [png("after.png", "new")]);
  page.get('[data-id="s2"] .session-row').click();
  await page.settled();
  startReading();
  await page.settled();

  assert.deepEqual(chipNames(page), []);
  assert.equal(filesNote(page), "Still attached in Sort a list, not here: after.png.");
  await openRow(page, "s1");
  assert.deepEqual(chipNames(page), ["after.png"]);
  assert.equal(filesNote(page), "");
});

/** A new chat with a prompt and a file, beside a chat (s2) and a session in a folder (s3). */
async function openWithFile(
  t: TestContext,
  { routes, ...options }: Pick<DashboardOptions, "routes"> & { pageVersion?: string } = {},
) {
  const sessions = [
    makeSession({ id: "s2", title: "Other" }),
    makeSession({ id: "s3", title: "Site", folder: SITE }),
  ];
  const page = await openToSend(t, {
    sessions,
    ...options,
    routes: {
      "POST /api/sessions": (body) => {
        const session = makeSession({ folder: (body as { folder: string | null }).folder });
        sessions.push(session);
        return session;
      },
      "POST /api/sessions/s2/messages": () => ({ ok: true }),
      "POST /api/sessions/s3/messages": () => ({ ok: true }),
      "DELETE /api/sessions/s2": () => {
        sessions.splice(0, 1);
        return { ok: true };
      },
      "POST /api/sessions/delete": () => {
        sessions.splice(0, 1);
        return { ok: true };
      },
      ...routes,
    },
  });
  promptBox(page).value = "What is this?";
  await attachFile(page, "one.png");
  return page;
}

const IN_NEW = "Still attached in New session, not here: one.png.";
const NOT_SENT = "Not sent, as agents in a folder cannot read attachments: one.png.";

for (const { what, id } of [
  { what: "a folder session", id: "s3" },
  { what: "another chat", id: "s2" },
]) {
  test(`a new chat's files wait while you look at ${what}, and go when you return and send`, async (t) => {
    const page = await openWithFile(t);
    await openRow(page, id);
    assert.deepEqual(chipNames(page), []);
    assert.equal(filesNote(page), IN_NEW);

    await openNewChat(page);
    assert.deepEqual(chipNames(page), ["one.png"]);
    assert.equal(filesNote(page), "");
    assert.equal(promptBox(page).value, "What is this?");

    await send(page);
    assert.deepEqual(sentFiles(page, "s1"), [["one.png"]]);
    await openNewChat(page);
    assert.deepEqual(chipNames(page), [], "a second new chat starts without them");
    assert.equal(filesNote(page), "");
  });

  test(`a prompt sent in ${what} takes none of a new chat's files`, async (t) => {
    const page = await openWithFile(t);
    await openRow(page, id);
    await send(page, "Fix the header");
    assert.deepEqual(sentFiles(page, id), [[]]);

    await openNewChat(page);
    assert.deepEqual(chipNames(page), ["one.png"], "they still wait there");
  });
}

test("a folder session takes no files from the moment you open it", async (t) => {
  const loaded = Promise.withResolvers<unknown>();
  const page = await openWithFile(t, {
    routes: { "GET /api/sessions/s3": () => loaded.promise },
  });
  await openRow(page, "s3");
  assert.equal(attachButton(page).disabled, true);
  pasteFiles(page, [png("two.png", "2")]);
  await page.settled();
  assert.deepEqual(chipNames(page), []);
  assert.equal(composerStatus(page), "Agents in a folder cannot read attachments");
  loaded.resolve(makeSession({ id: "s3", title: "Site", folder: SITE }));
  await page.settled();
});

test("a reload asks first when only a chat that isn't open has a file attached", async (t) => {
  const sessions = [makeSession({ id: "s2", title: "Other" })];
  const page = await openWithFile(t, {
    pageVersion: "v1",
    routes: { "GET /api/sessions": () => ({ sessions, pageVersion: "v2" }) },
  });
  promptBox(page).value = "";
  await openRow(page, "s2");
  page.get("#update-reload").click();
  assert.equal(page.asked.length, 1);
});

test("files attached in each session stay with it", async (t) => {
  const page = await openWithFile(t);
  await openRow(page, "s2");
  await attachFile(page, "two.png");
  assert.deepEqual(chipNames(page), ["two.png"]);
  await openRow(page, "s3");
  assert.equal(filesNote(page), `${IN_NEW} Still attached in Other, not here: two.png.`);

  await openRow(page, "s2");
  await send(page, "And this?");
  assert.deepEqual(sentFiles(page, "s2"), [["two.png"]]);
  assert.deepEqual(chipNames(page), []);
  assert.equal(filesNote(page), IN_NEW);
});

test("picking a folder for a new chat says its files won't be sent, and sends none", async (t) => {
  const page = await openWithFile(t);
  await openDialog(page, "#folder");
  dialogButton(page, "#folder-dialog", "site").click();
  assert.deepEqual(chipNames(page), []);
  assert.equal(filesNote(page), NOT_SENT);

  await send(page);
  assert.deepEqual(sentFiles(page, "s1"), [[]]);
  assert.equal(filesNote(page), "");
  await openNewChat(page);
  assert.deepEqual(chipNames(page), [], "they don't turn up in the next chat");
});

test("a new chat's files are back once it is out of the folder", async (t) => {
  const page = await openWithFile(t);
  await openDialog(page, "#folder");
  dialogButton(page, "#folder-dialog", "site").click();
  await openNewChat(page);
  assert.deepEqual(chipNames(page), ["one.png"]);
  assert.equal(filesNote(page), "");
});

test("a file read only after you leave a new chat is there when you return", async (t) => {
  const page = await openWithFile(t);
  const startReading = holdReading(page);
  pasteFiles(page, [png("two.png", "2")]);
  await openRow(page, "s2");
  startReading();
  await page.settled();
  assert.deepEqual(chipNames(page), []);
  assert.equal(filesNote(page), "Still attached in New session, not here: one.png, two.png.");
  await openNewChat(page);
  assert.deepEqual(chipNames(page), ["one.png", "two.png"]);
});

test("a second new chat opened while the first is sent has none of its files", async (t) => {
  const answer = Promise.withResolvers<unknown>();
  const page = await openWithFile(t, {
    routes: { "POST /api/sessions/s1/messages": () => answer.promise },
  });
  await send(page);
  await openNewChat(page);
  assert.deepEqual(chipNames(page), []);
  assert.equal(filesNote(page), "", "files on their way aren't waiting");
  await attachFile(page, "two.png");
  answer.resolve(Response.json({ error: "Attachment too large" }, { status: 413 }));
  await page.settled();

  assert.deepEqual(chipNames(page), ["two.png"]);
  mock.timers.tick(3_000);
  await page.settled();
  assert.equal(filesNote(page), "Still attached in Sort a list, not here: one.png.");
  await openRow(page, "s1");
  assert.deepEqual(chipNames(page), ["one.png"], "the prompt that failed keeps its file");
});

test("files are named when their session can't be made and a second new chat took its place", async (t) => {
  const created = Promise.withResolvers<unknown>();
  const page = await openWithFile(t, { routes: { "POST /api/sessions": () => created.promise } });
  await send(page);
  await openNewChat(page);
  created.resolve(Response.json({ error: "Restarting" }, { status: 503 }));
  await page.settled();
  assert.deepEqual(chipNames(page), []);
  assert.equal(
    composerStatus(page),
    "Your prompt in another session wasn't sent: Restarting. Attach its files again: one.png",
  );
});

test("files stay with a new chat whose session can't be made while you look at another", async (t) => {
  const created = Promise.withResolvers<unknown>();
  const page = await openWithFile(t, { routes: { "POST /api/sessions": () => created.promise } });
  await send(page);
  await openRow(page, "s2");
  created.resolve(Response.json({ error: "Restarting" }, { status: 503 }));
  await page.settled();
  assert.equal(filesNote(page), IN_NEW);
  await openNewChat(page);
  assert.deepEqual(chipNames(page), ["one.png"]);
});

for (const { how, remove } of [
  {
    how: "on its own",
    remove: (page: Dashboard) => page.get('[data-id="s2"] .session-delete').click(),
  },
  {
    how: "with Select",
    remove: (page: Dashboard) => {
      page.get("#select-sessions").click();
      page.get('[data-id="s2"] .session-row').click();
      page.get("#delete-selected").click();
    },
  },
]) {
  test(`deleting a session ${how} removes its files, says so, and leaves a new chat's`, async (t) => {
    const page = await openWithFile(t);
    page.confirmAnswer = true;
    await openRow(page, "s2");
    await attachFile(page, "two.png");
    remove(page);
    await page.settled();

    assert.equal(composerStatus(page), "Unsent files were removed too: two.png");
    assert.deepEqual(chipNames(page), ["one.png"]);
    assert.equal(filesNote(page), "");
  });
}

test("a prompt goes as it was when you sent it, whatever changes while its session is made", async (t) => {
  const created = Promise.withResolvers<unknown>();
  const session = makeSession();
  const page = await openToSend(t, {
    routes: {
      "POST /api/sessions": () => created.promise,
      "GET /api/sessions/s1": () => session,
    },
  });
  await insertReview(page);
  pickFiles(page, [png("one.png", "1"), png("two.png", "2")]);
  await page.settled();
  await send(page);
  page.get('#files [aria-label="Remove one.png"]').click();
  pickFiles(page, [png("three.png", "3")]);
  await insertReview(page);
  created.resolve(session);
  await page.settled();

  const { text, attachments, hints } = sentMessage(page);
  assert.equal(text, REVIEW_TEXT);
  assert.deepEqual(
    attachments.map(({ name }) => name),
    ["one.png", "two.png"],
  );
  assert.deepEqual(hints.library, { name: "review", text: REVIEW_TEXT });
  assert.deepEqual(chipNames(page), ["three.png"]);
});

const privateBox = (page: Dashboard) => page.get<HTMLInputElement>("#private");
const routingOptions = (page: Dashboard) => ({
  backend: page.get<HTMLSelectElement>("#backend"),
  effort: page.get<HTMLSelectElement>("#effort"),
  priority: page.get<HTMLSelectElement>("#priority"),
});

/** A new chat with a prompt sent, whose session isn't made until `create` is called. */
async function openToCreate(t: TestContext, setUp: (page: Dashboard) => void) {
  const created = Promise.withResolvers<unknown>();
  const sessions = [makeSession({ id: "s2", title: "In a folder", folder: SITE })];
  const efforts: StatusBackend["efforts"] = ["low", "high"];
  const page = await openToSend(t, {
    status: { ...status, backends: status.backends.map((entry) => ({ ...entry, efforts })) },
    sessions,
    routes: { "POST /api/sessions": () => created.promise },
  });
  setUp(page);
  await send(page, "Fix the header");
  const create = async () => {
    const session = makeSession();
    sessions.push(session);
    created.resolve(session);
    await page.settled();
  };
  return { page, create };
}

for (const marked of [true, false]) {
  const [was, now] = marked ? ["marked", "unmarked"] : ["not marked", "marked"];
  test(`a prompt ${was} Private goes that way if the box is ${now} while its session is made`, async (t) => {
    const { page, create } = await openToCreate(t, (page) => {
      privateBox(page).checked = marked;
    });
    privateBox(page).click();
    assert.equal(privateBox(page).checked, !marked);
    await create();

    assert.equal(sentMessage(page).hints.private, marked);
    assert.equal(privateBox(page).checked, !marked, "your change stays for the next prompt");
  });
}

for (const { option, sent, next } of [
  { option: "backend", sent: "haiku-api", next: "codex" },
  { option: "effort", sent: "high", next: "low" },
  { option: "priority", sent: "quality", next: "fast" },
] as const) {
  test(`a prompt goes with the ${option} picked when you sent it, not one picked while its session is made`, async (t) => {
    const { page, create } = await openToCreate(t, (page) => {
      page.pick(routingOptions(page)[option], sent);
    });
    page.pick(routingOptions(page)[option], next);
    await create();

    assert.equal(sentMessage(page).hints[option], sent);
    assert.equal(routingOptions(page)[option].value, next, "your change stays for the next prompt");
  });
}

test("a prompt keeps its options if you open a folder session while its session is made", async (t) => {
  const { page, create } = await openToCreate(t, (page) => {
    const { backend, effort, priority } = routingOptions(page);
    page.pick(backend, "haiku-api");
    page.pick(effort, "high");
    page.pick(priority, "cheap");
    privateBox(page).checked = true;
  });
  page.get('[data-id="s2"] .session-row').click();
  await page.settled();
  assert.equal(routingOptions(page).backend.value, "auto", "that model can't work in a folder");
  await create();

  assert.deepEqual(sentMessage(page).hints, {
    backend: "haiku-api",
    effort: "high",
    priority: "cheap",
    private: true,
  });
});

test("a library prompt added to while it is sent keeps its name for the next send", async (t) => {
  const { page, finish } = await openToWait(t);
  await insertReview(page);
  await send(page);
  promptBox(page).value = `${REVIEW_TEXT} Check the tests too.`;
  await finish();

  await send(page);
  const next = page.posted("/api/sessions/s1/messages")[1] as SentMessage;
  assert.equal(next.text, `${REVIEW_TEXT} Check the tests too.`);
  assert.deepEqual(next.hints.library, { name: "review", text: REVIEW_TEXT });
});

test("a send that fails keeps what it sent and what was added since", async (t) => {
  const { page, finish } = await openToWait(t);
  pickFiles(page, [png("before.png", "old")]);
  await page.settled();
  await send(page, "Fix the header");
  promptBox(page).value = "Fix the header and footer";
  pickFiles(page, [png("after.png", "new")]);
  await page.settled();
  await finish(Response.json({ error: "Attachment too large" }, { status: 413 }));

  assert.equal(composerStatus(page), "Attachment too large");
  assert.equal(promptBox(page).value, "Fix the header and footer");
  assert.deepEqual(chipNames(page), ["before.png", "after.png"]);
});

for (const { what, typed, left } of [
  { what: "clears the text it sent", typed: "Fix the header", left: "" },
  { what: "keeps text typed there", typed: "Something else", left: "Something else" },
]) {
  test(`a send that ends after you open another session ${what}`, async (t) => {
    const sessions = [makeSession(), makeSession({ id: "s2", title: "Other" })];
    const { page, finish } = await openToWait(t, { sessions, hash: "s1" });
    await send(page, "Fix the header");
    page.get('[data-id="s2"] .session-row').click();
    await page.settled();
    promptBox(page).value = typed;
    await finish();

    assert.equal(promptBox(page).value, left);
    assert.equal(page.window.location.hash, "#s2", "the session you opened stays open");
  });
}

const threadText = (page: Dashboard) => page.get("#thread").textContent ?? "";

/** Opens a new chat or session s2 while a prompt is being sent. */
const waysToLeave = [
  { where: "a new chat", opener: "#new-session", hash: "", shows: "What are you working on?" },
  { where: "another session", opener: '[data-id="s2"] .session-row', hash: "#s2", shows: "Hello" },
];
const other = () =>
  makeSession({ id: "s2", title: "Other", messages: [{ role: "user", content: "Hello" }] });

for (const { where, opener, hash, shows } of waysToLeave) {
  const assertStayed = (page: Dashboard) => {
    assert.equal(page.window.location.hash, hash);
    assert.ok(threadText(page).includes(shows), `${where} is still shown`);
  };

  test(`a send that ends after you open ${where} leaves you there`, async (t) => {
    const { page, finish } = await openToWait(t, {
      sessions: [makeSession(), other()],
      hash: "s1",
    });
    await send(page, "Fix the header");
    page.get(opener).click();
    await page.settled();
    await finish();

    assertStayed(page);
    assert.equal(composerStatus(page), "");
    assert.equal(sentMessage(page).text, "Fix the header");
  });

  test(`a session made after you open ${where} gets its prompt and leaves you there`, async (t) => {
    const created = Promise.withResolvers<unknown>();
    const sessions = [other()];
    const page = await openToSend(t, {
      sessions,
      routes: { "POST /api/sessions": () => created.promise },
    });
    await send(page, "Fix the header");
    page.get(opener).click();
    await page.settled();
    sessions.push(makeSession());
    created.resolve(sessions[1]);
    await page.settled();

    assertStayed(page);
    assert.equal(composerStatus(page), "");
    assert.equal(sentMessage(page).text, "Fix the header");
    assert.equal(page.all('[data-id="s1"]').length, 1, "the session it made is in the sidebar");
  });

  test(`a send that fails after you open ${where} says it was for another session`, async (t) => {
    const { page, finish } = await openToWait(t, {
      sessions: [makeSession(), other()],
      hash: "s1",
    });
    await send(page, "Fix the header");
    page.get(opener).click();
    await page.settled();
    await finish(Response.json({ error: "Attachment too large" }, { status: 413 }));

    assertStayed(page);
    assert.equal(
      composerStatus(page),
      "Your prompt in another session wasn't sent: Attachment too large",
    );
    assert.equal(promptBox(page).value, "Fix the header", "you can send it again");
  });
}

const ROUTED: Decision = {
  task: "chat",
  complexity: 1,
  priority: "balanced",
  backend: "codex",
  label: "codex",
  effort: null,
  reason: "Has quota left.",
  decidedBy: "heuristic",
  private: false,
  privateReasons: [],
  fallbacks: [],
  candidates: [
    {
      id: "codex",
      label: "codex",
      account: "claude",
      score: 5,
      skill: 5,
      headroom: 1,
      quotaKnown: false,
      costClass: "subscription",
      listPrice: null,
      effort: null,
      benchmark: null,
    },
  ],
  excluded: [],
};

/** Session s1 with an answered prompt, whose rerun waits until `finish` gives the server's answer. */
async function openToRerun(t: TestContext) {
  const answer = Promise.withResolvers<unknown>();
  const session = makeSession({
    messages: [
      { role: "user", content: "Sort this list" },
      { role: "assistant", content: "Sorted." },
    ],
    decision: ROUTED,
  });
  const page = await openToSend(t, {
    sessions: [session, other()],
    hash: "s1",
    routes: { "POST /api/sessions/s1/rerun": () => answer.promise },
  });
  page.get<HTMLButtonElement>("#override button").click();
  await page.settled();
  const finish = async (reply: unknown = { ok: true }) => {
    answer.resolve(reply);
    await page.settled();
    assert.equal(page.posted("/api/sessions/s1/rerun").length, 1, "one rerun was asked for");
  };
  return { page, session, finish };
}

for (const { where, opener, hash, shows } of waysToLeave) {
  for (const { what, reply, says } of [
    { what: "accepted", reply: () => ({ ok: true }), says: "" },
    {
      what: "refused",
      reply: () => Response.json({ error: "No such model" }, { status: 400 }),
      says: "Your rerun in another session didn't start: No such model",
    },
  ]) {
    test(`a rerun ${what} after you open ${where} leaves you there`, async (t) => {
      const { page, finish } = await openToRerun(t);
      page.get(opener).click();
      await page.settled();
      await finish(reply());

      assert.equal(page.window.location.hash, hash);
      assert.ok(threadText(page).includes(shows), `${where} is still shown`);
      assert.equal(composerStatus(page), says);
    });
  }
}

test("a rerun accepted while its session is open shows what the server has now", async (t) => {
  const { page, session, finish } = await openToRerun(t);
  session.messages.push({ role: "assistant", content: "Sorted again." });
  await finish();

  assert.equal(page.window.location.hash, "#s1");
  assert.match(threadText(page), /Sorted again\./);
});

test("a rerun refused while its session is open says why", async (t) => {
  const { page, finish } = await openToRerun(t);
  await finish(Response.json({ error: "No such model" }, { status: 400 }));

  assert.equal(composerStatus(page), "No such model");
});

test("a send that ends after you leave its session and come back shows the prompt", async (t) => {
  const session = makeSession();
  const { page, finish } = await openToWait(t, { sessions: [session, other()], hash: "s1" });
  await send(page, "Fix the header");
  page.get("#new-session").click();
  page.get('[data-id="s1"] .session-row').click();
  await page.settled();
  session.messages.push({ role: "user", content: "Fix the header" });
  await finish();

  assert.equal(page.window.location.hash, "#s1");
  assert.match(threadText(page), /Fix the header/);
});

test("a session made after you open the epic page leaves the epic in the address", async (t) => {
  const created = Promise.withResolvers<unknown>();
  const session = makeSession();
  const page = await openToSend(t, {
    routes: {
      "GET /api/apps/repos": () => ({ repos: [] }),
      "POST /api/sessions": () => created.promise,
      "GET /api/sessions/s1": () => session,
    },
  });
  await send(page, "Fix the header");
  page.get("#new-epic").click();
  await page.settled();
  created.resolve(session);
  await page.settled();

  assert.equal(page.get("#epic").hidden, false);
  assert.equal(page.window.location.hash, "", "a draft epic has no address");
  assert.equal(sentMessage(page).text, "Fix the header");
});

/** A new chat with a prompt in the box. Sending it starts a run that goes on until it is stopped. */
async function openToRun(t: TestContext) {
  const run = new RunStream();
  const session = makeSession();
  const page = await openToSend(t, {
    routes: {
      // A copy, as the page would get over the network.
      "GET /api/sessions/s1": () => structuredClone(session),
      "GET /api/sessions/s1/events": run.route,
      "POST /api/sessions/s1/messages": () => {
        session.status = "running";
        return { ok: true };
      },
      "POST /api/sessions/s1/stop": () => {
        session.status = "idle";
        run.end();
        return { ok: true };
      },
    },
  });
  promptBox(page).value = "Fix the header";
  const button = page.get<HTMLButtonElement>("#send");
  /**
   * Clicks Send as a browser would. `detail` is its count of clicks in a row, 0 from the keyboard,
   * and `at` is when the click was made, in milliseconds.
   */
  const click = async (detail: number, at: number) => {
    const event = new page.window.MouseEvent("click", { bubbles: true, cancelable: true, detail });
    Object.defineProperty(event, "timeStamp", { value: at });
    button.dispatchEvent(event as unknown as Event);
    await page.settled();
  };
  const stops = () => page.posted("/api/sessions/s1/stop").length;
  return { page, button, click, stops };
}

for (const { what, detail, after } of [
  { what: "a double-click", detail: 2, after: 200 },
  { what: "a slow double-click", detail: 2, after: 900 },
  { what: "a quick second click the browser counts as a new one", detail: 1, after: 200 },
]) {
  test(`${what} on Send sends one prompt and leaves it running`, async (t) => {
    const { page, button, click, stops } = await openToRun(t);
    await click(1, 10_000);
    assert.equal(button.textContent, "Stop", "the run has started by the second click");
    await click(detail, 10_000 + after);

    assert.equal(sentMessage(page).text, "Fix the header");
    assert.equal(stops(), 0);
    assert.equal(button.textContent, "Stop");

    await click(1, 12_000);
    assert.equal(stops(), 1, "a separate click still stops it");
    assert.equal(button.textContent, "Send");
  });
}

test("the keyboard stops a run, even right after a click on Send", async (t) => {
  const { button, click, stops } = await openToRun(t);
  await click(1, 10_000);
  // Browsers turn Enter and Space on a focused button into a click with a count of 0.
  await click(0, 10_100);
  assert.equal(stops(), 1);
  assert.equal(button.textContent, "Send");
});

test("a click on Stop right after sending with Enter stops the run", async (t) => {
  const { page, button, click, stops } = await openToRun(t);
  page.press(promptBox(page), "Enter");
  await page.settled();
  assert.equal(button.textContent, "Stop");
  await click(1, 100);
  assert.equal(stops(), 1);
});

const privateNote = (page: Dashboard) => page.get("#private-note").textContent;

/** The models in the Model menu that can't be picked. */
const refusedModels = (page: Dashboard) =>
  page.all<HTMLOptionElement>("#backend option:disabled").map((option) => option.value);

/** Session s1, kept private as given, beside s2, which isn't, with one model not trusted. */
function openKeptPrivate(t: TestContext, overrides: Partial<Session>, hash = "s1") {
  const untrusted: StatusBackend = { ...backend("open", true), trust: "low" };
  return openToSend(t, {
    status: { ...status, backends: [...status.backends, untrusted] },
    sessions: [makeSession(overrides), makeSession({ id: "s2" })],
    hash,
  });
}

test("a session with a private prompt says the next one will be private, and why", async (t) => {
  const page = await openKeptPrivate(t, { keptPrivate: { marked: true, reasons: [] } });

  assert.match(privateNote(page) ?? "", /next prompt will be private.*a prompt sent as Private\./);
  assert.equal(page.get("#private-note").getAttribute("role"), "status");
  assert.equal(privateBox(page).getAttribute("aria-describedby"), "private-note");
  assert.ok(privateBox(page).checked && privateBox(page).disabled, "the box is ticked and fixed");
  assert.deepEqual(refusedModels(page), ["open"]);

  await send(page, "next");
  assert.equal(sentMessage(page).hints.private, false, "the server is told what you ticked");
});

test("the note names what looks sensitive in the session", async (t) => {
  const keptPrivate = { marked: true, reasons: ["API key", "SSN"] };
  const page = await openKeptPrivate(t, { keptPrivate });
  assert.match(
    privateNote(page) ?? "",
    /a prompt sent as Private and text that looks sensitive \(API key, SSN\)\./,
  );
});

for (const ticked of [false, true]) {
  test(`leaving a session kept private puts Private back ${ticked ? "on" : "off"}`, async (t) => {
    const page = await openKeptPrivate(t, { keptPrivate: { marked: true, reasons: [] } }, "s2");
    const looksAsBefore = () => {
      assert.equal(privateNote(page), "");
      assert.equal(privateBox(page).checked, ticked);
      assert.equal(privateBox(page).disabled, false);
      assert.deepEqual(refusedModels(page), []);
    };
    privateBox(page).checked = ticked;
    looksAsBefore();
    page.pick(routingOptions(page).backend, "open");

    page.get('[data-id="s1"] .session-row').click();
    await page.settled();
    assert.ok(privateBox(page).checked && privateBox(page).disabled);
    assert.equal(routingOptions(page).backend.value, "auto", "that model isn't trusted here");

    page.get("#new-session").click();
    await page.settled();
    looksAsBefore();
  });
}

test("a session autopilot holds says nothing of a next prompt, as it takes none", async (t) => {
  const page = await openKeptPrivate(t, {
    held: "Autopilot is building here.",
    keptPrivate: { marked: true, reasons: [] },
  });
  assert.equal(privateNote(page), "");
});
