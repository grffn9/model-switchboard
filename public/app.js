const $ = (id) => document.getElementById(id);

const state = {
  history: [],
  files: [],
  prompts: [],
  selectedPrompt: null,
  controller: null,
  backendsLoaded: false,
  backends: [],
};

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

async function api(url, body) {
  const options = body
    ? {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }
    : {};
  const response = await fetch(url, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data;
}

/** Renders fenced code and paragraphs with textContent, so model output is never parsed as HTML. */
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
  if (text) renderText(body, text);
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
  balance: "Spent after plan limits",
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

function limitWindow(limit, source) {
  if (source !== "provider") {
    return `${formatWindow(limit.window)}, your ${limit.metric === "usd" ? "budget" : "limit"}`;
  }
  const name = PROVIDER_WINDOWS[limit.window] ?? formatWindow(limit.window);
  return limit.resetsAt ? `${name}, resets in ${formatTime(limit.resetsAt)}` : name;
}

/**
 * Says where an account's numbers came from, or why there are none. Nothing is estimated:
 * an account shows its provider's numbers, caps you set, or says it has no numbers.
 */
function usageSource(account) {
  const provider = PROVIDERS[account.liveSource];
  const own = account.limits.length ? " Showing only the limits you set." : "";
  if (!provider) {
    if (account.limits.length) return null;
    return "No usage numbers: this app can't read this account's usage. It pauses if the provider reports a limit.";
  }
  if (account.source === "provider") {
    const minutes = Math.round((Date.now() - account.checkedAt) / 60000);
    const checked = minutes < 1 ? "just now" : `${minutes} min ago`;
    const failed = account.liveError ? ` Latest read failed: ${account.liveError}.` : "";
    return `From ${provider}, checked ${checked}.${failed}`;
  }
  if (!account.liveError) return `Reading usage from ${provider}…`;
  return `No usage numbers from ${provider}: ${account.liveError}.${own}`;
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

function renderUsage(status) {
  const container = $("usage");
  container.replaceChildren();
  for (const account of status.accounts) {
    const usable = status.backends.some((b) => b.account === account.id && b.available);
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
        el("span", "", limitWindow(limit, account.source)),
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
    container.append(row);
  }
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
  for (const group of byAccount(status, status.backends)) {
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
      row.append(
        el("span", "", backend.label),
        backend.ready
          ? el("span", "status good", "Ready")
          : el("span", "why", backend.reason || "Unavailable"),
      );
      details.append(row);
    }
    container.append(details);
  }
  if (!state.backendsLoaded) {
    state.backends = status.backends;
    const select = $("backend");
    // A backend with no tasks only makes routing decisions, so it cannot be picked here.
    const available = status.backends.filter(
      (backend) => backend.available && backend.tasks.length,
    );
    for (const group of byAccount(status, available)) {
      const optgroup = el("optgroup");
      optgroup.label = group.account.label;
      for (const backend of group.backends) {
        const option = el("option", "", backend.label);
        option.value = backend.id;
        optgroup.append(option);
      }
      select.append(optgroup);
    }
    renderEffortOptions();
    state.backendsLoaded = true;
  }
}

/** Every level for Auto route, otherwise only the levels the picked model accepts. */
function renderEffortOptions() {
  const select = $("effort");
  const previous = select.value;
  const picked = state.backends.find((backend) => backend.id === $("backend").value);
  const levels = picked ? picked.efforts : EFFORTS;
  select.replaceChildren(el("option", "", "Auto"));
  select.firstChild.value = "auto";
  for (const level of levels) {
    const option = el("option", "", EFFORT_LABELS[level] ?? level);
    option.value = level;
    select.append(option);
  }
  select.value = levels.includes(previous) ? previous : "auto";
  select.disabled = Boolean(picked) && !levels.length;
  select.title = select.disabled ? "This model has no effort setting" : "";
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
    row.title = `Skill ${candidate.skill}/10, ${Math.round(candidate.headroom * 100)}% quota left, ${candidate.costClass}`;
    container.append(row);
  }
}

function showStatusError(error) {
  $("composer-status").textContent = error.message;
}

async function refresh() {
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
    const chip = el("button", "quiet file-chip", `${file.name} ×`);
    chip.type = "button";
    chip.setAttribute("aria-label", `Remove ${file.name}`);
    chip.addEventListener("click", () => {
      state.files.splice(index, 1);
      renderFiles();
    });
    container.append(chip);
  });
}

async function send() {
  const input = $("prompt");
  const text = input.value.trim();
  if (!text && !state.files.length) return;

  const attachments = state.files;
  const userIndex = state.history.length;
  state.history.push({ role: "user", content: text });
  const userMessage = addMessage("user", text || attachments.map((f) => f.name).join(", "));
  input.value = "";
  state.files = [];
  renderFiles();

  const reply = addMessage("assistant", "", "Routing…");
  const controller = new AbortController();
  state.controller = controller;
  setBusy(true);
  $("composer-status").textContent = "Choosing a model…";

  let output = "";
  let finished = false;

  const handle = (event) => {
    switch (event.type) {
      case "injected":
        state.history[userIndex].content = event.text;
        renderText(userMessage.body, event.text);
        break;
      case "decision":
        renderDecision(event.decision);
        break;
      case "attempt":
        reply.metaNode.textContent = event.effort
          ? `${event.label} · ${EFFORT_LABELS[event.effort]} effort`
          : event.label;
        $("composer-status").textContent = `Waiting on ${event.label}…`;
        break;
      case "fallback":
        $("composer-status").textContent = `${event.from} failed, trying the next model…`;
        break;
      case "text":
        output += event.text;
        renderText(reply.body, output);
        scrollThread();
        break;
      case "image": {
        const image = el("img");
        image.src = `data:${event.mime};base64,${event.data}`;
        image.alt = "Generated image";
        reply.body.append(image);
        scrollThread();
        break;
      }
      case "done": {
        finished = true;
        const cost = event.usd > 0 ? `, $${event.usd.toFixed(4)}` : "";
        const approx = event.estimated ? "~" : "";
        reply.foot.textContent = `${(event.latencyMs / 1000).toFixed(1)}s, ${approx}${event.outputTokens.toLocaleString()} tokens out${cost}`;
        state.history.push({ role: "assistant", content: output });
        break;
      }
      case "error":
        finished = true;
        reply.wrapper.classList.add("error");
        reply.metaNode.textContent = "Not completed";
        if (output) reply.body.append(el("p", "muted", event.message));
        else renderText(reply.body, event.message);
        break;
    }
  };

  try {
    const response = await fetch("/api/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        messages: state.history,
        attachments,
        hints: {
          priority: $("priority").value,
          backend: $("backend").value,
          effort: $("effort").value,
          private: $("private").checked,
        },
      }),
      signal: controller.signal,
    });
    if (!response.ok || !response.body) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || `Request failed (${response.status})`);
    }
    const reader = response.body.getReader();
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
    if (!finished) throw new Error("The connection ended before the model finished.");
  } catch (error) {
    if (!finished) {
      handle({
        type: "error",
        message: error.name === "AbortError" ? "Stopped." : error.message,
      });
    }
  } finally {
    if (state.history.at(-1)?.role === "user") state.history.splice(userIndex, 1);
    state.controller = null;
    setBusy(false);
    $("composer-status").textContent = "";
    refresh();
  }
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
  if (!state.controller) send();
});
$("send").addEventListener("click", () => state.controller?.abort());
$("prompt").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    if (!state.controller) send();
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
$("new-chat").addEventListener("click", () => {
  state.controller?.abort();
  state.history = [];
  $("thread").replaceChildren();
  $("route").replaceChildren(el("p", "muted", "No prompt routed yet."));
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
    $("prompt-dialog").close();
    composer.focus();
  } catch (error) {
    $("prompt-description").textContent = error.message;
  }
});

refresh();
setInterval(refresh, 10_000);
