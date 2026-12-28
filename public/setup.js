// Setup: link accounts, then instructions and MCP servers. Shown on the first run, and again from
// the Setup button. The helpers at the top are pure, so they can be tested without a page.

const GROUPS = [
  { kind: "subscription", title: "Subscriptions", note: "Each signs in through its own CLI." },
  { kind: "api", title: "API keys", note: "Billed per token by the provider." },
  {
    kind: "free",
    title: "Free tiers",
    note: "Free keys with the provider's own limits, and models on this computer.",
  },
];

/**
 * @param {number} count
 * @param {string} word
 */
const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

/**
 * Providers in groups by how they are paid for, keeping config order, empty groups left out.
 * @template {{ kind: string }} T
 * @param {T[]} providers
 * @returns {{ kind: string, title: string, note: string, list: T[] }[]}
 */
export function groupProviders(providers) {
  return GROUPS.map((group) => ({
    ...group,
    list: providers.filter((provider) => provider.kind === group.kind),
  })).filter((group) => group.list.length);
}

/**
 * @param {{ linked: boolean, ready: number, models: number }} provider
 * @returns {{ tone: string, text: string }}
 */
export function providerState(provider) {
  if (!provider.linked) return { tone: "off", text: "Not linked" };
  const count =
    provider.ready === provider.models
      ? plural(provider.models, "model")
      : `${provider.ready} of ${plural(provider.models, "model")}`;
  return { tone: "good", text: `Linked: ${count} ready` };
}

/**
 * Why a provider isn't linked, or null when it is or when its own fields already say so: a key
 * to paste, a sign-in folder or a CLI's steps.
 * @param {{ linked: boolean, reason: string | null, keys: { set: boolean }[], folders: unknown[], cli: unknown }} provider
 * @returns {string | null}
 */
export function unlinkedReason(provider) {
  const explained =
    provider.keys.some((key) => !key.set) || provider.folders.length > 0 || provider.cli;
  return provider.linked || explained ? null : provider.reason;
}

/**
 * @param {{ linked: boolean, ready: number }[]} providers
 * @returns {string}
 */
export function linkSummary(providers) {
  const linked = providers.filter((provider) => provider.linked);
  if (!linked.length) {
    return "No accounts linked yet. Prompts have nowhere to go until you link one.";
  }
  const ready = linked.reduce((sum, provider) => sum + provider.ready, 0);
  return `${linked.length} of ${plural(providers.length, "account")} linked, ${plural(ready, "model")} ready`;
}

/**
 * Where a key is kept. The server never sends the value itself. `shellWins` is set when the shell
 * also sets the key: "now" when its value is in use, "restart" when it returns after one.
 * @param {{ set: boolean, source: string | null }} key
 * @param {string} envFile
 * @param {"now" | "restart"} [shellWins]
 * @returns {string}
 */
export function keyNote(key, envFile, shellWins) {
  const environment = "the environment the app started in";
  if (shellWins === "now") {
    const set = key.set ? "Set" : "Set to nothing";
    return `${set} in ${environment}, which is used instead of the value saved in ${envFile}`;
  }
  const returns =
    shellWins === "restart"
      ? `, but ${environment} also sets it, and that value returns after a restart`
      : "";
  if (key.source === "file") return `Saved in ${envFile}${returns}`;
  if (key.source === "environment") return `Set in ${environment}`;
  return `Not set${returns}`;
}

/**
 * A file's name without its folder, on any OS's separators.
 * @param {string} file
 * @returns {string}
 */
export function baseName(file) {
  return file.split(/[\\/]/).at(-1) ?? file;
}

/**
 * Quotes a part that has spaces or quotes, or is empty, so the form's Arguments box reads it back
 * as the same one argument. A backslash can't escape a quote there, so double quotes inside the
 * part go in single quotes.
 * @param {string} part
 * @returns {string}
 */
function quote(part) {
  if (part && !/[\s"']/.test(part)) return part;
  if (!part.includes('"')) return `"${part}"`;
  if (!part.includes("'")) return `'${part}'`;
  return part.replace(/"+|[^"]+/g, (run) => (run.startsWith('"') ? `'${run}'` : `"${run}"`));
}

/**
 * @param {{ command: string, args: string[] }} server
 * @returns {string}
 */
export function commandLine(server) {
  return [server.command, ...server.args].map(quote).join(" ");
}

/**
 * @param {{ connected: boolean, connecting: boolean, promptCount: number, error: string | null }} server
 * @returns {{ tone: string, text: string }}
 */
export function serverState(server) {
  if (server.connected) {
    return { tone: "good", text: `Connected, ${plural(server.promptCount, "prompt")}` };
  }
  if (server.connecting) return { tone: "running", text: "Connecting…" };
  return { tone: "critical", text: server.error ? `Offline: ${server.error}` : "Offline" };
}

/**
 * The variables a server is given, by name. The server never sends their values.
 * @param {{ envNames: string[] }} server
 * @returns {string | null}
 */
export function envNote(server) {
  return server.envNames.length ? `Variables, values hidden: ${server.envNames.join(", ")}` : null;
}

/**
 * Whether the Model menu offers a backend. One with no tasks only makes routing decisions,
 * unless its provider listed it and the config hasn't scored it yet.
 * @param {{ id?: string, available: boolean, tasks: string[], fromProvider?: boolean }} backend
 * @returns {boolean}
 */
export function isPickable(backend) {
  return backend.available && (backend.tasks.length > 0 || backend.fromProvider === true);
}

/**
 * The models the Model menu offers, as one string that changes when they do.
 * @param {{ id: string, available: boolean, tasks: string[], fromProvider?: boolean }[]} backends
 * @returns {string}
 */
export function modelOptionsKey(backends) {
  return backends
    .filter(isPickable)
    .map((backend) => backend.id)
    .join(",");
}

/**
 * Runs the setup screens. `api` calls the server, `el` makes elements, and `onChange` runs after
 * each saved change and when setup closes, so the dashboard shows the models just linked.
 */
export function createSetup({ api, el, onChange }) {
  const $ = (id) => document.getElementById(id);
  let view = null;
  let busy = false;
  /** The state shown for each server that is still connecting, by name. */
  const pendingStates = new Map();
  let pendingTimer = null;

  /** Puts what the server has saved in a field. Its default keeps that, to tell an edit by. */
  function fill(field, text) {
    field.value = text;
    // Read back, since the browser changes line breaks to its own.
    field.defaultValue = field.value;
  }

  /** The fields in a container that hold something you typed and haven't saved. */
  function edited(container) {
    return [...container.querySelectorAll("input, textarea")].filter(
      (field) => field.value.trim() !== field.defaultValue.trim(),
    );
  }

  /** Whether any field holds something you typed and haven't saved. */
  function dirty() {
    return edited($("setup")).length > 0;
  }

  function setStep(step) {
    $("setup-accounts-step").hidden = step !== 1;
    $("setup-extras-step").hidden = step !== 2;
    for (const number of [1, 2]) {
      const label = $(`setup-step-${number}`);
      if (number === step) label.setAttribute("aria-current", "step");
      else label.removeAttribute("aria-current");
    }
    $("setup").scrollTop = 0;
    $(step === 1 ? "setup-title" : "setup-extras-title").focus();
  }

  /** Shows what the server has. `saved` is the account field it just saved, if any. */
  function render(next, saved = null) {
    view = next;
    // The name reads better in a sentence; the full path is a hover away.
    $("setup-env-file").textContent = baseName(view.envFile);
    $("setup-env-file").title = view.envFile;
    renderProviders(saved);
    renderServers();
    renderFound();
  }

  /**
   * Redraws the accounts, keeping what you typed and haven't saved, and your place in the field
   * you're in. The saved field shows the server's value, unless you changed it since sending it.
   */
  function renderProviders(saved) {
    const container = $("setup-providers");
    const typed = edited(container)
      .filter((field) => field.id !== saved?.id || field.value !== saved.value)
      .map(({ id, value }) => ({ id, value }));
    const active = document.activeElement;
    const place =
      active?.localName === "input" && container.contains(active)
        ? { id: active.id, start: active.selectionStart, end: active.selectionEnd }
        : null;
    container.replaceChildren();
    for (const group of groupProviders(view.providers)) {
      const section = el("section", "provider-group");
      const head = el("div", "provider-group-head");
      head.append(el("h3", "", group.title), el("span", "muted", group.note));
      section.append(head);
      for (const provider of group.list) section.append(providerNode(provider));
      container.append(section);
    }
    // Only the value: the default stays what the server has, so the field still counts as edited.
    for (const { id, value } of typed) {
      const field = $(id);
      if (field) field.value = value;
    }
    const field = place && $(place.id);
    if (field) {
      field.focus({ preventScroll: true });
      field.setSelectionRange(place.start, place.end);
    }
    $("setup-summary").textContent = linkSummary(view.providers);
  }

  function providerNode(provider) {
    const node = el("article", "provider");
    const head = el("div", "provider-head");
    const state = providerState(provider);
    head.append(
      el("h4", "provider-name", provider.label),
      el("span", `status ${state.tone}`, state.text),
    );
    node.append(head);
    const reason = unlinkedReason(provider);
    if (reason) node.append(el("p", "provider-reason", reason));
    for (const key of provider.keys) node.append(keyForm(key));
    for (const folder of provider.folders) node.append(folderForm(folder));
    if (provider.cli) node.append(cliNode(provider.cli, provider.linked));
    if (provider.signIn) node.append(el("p", "field-note", provider.signIn));
    return node;
  }

  /** Saves a variable. `id` is the field its value came from, or null when it is being removed. */
  async function saveEnv(name, value, status, id = null) {
    if (busy) return;
    busy = true;
    status.textContent = "Saving…";
    try {
      render(await api("/api/setup/env", { name, value }), { id, value });
      onChange();
    } catch (error) {
      status.textContent = error.message;
    } finally {
      busy = false;
    }
  }

  function keyForm(key) {
    const form = el("form", "provider-field");
    const id = `setup-key-${key.name}`;
    const label = el("label", "field-label", key.name);
    label.htmlFor = id;
    const input = el("input");
    input.type = "password";
    input.id = id;
    input.autocomplete = "off";
    input.spellcheck = false;
    input.placeholder = key.set ? "Saved. Paste a new key to replace it" : "Paste your key";
    const save = el("button", "quiet", "Save");
    save.type = "submit";
    const row = el("div", "field-row");
    row.append(input, save);
    const note = el("p", "field-note");
    const shellWins = view.shellWins[key.name];
    const status = el("span", "", keyNote(key, baseName(view.envFile), shellWins));
    status.setAttribute("role", "status");
    note.append(status);
    // A value in .env that the shell's hides can be removed too.
    if (key.source === "file" || shellWins === "now") {
      const remove = el("button", "quiet", "Remove");
      remove.type = "button";
      remove.addEventListener("click", () => saveEnv(key.name, "", status));
      row.append(remove);
    }
    if (key.url) {
      const link = el("a", "", "Get a key");
      link.href = key.url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      note.append(" · ", link);
    }
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (!input.value.trim()) {
        status.textContent = "Paste a key first";
        return;
      }
      saveEnv(key.name, input.value, status, id);
    });
    form.append(label, row, note);
    return form;
  }

  function folderForm(folder) {
    const form = el("form", "provider-field");
    const id = `setup-folder-${folder.name}`;
    const label = el("label", "field-label", `${folder.name}: sign-in folder`);
    label.htmlFor = id;
    const input = el("input");
    input.type = "text";
    input.id = id;
    fill(input, folder.value);
    input.spellcheck = false;
    input.autocomplete = "off";
    const save = el("button", "quiet", "Save");
    save.type = "submit";
    const row = el("div", "field-row");
    row.append(input, save);
    const shellWins = view.shellWins[folder.name];
    const kept = { set: Boolean(folder.value), source: folder.value ? "file" : null };
    const status = el(
      "p",
      "field-note",
      shellWins ? keyNote(kept, baseName(view.envFile), shellWins) : "",
    );
    status.setAttribute("role", "status");
    const steps = el("p", "field-note");
    steps.append("Sign in there once: ", el("code", "", folder.signIn));
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      saveEnv(folder.name, input.value, status, id);
    });
    form.append(label, row, steps, status);
    return form;
  }

  /** A linked CLI keeps its sign-in steps folded away, for signing in again or as another user. */
  function cliNode(cli, linked) {
    const node = el("div", "provider-cli");
    node.append(
      el(
        "p",
        `status ${cli.installed ? "good" : "off"}`,
        cli.installed ? `${cli.command} CLI found` : `${cli.command} CLI not found`,
      ),
    );
    const steps = el("dl", "cli-steps");
    if (!cli.installed) steps.append(el("dt", "", "Install"), withCode(el("dd"), cli.install));
    steps.append(el("dt", "", "Sign in"), withCode(el("dd"), cli.signIn));
    const help = linked ? el("details", "cli-help") : node;
    if (linked) {
      help.append(el("summary", "", "Sign-in steps"));
      node.append(help);
    }
    help.append(steps);
    if (cli.url) {
      const link = el("a", "field-note", `About the ${cli.command} CLI`);
      link.href = cli.url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      help.append(link);
    }
    return node;
  }

  /** Commands show as code; plain words around them, such as "then type /login", stay text. */
  function withCode(node, text) {
    const [command, ...rest] = text.split(/, (?=then\b)/);
    if (/^(?:npm|npx|copilot|codex|claude|agy|ant)\b/.test(command)) {
      node.append(el("code", "", command));
      if (rest.length) node.append(`, ${rest.join(", ")}`);
    } else {
      node.append(text);
    }
    return node;
  }

  function renderServers() {
    const container = $("setup-mcp");
    container.replaceChildren();
    pendingStates.clear();
    if (!view.mcpServers.length) {
      container.append(el("p", "muted", "No MCP servers yet. Add one below, or skip this."));
    }
    for (const server of view.mcpServers) {
      const row = el("div", "mcp-server");
      const head = el("div", "provider-head");
      const state = serverState(server);
      const light = el("span", `status ${state.tone}`, state.text);
      if (server.connecting) {
        // Its result comes later by itself, so a screen reader is told of it.
        light.setAttribute("role", "status");
        pendingStates.set(server.name, light);
      }
      head.append(el("h4", "provider-name", server.name), light);
      row.append(head, el("code", "mcp-command", commandLine(server)));
      const variables = envNote(server);
      if (variables) row.append(el("p", "field-note", variables));
      if (server.source === "config") {
        row.append(el("p", "field-note", "From config/switchboard.yaml; edit it there."));
      } else {
        const remove = el("button", "quiet", "Remove");
        remove.type = "button";
        remove.addEventListener("click", async () => {
          try {
            render(await api(`/api/setup/mcp/${encodeURIComponent(server.name)}`, null, "DELETE"));
          } catch (error) {
            $("setup-mcp-status").textContent = error.message;
          }
        });
        row.append(remove);
      }
      container.append(row);
    }
    watchPending();
  }

  /** Looks again shortly while a server is connecting, for as long as Setup is open. */
  function watchPending() {
    clearTimeout(pendingTimer);
    if (pendingStates.size) pendingTimer = setTimeout(updatePending, 3_000);
  }

  /** Changes only the states that were pending, so your place on the page stays. */
  async function updatePending() {
    if ($("setup").hidden) return;
    try {
      const { mcp } = await api("/api/status");
      for (const server of mcp) {
        const light = pendingStates.get(server.name);
        if (!light || server.connecting) continue;
        const { tone, text } = serverState(server);
        light.className = `status ${tone}`;
        light.textContent = text;
        pendingStates.delete(server.name);
      }
    } catch {
      // The dashboard may be restarting. The next look finds out.
    }
    watchPending();
  }

  /** Servers other apps have set up. Only their ids go back: the server reads the rest again. */
  function renderFound() {
    const container = $("setup-found");
    container.replaceChildren();
    if (!view.foundServers.length) {
      container.append(el("p", "muted", "No other servers found in those apps."));
    }
    for (const server of view.foundServers) {
      const row = el("div", "mcp-server");
      const head = el("div", "provider-head");
      const from = el("span", "field-note", server.from.map(({ label }) => label).join(", "));
      from.title = server.from.map(({ file }) => file).join("\n");
      head.append(el("h4", "provider-name", server.name), from);
      row.append(head, el("code", "mcp-command", commandLine(server)));
      const variables = envNote(server);
      if (variables) row.append(el("p", "field-note", variables));
      if (server.blocked) {
        row.append(el("p", "field-note", server.blocked));
      } else {
        const add = el("button", "quiet", "Add");
        add.type = "button";
        add.setAttribute("aria-label", `Add ${server.name}`);
        add.addEventListener("click", () => addFound(server));
        row.append(add);
      }
      container.append(row);
    }
  }

  async function addFound(server) {
    const status = $("setup-found-status");
    const buttons = $("setup-found").querySelectorAll("button");
    for (const button of buttons) button.disabled = true;
    status.textContent = `Connecting ${server.name}…`;
    try {
      render(await api("/api/setup/mcp/found", { id: server.id }));
      const added = view.mcpServers.find((entry) => entry.name === server.name);
      status.textContent = added ? `${added.name}: ${serverState(added).text}` : "";
    } catch (error) {
      status.textContent = error.message;
      // The list may be out of date, so show what is there now.
      await load().catch(() => renderFound());
    }
    // The button pressed is gone or was disabled, so focus would fall back to the page's start.
    $("setup-found-title").focus();
  }

  /** A name and value for the add form. Rows are numbered afresh when one goes. */
  function addEnvRow() {
    const row = el("div", "field-row");
    const name = el("input");
    name.type = "text";
    name.placeholder = "Name, such as API_TOKEN";
    const value = el("input");
    value.type = "password";
    value.placeholder = "Value";
    for (const input of [name, value]) {
      input.autocomplete = "off";
      input.spellcheck = false;
    }
    const remove = el("button", "quiet", "Remove");
    remove.type = "button";
    remove.addEventListener("click", () => {
      row.remove();
      labelEnvRows();
      $("mcp-env-add").focus();
    });
    row.append(name, value, remove);
    $("mcp-env-rows").append(row);
    labelEnvRows();
    name.focus();
  }

  function labelEnvRows() {
    for (const [index, row] of [...$("mcp-env-rows").children].entries()) {
      const [name, value, remove] = row.children;
      name.setAttribute("aria-label", `Variable ${index + 1} name`);
      value.setAttribute("aria-label", `Variable ${index + 1} value`);
      remove.setAttribute("aria-label", `Remove variable ${index + 1}`);
    }
  }

  async function load() {
    render(await api("/api/setup"));
    return view;
  }

  async function open(step = 1) {
    $("setup").hidden = false;
    $("dashboard").hidden = true;
    $("open-setup").hidden = true;
    $("setup-providers").replaceChildren(el("p", "muted", "Loading your accounts…"));
    try {
      await load();
      fill($("setup-instructions"), view.instructions);
    } catch (error) {
      $("setup-providers").replaceChildren(
        el("p", "muted", `Could not load setup: ${error.message}`),
      );
      $("setup-found").replaceChildren(
        el("p", "muted", `Could not look for servers: ${error.message}`),
      );
    }
    setStep(step);
  }

  function close() {
    $("setup").hidden = true;
    $("dashboard").hidden = false;
    $("open-setup").hidden = false;
    onChange();
    $("prompt").focus();
  }

  $("setup-next").addEventListener("click", () => setStep(2));
  $("setup-back").addEventListener("click", () => setStep(1));
  $("setup-recheck").addEventListener("click", async () => {
    $("setup-summary").textContent = "Checking…";
    try {
      await load();
    } catch (error) {
      $("setup-summary").textContent = error.message;
    }
  });
  $("mcp-env-add").addEventListener("click", addEnvRow);
  $("setup-mcp-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const status = $("setup-mcp-status");
    // You can type the next server while this one connects, so what was sent is kept to compare.
    const sent = [...event.target.querySelectorAll("input")].map((field) => [field, field.value]);
    const sentRows = [...$("mcp-env-rows").children];
    const name = $("mcp-name").value;
    status.textContent = "Connecting…";
    try {
      render(
        await api("/api/setup/mcp", {
          name,
          location: $("mcp-location").value,
          args: $("mcp-args").value,
          env: sentRows.map(({ children: [name, value] }) => ({
            name: name.value,
            value: value.value,
          })),
        }),
      );
      const added = view.mcpServers.find((server) => server.name === name.trim());
      status.textContent = added ? `${added.name}: ${serverState(added).text}` : "";
      const cleared = new Set(
        sent.filter(([field, value]) => field.value === value).map(([field]) => field),
      );
      for (const field of cleared) field.value = "";
      // A variable's row goes too, unless you changed its name or value or added it since.
      for (const row of sentRows) {
        if ([...row.querySelectorAll("input")].every((field) => cleared.has(field))) row.remove();
      }
      labelEnvRows();
    } catch (error) {
      status.textContent = error.message;
    }
  });
  $("setup-finish").addEventListener("click", async () => {
    const status = $("setup-finish-status");
    status.textContent = "Saving…";
    try {
      const box = $("setup-instructions");
      const instructions = box.value;
      const next = await api("/api/setup/complete", { instructions });
      // Setup is closing, so what was typed for an account and not saved goes.
      $("setup-providers").replaceChildren();
      render(next);
      box.defaultValue = instructions;
      status.textContent = "";
      close();
    } catch (error) {
      status.textContent = error.message;
    }
  });

  return { open, load, dirty };
}
