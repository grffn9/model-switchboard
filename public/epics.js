// Epics: the Apps panel in the rail, and the page in the middle of the dashboard that one opens on,
// to write its charter, follow its goals and answer it. Wording that needs no page is in apps.js.

import {
  adviceAnswer,
  adviceState,
  answerControl,
  appStatus,
  appTone,
  buildOf,
  CHARTER_HINT,
  EXISTING_HINT,
  goalAsked,
  goalLinks,
  goalsText,
  goalStatus,
  noteRepeatsDecision,
  openQuestions,
  queuedGoals,
  queueStale,
  renderKey,
  repoLabel,
  stages,
  startNote,
  waitingEdit,
  waitsForYou,
} from "./apps.js";
import { damageNote } from "./autopilot.js";
import { tokensBlock } from "./tokens.js";

const LEDE =
  "Say what you want built and a model drafts the charter, or write it yourself. Nothing is built until you start.";

/**
 * Runs the Apps panel and the epic page. `api` calls the server, `el` makes elements,
 * `renderMarkdown` fills one, `sessions` and `builds` give what the sidebar and the Autopilot
 * panel last showed, `openSession` shows a session, and `onToggle` runs as the page comes and goes
 * with the app it shows. `onWaiting` gets the names of the apps that can't go on without you.
 */
export function createEpics({
  api,
  el,
  renderMarkdown,
  sessions,
  builds,
  openSession,
  onToggle,
  onWaiting,
}) {
  const $ = (id) => document.getElementById(id);
  /** The apps as last loaded. */
  let view = { apps: [] };
  /** What the panel last drew, so a refresh that changes nothing leaves it alone. */
  let drawn = "";
  /** The page that was last open: a form for a draft, or a started app. It's kept while hidden. */
  let page = null;
  /** Whether the panel's message is about a refresh, which the next good one clears. */
  let refreshFailed = false;

  const shown = () => !$("epic").hidden;
  const find = (id) => view.apps.find((app) => app.id === id);

  function button(text, className, onClick) {
    const node = el("button", className, text);
    node.type = "button";
    node.addEventListener("click", onClick);
    return node;
  }

  function link(text, href, label, focus) {
    const node = el("a", "", text);
    node.href = href;
    node.target = "_blank";
    node.rel = "noopener noreferrer";
    if (label) node.setAttribute("aria-label", label);
    if (focus) node.dataset.focus = focus;
    return node;
  }

  function statusLine(className) {
    const node = el("p", className);
    node.setAttribute("role", "status");
    return node;
  }

  function showPanelError(text, fromRefresh = false) {
    const status = $("apps-status");
    if (!text && !(fromRefresh && refreshFailed)) return;
    refreshFailed = fromRefresh && Boolean(text);
    status.textContent = text;
    status.hidden = !text;
  }

  /** Says that something failed where you can see it: on the page when it's open. */
  function showError(error) {
    if (page && shown()) page.status.textContent = error.message;
    else showPanelError(error.message);
  }

  function clearError() {
    if (page) page.status.textContent = "";
    $("apps-status").hidden = true;
  }

  /**
   * Replaces what's in a container. Focus stays on the same control, or goes to the one with the
   * key `focus`; answers you were typing and anything you had folded open are kept.
   * Only a press, which gives `focus`, may scroll to its control.
   */
  function redraw(container, nodes, focus = null) {
    const active = document.activeElement;
    const focused = focus ?? (container.contains(active) ? active?.dataset?.focus : null);
    const all = (selector) => [...container.querySelectorAll(selector)];
    const typed = new Map(all("[data-keep]").map((node) => [node.dataset.keep, node.value]));
    const picked = new Set(all("input[type=radio][data-keep]:checked").map((n) => n.dataset.keep));
    const open = new Set(all("details[open]").map((node) => node.dataset.fold));
    container.replaceChildren(...nodes);
    for (const node of all("[data-keep]")) {
      if (typed.has(node.dataset.keep)) node.value = typed.get(node.dataset.keep);
    }
    for (const node of all("input[type=radio][data-keep]")) {
      if (picked.has(node.dataset.keep)) node.checked = true;
    }
    for (const node of all("details")) node.open = open.has(node.dataset.fold);
    if (focused)
      all("[data-focus]")
        .find((node) => node.dataset.focus === focused)
        ?.focus({ preventScroll: !focus });
  }

  /** Whether focus is on no control, as when the one that had it was turned off or taken away. */
  const focusLost = () => [null, document.body].includes(document.activeElement);

  /**
   * A button that calls the server and shows what comes back. `place` is "rail" or "page".
   * `refocus` moves focus on when the button goes with what it did.
   */
  function action(place, text, label, key, call, refocus = () => {}) {
    const focus = `${place}:${key}`;
    const node = button(text, "quiet mini", async () => {
      // Disabling a button moves focus off it, so the redraw is told where focus was.
      node.disabled = true;
      clearError();
      try {
        const next = await call();
        // If you've moved to another control meanwhile, focus stays there.
        const stay = focusLost() || document.activeElement === node;
        render(next, stay ? focus : null);
        refocus();
      } catch (error) {
        showError(error);
      } finally {
        node.disabled = false;
        if (focusLost()) node.focus();
      }
    });
    node.dataset.focus = focus;
    node.setAttribute("aria-label", label);
    return node;
  }

  /**
   * After an answer took its question away, and focus with it, moves focus to a control near it: the
   * next question's, or the one that opens or closes the app. Never to one that sends an answer, so
   * a second press of Enter can't give one you haven't read. If you've moved on, focus stays there.
   */
  function focusNear(place, app, question) {
    if (!focusLost()) return;
    const controls = [...$(place === "rail" ? "apps" : "epic").querySelectorAll("[data-focus]")];
    const asked = openQuestions(app);
    const index = asked.indexOf(question);
    const near = [...asked.slice(index + 1), ...asked.slice(0, index).toReversed()];
    const keys = near.flatMap(({ id }) => [`${place}:options:${id}`, `${place}:a:${id}`]);
    keys.push(`rail:open:${app.id}`, `page:close:${app.id}`);
    const found = keys.map((key) => controls.find((node) => node.dataset.focus === key));
    found.find(Boolean)?.focus();
  }

  /**
   * Sends a form's answer, with its button off while it goes. `text` reads the answer, and
   * `refocus` moves focus on once the form has gone.
   */
  function onAnswer(form, send, text, answer, refocus) {
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      send.disabled = true;
      clearError();
      try {
        render(await answer(text()));
        refocus();
      } catch (error) {
        showError(error);
      } finally {
        send.disabled = false;
        if (focusLost()) send.focus();
      }
    });
  }

  /** The box for an answer in your own words, kept as you type across redraws. */
  function answerBox(place, question, label, required) {
    const box = el("textarea", "app-answer");
    box.rows = 2;
    box.required = required;
    box.setAttribute("aria-label", label);
    box.dataset.focus = `${place}:a:${question.id}`;
    box.dataset.keep = question.id;
    return box;
  }

  /** What you're deciding, as a line of its own. */
  function decisionLine(advice) {
    const line = el("p", "app-decision");
    line.append(el("span", "app-decision-label", "Deciding"), el("strong", "", advice.decision));
    return line;
  }

  /**
   * A question laid out as a choice. The rail shows what you're deciding and the recommended
   * answer, to accept in one press or open on the page; the page shows every option, with the
   * recommended one picked, a box to add to it or answer your own way, and the question as asked.
   */
  function choiceItem(place, app, question, item, answer, refocus) {
    const { advice } = question;
    const recommended = advice.options[advice.recommended];
    if (place === "rail") {
      item.append(decisionLine(advice));
      const pick = el("p", "footnote app-pick");
      pick.append("Recommended: ", el("strong", "", recommended.label));
      const actions = el("div", "account-actions");
      const take = `Accept the recommended answer, ${recommended.label}: ${advice.decision}`;
      actions.append(
        action(
          place,
          "Accept",
          take,
          `q:${question.id}`,
          () => answer(adviceAnswer(advice, advice.recommended, "")),
          refocus,
        ),
      );
      const see = button("See options", "quiet mini", () => open(app.id));
      see.setAttribute("aria-label", `See every option: ${advice.decision}`);
      see.dataset.focus = `${place}:options:${question.id}`;
      actions.append(see);
      item.append(pick, actions);
      return item;
    }
    const form = el("form", "app-choice");
    const options = el("fieldset", "app-options");
    const legend = el("legend", "app-decision");
    legend.append(el("span", "app-decision-label", "Deciding"), el("strong", "", advice.decision));
    options.append(legend);
    const name = `${place}:choice:${question.id}`;
    const radio = (value, checked) => {
      const input = el("input");
      input.type = "radio";
      input.name = name;
      input.value = String(value);
      input.checked = checked;
      input.dataset.keep = `${question.id}:${value}`;
      input.dataset.focus = `${place}:${question.id}:${value}`;
      return input;
    };
    advice.options.forEach((option, index) => {
      const row = el("label", "app-option");
      const text = el("span", "app-option-text");
      const head = el("span", "app-option-head");
      head.append(el("strong", "", option.label));
      if (index === advice.recommended) head.append(el("span", "tag", "Recommended"));
      text.append(head);
      if (option.detail) text.append(el("span", "app-option-detail", option.detail));
      row.append(radio(index, index === advice.recommended), text);
      options.append(row);
    });
    const own = el("label", "app-option");
    own.append(radio("own", false), el("span", "app-option-text", "Something else"));
    options.append(own);
    const why = el("p", "footnote app-why");
    why.append(el("strong", "", "Why recommended: "), advice.why, ` Suggested by ${advice.by}.`);
    const box = answerBox(
      place,
      question,
      `Anything to add, or your own answer: ${advice.decision}`,
      false,
    );
    box.placeholder = "Anything to add (optional), or your own answer";
    const send = el("button", "mini", "Answer");
    send.type = "submit";
    const row = el("div", "field-row");
    row.append(box, send);
    const asked = el("details", "app-asked");
    const summary = el("summary", "", "The question as asked");
    asked.dataset.fold = summary.dataset.focus = `asked:${question.id}`;
    asked.append(summary, el("p", "", question.text));
    form.append(options, why, row, asked);
    onAnswer(
      form,
      send,
      () => {
        const chosen = [...options.querySelectorAll("input[type=radio]")].find(
          (n) => n.checked,
        )?.value;
        return adviceAnswer(
          advice,
          chosen === "own" || !chosen ? "own" : Number(chosen),
          box.value,
        );
      },
      answer,
      refocus,
    );
    item.append(form);
    return item;
  }

  function questionItem(place, app, question) {
    const item = el("li", "app-question");
    const control = answerControl(question.kind);
    const answer = (text) =>
      api(`/api/apps/${app.id}/answer`, { question: question.id, answer: text });
    const refocus = () => focusNear(place, app, question);
    const state = adviceState(question);
    if (state === "ready") return choiceItem(place, app, question, item, answer, refocus);
    item.append(el("p", "", question.text));
    if (!control.text) {
      const label = `${control.label}: ${question.text}`;
      const key = `q:${question.id}`;
      item.append(action(place, control.label, label, key, () => answer(""), refocus));
      return item;
    }
    if (state === "waiting") {
      item.append(
        el(
          "p",
          "footnote app-pick",
          "Laying out your options and a recommendation. You can answer in your own words meanwhile.",
        ),
      );
    } else if (state === "none") {
      item.append(el("p", "footnote app-pick", "No model could lay out options for this one."));
    }
    const form = el("form", "field-row");
    const box = answerBox(place, question, `Your answer: ${question.text}`, true);
    const send = el("button", "quiet mini", control.label);
    send.type = "submit";
    form.append(box, send);
    onAnswer(form, send, () => box.value, answer, refocus);
    item.append(form);
    return item;
  }

  function questionList(place, app) {
    const list = el("ul", "app-questions");
    list.append(...openQuestions(app).map((question) => questionItem(place, app, question)));
    return list;
  }

  /** The buttons that move an app along, or take it off the list once it has stopped. */
  function appActions(place, app) {
    const nodes = [];
    if (app.step === "done") {
      nodes.push(
        action(
          place,
          "Check again",
          `Check ${app.name} against its charter again`,
          `recheck:${app.id}`,
          () => api(`/api/apps/${app.id}/recheck`, {}),
        ),
      );
    } else {
      const word = app.paused ? "Resume" : "Pause";
      nodes.push(
        action(place, word, `${word} ${app.name}`, `pause:${app.id}`, () =>
          api(`/api/apps/${app.id}/pause`, { paused: !app.paused }),
        ),
      );
    }
    // Its folder and repo are kept.
    if (app.paused || app.step === "done") {
      nodes.push(
        action(place, "Remove", `Remove ${app.name} from this list`, `remove:${app.id}`, () =>
          api(`/api/apps/${app.id}/remove`, {}),
        ),
      );
    }
    return nodes;
  }

  function statusLight(app) {
    return el("span", `status ${appTone(app)}`, appStatus(app));
  }

  /** Notes are also posted on GitHub, where backticks mark code; here they are plain text. */
  const plain = (note) => note.replaceAll("`", "");

  /** The app's note, or nothing when it only repeats a question shown below. */
  const noteShown = (app) => (app.note && !noteRepeatsDecision(app) ? plain(app.note) : "");

  /**
   * The goals the app has planned ahead and not filed yet, in order, and why they'll be planned
   * again if they will. Nothing when there's no queue. Titles are planner output, so they're text.
   */
  function queueNodes(app) {
    const goals = queuedGoals(app);
    if (!goals.length) return [];
    const list = el("ol", "app-queue");
    list.setAttribute("aria-label", `Goals ${app.name} has queued`);
    for (const goal of goals) {
      const item = el("li");
      item.append(el("span", "app-queue-title", goal.title), el("span", "footnote", goal.needs));
      list.append(item);
    }
    const count = `${goals.length} goal${goals.length === 1 ? "" : "s"} queued next, filed as each starts:`;
    const nodes = [el("p", "footnote", count), list];
    const stale = queueStale(app);
    if (stale) nodes.push(el("p", "footnote build-note", stale));
    return nodes;
  }

  // The panel.

  /** The pull request a finished app leaves for you to merge, if it has one. */
  function finalLink(where, app) {
    if (!app.finalPr) return [];
    const label = `The pull request that merges ${app.name} into your main branch`;
    return [link("Final pull request", app.finalPr, label, `${where}:final:${app.id}`)];
  }

  function panelItem(app) {
    const item = el("li", "autopilot-build");
    const head = el("div", "build-head");
    head.append(el("span", "build-title app-name", app.name), statusLight(app));
    item.append(head);
    const note = noteShown(app);
    if (note) item.append(el("p", "footnote build-note", note));
    const actions = el("div", "account-actions");
    const draft = app.step === "draft";
    const word = draft ? "Edit" : "Open";
    const opener = button(word, "quiet mini", () => open(app.id));
    opener.setAttribute("aria-label", `${word} ${app.name}`);
    opener.dataset.focus = `rail:open:${app.id}`;
    actions.append(opener);
    if (!draft) {
      item.append(el("p", "footnote", goalsText(app)), ...queueNodes(app));
      const tokens = tokensBlock(el, app.tokens, null);
      if (tokens) item.append(tokens);
      if (openQuestions(app).length) item.append(questionList("rail", app));
      actions.append(...finalLink("rail", app), ...appActions("rail", app));
    }
    item.append(actions);
    return item;
  }

  function renderPanel(focus) {
    const container = $("apps");
    const key = renderKey(view);
    if (key === drawn && !focus?.startsWith("rail:")) return;
    drawn = key;
    const damage = damageNote(view.damage, "app");
    const notice = damage ? [el("p", "footnote", damage)] : [];
    if (!view.apps.length) {
      redraw(container, [
        ...notice,
        el("p", "muted autopilot-empty", "No epics yet. Start with New epic."),
      ]);
      return;
    }
    const list = el("ul", "autopilot-builds");
    list.append(...view.apps.map(panelItem));
    redraw(container, [...notice, list], focus?.startsWith("rail:") ? focus : null);
  }

  /** Draws the panel, and the page if it's open, when what they show has changed. */
  function render(next, focus = null) {
    view = next;
    onWaiting(view.apps.filter(waitsForYou).map((app) => app.name));
    renderPanel(focus);
    if (!page?.id) return;
    const app = find(page.id);
    if (!app) {
      // Saving a draft under a new name changes its id, which the page hears of in a moment.
      if (page.busy) return;
      // It was removed, or its draft deleted or renamed in another tab.
      if (page.dirty()) {
        page.status.textContent =
          "This epic was renamed or removed. Your text is still here: copy what you need, then close this.";
        return;
      }
      const wasShown = shown();
      page = null;
      if (wasShown) close();
    } else if (page.draft !== (app.step === "draft")) {
      // A draft has started.
      build(app.id);
      if (shown()) page.title.focus();
    } else {
      page.update(app, focus?.startsWith("page:") ? focus : null);
    }
  }

  async function refresh() {
    try {
      render(await api("/api/apps"));
      showPanelError("", true);
    } catch (error) {
      // A panel already drawn stays, so answers you're typing aren't lost to one failed refresh.
      if (drawn) showPanelError(`Couldn't refresh apps: ${error.message}`, true);
      else $("apps").replaceChildren(el("p", "muted", `Couldn't load apps: ${error.message}`));
    }
  }

  // The page.

  function heading(text) {
    const node = el("h2", "setup-title", text);
    node.tabIndex = -1;
    return node;
  }

  function field(label, control) {
    const wrap = el("div", "epic-field");
    const name = el("label", "field-label", label);
    name.htmlFor = control.id;
    wrap.append(name, control);
    return wrap;
  }

  function option(text, value) {
    const node = el("option", "", text);
    node.value = value;
    return node;
  }

  /** The page for a draft, or for a new epic when `app` is null. */
  function formPage(app) {
    const title = heading(app?.name ?? "New epic");
    const name = el("input");
    name.type = "text";
    name.id = "epic-name";
    name.maxLength = 60;
    name.required = true;
    name.autocomplete = "off";
    const repo = el("select");
    repo.id = "epic-repo";
    const idea = el("textarea");
    idea.id = "epic-idea";
    idea.rows = 4;
    idea.maxLength = 10_000;
    const charter = el("textarea", "epic-charter");
    charter.id = "epic-charter";
    charter.rows = 18;
    charter.maxLength = 50_000;
    const write = el("button", "quiet");
    write.type = "button";
    const writing = statusLine("footnote epic-writing");
    const note = el("p", "footnote");
    const status = statusLine("epic-status");
    const remove = button("Delete draft", "quiet", () => run(discard));
    const shut = button("Close", "quiet", close);
    const save = button("Save draft", "quiet", () => run(saveDraft));
    const start = el("button", "", "Start");
    start.type = "submit";

    const pair = el("div", "epic-fields");
    pair.append(field("Name", name), field("Repo", repo));
    const ask = field("What do you want built?", idea);
    const askRow = el("div", "epic-ask");
    askRow.append(write, writing);
    ask.append(askRow);
    const fields = el("fieldset", "epic-form");
    fields.append(pair, ask, field("Charter", charter), note);
    const actions = el("div", "setup-actions");
    actions.append(status, remove, shut, save, start);
    const form = el("form");
    // What's missing is said beside the buttons, where every other problem is.
    form.noValidate = true;
    form.append(fields, actions);
    const node = el("div");
    node.append(title, el("p", "setup-lede", LEDE), form);

    const self = {
      id: app?.id ?? null,
      draft: true,
      busy: false,
      node,
      title,
      status,
      update,
      dirty,
    };
    const read = () => ({ name: name.value, charter: charter.value, folder: repo.value || null });
    /** The fields as last saved, to tell whether there's anything to lose. */
    let saved = JSON.stringify(read());
    /** The draft as it was then, sent with a save so one in another tab isn't overwritten. */
    let was = { name: app?.name, charter: "", folder: app?.existing ? app.folder : null };
    let wasWriting = false;
    /** The idea this tab sent, while a model writes the charter from it. */
    let sent = null;

    const changed = () => JSON.stringify(read()) !== saved;

    function dirty() {
      return changed() || Boolean(idea.value.trim());
    }

    function describe() {
      const has = Boolean(charter.value.trim());
      write.textContent = has ? "Revise the charter" : "Write the charter";
      idea.placeholder = has
        ? "What to change in the charter below."
        : "A few sentences: what it should do, for whom, and anything it must or mustn't do.";
      charter.placeholder = repo.value ? EXISTING_HINT : CHARTER_HINT;
      note.textContent = startNote(Boolean(repo.value));
      title.textContent = self.id ? name.value.trim() || "Draft" : "New epic";
      remove.hidden = !self.id;
    }

    /** Runs a button's work with the form locked, and shows what went wrong. */
    async function run(work) {
      // Locking a control moves focus off it.
      const focused = document.activeElement;
      self.busy = true;
      lock(true);
      status.textContent = "";
      try {
        await work();
      } catch (error) {
        status.textContent = error.message;
      } finally {
        self.busy = false;
        lock(Boolean(find(self.id)?.writing));
        if (node.contains(focused) && document.activeElement === document.body) focused.focus();
      }
    }

    function lock(busy) {
      fields.disabled = busy;
      for (const control of [remove, save, start]) control.disabled = busy;
    }

    async function keep() {
      if (!name.value.trim()) throw new Error("Give the epic a name first");
      const input = read();
      const next = self.id
        ? await api(`/api/apps/${self.id}/save`, { ...input, was })
        : await api("/api/apps", { ...input, draft: true });
      // A new one is first in the list; a renamed one has a new id.
      self.id = next.id ?? next.apps[0].id;
      saved = JSON.stringify(input);
      describe();
      onToggle(self.id);
      render(next);
      const now = find(self.id);
      const folder = now.existing ? now.folder : null;
      was = { name: now.name, charter: input.charter, folder };
    }

    async function saveDraft() {
      await keep();
      status.textContent = "Saved.";
    }

    async function discard() {
      if (!confirm(`Delete the draft of ${name.value.trim()}? Its charter isn't kept elsewhere.`)) {
        return;
      }
      const next = await api(`/api/apps/${self.id}/remove`, {});
      // Nothing in it is worth keeping now.
      saved = JSON.stringify(read());
      idea.value = "";
      self.busy = false;
      render(next);
    }

    async function load() {
      const { charter: text } = await api(`/api/apps/${self.id}/charter`);
      charter.value = text;
      saved = JSON.stringify(read());
      was = { ...was, charter: text };
      describe();
    }

    function update(now) {
      const busy = Boolean(now.writing);
      writing.textContent = now.note ? plain(now.note) : "";
      if (busy === wasWriting) return;
      wasWriting = busy;
      lock(busy);
      if (busy) return;
      const asked = sent;
      sent = null;
      // A charter asked for in another tab doesn't replace what you've typed in this one.
      if (!changed()) {
        const before = charter.value;
        run(load).then(() => {
          // What you asked for is in the charter now, unless it couldn't be written. An idea you
          // haven't sent isn't, such as when the charter was asked for in another tab.
          if (charter.value !== before && idea.value === asked) idea.value = "";
        });
      }
    }

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      run(async () => {
        if (!charter.value.trim()) throw new Error("Write the charter first");
        await keep();
        render(await api(`/api/apps/${self.id}/start`, {}));
      });
    });
    write.addEventListener("click", () =>
      run(async () => {
        if (!idea.value.trim()) throw new Error("Say what you want built first");
        await keep();
        const asked = idea.value;
        const next = await api(`/api/apps/${self.id}/write`, { idea: asked });
        sent = asked;
        render(next);
      }),
    );
    repo.addEventListener("change", describe);
    charter.addEventListener("input", describe);

    const own = app?.existing ? app.folder : "";
    const fillRepos = (repos) => {
      const chosen = repo.value || own;
      repo.replaceChildren(
        option("A new repo", ""),
        ...repos.map((entry) => option(repoLabel(entry), entry.path)),
      );
      // One that isn't listed any more, such as after a change of folders, stays picked.
      if (chosen && !repos.some((entry) => entry.path === chosen)) {
        repo.append(option(chosen, chosen));
      }
      repo.value = chosen;
      describe();
    };
    name.value = app?.name ?? "";
    fillRepos([]);
    saved = JSON.stringify(read());
    api("/api/apps/repos")
      .then(({ repos }) => fillRepos(repos))
      .catch((error) => {
        status.textContent = `Couldn't list your repos: ${error.message}`;
      });
    if (app) {
      wasWriting = Boolean(app.writing);
      lock(wasWriting);
      writing.textContent = plain(app.note ?? "");
      if (!wasWriting) run(load);
    }
    return self;
  }

  function goalItem(app, goal) {
    const item = el("li", "autopilot-build");
    const build = buildOf(app, goal, builds());
    const checked = (app.repairs ?? []).some((entry) => entry.issue === goal.issue);
    const { tone, text } = goalStatus(goal, build, checked, goalAsked(app, goal));
    const head = el("div", "build-head");
    const title = el("span", "build-title");
    const issue = link(
      `#${goal.issue}`,
      goal.url,
      `Goal ${goal.issue} on GitHub`,
      `page:goal:${goal.issue}`,
    );
    issue.className = "build-issue";
    title.append(issue, ` ${goal.title}`);
    head.append(title, el("span", `status ${tone}`, text));
    item.append(head);
    if (goal.state === "building" && build?.note) {
      item.append(el("p", "footnote build-note", plain(build.note)));
    }
    const actions = el("div", "account-actions");
    const label = `the session that built goal ${goal.issue}`;
    const { sessionId, prUrl } = goalLinks(goal, build);
    const session = sessionButton(sessionId, "Open session", label, goal.issue);
    if (session) actions.append(session);
    if (prUrl) {
      const name = `Pull request for goal ${goal.issue}`;
      actions.append(link("Pull request", prUrl, name, `page:pr:${goal.issue}`));
    }
    if (actions.childElementCount) item.append(actions);
    return item;
  }

  function sessionButton(id, text, label, key) {
    if (!id || !sessions().some((session) => session.id === id)) return null;
    const node = button(text, "quiet mini", () => openSession(id));
    node.setAttribute("aria-label", `Open ${label}`);
    node.dataset.focus = `page:session:${key}`;
    return node;
  }

  function section(title, ...nodes) {
    const wrap = el("section", "epic-section");
    wrap.append(el("h3", "", title), ...nodes);
    return wrap;
  }

  /** How far the app has got, then what it needs, its goals and what its last check found. */
  function appNodes(app) {
    const steps = el("ol", "setup-steps");
    steps.setAttribute("aria-label", "Progress");
    stages(app).forEach(({ label, state }, index) => {
      const item = el("li", state === "done" ? "passed" : "");
      if (state === "current") item.setAttribute("aria-current", "step");
      const number = el("span", "step-number", state === "done" ? "✓" : String(index + 1));
      item.append(number, label);
      if (state === "done") item.append(el("span", "visually-hidden", " (done)"));
      steps.append(item);
    });
    const actions = el("div", "account-actions");
    if (app.url) actions.append(link("Repo", app.url, `${app.name} on GitHub`, "page:repo"));
    actions.append(...finalLink("page", app));
    const setup = sessionButton(
      app.sessionId,
      "Setup session",
      `the setup of ${app.name}`,
      "setup",
    );
    if (setup) actions.append(setup);
    actions.append(...appActions("page", app));
    const head = el("div", "epic-state");
    head.append(statusLight(app), actions);
    const nodes = [steps, head];
    const note = noteShown(app);
    if (note) nodes.push(el("p", "epic-note", note));
    if (openQuestions(app).length) nodes.push(section("Needs you", questionList("page", app)));

    const goals = section("Goals", el("p", "footnote", goalsText(app)));
    // The app's own steps and its goals' builds, by stage.
    const tokens = tokensBlock(el, app.tokens, "tokens");
    if (tokens) goals.append(tokens);
    if (app.goals.length) {
      const list = el("ul", "autopilot-builds");
      list.append(...app.goals.toReversed().map((goal) => goalItem(app, goal)));
      goals.append(list);
    }
    goals.append(...queueNodes(app));
    if (app.acceptance) {
      const checks = app.checks.length ? `Each goal must pass ${app.checks.join(", ")}. ` : "";
      const tests = `The acceptance tests are ${app.acceptance}.`;
      goals.append(el("p", "footnote build-note", checks + tests));
    }
    nodes.push(goals);
    if (app.findings) {
      const fold = el("details", "epic-fold");
      const summary = el("summary", "", "What the last check found");
      fold.dataset.fold = summary.dataset.focus = "findings";
      fold.append(summary, el("pre", "", app.findings));
      nodes.push(fold);
    }
    return nodes;
  }

  /** The charter, to read or to edit. It's loaded on its own, so a redraw leaves your edit alone. */
  function charterSection() {
    const edit = button("Edit", "quiet mini", async () => {
      // An edit starts from the charter as it is now, such as after one on GitHub.
      edit.disabled = true;
      await load();
      edit.disabled = false;
      toggle(true);
    });
    const status = statusLine("epic-status");
    const waiting = el("p", "footnote");
    const body = el("div", "body epic-charter-text");
    const box = el("textarea", "epic-charter");
    box.rows = 24;
    box.maxLength = 50_000;
    box.setAttribute("aria-label", "Charter");
    const save = el("button", "", "Save");
    save.type = "submit";
    const cancel = button("Cancel", "quiet", () => toggle(false));
    const row = el("div", "field-row");
    row.append(save, cancel, status);
    const form = el("form", "epic-edit");
    form.hidden = true;
    form.append(
      box,
      el(
        "p",
        "footnote",
        "Your edit goes into the repo before the app's next step. Once the goal in progress is over, an agent brings the acceptance tests in line with it.",
      ),
      row,
    );
    const node = section("Charter");
    const head = el("div", "epic-section-head");
    head.append(node.firstChild, edit);
    node.append(head, waiting, body, form);

    let app = null;
    /** The charter as last loaded, which an edit starts from. */
    let text = null;
    let key = "";

    async function load() {
      try {
        const loaded = await api(`/api/apps/${app.id}/charter`);
        // An edit under way keeps the charter it started from, so saving can tell it changed.
        if (!form.hidden) return;
        text = loaded.charter;
        renderMarkdown(body, text);
        edit.hidden = false;
      } catch (error) {
        if (text === null) body.replaceChildren(el("p", "muted", error.message));
      }
    }

    function toggle(editing) {
      form.hidden = !editing;
      body.hidden = editing;
      edit.hidden = editing;
      status.textContent = "";
      if (editing) {
        box.value = text;
        box.focus();
      } else {
        edit.focus();
        load();
      }
    }

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      // Anything typed while it's saved would go when the form closes.
      save.disabled = box.readOnly = true;
      status.textContent = "";
      try {
        const next = await api(`/api/apps/${app.id}/charter`, { charter: box.value, was: text });
        toggle(false);
        render(next);
      } catch (error) {
        status.textContent = error.message;
      } finally {
        save.disabled = box.readOnly = false;
      }
    });

    body.append(el("p", "muted", "Loading…"));
    edit.hidden = true;
    return {
      node,
      dirty: () => !form.hidden && box.value !== text,
      update(now) {
        app = now;
        const note = waitingEdit(now);
        waiting.textContent = note;
        waiting.hidden = !note;
        // The charter changes with a step that pushes your edit or your answers.
        const next = JSON.stringify([now.step, now.charterWaiting, now.decisions.length]);
        if (next === key) return;
        key = next;
        if (form.hidden) load();
      },
    };
  }

  /** The page for an app that has started. */
  function appPage(app) {
    const title = heading(app.name);
    const head = el("div", "epic-head");
    const shut = button("Close", "quiet", close);
    shut.dataset.focus = `page:close:${app.id}`;
    head.append(title, shut);
    const status = statusLine("epic-status");
    const body = el("div");
    const charter = charterSection();
    const node = el("div");
    node.append(head, status, body, charter.node);
    let key = "";
    const self = {
      id: app.id,
      draft: false,
      node,
      title,
      status,
      dirty: charter.dirty,
      update(now, focus = null) {
        const ids = sessions().map((session) => session.id);
        const next = JSON.stringify([now, ids, builds()]);
        if (next !== key || focus) redraw(body, appNodes(now), focus);
        key = next;
        charter.update(now);
      },
    };
    self.update(app);
    return self;
  }

  /** Makes the page for an app, or for a new epic when `id` is null, in place of the last one. */
  function build(id) {
    const app = id === null ? null : find(id);
    page = app && app.step !== "draft" ? appPage(app) : formPage(app);
    $("epic").replaceChildren(page.node);
    $("epic").scrollTop = 0;
  }

  /** Whether an answer box in the panel or on the page holds text you haven't sent. */
  const answerTyped = (place) =>
    [...place.querySelectorAll(".app-answer")].some((box) => box.value.trim());

  /**
   * What to ask before another page takes this one's place, or null when nothing would be lost.
   * The panel's answer boxes stay as they are, so they don't count.
   */
  function leaveQuestion() {
    if (page.dirty()) return "Leave without saving your changes?";
    return answerTyped($("epic")) ? "Leave without sending your answer?" : null;
  }

  function open(id) {
    if (id !== null && !find(id)) return;
    const leaving = page !== null && page.id !== id;
    const question = leaving ? leaveQuestion() : null;
    const stay = question !== null && !confirm(question);
    if (!page || (leaving && !stay)) build(id);
    $("epic").hidden = false;
    $("chat").hidden = true;
    onToggle(page.id);
    $("epic").scrollIntoView();
    page.title.focus();
  }

  /** Shows the conversation again. The page keeps what you typed for when it's next opened. */
  function hide() {
    $("epic").hidden = true;
    $("chat").hidden = false;
  }

  function close() {
    hide();
    onToggle(null);
    $("prompt").focus();
  }

  $("new-epic").addEventListener("click", () => open(null));
  /**
   * Whether the page or an answer box, there or in the panel, holds text you typed and haven't
   * saved or sent, also while it's hidden.
   */
  const dirty = () => (page?.dirty() ?? false) || [$("apps"), $("epic")].some(answerTyped);
  return { refresh, open, hide, shown, dirty };
}
