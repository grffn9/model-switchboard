/** The sidebar's session grouping, kept free of the DOM so it can be tested in Node. */

/**
 * @template {{ folder: string | null }} T
 * @typedef {object} SessionGroup
 * @property {string} key Stable id for remembering whether the group is folded.
 * @property {string | null} folder Where a session started from the group works; null is a chat.
 * @property {string} name
 * @property {string} title
 * @property {T[]} list
 */

/**
 * A folder's last path segment, on any OS's separators.
 * @param {string} folder
 * @returns {string}
 */
export function folderLabel(folder) {
  return (
    folder
      .split(/[\\/]+/)
      .filter(Boolean)
      .at(-1) ?? folder
  );
}

/**
 * The folder the sidebar lists a session under: its group when it has one, such as the repo an
 * autopilot build belongs to, or else the folder it works in. Null is a tool-free chat.
 * @param {{ folder: string | null, group?: string }} session
 * @returns {string | null}
 */
export function groupFolder(session) {
  return session.group ?? session.folder;
}

/**
 * The sessions one sidebar view lists: the main list or the archived ones, narrowed by a filter.
 * Every word of the filter must appear, ignoring case, in the session's title or its folder's name.
 * @template {{ title: string, folder: string | null, group?: string, archived?: boolean }} T
 * @param {T[]} sessions
 * @param {string} query
 * @param {boolean} archived
 * @returns {T[]}
 */
export function filterSessions(sessions, query, archived) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return sessions.filter((session) => {
    if (Boolean(session.archived) !== archived) return false;
    const listed = groupFolder(session);
    const folder = listed ? folderLabel(listed) : "";
    const haystack = `${session.title}\n${folder}`.toLowerCase();
    return words.every((word) => haystack.includes(word));
  });
}

/**
 * Sessions under their folder, the most recently active folder first. Chats go last. Each group's
 * `folder` is where a new session started from it works, or null for a tool-free chat.
 * @template {{ folder: string | null, group?: string }} T
 * @param {T[]} sessions
 * @returns {SessionGroup<T>[]}
 */
export function groupSessions(sessions) {
  /** @type {Map<string, T[]>} */
  const groups = new Map();
  for (const session of sessions) {
    const key = groupFolder(session) ?? "";
    const list = groups.get(key) ?? [];
    list.push(session);
    groups.set(key, list);
  }
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const folder of groups.keys()) {
    if (folder) counts.set(folderLabel(folder), (counts.get(folderLabel(folder)) ?? 0) + 1);
  }
  const named = [...groups].map(([folder, list]) => {
    if (!folder) {
      const title = "No folder: models only write text";
      return { key: "", folder: null, name: "Chats", title, list };
    }
    const parts = folder.split(/[\\/]+/).filter(Boolean);
    // Two folders with the same name are told apart by their parent.
    const name =
      (counts.get(folderLabel(folder)) ?? 0) > 1 ? parts.slice(-2).join("/") : folderLabel(folder);
    return { key: folder, folder, name, title: folder, list };
  });
  return [...named.filter((group) => group.key), ...named.filter((group) => !group.key)];
}

/**
 * The accessible name of a group's + button, which starts a new session in its folder.
 * @param {{ folder: string | null, name: string }} group
 * @returns {string}
 */
export function newSessionLabel(group) {
  return group.folder ? `New session in ${group.name}` : "New chat with no folder";
}

/**
 * A control in the sidebar that can hold keyboard focus: a session's row or delete button, or a
 * folder group's heading or + button. `id` is the session's id or the group's key.
 * @typedef {{ kind: string, id: string, part: string }} FocusStop
 */

/**
 * Where keyboard focus goes after the sidebar is redrawn. `before` and `after` are the focusable
 * controls in order, before and after the redraw, and `focused` is the one that had focus. Focus
 * stays on the same control, or another control of the same session or folder. If that session or
 * folder is gone, it moves to the next one of the same kind, or the one before when there is no
 * next. Null means the list has nowhere for it, or focus wasn't on the list to begin with.
 * @template {FocusStop} T
 * @param {FocusStop[]} before
 * @param {T[]} after
 * @param {FocusStop} focused
 * @returns {T | null}
 */
export function focusAfterRedraw(before, after, focused) {
  /** @param {FocusStop} a @param {FocusStop} b */
  const sameOwner = (a, b) => a.kind === b.kind && a.id === b.id;
  const at = before.findIndex((stop) => sameOwner(stop, focused) && stop.part === focused.part);
  if (at === -1) return null;
  const exact = after.find((stop) => sameOwner(stop, focused) && stop.part === focused.part);
  if (exact) return exact;
  /** @param {FocusStop[]} stops */
  const firstSurviving = (stops) => {
    for (const stop of stops) {
      if (stop.kind !== focused.kind) continue;
      const found = after.find((next) => sameOwner(next, stop));
      if (found) return found;
    }
    return null;
  };
  return (
    firstSurviving([focused]) ??
    firstSurviving(before.slice(at + 1)) ??
    firstSurviving(before.slice(0, at).reverse())
  );
}

/**
 * Whether the open session moved on without this page, such as autopilot starting its next
 * turn or ending its build, or the server no longer has its attachments, so the page should load
 * it again. Not while the page is already following, sending or loading it.
 * @param {{ id: string, status: string, updatedAt: number, held?: string,
 *   attachmentsKept?: boolean } | undefined} summary
 * @param {{ id: string, updatedAt: number, held?: string, attachmentsKept?: boolean } | null} loaded
 * @param {boolean} busy
 * @returns {boolean}
 */
export function shouldReload(summary, loaded, busy) {
  if (!summary || !loaded || busy || summary.id !== loaded.id) return false;
  if (summary.status === "running") return true;
  return (
    summary.updatedAt !== loaded.updatedAt ||
    (summary.held ?? "") !== (loaded.held ?? "") ||
    Boolean(summary.attachmentsKept) !== Boolean(loaded.attachmentsKept)
  );
}

/**
 * Whether a poll of the session list returned anything the sidebar would draw differently.
 * @param {unknown[]} previous
 * @param {unknown[]} next
 * @returns {boolean}
 */
export function sessionsChanged(previous, next) {
  return JSON.stringify(previous) !== JSON.stringify(next);
}

/**
 * The sessions one sidebar view shows on screen: those `filterSessions` lists, minus any in a
 * folder group you folded. While the list is filtered every group is open, so none are left out.
 * @template {{ title: string, folder: string | null, group?: string, archived?: boolean }} T
 * @param {T[]} sessions
 * @param {string} query
 * @param {boolean} archived
 * @param {Set<string>} collapsed Keys of the folded groups: a folder, or "" for Chats.
 * @returns {T[]}
 */
export function visibleSessions(sessions, query, archived, collapsed) {
  const shown = filterSessions(sessions, query, archived);
  if (query.trim()) return shown;
  return shown.filter((session) => !collapsed.has(groupFolder(session) ?? ""));
}

/**
 * The ids Select all picks: every session given except running ones, which can't be archived or
 * deleted.
 * @param {{ id: string, status: string }[]} sessions
 * @returns {string[]}
 */
export function selectableIds(sessions) {
  return sessions.filter((session) => session.status !== "running").map((session) => session.id);
}

/**
 * What is left of a selection once the list changes: only ids still among `shown` and not
 * running, so an action never reaches a session you can't see or one that started a run.
 * @param {string[]} selected
 * @param {{ id: string, status: string }[]} shown
 * @returns {string[]}
 */
export function keepSelected(selected, shown) {
  const allowed = new Set(selectableIds(shown));
  return selected.filter((id) => allowed.has(id));
}

/**
 * The selection after Shift-clicking a row: what was ticked, plus every selectable row from the
 * last one ticked that is still shown to this one, in either direction. It only ever ticks. With
 * nothing ticked it is just this row, and a running row changes nothing. The row picked goes last,
 * so the next range starts from it.
 * @template {{ id: string, status: string, folder: string | null, group?: string }} T
 * @param {T[]} shown The sessions on screen, as visibleSessions lists them.
 * @param {string[]} selected Ticked ids, the latest last.
 * @param {string} id The row picked.
 * @returns {string[]}
 */
export function selectRange(shown, selected, id) {
  // The list groups sessions by folder, so its rows aren't in the order the server sends them.
  const rows = selectableIds(groupSessions(shown).flatMap((group) => group.list));
  const to = rows.indexOf(id);
  if (to === -1) return selected;
  const kept = selected.filter((ticked) => rows.includes(ticked));
  const from = rows.indexOf(kept.at(-1) ?? id);
  const range = from <= to ? rows.slice(from, to + 1) : rows.slice(to, from + 1).reverse();
  return [...kept.filter((ticked) => !range.includes(ticked)), ...range];
}

/**
 * The confirmation asked before deleting the selected sessions.
 * @param {{ title: string }[]} sessions
 * @returns {string}
 */
export function deleteManyPrompt(sessions) {
  const [only] = sessions;
  if (sessions.length === 1 && only) {
    return `Delete "${only.title}"? Its saved transcript is removed.`;
  }
  return `Delete ${sessions.length} sessions? Their saved transcripts are removed.`;
}
