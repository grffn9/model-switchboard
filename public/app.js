import {
  autopilotStatus,
  autopilotSummary,
  capsText,
  lastChecked,
  renderKey,
  STATE_LABELS,
  stateTone,
} from "./autopilot.js";
import {
  answerControl,
  appStatus,
  appTone,
  CHARTER_HINT,
  EXISTING_HINT,
  goalsText,
  openQuestions,
  renderKey as appsRenderKey,
  startNote,
} from "./apps.js";
import { ARTIFICIAL_ANALYSIS_SITE, benchmarkNote, benchmarkSummary } from "./benchmarks.js";
import { isSetUp, limitModelName, readyGroups, usageGroups } from "./limits.js";
import { parseMarkdown } from "./markdown.js";
import { menuPosition, sessionMenuItems } from "./menu.js";
import { rerunDefaults, rerunGroups, rerunState } from "./override.js";
import {
  carriesFiles,
  droppedFiles,
  guardFileDrops,
  pastedImages,
  thumbnailSource,
} from "./paste.js";
import { addToReply, emptyReply } from "./reply.js";
import { createSetup, isPickable, modelOptionsKey } from "./setup.js";
import {
  deleteManyPrompt,
  filterSessions,
  focusAfterRedraw,
  folderLabel,
  groupSessions,
  keepSelected,
  newSessionLabel,
  selectableIds,
  sessionsChanged,
  shouldReload,
  visibleSessions,
} from "./sidebar.js";

const $ = (id) => document.getElementById(id);

const state = {
  files: [],
  prompts: [],
  selectedPrompt: null,
  /** The library prompt last put in the composer, so the router can tell it from your words. */
  library: null,
  /** The models the Model menu lists, so it is rebuilt only when linking changes them. */
  modelOptions: null,
  backends: [],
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
  sending: false,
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
const EFFORT_LABELS = {
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

async function api(url, body, method, signal) {
  const options = body
    ? {
        method: method ?? "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }
    : { method: method ?? "GET" };
  const response = await fetch(url, { ...options, signal });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data;
}

/** Renders a model's reply as Markdown, built with createElement so it is never parsed as HTML. */
function renderMarkdown(container, text) {
  container.replaceChildren(...parseMarkdown(text).map(blockNode));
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
  scrollThread();
  return { wrapper, metaNode, body, foot };
}

function scrollThread() {
  const thread = $("thread");
  thread.scrollTop = thread.scrollHeight;
}

function formatWindow(window) {
  return (
    { minute: "this minute", hour: "this hour", "5h": "5 hours", day: "24 hours" }[window] ??
    (window === "week" ? "7 days" : "this month")
  );
}

const PROVIDERS = { copilot: "GitHub", claude: "Claude", codex: "OpenAI" };
const UNITS = { requests: " requests", tokens: " tokens", credits: " AI credits" };
const PROVIDER_WINDOWS = {
  "5h": "5-hour limit",
  week: "Weekly limit",
  month: "This month",
  balance: "Credit balance, not used for routing",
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

/** A limit on one model says which, such as "GPT-5.3-Codex-Spark · 5-hour limit". */
function limitWindow(limit, source, model) {
  if (source !== "provider") {
    return `${formatWindow(limit.window)}, your ${limit.metric === "usd" ? "budget" : "limit"}`;
  }
  const length = PROVIDER_WINDOWS[limit.window] ?? formatWindow(limit.window);
  const name = model ? `${model} · ${length}` : length;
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

function accountStatus(account, usable) {
  if (account.cooldownUntil) {
    return ["critical", account.cooldownReason === "Paused by you" ? "Paused" : "Blocked"];
  }
  if (!usable) return ["off", "Not set up"];
  if (account.headroom <= 0) return ["critical", "Limit reached"];
  if (account.headroom < 0.2) return ["warning", "Running low"];
  return ["good", "Available"];
}

/**
 * Lists the accounts that are set up and have usage left. Accounts that aren't set up are left
 * out (Setup covers them); used-up ones fold into one closed group, so you can still check them
 * or switch Copilot's billing source.
 */
function renderUsage(status) {
  const container = $("usage");
  const wasOpen = Boolean(container.querySelector("details[open]"));
  container.replaceChildren();
  const { shown, usedUp } = usageGroups(status.accounts, status.backends);
  if (!shown.length) container.append(el("p", "muted", "No account has usage left right now."));
  for (const account of shown) container.append(accountRow(account, status));
  if (!usedUp.length) return;
  const details = el("details", "backend-group");
  details.open = wasOpen;
  details.append(el("summary", "", `Out of usage: ${usedUp.length}`));
  for (const account of usedUp) details.append(accountRow(account, status));
  container.append(details);
}

function accountRow(account, status) {
  const usable = isSetUp(account, status.backends);
  const [tone, label] = accountStatus(account, usable);
  const row = el("div", "account");
  const head = el("div", "account-head");
  head.append(el("span", "label", account.label), el("span", `status ${tone}`, label));

  if (usable) {
    const toggle = el("button", "quiet mini", account.cooldownUntil ? "Resume" : "Pause");
    toggle.type = "button";
    toggle.setAttribute(
      "aria-label",
      `${account.cooldownUntil ? "Resume" : "Pause"} ${account.label}`,
    );
    toggle.addEventListener("click", async () => {
      await api(`/api/accounts/${account.id}/cooldown`, {
        minutes: account.cooldownUntil ? null : 60,
      }).catch(showStatusError);
      refresh();
    });
    head.append(toggle);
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
        limitWindow(limit, account.source, limitModelName(limit, status.backends, account.id)),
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
    row.append(line);
  }
  if (account.cooldownUntil) {
    row.append(
      el(
        "div",
        "cooldown",
        `${account.cooldownReason}. Back in ${formatTime(account.cooldownUntil)}.`,
      ),
    );
  }
  const source = usable ? usageSource(account) : null;
  if (source) row.append(el("div", "cooldown", source));
  if (usable && account.liveSource) row.append(...usageActions(account));
  return row;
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
    actions.append(link);
  }
  const check = el("button", "quiet mini", "Check now");
  check.type = "button";
  check.setAttribute("aria-label", `Check ${account.label} usage now`);
  if (rateLimited(account)) {
    check.disabled = true;
    check.title = `${PROVIDERS[account.liveSource]} is limiting usage checks. Try again in ${formatTime(account.liveRetryAt)}.`;
  }
  check.addEventListener("click", async () => {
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
  if (!status.mcp.length) container.append(el("p", "muted", "None configured."));
  for (const server of status.mcp) {
    const row = el("div", "row");
    row.append(
      el("span", "", server.name),
      el(
        "span",
        `status ${server.connected ? "good" : "critical"}`,
        server.connected ? `Connected, ${server.promptCount} prompts` : "Offline",
      ),
    );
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

function renderBackends(status) {
  const container = $("backends");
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
    details.append(
      el("summary", "", `${group.account.label}: ${ready} of ${group.backends.length} ready`),
    );
    const ordered = [...group.backends].sort((a, b) => Number(b.ready) - Number(a.ready));
    for (const backend of ordered) {
      const row = el("div", "row");
      const why = backend.pausedUntil
        ? `${backend.reason}. Back in ${formatTime(backend.pausedUntil)}`
        : backend.reason || "Unavailable";
      row.append(
        el("span", "", backend.label),
        backend.ready ? el("span", "status good", "Ready") : el("span", "why", why),
      );
      const measured = benchmarkSummary(backend.benchmark);
      if (measured) row.title = `Artificial Analysis: ${measured}`;
      details.append(row);
    }
    container.append(details);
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

/** In a folder only the CLI backends have tools, so the others cannot be picked. */
function applyModelFilter() {
  const select = $("backend");
  const agentOnly = Boolean(state.activeFolder);
  for (const option of select.querySelectorAll("option")) {
    if (option.value === "auto") continue;
    const backend = state.backends.find((entry) => entry.id === option.value);
    option.disabled = agentOnly && !backend?.agent;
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
  for (const call of status.recent) {
    const row = el("tr");
    row.append(
      el("td", "", call.backend),
      el("td", "", call.task),
      el("td", "", call.status),
      el("td", "num", (call.inputTokens + call.outputTokens).toLocaleString()),
    );
    body.append(row);
  }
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
    const quota = candidate.quotaKnown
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

function showStatusError(error) {
  $("composer-status").textContent = error.message;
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

function buildItem(build) {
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
  if (build.note) item.append(el("p", "footnote build-note", build.note.replaceAll("`", "")));
  const actions = el("div", "account-actions");
  if (build.sessionId && state.sessions.some((session) => session.id === build.sessionId)) {
    const open = el("button", "quiet mini", "Open session");
    open.type = "button";
    open.setAttribute("aria-label", `Open the session building issue ${build.issue}`);
    open.dataset.focus = `session:${build.id}`;
    open.addEventListener("click", () => openSession(build.sessionId));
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
  if (actions.childElementCount) item.append(actions);
  return item;
}

/** What the Autopilot panel last drew, so a refresh that changes nothing leaves it alone. */
let autopilotDrawn = "";

/**
 * Draws the Autopilot panel when what it shows has changed. Focus stays on the same control
 * across a redraw: the one that had it, or `focus`, the key of a button that was just pressed.
 */
function renderAutopilot(view, focus = null) {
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
  if (view.enabled) {
    nodes.push(el("p", "footnote", `${lastChecked(view, Date.now())} ${capsText(view)}`));
  }
  if (view.error) {
    const error = el("p", "footnote autopilot-error", `Last check failed: ${view.error}`);
    error.setAttribute("role", "status");
    nodes.push(error);
  }
  if (view.builds.length) {
    const list = el("ul", "autopilot-builds");
    list.append(...view.builds.map(buildItem));
    nodes.push(list);
  } else if (view.enabled) {
    nodes.push(el("p", "muted autopilot-empty", "No builds yet."));
  }
  container.replaceChildren(...nodes);
  if (!focused) return;
  for (const node of container.querySelectorAll("[data-focus]")) {
    if (node.dataset.focus === focused) node.focus();
  }
}

async function refreshAutopilot() {
  try {
    renderAutopilot(await api("/api/autopilot"));
  } catch (error) {
    autopilotDrawn = "";
    $("autopilot").replaceChildren(el("p", "muted", `Couldn't load autopilot: ${error.message}`));
  }
}

function externalLink(text, href, label, focus) {
  const link = el("a", "", text);
  link.href = href;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  if (label) link.setAttribute("aria-label", label);
  if (focus) link.dataset.focus = focus;
  return link;
}

/**
 * The New app form: where it's built, a name and a charter. It sits apart from the list, so a
 * redraw keeps it.
 */
function renderNewApp() {
  const container = $("apps-new");
  const open = el("button", "quiet mini", "New app");
  open.type = "button";
  open.setAttribute("aria-expanded", "false");
  const form = el("form", "app-form");
  form.hidden = true;
  const repo = el("select");
  repo.id = "app-repo";
  const choice = (text, value) => {
    const option = el("option", "", text);
    option.value = value;
    return option;
  };
  repo.append(choice("A new repo", ""));
  const repoLabel = el("label", "field-label", "Repo");
  repoLabel.htmlFor = repo.id;
  const name = el("input");
  name.type = "text";
  name.id = "app-name";
  name.maxLength = 60;
  name.required = true;
  name.autocomplete = "off";
  const nameLabel = el("label", "field-label", "Name");
  nameLabel.htmlFor = name.id;
  const charter = el("textarea", "app-charter");
  charter.id = "app-charter";
  charter.rows = 10;
  charter.required = true;
  const charterLabel = el("label", "field-label", "Charter");
  charterLabel.htmlFor = charter.id;
  const start = el("button", "", "Start");
  start.type = "submit";
  const cancel = el("button", "quiet", "Cancel");
  cancel.type = "button";
  const actions = el("div", "field-row");
  actions.append(start, cancel);
  const note = el("p", "footnote");
  const status = el("p", "footnote autopilot-error");
  status.setAttribute("role", "status");
  form.append(repoLabel, repo, nameLabel, name, charterLabel, charter, actions, note, status);
  const describe = () => {
    charter.placeholder = repo.value ? EXISTING_HINT : CHARTER_HINT;
    note.textContent = startNote(Boolean(repo.value));
  };
  describe();
  repo.addEventListener("change", describe);
  const loadRepos = async () => {
    try {
      const { repos } = await api("/api/apps/repos");
      const chosen = repo.value;
      repo.replaceChildren(
        choice("A new repo", ""),
        ...repos.map((entry) => choice(entry.name, entry.path)),
      );
      // A repo picked before stays picked while it can still be.
      if (repos.some((entry) => entry.path === chosen)) repo.value = chosen;
      describe();
    } catch (error) {
      status.textContent = `Couldn't list your repos: ${error.message}`;
    }
  };
  const toggle = (show) => {
    form.hidden = !show;
    open.hidden = show;
    open.setAttribute("aria-expanded", String(show));
    if (!show) return;
    status.textContent = "";
    loadRepos();
    name.focus();
  };
  open.addEventListener("click", () => toggle(true));
  cancel.addEventListener("click", () => {
    toggle(false);
    open.focus();
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    start.disabled = true;
    status.textContent = "";
    try {
      renderApps(
        await api("/api/apps", {
          name: name.value,
          charter: charter.value,
          folder: repo.value || null,
        }),
      );
      repo.value = "";
      describe();
      name.value = "";
      charter.value = "";
      toggle(false);
      open.focus();
    } catch (error) {
      status.textContent = error.message;
    } finally {
      start.disabled = false;
    }
  });
  container.replaceChildren(open, form);
}

function appButton(text, label, focus, onClick) {
  const button = el("button", "quiet mini", text);
  button.type = "button";
  button.dataset.focus = focus;
  button.setAttribute("aria-label", label);
  button.addEventListener("click", async () => {
    button.disabled = true;
    try {
      renderApps(await onClick(), focus);
    } catch (error) {
      showStatusError(error);
      button.disabled = false;
    }
  });
  return button;
}

function questionItem(app, question) {
  const item = el("li", "app-question");
  item.append(el("p", "", question.text));
  const control = answerControl(question.kind);
  const answer = async (text) =>
    api(`/api/apps/${app.id}/answer`, { question: question.id, answer: text });
  if (!control.text) {
    const label = `${control.label}: ${question.text}`;
    item.append(appButton(control.label, label, `q:${question.id}`, () => answer("")));
    return item;
  }
  const form = el("form", "field-row");
  const box = el("textarea", "app-answer");
  box.rows = 2;
  box.required = true;
  box.setAttribute("aria-label", `Your answer: ${question.text}`);
  box.dataset.focus = `a:${question.id}`;
  box.dataset.keep = `a:${question.id}`;
  const send = el("button", "quiet mini", control.label);
  send.type = "submit";
  form.append(box, send);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    send.disabled = true;
    try {
      renderApps(await answer(box.value));
    } catch (error) {
      showStatusError(error);
      send.disabled = false;
    }
  });
  item.append(form);
  return item;
}

function appItem(app) {
  const item = el("li", "autopilot-build");
  const head = el("div", "build-head");
  head.append(
    el("span", "build-title app-name", app.name),
    el("span", `status ${appTone(app)}`, appStatus(app)),
  );
  item.append(head);
  if (app.note) item.append(el("p", "footnote build-note", app.note.replaceAll("`", "")));
  item.append(el("p", "footnote", goalsText(app)));
  const questions = openQuestions(app);
  if (questions.length) {
    const list = el("ul", "app-questions");
    list.append(...questions.map((question) => questionItem(app, question)));
    item.append(list);
  }
  const actions = el("div", "account-actions");
  if (app.url)
    actions.append(externalLink("Repo", app.url, `${app.name} on GitHub`, `repo:${app.id}`));
  const current = app.goals.findLast((goal) => goal.state === "building");
  if (current && app.step !== "done") {
    actions.append(
      externalLink(
        `#${current.issue}`,
        current.url,
        `Goal ${current.issue} on GitHub`,
        `goal:${app.id}`,
      ),
    );
  }
  // Forgetting an app keeps its folder and repo; it's offered once the app has stopped.
  if (app.paused || app.step === "done") {
    actions.append(
      appButton("Remove", `Remove ${app.name} from this list`, `remove:${app.id}`, () =>
        api(`/api/apps/${app.id}/remove`, {}),
      ),
    );
  }
  if (app.step === "done") {
    actions.append(
      appButton(
        "Check again",
        `Check ${app.name} against its charter again`,
        `recheck:${app.id}`,
        () => api(`/api/apps/${app.id}/recheck`, {}),
      ),
    );
  } else {
    actions.append(
      appButton(
        app.paused ? "Resume" : "Pause",
        `${app.paused ? "Resume" : "Pause"} ${app.name}`,
        `pause:${app.id}`,
        () => api(`/api/apps/${app.id}/pause`, { paused: !app.paused }),
      ),
    );
  }
  item.append(actions);
  return item;
}

/** What the Apps panel last drew, so a refresh that changes nothing leaves it alone. */
let appsDrawn = "";

/**
 * Draws the Apps panel when what it shows has changed. Focus stays on the same control, and
 * answers you were typing are kept across the redraw.
 */
function renderApps(view, focus = null) {
  const container = $("apps");
  const key = appsRenderKey(
    view,
    state.sessions.map((session) => session.id),
  );
  if (key === appsDrawn && !focus) return;
  appsDrawn = key;
  const active = document.activeElement;
  const focused = focus ?? (container.contains(active) ? active?.dataset?.focus : null);
  const typed = new Map(
    [...container.querySelectorAll("[data-keep]")].map((node) => [node.dataset.keep, node.value]),
  );
  if (!view.apps.length) {
    container.replaceChildren(
      el("p", "muted autopilot-empty", "No apps yet. Write a charter with New app to start one."),
    );
    return;
  }
  const list = el("ul", "autopilot-builds");
  list.append(...view.apps.map(appItem));
  container.replaceChildren(list);
  for (const node of container.querySelectorAll("[data-keep]")) {
    if (typed.has(node.dataset.keep)) node.value = typed.get(node.dataset.keep);
  }
  if (!focused) return;
  for (const node of container.querySelectorAll("[data-focus]")) {
    if (node.dataset.focus === focused) node.focus();
  }
}

/** Says a refresh of the Apps panel failed, or clears that once one works. */
function showAppsError(text) {
  const status = $("apps-status");
  status.textContent = text;
  status.hidden = !text;
}

async function refreshApps() {
  try {
    renderApps(await api("/api/apps"));
    showAppsError("");
  } catch (error) {
    // A panel already drawn stays, so answers you're typing aren't lost to one failed refresh.
    if (appsDrawn) {
      showAppsError(`Couldn't refresh apps: ${error.message}`);
      return;
    }
    $("apps").replaceChildren(el("p", "muted", `Couldn't load apps: ${error.message}`));
  }
}

async function refresh() {
  refreshAutopilot();
  refreshApps();
  try {
    const status = await api("/api/status");
    renderUsage(status);
    renderMcp(status);
    renderBackends(status);
    renderRecent(status);
  } catch (error) {
    showStatusError(error);
  }
}

function setBusy(busy) {
  $("send").textContent = busy ? "Stop" : "Send";
  $("send").type = busy ? "button" : "submit";
  renderHold();
}

/**
 * A session autopilot holds takes no prompt from you, so the composer is off and says why.
 * While its agent runs, Stop still works.
 */
function renderHold() {
  const summary = state.sessions.find((session) => session.id === state.activeId);
  const held = state.activeId ? (summary?.held ?? state.session?.held ?? "") : "";
  const blocked = Boolean(held) && state.activeStatus !== "running";
  $("prompt").disabled = blocked;
  $("send").disabled = blocked;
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

function renderFiles() {
  const container = $("files");
  container.hidden = state.files.length === 0;
  container.replaceChildren();
  state.files.forEach((file, index) => {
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
      state.files.splice(index, 1);
      renderFiles();
    });
    container.append(chip);
  });
}

function replyMeta(label, effort) {
  if (!label) return "";
  return effort ? `${label} · ${EFFORT_LABELS[effort] ?? effort} effort` : label;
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
  const node = addMessage("assistant", "", replyMeta(message.label, message.effort));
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
  const what = replyMeta(message.label, message.effort) || "reply";
  node.metaNode.remove();
  details.append(el("summary", "", `Replaced: ${what}`), ...node.wrapper.childNodes);
  node.wrapper.append(details);
}

/**
 * A reply drawn from a run's events as they arrive. While a model works, the status line counts
 * up how long it has been working; an agent's steps appear as it takes them. Call stop() when
 * the run ends or the page stops following it.
 */
function liveReply(userNode) {
  const reply = addMessage("assistant", "", "Routing…");
  let content = emptyReply();
  let timer = null;
  const stop = () => {
    clearInterval(timer);
    timer = null;
  };
  const wait = (label, startedAt) => {
    stop();
    const tick = () => {
      const steps = reply.steps?.count;
      const note = steps ? ` · ${steps} step${steps === 1 ? "" : "s"}` : "";
      $("composer-status").textContent =
        `Waiting on ${label}… ${elapsed(Date.now() - startedAt)}${note}`;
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
        reply.metaNode.textContent = replyMeta(event.label, event.effort);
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
        addStep(reply, event, true);
        scrollThread();
        break;
      case "text":
      case "image":
        content = addToReply(content, event);
        drawReply(reply.body, content);
        scrollThread();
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
  if (state.activeId === id) await openSession(id);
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
  // A session's folder is fixed once it starts.
  button.disabled = Boolean(state.activeId);
  $("agent-note").hidden = !folder;
  // CLIs cannot read attachments, and only CLIs work in folders.
  $("attach").disabled = Boolean(folder);
  $("attach-label").classList.toggle("disabled", Boolean(folder));
  $("attach-label").title = folder
    ? "Agents in a folder cannot read attachments"
    : "Attach files, or paste or drop them into the message";
  if (folder && state.files.length) {
    state.files = [];
    renderFiles();
  }
  applyModelFilter();
}

function showSession(session) {
  stopFollowing();
  state.activeId = session.id;
  state.activeFolder = session.folder;
  state.activeStatus = session.status;
  state.session = session;
  const thread = $("thread");
  thread.replaceChildren();
  if (!session.messages.length) thread.append(EMPTY.cloneNode(true));
  // A run, first or rerun, belongs to the latest prompt.
  let prompt = null;
  for (const message of session.messages) {
    const node = renderStored(message);
    if (message.role === "user") prompt = node;
  }
  scrollThread();
  renderRoute(session.decision);
  renderFolder();
  setBusy(session.status === "running");
  $("composer-status").textContent = "";
  renderHold();
  if (session.status === "running") followRun(session.id, prompt);
  else if (session.unread) {
    api(`/api/sessions/${session.id}/seen`, {})
      .then(() => refreshSessions())
      .catch(() => {});
  }
  renderSessions();
}

async function openSession(id) {
  stopFollowing();
  state.activeId = id;
  history.replaceState(null, "", `#${id}`);
  renderSessions();
  try {
    const session = await api(`/api/sessions/${id}`);
    if (state.activeId === id) showSession(session);
  } catch (error) {
    newSession();
    showStatusError(error);
  }
}

/** A blank session, saved on its first prompt. `folder` picks where it works; null is a chat. */
function newSession(folder = null) {
  stopFollowing();
  state.activeId = null;
  state.activeStatus = "idle";
  state.session = null;
  state.activeFolder = folder;
  history.replaceState(null, "", location.pathname);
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
  if ((!text && !state.files.length) || state.sending || state.activeStatus === "running") return;
  state.sending = true;
  $("composer-status").textContent = "";
  try {
    if (!state.activeId) {
      const session = await api("/api/sessions", { folder: state.activeFolder });
      state.activeId = session.id;
      history.replaceState(null, "", `#${session.id}`);
    }
    // Sent only while the library prompt is still in the composer unchanged.
    const library = state.library?.text && text.includes(state.library.text) ? state.library : null;
    await api(`/api/sessions/${state.activeId}/messages`, {
      text,
      attachments: state.files,
      hints: {
        priority: $("priority").value,
        backend: $("backend").value,
        effort: $("effort").value,
        private: $("private").checked,
        ...(library && { library }),
      },
    });
    input.value = "";
    state.library = null;
    state.files = [];
    renderFiles();
    refreshSessions();
    await openSession(state.activeId);
  } catch (error) {
    showStatusError(error);
  } finally {
    state.sending = false;
  }
}

/** Runs the open session's latest prompt again on the model and effort you picked. */
async function rerun(backend, effort) {
  const id = state.activeId;
  if (!id || state.activeStatus === "running") return;
  $("composer-status").textContent = "";
  try {
    await api(`/api/sessions/${id}/rerun`, {
      hints: {
        backend,
        effort,
        priority: $("priority").value,
        private: $("private").checked,
      },
    });
    refreshSessions();
    await openSession(id);
  } catch (error) {
    showStatusError(error);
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
      row.title = "Stop this session to delete it";
    }
    row.prepend(el("span", "session-check"));
    row.addEventListener("click", () => {
      if (!running) toggleSelected(session.id);
    });
    item.append(row);
    return item;
  }
  row.addEventListener("click", () => openSession(session.id));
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

async function deleteSession(session) {
  if (!confirm(`Delete "${session.title}"? Its saved transcript is removed.`)) return;
  try {
    await api(`/api/sessions/${session.id}`, null, "DELETE");
    if (state.activeId === session.id) newSession();
    refreshSessions();
  } catch (error) {
    showStatusError(error);
  }
}

/** Starts or stops picking sessions to delete together. Stopping clears the ticks. */
function setSelecting(on) {
  state.selecting = on;
  state.selected = [];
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

/** The sessions the sidebar shows on screen now, which are all a selection can hold. */
function shownSessions() {
  const query = $("session-filter").value.trim();
  return visibleSessions(state.sessions, query, state.showArchived, collapsed);
}

/** Ticks every session on screen that can be deleted, or clears them if all are ticked. */
function selectAll() {
  const all = selectableIds(shownSessions());
  state.selected = state.selected.length === all.length ? [] : all;
  renderSessions();
}

async function deleteSelected() {
  const chosen = state.sessions.filter((session) => state.selected.includes(session.id));
  if (!chosen.length || !confirm(deleteManyPrompt(chosen))) return;
  try {
    await api("/api/sessions/delete", { ids: chosen.map((session) => session.id) });
    if (chosen.some((session) => session.id === state.activeId)) newSession();
    state.selecting = false;
    state.selected = [];
    await refreshSessions();
    $("select-sessions").focus();
  } catch (error) {
    showStatusError(error);
  }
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
    await refreshSessions();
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

  const container = $("session-list");
  // Redrawing removes the focused control, so focus is put back on it, or near it if it is gone.
  const before = focusStops(container);
  const focused = before.find((stop) => stop.node === document.activeElement);
  drawSessionList(container, query, archivedView);
  if (!focused) return;
  const target = focusAfterRedraw(before, focusStops(container), focused);
  (target?.node ?? $("new-session")).focus();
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

/** The open session being loaded again because the server moved it on, or null. */
let reloading = null;

/**
 * Fetches the session list and redraws the sidebar. With `onlyIfChanged`, as on the timed poll, an
 * unchanged list isn't redrawn, so a click or hover in progress on a row isn't interrupted. When
 * the open session moved on without this page, it is loaded again.
 */
async function refreshSessions({ onlyIfChanged = false } = {}) {
  try {
    const { sessions } = await api("/api/sessions");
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
      reloading = openSession(state.activeId).finally(() => {
        reloading = null;
      });
    }
  } catch (error) {
    showStatusError(error);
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
  if (!matches.length) list.append(el("p", "muted", "No prompts found."));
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
}

async function openPrompts() {
  try {
    const { prompts } = await api("/api/mcp/prompts");
    state.prompts = prompts;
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
$("send").addEventListener("click", () => {
  if (state.activeStatus === "running") stopRun();
});
$("prompt").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    send();
  }
});
$("attach").addEventListener("change", async (event) => {
  try {
    const added = await Promise.all([...event.target.files].map(readFile));
    state.files.push(...added);
    renderFiles();
  } catch (error) {
    showStatusError(error);
  }
  event.target.value = "";
});
/** Attaches pasted or dropped files the same as Attach, or says why a folder session cannot. */
async function attachFiles(files) {
  if ($("attach").disabled) {
    $("composer-status").textContent = "Agents in a folder cannot read attachments";
    return;
  }
  try {
    state.files.push(...(await Promise.all(files.map(readFile))));
    renderFiles();
  } catch (error) {
    showStatusError(error);
  }
}
// Ctrl+V (Cmd+V) of a screenshot attaches it, the same as picking it with Attach.
$("composer").addEventListener("paste", (event) => {
  const images = pastedImages(
    event.clipboardData,
    state.files.map((file) => file.name),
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
  newSession();
  $("prompt").focus();
});
$("session-filter").addEventListener("input", renderSessions);
$("select-sessions").addEventListener("click", () => setSelecting(true));
$("select-done").addEventListener("click", () => setSelecting(false));
$("select-all").addEventListener("click", selectAll);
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
// The menu closes itself on a click elsewhere. Escape and Tab are handled here to refocus the row.
$("session-menu").addEventListener("keydown", (event) => {
  if (event.key !== "Escape" && event.key !== "Tab") return;
  event.preventDefault();
  closeSessionMenu(true);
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
$("open-setup").addEventListener("click", () => setup.open(1));

renderNewApp();
refresh();
setInterval(refresh, 10_000);
// The first run opens on setup, to link accounts before anything is routed.
api("/api/setup")
  .then((view) => {
    if (!view.complete) setup.open(1);
  })
  .catch(showStatusError);
// Reopen the session in the address, so a reload lands where you were.
refreshSessions().then(() => {
  const id = location.hash.slice(1);
  if (id && state.sessions.some((session) => session.id === id)) openSession(id);
  else newSession();
});
// Keeps every session's status dot current, including runs started in another tab.
setInterval(() => refreshSessions({ onlyIfChanged: true }), 3_000);
