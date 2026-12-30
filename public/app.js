import {
  autopilotStatus,
  autopilotSummary,
  capsText,
  lastChecked,
  readyNote,
  readyPrompt,
  removable,
  handbackAdvice,
  removePrompt,
  renderKey,
  STATE_LABELS,
  stateTone,
} from "./autopilot.js";
import { ARTIFICIAL_ANALYSIS_SITE, benchmarkNote, benchmarkSummary } from "./benchmarks.js";
import { createEpics } from "./epics.js";
import {
  accountName,
  accountStatus,
  costGapNote,
  creditBalanceLabel,
  creditNote,
  credentialNote,
  hasPausedModel,
  isModelPaused,
  isSetUp,
  limitModelName,
  modelsPausedUntil,
  readyGroups,
  resetNote,
  stopNote,
  usageGroups,
} from "./limits.js";
import { parseMarkdown } from "./markdown.js";
import { menuPosition, nextMenuItem, sessionMenuItems } from "./menu.js";
import { rerunDefaults, rerunGroups, rerunState } from "./override.js";
import {
  carriesFiles,
  droppedFiles,
  filesTooLarge,
  guardFileDrops,
  messageTooLarge,
  pastedImages,
  SIZE_NOTE,
  thumbnailSource,
} from "./paste.js";
import {
  EFFORT_LABELS,
  addToReply,
  callEffortText,
  emptyReply,
  oncePerFrame,
  replyAnnouncement,
  replyMeta,
} from "./reply.js";
import { tokensBlock } from "./tokens.js";
import { createTabs } from "./tabs.js";
import { createSetup, isPickable, modelOptionsKey, serverState } from "./setup.js";
import {
  deleteManyPrompt,
  filterSessions,
  focusAfterRedraw,
  folderLabel,
  groupSessions,
  keepSelected,
  newSessionLabel,
  selectRange,
  selectableIds,
  sessionsChanged,
  shouldReload,
  visibleSessions,
} from "./sidebar.js";

const $ = (id) => document.getElementById(id);

const state = {
  /** What is attached in the new chat, until its first prompt makes it a session. */
  newChat: newBasket(),
  /** What is attached in each session that has had files here, by session id. */
  baskets: new Map(),
  prompts: [],
  /** The MCP servers still connecting when the prompts were read. */
  promptsPending: [],
  selectedPrompt: null,
  /** The library prompt last put in the composer, so the router can tell it from your words. */
  library: null,
  /** The models the Model menu lists, so it is rebuilt only when linking changes them. */
  modelOptions: null,
  backends: [],
  /** Autopilot's builds as last loaded, which an epic's goals link to. */
  builds: [],
  /** Accounts in config order, for grouping models. */
  accounts: [],
  /** Summaries of every session, newest first. */
  sessions: [],
  /** Which sessions the sidebar lists: the main list, or the archived ones. */
  showArchived: false,
  /** Picking sessions to delete together: clicking a row ticks it instead of opening it. */
  selecting: false,
  /** Ids of the sessions ticked while selecting, kept to those on screen and not running. */
  selected: [],
  /** The open session, or null for a new one that starts on the first prompt. */
  activeId: null,
  activeStatus: "idle",
  /** The open session as last loaded, or null. */
  session: null,
  /** The open session's folder, or the one picked for a new session. Null is a tool-free chat. */
  activeFolder: null,
  /** Following the open session's run. Aborting it leaves the run going on the server. */
  follow: null,
  /** The session whose reply is read out when it ends, or null: the open one, while it runs. */
  awaitedReply: null,
  sending: false,
  /** Whether you had ticked Private before a session kept private took the box over, or null. */
  ownPrivate: null,
  /** The hold message the composer shows, so it can be cleared when the hold ends. */
  shownHold: "",
  folders: { roots: [], folders: [], recent: [] },
};

const COLLAPSED_KEY = "switchboard.collapsedFolders";
/** Folder groups you closed in the sidebar, kept across reloads. */
const collapsed = new Set(readStored(COLLAPSED_KEY));
const EMPTY = document.getElementById("empty").cloneNode(true);

function readStored(key) {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

/** Lowest first, matching the server's levels. */
const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const tabs = createTabs($("rail-tabs"), el);

/** Tells the server a dashboard page is asking, so npm start can reuse it: see src/reuse-tab.ts. */
const PAGE = { "x-switchboard-page": "1" };

async function api(url, body, method, signal) {
  const options = body
    ? {
        method: method ?? "POST",
        headers: { ...PAGE, "content-type": "application/json" },
        body: JSON.stringify(body),
      }
    : { method: method ?? "GET", headers: PAGE };
  const response = await fetch(url, { ...options, signal });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data;
}

/**
 * Renders a model's reply as Markdown, built with createElement so it is never parsed as HTML.
 * A reply that can't be drawn that way shows as plain text, so it can't keep its session shut.
 */
function renderMarkdown(container, text) {
  try {
    container.replaceChildren(...parseMarkdown(text).map(blockNode));
  } catch {
    renderText(container, text);
  }
}

const INLINE_TAGS = { strong: "strong", em: "em", del: "del" };

function blockNode(block) {
  switch (block.type) {
    case "heading":
      return withInline(el(`h${block.level}`), block.children);
    case "paragraph":
      return withInline(el("p"), block.children);
    case "code": {
      const pre = el("pre");
      pre.append(el("code", "", block.text));
      return pre;
    }
    case "quote": {
      const quote = el("blockquote");
      quote.append(...block.children.map(blockNode));
      return quote;
    }
    case "list": {
      const list = el(block.ordered ? "ol" : "ul");
      if (block.ordered && block.start !== 1) list.start = block.start;
      for (const item of block.items) {
        const li = el("li");
        for (const child of item) {
          // A tight list's items hold their text directly, without paragraph spacing.
          if (block.tight && child.type === "paragraph") li.append(...inlineNodes(child.children));
          else li.append(blockNode(child));
        }
        list.append(li);
      }
      return list;
    }
    case "table": {
      const table = el("table");
      const row = (cells, tag) => {
        const tr = el("tr");
        cells.forEach((cell, column) => {
          const node = withInline(el(tag), cell);
          if (block.align[column]) node.style.textAlign = block.align[column];
          tr.append(node);
        });
        return tr;
      };
      const head = el("thead");
      head.append(row(block.head, "th"));
      const body = el("tbody");
      body.append(...block.rows.map((cells) => row(cells, "td")));
      table.append(head, body);
      const wrap = el("div", "table-wrap");
      wrap.append(table);
      return wrap;
    }
    default:
      return el("hr");
  }
}

function withInline(node, children) {
  node.append(...inlineNodes(children));
  return node;
}

function inlineNodes(children) {
  return children.map((node) => {
    switch (node.type) {
      case "text":
        return document.createTextNode(node.text);
      case "break":
        return el("br");
      case "code":
        return el("code", "", node.text);
      case "link": {
        const link = withInline(el("a"), node.children);
        link.href = node.href;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        return link;
      }
      default:
        return withInline(el(INLINE_TAGS[node.type]), node.children);
    }
  });
}

/** Renders fenced code and paragraphs with textContent, so a prompt is shown as it was typed. */
function renderText(container, text) {
  container.replaceChildren();
  const parts = text.split(/```[^\n]*\n?/);
  parts.forEach((part, index) => {
    if (index % 2 === 1) {
      const pre = el("pre");
      pre.append(el("code", "", part.replace(/\n$/, "")));
      container.append(pre);
      return;
    }
    for (const paragraph of part.split(/\n{2,}/)) {
      if (paragraph.trim()) container.append(el("p", "", paragraph.trim()));
    }
  });
}

function addMessage(role, text = "", meta = "") {
  $("empty")?.remove();
  const wrapper = el("article", `message ${role}`);
  const metaNode = el("div", "meta", meta);
  const body = el("div", "body");
  const foot = el("div", "foot");
  if (meta) wrapper.append(metaNode);
  wrapper.append(body, foot);
  if (text) (role === "assistant" ? renderMarkdown : renderText)(body, text);
  $("thread").append(wrapper);
  return { wrapper, metaNode, body, foot };
}

/** Where the last scroll to the bottom ended. Infinity once you've scrolled up from there. */
let followedTo = Infinity;

function scrollThread() {
  const thread = $("thread");
  thread.scrollTop = thread.scrollHeight;
  followedTo = thread.scrollTop;
}

/**
 * True while you're at the bottom, or haven't scrolled up since the page last took you there: an
 * image that loads or a composer that grows moves the bottom without you moving.
 */
function following() {
  const { scrollTop, scrollHeight, clientHeight } = $("thread");
  // Hidden behind an epic, it has no size or position. The browser gives your place back after.
  if (!clientHeight) return false;
  // Browsers round positions, so they can be a pixel or so out.
  if (scrollHeight - clientHeight - scrollTop <= 2) return true;
  if (scrollTop < followedTo - 2) followedTo = Infinity;
  return scrollTop >= followedTo - 2;
}

/** Draws part of a reply, and keeps the bottom in view if that's where you were. */
function drawFollowing(draw) {
  const follow = following();
  const drawn = draw();
  if (follow) scrollThread();
  return drawn;
}

/** The conversation's folds, each under a key that is the same after a redraw. */
function threadFolds() {
  return [...$("thread").children].flatMap((message, index) =>
    [...message.querySelectorAll("details")].map((fold) => [`${index} ${fold.className}`, fold]),
  );
}

function formatWindow(window) {
  return (
    { minute: "this minute", hour: "this hour", "5h": "5 hours", day: "24 hours" }[window] ??
    (window === "week" ? "7 days" : "this month")
  );
}

const PROVIDERS = {
  copilot: "GitHub",
  claude: "Claude",
  codex: "OpenAI",
  antigravity: "Antigravity",
};
const UNITS = { requests: " requests", tokens: " tokens", credits: " AI credits" };
const PROVIDER_WINDOWS = {
  "5h": "5-hour limit",
  week: "Weekly limit",
  month: "This month",
};

function formatAmount(value, metric) {
  if (metric === "usd") return `$${value.toFixed(value < 1 ? 3 : 2)}`;
  if (metric === "percent") return `${Math.round(value)}%`;
  return Math.round(value).toLocaleString();
}

function formatTime(ms) {
  const minutes = Math.max(1, Math.round((ms - Date.now()) / 60000));
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 2880) return `${Math.round(minutes / 60)} h`;
  return `${Math.round(minutes / 1440)} days`;
}

/**
 * Shows each limit in its provider's own unit: AI credits, percent of a window, or a credit
 * balance, which has no total, so it shows only what is left.
 */
function limitAmount(limit) {
  if (limit.metric === "percent") return `${formatAmount(limit.used, "percent")} used`;
  if (limit.window === "balance") {
    return `${limit.limit.toLocaleString(undefined, { maximumFractionDigits: 2 })} credits left`;
  }
  const unit = UNITS[limit.metric] ?? "";
  return `${formatAmount(limit.used, limit.metric)} / ${formatAmount(limit.limit, limit.metric)}${unit}`;
}

/** Names a provider's limit. One on a single model says which, such as "Spark · 5-hour limit". */
function providerLimitName(limit, model) {
  const length = PROVIDER_WINDOWS[limit.window] ?? formatWindow(limit.window);
  return model ? `${model} · ${length}` : length;
}

/** What a limit is, whose it is, and when it resets if the provider says. */
function limitWindow(limit, account, model) {
  if (limit.window === "balance") return creditBalanceLabel(account);
  if (account.source !== "provider") {
    return `${formatWindow(limit.window)}, your ${limit.metric === "usd" ? "budget" : "limit"}`;
  }
  const name = providerLimitName(limit, model);
  return limit.resetsAt ? `${name}, resets in ${formatTime(limit.resetsAt)}` : name;
}

/**
 * Says where an account's numbers came from, or why there are none. Nothing is estimated:
 * an account shows its provider's numbers, caps you set, or says it has no numbers.
 */
/** The provider is turning usage reads away for now, so asking again would only extend it. */
const rateLimited = (account) => Boolean(account.liveRetryAt && account.liveRetryAt > Date.now());

function usageSource(account) {
  const provider = PROVIDERS[account.liveSource];
  const own = account.limits.length ? " Showing only the limits you set." : "";
  if (!provider) {
    if (account.limits.length) return null;
    return "No usage numbers: this app can't read this account's usage. It pauses if the provider reports a limit.";
  }
  const next = rateLimited(account) ? ` Checking again in ${formatTime(account.liveRetryAt)}.` : "";
  if (account.source === "provider") {
    const minutes = Math.round((Date.now() - account.checkedAt) / 60000);
    const checked = minutes < 1 ? "just now" : `${minutes} min ago`;
    const failed = account.liveError ? ` Latest read failed: ${account.liveError}.` : "";
    return `From ${provider}, checked ${checked}.${failed}${next}`;
  }
  if (!account.liveError) return `Reading usage from ${provider}…`;
  return `No usage numbers from ${provider}: ${account.liveError}.${next}${own}`;
}

function setBar(bar, share, tone) {
  const fill = el("span", tone);
  fill.style.width = `${Math.max(0, Math.min(100, share * 100))}%`;
  bar.replaceChildren(fill);
}

/**
 * Lists the accounts that are set up and have usage left. Accounts that aren't set up are left
 * out (Setup covers them); used-up ones fold into one closed group, so you can still check them
 * or switch Copilot's billing source.
 */
function renderUsage(status) {
  const container = $("usage");
  const wasOpen = Boolean(container.querySelector("details[open]"));
  const focus = usageFocus(container);
  container.replaceChildren();
  const { shown, usedUp } = usageGroups(status.accounts, status.backends);
  if (!shown.length) container.append(el("p", "muted", "No account has usage left right now."));
  for (const account of shown) container.append(accountRow(account, status));
  if (usedUp.length) {
    const details = el("details", "backend-group");
    details.open = wasOpen;
    const summary = el("summary", "", `Out of usage: ${usedUp.length}`);
    summary.dataset.focus = "used-up";
    details.append(summary);
    for (const account of usedUp) details.append(accountRow(account, status));
    container.append(details);
  }
  if (focus) restoreUsageFocus(container, focus);
}

/**
 * The usage control a Check now press came from. The button is disabled while it reads, which
 * can drop focus to the page, so the redraw after the read finds its way back from this.
 */
let usagePressed = null;

/** Which usage control has focus, and its account, so a redraw can put focus back. */
function usageFocus(container) {
  const pressed = usagePressed;
  usagePressed = null;
  const active = document.activeElement;
  if (active && container.contains(active)) {
    return { key: active.dataset.focus, account: active.closest(".account")?.dataset.account };
  }
  // Focus fell to the page while the press ran; anywhere else, you moved it yourself.
  const dropped = !active || active === document.body;
  return dropped ? pressed : null;
}

/**
 * Focuses the same control again, or the first control left in its account's row, such as Resume
 * once Pause is gone. Inside the closed Out of usage group, the group's summary takes it.
 */
function restoreUsageFocus(container, { key, account }) {
  const enabled = (node) => !node.disabled;
  const controls = [...container.querySelectorAll("[data-focus]")].filter(enabled);
  const row = [...container.querySelectorAll(".account")].find(
    (node) => node.dataset.account === account,
  );
  let target =
    controls.find((node) => node.dataset.focus === key) ??
    (row && [...row.querySelectorAll("[data-focus]")].find(enabled));
  if (!target) return;
  const group = target.closest("details");
  if (group && !group.open) target = group.querySelector("summary");
  target.focus({ preventScroll: true });
}

function accountRow(account, status) {
  const usable = isSetUp(account, status.backends);
  const [tone, label] = accountStatus(account, status.backends);
  const row = el("div", "account");
  row.dataset.account = account.id;
  const head = el("div", "account-head");
  // Together, so with a long name they move below it as one.
  const controls = el("div", "account-controls");
  controls.append(el("span", `status ${tone}`, label));
  head.append(el("span", "label", accountName(account)), controls);

  if (usable) {
    // With only some models paused, the account can still be paused as a whole.
    if (account.cooldownUntil) {
      controls.append(cooldownButton(account, "Resume", `Resume ${account.label}`, null));
    } else {
      if (hasPausedModel(account, status.backends)) {
        const label = `Resume all paused models on ${account.label}`;
        controls.append(cooldownButton(account, "Resume", label, null));
      }
      controls.append(cooldownButton(account, "Pause", `Pause ${account.label}`, 60));
    }
  }
  row.append(head);

  for (const limit of account.limits) {
    const line = el("div", "limit");
    const textRow = el("div", "limit-text");
    textRow.append(
      el("span", "", limitAmount(limit)),
      el(
        "span",
        "",
        limitWindow(limit, account, limitModelName(limit, status.backends, account.id)),
      ),
    );
    // A balance has no total to measure against, so it gets no bar.
    if (limit.window === "balance") {
      line.append(textRow);
      row.append(line);
      continue;
    }
    const bar = el("div", "bar");
    bar.setAttribute("role", "img");
    bar.setAttribute("aria-label", `${Math.round((1 - limit.remaining) * 100)}% used`);
    const barTone = limit.remaining <= 0 ? "critical" : limit.remaining < 0.2 ? "warning" : "";
    setBar(bar, 1 - limit.remaining, barTone);
    line.append(textRow, bar);
    const note = limit.metric === "usd" ? costGapNote(account.costGaps?.[limit.window]) : null;
    if (note) line.append(el("div", "limit-note", note));
    row.append(line);
  }
  const reset = resetNote(account, (limit) =>
    providerLimitName(limit, limitModelName(limit, status.backends, account.id)),
  );
  if (reset) row.append(el("div", "cooldown", reset));
  const spending = creditNote(account);
  if (spending) row.append(el("div", "cooldown", spending));
  if (account.cooldownUntil) {
    row.append(
      el(
        "div",
        "cooldown",
        `${account.cooldownReason}. Back in ${formatTime(account.cooldownUntil)}.`,
      ),
    );
  }
  const pauseEnds = modelsPausedUntil(account, status.backends);
  if (pauseEnds) {
    row.append(
      el("div", "cooldown", `No model is ready. The first pause ends in ${formatTime(pauseEnds)}.`),
    );
  }
  const source = usable ? usageSource(account) : null;
  if (source) row.append(el("div", "cooldown", source));
  const stopped = usable ? stopNote(account, formatTime) : null;
  if (stopped) row.append(el("div", "cooldown", stopped));
  if (usable && account.liveSource) row.append(...usageActions(account));
  return row;
}

/** Pauses an account for some minutes, or with null, clears its pause and its models' pauses. */
function cooldownButton(account, text, label, minutes) {
  const button = el("button", "quiet mini", text);
  button.type = "button";
  button.dataset.focus = `${minutes ? "pause" : "resume"}:${account.id}`;
  button.setAttribute("aria-label", label);
  button.addEventListener("click", async () => {
    await api(`/api/accounts/${account.id}/cooldown`, { minutes }).catch(showStatusError);
    refresh();
  });
  return button;
}

/** GitHub's Copilot settings, where "Usage billed to" picks which billing source pays. */
const COPILOT_SETTINGS = "https://github.com/settings/copilot";

/**
 * Lets you re-read an account's usage right away, and for Copilot, switch billing source.
 * GitHub has no API for that switch, so the link opens the setting and Check now reads it back.
 */
function usageActions(account) {
  const nodes = [];
  const actions = el("div", "account-actions");
  if (account.liveSource === "copilot") {
    if (account.source === "provider" && account.headroom <= 0) {
      nodes.push(
        el(
          "div",
          "cooldown",
          'This billing source is used up. If another source has credits, switch "Usage billed to" on GitHub, then Check now.',
        ),
      );
    }
    const link = el("a", "", "Change billing source");
    link.href = COPILOT_SETTINGS;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.dataset.focus = `billing:${account.id}`;
    actions.append(link);
  }
  const check = el("button", "quiet mini", "Check now");
  check.type = "button";
  check.dataset.focus = `check:${account.id}`;
  check.setAttribute("aria-label", `Check ${account.label} usage now`);
  if (rateLimited(account)) {
    check.disabled = true;
    check.title = `${PROVIDERS[account.liveSource]} is limiting usage checks. Try again in ${formatTime(account.liveRetryAt)}.`;
  }
  check.addEventListener("click", async () => {
    usagePressed = { key: check.dataset.focus, account: account.id };
    check.disabled = true;
    check.textContent = "Checking…";
    await api(`/api/accounts/${account.id}/usage`, {}).catch(showStatusError);
    refresh();
  });
  actions.append(check);
  nodes.push(actions);
  return nodes;
}

function renderMcp(status) {
  const container = $("mcp");
  container.replaceChildren();
  const offline = status.mcp
    .filter((server) => !server.connected && !server.connecting)
    .map(({ name }) => name);
  tabs.flag("tab-system", "mcp", offline.length ? `MCP server offline: ${offline.join(", ")}` : "");
  if (!status.mcp.length) container.append(el("p", "muted", "None configured."));
  for (const server of status.mcp) {
    const row = el("div", "row");
    const { tone, text } = serverState({ ...server, error: null });
    row.append(el("span", "", server.name), el("span", `status ${tone}`, text));
    container.append(row);
    if (!server.connected && server.error) container.append(el("p", "footnote", server.error));
  }
}

/** Backends grouped under their account, in config order. */
function byAccount(status, backends) {
  return status.accounts
    .map((account) => ({ account, backends: backends.filter((b) => b.account === account.id) }))
    .filter((group) => group.backends.length);
}

/** Clears one model's pause, leaving its account's other models as they are. */
function resumeModelButton(backend) {
  const button = el("button", "quiet mini", "Resume");
  button.type = "button";
  button.dataset.focus = `resume:${backend.id}`;
  button.setAttribute("aria-label", `Resume ${backend.label}`);
  button.addEventListener("click", async () => {
    await api("/api/backends/resume", { backend: backend.id }).catch(showStatusError);
    refresh();
  });
  return button;
}

/** Looks again at a local server's models, for one pulled since it was found missing. */
function checkLocalButton(backend) {
  const button = el("button", "quiet mini", "Check again");
  button.type = "button";
  button.dataset.focus = `recheck:${backend.id}`;
  button.setAttribute("aria-label", `Check again for ${backend.label}`);
  button.addEventListener("click", async () => {
    await api("/api/local/recheck", {}).catch(showStatusError);
    refresh();
  });
  return button;
}

function renderBackends(status) {
  const container = $("backends");
  const active = container.contains(document.activeElement) ? document.activeElement : null;
  const focused = active?.dataset.focus;
  const focusedAccount = active?.closest("details")?.dataset.account;
  const open = new Set(
    [...container.querySelectorAll("details[open]")].map((node) => node.dataset.account),
  );
  container.replaceChildren();
  const groups = readyGroups(byAccount(status, status.backends));
  if (!groups.length) container.append(el("p", "muted", "No backend is ready."));
  for (const group of groups) {
    const ready = group.backends.filter((backend) => backend.ready).length;
    const details = el("details", "backend-group");
    details.dataset.account = group.account.id;
    details.open = open.has(group.account.id);
    const summary = el(
      "summary",
      "",
      `${group.account.label}: ${ready} of ${group.backends.length} ready`,
    );
    details.append(summary);
    const ordered = [...group.backends].sort((a, b) => Number(b.ready) - Number(a.ready));
    for (const backend of ordered) {
      const row = el("div", "row");
      const paused = isModelPaused(backend, group.account);
      const why = paused
        ? `${backend.reason}. Back in ${formatTime(backend.pausedUntil)}`
        : backend.reason || "Unavailable";
      const name = el("span", "", backend.label);
      const credential = credentialNote(backend.credential);
      if (credential) name.append(el("span", "credential", credential));
      row.append(name, backend.ready ? el("span", "status good", "Ready") : el("span", "why", why));
      const measured = benchmarkSummary(backend.benchmark);
      if (measured) row.title = `Artificial Analysis: ${measured}`;
      if (paused) row.append(resumeModelButton(backend));
      else if (backend.localModelMissing) row.append(checkLocalButton(backend));
      details.append(row);
    }
    container.append(details);
    // Focus stays put across a redraw, or moves to the group once a model's Resume is gone.
    if (focusedAccount === group.account.id) {
      const same = [...details.querySelectorAll("[data-focus]")].find(
        (node) => node.dataset.focus === focused,
      );
      (same ?? summary).focus({ preventScroll: true });
    }
  }
  const note = benchmarkNote(status.benchmarks);
  if (note) {
    const line = el("p", "footnote", note.before);
    line.append(artificialAnalysisLink(), note.after);
    container.append(line);
  }
  state.backends = status.backends;
  state.accounts = status.accounts.map(({ id, label }) => ({ id, label }));
  // Linking an account in setup adds models, so the menu follows what is available.
  const options = modelOptionsKey(status.backends);
  if (options !== state.modelOptions) {
    state.modelOptions = options;
    const select = $("backend");
    const picked = select.value;
    select.querySelectorAll("optgroup").forEach((group) => group.remove());
    // A backend with no tasks only makes routing decisions, so it cannot be picked here.
    const available = status.backends.filter(isPickable);
    for (const group of byAccount(status, available)) {
      const optgroup = el("optgroup");
      optgroup.label = group.account.label;
      for (const backend of group.backends) {
        const option = el("option", "", backend.label);
        option.value = backend.id;
        if (backend.fromProvider) {
          option.title = "Listed by the provider. Auto routing skips it until the config scores it";
        }
        optgroup.append(option);
      }
      select.append(optgroup);
    }
    select.value = available.some((backend) => backend.id === picked) ? picked : "auto";
    renderEffortOptions();
    applyModelFilter();
    // The override's effort list needs each model's levels, which arrive with this list.
    renderOverride();
  }
}

/** Why the open session's next prompt is private whatever you tick, as the server says, or null. */
function keptPrivate() {
  const session = state.session?.id === state.activeId ? state.session : null;
  // A session autopilot holds takes no prompt from you.
  return session && !session.held ? (session.keptPrivate ?? null) : null;
}

/** Your own choice in the Private box, which shows as ticked in a session kept private. */
function privateChoice() {
  return state.ownPrivate ?? $("private").checked;
}

/** Says beforehand that the next prompt will be private, and why, with the box ticked and fixed. */
function renderPrivate() {
  const kept = keptPrivate();
  const own = privateChoice();
  state.ownPrivate = kept ? own : null;
  $("private").checked = kept ? true : own;
  $("private").disabled = Boolean(kept);
  let text = "";
  if (kept) {
    const holds = [];
    if (kept.marked) holds.push("a prompt sent as Private");
    if (kept.reasons.length) {
      holds.push(`text that looks sensitive (${kept.reasons.join(", ")})`);
    }
    text =
      `Your next prompt will be private: this session's history goes with it, and holds ` +
      `${holds.join(" and ")}. Models not trusted with private data can't be picked.`;
  }
  const note = $("private-note");
  // Written only when it changes, so a redraw isn't read out again.
  if (note.textContent !== text) note.textContent = text;
}

/**
 * In a folder only the CLI backends have tools, and a session kept private stays on trusted
 * models, so the others cannot be picked.
 */
function applyModelFilter() {
  const select = $("backend");
  const agentOnly = Boolean(state.activeFolder);
  const trustedOnly = Boolean(keptPrivate());
  for (const option of select.querySelectorAll("option")) {
    if (option.value === "auto") continue;
    const backend = state.backends.find((entry) => entry.id === option.value);
    option.disabled = (agentOnly && !backend?.agent) || (trustedOnly && backend?.trust !== "high");
  }
  if (select.selectedOptions[0]?.disabled) {
    select.value = "auto";
    renderEffortOptions();
  }
}

/**
 * Fills an effort list: every level when no model is picked, otherwise only the levels the picked
 * model accepts. `preferred` stays selected if the model accepts it.
 */
function fillEffortOptions(select, picked, preferred = select.value) {
  const levels = picked ? picked.efforts : EFFORTS;
  select.replaceChildren(el("option", "", "Auto"));
  select.firstChild.value = "auto";
  for (const level of levels) {
    const option = el("option", "", EFFORT_LABELS[level] ?? level);
    option.value = level;
    select.append(option);
  }
  select.value = levels.includes(preferred) ? preferred : "auto";
  select.disabled = Boolean(picked) && !levels.length;
  select.title = select.disabled ? "This model has no effort setting" : "";
}

function renderEffortOptions() {
  const picked = state.backends.find((backend) => backend.id === $("backend").value);
  fillEffortOptions($("effort"), picked);
}

function renderRecent(status) {
  const body = $("recent");
  body.replaceChildren();
  const labels = new Map(status.backends.map((backend) => [backend.id, backend.label]));
  for (const call of status.recent) {
    const row = el("tr");
    row.append(
      el("td", "", labels.get(call.backend) ?? call.backend),
      el("td", "", call.task),
      el("td", "", call.status),
      recentEffortCell(call),
      el(
        "td",
        "num",
        call.usageUnknown ? "unknown" : (call.inputTokens + call.outputTokens).toLocaleString(),
      ),
    );
    body.append(row);
  }
}

/** The effort a recent call ran at, and why there is none when there isn't. */
function recentEffortCell(call) {
  const { text, title } = callEffortText(call);
  const cell = el("td", "", text);
  if (title) cell.title = title;
  return cell;
}

/** The credit Artificial Analysis's terms ask for wherever its numbers show. */
function artificialAnalysisLink() {
  const link = el("a", "", "Artificial Analysis");
  link.href = ARTIFICIAL_ANALYSIS_SITE;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  return link;
}

function renderDecision(decision) {
  const container = $("route");
  container.replaceChildren();
  container.append(
    el("div", "route-choice", decision.label),
    el("p", "route-reason", decision.reason),
  );
  const tags = el("div", "tags");
  const decider = decision.decidedBy === "heuristic" ? "Scored locally" : decision.decidedBy;
  const effort = decision.effort ? `${EFFORT_LABELS[decision.effort]} effort` : "default effort";
  for (const text of [decision.task, `complexity ${decision.complexity}`, effort, decider]) {
    tags.append(el("span", "tag", text));
  }
  if (decision.private) tags.append(el("span", "tag", "private"));
  const routed = decision.candidates.find((candidate) => candidate.id === decision.backend);
  if (routed?.costClass === "credits") tags.append(el("span", "tag", "spending credits"));
  container.append(tags);
  if (decision.privateReasons.length) {
    container.append(
      el("p", "footnote", `Kept on trusted backends: ${decision.privateReasons.join(", ")}.`),
    );
  }

  const top = decision.candidates.slice(0, 5);
  const max = Math.max(...top.map((candidate) => candidate.score), 0.01);
  for (const candidate of top) {
    const row = el("div", `rank${candidate.id === decision.backend ? " chosen" : ""}`);
    const bar = el("div", "bar");
    bar.setAttribute("role", "img");
    bar.setAttribute("aria-label", `Score ${candidate.score}`);
    setBar(bar, candidate.score / max, "");
    row.append(
      el("span", "name", candidate.label),
      el("span", "value", candidate.score.toFixed(2)),
      bar,
    );
    const quota =
      candidate.costClass === "credits"
        ? "plan used up, spending credits"
        : candidate.quotaKnown
          ? `${Math.round(candidate.headroom * 100)}% quota left`
          : "usage not reported";
    const measured = benchmarkSummary(candidate.benchmark);
    row.title =
      `Estimated skill ${candidate.skill}/10, ${quota}, ${candidate.costClass}` +
      (measured ? `. Artificial Analysis: ${measured}` : "");
    container.append(row);
  }
  if (top.some((candidate) => candidate.benchmark)) {
    const credit = el("p", "footnote", "Benchmarks from ");
    credit.append(artificialAnalysisLink(), ". Hover a model for its numbers.");
    container.append(credit);
  }
}

/** A labelled list in the override form. */
function overrideField(text, select) {
  const label = el("label", "override-field");
  label.append(el("span", "", text), select);
  return label;
}

/**
 * Under the routing decision: rerun the latest prompt on a model and effort you pick, for when you
 * disagree with the router. It starts on the router's pick, so you change only what you need to.
 */
function renderOverride() {
  const container = $("override");
  const session = state.session?.id === state.activeId ? state.session : null;
  const { show, reason } = rerunState(session && { ...session, status: state.activeStatus });
  container.hidden = !show;
  container.replaceChildren();
  if (!show) return;

  const groups = rerunGroups(session.decision, state.backends, state.accounts);
  const options = groups.flatMap((group) => group.options);
  const defaults = rerunDefaults(session.decision, groups);
  const model = el("select");
  for (const group of groups) {
    const optgroup = el("optgroup");
    optgroup.label = group.label;
    for (const entry of group.options) {
      const option = el("option", "", entry.label);
      option.value = entry.id;
      optgroup.append(option);
    }
    model.append(optgroup);
  }
  model.value = defaults.backend;
  const effort = el("select");
  const picked = () => options.find((option) => option.id === model.value);
  fillEffortOptions(effort, picked(), defaults.effort);
  model.addEventListener("change", () => fillEffortOptions(effort, picked()));

  const form = el("form", "override");
  form.setAttribute("aria-labelledby", "override-title");
  const title = el("h3", "", "Disagree? Rerun on");
  title.id = "override-title";
  const submit = el("button", "quiet", "Rerun");
  submit.type = "submit";
  const row = el("div", "override-row");
  row.append(overrideField("Model", model), overrideField("Effort", effort), submit);
  form.append(title, row);
  if (reason || !options.length) {
    model.disabled = true;
    effort.disabled = true;
    submit.disabled = true;
    form.append(el("p", "footnote", reason ?? "No model can take this prompt right now."));
  } else {
    form.append(
      el(
        "p",
        "footnote",
        "Sends the same prompt and history, with no fallback. This answer stays unless the rerun finishes.",
      ),
    );
  }
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    rerun(model.value, effort.value);
  });
  container.append(form);
}

/** The background refresh whose error the status line shows, and that error, or null. */
let refreshError = null;

function showStatusError(error) {
  refreshError = null;
  const status = $("composer-status");
  // A poll that keeps failing the same way isn't read out again each time.
  if (status.textContent !== error.message) status.textContent = error.message;
}

/**
 * Shows why a background refresh failed, until `clearRefreshError` hears that it works again.
 * @param {"status" | "sessions"} source
 */
function showRefreshError(source, error) {
  // The same words from something you did, such as a prompt that wasn't sent, stay when it works.
  if (!refreshError && $("composer-status").textContent === error.message) return;
  showStatusError(error);
  refreshError = { source, message: error.message };
}

/** Takes back the error of a refresh that works again, unless the line says something else now. */
function clearRefreshError(source) {
  if (refreshError?.source !== source) return;
  const shown = $("composer-status").textContent === refreshError.message;
  refreshError = null;
  if (!shown) return;
  $("composer-status").textContent = "";
  // The error may have covered why the open session is read-only.
  renderHold();
}

function autopilotButton(text, label, focus, onClick) {
  const button = el("button", "quiet mini", text);
  button.type = "button";
  button.dataset.focus = focus;
  button.setAttribute("aria-label", label);
  button.addEventListener("click", async () => {
    // Disabling a button moves focus off it, so the redraw is told where focus was.
    button.disabled = true;
    try {
      renderAutopilot(await onClick(), focus);
    } catch (error) {
      showStatusError(error);
      button.disabled = false;
    }
  });
  return button;
}

/**
 * The button on an option that only labels the issue ready again. It asks first, since a build
 * starts from it. The press says which option it was; the server decides whether it may.
 */
function readyButton(build, view, index) {
  const button = el("button", "quiet mini build-ready", "Label it ready");
  button.type = "button";
  const { label } = build.advice.options[index];
  button.setAttribute("aria-label", `Label it ready: issue ${build.issue}, ${label}`);
  button.dataset.focus = `ready:${build.id}:${index}`;
  button.addEventListener("click", async () => {
    if (!confirm(readyPrompt(build, view))) return;
    button.disabled = true;
    // The button goes, so focus moves to the line saying how it went.
    const focus = `ready:${build.id}`;
    const { id, startedAt } = build;
    try {
      renderAutopilot(await api("/api/autopilot/ready", { id, startedAt, option: index }), focus);
    } catch (error) {
      showStatusError(error);
      // The issue has moved on, so what the panel shows is out of date.
      await refreshAutopilot(focus);
    }
    // There's no such line when the press never got there, or a new build took the issue up.
    if ($("autopilot").contains(document.activeElement)) return;
    const controls = [...$("autopilot").querySelectorAll("[data-focus]")];
    const at = (key) => controls.find((node) => node.dataset.focus === key);
    (at(`${focus}:${index}`) ?? at(`issue:${id}`) ?? $("autopilot-cap-input")).focus();
  });
  return button;
}

/**
 * An issue handed back to you laid out as a choice: what you're deciding, each option with what
 * picking it means, the recommended one and why, and the hand-back as autopilot gave it in a fold.
 * An option that only labels the issue ready has a button; the others are done on the issue.
 */
function handbackChoice(build, note, view) {
  const { id, advice } = build;
  const box = el("div", "build-choice");
  const decision = el("p", "app-decision");
  decision.append(el("span", "app-decision-label", "Deciding"), el("strong", "", advice.decision));
  const options = el("ol", "build-options");
  advice.options.forEach((option, index) => {
    const row = el("li", "app-option-text");
    const head = el("span", "app-option-head");
    head.append(el("strong", "", option.label));
    if (index === advice.recommended) head.append(el("span", "tag", "Recommended"));
    row.append(head);
    if (option.detail) row.append(el("span", "app-option-detail", option.detail));
    if (option.action === "ready" && build.relabel !== "done" && !build.pending) {
      row.append(readyButton(build, view, index));
    }
    options.append(row);
  });
  const why = el("p", "footnote app-why");
  why.append(el("strong", "", "Why recommended: "), advice.why, ` Suggested by ${advice.by}.`);
  box.append(decision, options, why);
  const standing = readyNote(build, view);
  if (standing) {
    const line = el("p", "footnote build-note", standing);
    line.tabIndex = -1;
    line.dataset.focus = `ready:${id}`;
    box.append(line);
  }
  if (note) {
    const asked = el("details", "app-asked");
    const summary = el("summary", "", "Why it came back");
    asked.dataset.fold = summary.dataset.focus = `asked:${id}`;
    asked.append(summary, el("p", "", note));
    box.append(asked);
  }
  return box;
}

function buildItem(build, view) {
  const item = el("li", "autopilot-build");
  const head = el("div", "build-head");
  const title = el("span", "build-title");
  const issue = el("a", "build-issue", `#${build.issue}`);
  issue.href = build.url;
  issue.target = "_blank";
  issue.rel = "noopener noreferrer";
  issue.setAttribute("aria-label", `Issue ${build.issue} on GitHub`);
  issue.dataset.focus = `issue:${build.id}`;
  title.append(issue, ` ${build.title}`);
  head.append(title, el("span", `status ${stateTone(build.state)}`, STATE_LABELS[build.state]));
  item.append(head);
  // Notes are also posted on GitHub, where backticks mark code; here they are plain text.
  const note = build.note ? build.note.replaceAll("`", "") : "";
  const advised = handbackAdvice(build);
  if (advised === "ready") item.append(handbackChoice(build, note, view));
  else if (note) item.append(el("p", "footnote build-note", note));
  if (advised === "waiting") {
    item.append(el("p", "footnote muted build-note", "Laying out your options…"));
  }
  const tokens = tokensBlock(el, build.tokens, `tokens:${build.id}`);
  if (tokens) item.append(tokens);
  const actions = el("div", "account-actions");
  if (build.sessionId && state.sessions.some((session) => session.id === build.sessionId)) {
    const open = el("button", "quiet mini", "Open session");
    open.type = "button";
    open.setAttribute("aria-label", `Open the session building issue ${build.issue}`);
    open.dataset.focus = `session:${build.id}`;
    open.addEventListener("click", () => showSessionPage(build.sessionId));
    actions.append(open);
  }
  if (build.state === "refine-goal") {
    // The goal lives in the issue, so that's where you refine it.
    const goal = el("a", "", "Edit goal");
    goal.href = build.url;
    goal.target = "_blank";
    goal.rel = "noopener noreferrer";
    goal.setAttribute("aria-label", `Edit the goal of issue ${build.issue} on GitHub`);
    goal.dataset.focus = `goal:${build.id}`;
    actions.append(goal);
  }
  if (build.prUrl) {
    const pr = el("a", "", "Pull request");
    pr.href = build.prUrl;
    pr.target = "_blank";
    pr.rel = "noopener noreferrer";
    pr.dataset.focus = `pr:${build.id}`;
    actions.append(pr);
  }
  if (removable(build)) {
    const remove = el("button", "quiet mini", "Remove");
    remove.type = "button";
    remove.setAttribute("aria-label", `Remove issue ${build.issue} from this list`);
    remove.dataset.focus = `remove:${build.id}`;
    remove.addEventListener("click", async () => {
      if (!confirm(removePrompt(build))) return;
      remove.disabled = true;
      try {
        // The button goes with the build, so focus moves to the panel's Pause button, or to the
        // cap input when there is no Pause button, as with polling off.
        renderAutopilot(await api("/api/autopilot/remove", { id: build.id }), "pause");
        if (!$("autopilot").contains(document.activeElement)) $("autopilot-cap-input").focus();
      } catch (error) {
        showStatusError(error);
        remove.disabled = false;
      }
    });
    actions.append(remove);
  }
  if (actions.childElementCount) item.append(actions);
  return item;
}

/** The states of a build that has stopped until you act. */
const WAITS_FOR_YOU = new Set(["needs-you", "refine-goal"]);

/** What the Autopilot panel last drew, so a refresh that changes nothing leaves it alone. */
let autopilotDrawn = "";

/**
 * Draws the Autopilot panel when what it shows has changed. Focus stays on the same control
 * across a redraw: the one that had it, or `focus`, the key of a button that was just pressed.
 * Anything you had folded open stays open.
 */
function renderAutopilot(view, focus = null) {
  state.builds = view.builds;
  const waiting = view.builds.filter((build) => WAITS_FOR_YOU.has(build.state)).length;
  tabs.flag("tab-automation", "builds", waiting ? `Builds that need you: ${waiting}` : "");
  tabs.flag("tab-automation", "check", view.error ? "Autopilot's last check failed" : "");
  const damaged = "Autopilot is paused because its saved state was damaged";
  tabs.flag("tab-automation", "damage", view.pausedByDamage ? damaged : "");
  // Left alone while you're typing in it.
  const cap = $("autopilot-cap-input");
  if (document.activeElement !== cap) cap.value = view.maxPerDay;
  const container = $("autopilot");
  const key = renderKey(
    view,
    Date.now(),
    state.sessions.map((session) => session.id),
  );
  if (key === autopilotDrawn && !focus) return;
  autopilotDrawn = key;
  const active = document.activeElement;
  const focused = focus ?? (container.contains(active) ? active?.dataset?.focus : null);
  const head = el("div", "row");
  const tone = view.enabled && !view.paused ? "good" : "off";
  head.append(el("span", `status ${tone}`, autopilotStatus(view)));
  // Builds can be asked for with polling off, so a pause can still be lifted then.
  if (view.enabled || view.paused) {
    const actions = el("span", "autopilot-actions");
    if (view.enabled && !view.paused) {
      const check = autopilotButton("Check now", "Check GitHub for ready issues now", "check", () =>
        api("/api/autopilot/poll", {}),
      );
      check.disabled = view.checking;
      actions.append(check);
    }
    actions.append(
      autopilotButton(
        view.paused ? "Resume" : "Pause",
        view.paused ? "Resume autopilot" : "Pause autopilot",
        "pause",
        () => api("/api/autopilot/pause", { paused: !view.paused }),
      ),
    );
    head.append(actions);
  }
  const nodes = [head, el("p", "footnote", autopilotSummary(view))];
  // Apps are built within the caps with autopilot off too.
  const checked = view.enabled ? `${lastChecked(view, Date.now())} ` : "";
  nodes.push(el("p", "footnote", `${checked}${capsText(view)}`));
  if (view.error) {
    const error = el("p", "footnote autopilot-error", `Last check failed: ${view.error}`);
    error.setAttribute("role", "status");
    nodes.push(error);
  }
  if (view.builds.length) {
    const list = el("ul", "autopilot-builds");
    list.append(...view.builds.map((build) => buildItem(build, view)));
    nodes.push(list);
  } else if (view.enabled) {
    nodes.push(el("p", "muted autopilot-empty", "No builds yet."));
  }
  const open = new Set([...container.querySelectorAll("details[open]")].map((n) => n.dataset.fold));
  container.replaceChildren(...nodes);
  for (const node of container.querySelectorAll("details")) node.open = open.has(node.dataset.fold);
  if (!focused) return;
  for (const node of container.querySelectorAll("[data-focus]")) {
    // Only a press may scroll to its control: you may have scrolled on since you focused this one.
    if (node.dataset.focus === focused) node.focus({ preventScroll: !focus });
  }
}

async function refreshAutopilot(focus = null) {
  try {
    renderAutopilot(await api("/api/autopilot"), focus);
  } catch (error) {
    autopilotDrawn = "";
    $("autopilot").replaceChildren(el("p", "muted", `Couldn't load autopilot: ${error.message}`));
  }
}

async function refresh() {
  refreshAutopilot();
  epics.refresh();
  try {
    const status = await api("/api/status");
    renderUsage(status);
    renderMcp(status);
    renderBackends(status);
    renderRecent(status);
    clearRefreshError("status");
  } catch (error) {
    showRefreshError("status", error);
  }
}

function setBusy(busy) {
  $("send").textContent = busy ? "Stop" : "Send";
  $("send").type = busy ? "button" : "submit";
  renderHold();
}

/**
 * A session autopilot holds takes no prompt from you, so the composer is off and says why, in
 * full: the reason ends with where to go instead. While its agent runs, Stop still works.
 */
function renderHold() {
  const summary = state.sessions.find((session) => session.id === state.activeId);
  const held = state.activeId ? (summary?.held ?? state.session?.held ?? "") : "";
  const blocked = Boolean(held) && state.activeStatus !== "running";
  const prompt = $("prompt");
  prompt.dataset.placeholder ??= prompt.placeholder;
  prompt.placeholder = blocked ? "This session is read-only." : prompt.dataset.placeholder;
  prompt.disabled = blocked;
  $("send").disabled = blocked;
  $("open-prompts").disabled = blocked;
  $("composer-status").classList.toggle("held", blocked);
  if (blocked) $("composer-status").textContent = held;
  else if ($("composer-status").textContent === state.shownHold) {
    $("composer-status").textContent = "";
  }
  state.shownHold = blocked ? held : "";
}

function readFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`Could not read ${file.name}`));
    reader.onload = () =>
      resolve({
        name: file.name,
        mime: file.type || "application/octet-stream",
        data: String(reader.result).split(",")[1] ?? "",
      });
    reader.readAsDataURL(file);
  });
}

/** A chat's attached files, not sent yet. `sending` is on while its prompt is on its way. */
function newBasket() {
  return { files: [], sending: false };
}

/** The open chat's basket. A file goes only with a prompt sent from the chat it was attached in. */
function openBasket() {
  const { activeId, baskets, newChat } = state;
  if (!activeId) return newChat;
  if (!baskets.has(activeId)) baskets.set(activeId, newBasket());
  return baskets.get(activeId);
}

/** The files the next prompt takes. None in a folder, where the chat's files wait unsent. */
function openFiles() {
  return state.activeFolder ? [] : openBasket().files;
}

/** The files waiting in chats that aren't open, by the chat's name. */
function filesElsewhere() {
  const chats = state.sessions.map(({ id, title }) => [title, state.baskets.get(id)]);
  return [["New session", state.newChat], ...chats].filter(
    ([, basket]) => basket?.files.length && !basket.sending && basket !== openBasket(),
  );
}

const fileNames = (files) => files.map((file) => file.name).join(", ");

/** Says which files the next prompt goes without, so none is left behind unnoticed. */
function renderFilesNote() {
  const held = state.activeFolder ? openBasket().files : [];
  const notes = filesElsewhere().map(
    ([title, { files }]) => `Still attached in ${title}, not here: ${fileNames(files)}.`,
  );
  if (held.length) {
    notes.unshift(`Not sent, as agents in a folder cannot read attachments: ${fileNames(held)}.`);
  }
  const text = notes.join(" ");
  const note = $("files-note");
  note.hidden = !text;
  // Written only when it changes, so a refresh isn't read out again.
  if (note.textContent !== text) note.textContent = text;
}

/** The files whose chips are on the page, so an unchanged row keeps its focus. */
let shownFiles = [];

function renderFiles() {
  renderFilesNote();
  const basket = openBasket();
  const files = openFiles();
  if (files.length === shownFiles.length && files.every((file, i) => file === shownFiles[i])) {
    return;
  }
  shownFiles = [...files];
  const container = $("files");
  container.hidden = files.length === 0;
  container.replaceChildren();
  for (const file of files) {
    const chip = el("button", "quiet file-chip");
    chip.type = "button";
    chip.setAttribute("aria-label", `Remove ${file.name}`);
    // A thumbnail tells pasted screenshots apart, since they share a name but for a number.
    const source = thumbnailSource(file);
    if (source) {
      const thumbnail = el("img", "file-thumbnail");
      thumbnail.src = source;
      thumbnail.alt = "";
      chip.append(thumbnail);
    }
    chip.append(el("span", "file-name", file.name), el("span", "", "×"));
    chip.addEventListener("click", () => {
      basket.files = basket.files.filter((other) => other !== file);
      renderFiles();
    });
    container.append(chip);
  }
}

function statsText(stats) {
  const cost = stats.usd > 0 ? `, $${stats.usd.toFixed(4)}` : "";
  const approx = stats.estimated ? "~" : "";
  return `${(stats.latencyMs / 1000).toFixed(1)}s, ${approx}${stats.outputTokens.toLocaleString()} tokens out${cost}`;
}

/** Each image's element, kept so a redraw moves it instead of decoding it again. */
const imageNodes = new WeakMap();

function imageNode(image) {
  let node = imageNodes.get(image);
  if (!node) {
    node = el("img");
    node.src = `data:${image.mime};base64,${image.data}`;
    node.alt = "Generated image";
    imageNodes.set(image, node);
  }
  return node;
}

/**
 * Draws a reply's text, then its images in the order they arrived. The live reply and the
 * reopened session both draw through here, so an image never moves or vanishes between them.
 */
function drawReply(body, reply) {
  renderMarkdown(body, reply.text);
  body.append(...reply.images.map(imageNode));
}

function showError(node, message, hasOutput) {
  node.wrapper.classList.add("error");
  node.metaNode.textContent = "Not completed";
  if (!node.metaNode.isConnected) node.wrapper.prepend(node.metaNode);
  if (hasOutput) node.body.append(el("p", "muted", message));
  else renderText(node.body, message);
}

/** How long a finished reply stays in its status, where a screen reader can also find it. */
const ANNOUNCED_MS = 10_000;
/** The timer that empties the reply's status. */
let announced;

/**
 * Has the next finished reply in this session read out, once. Null when none is awaited, as after
 * opening a session that isn't running. Either way, what was last read out is cleared.
 */
function awaitReply(id) {
  state.awaitedReply = id;
  clearTimeout(announced);
  $("reply-status").textContent = "";
}

/**
 * Tells screen readers how the awaited reply ended. The thread isn't a live region, as each piece
 * of a reply redraws it, and it isn't marked aria-busy instead because NVDA then says nothing
 * when the reply ends: https://bugzilla.mozilla.org/show_bug.cgi?id=1682063
 */
function announceReply(session) {
  awaitReply(null);
  const message = session.messages.at(-1);
  if (message?.role !== "assistant") return;
  $("reply-status").textContent = replyAnnouncement(message);
  // Emptied later, so reading through the page doesn't meet the reply twice.
  announced = setTimeout(() => ($("reply-status").textContent = ""), ANNOUNCED_MS);
}

/** An agent's steps, between the reply's label and its answer. */
function stepsList(node, open) {
  if (node.steps) return node.steps;
  const details = el("details", "steps");
  details.open = open;
  const summary = el("summary");
  const list = el("ol");
  details.append(summary, list);
  node.wrapper.insertBefore(details, node.body);
  node.steps = { details, summary, list, count: 0 };
  return node.steps;
}

const STEP_CLASSES = { message: "said", fallback: "fallback" };

function addStep(node, step, open) {
  const steps = stepsList(node, open);
  const item = el("li", STEP_CLASSES[step.tool] ?? "", step.summary);
  if (!STEP_CLASSES[step.tool]) item.title = step.tool;
  steps.list.append(item);
  steps.count += 1;
  steps.summary.textContent = `${steps.count} step${steps.count === 1 ? "" : "s"}`;
  steps.list.scrollTop = steps.list.scrollHeight;
}

function elapsed(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  if (!minutes) return `${seconds}s`;
  const hours = Math.floor(minutes / 60);
  const rest = `${minutes % 60}m ${String(seconds % 60).padStart(2, "0")}s`;
  return hours ? `${hours}h ${rest}` : rest;
}

/** Draws a saved turn. Failed turns stay visible but are never sent back to a model. */
function renderStored(message) {
  if (message.role === "user") {
    const names = message.attachments ?? [];
    const node = addMessage("user", message.content || names.join(", "));
    if (message.content && names.length) node.foot.textContent = `Attached: ${names.join(", ")}`;
    return node;
  }
  const node = addMessage(
    "assistant",
    "",
    replyMeta(message.label, message.effort, message.effortReason),
  );
  for (const step of message.steps ?? []) addStep(node, step, false);
  drawReply(node.body, { text: message.content ?? "", images: message.images ?? [] });
  if (message.stats) node.foot.textContent = statsText(message.stats);
  const hasOutput = Boolean(message.content || message.images?.length);
  if (message.error) showError(node, message.error, hasOutput);
  if (message.superseded) foldReplaced(node, message);
  return node;
}

/** An answer a rerun replaced: kept folded away to compare, and no longer sent to models. */
function foldReplaced(node, message) {
  const details = el("details", "replaced");
  const what = replyMeta(message.label, message.effort, message.effortReason) || "reply";
  node.metaNode.remove();
  details.append(el("summary", "", `Replaced: ${what}`), ...node.wrapper.childNodes);
  node.wrapper.append(details);
}

/**
 * A reply drawn from a run's events as they arrive. While a model works, a count beside the status
 * line says how long it has been working; an agent's steps appear as it takes them. Call stop() when
 * the run ends or the page stops following it: it draws any text still waiting for a frame.
 */
function liveReply(userNode) {
  const reply = drawFollowing(() => addMessage("assistant", "", "Routing…"));
  let content = emptyReply();
  let timer = null;
  const drawing = oncePerFrame(() => {
    // Once another session or a redraw has taken its place, there's nothing to draw or follow.
    if (reply.wrapper.isConnected) drawFollowing(() => drawReply(reply.body, content));
  });
  const stop = () => {
    if (timer !== null) $("composer-elapsed").textContent = "";
    clearInterval(timer);
    timer = null;
    drawing.flush();
  };
  const wait = (label, startedAt) => {
    stop();
    const status = $("composer-status");
    const waiting = `Waiting on ${label}…`;
    const tick = () => {
      const steps = reply.steps?.count;
      const note = steps ? ` · ${steps} step${steps === 1 ? "" : "s"}` : "";
      // Set only when it differs, as screen readers can read out the same words set again.
      if (status.textContent !== waiting) status.textContent = waiting;
      $("composer-elapsed").textContent = `${elapsed(Date.now() - startedAt)}${note}`;
    };
    tick();
    timer = setInterval(tick, 1000);
  };
  const handle = (event) => {
    switch (event.type) {
      case "injected":
        if (userNode) renderText(userNode.body, event.text);
        break;
      case "decision":
        renderDecision(event.decision);
        break;
      case "attempt":
        reply.metaNode.textContent = replyMeta(event.label, event.effort, event.effortReason);
        wait(event.label, event.startedAt ?? Date.now());
        break;
      case "fallback":
        stop();
        if (reply.steps) {
          addStep(reply, { tool: "fallback", summary: `${event.from} failed: ${event.reason}` });
        }
        if (event.restart) {
          // A limit cut the reply off; the next model answers in full.
          content = addToReply(content, event);
          drawReply(reply.body, content);
        }
        $("composer-status").textContent = `${event.from} failed, trying the next model…`;
        break;
      case "step":
        drawFollowing(() => addStep(reply, event, true));
        break;
      case "text":
      case "image":
        content = addToReply(content, event);
        drawing.ask();
        break;
      case "done":
        stop();
        reply.foot.textContent = statsText(event);
        break;
      case "error":
        stop();
        showError(reply, event.message, Boolean(content.text || content.images.length));
        break;
    }
  };
  return { handle, stop };
}

async function readEvents(body, handle) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) if (line.trim()) handle(JSON.parse(line));
  }
}

function stopFollowing() {
  state.follow?.abort();
  state.follow = null;
}

/**
 * Follows the open session's run until it ends, then redraws it from what was saved. Leaving
 * the session stops following, not the run.
 */
async function followRun(id, userNode) {
  const controller = new AbortController();
  state.follow = controller;
  const live = liveReply(userNode);
  $("composer-status").textContent = "Choosing a model…";
  try {
    const response = await fetch(`/api/sessions/${id}/events?from=0`, {
      signal: controller.signal,
    });
    if (!response.ok || !response.body) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || `Request failed (${response.status})`);
    }
    await readEvents(response.body, live.handle);
  } catch (error) {
    if (error.name !== "AbortError") showStatusError(error);
    return;
  } finally {
    live.stop();
    if (state.follow === controller) state.follow = null;
  }
  if (state.activeId === id) await openSession(id, { keepPlace: true });
  refresh();
}

function renderRoute(decision) {
  if (decision) renderDecision(decision);
  else $("route").replaceChildren(el("p", "muted", "No prompt routed yet."));
  renderOverride();
}

function renderFolder() {
  const button = $("folder");
  const folder = state.activeFolder;
  $("folder-name").textContent = folder ? folderLabel(folder) : "No folder";
  button.title = folder ?? "Chat only: models get no tools";
  button.setAttribute("aria-label", folder ? `Folder: ${folder}` : "Folder: none, chat only");
  // A session's folder is fixed from the send that creates it.
  button.disabled = state.sending || Boolean(state.activeId);
  $("agent-note").hidden = !folder;
  // Only CLIs work in folders, and of those only Codex reads any attachment, so none are offered.
  $("attach").disabled = Boolean(folder);
  $("attach-button").disabled = Boolean(folder);
  // The empty conversation's shortcuts are off when the controls they press are.
  for (const start of $("thread").querySelectorAll("[data-opens]")) {
    start.disabled = $(start.dataset.opens).disabled;
  }
  $("attach-button").title = folder
    ? "Agents in a folder cannot read attachments"
    : "Attach files, or paste or drop them into the message";
  renderFiles();
  renderPrivate();
  applyModelFilter();
}

function showSession(session) {
  stopFollowing();
  const thread = $("thread");
  const opened = state.session?.id !== session.id;
  // Redrawing the session you're reading leaves you where you were, with the same folds open.
  const place =
    state.session?.id === session.id && !following()
      ? {
          top: thread.scrollTop,
          folds: new Map(threadFolds().map(([key, fold]) => [key, fold.open])),
        }
      : null;
  state.activeId = session.id;
  state.activeFolder = session.folder;
  state.activeStatus = session.status;
  state.session = session;
  thread.replaceChildren();
  if (!session.messages.length) thread.append(EMPTY.cloneNode(true));
  // A run, first or rerun, belongs to the latest prompt.
  let prompt = null;
  for (const message of session.messages) {
    const node = renderStored(message);
    if (message.role === "user") prompt = node;
  }
  if (place) {
    for (const [key, fold] of threadFolds()) fold.open = place.folds.get(key) ?? fold.open;
    thread.scrollTop = place.top;
  } else scrollThread();
  renderRoute(session.decision);
  renderFolder();
  setBusy(session.status === "running");
  $("composer-status").textContent = "";
  renderHold();
  if (session.status === "running") awaitReply(session.id);
  else if (state.awaitedReply === session.id) announceReply(session);
  else if (opened) awaitReply(null);
  if (session.status === "running") followRun(session.id, prompt);
  else if (session.unread) {
    api(`/api/sessions/${session.id}/seen`, {})
      .then(() => refreshSessions())
      .catch(() => {});
  }
  renderSessions();
}

/** Keeps what's open in the address, so a reload lands where you were. */
function setAddress(hash) {
  history.replaceState(null, "", hash ? `#${hash}` : location.pathname);
}

/** Opens a session you picked, in place of the epic page if that's open. */
function showSessionPage(id) {
  epics.hide();
  return openSession(id);
}

/** How many session loads have started, so an answer to an earlier one can be told apart. */
let loads = 0;

/**
 * Loads a session and shows it. When that fails, a session already open stays open, for a later
 * refresh to pick up; one that never loaded gives way to a new chat. It opens at the bottom, unless
 * `keepPlace` says this only refreshes the open one.
 */
async function openSession(id, { keepPlace = false } = {}) {
  const load = ++loads;
  // You may have opened something else, or this session again, by the time the answer comes.
  const left = () => state.activeId !== id || load !== loads;
  stopFollowing();
  // Done before loading, so a refresh that overtakes this load ends up at the bottom too.
  if (!keepPlace && state.session?.id === id) scrollThread();
  state.activeId = id;
  // Its folder is known before it loads, so files it can't take are neither offered nor sent.
  const summary = state.sessions.find((session) => session.id === id);
  if (summary) state.activeFolder = summary.folder;
  renderFolder();
  // A session reloading by itself stays behind an open epic.
  if (!epics.shown()) setAddress(id);
  renderSessions();
  try {
    const session = await api(`/api/sessions/${id}`);
    if (!left()) showSession(session);
  } catch (error) {
    if (left()) return;
    if (state.session?.id !== id) newSession();
    showStatusError(error);
  }
}

/** How many new chats have been opened, as they have no id to tell them apart by. */
let newChats = 0;

/** A blank session, saved on its first prompt. `folder` picks where it works; null is a chat. */
function newSession(folder = null) {
  newChats++;
  stopFollowing();
  // Until its prompt is sent, the new chat you come back to is the one you left, files and all.
  if (state.newChat.sending) state.newChat = newBasket();
  state.activeId = null;
  state.activeStatus = "idle";
  state.session = null;
  awaitReply(null);
  state.activeFolder = folder;
  if (!epics.shown()) setAddress(null);
  $("thread").replaceChildren(EMPTY.cloneNode(true));
  renderRoute(null);
  renderFolder();
  setBusy(false);
  $("composer-status").textContent = "";
  renderHold();
  renderSessions();
}

async function send() {
  const input = $("prompt");
  const text = input.value.trim();
  if ((!text && !openFiles().length) || state.sending || state.activeStatus === "running") return;
  // What's sent is what was here when you pressed Send. You can go on typing, attaching and
  // picking options, and opening a folder session can reset the model.
  const basket = openBasket();
  const files = [...openFiles()];
  // Named only while the library prompt is still in the composer unchanged.
  const library = state.library?.text && text.includes(state.library.text) ? state.library : null;
  const hints = {
    priority: $("priority").value,
    backend: $("backend").value,
    effort: $("effort").value,
    private: privateChoice(),
    ...(library && { library }),
  };
  if (messageTooLarge({ text, attachments: files, hints })) {
    $("composer-status").textContent = `Too large to send. ${SIZE_NOTE}`;
    return;
  }
  // The session it goes to, null until a new chat has been made one.
  let id = state.activeId;
  const chat = newChats;
  // You may have opened something else by the time an answer comes, and then you stay there.
  const left = () => state.activeId !== id || (!id && newChats !== chat);
  state.sending = true;
  basket.sending = true;
  $("composer-status").textContent = "";
  renderFolder();
  try {
    if (!id) {
      const session = await api("/api/sessions", { folder: state.activeFolder });
      const open = !left();
      id = session.id;
      // The new chat's files are now this session's. In a folder they were said not to be sent.
      if (session.folder) basket.files = [];
      state.baskets.set(id, basket);
      if (state.newChat === basket) state.newChat = newBasket();
      if (open) {
        state.activeId = id;
        // Open from here on, so it stays open if loading it after the prompt is sent fails.
        state.session = session;
        state.activeFolder = session.folder;
        renderFolder();
        if (!epics.shown()) setAddress(id);
      }
    }
    await api(`/api/sessions/${id}/messages`, { text, attachments: files, hints });
    // Text changed since then stays whole, as there's no telling which part of it is new.
    if (input.value.trim() === text) {
      input.value = "";
      state.library = null;
    }
    basket.files = basket.files.filter((file) => !files.includes(file));
    refreshSessions();
    if (!left()) {
      // Awaited from here on, as a quick reply can end before the session loads.
      awaitReply(id);
      await openSession(id);
    }
  } catch (error) {
    // No session was made, and a second new chat has taken this one's place.
    const lost = !id && state.newChat !== basket ? fileNames(basket.files) : "";
    showStatusError(
      left()
        ? new Error(
            `Your prompt in another session wasn't sent: ${error.message}` +
              (lost && `. Attach its files again: ${lost}`),
          )
        : error,
    );
  } finally {
    state.sending = false;
    basket.sending = false;
    renderFolder();
  }
}

/** Runs the open session's latest prompt again on the model and effort you picked. */
async function rerun(backend, effort) {
  const id = state.activeId;
  if (!id || state.activeStatus === "running") return;
  // You may have opened something else by the time the answer comes, and then you stay there.
  const left = () => state.activeId !== id;
  $("composer-status").textContent = "";
  try {
    await api(`/api/sessions/${id}/rerun`, {
      hints: {
        backend,
        effort,
        priority: $("priority").value,
        private: privateChoice(),
      },
    });
    refreshSessions();
    if (!left()) {
      awaitReply(id);
      await openSession(id);
    }
  } catch (error) {
    showStatusError(
      left() ? new Error(`Your rerun in another session didn't start: ${error.message}`) : error,
    );
  }
}

async function stopRun() {
  if (!state.activeId) return;
  await api(`/api/sessions/${state.activeId}/stop`, {}).catch(showStatusError);
}

const DOTS = {
  running: "Running",
  failed: "Last run failed",
  unread: "Finished, not opened yet",
  idle: "Idle",
};

function dotState(session) {
  if (session.status === "running") return "running";
  if (session.status === "failed") return "failed";
  if (session.unread && session.id !== state.activeId) return "unread";
  return "idle";
}

function sessionItem(session) {
  const item = el("li", `session-item${session.id === menuSessionId ? " menu-open" : ""}`);
  item.dataset.id = session.id;
  const active = session.id === state.activeId;
  const row = el("button", `session-row${active ? " active" : ""}`);
  row.type = "button";
  focusStop(row, "session", session.id, "row");
  if (active) row.setAttribute("aria-current", "true");
  const dot = dotState(session);
  const marker = el("span", `dot ${dot}`);
  marker.setAttribute("role", "img");
  marker.setAttribute("aria-label", DOTS[dot]);
  marker.title = DOTS[dot];
  row.append(el("span", "session-title", session.title), marker);
  if (state.selecting) {
    const running = session.status === "running";
    row.setAttribute("role", "checkbox");
    row.setAttribute("aria-checked", String(state.selected.includes(session.id)));
    if (running) {
      row.setAttribute("aria-disabled", "true");
      row.title = "Stop this session to archive or delete it";
    }
    row.prepend(el("span", "session-check"));
    row.addEventListener("mousedown", (event) => {
      if (!event.shiftKey) return;
      // Shift-click would select the page's text up to here. Stopping that stops focus too.
      event.preventDefault();
      row.focus();
    });
    row.addEventListener("click", (event) => {
      if (event.shiftKey) selectRangeTo(session.id);
      else if (!running) toggleSelected(session.id);
    });
    row.addEventListener("keydown", (event) => {
      if (event.key !== " " || !event.shiftKey) return;
      // Handled here, since the click a key press makes isn't sure to say Shift was held.
      event.preventDefault();
      selectRangeTo(session.id);
    });
    item.append(row);
    return item;
  }
  row.addEventListener("click", () => showSessionPage(session.id));
  row.addEventListener("keydown", (event) => {
    if (event.key !== "F2") return;
    event.preventDefault();
    startRename(session);
  });
  // Right-click, the context-menu key or Shift+F10.
  item.addEventListener("contextmenu", (event) => openSessionMenu(event, session, item));

  const remove = el("button", "quiet session-delete", "×");
  remove.type = "button";
  remove.disabled = session.status === "running";
  remove.title = remove.disabled ? "Stop this session to delete it" : "Delete session";
  remove.setAttribute("aria-label", `Delete ${session.title}`);
  focusStop(remove, "session", session.id, "delete");
  remove.addEventListener("click", () => deleteSession(session));
  item.append(row, remove);
  return item;
}

/** Forgets what was attached in deleted sessions. Returns a sentence naming it, or "". */
function dropFiles(sessions) {
  const dropped = sessions.flatMap(({ id }) => state.baskets.get(id)?.files ?? []);
  for (const { id } of sessions) state.baskets.delete(id);
  return dropped.length ? `Unsent files were removed too: ${fileNames(dropped)}` : "";
}

async function deleteSession(session) {
  if (!confirm(`Delete "${session.title}"? Its saved transcript is removed.`)) return;
  try {
    await api(`/api/sessions/${session.id}`, null, "DELETE");
    const dropped = dropFiles([session]);
    if (state.activeId === session.id) newSession();
    if (dropped) $("composer-status").textContent = dropped;
    refreshSessions();
  } catch (error) {
    showStatusError(error);
  }
}

/** Starts or stops picking sessions to archive or delete together. Stopping clears the ticks. */
function setSelecting(on) {
  state.selecting = on;
  state.selected = [];
  $("select-result").textContent = "";
  renderSessions();
  if (on) {
    const first = $("session-list").querySelector(".session-row:not([aria-disabled])");
    (first ?? $("select-done")).focus();
  } else {
    $("select-sessions").focus();
  }
}

function toggleSelected(id) {
  state.selected = state.selected.includes(id)
    ? state.selected.filter((selected) => selected !== id)
    : [...state.selected, id];
  renderSessions();
}

/** Ticks the rows from the last one ticked to this one, for Shift-click and Shift+Space. */
function selectRangeTo(id) {
  state.selected = selectRange(shownSessions(), state.selected, id);
  renderSessions();
}

/** The sessions the sidebar shows on screen now, which are all a selection can hold. */
function shownSessions() {
  const query = $("session-filter").value.trim();
  return visibleSessions(state.sessions, query, state.showArchived, collapsed);
}

/** Ticks every session on screen that can be archived or deleted, or clears them if all are ticked. */
function selectAll() {
  const all = selectableIds(shownSessions());
  state.selected = state.selected.length === all.length ? [] : all;
  renderSessions();
}

const SELECTION_DONE = { archive: "Archived", restore: "Restored", delete: "Deleted" };

function selectedSessions() {
  return state.sessions.filter((session) => state.selected.includes(session.id));
}

/**
 * Archives, restores or deletes the ticked sessions together, then stops selecting and says what
 * was done. If the server refuses, none were changed and the ticks are kept.
 * @param {"archive" | "restore" | "delete"} action
 */
async function changeSelected(action, chosen) {
  try {
    await api(`/api/sessions/${action}`, { ids: chosen.map((session) => session.id) });
    const dropped = action === "delete" ? dropFiles(chosen) : "";
    if (action !== "restore" && chosen.some((session) => session.id === state.activeId)) {
      newSession();
    }
    if (dropped) $("composer-status").textContent = dropped;
    state.selecting = false;
    state.selected = [];
    await refreshSessions();
    // Select is disabled when that emptied the list.
    $($("select-sessions").disabled ? "new-session" : "select-sessions").focus();
    const count = `${chosen.length} session${chosen.length === 1 ? "" : "s"}`;
    // For screen readers: the list shows the rest. The composer's status line may be saying how a
    // run is going or why the open session is read-only.
    $("select-result").textContent = `${SELECTION_DONE[action]} ${count}`;
  } catch (error) {
    showStatusError(error);
  }
}

function deleteSelected() {
  const chosen = selectedSessions();
  if (chosen.length && confirm(deleteManyPrompt(chosen))) changeSelected("delete", chosen);
}

/** Archives the ticked sessions, or restores them in the Archived view. */
function archiveSelected() {
  const chosen = selectedSessions();
  if (chosen.length) changeSelected(state.showArchived ? "restore" : "archive", chosen);
}

/** The Select button and the bar it opens, which say how many are ticked. */
function renderSelectBar(shown) {
  const all = selectableIds(shown);
  $("select-sessions").hidden = state.selecting;
  $("select-sessions").disabled = !shown.length;
  $("select-bar").hidden = !state.selecting;
  $("select-count").textContent = `${state.selected.length} selected`;
  $("select-all").textContent = all.length && state.selected.length === all.length ? "None" : "All";
  $("select-all").disabled = !all.length;
  $("archive-selected").textContent = state.showArchived ? "Restore" : "Archive";
  $("archive-selected").disabled = !state.selected.length;
  $("delete-selected").disabled = !state.selected.length;
}

/** Archiving moves a session out of the main list; restoring brings it back. */
async function archiveSession(session, archived) {
  try {
    await api(`/api/sessions/${session.id}/${archived ? "archive" : "restore"}`, {});
    if (archived && state.activeId === session.id) newSession();
    await refreshSessions();
  } catch (error) {
    showStatusError(error);
  }
}

/** The session being renamed in the sidebar, or null. The list isn't redrawn meanwhile. */
let renamingId = null;

/** Swaps a session's row for a title field. Enter or leaving the field saves; Escape cancels. */
function startRename(session) {
  const item = sessionElement(session.id);
  if (!item || renamingId) return;
  renamingId = session.id;
  const row = item.querySelector(".session-row");
  const remove = item.querySelector(".session-delete");
  const input = el("input", "session-rename");
  input.type = "text";
  input.value = session.title;
  input.maxLength = 120;
  input.setAttribute("aria-label", `New title for ${session.title}`);
  row.hidden = true;
  remove.hidden = true;
  item.prepend(input);
  input.focus();
  input.select();

  let finished = false;
  const finish = async (save, refocus) => {
    if (finished) return;
    finished = true;
    const title = input.value.replace(/\s+/g, " ").trim();
    if (save && title && title !== session.title) {
      try {
        await api(`/api/sessions/${session.id}/rename`, { title });
      } catch (error) {
        showStatusError(error);
      }
    }
    renamingId = null;
    // Without a new list, redraw the one there is, to put the row back in place of the field.
    if (!(await refreshSessions())) renderSessions();
    if (refocus) sessionElement(session.id)?.querySelector(".session-row")?.focus();
  };
  input.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== "Escape") return;
    event.preventDefault();
    finish(event.key === "Enter", true);
  });
  input.addEventListener("blur", () => finish(true, false));
}

/** The session whose right-click menu is open, or null. */
let menuSessionId = null;

/** A session's current list item. The list is redrawn every few seconds, so look it up by id. */
function sessionElement(id) {
  return [...$("session-list").querySelectorAll(".session-item")].find(
    (item) => item.dataset.id === id,
  );
}

function openSessionMenu(event, session, item) {
  event.preventDefault();
  const menu = $("session-menu");
  if (menu.matches(":popover-open")) menu.hidePopover();
  menu.replaceChildren();
  menu.setAttribute("aria-label", session.title);
  for (const entry of sessionMenuItems(session)) {
    const button = el("button", `menu-item${entry.danger ? " danger" : ""}`, entry.label);
    button.type = "button";
    button.setAttribute("role", "menuitem");
    button.disabled = entry.disabled;
    button.addEventListener("click", () => {
      closeSessionMenu(true);
      if (entry.action === "rename") startRename(session);
      if (entry.action === "archive") archiveSession(session, true);
      if (entry.action === "restore") archiveSession(session, false);
      if (entry.action === "delete") deleteSession(session);
    });
    menu.append(button);
    if (entry.note) menu.append(el("p", "menu-note", entry.note));
  }
  menuSessionId = session.id;
  item.classList.add("menu-open");
  menu.showPopover();
  // A pointer opens the menu where it is. A keyboard gives no point on the row, so it opens below.
  const box = item.getBoundingClientRect();
  const onRow =
    event.clientX >= box.left &&
    event.clientX <= box.right &&
    event.clientY >= box.top &&
    event.clientY <= box.bottom;
  const { left, top } = menuPosition(
    onRow ? { x: event.clientX, y: event.clientY } : { x: box.left, y: box.bottom },
    { width: menu.offsetWidth, height: menu.offsetHeight },
    { width: window.innerWidth, height: window.innerHeight },
  );
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  (menu.querySelector(".menu-item:not(:disabled)") ?? menu).focus();
}

/** Closes the menu. With `refocus`, focus goes back to the session it was opened on. */
function closeSessionMenu(refocus = false) {
  const menu = $("session-menu");
  const id = menuSessionId;
  if (menu.matches(":popover-open")) menu.hidePopover();
  if (refocus && id) sessionElement(id)?.querySelector(".session-row")?.focus();
}

/** Marks a sidebar control so keyboard focus can find it again after the list is redrawn. */
function focusStop(button, kind, id, part) {
  button.dataset.focusKind = kind;
  button.dataset.focusId = id;
  button.dataset.focusPart = part;
}

/** The list's controls that can take keyboard focus now, in order, each with its element. */
function focusStops(container) {
  return [...container.querySelectorAll("[data-focus-kind]")]
    .filter((node) => !node.disabled && !node.closest("[hidden]"))
    .map((node) => ({
      kind: node.dataset.focusKind,
      id: node.dataset.focusId,
      part: node.dataset.focusPart,
      node,
    }));
}

/** What the sidebar says when the view it shows lists nothing. */
function emptySessionsText(query, archivedView) {
  if (query) return `No ${archivedView ? "archived " : ""}sessions match “${query}”.`;
  if (archivedView) return "No archived sessions.";
  return state.sessions.length ? "Every session is archived." : "No sessions yet.";
}

function renderSessions() {
  // It names sessions, which can be renamed or deleted, here or in another tab.
  renderFilesNote();
  // Redrawing would remove the title field mid-rename; finishing it redraws the list.
  if (renamingId) return;
  const archivedView = state.showArchived;
  const query = $("session-filter").value.trim();
  const archivedCount = state.sessions.filter((session) => session.archived).length;
  $("sessions-title").textContent = archivedView ? "Archived" : "Sessions";
  const toggle = $("archive-toggle");
  toggle.hidden = !archivedView && !archivedCount;
  toggle.textContent = archivedView ? "Back to sessions" : `Archived (${archivedCount})`;
  const shown = visibleSessions(state.sessions, query, archivedView, collapsed);
  // A session deleted elsewhere, folded or filtered away, or started running drops out.
  state.selected = keepSelected(state.selected, shown);
  renderSelectBar(shown);
  renderCrumb();

  const container = $("session-list");
  // Redrawing removes the focused control, so focus is put back on it, or near it if it is gone.
  const before = focusStops(container);
  const focused = before.find((stop) => stop.node === document.activeElement);
  drawSessionList(container, query, archivedView);
  if (!focused) return;
  const target = focusAfterRedraw(before, focusStops(container), focused);
  (target?.node ?? $("new-session")).focus();
}

/** Names the open session in the top bar, where the sidebar cuts a long title short. */
function renderCrumb() {
  const session = state.sessions.find(({ id }) => id === state.activeId);
  const crumb = $("crumb");
  crumb.hidden = !session || epics.shown();
  crumb.textContent = session?.title ?? "";
  crumb.title = session?.title ?? "";
}

function drawSessionList(container, query, archivedView) {
  container.replaceChildren();
  const shown = filterSessions(state.sessions, query, archivedView);
  if (!shown.length) {
    container.append(el("p", "muted sidebar-empty", emptySessionsText(query, archivedView)));
    return;
  }
  for (const group of groupSessions(shown)) {
    const section = el("section", "session-group");
    // While filtering, every group is open so no match hides in a folded one.
    const open = Boolean(query) || !collapsed.has(group.key);
    const head = el("button", "group-head");
    head.type = "button";
    head.disabled = Boolean(query);
    head.title = group.title;
    head.setAttribute("aria-label", group.name);
    head.setAttribute("aria-expanded", String(open));
    focusStop(head, "group", group.key, "head");
    head.append(el("span", "group-name", group.name), el("span", "chevron"));
    head.addEventListener("click", () => {
      if (collapsed.has(group.key)) collapsed.delete(group.key);
      else collapsed.add(group.key);
      localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...collapsed]));
      renderSessions();
    });
    // Beside the fold toggle, not inside it, so starting a session never folds the group.
    const add = el("button", "quiet group-add", "+");
    add.type = "button";
    add.title = newSessionLabel(group);
    add.setAttribute("aria-label", newSessionLabel(group));
    focusStop(add, "group", group.key, "add");
    add.addEventListener("click", () => {
      epics.hide();
      newSession(group.folder);
      $("prompt").focus();
    });
    const bar = el("div", "group-bar");
    // Archived sessions are for looking back, so their groups start nothing new.
    bar.append(head, ...(archivedView ? [] : [add]));
    const items = el("ul", "session-items");
    items.hidden = !open;
    items.append(...group.list.map(sessionItem));
    section.append(bar, items);
    container.append(section);
  }
}

/** The version of the page files this page was loaded from. */
const PAGE_VERSION = document.querySelector('meta[name="page-version"]').content;

/** Offers a reload when the server has other page files than this page. Null: it can't tell. */
function renderUpdate(served) {
  $("update").hidden = !PAGE_VERSION || !served || served === PAGE_VERSION;
}

/** Only ever called by a click, and asks first when the reload would lose something. */
function reloadPage() {
  const attached = openBasket().files.length || filesElsewhere().length;
  const unsent = $("prompt").value.trim() || attached || epics.dirty() || setup.dirty();
  if (unsent && !confirm("Reload and lose what you typed or attached here?")) return;
  location.reload();
}

/** The open session being loaded again because the server moved it on, or null. */
let reloading = null;

/**
 * Fetches the session list and redraws the sidebar. With `onlyIfChanged`, as on the timed poll, an
 * unchanged list isn't redrawn, so a click or hover in progress on a row isn't interrupted. When
 * the open session moved on without this page, it is loaded again. False when the request failed.
 */
async function refreshSessions({ onlyIfChanged = false } = {}) {
  try {
    const { sessions, pageVersion } = await api("/api/sessions");
    renderUpdate(pageVersion);
    if (!onlyIfChanged || sessionsChanged(state.sessions, sessions)) {
      state.sessions = sessions;
      renderSessions();
      renderHold();
    }
    // Autopilot moves its sessions on by itself: show its next turn, or the end of its build.
    // Asked on every poll, not only when the list changed, so a session that moved on while the
    // page was following or loading something is picked up once the page is free.
    const active = sessions.find((session) => session.id === state.activeId);
    const busy = Boolean(state.follow) || state.sending || reloading !== null;
    if (shouldReload(active, state.session, busy)) {
      reloading = openSession(state.activeId, { keepPlace: true }).finally(() => {
        reloading = null;
      });
    }
    clearRefreshError("sessions");
    return true;
  } catch (error) {
    showRefreshError("sessions", error);
    return false;
  }
}

function renderFolderList() {
  const query = $("folder-search").value.trim().toLowerCase();
  const list = $("folder-list");
  list.replaceChildren();
  const option = (label, detail, folder) => {
    const item = el("button", "prompt-item", label);
    item.type = "button";
    if (detail) item.append(el("small", "", detail));
    if (folder === state.activeFolder) item.classList.add("selected");
    item.addEventListener("click", () => chooseFolder(folder));
    return item;
  };
  const matches = (entries) =>
    entries.filter((entry) => `${entry.name} ${entry.path}`.toLowerCase().includes(query));
  if (!query) list.append(option("No folder", "Chat only: models get no tools", null));
  const recent = matches(state.folders.recent);
  if (recent.length) list.append(el("h3", "list-head", "Recent"));
  for (const entry of recent) list.append(option(entry.name, entry.path, entry.path));
  const used = new Set(state.folders.recent.map((entry) => entry.path));
  const others = matches(state.folders.folders).filter((entry) => !used.has(entry.path));
  if (others.length) {
    const roots = state.folders.roots;
    list.append(el("h3", "list-head", roots.length === 1 ? `In ${roots[0]}` : "In your folders"));
  }
  for (const entry of others) list.append(option(entry.name, entry.path, entry.path));
  if (query && !recent.length && !others.length) {
    list.append(el("p", "muted", "No folders match. Enter a full path below."));
  }
}

async function openFolders() {
  try {
    state.folders = await api("/api/folders");
  } catch (error) {
    showStatusError(error);
    return;
  }
  // A prompt sent while the list loaded has fixed the folder.
  if ($("folder").disabled) return;
  $("folder-search").value = "";
  $("folder-path").value = state.activeFolder ?? "";
  // The picker opens on the machine running the server, so it is offered only where it can show.
  $("browse-folder").hidden = !state.folders.canPick;
  $("folder-path-label").textContent = state.folders.canPick
    ? "Or browse for a folder, or enter its full path"
    : "Or enter a folder's full path";
  $("folder-error").hidden = true;
  renderFolderList();
  $("folder-dialog").showModal();
  $("folder-search").focus();
}

/** Aborting this closes the open folder picker. */
let folderPick = null;

/** Opens the system's folder picker and uses the folder chosen there. */
async function browseFolder() {
  const button = $("browse-folder");
  const error = $("folder-error");
  error.hidden = true;
  button.disabled = true;
  button.textContent = "Choosing…";
  folderPick = new AbortController();
  try {
    const start = $("folder-path").value.trim() || null;
    const { path } = await api("/api/folders/pick", { start }, "POST", folderPick.signal);
    // A folder chosen after this dialog closed belongs to no session, so it is dropped.
    if (path && $("folder-dialog").open) chooseFolder(path);
  } catch (caught) {
    if (caught.name !== "AbortError") {
      error.textContent = caught.message;
      error.hidden = false;
    }
  } finally {
    folderPick = null;
    button.disabled = false;
    button.textContent = "Browse…";
  }
}

function chooseFolder(folder) {
  state.activeFolder = folder;
  renderFolder();
  $("folder-dialog").close();
  $("prompt").focus();
}

function renderPromptList() {
  const query = $("prompt-search").value.toLowerCase();
  const list = $("prompt-list");
  list.replaceChildren();
  const matches = state.prompts.filter((prompt) =>
    `${prompt.name} ${prompt.description ?? ""}`.toLowerCase().includes(query),
  );
  const { promptsPending: pending } = state;
  if (pending.length) {
    const their = pending.length === 1 ? "its" : "their";
    const text = `Still connecting to ${pending.join(", ")}. Open this list again to see ${their} prompts.`;
    list.append(el("p", "muted", text));
  } else if (!matches.length) list.append(el("p", "muted", "No prompts found."));
  for (const prompt of matches) {
    const item = el("button", "prompt-item", prompt.name);
    item.type = "button";
    if (prompt === state.selectedPrompt) item.classList.add("selected");
    if (prompt.description) item.append(el("small", "", prompt.description));
    item.addEventListener("click", () => selectPrompt(prompt));
    list.append(item);
  }
}

function selectPrompt(prompt) {
  state.selectedPrompt = prompt;
  $("prompt-form").hidden = false;
  $("prompt-name").textContent = prompt.name;
  $("prompt-description").textContent = prompt.description ?? "";
  const args = $("prompt-args");
  args.replaceChildren();
  for (const argument of prompt.arguments) {
    const label = el("label", "", `${argument.name}${argument.required ? " (required)" : ""}`);
    const input = el("input");
    input.type = "text";
    input.name = argument.name;
    input.required = argument.required;
    input.placeholder = argument.description ?? "";
    label.append(input);
    args.append(label);
  }
  renderPromptList();
  // The list was redrawn, so focus goes to what's next: the first field, or Insert.
  $("prompt-form").querySelector("input, button").focus();
}

async function openPrompts() {
  try {
    const { prompts, connecting = [] } = await api("/api/mcp/prompts");
    state.prompts = prompts;
    state.promptsPending = connecting;
    state.selectedPrompt = null;
    $("prompt-form").hidden = true;
    $("prompt-search").value = "";
    renderPromptList();
    $("prompt-dialog").showModal();
  } catch (error) {
    showStatusError(error);
  }
}

$("composer").addEventListener("submit", (event) => {
  event.preventDefault();
  send();
});
/** The usual system limit between the clicks of a double-click, in milliseconds. */
const DOUBLE_CLICK_MS = 500;
/** When Send was last clicked, on the clock of event.timeStamp. */
let sendClickedAt = -Infinity;
// Send turns into Stop under the pointer, so the rest of a double-click on it must not stop the run
// it just started. `detail` counts clicks in a row by the system's own limit, however slow, but
// starts again if the pointer moved, and on some touch screens. It is 0 from the keyboard.
$("send").addEventListener("click", (event) => {
  if (state.activeStatus !== "running") {
    sendClickedAt = event.timeStamp;
    return;
  }
  const soon = event.timeStamp - sendClickedAt < DOUBLE_CLICK_MS;
  if (event.detail > 1 || (event.detail === 1 && soon)) return;
  stopRun();
});
$("prompt").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    send();
  }
});
$("attach-button").addEventListener("click", () => $("attach").click());
$("attach").addEventListener("change", async (event) => {
  await attachFiles([...event.target.files]);
  event.target.value = "";
});
/** Attaches picked, pasted or dropped files to the open chat, or says why a folder can't. */
async function attachFiles(files) {
  const refuse = () => {
    $("composer-status").textContent = "Agents in a folder cannot read attachments";
  };
  if ($("attach").disabled) return refuse();
  // They belong to the chat open now, though you may open another before they are read.
  const basket = openBasket();
  // Files on their way with a prompt leave room for these, which go with the next one.
  if (filesTooLarge(basket.sending ? [] : basket.files, files)) {
    $("composer-status").textContent = `Not attached: ${fileNames(files)}. ${SIZE_NOTE}`;
    return;
  }
  try {
    const added = await Promise.all(files.map(readFile));
    // Its prompt was sent meanwhile, to a folder picked since.
    if (state.activeId && state.activeFolder && basket === openBasket()) return refuse();
    basket.files.push(...added);
    renderFiles();
  } catch (error) {
    showStatusError(error);
  }
}
// Ctrl+V (Cmd+V) of a screenshot attaches it, the same as picking it with Attach.
$("composer").addEventListener("paste", (event) => {
  const images = pastedImages(
    event.clipboardData,
    openFiles().map((file) => file.name),
  );
  if (!images.length) return;
  event.preventDefault();
  attachFiles(images);
});
// Dropping files on the composer attaches them. Dragged text or a link drops into the message as
// usual. Drag events fire on every child the pointer crosses, so a count of entries says when the
// drag has really left.
let dragDepth = 0;
function showDropState(on) {
  const composer = $("composer");
  composer.classList.toggle("dropping", on);
  composer.dataset.drop = $("attach").disabled
    ? "Agents in a folder cannot read attachments"
    : "Drop to attach";
}
$("composer").addEventListener("dragenter", (event) => {
  if (!carriesFiles(event.dataTransfer.types)) return;
  event.preventDefault();
  dragDepth++;
  showDropState(true);
});
$("composer").addEventListener("dragover", (event) => {
  if (!carriesFiles(event.dataTransfer.types)) return;
  // Without this the browser opens the file in place of the dashboard.
  event.preventDefault();
  // "copy" even in a folder session, so the drop still happens and the status line says why.
  event.dataTransfer.dropEffect = "copy";
});
$("composer").addEventListener("dragleave", (event) => {
  if (!carriesFiles(event.dataTransfer.types)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) showDropState(false);
});
$("composer").addEventListener("drop", (event) => {
  if (!carriesFiles(event.dataTransfer.types)) return;
  event.preventDefault();
  dragDepth = 0;
  showDropState(false);
  const files = droppedFiles(event.dataTransfer);
  if (files.length || $("attach").disabled) attachFiles(files);
  else $("composer-status").textContent = "Folders cannot be attached, only the files in them";
});
// A file dropped anywhere else would open in this tab in place of the dashboard, so it is stopped
// and the status line points at the composer. The composer's own listeners run first.
guardFileDrops(window, () => {
  $("composer-status").textContent = "Drop files on the message box to attach them";
});
$("new-session").addEventListener("click", () => {
  epics.hide();
  newSession();
  $("prompt").focus();
});
$("session-filter").addEventListener("input", renderSessions);
$("select-sessions").addEventListener("click", () => setSelecting(true));
$("select-done").addEventListener("click", () => setSelecting(false));
$("select-all").addEventListener("click", selectAll);
$("archive-selected").addEventListener("click", archiveSelected);
$("delete-selected").addEventListener("click", deleteSelected);
// Escape leaves selecting from the list or its bar; in the filter box it still clears the text.
for (const id of ["session-list", "select-bar"]) {
  $(id).addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !state.selecting) return;
    event.preventDefault();
    setSelecting(false);
  });
}
$("archive-toggle").addEventListener("click", () => {
  state.showArchived = !state.showArchived;
  renderSessions();
});
$("folder").addEventListener("click", openFolders);
// The empty conversation's shortcuts press the composer's own controls. It is redrawn, so the
// thread listens for it.
$("thread").addEventListener("click", (event) => {
  const start = event.target.closest("[data-opens]");
  if (start) $(start.dataset.opens).click();
});
// The menu closes itself on a click elsewhere. Escape and Tab are handled here to refocus the row.
$("session-menu").addEventListener("keydown", (event) => {
  if (event.key === "Escape" || event.key === "Tab") {
    event.preventDefault();
    closeSessionMenu(true);
    return;
  }
  const items = [...$("session-menu").querySelectorAll(".menu-item:not(:disabled)")];
  const next = nextMenuItem(event.key, items.indexOf(document.activeElement), items.length);
  if (next === null) return;
  event.preventDefault();
  items[next]?.focus();
});
$("session-menu").addEventListener("toggle", (event) => {
  if (event.newState !== "closed") return;
  if (menuSessionId) sessionElement(menuSessionId)?.classList.remove("menu-open");
  menuSessionId = null;
});
// Like a desktop menu, it closes when anything scrolls or the window resizes or loses focus.
document.addEventListener("scroll", () => closeSessionMenu(), { capture: true, passive: true });
window.addEventListener("resize", () => closeSessionMenu());
window.addEventListener("blur", () => closeSessionMenu());
$("close-folders").addEventListener("click", () => $("folder-dialog").close());
$("browse-folder").addEventListener("click", browseFolder);
// Closing the dialog, by Close or Escape, closes a folder picker it opened.
$("folder-dialog").addEventListener("close", () => folderPick?.abort());
$("folder-search").addEventListener("input", renderFolderList);
$("folder-form").addEventListener("submit", (event) => {
  event.preventDefault();
  chooseFolder($("folder-path").value.trim() || null);
});
$("backend").addEventListener("change", renderEffortOptions);
$("open-prompts").addEventListener("click", openPrompts);
$("close-prompts").addEventListener("click", () => $("prompt-dialog").close());
$("prompt-search").addEventListener("input", renderPromptList);
$("prompt-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const prompt = state.selectedPrompt;
  if (!prompt) return;
  const values = {};
  for (const input of $("prompt-args").querySelectorAll("input")) {
    if (input.value) values[input.name] = input.value;
  }
  try {
    const { text } = await api("/api/mcp/render", {
      server: prompt.server,
      name: prompt.name,
      arguments: values,
    });
    const composer = $("prompt");
    composer.value = composer.value ? `${composer.value}\n\n${text}` : text;
    state.library = { name: prompt.name, text: text.trim() };
    $("prompt-dialog").close();
    composer.focus();
  } catch (error) {
    $("prompt-description").textContent = error.message;
  }
});

const setup = createSetup({ api, el, onChange: refresh });
$("update-reload").addEventListener("click", reloadPage);
$("open-setup").addEventListener("click", () => setup.open(1));

const epics = createEpics({
  api,
  el,
  renderMarkdown,
  sessions: () => state.sessions,
  builds: () => state.builds,
  openSession: showSessionPage,
  // The session behind the page goes back in the address once the page closes.
  onToggle: (id) => {
    setAddress(id ? `epic/${id}` : epics.shown() ? null : state.activeId);
    renderCrumb();
  },
  onWaiting: (names) =>
    tabs.flag("tab-automation", "apps", names.length ? `Needs you: ${names.join(", ")}` : ""),
});

$("autopilot-cap").addEventListener("submit", async (event) => {
  event.preventDefault();
  const status = $("autopilot-cap-status");
  status.hidden = true;
  const input = $("autopilot-cap-input");
  input.blur();
  try {
    renderAutopilot(await api("/api/autopilot/cap", { maxPerDay: Number(input.value) }));
  } catch (error) {
    status.textContent = error.message;
    status.hidden = false;
  }
});

refresh();
setInterval(refresh, 10_000);
// The first run opens on setup, to link accounts before anything is routed.
api("/api/setup")
  .then((view) => {
    if (!view.complete) setup.open(1);
  })
  .catch(showStatusError);
// Reopen the session or epic in the address, so a reload lands where you were.
refreshSessions().then(async () => {
  const id = location.hash.slice(1);
  if (id && state.sessions.some((session) => session.id === id)) return openSession(id);
  newSession();
  if (!id.startsWith("epic/")) return;
  await epics.refresh();
  epics.open(id.slice("epic/".length));
});
/**
 * Keeps every session's status dot current, including runs started in another tab. Without an
 * answer it asks again sooner, so a server that starts again hears from this page within the 2
 * seconds it waits before it opens a new tab (src/reuse-tab.ts). Each wait starts after an answer,
 * not on an interval, which Chrome holds to once a minute in a tab hidden for 5 minutes.
 */
async function pollSessions() {
  const answered = await refreshSessions({ onlyIfChanged: true });
  setTimeout(pollSessions, answered ? 3_000 : 1_000);
}
setTimeout(pollSessions, 3_000);
