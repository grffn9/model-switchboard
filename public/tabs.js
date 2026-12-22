/**
 * The rail's tabs. Only one view shows at a time, so a tab whose hidden view needs you says so
 * with a mark, which it keeps until what raised it is over.
 */

const TAB_KEY = "switchboard.rail-tab";

/**
 * The tab a key moves to from the one at `index`, or null for a key that doesn't move.
 * @param {string} key
 * @param {number} index
 * @param {number} count
 * @returns {number | null}
 */
export function nextTab(key, index, count) {
  if (key === "ArrowRight") return (index + 1) % count;
  if (key === "ArrowLeft") return (index - 1 + count) % count;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return null;
}

/** Runs the tabs in `list`. Each names its view with aria-controls. */
export function createTabs(list, el) {
  const tabs = [...list.querySelectorAll('[role="tab"]')];
  const views = tabs.map((tab) => document.getElementById(tab.getAttribute("aria-controls")));
  /** Why each tab needs you, by what raised it. */
  const flags = new Map(tabs.map((tab) => [tab.id, new Map()]));

  function show(index) {
    tabs.forEach((tab, at) => {
      tab.setAttribute("aria-selected", String(at === index));
      tab.tabIndex = at === index ? 0 : -1;
      views[at].hidden = at !== index;
    });
    try {
      localStorage.setItem(TAB_KEY, tabs[index].id);
    } catch {
      // With storage off, the tab just isn't remembered.
    }
  }

  tabs.forEach((tab, index) => {
    tab.addEventListener("click", () => show(index));
    tab.addEventListener("keydown", (event) => {
      const next = nextTab(event.key, index, tabs.length);
      if (next === null) return;
      event.preventDefault();
      show(next);
      tabs[next].focus();
    });
  });

  let saved = null;
  try {
    saved = localStorage.getItem(TAB_KEY);
  } catch {
    // As above.
  }
  const last = tabs.findIndex((tab) => tab.id === saved);
  if (last > 0) show(last);

  /** Marks a tab with why it needs you, or clears what `source` raised when `text` is empty. */
  function flag(id, source, text) {
    const raised = flags.get(id);
    if (text) raised.set(source, text);
    else raised.delete(source);
    const tab = tabs.find((entry) => entry.id === id);
    const why = [...raised.values()].join(". ");
    if (tab.title === why) return;
    tab.title = why;
    tab.querySelector(".tab-flag")?.remove();
    if (!why) return;
    const mark = el("span", "tab-flag");
    mark.append(el("span", "visually-hidden", `: ${why}`));
    tab.append(mark);
  }

  return { flag };
}
